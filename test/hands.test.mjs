import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeNoteFrame, encodeCorrectionFrame, concatBytes, parseAllFrames,
  HEADER_SIZE,
} from '../src/core/protocol.mjs';
import { StreamingEngine } from '../src/core/engine.mjs';
import {
  HAND_LEFT, HAND_RIGHT, buildHandTimeline, scoreHandTrack,
  canonicalScore, canonicalTimeline, StudentTrackRecorder,
} from '../src/core/practice.mjs';
import {
  buildCrossHandScore, runHandAcceptance, compareScoreToOracle,
  CROSS_CHORD_COUNT, SWITCH_LONG_END,
} from '../src/core/hand-acceptance.mjs';
import { benchmarkHandScoring, buildHandPerfTrack, checkReportMatchesOracle } from '../src/core/hand-perf.mjs';

function readOneShot(bytes) {
  const engine = new StreamingEngine();
  engine.feed(bytes);
  engine.markEnd();
  return engine;
}

test('hand/finger fields round-trip inside the NOTE_ON event stream', () => {
  const bytes = concatBytes([
    encodeNoteFrame({ id: 7, piano: 0, midi: 60, start: 0, duration: 500, velocity: 80, hand: HAND_LEFT, finger: 5 }, 0),
    encodeNoteFrame({ id: 8, piano: 1, midi: 64, start: 100, duration: 400, velocity: 70, hand: HAND_RIGHT, finger: 1 }, 1),
  ]);
  const frames = parseAllFrames(bytes).frames;
  assert.equal(frames[0].note.hand, 0);
  assert.equal(frames[0].note.finger, 5);
  assert.equal(frames[1].note.hand, 1);
  assert.equal(frames[1].note.finger, 1);
  const engine = readOneShot(bytes);
  const tl = buildHandTimeline(engine.getSegments());
  assert.deepEqual(tl.byHand[HAND_LEFT].map((n) => [n.id, n.finger, n.midi, n.end]),
    [[7, 5, 60, 500]]);
  assert.deepEqual(tl.byHand[HAND_RIGHT].map((n) => [n.id, n.finger, n.midi, n.end]),
    [[8, 1, 64, 500]]);
});

test('teacher assignment overrides project onto the hand timeline without touching wire rows', () => {
  const bytes = encodeNoteFrame({ id: 1, midi: 64, start: 0, duration: 300, velocity: 80, hand: HAND_LEFT, finger: 4 });
  const engine = readOneShot(bytes);
  const overrides = new Map([[1, { hand: HAND_RIGHT, finger: 2 }]]);
  const tl = buildHandTimeline(engine.getSegments(), overrides);
  assert.equal(tl.byHand[HAND_RIGHT][0].finger, 2);
  // Stream-authored segment stays the original assignment.
  assert.equal(engine.getSegment(1).hand, HAND_LEFT);
  assert.equal(engine.getSegment(1).finger, 4);
});

test('scorer matches hits, counts misses, and attributes wrong keys to the practiced hand', () => {
  const notes = [
    { id: 1, hand: HAND_RIGHT, finger: 1, midi: 60, name: 'C4', start: 0, end: 200, duration: 200 },
    { id: 2, hand: HAND_RIGHT, finger: 2, midi: 64, name: 'E4', start: 0, end: 200, duration: 200 },
    { id: 3, hand: HAND_RIGHT, finger: 3, midi: 67, name: 'G4', start: 700, end: 900, duration: 200 },
  ];
  const presses = [
    { seq: 0, t: 12, midi: 60 },   // hit #1 (within 160ms)
    { seq: 1, t: -8, midi: 64 },  // hit #2
    { seq: 2, t: 4, midi: 61 },   // wrong key at the opening chord
    { seq: 3, t: 760, midi: 67 }, // hit #3
    { seq: 4, t: 5000, midi: 72 },// stray extra
  ];
  const report = scoreHandTrack({ hand: HAND_RIGHT, notes, presses, windowMs: 160 });
  assert.equal(report.hitCount, 3);
  assert.equal(report.missCount, 0);
  assert.equal(report.wrongKeyCount, 1);
  assert.equal(report.extraCount, 1);
  const wrong = report.wrongPresses.find((p) => p.kind === 'wrong-key');
  assert.equal(wrong.hand, HAND_RIGHT);
  assert.equal(wrong.attributedHand, '右手');
  assert.deepEqual(wrong.expectedMidis, [60, 64]);
  assert.equal(report.notes[0].deltaMs, 12);
  // A press outside the window is not a hit; with no chord onset inside the
  // proximity window it is a stray extra rather than a wrong-key record.
  const late = scoreHandTrack({
    hand: HAND_RIGHT, notes: [notes[0]], presses: [{ t: 200, midi: 60 }], windowMs: 160,
  });
  assert.equal(late.hitCount, 0);
  assert.equal(late.missCount, 1);
  assert.equal(late.wrongPresses[0].kind, 'extra');

  // A wrong pitch at a chord onset inside the window is a wrong-key record
  // even when the correct chord notes are all unmatched.
  const bareWrong = scoreHandTrack({
    hand: HAND_RIGHT,
    notes: [{ id: 1, hand: HAND_RIGHT, finger: 1, midi: 60, name: 'C4', start: 1000, end: 1200, duration: 200 }],
    presses: [{ t: 1010, midi: 62 }], windowMs: 160,
  });
  assert.equal(bareWrong.wrongKeyCount, 1);
  assert.equal(bareWrong.wrongPresses[0].kind, 'wrong-key');
  assert.deepEqual(bareWrong.wrongPresses[0].expectedMidis, [60]);
});

