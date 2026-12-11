// Acceptance scenario for the left/right hand practice split.
//
// Builds 32 cross-fingering chords encoded as a real KPR1 stream (hand +
// finger bytes in every NOTE_ON), records a deterministic student track for
// the practiced RIGHT hand (correct notes with jitter, 8 wrong-key presses,
// 2 missed notes, 3 stray extras), and embeds a same-note hand switch:
//   chord 15: midi 60 enters as a LEFT-hand long note (1800ms then corrected
//             to 2600ms -> planned end 10700+2600 = 13300)
//   chord 16: the same midi 60 is taken by the RIGHT hand (420ms)
// The previous hand's long note must keep ending at 13300.
//
// `runHandAcceptance()` exercises the exact acceptance clauses:
//   * every byte boundary inside every 音号(id) and 指法(finger) field is cut
//     and resumed; the hand timeline + score must be deep-equal to one-shot;
//   * a stream ending with a half u32 id is a pending tail, never a wrong key;
//   * wrong-key records are attributed to the practiced hand;
//   * the switched-away long note releases on its amended schedule.

import {
  encodeNoteFrame,
  encodeCorrectionFrame,
  concatBytes,
  parseAllFrames,
  EventType,
  HEADER_SIZE,
} from './protocol.mjs';
import { StreamingEngine, KeyLighter } from './engine.mjs';
import {
  HAND_RIGHT,
  buildHandTimeline,
  scoreHandTrack,
  canonicalScore,
  canonicalTimeline,
} from './practice.mjs';

export const CROSS_CHORD_COUNT = 32;
export const PRACTICED_HAND = HAND_RIGHT;
export const FIELD_CUT_TRIALS_EXPECTED = true;

// Deterministic PRNG so the acceptance track is reproducible.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Six four-note pitch cells (ascending) cycled across the 32 chords.
const CHORD_CELLS = [
  [48, 55, 60, 64], // C  / C3 G3 C4 E4
  [50, 57, 62, 65], // Dm / D3 A3 D4 F4
  [52, 59, 64, 67], // Em / E3 B3 E4 G4
  [53, 57, 60, 65], // F  / F3 A3 C4 F4
  [55, 59, 62, 67], // G  / G3 B3 D4 G4
  [57, 60, 64, 69], // Am / A3 C4 E4 A4
];

// Crossing assignment patterns indexed by sorted pitch position k=0..3.
// Every pattern interleaves or crosses the hands; fingers stay distinct within
// each hand inside a chord.
const CROSS_PATTERNS = [
  // P1: low two notes played by RH, high two by LH (hands cross)
  [{ hand: 1, finger: 2 }, { hand: 1, finger: 1 }, { hand: 0, finger: 3 }, { hand: 0, finger: 5 }],
  // P2: alternating L/R/L/R
  [{ hand: 0, finger: 5 }, { hand: 1, finger: 1 }, { hand: 0, finger: 3 }, { hand: 1, finger: 2 }],
  // P3: alternating R/L/R/L
  [{ hand: 1, finger: 2 }, { hand: 0, finger: 3 }, { hand: 1, finger: 1 }, { hand: 0, finger: 5 }],
  // P0 baseline block split (used for the final chord so the stream's last
  // frame is a practiced RIGHT-hand note for the tail-id guard).
  [{ hand: 0, finger: 5 }, { hand: 0, finger: 3 }, { hand: 1, finger: 1 }, { hand: 1, finger: 2 }],
];

export const SWITCH_CHORD_INDEX = 15;
export const SWITCH_NEXT_CHORD_INDEX = 16;
const CHORD_STEP_MS = 700;
const CHORD_FIRST_START = 200;
const CHORD_DURATION_MS = 520;
const SWITCH_LONG_START = CHORD_FIRST_START + SWITCH_CHORD_INDEX * CHORD_STEP_MS; // 10700
const SWITCH_NEXT_START = CHORD_FIRST_START + SWITCH_NEXT_CHORD_INDEX * CHORD_STEP_MS; // 11400
const SWITCH_LONG_INITIAL_MS = 1800;
const SWITCH_LONG_FINAL_MS = 2600;
export const SWITCH_LONG_END = SWITCH_LONG_START + SWITCH_LONG_FINAL_MS; // 13300
const SWITCH_NEXT_DURATION = 420;
const SWITCH_NEXT_END = SWITCH_NEXT_START + SWITCH_NEXT_DURATION; // 11820

