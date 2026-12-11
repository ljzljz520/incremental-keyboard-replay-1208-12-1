// KPR1 wire protocol: length-prefixed binary frames with CRC16.
//
// Frame layout (all integers little-endian):
//   u16 magic      = 0x504B ('K' 'P' on the wire)
//   u8  version    = 1
//   u8  piano      = stream/piano id (0 = 琴一, 1 = 琴二)
//   u8  type       = EventType
//   u8  flags
//   u32 seq        = monotonic frame sequence (writer assigned)
//   u16 payloadLen
//   bytes payload
//   u16 crc16      = CRC-16/IBM over every preceding byte (header + payload)
//
// NOTE_ON payload (16 B) carries the left/right hand split straight in the
// score event stream:
//   u32 id (音号) · u8 midi · u32 startMs · u32 durationMs (延音长度,
//   end = start + effective duration after CORRECT_DURATION) · u8 velocity ·
//   u8 hand (0 = 左手, 1 = 右手) · u8 finger (指法 0 = 未指定, 1..5)
//
// A framer only ever delivers a frame once the FULL declared frame (including
// its CRC) has arrived. A byte cut in any field therefore leaves a partial
// frame buffered and cannot produce a note.

export const MAGIC = 0x504b;
export const MAGIC_BYTES = new Uint8Array([0x4b, 0x50]);
export const PROTOCOL_VERSION = 1;
export const HEADER_SIZE = 12;
export const CRC_SIZE = 2;
export const MAX_PAYLOAD = 0xffff;

export const EventType = Object.freeze({
  NOTE_ON: 1,        // payload NotePayload
  CORRECT_DURATION: 2, // payload CorrectionPayload: amend a note's full duration
  META: 3,
});

// NOTE_ON payload: u32 id, u8 midi, u32 startMs, u32 durationMs, u8 velocity,
// u8 hand, u8 finger (16 B).
export const NOTE_PAYLOAD_SIZE = 16;
// Full on-wire size of a NOTE_ON frame (header + payload + CRC).
export const NOTE_FRAME_SIZE = HEADER_SIZE + NOTE_PAYLOAD_SIZE + CRC_SIZE;
// CORRECT_DURATION payload: u32 targetId, u32 durationMs (8 B)
export const CORRECTION_PAYLOAD_SIZE = 8;

export function crc16IBM(bytes, start = 0, end = bytes.length) {
  let crc = 0xffff;
  for (let i = start; i < end; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
    }
  }
  return crc >>> 0;
}

export function nowMs() {
  return globalThis.performance && typeof globalThis.performance.now === 'function'
    ? globalThis.performance.now()
    : Date.now();
}

function writeU16(view, offset, value) {
  view.setUint16(offset, value & 0xffff, true);
}
function writeU32(view, offset, value) {
  view.setUint32(offset, value >>> 0, true);
}
function readU16(view, offset) {
  return view.getUint16(offset, true);
}
function readU32(view, offset) {
  return view.getUint32(offset, true);
}

export function encodeFrame({ piano = 0, type, seq = 0, flags = 0, payload = new Uint8Array(0) }) {
  if (payload.length > MAX_PAYLOAD) throw new Error('payload too large');
  const total = HEADER_SIZE + payload.length + CRC_SIZE;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  writeU16(view, 0, MAGIC);
  out[2] = PROTOCOL_VERSION;
  out[3] = piano & 0xff;
  out[4] = type & 0xff;
  out[5] = flags & 0xff;
  writeU32(view, 6, seq);
  writeU16(view, 10, payload.length);
  out.set(payload, HEADER_SIZE);
  writeU16(view, HEADER_SIZE + payload.length, crc16IBM(out, 0, HEADER_SIZE + payload.length));
  return out;
}

export function encodeNotePayload({ id, midi, start, duration, velocity, hand = 0, finger = 0 }) {
  const p = new Uint8Array(NOTE_PAYLOAD_SIZE);
  const v = new DataView(p.buffer);
  writeU32(v, 0, id);
  p[4] = midi & 0xff;
  writeU32(v, 5, start);
  writeU32(v, 9, duration);
  p[13] = velocity & 0xff;
  p[14] = (hand === 1 ? 1 : 0); // 0 左手 / 1 右手
  p[15] = Math.max(0, Math.min(5, Number(finger) | 0)) & 0xff; // 0 未指定 / 1..5 指法
  return p;
}

