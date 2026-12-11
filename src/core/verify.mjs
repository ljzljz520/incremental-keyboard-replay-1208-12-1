// Framework-agnostic acceptance verification. The exact same checks run in
// `npm test` (Node) and in the browser page's self-check panel.

import { buildEtude, REFERENCE } from './etude.mjs';
import {
  parseAllFrames,
  EventType,
  encodeNoteFrame,
  encodeCorrectionFrame,
  concatBytes,
} from './protocol.mjs';
import { StreamingEngine } from './engine.mjs';
import { checkSegmentInvariants, serializeSegments, unionCoverageMs } from './segments.mjs';

function makeEngineWithEvents() {
  const events = [];
  const engine = new StreamingEngine({ onEvent: (e) => events.push(e) });
  return { engine, events };
}

function rawNoteById(bytes) {
  const parsed = parseAllFrames(bytes);
  const map = new Map();
  for (const f of parsed.frames) {
    if (f.type === EventType.NOTE_ON) map.set(f.note.id, { frame: f, raw: { ...f.note }, piano: f.piano });
  }
  return map;
}

function deepEqualRows(a, b) {
  return a.id === b.id && a.piano === b.piano && a.midi === b.midi && a.name === b.name &&
    a.start === b.start && a.end === b.end && a.duration === b.duration &&
    a.velocity === b.velocity && !!a.corrected === !!b.corrected &&
    (a.correctionCount || 0) === (b.correctionCount || 0) &&
    (a.hand ?? 0) === (b.hand ?? 0) && (a.finger || 0) === (b.finger || 0);
}

export function buildReferenceStatus(engine, reference = REFERENCE) {
  const status = new Map();
  for (const r of reference) {
    const seg = engine.getSegment(r.id);
    if (!seg) {
      status.set(r.id, { state: 'pending', label: '待续收', detail: `帧未收完整（#${r.order} ${r.pianoLabel} ${r.name}）` });
    } else if (r.corrected && !seg.corrected) {
      status.set(r.id, { state: 'complete-correction-pending', label: '已收 · 更正待达', detail: `${r.name} 原始时值 ${seg.duration}ms，更正帧尚未收齐` });
    } else if (seg.corrected) {
      status.set(r.id, { state: 'corrected', label: '已更正 · 可听', detail: `${r.name} 时值已伸展为 ${seg.duration}ms（止 ${seg.end}ms）` });
    } else {
      status.set(r.id, { state: 'complete', label: '已收完整 · 可听', detail: `${r.name} [${seg.start}, ${seg.end})` });
    }
  }
  return status;
}