const WRONG_CHORD_INDICES = [2, 6, 10, 18, 22, 26, 28, 30]; // 8 wrong keys
// chordIndex:position keys that are RIGHT-hand positions under the pattern map
// (see buildCrossHandScore pattern selection).
const MISS_CHORD_NOTE_KEYS = new Set(['5:2', '24:3']); // 2 missed right-hand notes
const STRAY_OFFSETS = [350, 350, 350]; // mid-cell strays at chosen chords

export function chordStart(i) {
  return CHORD_FIRST_START + i * CHORD_STEP_MS;
}

export function buildCrossHandScore({ chordCount = CROSS_CHORD_COUNT, seed = 0x32c05 } = {}) {
  const rnd = mulberry32(seed);
  const ops = [];
  const chords = [];
  let nextId = 9001;
  let seq = 0;
  const idByKey = new Map();

  const addNote = (o) => {
    const op = { op: 'note', piano: 0, velocity: 78, duration: CHORD_DURATION_MS, ...o, id: nextId++ };
    ops.push(op);
    return op;
  };

  for (let i = 0; i < chordCount; i++) {
    const start = chordStart(i);
    const pitches = CHORD_CELLS[i % CHORD_CELLS.length];
    // Last chord uses the block-split pattern whose top note is RIGHT so the
    // final wire frame is a target of the practiced hand.
    const pattern = i === chordCount - 1 ? CROSS_PATTERNS[3] : CROSS_PATTERNS[(i % 3) + 1];
    const chord = { index: i, start, pitches: [...pitches], notes: [] };
    for (let k = 0; k < 4; k++) {
      const assignment = pattern[k];
      const op = addNote({
        midi: pitches[k],
        start,
        hand: assignment.hand,
        finger: assignment.finger,
        chordIndex: i,
        position: k,
        crossPattern: i === chordCount - 1 ? 'block-final' : `cross-${(i % 3) + 1}`,
      });
      idByKey.set(`${i}:${k}`, op.id);
      chord.notes.push({ id: op.id, midi: op.midi, hand: op.hand, finger: op.finger, start, end: start + op.duration });
    }

    // Same-note hand switch embedded at chord 15 -> chord 16.
    if (i === SWITCH_CHORD_INDEX) {
      const longOp = addNote({
        midi: 60, start: SWITCH_LONG_START, duration: SWITCH_LONG_INITIAL_MS, velocity: 88,
        hand: 0, finger: 4, chordIndex: i, position: 4, role: 'switch-long-previous-hand',
      });
      ops.push({
        op: 'correct', target: longOp.id, piano: 0, duration: SWITCH_LONG_FINAL_MS,
        reason: '交叉指法验收：前手长音伸展 1800→2600',
      });
      chord.switchLongId = longOp.id;
    }
    if (i === SWITCH_NEXT_CHORD_INDEX) {
      const nextOp = addNote({
        midi: 60, start: SWITCH_NEXT_START, duration: SWITCH_NEXT_DURATION, velocity: 72,
        hand: 1, finger: 1, chordIndex: i, position: 4, role: 'switch-next-hand',
      });
      chord.switchNextId = nextOp.id;
    }
    chords.push(chord);
  }

  // ---- Encode the event stream (hand/finger ride inside NOTE_ON payload) ----
  const encoded = [];
  for (const op of ops) {
    if (op.op === 'note') encoded.push(encodeNoteFrame(op, seq++));
    else encoded.push(encodeCorrectionFrame({ targetId: op.target, piano: op.piano, duration: op.duration }, seq++));
  }
  const bytes = concatBytes(encoded);
  const parsed = parseAllFrames(bytes);
  if (parsed.truncated) throw new Error('cross-hand scenario stream must parse completely');
  const frames = parsed.frames;

  // ---- Oracle: the practiced RIGHT-hand target annotation ----
  const rightTargets = ops
    .filter((o) => o.op === 'note' && o.hand === PRACTICED_HAND)
    .sort((a, b) => a.start - b.start || a.id - b.id)
    .map((o) => ({ id: o.id, midi: o.midi, start: o.start, duration: o.duration, finger: o.finger, chordIndex: o.chordIndex, position: o.position }));

  const presses = [];
  const expectedNoteStatus = new Map(); // id -> 'hit' | 'miss'
  let pressSeq = 0;
  const addPress = (p) => { presses.push({ seq: pressSeq++, ...p }); };

  for (const t of rightTargets) {
    const key = `${t.chordIndex}:${t.position}`;
    if (MISS_CHORD_NOTE_KEYS.has(key)) {
      expectedNoteStatus.set(t.id, 'miss');
      continue;
    }
    const jitter = Math.floor(rnd() * 71) - 35; // [-35, +35] ms
    addPress({ t: t.start + jitter, midi: t.midi, role: 'correct', targetId: t.id });
    expectedNoteStatus.set(t.id, 'hit');
  }

  // 8 wrong-key records at cross chord onsets (midi outside that chord).
  const wrongExpectations = [];
  const wrongPool = [61, 63, 66, 68, 70, 73, 75, 78];
  WRONG_CHORD_INDICES.forEach((ci, w) => {
    const chord = chords[ci];
    let midi = wrongPool[w % wrongPool.length];
    let guard = 0;
    while (chord.pitches.includes(midi) && guard < 12) { midi += 1; guard++; }
    const jitter = Math.floor(rnd() * 21) - 10;
    const t = chord.start + jitter;
    addPress({ t, midi, role: 'wrong-key', chordIndex: ci });
    wrongExpectations.push({ t, midi, chordIndex: ci, hand: PRACTICED_HAND });
  });

  // 3 stray extra keystrokes midway between chord cells (outside 160ms window).
  STRAY_OFFSETS.forEach((off, k) => {
    const ci = [4, 12, 20][k];
    const t = chordStart(ci) + off;
    const midi = [49, 76, 79][k];
    addPress({ t, midi, role: 'extra', chordIndex: ci });
  });

  presses.sort((a, b) => (a.t - b.t) || (a.seq - b.seq));
  // Re-sequence in sorted order so scorer seq ordering is deterministic.
  presses.forEach((p, i) => { p.seq = i; });

  const expected = {
    hand: PRACTICED_HAND,
    targetCount: rightTargets.length,
    hitCount: rightTargets.length - MISS_CHORD_NOTE_KEYS.size,
    missCount: MISS_CHORD_NOTE_KEYS.size,
    wrongKeyCount: WRONG_CHORD_INDICES.length,
    extraCount: STRAY_OFFSETS.length,
    wrongPresses: wrongExpectations.map((w) => ({ ...w })),
    noteStatus: Object.fromEntries(expectedNoteStatus),
  };

  const lastNoteFrame = [...frames].reverse().find((f) => f.type === EventType.NOTE_ON);
  const tailCut = lastNoteFrame.offset + HEADER_SIZE + 2; // 2 of 4 id bytes arrived

  return {
    chordCount,
    ops,
    chords,
    bytes,
    frames,
    rightTargets,
    studentTrack: presses,
    expected,
    switch: {
      longId: chords[SWITCH_CHORD_INDEX].switchLongId,
      nextId: chords[SWITCH_NEXT_CHORD_INDEX].switchNextId,
      midi: 60,
      longStart: SWITCH_LONG_START,
      longInitialDuration: SWITCH_LONG_INITIAL_MS,
      longFinalDuration: SWITCH_LONG_FINAL_MS,
      longEnd: SWITCH_LONG_END,
      nextStart: SWITCH_NEXT_START,
      nextDuration: SWITCH_NEXT_DURATION,
      nextEnd: SWITCH_NEXT_END,
    },
    tail: { lastNoteFrame, tailCut, idFieldStart: lastNoteFrame.offset + HEADER_SIZE },
  };
}

