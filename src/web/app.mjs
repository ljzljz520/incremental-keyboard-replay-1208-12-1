// Keyboard replay window controller. Uses the same isomorphic core modules as
// the Node validation suite, so what the browser renders is what `npm test`
// verifies.
import { buildEtude, REFERENCE, chunkBytes } from '../core/etude.mjs';
import { buildKeyLayout, PIANO_SHORT } from '../core/notes.mjs';
import { StreamingEngine, KeyLighter } from '../core/engine.mjs';
import { serializeSegments, referenceToCsv } from '../core/segments.mjs';
import { runVerification, buildReferenceStatus } from '../core/verify.mjs';
import {
  benchmarkIngestion,
  generateEventBytes,
  percentile,
} from '../core/perf.mjs';
import { nowMs, EventType } from '../core/protocol.mjs';
import { PianoSynth } from './audio.mjs';

const etude = buildEtude();
const SCEN = etude.scenario;
const TOTAL_MS = etude.meta.totalDurationMs;
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ---------------- Keyboard view ---------------- */

class KeyboardView {
  constructor(rootEl, { onTap } = {}) {
    this.root = rootEl;
    this.onTap = onTap || null;
    this.keys = new Map();
    this.holders = new Map(); // midi -> { p0: Set<id>, p1: Set<id> }
    const layout = buildKeyLayout(48, 84);
    const whiteWidthPct = 100 / layout.whiteCount;
    for (const k of layout.keys) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = `key ${k.black ? 'key-black' : 'key-white'}`;
      el.dataset.midi = String(k.midi);
      el.setAttribute('aria-label', k.name);
      el.title = `${k.name} (MIDI ${k.midi})`;
      const label = document.createElement('span');
      label.className = 'key-label';
      label.textContent = k.name;
      el.appendChild(label);
      if (k.black) {
        const blackW = whiteWidthPct * 0.62;
        el.style.width = `${blackW}%`;
        el.style.left = `${(k.whiteIndex + 1) * whiteWidthPct - blackW / 2}%`;
      }
      el.addEventListener('pointerdown', () => {
        el.classList.add('key-tap');
        setTimeout(() => el.classList.remove('key-tap'), 160);
        if (this.onTap) this.onTap(k.midi);
      });
      rootEl.appendChild(el);
      this.keys.set(k.midi, el);
    }
  }

  _state(midi) {
    let s = this.holders.get(midi);
    if (!s) {
      s = { p0: new Set(), p1: new Set() };
      this.holders.set(midi, s);
    }
    return s;
  }

  press(midi, piano, id) {
    const el = this.keys.get(midi);
    if (!el) return;
    const s = this._state(midi);
    (piano === 1 ? s.p1 : s.p0).add(id);
    this._paint(midi, el, s);
  }

  release(midi, piano, id) {
    const s = this.holders.get(midi);
    if (!s) return;
    (piano === 1 ? s.p1 : s.p0).delete(id);
    const el = this.keys.get(midi);
    if (el) this._paint(midi, el, s);
    if (s.p0.size === 0 && s.p1.size === 0) this.holders.delete(midi);
  }

  _paint(midi, el, s) {
    const a = s.p0.size > 0;
    const b = s.p1.size > 0;
    el.classList.toggle('lit-p0', a);
    el.classList.toggle('lit-p1', b);
    el.classList.toggle('lit-dual', a && b);
  }

  clear() {
    for (const el of this.keys.values()) el.classList.remove('lit-p0', 'lit-p1', 'lit-dual');
    this.holders.clear();
  }

  litMidiSet() {
    return [...this.holders.keys()];
  }
}

/* ---------------- Timeline playback ---------------- */

class TimelinePlayer {
  constructor({ view, synth, getSegments, totalMs, onTick, onStateChange }) {
    this.view = view;
    this.synth = synth;
    this.getSegments = getSegments;
    this.totalMs = totalMs;
    this.onTick = onTick || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.playing = false;
    this.t = 0;
    this.speed = 1;
    this.raf = 0;
    this.lastTs = 0;
    this.active = new Map();
    this._loop = this._loop.bind(this);
  }

  token(id) {
    return `tl-${id}`;
  }

  play() {
    if (this.playing) return;
    if (this.getSegments().length === 0) return false;
    if (this.t >= this.totalMs) this.t = 0;
    this.playing = true;
    this.lastTs = performance.now();
    this.onStateChange(true);
    this.raf = requestAnimationFrame(this._loop);
    return true;
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.onStateChange(false);
  }

