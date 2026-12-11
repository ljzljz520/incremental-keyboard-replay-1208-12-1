#!/usr/bin/env node
// Hand-scoring performance gate: 100,000 keystroke lookback against the
// exact per-note oracle, serial path plus a two-worker (dual-core) split
// whose canonical result must equal serial. Writes reports/hand-perf.json.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { benchmarkHandScoring, benchmarkDualCoreHandScoring, HAND_SCORE_GATE_MS } from '../src/core/hand-perf.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(resolve(root, 'reports'), { recursive: true });

const started = Date.now();
const serial = benchmarkHandScoring(100_000);
console.log('\n=== 分手成绩回看性能（100,000 击键，预算 1000ms）===');
console.log(`serial score+summarize+json: ${serial.elapsedMs} ms (score ${serial.scoreMs}, view ${serial.summarizeMs}, json ${serial.serializeMs})`);
console.log(`annotation match: ${serial.annotationMatch} | counts ${JSON.stringify(serial.counts)}`);

const dual = await benchmarkDualCoreHandScoring({ totalPresses: 100_000 });
console.log(`dual-worker wall: ${dual.wallMs} ms (serial partition ${dual.serialMs} ms) | equivalence ${JSON.stringify(dual.equivalence)} | oracle ${JSON.stringify(dual.annotationMatch)}`);

const ok = serial.ok && dual.ok;
const artifact = {
  ok,
  finishedAt: new Date().toISOString(),
  durationMs: Date.now() - started,
  gateMs: HAND_SCORE_GATE_MS,
  serial,
  dualCore: dual,
};
writeFileSync(resolve(root, 'reports/hand-perf.json'), JSON.stringify(artifact, null, 2) + '\n');

console.log(`\n=== 手部性能: ${ok ? 'GATE PASS (<1000ms, oracle exact, dual-core equivalent)' : 'GATE FAILED'} ===`);
console.log('报告已写入 reports/hand-perf.json');
process.exit(ok ? 0 : 1);