function feedAndScore(bytes, cut, scenario, { pending = [], chunkSizes = null } = {}) {
  const engine = new StreamingEngine();
  if (chunkSizes) {
    let off = 0;
    let i = 0;
    const prefixEnd = cut;
    while (off < prefixEnd) {
      const n = Math.min(chunkSizes[i % chunkSizes.length], prefixEnd - off);
      engine.feed(bytes.subarray(off, off + n));
      off += n; i++;
    }
    off = cut; i = 0;
    while (off < bytes.length) {
      const n = Math.min(chunkSizes[i % chunkSizes.length], bytes.length - off);
      engine.feed(bytes.subarray(off, off + n));
      off += n; i++;
    }
  } else {
    engine.feed(bytes.subarray(0, cut));
    engine.feed(bytes.subarray(cut));
  }
  engine.markEnd();
  const timeline = buildHandTimeline(engine.getSegments());
  const report = scoreHandTrack({
    hand: PRACTICED_HAND,
    notes: timeline.byHand[PRACTICED_HAND],
    presses: scenario.studentTrack,
    pending,
  });
  return { engine, timeline, report };
}

// Compare scored report against the generator's per-note oracle.
export function compareScoreToOracle(report, expected) {
  const mismatches = [];
  const counts = [
    ['targetCount', report.targetCount, expected.targetCount],
    ['hitCount', report.hitCount, expected.hitCount],
    ['missCount', report.missCount, expected.missCount],
    ['wrongKeyCount', report.wrongKeyCount, expected.wrongKeyCount],
    ['extraCount', report.extraCount, expected.extraCount],
  ];
  for (const [name, actual, want] of counts) {
    if (actual !== want) mismatches.push(`${name}: got ${actual} want ${want}`);
  }
  for (const n of report.notes) {
    const want = expected.noteStatus[n.id];
    if (want && n.status !== want) {
      mismatches.push(`note #${n.id} ${n.name}: status ${n.status} want ${want}`);
    }
  }
  const wrongKeySigs = report.wrongPresses.filter((p) => p.kind === 'wrong-key')
    .map((p) => `${p.midi}@${p.t}`).sort();
  const wantSigs = expected.wrongPresses.map((w) => `${w.midi}@${w.t}`).sort();
  if (JSON.stringify(wrongKeySigs) !== JSON.stringify(wantSigs)) {
    mismatches.push(`wrong-key records mismatch\n  got=${JSON.stringify(wrongKeySigs)}\n  want=${JSON.stringify(wantSigs)}`);
  }
  if (report.wrongPresses.some((p) => p.hand !== PRACTICED_HAND || p.attributedHand !== '右手')) {
    mismatches.push('some wrong press was not attributed to the practiced RIGHT hand');
  }
  return mismatches;
}