  stop() {
    this.pause();
    this._releaseActive();
    this.t = 0;
    this.onTick(0);
    this.onStateChange(false);
  }

  seek(t) {
    this.t = Math.min(this.totalMs, Math.max(0, t));
    this._releaseActive();
    this._sync();
    this.onTick(this.t);
  }

  _loop(ts) {
    if (!this.playing) return;
    const dt = Math.min(120, ts - this.lastTs);
    this.lastTs = ts;
    this.t += dt * this.speed;
    if (this.t >= this.totalMs) {
      this.t = this.totalMs;
      this._sync();
      this.onTick(this.t);
      this.pause();
      return;
    }
    this._sync();
    this.onTick(this.t);
    this.raf = requestAnimationFrame(this._loop);
  }

  _sync() {
    const segs = this.getSegments();
    const nowActive = new Map();
    for (const s of segs) {
      if (s.start <= this.t && this.t < s.end) nowActive.set(s.id, s);
    }
    for (const [id, s] of this.active) {
      if (!nowActive.has(id)) {
        this.view.release(s.midi, s.piano, this.token(id));
        this.synth.noteOff(this.token(id));
      }
    }
    for (const [id, s] of nowActive) {
      if (!this.active.has(id)) {
        this.view.press(s.midi, s.piano, this.token(id));
        this.synth.noteOn(this.token(id), s.midi, s.velocity);
      }
    }
    this.active = nowActive;
  }

  _releaseActive() {
    for (const s of this.active.values()) {
      this.view.release(s.midi, s.piano, this.token(s.id));
      this.synth.noteOff(this.token(s.id), true);
    }
    this.active.clear();
  }
}

/* ---------------- Application wiring ---------------- */

const keyboard = new KeyboardView($('keyboard'), {
  onTap: (midi) => {
    if (!synth.muted) synth.noteOn(`manual-${midi}-${performance.now()}`, midi, 85);
  },
});
const synth = new PianoSynth();

const ui = { conn: 'idle', broken: false, running: false, complete: false };
let engine;
const latencySamples = [];
let currentFilter = 'all';
let runToken = 0;
let drillCtx = null;
let meter = null;
const rowEls = new Map();
const laneBars = new Map();

function handleEngineEvent(e) {
  if (e.kind === 'note') {
    lighter.onNote(e.segment);
    latencySamples.push(nowMs() - e.completedAt);
    if (latencySamples.length > 5000) latencySamples.shift();
    flashRow(e.segment.id);
    syncLaneBar(e.segment);
    refreshStats();
  } else if (e.kind === 'correction') {
    lighter.onCorrection(e);
    flashRow(e.segment.id);
    syncLaneBar(e.segment);
    refreshTable();
    refreshStats();
  }
}

function newEngine() {
  engine = new StreamingEngine({ onEvent: handleEngineEvent });
  return engine;
}
newEngine();

const lighter = new KeyLighter(keyboard, {
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: (h) => clearTimeout(h),
});

const timeline = new TimelinePlayer({
  view: keyboard,
  synth,
  getSegments: () => engine.getSegments(),
  totalMs: TOTAL_MS,
  onTick: updateTimelineUI,
  onStateChange: setPlayButtonState,
});

/* ---------- pills / stats ---------- */

function setConn(kind, text) {
  const pill = $('conn-pill');
  pill.className = `pill pill-${kind}`;
  pill.textContent = text;
}
function setMatch(kind, text) {
  const pill = $('match-pill');
  pill.className = `pill pill-${kind}`;
  pill.textContent = text;
}

function startMeter() {
  meter = { t0: performance.now(), bytes0: engine.stats.bytes };
}
function stopMeter() {
  meter = null;
  refreshStats();
}

function refreshStats() {
  $('st-bytes').textContent = engine.stats.bytes.toLocaleString();
  $('st-frames').textContent = engine.stats.frames;
  $('st-notes').textContent = `${engine.stats.noteFrames}/${REFERENCE.length}`;
  $('st-corr').textContent = `${engine.stats.correctionFrames}/${etude.meta.correctionCount}`;
  $('st-buffered').textContent = `${engine.framer.bufferedBytes} B`;
}