test('pending half-arrived tail note defers its press instead of judging wrong', () => {
  const notes = [{ id: 9, hand: HAND_RIGHT, finger: 1, midi: 72, name: 'C5', start: 1000, end: 1500, duration: 500 }];
  const presses = [{ t: 1010, midi: 72 }];
  const withoutPending = scoreHandTrack({ hand: HAND_RIGHT, notes: [], presses });
  assert.equal(withoutPending.wrongCount, 1); // no target known -> wrong
  const guarded = scoreHandTrack({
    hand: HAND_RIGHT, notes: [], presses,
    pending: [{ id: 9, midi: 72, start: 1000 }],
  });
  assert.equal(guarded.deferredCount, 1);
  assert.equal(guarded.wrongCount, 0);
  assert.equal(guarded.pendingCount, 1);
  const resolved = scoreHandTrack({ hand: HAND_RIGHT, notes, presses });
  assert.equal(resolved.hitCount, 1);
});

test('recorder stamps the shared timeline clock', () => {
  const rec = new StudentTrackRecorder();
  rec.add(1234.5, 60);
  rec.add(1240, 64);
  assert.equal(rec.count, 2);
  assert.deepEqual(rec.presses.map((p) => [p.seq, p.t, p.midi]), [[0, 1234.5, 60], [1, 1240, 64]]);
  rec.reset();
  assert.equal(rec.count, 0);
});

test('32 cross-fingering chord acceptance suite is fully green and matches the oracle', () => {
  const report = runHandAcceptance();
  const failed = report.checks.filter((c) => !c.pass);
  assert.equal(report.ok, true, failed.map((c) => `${c.name}: ${c.detail}`).join('\n'));
  assert.equal(report.summary.chords, CROSS_CHORD_COUNT);
  // 32 chords x 2 RIGHT positions = 64 R targets + 1 same-note switch R = 65;
  // 2 injected misses -> 63 correct presses; plus 8 wrong + 3 stray = 74.
  assert.equal(report.summary.oracle.targetCount, 65);
  assert.equal(report.summary.studentKeystrokes, 63 + 8 + 3);
  assert.equal(report.summary.score.hits, 63);
  assert.equal(report.summary.score.misses, 2);
  assert.equal(report.summary.score.wrongKeys, 8);
  assert.equal(report.summary.score.extras, 3);
  assert.equal(report.summary.switch.longEnd, SWITCH_LONG_END);
});

test('cross scenario one-shot score is exactly equal to the per-note annotation', () => {
  const scenario = buildCrossHandScore();
  const engine = readOneShot(scenario.bytes);
  const timeline = buildHandTimeline(engine.getSegments());
  const report = scoreHandTrack({
    hand: HAND_RIGHT, notes: timeline.byHand[HAND_RIGHT], presses: scenario.studentTrack,
  });
  assert.deepEqual(compareScoreToOracle(report, scenario.expected), []);
  // The wrong records carry the exact injected (t,midi) signatures and hand.
  const sigs = report.wrongPresses.filter((p) => p.kind === 'wrong-key')
    .map((p) => [p.midi, p.t, p.hand]).sort((a, b) => a[0] - b[0]);
  const want = scenario.expected.wrongPresses.map((w) => [w.midi, w.t, w.hand])
    .sort((a, b) => a[0] - b[0]);
  assert.deepEqual(sigs, want);
});