// Full acceptance suite. Returns a report; never throws for assertion failures
// (they become failed checks), but throws on internal construction errors.
export function runVerification() {
  const checks = [];
  const record = (name, pass, detail = '') => checks.push({ name, pass: !!pass, detail: String(detail) });
  const etude = buildEtude();
  const { bytes, scenario } = etude;

  // ---- Baseline: one-shot full read ----
  const full = new StreamingEngine();
  full.feed(bytes);
  full.markEnd();
  const fullRows = full.getSegments();
  const rawNotes = rawNoteById(bytes);

  record('练习曲内置 35 个逐音（含 5 个和弦组）', etude.meta.noteCount === 35 && REFERENCE.length === 35,
    `notes=${etude.meta.noteCount} reference=${REFERENCE.length}`);
  record('完整流一次读完解析出 36 帧（35 音 + 1 更正）',
    full.stats.frames === 36 && full.stats.noteFrames === 35 && full.stats.correctionFrames === 1,
    JSON.stringify(full.stats));

  const invariants = checkSegmentInvariants(fullRows);
  record('整曲逐音段全部成对起止且无重复行', invariants.length === 0, invariants.join('; ') || '35 rows OK');

  // Reference table matches the one-shot engine, final (post-correction) truth.
  let refMismatch = 0;
  for (const r of REFERENCE) {
    const seg = full.getSegment(r.id);
    const match = seg && seg.id === r.id && seg.piano === r.piano && seg.midi === r.midi &&
      seg.name === r.name && seg.start === r.start && seg.end === r.end &&
      seg.duration === r.duration && seg.velocity === r.velocity &&
      seg.hand === r.hand && seg.finger === r.finger &&
      seg.corrected === !!r.corrected;
    if (!match) refMismatch++;
  }
  record('参考逐音表与一次读完结果逐键/逐时值一致', refMismatch === 0, `mismatches=${refMismatch}`);

  const corrected29 = full.getSegment(29);
  record('琴一 E4( id29 ) 更正后为单段 [8200,10800) / 2600ms',
    corrected29 && corrected29.corrected && corrected29.duration === 2600 && corrected29.end === 10800 &&
    corrected29.originalDuration === 1400 && corrected29.correctionCount === 1,
    corrected29 ? JSON.stringify({ d: corrected29.duration, end: corrected29.end, c: corrected29.correctionCount }) : 'missing');

  const legato30 = full.getSegment(30);
  record('琴二同音 E4( id30 ) 交错起奏 [8800,10300) / 1500ms',
    legato30 && legato30.piano === 1 && legato30.midi === 64 && legato30.start === 8800 &&
    legato30.end === 10300 && legato30.duration === 1500,
    legato30 ? JSON.stringify({ p: legato30.piano, start: legato30.start, end: legato30.end }) : 'missing');

  // Chord groups share exact start times and all members are present.
  const groups = new Map();
  for (const r of REFERENCE) {
    if (!r.group) continue;
    if (!groups.has(r.group)) groups.set(r.group, []);
    groups.get(r.group).push(r);
  }
  let chordOk = true;
  const chordDetail = [];
  for (const [g, rows] of groups) {
    const starts = new Set(rows.map((r) => r.start));
    const allPresent = rows.every((r) => full.segmentsById.has(r.id));
    const ok = rows.length >= 2 && starts.size === 1 && allPresent;
    chordOk = chordOk && ok;
    chordDetail.push(`${g}:${rows.length}音@${[...starts][0]}ms${ok ? '' : 'BAD'}`);
  }
  record('每个和弦组同时点亮（同起点、成员齐全）', chordOk, chordDetail.join(' | '));

  // Shared-key dual-stream overlap is two distinct segments, never merged.
  const e4Holders = fullRows.filter((s) => s.midi === 64 && s.start >= 8000 && s.start < 9000);
  record('两只琴 E4 同音交错保留为两个独立成对段',
    e4Holders.length === 2 && new Set(e4Holders.map((s) => `${s.piano}:${s.id}`)).size === 2,
    e4Holders.map((s) => `p${s.piano}#${s.id}[${s.start},${s.end})`).join(' '));

  // ---- Exhaustive cut at EVERY byte position ----
  let cutFailures = 0;
  const failureSamples = [];
  let scenarioCutPass = false;
  for (let c = 0; c <= bytes.length; c++) {
    const { engine, events } = makeEngineWithEvents();
    engine.feed(bytes.subarray(0, c));

    // Expected complete NOTE_ON frames at this prefix.
    const expectedIds = [];
    for (const f of etude.frames) {
      if (f.end <= c && f.type === EventType.NOTE_ON) expectedIds.push(f.note.id);
    }
    const emittedNoteIds = events.filter((e) => e.kind === 'note').map((e) => e.segment.id);
    const orderOk = emittedNoteIds.length === expectedIds.length &&
      emittedNoteIds.every((id, i) => id === expectedIds[i]);

    // Every lit note must be a genuine full record identical to the one-shot
    // NOTE_ON payload. Correction amendments mutate duration/end in place, so
    // the immutable payload duration is preserved as originalDuration.
    let fieldsOk = true;
    for (const e of events.filter((e) => e.kind === 'note')) {
      const raw = rawNotes.get(e.segment.id);
      if (!raw || raw.piano !== e.segment.piano ||
        raw.raw.midi !== e.segment.midi || raw.raw.start !== e.segment.start ||
        raw.raw.duration !== e.segment.originalDuration ||
        (raw.raw.hand ?? 0) !== (e.segment.hand ?? 0) ||
        (raw.raw.finger || 0) !== (e.segment.finger || 0)) {
        fieldsOk = false;
      }
    }
    const countOk = engine.stats.noteFrames === expectedIds.length;
    const bufferHoldsPartial = c < bytes.length && engine.framer.bufferedBytes >= 0;

    // Resume with the missing tail and compare final state to one-shot.
    engine.feed(bytes.subarray(c));
    engine.markEnd();
    const finalRows = engine.getSegments();
    let finalOk = finalRows.length === fullRows.length &&
      finalRows.every((s, i) => deepEqualRows(s, fullRows[i]));
    // Event order of notes after resume must match full stream order.
    const allNoteEvents = events.filter((e) => e.kind === 'note').map((e) => e.segment.id);
    const fullNoteOrder = full.order;
    const orderFinalOk = allNoteEvents.length === fullNoteOrder.length &&
      allNoteEvents.every((id, i) => id === fullNoteOrder[i]);

    if (!(orderOk && fieldsOk && countOk && finalOk && orderFinalOk)) {
      cutFailures++;
      if (failureSamples.length < 5) {
        failureSamples.push({ c, orderOk, fieldsOk, countOk, finalOk, orderFinalOk,
          emitted: emittedNoteIds, expected: expectedIds });
      }
    }
    if (c === scenario.cutOffset) {
      const atCut = makeEngineWithEvents();
      atCut.engine.feed(bytes.subarray(0, scenario.cutOffset));
      const cutEvents = atCut.events;
      const cutNoteIds = cutEvents.filter((e) => e.kind === 'note').map((e) => e.segment.id);
      const cutCorrections = cutEvents.filter((e) => e.kind === 'correction');
      const seg29 = atCut.engine.getSegment(29);
      scenarioCutPass =
        atCut.engine.segmentsById.has(30) === false &&
        cutNoteIds.length === 29 &&
        cutNoteIds[28] === 29 &&
        cutCorrections.length === 1 &&
        cutCorrections[0].segment.id === 29 &&
        seg29.corrected && seg29.duration === 2600 && seg29.end === 10800 &&
        atCut.engine.framer.bufferedBytes === scenario.bFrameLength - 1 &&
        scenario.bMissingBytes === 1;
      record('剧本断流点：琴一更正已生效，琴二连音 E4 仅差尾字节且未点亮',
        scenarioCutPass,
        `cut=${scenario.cutOffset}/${bytes.length} held=${atCut.engine.framer.bufferedBytes}B ` +
        `notes=${cutNoteIds.length} corr=${cutCorrections.length} bMissing=${scenario.bMissingBytes}`);

      // Resume exactly from the cut and verify the narrative recovery.
      atCut.engine.feed(bytes.subarray(scenario.cutOffset));
      atCut.engine.markEnd();
      const after = atCut.engine.getSegments();
      record('补全续传后剧本点与一次读完逐键一致（35 段）',
        after.length === 35 && after.every((s, i) => deepEqualRows(s, fullRows[i])),
        `rows=${after.length}`);
    }
  }
  record(`逐字节断流等价校验（${bytes.length + 1} 个切分点，任意字段中断）`,
    cutFailures === 0, `cuts=${bytes.length + 1} failures=${cutFailures}${failureSamples.length ? ' samples=' + JSON.stringify(failureSamples) : ''}`);

  // ---- Random chunking + random cut/resume trials ----
  let randomFailures = 0;
  const TRIALS = 300;
  for (let t = 0; t < TRIALS; t++) {
    let seed = (t + 1) * 2654435761 >>> 0;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const chunk = () => 1 + Math.floor(rnd() * 64);

    // (a) Pure random chunking of the whole stream.
    const e1 = new StreamingEngine();
    let off = 0;
    while (off < bytes.length) { const n = Math.min(chunk(), bytes.length - off); e1.feed(bytes.subarray(off, off + n)); off += n; }
    e1.markEnd();
    const r1 = e1.getSegments();
    const ok1 = r1.length === fullRows.length && r1.every((s, i) => deepEqualRows(s, fullRows[i]));

    // (b) Random cut, prefix delivered in random chunks, suffix likewise.
    const cut = Math.floor(rnd() * (bytes.length + 1));
    const e2 = new StreamingEngine();
    let p = 0;
    while (p < cut) { const n = Math.min(chunk(), cut - p); e2.feed(bytes.subarray(p, p + n)); p += n; }
    const prefixNoteCount = e2.stats.noteFrames;
    p = cut;
    while (p < bytes.length) { const n = Math.min(chunk(), bytes.length - p); e2.feed(bytes.subarray(p, p + n)); p += n; }
    e2.markEnd();
    const r2 = e2.getSegments();
    const ok2 = r2.length === fullRows.length && r2.every((s, i) => deepEqualRows(s, fullRows[i]));
    const subsetOk = e2.stats.noteFrames === 35 && prefixNoteCount <= 35;
    if (!ok1 || !ok2 || !subsetOk) randomFailures++;
  }
  record(`随机分块/随机断点续传校验（${TRIALS} 组）`, randomFailures === 0, `failures=${randomFailures}`);

  // ---- Dedicated overlap / reopen double-count semantics ----
  const overlapBytes = buildOverlapStream();
  const oe = new StreamingEngine();
  oe.feed(overlapBytes);
  oe.markEnd();
  const orows = oe.getSegments();
  const oi = checkSegmentInvariants(orows);
  const s1 = oe.getSegment(1);
  const s2 = oe.getSegment(2);
  const export1 = serializeSegments(oe);
  const piano0Coverage = unionCoverageMs(orows, 0);
  const overlapOk =
    orows.length === 2 &&
    oi.length === 0 &&
    s1.duration === 2000 && s1.end === 2000 && s1.corrected === true &&
    s2.piano === 1 && s2.start === 500 && s2.end === 1500 &&
    export1.totalDurationMs === 3000 && // 2000 (amended A) + 1000 (B), two pianos
    piano0Coverage === 2000;            // A's extended single interval, overlap tail not doubled
  record('长音更正不重开、重叠不重复计数（单段伸展 1000→2000）', overlapOk,
    `rows=${orows.length} total=${export1.totalDurationMs} piano0Coverage=${piano0Coverage} violations=${oi.length}`);

  // Legitimate re-articulation (new id while old note still sounding) stays two rows.
  const reopenBytes = buildReopenStream();
  const re = new StreamingEngine();
  re.feed(reopenBytes); re.markEnd();
  const rrows = re.getSegments();
  record('真实重弹（新 id）保留两条成对段，不误并',
    rrows.length === 2 && checkSegmentInvariants(rrows).length === 0 &&
    rrows[0].end === 1000 && rrows[1].start === 800 && rrows[1].end === 1800,
    rrows.map((s) => `#${s.id}[${s.start},${s.end})`).join(' '));

  const ok = checks.every((c) => c.pass);
  return {
    ok,
    checks,
    summary: {
      bytes: bytes.length,
      frames: etude.frames.length,
      notes: etude.meta.noteCount,
      cuts: bytes.length + 1,
      randomTrials: TRIALS,
      scenarioCut: scenario.cutOffset,
    },
  };
}

function buildOverlapStream() {
  const parts = [];
  let seq = 0;
  parts.push(encodeNoteFrame({ id: 1, piano: 0, midi: 64, start: 0, duration: 1000, velocity: 80 }, seq++));
  parts.push(encodeCorrectionFrame({ targetId: 1, piano: 0, duration: 2000 }, seq++));
  parts.push(encodeNoteFrame({ id: 2, piano: 1, midi: 64, start: 500, duration: 1000, velocity: 70 }, seq++));
  return concatBytes(parts);
}

function buildReopenStream() {
  const parts = [];
  let seq = 0;
  parts.push(encodeNoteFrame({ id: 101, piano: 0, midi: 64, start: 0, duration: 1000, velocity: 80 }, seq++));
  parts.push(encodeNoteFrame({ id: 102, piano: 0, midi: 64, start: 800, duration: 1000, velocity: 82 }, seq++));
  return concatBytes(parts);
}