setInterval(() => {
  if (meter) {
    const dt = (performance.now() - meter.t0) / 1000;
    const bytes = engine.stats.bytes - meter.bytes0;
    $('st-rate').textContent = dt > 0.05 ? `${(bytes / dt / 1024).toFixed(1)} KB/s` : '—';
  }
  if (latencySamples.length > 0) {
    const sorted = latencySamples.slice().sort((a, b) => a - b);
    const p95 = percentile(sorted, 95);
    $('st-p95').textContent = `${p95.toFixed(3)} ms（n=${latencySamples.length}）`;
  }
}, 200);

/* ---------- reference table ---------- */

function buildTable() {
  const tbody = $('ref-tbody');
  for (const r of REFERENCE) {
    const tr = document.createElement('tr');
    tr.dataset.id = String(r.id);
    tr.innerHTML =
      `<td>${r.order}</td>` +
      `<td><span class="piano-tag name-p${r.piano}">${PIANO_SHORT[r.piano]}</span></td>` +
      `<td class="name-cell name-p${r.piano}">${r.name}</td>` +
      `<td>${r.start}</td>` +
      `<td class="end-cell">${r.end}</td>` +
      `<td class="dur-cell">${r.duration}</td>` +
      `<td>${r.group ? `<span class="group-tag">${r.group}</span>` : '—'}</td>` +
      `<td class="status-cell"></td>`;
    tbody.appendChild(tr);
    rowEls.set(r.id, {
      tr,
      statusCell: tr.querySelector('.status-cell'),
      endCell: tr.querySelector('.end-cell'),
      durCell: tr.querySelector('.dur-cell'),
    });
  }
}

function badgeClass(state) {
  return ({
    pending: 'pending',
    complete: 'complete',
    corrected: 'corrected',
    'complete-correction-pending': 'waitcorr',
  })[state] || 'pending';
}

function refreshTable() {
  const status = buildReferenceStatus(engine, REFERENCE);
  let pending = 0;
  let corrected = 0;
  for (const r of REFERENCE) {
    const ref = rowEls.get(r.id);
    const st = status.get(r.id);
    ref.statusCell.innerHTML = `<span class="badge badge-${badgeClass(st.state)}">${st.label}</span>`;
    const seg = engine.getSegment(r.id);
    if (seg) {
      ref.endCell.textContent = seg.end;
      if (r.corrected) {
        ref.durCell.innerHTML =
          `<span class="dur-orig">${r.originalDuration}</span><span class="dur-corrected">${seg.duration}</span>`;
      } else {
        ref.durCell.textContent = seg.duration;
      }
    } else {
      ref.endCell.textContent = r.end;
      ref.durCell.textContent = r.duration;
    }
    ref.tr.classList.toggle('row-pending', st.state === 'pending');
    if (st.state === 'pending') pending += 1;
    if (r.corrected) corrected += 1;
    let show = true;
    if (currentFilter === 'pending') show = st.state === 'pending';
    else if (currentFilter === 'corrected') show = !!r.corrected;
    ref.tr.hidden = !show;
  }
  $('cnt-pending').textContent = String(pending);
  $('cnt-corrected').textContent = String(corrected);
}

function flashRow(id) {
  const ref = rowEls.get(id);
  if (!ref) return;
  ref.tr.classList.remove('row-flash');
  void ref.tr.offsetWidth;
  ref.tr.classList.add('row-flash');
}

document.querySelectorAll('.filter').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    currentFilter = btn.dataset.filter;
    refreshTable();
  });
});

/* ---------- lanes ---------- */

// Interval packing per piano lane: simultaneous chord notes get distinct
// vertical stacks so every per-note segment stays visible instead of the
// last bar painting over its chord-mates.
const LANE_PITCH = 28;
const LANE_TOP0 = 4;
const laneStack = new Map();
const laneDepth = { 0: 1, 1: 1 };
for (const piano of [0, 1]) {
  const rows = REFERENCE.filter((r) => r.piano === piano)
    .sort((a, b) => a.start - b.start || a.id - b.id);
  const stackEnds = [];
  for (const r of rows) {
    let stack = stackEnds.findIndex((end) => end <= r.start);
    if (stack === -1) {
      stack = stackEnds.length;
      stackEnds.push(r.end);
    } else {
      stackEnds[stack] = r.end;
    }
    laneStack.set(r.id, stack);
    laneDepth[piano] = Math.max(laneDepth[piano], stack + 1);
  }
}
const laneTrackHeight = (piano) =>
  LANE_TOP0 + (laneDepth[piano] - 1) * LANE_PITCH + 26 + 4;

