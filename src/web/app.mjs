// Keyboard replay window controller. Uses the same isomorphic core modules as
// the Node validation suite, so what the browser renders is what `npm test`
// verifies.
import { buildEtude, REFERENCE, chunkBytes } from '../core/etude.mjs';
import { buildKeyLayout, PIANO_SHORT, midiToName } from '../core/notes.mjs';
import { StreamingEngine, KeyLighter } from '../core/engine.mjs';
import { serializeSegments, referenceToCsv } from '../core/segments.mjs';
import { runVerification, buildReferenceStatus } from '../core/verify.mjs';
import {
  benchmarkIngestion,
  generateEventBytes,
  percentile,
} from '../core/perf.mjs';
import { nowMs, EventType, encodeNoteFrame, encodeCorrectionFrame, concatBytes } from '../core/protocol.mjs';
import { PianoSynth } from './audio.mjs';
import {
  HAND_LEFT,
  HAND_RIGHT,
  HAND_LABELS,
  FINGER_LABELS,
  buildHandTimeline,
  groupByOnset,
  scoreHandTrack,
  summarizeScore,
  resolveAssignment,
  StudentTrackRecorder,
} from '../core/practice.mjs';
import { runHandAcceptance } from '../core/hand-acceptance.mjs';
import { benchmarkHandScoring } from '../core/hand-bench.mjs';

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
    this.handHolders = new Map(); // midi -> Map<token, { hand, finger }>
    this.handMuted = { [HAND_LEFT]: false, [HAND_RIGHT]: false };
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
      const fingers = document.createElement('span');
      fingers.className = 'key-fingers';
      el.appendChild(fingers);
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
    this.clearHands();
  }

  litMidiSet() {
    return [...this.holders.keys()];
  }

  /* ---- Hand/finger signal layer (orthogonal to the piano light layer) ---- */

  pressHand(midi, hand, token, finger = 0) {
    const el = this.keys.get(midi);
    if (!el) return;
    let map = this.handHolders.get(midi);
    if (!map) {
      map = new Map();
      this.handHolders.set(midi, map);
    }
    map.set(token, { hand: Number(hand) === HAND_RIGHT ? HAND_RIGHT : HAND_LEFT, finger: Number(finger) || 0 });
    this._paintHand(midi, el);
  }

  releaseHand(midi, token) {
    const map = this.handHolders.get(midi);
    if (!map) return;
    map.delete(token);
    if (map.size === 0) this.handHolders.delete(midi);
    const el = this.keys.get(midi);
    if (el) this._paintHand(midi, el);
  }

  _paintHand(midi, el = this.keys.get(midi)) {
    if (!el) return;
    const map = this.handHolders.get(midi);
    const entries = map ? [...map.values()] : [];
    const hasL = entries.some((e) => e.hand === HAND_LEFT);
    const hasR = entries.some((e) => e.hand === HAND_RIGHT);
    el.classList.toggle('lit-hand-l', hasL && !hasR);
    el.classList.toggle('lit-hand-r', hasR && !hasL);
    el.classList.toggle('lit-hand-dual', hasL && hasR);
    el.classList.toggle('hand-muted-l', hasL && !!this.handMuted[HAND_LEFT]);
    el.classList.toggle('hand-muted-r', hasR && !!this.handMuted[HAND_RIGHT]);
    const badges = el.querySelector('.key-fingers');
    if (badges) {
      badges.innerHTML = '';
      for (const e of entries) {
        const i = document.createElement('i');
        i.className = `fb ${e.hand === HAND_RIGHT ? 'fb-r' : 'fb-l'}`;
        i.textContent = e.finger >= 1 && e.finger <= 5 ? String(e.finger) : '·';
        i.title = `${HAND_LABELS[e.hand]} 指法 ${e.finger || '未指定'}`;
        badges.appendChild(i);
      }
    }
  }

  setHandMuted(hand, muted) {
    const h = Number(hand) === HAND_RIGHT ? HAND_RIGHT : HAND_LEFT;
    this.handMuted[h] = !!muted;
    for (const midi of this.handHolders.keys()) this._paintHand(midi);
  }

  clearHands() {
    this.handHolders.clear();
    for (const el of this.keys.values()) {
      el.classList.remove('lit-hand-l', 'lit-hand-r', 'lit-hand-dual', 'hand-muted-l', 'hand-muted-r');
      const badges = el.querySelector('.key-fingers');
      if (badges) badges.innerHTML = '';
    }
  }

  tapHand(midi, hand) {
    const el = this.keys.get(midi);
    if (!el) return;
    const cls = Number(hand) === HAND_RIGHT ? 'tap-hand-r' : 'tap-hand-l';
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), 220);
  }
}