// Fake-clock KeyLighter proof that the previous hand's long holder releases at
// its amended end even after the same key is taken by the other hand.
function proveLongNoteSchedule(scenario) {
  const clock = { now: 0 };
  const timers = [];
  const released = [];
  const view = { press() {}, release(midi, piano, id) { released.push({ midi, piano, id, at: clock.now }); } };
  const lighter = new KeyLighter(view, {
    now: () => clock.now,
    schedule: (fn, ms) => {
      const h = { fn, due: clock.now + ms, cancelled: false };
      timers.push(h);
      return h;
    },
    cancel: (h) => { if (h) h.cancelled = true; },
  });
  const engine = new StreamingEngine({
    onEvent: (e) => {
      if (e.kind === 'note') lighter.onNote(e.segment);
      else if (e.kind === 'correction') lighter.onCorrection(e);
    },
  });
  engine.feed(scenario.bytes);
  engine.markEnd();

  const longSeg = engine.getSegment(scenario.switch.longId);
  const nextSeg = engine.getSegment(scenario.switch.nextId);
  if (!longSeg || !nextSeg) return { ok: false, detail: 'switch notes missing from engine' };

  const dueTimes = [...new Set(timers.filter((h) => !h.cancelled).map((h) => h.due))].sort((a, b) => a - b);
  const fired = [];
  for (const due of dueTimes) {
    clock.now = due;
    for (const h of timers) {
      if (!h.cancelled && h.due === due) { h.cancelled = true; h.fn(); fired.push(due); }
    }
  }
  const longRelease = released.find((r) => r.id === scenario.switch.longId);
  const nextRelease = released.find((r) => r.id === scenario.switch.nextId);
  const activeAtSwitch = lighter.activeHolders(scenario.switch.midi).map((h) => h.id);
  const ok =
    longSeg.duration === SWITCH_LONG_FINAL_MS && longSeg.end === SWITCH_LONG_END && longSeg.corrected === true &&
    nextSeg.start === SWITCH_NEXT_START && nextSeg.end === SWITCH_NEXT_END &&
    longRelease && longRelease.at === SWITCH_LONG_FINAL_MS &&
    nextRelease && nextRelease.at === SWITCH_NEXT_DURATION &&
    // At the RH switch note's release time the LH long holder is still alive.
    nextRelease.at < longRelease.at &&
    activeAtSwitch.length === 0; // all timers drained at 2600
  return {
    ok,
    detail: `long#${scenario.switch.longId} end=${longSeg.end} release@${longRelease?.at}ms; ` +
      `next#${scenario.switch.nextId} release@${nextRelease?.at}ms; releases=${JSON.stringify(released)}`,
  };
}