function barPosition(el, id, start, duration) {
  const stack = laneStack.get(id) ?? 0;
  el.style.left = `${(start / TOTAL_MS) * 100}%`;
  el.style.width = `${Math.max(0.6, (duration / TOTAL_MS) * 100)}%`;
  el.style.top = `${LANE_TOP0 + stack * LANE_PITCH}px`;
}

function buildPlaceholderLanes() {
  laneBars.clear();
  $('lane-0').innerHTML = '';
  $('lane-1').innerHTML = '';
  $('lane-0').style.height = `${laneTrackHeight(0)}px`;
  $('lane-1').style.height = `${laneTrackHeight(1)}px`;
  for (const r of REFERENCE) {
    const el = document.createElement('div');
    el.className = `lane-bar p${r.piano} placeholder`;
    barPosition(el, r.id, r.start, r.duration);
    el.textContent = `${r.name} · 待收`;
    el.title = `#${r.id} ${r.pianoLabel} ${r.name} 参考区间 [${r.start}, ${r.end}) ms`;
    $('lane-' + r.piano).appendChild(el);
    laneBars.set(r.id, el);
  }
}

function syncLaneBar(seg) {
  let el = laneBars.get(seg.id);
  if (!el) {
    el = document.createElement('div');
    $('lane-' + seg.piano).appendChild(el);
    laneBars.set(seg.id, el);
  }
  el.className = `lane-bar p${seg.piano}${seg.corrected ? ' corrected' : ''}`;
  barPosition(el, seg.id, seg.start, seg.duration);
  el.textContent = seg.name + (seg.corrected ? ` +${seg.duration - seg.originalDuration}` : '');
  el.title =
    `#${seg.id} ${seg.name} 琴${seg.piano + 1} 成对段 [${seg.start}, ${seg.end}) ms / ${seg.duration}ms` +
    (seg.corrected ? `（已更正，原 ${seg.originalDuration}ms）` : '');
}

function updateTimelineUI(t) {
  $('tl-time').textContent = (t / 1000).toFixed(2);
  $('progress-fill').style.width = `${(t / TOTAL_MS) * 100}%`;
  const ph = $('lane-playhead');
  const track = $('lane-0');
  const body = $('lanes-body');
  const tr = track.getBoundingClientRect();
  const br = body.getBoundingClientRect();
  if (tr.width > 0) {
    ph.style.display = 'block';
    ph.style.left = `${tr.left - br.left + tr.width * (t / TOTAL_MS)}px`;
  }
}

function setPlayButtonState(playing) {
  const btn = $('btn-tl-play');
  btn.classList.toggle('playing', playing);
  btn.setAttribute('aria-pressed', String(playing));
  btn.textContent = playing ? '⏸ 暂停回放' : timeline.t > 0 && timeline.t < TOTAL_MS ? '▶ 继续回放' : '▶ 时间线回放';
}

/* ---------- consistency pill ---------- */

function sameSemantic(a, b) {
  return a.id === b.id && a.piano === b.piano && a.midi === b.midi &&
    a.start === b.start && a.end === b.end && a.duration === b.duration;
}

function refreshMatch() {
  const ref = new StreamingEngine();
  ref.feed(etude.bytes);
  ref.markEnd();
  const refRows = ref.getSegments();
  let matched = 0;
  for (const s of engine.getSegments()) {
    const r = refRows.find((x) => x.id === s.id);
    if (r && sameSemantic(s, r)) matched += 1;
  }
  if (engine.ended && engine.getSegments().length === REFERENCE.length && matched === REFERENCE.length) {
    setMatch('ok', `逐键一致 ${matched}/${REFERENCE.length} ✓`);
  } else {
    setMatch('live', `增量接收 ${engine.getSegments().length}/${REFERENCE.length} · 与整曲同源`);
  }
}

/* ---------- run lifecycle ---------- */

function setRunButtons(running) {
  for (const id of ['btn-drill', 'btn-timed', 'btn-fast', 'btn-once']) {
    $(id).disabled = running;
  }
}

async function resetAll() {
  runToken += 1;
  const token = runToken;
  timeline.stop();
  lighter.reset();
  drillCtx = null;
  ui.conn = 'idle';
  ui.broken = false;
  ui.running = false;
  ui.complete = false;
  stopMeter();
  newEngine();
  latencySamples.length = 0;
  keyboard.clear();
  buildPlaceholderLanes();
  refreshTable();
  refreshStats();
  $('st-rate').textContent = '—';
  $('st-p95').textContent = '—';
  $('break-banner').hidden = true;
  $('btn-resume').disabled = true;
  setConn('idle', '● 待机');
  setMatch('muted', '一致性：等待接收');
  setPlayButtonState(false);
  updateTimelineUI(0);
  return token;
}