export function encodeCorrectionPayload({ targetId, duration }) {
  const p = new Uint8Array(CORRECTION_PAYLOAD_SIZE);
  const v = new DataView(p.buffer);
  writeU32(v, 0, targetId);
  writeU32(v, 4, duration);
  return p;
}

export function encodeNoteFrame(note, seq) {
  return encodeFrame({
    piano: note.piano ?? 0,
    type: EventType.NOTE_ON,
    seq: seq ?? note.seq ?? 0,
    payload: encodeNotePayload(note),
  });
}

export function encodeCorrectionFrame(correction, seq) {
  return encodeFrame({
    piano: correction.piano ?? 0,
    type: EventType.CORRECT_DURATION,
    seq: seq ?? correction.seq ?? 0,
    payload: encodeCorrectionPayload(correction),
  });
}

export function decodeNotePayload(p) {
  const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
  return {
    id: readU32(v, 0),
    midi: p[4],
    start: readU32(v, 5),
    duration: readU32(v, 9),
    velocity: p[13],
    // Old 14-byte payloads decode with hand/finger defaulting to unspecified.
    hand: p.length >= 15 ? (p[14] === 1 ? 1 : 0) : 0,
    finger: p.length >= 16 ? (p[15] >= 1 && p[15] <= 5 ? p[15] : 0) : 0,
  };
}

export function decodeCorrectionPayload(p) {
  const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
  return { targetId: readU32(v, 0), duration: readU32(v, 4) };
}

// Decode one frame located at `offset` in `bytes`. Returns null when the
// buffer does not yet contain a complete frame; throws on a bad magic/CRC
// for a frame whose declared length is fully present.
export function decodeFrameAt(bytes, offset = 0) {
  if (bytes.length - offset < HEADER_SIZE) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.length - offset);
  const magic = readU16(dv, 0);
  if (magic !== MAGIC) throw new Error(`bad magic 0x${magic.toString(16)} at offset ${offset}`);
  const version = bytes[offset + 2];
  if (version !== PROTOCOL_VERSION) throw new Error(`unsupported protocol version ${version}`);
  const payloadLen = readU16(dv, 10);
  const total = HEADER_SIZE + payloadLen + CRC_SIZE;
  if (bytes.length - offset < total) return null;
  const crcStored = readU16(dv, HEADER_SIZE + payloadLen);
  const crcCalc = crc16IBM(bytes, offset, offset + HEADER_SIZE + payloadLen);
  if (crcStored !== crcCalc) {
    throw new Error(`CRC mismatch at frame offset ${offset} (stored ${crcStored}, calc ${crcCalc})`);
  }
  const payload = bytes.subarray(offset + HEADER_SIZE, offset + HEADER_SIZE + payloadLen);
  const frame = {
    offset,
    end: offset + total,
    length: total,
    version,
    piano: bytes[offset + 3],
    type: bytes[offset + 4],
    flags: bytes[offset + 5],
    seq: readU32(dv, 6),
    payloadLen,
    payload,
  };
  if (frame.type === EventType.NOTE_ON) frame.note = decodeNotePayload(payload);
  else if (frame.type === EventType.CORRECT_DURATION) frame.correction = decodeCorrectionPayload(payload);
  return frame;
}

// One-shot parse of a complete stream. Returns frames plus byte offsets.
export function parseAllFrames(bytes) {
  const frames = [];
  let offset = 0;
  while (offset < bytes.length) {
    const frame = decodeFrameAt(bytes, offset);
    if (frame === null) {
      return { frames, truncated: true, truncationOffset: offset, remainingBytes: bytes.length - offset };
    }
    frames.push(frame);
    offset = frame.end;
  }
  return { frames, truncated: false, truncationOffset: bytes.length, remainingBytes: 0 };
}

// Streaming framer: feed arbitrary chunks; complete frames are delivered to
// `onFrame(frame, completedAt)`. Partial frames stay buffered until more bytes
// arrive. Safe to feed a stream cut at ANY byte position.
//
// The buffer keeps a read position (_pos) and only compacts when new bytes
// are appended, so draining a large batch is O(total bytes), not O(frames²).
export class FrameFramer {
  constructor(onFrame) {
    this.onFrame = onFrame || null;
    this._buf = new Uint8Array(1 << 16);
    this._len = 0; // valid bytes occupy [0, _len)
    this._pos = 0; // consumed prefix boundary; unconsumed = [_pos, _len)
    this.resyncs = 0;
    this.errors = [];
    this.bytesAccepted = 0;
    this.framesDelivered = 0;
  }