/* ---------------- Timeline playback ---------------- */

class TimelinePlayer {
  constructor({ view, synth, getSegments, totalMs, onTick, onStateChange, resolveHand = null, isHandMuted = null }) {
    this.view = view;
    this.synth = synth;
    this.getSegments = getSegments;
    this.totalMs = totalMs;
    this.onTick = onTick || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.resolveHand = resolveHand;
    this.isHandMuted = isHandMuted;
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

  _assignment(s) {
    if (this.resolveHand) return this.resolveHand(s) || { hand: s.hand ?? 0, finger: s.finger ?? 0 };
    return { hand: s.hand ?? 0, finger: s.finger ?? 0 };
  }

  _audible(s, a) {
    return !(this.isHandMuted && this.isHandMuted(a.hand));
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
        this.view.releaseHand?.(s.midi, this.token(id));
        this.synth.noteOff(this.token(id));
      }
    }
    for (const [id, s] of nowActive) {
      if (!this.active.has(id)) {
        const a = this._assignment(s);
        this.view.press(s.midi, s.piano, this.token(id));
        this.view.pressHand?.(s.midi, a.hand, this.token(id), a.finger);
        if (this._audible(s, a)) this.synth.noteOn(this.token(id), s.midi, s.velocity);
      }
    }
    this.active = nowActive;
  }

  _releaseActive() {
    for (const s of this.active.values()) {
      this.view.release(s.midi, s.piano, this.token(s.id));
      this.view.releaseHand?.(s.midi, this.token(s.id));
      this.synth.noteOff(this.token(s.id), true);
    }
    this.active.clear();
  }
}

/* ---------------- Application wiring ---------------- */