// buildTable appends rows once; reset must not duplicate. Guard:
let tableBuilt = false;
function ensureTable() {
  if (!tableBuilt) {
    buildTable();
    tableBuilt = true;
  }
}

function enterBrokenState(token) {
  ui.broken = true;
  ui.running = false;
  setRunButtons(false);
  stopMeter();
  setConn('broken', '传输中断 · 待补尾字节');
  setMatch('broken', `断点安全：已亮 ${engine.stats.noteFrames} 个完整音`);
  $('break-banner').hidden = false;
  $('break-text').textContent =
    `字节断点 ${SCEN.cutOffset}/${etude.bytes.length}：琴一 #29 E4 的伸展更正（1400→2600ms）已收齐并生效；` +
    `琴二 #30 连音 E4 帧共 ${SCEN.bFrameLength}B，此刻仅差最后 ${SCEN.bMissingBytes}B（CRC 尾字节），` +
    `重组缓冲持有 ${engine.framer.bufferedBytes}B，该音未点亮。`;
  $('btn-resume').disabled = false;
  drillCtx = { token };
}

function finishStream(token) {
  if (token !== runToken) return;
  engine.markEnd();
  stopMeter();
  ui.running = false;
  ui.complete = true;
  ui.broken = false;
  setRunButtons(false);
  $('break-banner').hidden = true;
  $('btn-resume').disabled = true;
  setConn('ok', `接收完整 · ${REFERENCE.length}/${REFERENCE.length} 音`);
  refreshTable();
  refreshStats();
  refreshMatch();
}

function frameScheduleTimes() {
  const noteStart = new Map();
  for (const f of etude.frames) {
    if (f.type === EventType.NOTE_ON) noteStart.set(f.note.id, f.note.start);
  }
  return etude.frames.map((f) => {
    if (f.type === EventType.NOTE_ON) return f.note.start;
    if (f.type === EventType.CORRECT_DURATION) return noteStart.get(f.correction.targetId) + 1;
    return 0;
  });
}

// Scheduled frame transport. With stopAtCut=true it reproduces the narrative
// truncation: the Piano-II legato frame is delivered one byte short and the
// run parks at the break; runResume() completes it and flushes the tail.
async function runScheduled({ stopAtCut = false } = {}) {
  const token = await resetAll();
  ui.running = true;
  setRunButtons(true);
  setConn('live', stopAtCut ? '流式接收中 · 逼近断流点…' : '按谱面时序接收中…');
  startMeter();

  const times = frameScheduleTimes();
  const wallStart = performance.now();
  const bIdx = etude.frames.findIndex((f) => f.offset === SCEN.bFrameStart);

  for (let i = 0; i < etude.frames.length; i++) {
    if (token !== runToken) return;
    const f = etude.frames[i];
    const wait = wallStart + times[i] - performance.now();
    if (wait > 0) await sleep(wait);
    if (token !== runToken) return;

    if (stopAtCut && i === bIdx) {
      engine.feed(etude.bytes.subarray(f.offset, SCEN.cutOffset)); // frame minus final byte
      await sleep(80);
      if (token !== runToken) return;
      enterBrokenState(token);
      drillCtx = { token, wallStart, times, nextIndex: i + 1 };
      return;
    }
    engine.feed(etude.bytes.subarray(f.offset, f.end));
  }
  finishStream(token);
}

async function runResume() {
  if (!ui.broken || !drillCtx) return;
  const { token, wallStart, times, nextIndex } = drillCtx;
  timeline.stop();
  lighter.reset();
  ui.broken = false;
  $('btn-resume').disabled = true;
  setConn('live', '补全续传中…');
  startMeter();

  // The missing trailing byte completes the torn Piano-II frame.
  engine.feed(etude.bytes.subarray(SCEN.cutOffset, SCEN.bFrameEnd));

  for (let i = nextIndex; i < etude.frames.length; i++) {
    if (token !== runToken) return;
    const f = etude.frames[i];
    const wait = wallStart + times[i] - performance.now();
    if (wait > 0) await sleep(wait);
    if (token !== runToken) return;
    engine.feed(etude.bytes.subarray(f.offset, f.end));
  }
  finishStream(token);
}

