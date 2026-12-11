// Node-side hand performance gate: the browser-safe serial benchmark lives in
// hand-bench.mjs (the UI imports it directly). This module adds the dual-worker
// (two cores, one hand per worker) path and re-exports the serial API for the
// Node test / check scripts.
import { Worker } from 'node:worker_threads';
import { scoreHandTrack, canonicalScore } from './practice.mjs';
import { nowMs } from './protocol.mjs';
import {
  HAND_SCORE_GATE_MS,
  buildHandPerfTrack,
  checkReportMatchesOracle,
  benchmarkHandScoring,
} from './hand-bench.mjs';

export {
  HAND_SCORE_GATE_MS,
  buildHandPerfTrack,
  checkReportMatchesOracle,
  benchmarkHandScoring,
};

function scoreInWorker(job) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./hand-score-worker.mjs', import.meta.url));
    const timer = setTimeout(() => { worker.terminate(); reject(new Error('hand scoring worker timeout')); }, 30_000);
    worker.once('message', (msg) => {
      clearTimeout(timer);
      worker.terminate().then(() => resolve(msg));
    });
    worker.once('error', (err) => { clearTimeout(timer); worker.terminate(); reject(err); });
    worker.postMessage(job);
  });
}

// Two-hand dual-core lookback: each worker scores one hand partition; the
// merged canonical result must equal running both scores in-process.
export async function benchmarkDualCoreHandScoring({ totalPresses = 100_000 } = {}) {
  const half = Math.floor(totalPresses / 2);
  const left = buildHandPerfTrack({ pressCount: half, targetCount: 1000, seed: 11 });
  const right = buildHandPerfTrack({ pressCount: totalPresses - half, targetCount: 1000, seed: 22 });
  left.hand = 0; right.hand = 1;
  left.notes.forEach((n) => { n.hand = 0; });
  right.notes.forEach((n) => { n.hand = 1; });

  const serialStart = nowMs();
  const serialL = scoreHandTrack({ hand: 0, notes: left.notes, presses: left.presses, windowMs: left.windowMs });
  const serialR = scoreHandTrack({ hand: 1, notes: right.notes, presses: right.presses, windowMs: right.windowMs });
  const serialMs = nowMs() - serialStart;

  const wallStart = nowMs();
  const [msgL, msgR] = await Promise.all([
    scoreInWorker({ hand: 0, notes: left.notes, presses: left.presses, windowMs: left.windowMs }),
    scoreInWorker({ hand: 1, notes: right.notes, presses: right.presses, windowMs: right.windowMs }),
  ]);
  const wallMs = nowMs() - wallStart;
  if (!msgL.ok || !msgR.ok) throw new Error(`worker failed: ${JSON.stringify(msgL.error || msgR.error)}`);

  const equivL = JSON.stringify(canonicalScore(msgL.report)) === JSON.stringify(canonicalScore(serialL));
  const equivR = JSON.stringify(canonicalScore(msgR.report)) === JSON.stringify(canonicalScore(serialR));
  const annoL = checkReportMatchesOracle(msgL.report, left.expected).length === 0;
  const annoR = checkReportMatchesOracle(msgR.report, right.expected).length === 0;
  return {
    ok: equivL && equivR && annoL && annoR && wallMs < HAND_SCORE_GATE_MS,
    cores: 2,
    totalPresses: totalPresses,
    wallMs: Number(wallMs.toFixed(3)),
    serialMs: Number(serialMs.toFixed(3)),
    equivalence: { left: equivL, right: equivR },
    annotationMatch: { left: annoL, right: annoR },
    counts: {
      left: { hits: msgL.report.hitCount, misses: msgL.report.missCount, extras: msgL.report.extraCount },
      right: { hits: msgR.report.hitCount, misses: msgR.report.missCount, extras: msgR.report.extraCount },
    },
  };
}
