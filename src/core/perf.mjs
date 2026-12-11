// Throughput + completion-to-light latency benchmark.
// The measured path is the real engine dispatch: a frame completes inside the
// framer, the engine applies it, and the attached "view" lights the key
// (a Map/Set state update standing in for the browser classList write).

import { encodeNoteFrame, nowMs, NOTE_FRAME_SIZE } from './protocol.mjs';
import { StreamingEngine } from './engine.mjs';

export const THROUGHPUT_GATE_EVENTS_PER_SEC = 60_000;
export const P95_LATENCY_GATE_MS = 22;

export function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

// Deterministic synthetic event stream: one NOTE_ON frame per event, cycling
// across the keyboard range so key-state updates touch many keys.
export function generateEventBytes(count, { startId = 1, piano = 0, seed = 20261210 } = {}) {
  const parts = new Array(count);
  let s = seed >>> 0;
  for (let i = 0; i < count; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const midi = 48 + (s % 37); // C3..C6
    const duration = 120 + (s % 900);
    parts[i] = encodeNoteFrame(
      { id: startId + i, piano: piano + (i % 2), midi, start: i * 10, duration, velocity: 40 + (s % 80) },
      i,
    );
  }
  // Concatenate without retaining the frame array in the hot path.
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

// Minimal DOM-view stand-in: press/release mutate key holder state exactly
// like KeyboardView's class toggles.
class BenchKeyView {
  constructor() {
    this.lit = new Set();
    this.presses = 0;
  }
  press(midi, piano, id) {
    this.presses++;
    this.lit.add(`${piano}:${midi}`);
  }
  release(midi, piano) {
    this.lit.delete(`${piano}:${midi}`);
  }
}

export function benchmarkIngestion(count = 60_000) {
  const bytes = generateEventBytes(count);
  const view = new BenchKeyView();
  const latencies = [];
  let lightCalls = 0;

  const engine = new StreamingEngine({
    onEvent(event) {
      if (event.kind === 'note') {
        // Completion timestamp was captured by the framer at the exact point
        // the full frame became available; measure through the key-light write.
        view.press(event.segment.midi, event.segment.piano, event.segment.id);
        lightCalls++;
        latencies.push(nowMs() - event.completedAt);
      }
    },
  });

  // Warm up a smaller run to stabilize JIT.
  const warm = generateEventBytes(2000);
  const warmEngine = new StreamingEngine();
  warmEngine.feed(warm);

  const t0 = nowMs();
  engine.feed(bytes);
  const t1 = nowMs();
  engine.markEnd();

  const elapsedMs = t1 - t0;
  const sorted = latencies.slice().sort((a, b) => a - b);
  const result = {
    events: count,
    framesDelivered: engine.framer.framesDelivered,
    lightCalls,
    elapsedMs: Number(elapsedMs.toFixed(3)),
    eventsPerSecond: Math.round((count / elapsedMs) * 1000),
    latencySamples: latencies.length,
    latency: {
      p50Ms: Number(percentile(sorted, 50).toFixed(4)),
      p95Ms: Number(percentile(sorted, 95).toFixed(4)),
      p99Ms: Number(percentile(sorted, 99).toFixed(4)),
      maxMs: Number(sorted[sorted.length - 1].toFixed(4)),
      meanMs: Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(4)),
    },
    gates: {
      throughput60k: Math.round((count / elapsedMs) * 1000) >= THROUGHPUT_GATE_EVENTS_PER_SEC,
      p95Under22ms: percentile(sorted, 95) < P95_LATENCY_GATE_MS,
    },
  };
  result.ok = result.gates.throughput60k && result.gates.p95Under22ms;
  return result;
}

// Per-chunk arrival latency: feed the stream one frame-chunk at a time and
// measure the full feed() call (final byte -> handler returns). This is the
// most conservative end-to-end processing measure short of real DOM paint.
export function benchmarkPerFrameArrival(count = 20_000) {
  const bytes = generateEventBytes(count);
  const view = new BenchKeyView();
  const latencies = [];
  const engine = new StreamingEngine({ onEvent: (e) => { if (e.kind === 'note') view.press(e.segment.midi, e.segment.piano, e.segment.id); } });
  let off = 0;
  // Frame size is fixed for NOTE_ON (header + 16 B payload + CRC).
  const FRAME = NOTE_FRAME_SIZE;
  const tGlobal0 = nowMs();
  while (off < bytes.length) {
    const chunk = bytes.subarray(off, Math.min(off + FRAME, bytes.length));
    const t0 = nowMs();
    engine.feed(chunk);
    latencies.push(nowMs() - t0);
    off += chunk.length;
  }
  const totalMs = nowMs() - tGlobal0;
  const sorted = latencies.slice().sort((a, b) => a - b);
  return {
    events: count,
    totalMs: Number(totalMs.toFixed(3)),
    eventsPerSecond: Math.round((count / totalMs) * 1000),
    p95Ms: Number(percentile(sorted, 95).toFixed(4)),
    p99Ms: Number(percentile(sorted, 99).toFixed(4)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(4)),
    ok: percentile(sorted, 95) < P95_LATENCY_GATE_MS,
  };
}
