// Built-in validation etude: "C 大调双琴练习曲".
//
// Contents:
//   * Four chord blocks (C / Am / F / G) plus a final chord — simultaneous
//     notes that must light together.
//   * Piano II (stream 1) counter-line entering in the F section, giving a
//     genuine two-stream performance.
//   * Climax: Piano I plays E4 (id 29) as a long note whose duration is then
//     AMENDED by a CORRECT_DURATION frame (1400 -> 2600 ms extension).
//   * Immediately after that correction frame, Piano II's legato E4
//     (id 30, same pitch, attacks 600 ms later) frame is the one the
//     scripted transport cuts one byte short (missing its final CRC byte).
//
// Left/right hand practice split: every NOTE_ON carries `hand` (0 左手 /
// 1 右手) and `finger` (1..5 指法) fields straight in the event stream.
// The id29/id30 E4 pair is also a same-note hand switch (左手长音 -> 右手
// 连音); the previous hand's long note ends at its amended plan [8200,
// 10800) regardless of the switch.
//
// The SEQUENCE order is the wire arrival order and is what the byte-level
// truncation drills cut into. Musical playback uses each note's own start.

import {
  encodeFrame,
  encodeNoteFrame,
  encodeCorrectionFrame,
  concatBytes,
  parseAllFrames,
  EventType,
} from './protocol.mjs';
import { midiToName } from './notes.mjs';

export const PIANOS = Object.freeze([
  { id: 0, key: 'piano1', label: '琴一 · Piano I', short: '琴一', color: '#2f7df6' },
  { id: 1, key: 'piano2', label: '琴二 · Piano II', short: '琴二', color: '#f08a1e' },
]);

