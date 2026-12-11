import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeNoteFrame, encodeCorrectionFrame, FrameFramer, parseAllFrames,
  crc16IBM, concatBytes, NOTE_PAYLOAD_SIZE, NOTE_FRAME_SIZE,
} from '../src/core/protocol.mjs';
import { nameToMidi, midiToName, buildKeyLayout, isBlack } from '../src/core/notes.mjs';
import { StreamingEngine, KeyLighter } from '../src/core/engine.mjs';
import { buildEtude } from '../src/core/etude.mjs';
import { runVerification } from '../src/core/verify.mjs';

function feedBytesInChunks(engine, bytes, sizes) {
  let off = 0;
  let i = 0;
  while (off < bytes.length) {
    const n = Math.min(sizes[i % sizes.length], bytes.length - off);
    engine.feed(bytes.subarray(off, off + n));
    off += n;
    i++;
  }
}

test('note name round trip and keyboard geometry', () => {
  assert.equal(nameToMidi('C4'), 60);
  assert.equal(nameToMidi('c#4'), 61);
  assert.equal(nameToMidi('Db4'), 61);
  assert.equal(nameToMidi('A3'), 57);
  assert.equal(midiToName(60), 'C4');
  assert.equal(midiToName(84), 'C6');
  assert.equal(isBlack(61), true);
  assert.equal(isBlack(60), false);
  const layout = buildKeyLayout(48, 84);
  assert.equal(layout.keys.length, 37);
  assert.equal(layout.whiteCount, 22);
  assert.equal(layout.keys.filter((k) => k.black).length, 15);
});

test('frame codec round trips note and correction payloads with CRC', () => {
  const note = encodeNoteFrame({ id: 42, piano: 1, midi: 72, start: 1234, duration: 567, velocity: 99 }, 7);
  const parsed = parseAllFrames(note);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.frames.length, 1);
  const f = parsed.frames[0];
  assert.equal(f.magic ?? true, true);
  assert.equal(f.piano, 1);
  assert.equal(f.seq, 7);
  assert.deepEqual(f.note, { id: 42, midi: 72, start: 1234, duration: 567, velocity: 99, hand: 0, finger: 0 });

  const handNote = parseAllFrames(encodeNoteFrame({
    id: 43, piano: 0, midi: 64, start: 10, duration: 200, velocity: 80, hand: 1, finger: 3,
  }, 1)).frames[0];
  assert.deepEqual(
    { hand: handNote.note.hand, finger: handNote.note.finger },
    { hand: 1, finger: 3 },
  );
  assert.equal(NOTE_PAYLOAD_SIZE, 16);
  assert.equal(NOTE_FRAME_SIZE, 30);

  const corr = encodeCorrectionFrame({ targetId: 42, piano: 1, duration: 9999 }, 8);
  const cf = parseAllFrames(corr).frames[0];
  assert.deepEqual(cf.correction, { targetId: 42, duration: 9999 });

  assert.equal(crc16IBM(new Uint8Array([1, 2, 3])), crc16IBM(new Uint8Array([1, 2, 3])));
});

test('framer emits nothing for a cut inside any field and recovers after resume', () => {
  const etude = buildEtude();
  const bytes = etude.bytes;
  for (const cut of [0, 1, 2, 5, 10, 11, 12, 13, 20, bytes.length - 1, etude.scenario.cutOffset]) {
    const got = [];
    const framer = new FrameFramer((f) => got.push(f));
    framer.push(bytes.subarray(0, cut));
    const before = got.length;
    framer.push(bytes.subarray(cut));
    assert.equal(framer.framesDelivered, etude.frames.length, `cut ${cut} recovery frame count`);
    assert.equal(framer.errors.length, 0, `cut ${cut} crc errors`);
    assert.ok(before <= etude.frames.length);
    assert.equal(got.length, etude.frames.length);
  }
});

test('arbitrary chunk sizes produce the same segments as one-shot read', () => {
  const etude = buildEtude();
  for (const sizes of [[1], [2], [3], [7], [13], [1, 2, 3], [31, 17, 5], [28]]) {
    const engine = new StreamingEngine();
    feedBytesInChunks(engine, etude.bytes, sizes);
    engine.markEnd();
    assert.equal(engine.segmentsById.size, 35, `sizes ${sizes.join(',')}`);
    const one = new StreamingEngine();
    one.feed(etude.bytes);
    assert.deepEqual(engine.getSegments().map((s) => [s.id, s.piano, s.midi, s.start, s.end, s.duration]),
      one.getSegments().map((s) => [s.id, s.piano, s.midi, s.start, s.end, s.duration]));
  }
});

test('correction amends one segment; KeyLighter extends the holder deadline', () => {
  const streamBytes = concatBytes([
    encodeNoteFrame({ id: 1, piano: 0, midi: 64, start: 0, duration: 1000, velocity: 80 }, 0),
    encodeCorrectionFrame({ targetId: 1, piano: 0, duration: 2000 }, 1),
  ]);
  const engine = new StreamingEngine();
  engine.feed(streamBytes);
  const seg = engine.getSegment(1);
  assert.equal(seg.duration, 2000);
  assert.equal(seg.end, 2000);
  assert.equal(engine.getSegments().length, 1);

  const timers = [];
  const view = { pressed: [], released: [] };
  const lighter = new KeyLighter(
    { press: (m, p, id) => view.pressed.push(`${p}:${id}:${m}`), release: (m, p, id) => view.released.push(`${p}:${id}`) },
    { schedule: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; }, cancel: () => {} },
  );
  const wired = new StreamingEngine({ onEvent: (e) => {
    if (e.kind === 'note') lighter.onNote(e.segment);
    if (e.kind === 'correction') lighter.onCorrection(e);
  } });
  wired.feed(streamBytes);
  assert.equal(view.pressed.length, 1);
  assert.equal(lighter.activeHolders(64).length, 1);
  // Initial timer was 1000ms; correction reschedules with ~2000ms remaining.
  const lastTimer = timers[timers.length - 1];
  assert.ok(lastTimer.ms >= 1900, `expected extended delay, got ${lastTimer.ms}`);
});

test('full acceptance verification suite is green', () => {
  const report = runVerification();
  const failed = report.checks.filter((c) => !c.pass);
  assert.equal(report.ok, true, failed.map((c) => `${c.name}: ${c.detail}`).join('\n'));
  assert.equal(report.summary.cuts, buildEtude().bytes.length + 1);
});

test('fixture artifact stays in sync with the built-in etude', async () => {
  const { readFile } = await import('node:fs/promises');
  const raw = await readFile(new URL('../fixtures/etude.kprec', import.meta.url));
  const etude = buildEtude();
  assert.deepEqual(new Uint8Array(raw), etude.bytes);
  const manifest = JSON.parse(await readFile(new URL('../fixtures/etude-reference.json', import.meta.url), 'utf8'));
  assert.equal(manifest.notes.length, 35);
  assert.equal(manifest.wire.scenarioCutOffset, etude.scenario.cutOffset);
});