const keyboard = new KeyboardView($('keyboard'), {
  onTap: (midi) => handleKeyboardTap(midi),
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

/* ---------- Hand split state (teacher overrides + student practice) ---------- */

// Teacher edits live only as an id -> { hand, finger } projection override;
// the stream-authored fields in etude.sequence stay the wire default and the
// export re-encodes the effective assignment into fresh NOTE_ON frames.
const handOverrides = new Map();
const handMuted = { [HAND_LEFT]: false, [HAND_RIGHT]: false };
const practice = {
  active: false,
  hand: HAND_RIGHT,
  recorder: new StudentTrackRecorder(),
  report: null,
  view: null,
};
let handAcceptanceReport = null;
let handPerfReport = null;

function effectiveAssignment(seg) {
  return resolveAssignment(seg, handOverrides);
}

const timeline = new TimelinePlayer({
  view: keyboard,
  synth,
  getSegments: () => engine.getSegments(),
  totalMs: TOTAL_MS,
  onTick: updateTimelineUI,
  onStateChange: setPlayButtonState,
  resolveHand: effectiveAssignment,
  isHandMuted: (hand) => !!handMuted[hand],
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
      `<td class="hand-cell"></td>` +
      `<td class="finger-cell"></td>` +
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
      handCell: tr.querySelector('.hand-cell'),
      fingerCell: tr.querySelector('.finger-cell'),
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
    const assignment = resolveAssignment(r, handOverrides);
    ref.handCell.textContent = HAND_LABELS[assignment.hand];
    ref.handCell.className = `hand-cell h${assignment.hand}`;
    ref.fingerCell.textContent = assignment.finger >= 1 && assignment.finger <= 5
      ? `${assignment.finger} ${FINGER_SHORT[assignment.finger]}`
      : '未指定';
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
  const hph = $('hand-playhead');
  const htrack = $('hand-lane-0');
  const hbody = $('hand-lanes-body');
  if (hph && htrack && hbody) {
    const htr = htrack.getBoundingClientRect();
    const hbr = hbody.getBoundingClientRect();
    if (htr.width > 0) {
      hph.style.display = 'block';
      hph.style.left = `${htr.left - hbr.left + htr.width * (t / TOTAL_MS)}px`;
    }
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

/* ---------- Hand split editor / lanes / practice / gates ---------- */

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function downloadBytes(filename, bytes, mime) {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function handleKeyboardTap(midi) {
  if (!synth.muted) synth.noteOn(`manual-${midi}-${performance.now()}`, midi, 85);
  if (practice.active) {
    practice.recorder.add(timeline.t, midi);
    $('practice-count').textContent = String(practice.recorder.count);
    keyboard.tapHand(midi, practice.hand);
  }
}

const FINGER_SHORT = ['–', '拇指', '食指', '中指', '无名指', '小指'];

function handTimeline() {
  return buildHandTimeline(REFERENCE, handOverrides);
}

/* ----- Teacher chord editor ----- */

let handChordGroups = [];

function buildHandChordGroups() {
  const base = buildHandTimeline(REFERENCE);
  return groupByOnset(base.notes).filter((g) => g.notes.length >= 2);
}

function buildHandEditor() {
  handChordGroups = buildHandChordGroups();
  const sel = $('editor-chord-select');
  sel.innerHTML = '';
  handChordGroups.forEach((g, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = `${g.notes[0].group || '同时起奏组'} @${g.start}ms · ${g.notes.length} 音`;
    sel.appendChild(opt);
  });
  renderHandEditor();
}

function renderHandEditor() {
  const box = $('hand-editor-notes');
  const idx = Math.max(0, Number($('editor-chord-select').value) || 0);
  const group = handChordGroups[idx];
  if (!group) {
    box.innerHTML = '<div class="editor-summary">没有可编排的和弦组。</div>';
    return;
  }
  box.innerHTML = '';
  for (const n of group.notes) {
    const a = resolveAssignment(n, handOverrides);
    const row = document.createElement('div');
    row.className = 'editor-note';
    row.dataset.editRow = String(n.id);

    const head = document.createElement('div');
    head.className = 'en-head';
    head.innerHTML =
      `<span class="en-name">${escapeHtml(n.name)}</span>` +
      `<span class="en-id">#${n.id}</span>` +
      `<span class="en-piano">琴${n.piano + 1}</span>` +
      `<span class="en-stream stream-${a.hand === HAND_RIGHT ? 'r' : 'l'}">流内 ${HAND_LABELS[a.hand]}${a.finger >= 1 && a.finger <= 5 ? ` · ${a.finger} 指` : ''}</span>`;

    const controls = document.createElement('div');
    controls.className = 'en-controls';

    const seg = document.createElement('div');
    seg.className = 'hand-seg';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', `#${n.id} ${n.name} 手别`);
    for (const h of [HAND_LEFT, HAND_RIGHT]) {
      const b = document.createElement('button');
      b.type = 'button';
      b.dataset.editId = String(n.id);
      b.dataset.editHand = String(h);
      b.className = a.hand === h ? (h === HAND_RIGHT ? 'active-r' : 'active-l') : '';
      b.textContent = HAND_LABELS[h];
      seg.appendChild(b);
    }

    const finger = document.createElement('select');
    finger.className = 'edit-finger';
    finger.dataset.editId = String(n.id);
    finger.setAttribute('aria-label', `#${n.id} ${n.name} 指法`);
    for (let f = 0; f <= 5; f++) {
      const o = document.createElement('option');
      o.value = String(f);
      o.textContent = FINGER_LABELS[f];
      if (a.finger === f) o.selected = true;
      finger.appendChild(o);
    }

    controls.append(seg, finger);
    row.append(head, controls);
    box.appendChild(row);
  }
}

function applyHandAssignment(id, patch) {
  const r = REFERENCE.find((x) => x.id === id);
  if (!r) return;
  const cur = handOverrides.get(id) || { hand: r.hand, finger: r.finger };
  handOverrides.set(id, {
    hand: patch.hand !== undefined ? Number(patch.hand) : cur.hand,
    finger: patch.finger !== undefined ? Number(patch.finger) : cur.finger,
  });
  applyHandOverrides();
}

function applyHandOverrides() {
  renderHandEditor();
  renderHandLanes();
  renderHandMeta();
  refreshTable();
  timeline.seek(timeline.t);
}

$('editor-chord-select').addEventListener('change', renderHandEditor);
$('hand-editor-notes').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-edit-hand]');
  if (!btn) return;
  applyHandAssignment(Number(btn.dataset.editId), { hand: Number(btn.dataset.editHand) });
});
$('hand-editor-notes').addEventListener('change', (e) => {
  const sel = e.target.closest('select.edit-finger');
  if (!sel) return;
  applyHandAssignment(Number(sel.dataset.editId), { finger: Number(sel.value) });
});
$('btn-hand-assign-reset').addEventListener('click', () => {
  handOverrides.clear();
  applyHandOverrides();
});

/* ----- Hand-separated lanes + counts + switch note ----- */

const HAND_LANE_PITCH = 23;
const HAND_LANE_TOP0 = 3;

function renderHandLanes() {
  const tl = handTimeline();
  for (const h of [HAND_LEFT, HAND_RIGHT]) {
    const track = $(`hand-lane-${h}`);
    track.innerHTML = '';
    const rows = tl.byHand[h].slice().sort((a, b) => a.start - b.start || a.id - b.id);
    const stackEnds = [];
    const stackOf = new Map();
    let depth = 1;
    for (const n of rows) {
      let stack = stackEnds.findIndex((end) => end <= n.start);
      if (stack === -1) {
        stack = stackEnds.length;
        stackEnds.push(n.end);
      } else {
        stackEnds[stack] = n.end;
      }
      stackOf.set(n.id, stack);
      depth = Math.max(depth, stack + 1);
    }
    track.style.height = `${HAND_LANE_TOP0 + (depth - 1) * HAND_LANE_PITCH + 20 + 5}px`;
    for (const n of rows) {
      const el = document.createElement('div');
      el.className = `lane-bar hand-bar h${h}`;
      el.dataset.id = String(n.id);
      el.style.left = `${(n.start / TOTAL_MS) * 100}%`;
      el.style.width = `${Math.max(0.8, (n.duration / TOTAL_MS) * 100)}%`;
      el.style.top = `${HAND_LANE_TOP0 + stackOf.get(n.id) * HAND_LANE_PITCH}px`;
      const name = document.createElement('span');
      name.textContent = n.name;
      const badge = document.createElement('span');
      badge.className = 'bar-finger';
      badge.textContent = n.finger >= 1 && n.finger <= 5 ? String(n.finger) : '–';
      el.append(name, badge);
      const refRow = REFERENCE.find((r) => r.id === n.id);
      el.title =
        `#${n.id} ${HAND_LABELS[h]} ${n.name} 指法${n.finger || '未指定'} ` +
        `[${n.start}, ${n.end}) ms / ${n.duration}ms` +
        (refRow?.corrected ? `（CORRECT_DURATION 更正，原 ${refRow.originalDuration}ms）` : '') +
        (handOverrides.has(n.id) ? ' · 教师覆盖分配' : ' · 流内分配');
      track.appendChild(el);
    }
  }
}

function renderHandMeta() {
  const tl = handTimeline();
  const l = tl.byHand[HAND_LEFT].length;
  const r = tl.byHand[HAND_RIGHT].length;
  $('hand-count-l').textContent = String(l);
  $('hand-count-r').textContent = String(r);
  $('hand-lane-total').textContent = (TOTAL_MS / 1000).toFixed(1);
  $('hand-meta').textContent = `有效分配 ${tl.count} 音 · 左 ${l} / 右 ${r} · 教师覆盖 ${handOverrides.size} 处`;
  $('hand-assign-summary').textContent = handOverrides.size
    ? `已改 ${handOverrides.size} 个音（页面投影；导出时写入事件流尾字节）`
    : '当前为事件流内原始分配';
}

$('hand-switch-note').innerHTML =
  `同音换手 <b>#29 左手 4 指 → #30 右手 1 指</b>（同为 MIDI 64 / E4）：#29 起 8200ms、原时值 1400ms，` +
  `CORRECT_DURATION 把时值更正为 2600ms，前一只手的长音按原计划在 <b>10800ms</b> 正常结束` +
  `（32 和弦验收场景的等价长音终于 13300ms，假时钟断言释放时刻）；#30 右手音 8800–10300ms 正常起止。`;

/* ----- Mute / practice hand selection ----- */

function setHandMutedState(hand, muted) {
  const h = Number(hand) === HAND_RIGHT ? HAND_RIGHT : HAND_LEFT;
  handMuted[h] = !!muted;
  keyboard.setHandMuted(h, handMuted[h]);
  const btn = h === HAND_LEFT ? $('btn-mute-left') : $('btn-mute-right');
  btn.setAttribute('aria-pressed', String(handMuted[h]));
  const ico = btn.querySelector('.mute-ico');
  if (ico) ico.textContent = handMuted[h] ? '🔇' : '🔊';
  const textNode = [...btn.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim().length > 0);
  if (textNode) {
    textNode.textContent = h === HAND_LEFT
      ? (handMuted[h] ? ' 左手已静音' : ' 左手放音')
      : (handMuted[h] ? ' 右手已静音' : ' 右手放音');
  }
  $(`hand-lane-${h}`).classList.toggle('is-muted', handMuted[h]);
}

function setPracticeHand(hand) {
  practice.hand = Number(hand) === HAND_LEFT ? HAND_LEFT : HAND_RIGHT;
  document.querySelectorAll('.seg-btn[data-practice-hand]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.practiceHand) === practice.hand);
  });
  if (!practice.active) {
    const st = $('practice-status');
    st.textContent = `已选：${HAND_LABELS[practice.hand]}练习（回放时只评这一手）`;
    st.className = 'practice-status';
  }
}

document.querySelectorAll('.seg-btn[data-practice-hand]').forEach((b) => {
  b.addEventListener('click', () => setPracticeHand(Number(b.dataset.practiceHand)));
});
$('btn-mute-left').addEventListener('click', () => setHandMutedState(HAND_LEFT, !handMuted[HAND_LEFT]));
$('btn-mute-right').addEventListener('click', () => setHandMutedState(HAND_RIGHT, !handMuted[HAND_RIGHT]));
$('preset-practice-r').addEventListener('click', () => {
  setHandMutedState(HAND_LEFT, true);
  setHandMutedState(HAND_RIGHT, false);
  setPracticeHand(HAND_RIGHT);
});
$('preset-practice-l').addEventListener('click', () => {
  setHandMutedState(HAND_RIGHT, true);
  setHandMutedState(HAND_LEFT, false);
  setPracticeHand(HAND_LEFT);
});

/* ----- Practice session + scoring ----- */

async function startPractice() {
  if (practice.active) return;
  runToken += 1; // cancel any in-flight scripted stream drill
  if (engine.getSegments().length < REFERENCE.length) {
    await runOnce();
  }
  practice.recorder.reset();
  practice.report = null;
  practice.view = null;
  practice.active = true;
  $('practice-count').textContent = '0';
  const status = $('practice-status');
  status.textContent = `练习中：${HAND_LABELS[practice.hand]} · 跟着回放弹本手`;
  status.className = 'practice-status live';
  $('btn-practice-start').disabled = true;
  $('btn-practice-stop').disabled = false;
  $('btn-hand-export-score').disabled = true;
  $('practice-score').innerHTML =
    '<div class="practice-empty">回放已开始：在上方 37 键键盘上弹奏所选手的音。击键按时间线时钟记录，结束后统一评分。</div>';
  lighter.reset();
  timeline.stop();
  timeline.seek(0);
  timeline.play();
}

function stopPractice() {
  if (!practice.active) return;
  practice.active = false;
  timeline.stop();
  const notes = handTimeline().byHand[practice.hand];
  const windowMs = Number($('score-window').value) || 160;
  const report = scoreHandTrack({
    hand: practice.hand,
    notes,
    presses: practice.recorder.presses,
    windowMs,
  });
  practice.report = report;
  practice.view = summarizeScore(report, { wrongLimit: 200 });
  $('btn-practice-start').disabled = false;
  $('btn-practice-stop').disabled = true;
  $('btn-hand-export-score').disabled = false;
  const status = $('practice-status');
  status.textContent = `评分完成 · ${report.score} 分（命中 ${report.hitCount}/${report.targetCount}）`;
  status.className = 'practice-status done';
  renderPracticeScore();
}

function scoreLine(p, kind) {
  if (kind === 'wrong-key') {
    const expected = (p.expectedMidis || []).map((m) => midiToName(m)).join('/');
    return `<div class="score-line wrong-key"><span class="score-tag">错键·归${escapeHtml(p.attributedHand)}</span>` +
      `<span>${escapeHtml(p.name)} ${p.midi} @${Math.round(p.t)}ms；和弦@${p.chordStart}ms 本手应弹 ${escapeHtml(expected)}（Δ${p.deltaToChordMs}ms）</span></div>`;
  }
  if (kind === 'extra') {
    return `<div class="score-line extra"><span class="score-tag">游离</span><span>${escapeHtml(p.name)} ${p.midi} @${Math.round(p.t)}ms，不在任何本手和弦窗口</span></div>`;
  }
  return `<div class="score-line deferred"><span class="score-tag">暂挂</span><span>${escapeHtml(p.name || '')} ${p.midi} @${Math.round(p.t)}ms；目标音号/字段未收齐，未判错</span></div>`;
}

function renderPracticeScore() {
  const box = $('practice-score');
  const r = practice.report;
  const v = practice.view;
  if (!r || !v) {
    box.innerHTML = '<div class="practice-empty">尚无成绩。</div>';
    return;
  }
  const grade = r.score >= 85 ? '' : r.score >= 60 ? 'grade-mid' : 'grade-low';
  let html =
    `<div class="score-head">` +
    `<div class="score-ring ${grade}" style="--pct:${r.score}">${r.score}</div>` +
    `<div class="score-counts">` +
    `<div class="sc-cell sc-hit"><b>${v.hitCount}</b><span>命中</span></div>` +
    `<div class="sc-cell sc-miss"><b>${v.missCount}</b><span>漏音</span></div>` +
    `<div class="sc-cell sc-wrong"><b>${v.wrongKeyCount}</b><span>按错键</span></div>` +
    `<div class="sc-cell sc-extra"><b>${v.extraCount}</b><span>游离击键</span></div>` +
    `<div class="sc-cell sc-defer"><b>${v.deferredCount}</b><span>暂挂</span></div>` +
    `<div class="sc-cell"><b>${r.targetCount}</b><span>${r.handLabel}目标</span></div>` +
    `</div></div><div class="score-lists">`;

  const wrongs = v.wrongPreview.filter((p) => p.kind === 'wrong-key');
  const extras = v.wrongPreview.filter((p) => p.kind === 'extra');
  const deferred = r.deferredPresses.slice(0, 50);
  const misses = v.missNotes;

  if (wrongs.length) {
    html += `<div class="score-section-title">按错键（每条都老老实实归到${r.handLabel}本手）</div><div class="score-list">`;
    html += wrongs.slice(0, 30).map((p) => scoreLine(p, 'wrong-key')).join('');
    if (wrongs.length > 30) html += `<div class="score-more">其余 ${wrongs.length - 30} 条见导出 JSON</div>`;
    html += `</div>`;
  }
  if (misses.length) {
    html += `<div class="score-section-title">漏音（按流内指法提示）</div><div class="score-list">`;
    html += misses.slice(0, 30).map((n) =>
      `<div class="score-line miss"><span class="score-tag">漏音</span><span>#${n.id} ${escapeHtml(n.name)} @${n.start}ms · 指法 ${n.finger >= 1 && n.finger <= 5 ? n.finger : '未指定'} · 应止 ${n.end}ms</span></div>`).join('');
    if (misses.length > 30) html += `<div class="score-more">其余 ${misses.length - 30} 条见导出 JSON</div>`;
    html += `</div>`;
  }
  if (extras.length) {
    html += `<div class="score-section-title">游离击键</div><div class="score-list">`;
    html += extras.slice(0, 20).map((p) => scoreLine(p, 'extra')).join('');
    html += `</div>`;
  }
  if (deferred.length) {
    html += `<div class="score-section-title">流尾半音号暂挂（不误判）</div><div class="score-list">`;
    html += deferred.map((p) => scoreLine(p, 'deferred')).join('');
    html += `</div>`;
  }
  if (!wrongs.length && !misses.length && !extras.length && !deferred.length) {
    html += `<div class="practice-empty">全部 ${r.targetCount} 个本手目标命中，没有错键/漏音/游离。</div>`;
  }
  html += `</div>`;
  box.innerHTML = html;
}

$('btn-practice-start').addEventListener('click', () => { startPractice().catch((err) => {
  const st = $('practice-status');
  st.textContent = `启动失败：${err.message}`;
  st.className = 'practice-status';
}); });
$('btn-practice-stop').addEventListener('click', stopPractice);
$('btn-hand-export-score').addEventListener('click', () => {
  if (!practice.report) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    windowMs: Number($('score-window').value) || 160,
    overrides: [...handOverrides.entries()].map(([id, a]) => ({ id, ...a })),
    report: practice.report,
    view: practice.view,
  };
  downloadText(`hand-practice-${practice.hand === HAND_RIGHT ? 'right' : 'left'}-${Date.now()}.json`,
    JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
});

/* ----- Export teacher stream with effective hand/finger bytes ----- */

function exportAssignedStream() {
  const parts = [];
  let seq = 0;
  for (const op of etude.sequence) {
    if (op.op === 'note') {
      const a = resolveAssignment(op, handOverrides);
      parts.push(encodeNoteFrame({ ...op, hand: a.hand, finger: a.finger }, seq++));
    } else if (op.op === 'correct') {
      parts.push(encodeCorrectionFrame({ targetId: op.target, duration: op.duration, piano: op.piano }, seq++));
    }
  }
  downloadBytes(`etude-hand-assigned-${Date.now()}.kprec`, concatBytes(parts), 'application/octet-stream');
}
$('btn-hand-export-stream').addEventListener('click', exportAssignedStream);

/* ----- In-page acceptance + performance gates ----- */

function renderHandAcceptance(report) {
  const box = $('hand-accept-result');
  box.dataset.ok = report.ok ? 'true' : 'false';
  const s = report.summary || {};
  const sc = s.score || {};
  const passed = report.checks.filter((c) => c.pass).length;
  const head = report.ok
    ? `✓ 验收通过 ${passed}/${report.checks.length} 项 · 32 交叉指法和弦 · 学生轨 ${s.studentKeystrokes} 击 · 命中 ${sc.hits} / 漏 ${sc.misses} / 错键 ${sc.wrongKeys} / 游离 ${sc.extras} · 910 字段切分点全等`
    : `✕ 验收失败：${passed}/${report.checks.length} 项通过`;
  let html = `<div class="ha-summary">${escapeHtml(head)}</div><ul class="hand-check-list">`;
  for (const c of report.checks) {
    const detail = c.detail ? String(c.detail) : '';
    const clipped = detail.length > 200 ? `${detail.slice(0, 200)}…` : detail;
    html += `<li class="${c.pass ? 'pass' : 'fail'}"${detail ? ` title="${escapeHtml(detail)}"` : ''}>` +
      `<span class="hc-mark">${c.pass ? '✓' : '✕'}</span><span>${escapeHtml(c.name)}` +
      (clipped ? `<span class="hc-detail">${escapeHtml(clipped)}</span>` : '') +
      `</span></li>`;
  }
  html += `</ul>`;
  box.innerHTML = html;
}

async function runHandAcceptanceInPage() {
  const box = $('hand-accept-result');
  box.dataset.ok = '';
  box.innerHTML = '<div class="ha-summary">正在浏览器内运行 32 和弦验收（910 个音号/指法切分点 + 60 组随机续传 + 半音号尾帧 + 换手长音假时钟）…</div>';
  await sleep(40);
  try {
    const report = runHandAcceptance();
    handAcceptanceReport = report;
    window.__kprecHandAcceptance = report;
    renderHandAcceptance(report);
  } catch (err) {
    handAcceptanceReport = { ok: false, error: String(err && err.stack || err) };
    window.__kprecHandAcceptance = handAcceptanceReport;
    box.dataset.ok = 'false';
    box.innerHTML = `<div class="ha-summary">✕ 浏览器内验收抛错：${escapeHtml(err.message)}</div>`;
  }
}

function renderHandPerf(browser, nodeDual) {
  const box = $('hand-perf-result');
  const ok = !!browser && browser.ok && (!nodeDual || nodeDual.ok);
  box.dataset.ok = ok ? 'true' : 'false';
  if (!browser) {
    box.innerHTML = '<div class="hp-summary">✕ 浏览器基准运行失败</div>';
    return;
  }
  const c = browser.counts;
  const cell = (label, value, gate) =>
    `<div class="hp-cell"><span>${label}</span><b>${escapeHtml(String(value))}</b>` +
    (gate === undefined ? '' : `<div class="${gate ? 'gate-ok' : 'gate-bad'}">${gate ? 'PASS' : 'FAIL'}</div>`) + `</div>`;
  let html =
    `<div class="hp-summary">浏览器主线程 100,000 击键回看：${browser.elapsedMs} ms / 门限 ${browser.gateMs} ms · 逐音标注 ${browser.annotationMatch ? '完全一致 ✓' : '不一致 ✕'}</div>` +
    `<div class="hp-grid">` +
    cell('总耗时 score+view+JSON', `${browser.elapsedMs} ms`, browser.ok) +
    cell('纯评分', `${browser.scoreMs} ms`) +
    cell('命中 / 漏音', `${c.hits} / ${c.misses}`) +
    cell('错键 / 游离', `${c.wrongKeys} / ${c.extras}`) +
    `</div>`;
  if (nodeDual) {
    const eq = nodeDual.equivalence && nodeDual.equivalence.left && nodeDual.equivalence.right;
    const anno = nodeDual.annotationMatch && nodeDual.annotationMatch.left && nodeDual.annotationMatch.right;
    html += `<div class="hp-note">Node 双核 worker（两手各占一核）：墙钟 <b>${nodeDual.wallMs} ms</b>` +
      `（两分区串行 ${nodeDual.serialMs} ms）· 与串行 canonical 等价 ${eq ? '✓' : '✕'} · 逐音标注 ${anno ? '✓' : '✕'} · cores=${nodeDual.cores}</div>`;
  } else {
    html += '<div class="hp-note">未取到 Node 双核报告；终端运行 <code>npm run hand-perf</code> 生成 reports/hand-perf.json 后，这里会自动展示双核墙钟与等价性。</div>';
  }
  box.innerHTML = html;
}

async function runHandPerfInPage() {
  const box = $('hand-perf-result');
  box.dataset.ok = '';
  box.innerHTML = '<div class="hp-summary">正在浏览器内跑 100,000 击键评分并核对逐音标注…</div>';
  await sleep(40);
  let browser = null;
  try {
    browser = benchmarkHandScoring(100_000);
  } catch (err) {
    box.dataset.ok = 'false';
    box.innerHTML = `<div class="hp-summary">✕ 浏览器性能基准抛错：${escapeHtml(err.message)}</div>`;
    return;
  }
  let nodeDual = null;
  try {
    const resp = await fetch('/reports/hand-perf.json', { cache: 'no-store' });
    if (resp.ok) {
      const artifact = await resp.json();
      nodeDual = artifact.dualCore || null;
    }
  } catch {
    nodeDual = null;
  }
  handPerfReport = { browser, nodeDual };
  window.__kprecHandPerf = handPerfReport;
  renderHandPerf(browser, nodeDual);
}

$('btn-hand-accept').addEventListener('click', runHandAcceptanceInPage);
$('btn-hand-accept-rerun').addEventListener('click', runHandAcceptanceInPage);
$('btn-hand-perf').addEventListener('click', runHandPerfInPage);
$('btn-hand-perf-rerun').addEventListener('click', runHandPerfInPage);

buildHandEditor();
renderHandLanes();
renderHandMeta();
setPracticeHand(HAND_RIGHT);
setTimeout(() => {
  runHandAcceptanceInPage();
  runHandPerfInPage();
}, 700);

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
  get handAcceptanceReport() {
    return handAcceptanceReport || window.__kprecHandAcceptance || null;
  },
  get handPerfReport() {
    return handPerfReport || window.__kprecHandPerf || null;
  },
  hand: {
    get overrides() { return handOverrides; },
    get muted() { return { ...handMuted }; },
    get practiceHand() { return practice.hand; },
    setAssignment(id, hand, finger) {
      applyHandAssignment(Number(id), { hand: Number(hand), finger: Number(finger) });
    },
    resetAssignments() {
      handOverrides.clear();
      applyHandOverrides();
    },
    buildTimeline: () => handTimeline(),
    runAcceptance: runHandAcceptanceInPage,
    runPerf: runHandPerfInPage,
    setMute: (h, m) => setHandMutedState(h, m),
    setPracticeHand,
    start: startPractice,
    stop: stopPractice,
    practice: {
      get active() { return practice.active; },
      recorder: practice.recorder,
      addPress: (midi, t) => practice.recorder.add(t ?? timeline.t, midi),
      score: () => practice.report,
      view: () => practice.view,
    },
  },
};