// Ordered operations. Note ids are stable identities referenced by corrections
// and by the reference table / exports.
const SEQUENCE = [
  // ---- Bar 1: C major chord + melody (piano I) ----
  { op: 'note', id: 1, piano: 0, midi: 60, start: 0, duration: 480, velocity: 82, hand: 0, finger: 5, group: 'C 和弦' },
  { op: 'note', id: 2, piano: 0, midi: 64, start: 0, duration: 480, velocity: 80, hand: 1, finger: 1, group: 'C 和弦' },
  { op: 'note', id: 3, piano: 0, midi: 67, start: 0, duration: 480, velocity: 80, hand: 1, finger: 3, group: 'C 和弦' },
  { op: 'note', id: 4, piano: 0, midi: 64, start: 500, duration: 450, velocity: 78, hand: 1, finger: 2 },
  { op: 'note', id: 5, piano: 0, midi: 67, start: 1000, duration: 450, velocity: 78, hand: 1, finger: 3 },
  { op: 'note', id: 6, piano: 0, midi: 72, start: 1500, duration: 480, velocity: 84, hand: 1, finger: 5 },
  // ---- Bar 2: Am chord + melody ----
  { op: 'note', id: 7, piano: 0, midi: 57, start: 2000, duration: 480, velocity: 80, hand: 0, finger: 5, group: 'Am 和弦' },
  { op: 'note', id: 8, piano: 0, midi: 60, start: 2000, duration: 480, velocity: 80, hand: 1, finger: 1, group: 'Am 和弦' },
  { op: 'note', id: 9, piano: 0, midi: 64, start: 2000, duration: 480, velocity: 80, hand: 1, finger: 2, group: 'Am 和弦' },
  { op: 'note', id: 10, piano: 0, midi: 69, start: 2500, duration: 450, velocity: 78, hand: 1, finger: 4 },
  { op: 'note', id: 11, piano: 0, midi: 72, start: 3000, duration: 450, velocity: 78, hand: 1, finger: 5 },
  { op: 'note', id: 12, piano: 0, midi: 76, start: 3500, duration: 480, velocity: 84, hand: 1, finger: 5 },
  // ---- Bar 3: F chord; piano II enters with a counter-line ----
  { op: 'note', id: 13, piano: 0, midi: 53, start: 4000, duration: 480, velocity: 80, hand: 0, finger: 5, group: 'F 和弦' },
  { op: 'note', id: 14, piano: 0, midi: 57, start: 4000, duration: 480, velocity: 80, hand: 0, finger: 3, group: 'F 和弦' },
  { op: 'note', id: 15, piano: 0, midi: 60, start: 4000, duration: 480, velocity: 80, hand: 0, finger: 1, group: 'F 和弦' },
  { op: 'note', id: 16, piano: 1, midi: 64, start: 4000, duration: 900, velocity: 62, hand: 1, finger: 2, voice: 'counter' },
  { op: 'note', id: 17, piano: 0, midi: 65, start: 4500, duration: 450, velocity: 78, hand: 1, finger: 3 },
  { op: 'note', id: 18, piano: 1, midi: 67, start: 5000, duration: 900, velocity: 62, hand: 1, finger: 4, voice: 'counter' },
  { op: 'note', id: 19, piano: 0, midi: 67, start: 5000, duration: 450, velocity: 78, hand: 0, finger: 2 },
  { op: 'note', id: 20, piano: 0, midi: 72, start: 5500, duration: 480, velocity: 84, hand: 1, finger: 5 },
  // ---- Bar 4: G chord + piano II counter-line ----
  { op: 'note', id: 21, piano: 0, midi: 55, start: 6000, duration: 480, velocity: 80, hand: 0, finger: 5, group: 'G 和弦' },
  { op: 'note', id: 22, piano: 0, midi: 59, start: 6000, duration: 480, velocity: 80, hand: 0, finger: 4, group: 'G 和弦' },
  { op: 'note', id: 23, piano: 0, midi: 62, start: 6000, duration: 480, velocity: 80, hand: 0, finger: 2, group: 'G 和弦' },
  { op: 'note', id: 24, piano: 1, midi: 62, start: 6000, duration: 900, velocity: 62, hand: 1, finger: 1, voice: 'counter' },
  { op: 'note', id: 25, piano: 0, midi: 67, start: 6500, duration: 450, velocity: 78, hand: 1, finger: 3 },
  { op: 'note', id: 26, piano: 1, midi: 59, start: 7000, duration: 900, velocity: 62, hand: 0, finger: 4, voice: 'counter' },
  { op: 'note', id: 27, piano: 0, midi: 71, start: 7000, duration: 450, velocity: 78, hand: 1, finger: 2 },
  { op: 'note', id: 28, piano: 0, midi: 74, start: 7500, duration: 480, velocity: 84, hand: 1, finger: 4 },
  // ---- Climax: same E4 across two HANDS + extension correction ----
  { op: 'note', id: 29, piano: 0, midi: 64, start: 8200, duration: 1400, velocity: 88, hand: 0, finger: 4, voice: 'long-a', label: '左手 长音 E4' },
  { op: 'correct', target: 29, piano: 0, duration: 2600, reason: '伸展时值更正 +1200ms' },
  { op: 'note', id: 30, piano: 1, midi: 64, start: 8800, duration: 1500, velocity: 70, hand: 1, finger: 1, voice: 'legato-b', label: '右手 连音 E4（同音换手）' },
  // ---- Final cadence (delivered after the simulated reconnection) ----
  { op: 'note', id: 31, piano: 0, midi: 60, start: 10800, duration: 1300, velocity: 86, hand: 0, finger: 5, group: '终止和弦' },
  { op: 'note', id: 32, piano: 0, midi: 64, start: 10800, duration: 1300, velocity: 84, hand: 0, finger: 3, group: '终止和弦' },
  { op: 'note', id: 33, piano: 0, midi: 67, start: 10800, duration: 1300, velocity: 84, hand: 0, finger: 1, group: '终止和弦' },
  { op: 'note', id: 34, piano: 1, midi: 67, start: 10800, duration: 1300, velocity: 70, hand: 1, finger: 1, group: '终止和弦' },
  { op: 'note', id: 35, piano: 1, midi: 72, start: 10800, duration: 1300, velocity: 70, hand: 1, finger: 5, group: '终止和弦' },
];

export const ETUDE_META = Object.freeze({
  id: 'kprec-etude-c-dual-v1',
  title: 'C 大调双琴练习曲（含和弦 / 同音交错 / 时值更正 / 左右手分轨指法）',
  tempoQuarterMs: 500,
  totalDurationMs: 12100,
  noteCount: SEQUENCE.filter((o) => o.op === 'note').length,
  correctionCount: SEQUENCE.filter((o) => o.op === 'correct').length,
  handCount: { left: SEQUENCE.filter((o) => o.op === 'note' && o.hand === 0).length,
    right: SEQUENCE.filter((o) => o.op === 'note' && o.hand === 1).length },
  chordGroups: ['C 和弦', 'Am 和弦', 'F 和弦', 'G 和弦', '终止和弦'],
  scenarioCutNoteId: 30,
  correctedNoteId: 29,
  handSwitch: { previousHandNoteId: 29, nextHandNoteId: 30, midi: 64 },
});

