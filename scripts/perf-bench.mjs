#!/usr/bin/env node
// Performance CLI: node scripts/perf-bench.mjs [events] [--json]
import { benchmarkIngestion, benchmarkPerFrameArrival, THROUGHPUT_GATE_EVENTS_PER_SEC, P95_LATENCY_GATE_MS } from '../src/core/perf.mjs';

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const count = Number(args.find((a) => /^\d+$/.test(a)) || 60000);

const bulk = benchmarkIngestion(count);
const perFrame = benchmarkPerFrameArrival(Math.min(20000, count));

const report = {
  requirement: { minEventsPerSecond: THROUGHPUT_GATE_EVENTS_PER_SEC, maxP95LatencyMs: P95_LATENCY_GATE_MS },
  bulkBatch: bulk,
  oneFramePerChunk: perFrame,
  ok: bulk.ok && perFrame.ok,
  cpu: { cores: Number(process.env.NODE_V8_MAX_THREADS || '') || undefined, platform: process.platform, arch: process.arch, node: process.version },
};

if (asJson) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
  console.log('=== KPR performance benchmark ===');
  console.log(`bulk ingest   : ${bulk.events} events in ${bulk.elapsedMs} ms -> ${bulk.eventsPerSecond.toLocaleString()} events/s`);
  console.log(`latency collect->light : p50 ${bulk.latency.p50Ms} ms | p95 ${bulk.latency.p95Ms} ms | p99 ${bulk.latency.p99Ms} ms | max ${bulk.latency.maxMs} ms`);
  console.log(`per-frame feed: ${perFrame.eventsPerSecond.toLocaleString()} events/s, feed() p95 ${perFrame.p95Ms} ms, max ${perFrame.maxMs} ms`);
  console.log(`gates         : throughput>=${THROUGHPUT_GATE_EVENTS_PER_SEC}/s ${bulk.gates.throughput60k ? 'PASS' : 'FAIL'}; P95<${P95_LATENCY_GATE_MS}ms ${bulk.gates.p95Under22ms ? 'PASS' : 'FAIL'}`);
  console.log(`overall       : ${report.ok ? 'PASS' : 'FAIL'}`);
}
process.exit(report.ok ? 0 : 1);
