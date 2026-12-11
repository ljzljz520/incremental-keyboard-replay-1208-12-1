// Browser-safe serial hand-scoring benchmark: deterministic exact-oracle
// 100k-keystroke track, scored through the same pure scorer the UI uses,
// plus the compact view model and JSON serialization that render the result.
// The Node-only dual-worker path lives in hand-perf.mjs and re-exports this.

import { scoreHandTrack, summarizeScore } from './practice.mjs';
import { nowMs } from './protocol.mjs';

export const HAND_SCORE_GATE_MS = 1000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Construct an exact-oracle track: `targetCount` one-hand notes on a 1000ms
// grid; `pressCount` total student keystrokes consisting of intended hits
// (with small jitter) plus distractors packed into time-safe gaps so the
// scorer deterministically classifies them as extras.
export function buildHandPerfTrack({ targetCount = 2000, pressCount = 100_000, hitRatio = 0.8, windowMs = 30, seed = 100000 } = {}) {
  const rnd = mulberry32(seed);
  const notes = [];
  const expectedStatus = new Map();
  const wantedHits = Math.round(targetCount * hitRatio);
  const hitIndices = new Set();
  for (let i = 0; i < wantedHits; i++) hitIndices.add(i);

  for (let i = 0; i < targetCount; i++) {
    notes.push({
      id: 50000 + i, hand: 1, finger: (i % 5) + 1, midi: 48 + ((i * 7) % 37),
      name: '', start: i * 1000, end: i * 1000 + 400, duration: 400, velocity: 80,
    });
    expectedStatus.set(50000 + i, hitIndices.has(i) ? 'hit' : 'miss');
  }

  const presses = [];
  let seq = 0;
  for (const i of hitIndices) {
    const n = notes[i];
    const jitter = Math.floor(rnd() * 17) - 8; // [-8, +8]
    presses.push({ seq: seq++, t: n.start + jitter, midi: n.midi, role: 'correct', targetId: n.id });
  }
  const extraCount = pressCount - presses.length;
  if (extraCount < 0) throw new Error('pressCount smaller than the intended hit count');
  for (let k = 0; k < extraCount; k++) {
    const cell = k % targetCount;
    const slot = Math.floor(k / targetCount);
    const offset = 40 + ((slot * 97 + cell * 13 + k) % 920); // [40, 959], safe vs window 30
    presses.push({ seq: seq++, t: cell * 1000 + offset, midi: 48 + (k % 37), role: 'extra' });
  }
  presses.sort((a, b) => (a.t - b.t) || (a.seq - b.seq));
  presses.forEach((p, i) => { p.seq = i; });

  return {
    hand: 1, windowMs, notes, presses,
    expected: {
      targetCount, hitCount: wantedHits, missCount: targetCount - wantedHits,
      wrongKeyCount: 0, extraCount, noteStatus: Object.fromEntries(expectedStatus),
    },
  };
}

export function checkReportMatchesOracle(report, expected) {
  const mismatches = [];
  if (report.targetCount !== expected.targetCount) mismatches.push(`targets ${report.targetCount} != ${expected.targetCount}`);
  if (report.hitCount !== expected.hitCount) mismatches.push(`hits ${report.hitCount} != ${expected.hitCount}`);
  if (report.missCount !== expected.missCount) mismatches.push(`misses ${report.missCount} != ${expected.missCount}`);
  if (report.wrongKeyCount !== expected.wrongKeyCount) mismatches.push(`wrongKeys ${report.wrongKeyCount} != ${expected.wrongKeyCount}`);
  if (report.extraCount !== expected.extraCount) mismatches.push(`extras ${report.extraCount} != ${expected.extraCount}`);
  for (const n of report.notes) {
    const want = expected.noteStatus[n.id];
    if (want && n.status !== want) mismatches.push(`note ${n.id} ${n.status} != ${want}`);
  }
  return mismatches;
}

// Full measured path: score -> compact view model (what the UI renders) ->
// JSON payload (what could be shipped/logged). Returns timing + correctness.
export function benchmarkHandScoring(pressCount = 100_000) {
  const track = buildHandPerfTrack({ pressCount });
  const t0 = nowMs();
  const report = scoreHandTrack({ hand: track.hand, notes: track.notes, presses: track.presses, windowMs: track.windowMs });
  const t1 = nowMs();
  const view = summarizeScore(report, { wrongLimit: 200 });
  const t2 = nowMs();
  const json = JSON.stringify(view);
  const t3 = nowMs();
  const mismatches = checkReportMatchesOracle(report, track.expected);
  const elapsedMs = t3 - t0;
  return {
    ok: mismatches.length === 0 && elapsedMs < HAND_SCORE_GATE_MS,
    gateMs: HAND_SCORE_GATE_MS,
    pressCount: track.presses.length,
    targetCount: track.notes.length,
    scoreMs: Number((t1 - t0).toFixed(3)),
    summarizeMs: Number((t2 - t1).toFixed(3)),
    serializeMs: Number((t3 - t2).toFixed(3)),
    elapsedMs: Number(elapsedMs.toFixed(3)),
    jsonBytes: json.length,
    annotationMatch: mismatches.length === 0,
    mismatches,
    counts: {
      hits: report.hitCount, misses: report.missCount,
      wrongKeys: report.wrongKeyCount, extras: report.extraCount,
      score: report.score, accuracy: report.accuracy,
    },
  };
}