function buildReference() {
  const byId = new Map();
  const rows = [];
  for (const op of SEQUENCE) {
    if (op.op === 'note') {
      const row = {
        order: rows.length + 1,
        id: op.id,
        piano: op.piano,
        pianoLabel: PIANOS[op.piano].label,
        hand: op.hand === 1 ? 1 : 0,
        handLabel: op.hand === 1 ? '右手' : '左手',
        finger: op.finger || 0,
        midi: op.midi,
        name: midiToName(op.midi),
        start: op.start,
        duration: op.duration,
        end: op.start + op.duration,
        velocity: op.velocity,
        group: op.group || null,
        voice: op.voice || null,
        label: op.label || null,
        corrected: false,
        originalDuration: op.duration,
        correctionReason: null,
      };
      byId.set(op.id, row);
      rows.push(row);
    } else if (op.op === 'correct') {
      const row = byId.get(op.target);
      if (!row) throw new Error(`correction targets missing note ${op.target}`);
      row.originalDuration = row.duration;
      row.duration = op.duration;
      row.end = row.start + op.duration;
      row.corrected = true;
      row.correctionReason = op.reason || 'duration correction';
      row.correctionDelta = op.duration - row.originalDuration;
    }
  }
  return rows;
}

export const REFERENCE = buildReference();

export function buildEtude() {
  const frames = [];
  const encoded = [];
  let seq = 0;
  for (const op of SEQUENCE) {
    let frameBytes;
    if (op.op === 'note') {
      frameBytes = encodeNoteFrame(op, seq++);
    } else if (op.op === 'correct') {
      frameBytes = encodeCorrectionFrame({ targetId: op.target, duration: op.duration, piano: op.piano }, seq++);
    } else {
      frameBytes = encodeFrame({ piano: 0, type: EventType.META, seq: seq++, payload: new Uint8Array() });
    }
    encoded.push(frameBytes);
  }
  const bytes = concatBytes(encoded);
  const parsed = parseAllFrames(bytes);
  if (parsed.truncated) throw new Error('internal error: etude stream does not parse completely');
  frames.push(...parsed.frames);

  const bFrame = frames.find((f) => f.type === EventType.NOTE_ON && f.note.id === ETUDE_META.scenarioCutNoteId);
  const aCorrectionFrame = frames.find(
    (f) => f.type === EventType.CORRECT_DURATION && f.correction.targetId === ETUDE_META.correctedNoteId,
  );
  const aNoteFrame = frames.find((f) => f.type === EventType.NOTE_ON && f.note.id === ETUDE_META.correctedNoteId);
  if (!bFrame || !aCorrectionFrame || !aNoteFrame) throw new Error('scenario frames missing');
  if (!(aNoteFrame.offset < aCorrectionFrame.offset && aCorrectionFrame.offset < bFrame.offset)) {
    throw new Error('scenario frame ordering violates the cut narrative');
  }

  // The scripted break happens one byte before the torn Piano-II legato frame
  // ends: exactly its final CRC byte is missing ("尚差尾字节").
  const cutOffset = bFrame.end - 1;
  const prefix = bytes.subarray(0, cutOffset);
  const prefixParse = parseAllFrames(prefix);

  return {
    meta: ETUDE_META,
    sequence: SEQUENCE,
    reference: REFERENCE.map((r) => ({ ...r })),
    bytes,
    frames,
    scenario: {
      cutOffset,
      bFrameStart: bFrame.offset,
      bFrameEnd: bFrame.end,
      bFrameLength: bFrame.length,
      bMissingBytes: bFrame.end - cutOffset, // 1
      aNoteOffset: aNoteFrame.offset,
      aCorrectionOffset: aCorrectionFrame.offset,
      prefixCompleteFrames: prefixParse.frames.length,
      prefixTruncatedOffset: prefixParse.truncationOffset,
    },
  };
}

// Deterministic chunking for transport simulation.
export function chunkBytes(bytes, chunkSize, seed = 1) {
  const chunks = [];
  let s = seed >>> 0 || 1;
  let off = 0;
  while (off < bytes.length) {
    // Deterministic pseudo-random chunk sizes around chunkSize.
    s = (s * 1664525 + 1013904223) >>> 0;
    const jitter = chunkSize > 1 ? (s % Math.max(2, chunkSize)) : 0;
    const size = Math.min(bytes.length - off, Math.max(1, chunkSize + jitter - Math.floor(chunkSize / 2)));
    chunks.push(bytes.subarray(off, off + size));
    off += size;
  }
  return chunks;
}