test('every id/finger field cut with resume yields timeline+score identical to one-shot', () => {
  const scenario = buildCrossHandScore();
  const oneEngine = readOneShot(scenario.bytes);
  const oneTL = canonicalTimeline(buildHandTimeline(oneEngine.getSegments()));
  const oneScore = canonicalScore(scoreHandTrack({
    hand: HAND_RIGHT,
    notes: buildHandTimeline(oneEngine.getSegments()).byHand[HAND_RIGHT],
    presses: scenario.studentTrack,
  }));

  const cuts = new Set();
  for (const f of scenario.frames) {
    if (f.type !== 1) continue; // EventType.NOTE_ON
    const idStart = f.offset + HEADER_SIZE;
    for (let c = idStart; c <= idStart + 4; c++) cuts.add(c);
    const fingerByte = f.offset + HEADER_SIZE + 15;
    cuts.add(fingerByte);
    cuts.add(fingerByte + 1);
  }
  assert.ok(cuts.size > 500, `expected hundreds of field cut points, got ${cuts.size}`);
  for (const c of cuts) {
    const engine = new StreamingEngine();
    engine.feed(scenario.bytes.subarray(0, c));
    engine.feed(scenario.bytes.subarray(c));
    engine.markEnd();
    const tl = buildHandTimeline(engine.getSegments());
    const score = scoreHandTrack({ hand: HAND_RIGHT, notes: tl.byHand[HAND_RIGHT], presses: scenario.studentTrack });
    assert.deepEqual(canonicalTimeline(tl), oneTL, `timeline diverged at cut ${c}`);
    assert.deepEqual(canonicalScore(score), oneScore, `score diverged at cut ${c}`);
  }
});

test('half id at stream end is buffered and the tail recovers identically after resume', () => {
  const scenario = buildCrossHandScore();
  const cut = scenario.tail.tailCut;
  const engine = new StreamingEngine();
  engine.feed(scenario.bytes.subarray(0, cut));
  const partial = engine.framer.peekPartial();
  assert.equal(partial.idBytesPresent, 2);
  assert.equal(partial.idComplete, false);
  assert.equal(engine.segmentsById.has(scenario.tail.lastNoteFrame.note.id), false);

  // No resume yet: the last note is a pending slot, its press is deferred.
  const last = scenario.rightTargets.find((t) => t.id === scenario.tail.lastNoteFrame.note.id);
  const prefixTL = buildHandTimeline(engine.getSegments());
  const guarded = scoreHandTrack({
    hand: HAND_RIGHT, notes: prefixTL.byHand[HAND_RIGHT], presses: scenario.studentTrack,
    pending: [{ id: last.id, midi: last.midi, start: last.start }],
  });
  assert.equal(guarded.deferredCount, 1);
  assert.equal(guarded.wrongKeyCount, 8);
  assert.equal(guarded.extraCount, 3);

  // Resume the same engine: final result equals the one-shot pipeline.
  engine.feed(scenario.bytes.subarray(cut));
  engine.markEnd();
  const tl = buildHandTimeline(engine.getSegments());
  const report = scoreHandTrack({ hand: HAND_RIGHT, notes: tl.byHand[HAND_RIGHT], presses: scenario.studentTrack });
  const one = readOneShot(scenario.bytes);
  const oneTL = buildHandTimeline(one.getSegments());
  const oneReport = scoreHandTrack({ hand: HAND_RIGHT, notes: oneTL.byHand[HAND_RIGHT], presses: scenario.studentTrack });
  assert.deepEqual(canonicalTimeline(tl), canonicalTimeline(oneTL));
  assert.deepEqual(canonicalScore(report), canonicalScore(oneReport));
});

test('100,000 keystroke lookback scores against annotation and finishes under 1s', () => {
  const bench = benchmarkHandScoring(100_000);
  assert.equal(bench.pressCount, 100_000);
  assert.equal(bench.annotationMatch, true, bench.mismatches.join('; '));
  assert.ok(bench.elapsedMs < 1000, `elapsed ${bench.elapsedMs}ms`);
  assert.equal(bench.counts.hits, 1600);
  assert.equal(bench.counts.misses, 400);
  assert.equal(bench.counts.extras, 98400);

  // The generator's own oracle also checks the note-level status map.
  const track = buildHandPerfTrack({ pressCount: 100_000 });
  const report = scoreHandTrack({
    hand: track.hand, notes: track.notes, presses: track.presses, windowMs: track.windowMs,
  });
  assert.deepEqual(checkReportMatchesOracle(report, track.expected), []);
});

test('dual-worker split scoring is canonical-identical to serial and beats the gate', async () => {
  const { benchmarkDualCoreHandScoring } = await import('../src/core/hand-perf.mjs');
  const dual = await benchmarkDualCoreHandScoring({ totalPresses: 100_000 });
  assert.equal(dual.ok, true, JSON.stringify(dual).slice(0, 500));
  assert.equal(dual.cores, 2);
  assert.equal(dual.equivalence.left, true);
  assert.equal(dual.equivalence.right, true);
  assert.ok(dual.wallMs < 1000, `dual wall ${dual.wallMs}ms`);
});