async function runFast() {
  const token = await resetAll();
  ui.running = true;
  setRunButtons(true);
  setConn('live', '极速分块灌流中…');
  startMeter();
  const size = Number($('chunk-size').value);
  const chunks = chunkBytes(etude.bytes, size, 11);
  for (const c of chunks) {
    if (token !== runToken) return;
    engine.feed(c);
    await sleep(3);
  }
  finishStream(token);
}

async function runOnce() {
  const token = await resetAll();
  engine.feed(etude.bytes);
  finishStream(token);
}

/* ---------- exports ---------- */

function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportSegments() {
  const status = buildReferenceStatus(engine, REFERENCE);
  const pendingIds = [...status.entries()]
    .filter(([, s]) => s.state === 'pending' || s.state === 'complete-correction-pending')
    .map(([id]) => id);
  const data = serializeSegments(engine, {
    etudeId: etude.meta.id,
    streamState: ui.conn,
    pendingReferenceIds: pendingIds,
    note: 'Each segment has one paired start/end; corrections amend the row in place.',
  });
  downloadText(`kprec-segments-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
    JSON.stringify(data, null, 2), 'application/json;charset=utf-8');
}

function exportReferenceCsv() {
  const status = buildReferenceStatus(engine, REFERENCE);
  downloadText(`etude-reference-status-${Date.now()}.csv`,
    referenceToCsv(etude.reference, status), 'text/csv;charset=utf-8');
}

/* ---------- in-browser verification + perf ---------- */

function renderVerify() {
  const report = runVerification();
  window.__kprecVerifyReport = report;
  const sum = $('verify-summary');
  sum.className = `verify-summary ${report.ok ? 'ok' : 'bad'}`;
  sum.textContent = report.ok
    ? `✓ 全部 ${report.checks.length} 项通过：${report.summary.cuts} 个字节切分点 + ${report.summary.randomTrials} 组随机续传，任意字段中断都只亮完整音，补全后逐键一致`
    : `✕ ${report.checks.filter((c) => !c.pass).length} 项失败，见下方清单`;
  const ul = $('verify-list');
  ul.innerHTML = '';
  for (const c of report.checks) {
    const li = document.createElement('li');
    li.className = c.pass ? 'pass' : 'fail';
    const mark = document.createElement('span');
    mark.className = 'v-mark';
    mark.textContent = c.pass ? '✓' : '✕';
    const body = document.createElement('span');
    body.textContent = c.name;
    if (c.detail) {
      const detail = document.createElement('span');
      detail.className = 'v-detail';
      detail.textContent = c.detail;
      body.appendChild(detail);
    }
    li.append(mark, body);
    ul.appendChild(li);
  }
  return report;
}

function domLightProbe(count) {
  const bytes = generateEventBytes(count);
  const samples = [];
  const probe = new StreamingEngine({
    onEvent(e) {
      if (e.kind !== 'note') return;
      keyboard.press(e.segment.midi, e.segment.piano, e.segment.id);
      keyboard.release(e.segment.midi, e.segment.piano, e.segment.id);
      samples.push(nowMs() - e.completedAt);
    },
  });
  const t0 = nowMs();
  probe.feed(bytes);
  const dt = nowMs() - t0;
  const sorted = samples.slice().sort((a, b) => a - b);
  return {
    count,
    eventsPerSecond: Math.round((count / dt) * 1000),
    p95Ms: Number(percentile(sorted, 95).toFixed(4)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(4)),
  };
}

function runPerfSelfCheck() {
  const out = $('perf-result');
  out.innerHTML = '<div>正在跑 60,000 事件管线 + 20,000 次真实 DOM 点灯探针…</div>';
  setTimeout(() => {
    const core = benchmarkIngestion(60_000);
    const dom = domLightProbe(20_000);
    window.__kprecPerf = { core, dom };
    const coreGate = core.gates.throughput60k && core.gates.p95Under22ms;
    const domGate = dom.p95Ms < 22;
    const cell = (label, value, gate) =>
      `<div class="perf-cell"><span>${label}</span><b>${value}</b>${gate === undefined ? '' :
        `<span class="${gate ? 'gate-ok' : 'gate-bad'}">${gate ? 'PASS' : 'FAIL'}</span>`}</div>`;
    out.innerHTML =
      `<div>核心管线吞吐 <b>${core.eventsPerSecond.toLocaleString()} events/s</b>（门限 60,000） ` +
      `<span class="${core.gates.throughput60k ? 'gate-ok' : 'gate-bad'}">${core.gates.throughput60k ? 'PASS' : 'FAIL'}</span></div>` +
      `<div class="perf-grid">` +
      cell('收齐→亮键 P95（核心）', `${core.latency.p95Ms} ms / 22`, core.gates.p95Under22ms) +
      cell('真实 DOM 点灯 P95', `${dom.p95Ms} ms / 22`, domGate) +
      cell('DOM 探针吞吐', `${dom.eventsPerSecond.toLocaleString()} /s`) +
      cell('核心 P99 / 最大', `${core.latency.p99Ms} / ${core.latency.maxMs} ms`) +
      `</div>` +
      `<div>总体：<span class="${coreGate && domGate ? 'gate-ok' : 'gate-bad'}">${coreGate && domGate ? '达到全部效率预算' : '未达标'}</span></div>`;
  }, 40);
}

/* ---------- UI wiring ---------- */

ensureTable();
buildPlaceholderLanes();
refreshTable();
refreshStats();
updateTimelineUI(0);
requestAnimationFrame(() => updateTimelineUI(0));

$('btn-drill').addEventListener('click', () => runScheduled({ stopAtCut: true }));
$('btn-resume').addEventListener('click', () => runResume());
$('btn-timed').addEventListener('click', () => runScheduled({ stopAtCut: false }));
$('btn-fast').addEventListener('click', () => runFast());
$('btn-once').addEventListener('click', () => runOnce());
$('btn-reset').addEventListener('click', () => resetAll());
$('btn-export-json').addEventListener('click', exportSegments);
$('btn-export-csv').addEventListener('click', exportReferenceCsv);
$('btn-perf').addEventListener('click', runPerfSelfCheck);
$('btn-verify-rerun').addEventListener('click', renderVerify);
$('chunk-size').addEventListener('input', (e) => {
  $('chunk-size-val').textContent = `${e.target.value} B`;
});

$('btn-tl-play').addEventListener('click', async () => {
  if (timeline.playing) {
    timeline.pause();
    return;
  }
  if (ui.running) runToken += 1; // stop any in-flight chunk/schedule loop
  if (engine.getSegments().length === 0) {
    await runOnce();
  }
  lighter.reset();
  timeline.play();
});
$('btn-tl-stop').addEventListener('click', () => {
  timeline.stop();
});
$('speed-select').addEventListener('change', (e) => {
  timeline.speed = Number(e.target.value);
});
$('btn-audio').addEventListener('click', () => {
  const btn = $('btn-audio');
  if (synth.muted) {
    synth.enable();
    btn.textContent = '🔊 声音开';
    btn.setAttribute('aria-pressed', 'true');
  } else {
    synth.disable();
    btn.textContent = '🔇 声音关';
    btn.setAttribute('aria-pressed', 'false');
  }
});
$('progress-track').addEventListener('click', (ev) => {
  const r = ev.currentTarget.getBoundingClientRect();
  const p = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
  timeline.seek(p * TOTAL_MS);
});

// FPS pill.
let fpsFrames = 0;
let fpsLast = performance.now();
function fpsLoop(ts) {
  fpsFrames += 1;
  if (ts - fpsLast >= 500) {
    $('fps-pill').textContent = `rAF ${Math.round((fpsFrames * 1000) / (ts - fpsLast))} fps`;
    fpsFrames = 0;
    fpsLast = ts;
  }
  requestAnimationFrame(fpsLoop);
}
requestAnimationFrame(fpsLoop);

// Run the shared acceptance suite in-page and auto-start the scripted break.
renderVerify();
setTimeout(() => runScheduled({ stopAtCut: true }), 350);

// Hooks for automated browser checks / debugging.
window.__kprec = {
  etude,
  REFERENCE,
  state: ui,
  engine: () => engine,
  keyboard,
  timeline,
  synth,
  runDrill: () => runScheduled({ stopAtCut: true }),
  runResume,
  runOnce,
  runFast,
  runTimed: () => runScheduled({ stopAtCut: false }),
  reset: resetAll,
  renderVerify,
  runPerfSelfCheck,
  get verifyReport() {
    return window.__kprecVerifyReport || null;
  },
  get perfReport() {
    return window.__kprecPerf || null;
  },
};