export function runHandAcceptance() {
  const checks = [];
  const record = (name, pass, detail = '') => checks.push({ name, pass: !!pass, detail: String(detail) });
  const scenario = buildCrossHandScore();
  const { bytes, frames } = scenario;

  // ---- Structure: 32 cross chords, 128 chord notes + 2 switch notes + corr ----
  const noteFrameCount = frames.filter((f) => f.type === EventType.NOTE_ON).length;
  const correctionCount = frames.filter((f) => f.type === EventType.CORRECT_DURATION).length;
  const crossChordOk = scenario.chords.length === CROSS_CHORD_COUNT &&
    scenario.chords.every((c) => c.notes.length === 4) &&
    noteFrameCount === CROSS_CHORD_COUNT * 4 + 2 && correctionCount === 1;
  const handSpread = scenario.rightTargets.length;
  const leftCount = noteFrameCount - handSpread;
  record(`32 个交叉指法和弦齐全（128 和弦音 + 同音换手 2 音，流内 ${noteFrameCount} NOTE_ON + 1 更正）`,
    crossChordOk, `chords=${scenario.chords.length} notes=${noteFrameCount} R目标=${handSpread} L=${leftCount}`);

  // Every chord really carries crossed/interleaved hand assignment with fingers.
  const crossingOk = scenario.chords.every((c) => c.notes.every((n) => n.finger >= 1 && n.finger <= 5)) &&
    scenario.chords.some((c) => new Set(c.notes.map((n) => n.hand)).size === 2) &&
    scenario.chords.filter((c) => c.notes.some((n, k) => k > 0 && n.hand !== c.notes[k - 1].hand)).length >= 28;
  record('每个和弦的每个音都带手别与 1..5 指法，且多数和弦手别交叉/交错',
    crossingOk, `chords=${scenario.chords.length}`);

  // ---- One-shot full read is the oracle pipeline ----
  const fullEngine = new StreamingEngine();
  fullEngine.feed(bytes);
  fullEngine.markEnd();
  const fullTimeline = buildHandTimeline(fullEngine.getSegments());
  const fullReport = scoreHandTrack({
    hand: PRACTICED_HAND,
    notes: fullTimeline.byHand[PRACTICED_HAND],
    presses: scenario.studentTrack,
  });
  const oracleMismatches = compareScoreToOracle(fullReport, scenario.expected);
  record('整谱一口气读完：分手时间线 + 学生成绩与逐音标注分毫不差',
    oracleMismatches.length === 0,
    oracleMismatches.length ? oracleMismatches.join(' | ') :
      `R目标=${fullReport.targetCount} 命中=${fullReport.hitCount} 漏=${fullReport.missCount} ` +
      `错键=${fullReport.wrongKeyCount} 游离=${fullReport.extraCount} 得分=${fullReport.score}`);

  // Stream-authored hand/finger actually reached the segments; the long note's
  // end follows its CORRECT_DURATION amendment.
  const finalDurationById = new Map();
  for (const op of scenario.ops) {
    if (op.op === 'note') finalDurationById.set(op.id, op.duration);
    else if (op.op === 'correct') finalDurationById.set(op.target, op.duration);
  }
  const fieldRoundTrip = fullTimeline.notes.every((n) => {
    const op = scenario.ops.find((o) => o.op === 'note' && o.id === n.id);
    const wantDuration = finalDurationById.get(n.id);
    return op && n.hand === op.hand && n.finger === op.finger && n.midi === op.midi &&
      n.start === op.start && n.duration === wantDuration && n.end === op.start + wantDuration;
  });
  record('hand/finger/延音结束时间随事件流字段完整到达分手时间线',
    fieldRoundTrip && fullTimeline.notes.length === noteFrameCount,
    `timelineNotes=${fullTimeline.notes.length}`);

  // ---- Exhaustive cut at EVERY boundary inside id and finger fields ----
  const oneShotTLKey = JSON.stringify(canonicalTimeline(fullTimeline));
  const oneShotScoreKey = JSON.stringify(canonicalScore(fullReport));
  const cutPositions = new Set();
  for (const f of frames) {
    if (f.type !== EventType.NOTE_ON) continue;
    const idStart = f.offset + HEADER_SIZE; // id u32 = payload bytes 0..3
    for (let c = idStart; c <= idStart + 4; c++) cutPositions.add(c); // 音号字段每个断口
    const fingerByte = f.offset + HEADER_SIZE + 15; // finger = payload byte 15
    cutPositions.add(fingerByte);
    cutPositions.add(fingerByte + 1);
  }
  let fieldCutFailures = 0;
  const fieldSamples = [];
  for (const c of cutPositions) {
    const { timeline, report } = feedAndScore(bytes, c, scenario);
    const tlKey = JSON.stringify(canonicalTimeline(timeline));
    const scKey = JSON.stringify(canonicalScore(report));
    if (tlKey !== oneShotTLKey || scKey !== oneShotScoreKey) {
      fieldCutFailures++;
      if (fieldSamples.length < 5) fieldSamples.push({ c, tl: tlKey !== oneShotTLKey, sc: scKey !== oneShotScoreKey });
    }
  }
  record(`音号/指法字段逐断口续读等价（${cutPositions.size} 个字段切分点）`,
    fieldCutFailures === 0, `cuts=${cutPositions.size} failures=${fieldCutFailures}${fieldSamples.length ? ' samples=' + JSON.stringify(fieldSamples) : ''}`);

  // ---- Random segmented chunking + cut/resume trials ----
  let chunkFailures = 0;
  const TRIALS = 60;
  for (let t = 0; t < TRIALS; t++) {
    let seed = (t + 7) * 2246822519 >>> 0;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const sizes = [1 + Math.floor(rnd() * 4), 1 + Math.floor(rnd() * 9), 2 + Math.floor(rnd() * 16)];
    const cut = Math.floor(rnd() * (bytes.length + 1));
    const { timeline, report } = feedAndScore(bytes, cut, scenario, { chunkSizes: sizes });
    if (JSON.stringify(canonicalTimeline(timeline)) !== oneShotTLKey ||
        JSON.stringify(canonicalScore(report)) !== oneShotScoreKey) {
      chunkFailures++;
    }
  }
  record(`随机分块 + 随机断点续读等价（${TRIALS} 组）`, chunkFailures === 0, `failures=${chunkFailures}`);

  // ---- Half trailing note id: pending guard, no premature wrong verdict ----
  const guardEngine = new StreamingEngine();
  guardEngine.feed(bytes.subarray(0, scenario.tail.tailCut)); // ends 2 bytes into the last id
  const tail = guardEngine.framer.peekPartial();
  const lastAnnotation = scenario.rightTargets.find((t) => t.id === scenario.tail.lastNoteFrame.note.id);
  const guardTimeline = buildHandTimeline(guardEngine.getSegments());
  const guardReport = scoreHandTrack({
    hand: PRACTICED_HAND,
    notes: guardTimeline.byHand[PRACTICED_HAND],
    presses: scenario.studentTrack,
    pending: lastAnnotation ? [{ id: lastAnnotation.id, midi: lastAnnotation.midi, start: lastAnnotation.start }] : [],
  });
  const guardOk =
    tail && tail.kind === 'frame' && tail.idBytesPresent === 2 && tail.idComplete === false &&
    !guardEngine.segmentsById.has(scenario.tail.lastNoteFrame.note.id) &&
    guardReport.deferredCount === 1 && guardReport.wrongCount === scenario.expected.wrongKeyCount + scenario.expected.extraCount &&
    guardReport.missCount === scenario.expected.missCount;
  record('流末尾悬着半个音号：残帧挂起、尾音按 pending 暂挂，不误判学生错',
    guardOk,
    `tail=${JSON.stringify(tail && { idBytes: tail.idBytesPresent, idComplete: tail.idComplete, buffered: tail.bufferedBytes })} ` +
    `deferred=${guardReport.deferredCount} wrong=${guardReport.wrongCount} miss=${guardReport.missCount}`);

  // Resume the SAME torn-tail engine and prove the final score becomes identical.
  guardEngine.feed(bytes.subarray(scenario.tail.tailCut));
  guardEngine.markEnd();
  const resumedTimeline = buildHandTimeline(guardEngine.getSegments());
  const resumedReport = scoreHandTrack({
    hand: PRACTICED_HAND,
    notes: resumedTimeline.byHand[PRACTICED_HAND],
    presses: scenario.studentTrack,
  });
  const tailRecoverOk = JSON.stringify(canonicalTimeline(resumedTimeline)) === oneShotTLKey &&
    JSON.stringify(canonicalScore(resumedReport)) === oneShotScoreKey;
  record('半个音号补齐续读后，分手时间线与成绩回到整谱结果',
    tailRecoverOk, `segments=${guardEngine.getSegments().length}`);

  // ---- Wrong-key attribution to the practiced hand ----
  const attrOk = fullReport.wrongPresses
    .filter((p) => p.kind === 'wrong-key')
    .every((p) => p.hand === PRACTICED_HAND && p.attributedHand === '右手' &&
      p.expectedMidis.length >= 2);
  record('32 和弦学生轨的 8 条按错键记录全部归到练习手（右手）本手',
    attrOk && fullReport.wrongKeyCount === 8,
    fullReport.wrongPresses.filter((p) => p.kind === 'wrong-key')
      .map((p) => `#${p.seq} ${p.name}@${p.t}ms→右手(该和弦期望 ${p.expectedMidis.join('/')})`).join(' ; '));

  // ---- Same-note hand switch: previous hand long note ends on schedule ----
  const scheduleProof = proveLongNoteSchedule(scenario);
  record('同音换手：前一只手（左手 #' + scenario.switch.longId + '）长音按更正计划 13300ms 正常结束',
    scheduleProof.ok, scheduleProof.detail);

  const ok = checks.every((c) => c.pass);
  return {
    ok,
    finishedAt: new Date().toISOString(),
    checks,
    summary: {
      chords: CROSS_CHORD_COUNT,
      noteFrames: noteFrameCount,
      correctionFrames: correctionCount,
      fieldCutPoints: cutPositions.size,
      randomTrials: TRIALS,
      studentKeystrokes: scenario.studentTrack.length,
      practicedHand: '右手',
      oracle: scenario.expected,
      score: { score: fullReport.score, hits: fullReport.hitCount, misses: fullReport.missCount,
        wrongKeys: fullReport.wrongKeyCount, extras: fullReport.extraCount, accuracy: fullReport.accuracy },
      switch: scenario.switch,
    },
    report: fullReport,
    scenario: {
      bytesLength: bytes.length,
      frameCount: frames.length,
      tailCut: scenario.tail.tailCut,
    },
  };
}
