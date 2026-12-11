// Worker thread entry for dual-core hand scoring. One worker scores one hand
// partition with the same pure scorer the browser/Node main thread uses, so
// parallel results are canonical-identical to serial execution.
import { parentPort } from 'node:worker_threads';
import { scoreHandTrack } from './practice.mjs';

parentPort.on('message', (job) => {
  try {
    const report = scoreHandTrack(job);
    parentPort.postMessage({ ok: true, report });
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err && err.stack ? err.stack : err) });
  }
});
