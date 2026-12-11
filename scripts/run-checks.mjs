#!/usr/bin/env node
// Acceptance gate: exhaustive streaming equivalence + overlap invariants +
// throughput/latency budgets + left/right hand split acceptance and the
// 100k-keystroke hand scoring budget. Exits non-zero on any failure.
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runVerification } from '../src/core/verify.mjs';
import { benchmarkIngestion, benchmarkPerFrameArrival, THROUGHPUT_GATE_EVENTS_PER_SEC, P95_LATENCY_GATE_MS } from '../src/core/perf.mjs';
import { runHandAcceptance } from '../src/core/hand-acceptance.mjs';
import { benchmarkHandScoring, benchmarkDualCoreHandScoring } from '../src/core/hand-perf.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(resolve(root, 'reports'), { recursive: true });

async function main() {
  const started = Date.now();
  const verification = runVerification();

  console.log('\n=== 流式断流等价 / 语义校验 ===');
  for (const c of verification.checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  — ${c.detail}` : ''}`);
  }

  console.log('\n=== 性能预算（60,000 events/s；P95 < 22ms）===');
  const bulk = benchmarkIngestion(60_000);
  const perFrame = benchmarkPerFrameArrival(20_000);
  console.log(`unpinned bulk : ${bulk.eventsPerSecond.toLocaleString()} events/s | collect->light P95 ${bulk.latency.p95Ms} ms (p99 ${bulk.latency.p99Ms}, max ${bulk.latency.maxMs})`);
  console.log(`per-frame feed: ${perFrame.eventsPerSecond.toLocaleString()} events/s | feed() P95 ${perFrame.p95Ms} ms`);

  // Best-effort single-core evidence: pin the benchmark process to CPU 0.
  let pinned = null;
  const taskset = spawnSync('taskset', ['-c', '0', process.execPath, resolve(root, 'scripts/perf-bench.mjs'), '60000', '--json'], {
    cwd: root, encoding: 'utf8', timeout: 120_000,
  });
  if (taskset.status === 0) {
    try {
      pinned = JSON.parse(taskset.stdout);
      console.log(`pinned cpu0   : ${pinned.bulkBatch.eventsPerSecond.toLocaleString()} events/s | P95 ${pinned.bulkBatch.latency.p95Ms} ms | gate ${pinned.ok ? 'PASS' : 'FAIL'}`);
    } catch {
      console.log('taskset output unparseable:', taskset.stdout.slice(0, 200));
    }
  } else {
    console.log('taskset not available; relying on in-process single-threaded Node measurement');
  }

  console.log('\n=== 左右手分轨验收（32 交叉指法和弦 / 字段断口续读 / 半音号挂起 / 换手长音）===');
  const handAcceptance = runHandAcceptance();
  for (const c of handAcceptance.checks) {
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  — ${c.detail}` : ''}`);
  }

  console.log('\n=== 分手成绩回看性能（100,000 击键 / 1000ms / 双核 worker）===');
  const handPerf = benchmarkHandScoring(100_000);
  console.log(`serial        : ${handPerf.elapsedMs} ms (score ${handPerf.scoreMs}) | oracle ${handPerf.annotationMatch ? 'MATCH' : 'MISMATCH'} | ${JSON.stringify(handPerf.counts)}`);
  const handDual = await benchmarkDualCoreHandScoring({ totalPresses: 100_000 });
  console.log(`dual workers  : wall ${handDual.wallMs} ms | canonical equiv ${JSON.stringify(handDual.equivalence)} | oracle ${JSON.stringify(handDual.annotationMatch)}`);

  const perfGate =
    bulk.gates.throughput60k && bulk.gates.p95Under22ms &&
    (!pinned || pinned.ok);
  const handGate = handAcceptance.ok && handPerf.ok && handDual.ok;
  const allOk = verification.ok && perfGate && handGate;

  const report = {
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    requirements: {
      throughputEventsPerSecond: THROUGHPUT_GATE_EVENTS_PER_SEC,
      p95LatencyMs: P95_LATENCY_GATE_MS,
      handScoreGateMs: 1000,
    },
    verification,
    performance: { bulk, perFrame, pinned },
    hand: {
      acceptance: {
        ok: handAcceptance.ok,
        checks: handAcceptance.checks,
        summary: handAcceptance.summary,
      },
      scoring: handPerf,
      dualCore: handDual,
    },
    gates: {
      verification: verification.ok,
      performance: perfGate,
      handSplit: handGate,
    },
    ok: allOk,
  };
  writeFileSync(resolve(root, 'reports/validation-report.json'), JSON.stringify(report, null, 2) + '\n');
  // Keep the standalone hand artifacts fresh as well.
  writeFileSync(resolve(root, 'reports/hand-acceptance.json'), JSON.stringify({
    ok: handAcceptance.ok, finishedAt: handAcceptance.finishedAt,
    checks: handAcceptance.checks, summary: handAcceptance.summary,
  }, null, 2) + '\n');
  writeFileSync(resolve(root, 'reports/hand-perf.json'), JSON.stringify({
    ok: handPerf.ok && handDual.ok, finishedAt: report.finishedAt,
    gateMs: 1000, serial: handPerf, dualCore: handDual,
  }, null, 2) + '\n');

  console.log(`\n=== 结果: ${allOk ? 'ALL CHECKS PASS' : 'CHECKS FAILED'} ===`);
  console.log('报告已写入 reports/validation-report.json（另含 reports/hand-acceptance.json、reports/hand-perf.json）');
  process.exit(allOk ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