  get bufferedBytes() {
    return this._len - this._pos;
  }

  // Inspect the buffered tail that has not yet become a deliverable frame.
  // Returns null when every buffered byte belongs to complete frames. The
  // practice scorer uses this to keep a half-arrived note id in "pending"
  // rather than counting the student's matching press as a wrong key.
  peekPartial() {
    const remaining = this._len - this._pos;
    if (remaining === 0) return null;
    const base = this._pos;
    if (remaining < HEADER_SIZE) {
      return { kind: 'header', bufferedBytes: remaining, headerComplete: false };
    }
    const payloadLen = new DataView(this._buf.buffer).getUint16(base + 10, true);
    const total = HEADER_SIZE + payloadLen + CRC_SIZE;
    if (remaining >= total) return null;
    const type = this._buf[base + 4];
    const payloadBytes = Math.max(0, Math.min(payloadLen, remaining - HEADER_SIZE));
    const isNote = type === EventType.NOTE_ON;
    return {
      kind: 'frame',
      type,
      payloadLen,
      frameTotal: total,
      bufferedBytes: remaining,
      missingBytes: total - remaining,
      payloadBytes,
      idBytesPresent: isNote ? Math.min(4, payloadBytes) : null,
      idComplete: isNote ? payloadBytes >= 4 : null,
      fingerComplete: isNote ? payloadBytes >= NOTE_PAYLOAD_SIZE : null,
    };
  }

  _compact() {
    if (this._pos === 0) return;
    if (this._pos >= this._len) {
      this._len = 0;
      this._pos = 0;
      return;
    }
    this._buf.copyWithin(0, this._pos, this._len);
    this._len -= this._pos;
    this._pos = 0;
  }

  _append(chunk) {
    if (!(chunk instanceof Uint8Array)) chunk = new Uint8Array(chunk);
    this.bytesAccepted += chunk.length;
    // Reclaim consumed prefix before adding more bytes.
    this._compact();
    if (this._len + chunk.length > this._buf.length) {
      let cap = this._buf.length;
      while (cap < this._len + chunk.length) cap *= 2;
      const grown = new Uint8Array(cap);
      grown.set(this._buf.subarray(0, this._len), 0);
      this._buf = grown;
    }
    this._buf.set(chunk, this._len);
    this._len += chunk.length;
  }

  _advance(n) {
    this._pos += n;
    if (this._pos === this._len) {
      this._len = 0;
      this._pos = 0;
    }
  }

  push(chunk) {
    this._append(chunk);
    const delivered = [];
    for (;;) {
      const remaining = this._len - this._pos;
      if (remaining < 2) break;
      const b0 = this._buf[this._pos];
      const b1 = this._buf[this._pos + 1];
      if (b0 !== MAGIC_BYTES[0] || b1 !== MAGIC_BYTES[1]) {
        // Resync: scan for the next magic occurrence within unconsumed bytes.
        let rel = -1;
        for (let i = this._pos + 1; i + 1 < this._len; i++) {
          if (this._buf[i] === MAGIC_BYTES[0] && this._buf[i + 1] === MAGIC_BYTES[1]) {
            rel = i;
            break;
          }
        }
        if (rel === -1) {
          // Keep the last byte in case it is the first magic byte.
          this._pos = this._len - 1;
          break;
        }
        this.resyncs += 1;
        this._pos = rel;
        continue;
      }
      if (remaining < HEADER_SIZE) break;
      const payloadLen = new DataView(this._buf.buffer).getUint16(this._pos + 10, true);
      const total = HEADER_SIZE + payloadLen + CRC_SIZE;
      if (remaining < total) break; // whole frame (incl. CRC) not there yet
      let frame;
      try {
        frame = decodeFrameAt(this._buf.subarray(this._pos, this._len), 0);
      } catch (err) {
        this.errors.push(String(err && err.message ? err.message : err));
        // CRC/version failure on a full-looking frame: skip this magic and resync.
        this._advance(2);
        continue;
      }
      if (frame === null) break;
      const completedAt = nowMs();
      this._advance(total);
      this.framesDelivered += 1;
      delivered.push(frame);
      if (this.onFrame) this.onFrame(frame, completedAt);
    }
    return delivered;
  }
}

export function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
