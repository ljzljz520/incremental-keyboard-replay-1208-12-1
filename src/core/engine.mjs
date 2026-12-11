// Pure ingestion domain engine: frames -> authoritative segment store.
//
// Invariants enforced here:
//  * A note segment is created ONLY from a fully framed + CRC-valid NOTE_ON.
//  * A duration correction AMENDS the existing segment in place (one row, one
//    start/end pair). It never opens a second segment, so an extended long
//    note's overlap is never counted twice.
//  * Every segment always has paired start/end (end = start + effective
//    duration), including corrected segments.

import { FrameFramer, EventType } from './protocol.mjs';
import { midiToName as nameOf } from './notes.mjs';

export class StreamingEngine {
  constructor({ onEvent } = {}) {
    this.framer = new FrameFramer((frame, completedAt) => this._handleFrame(frame, completedAt));
    this._onEvent = onEvent || null;
    /** @type {Map<number, Segment>} keyed by global note id */
    this.segmentsById = new Map();
    /** Note ids in NOTE_ON arrival order. */
    this.order = [];
    /** Corrections that arrived before their target (kept for robustness). */
    this._pendingCorrections = new Map();
    this.stats = { bytes: 0, frames: 0, noteFrames: 0, correctionFrames: 0, otherFrames: 0 };
    this.startedAt = 0;
    this.ended = false;
  }

  onEvent(fn) {
    this._onEvent = fn;
    return this;
  }

  feed(chunk) {
    if (this.startedAt === 0) this.startedAt = (globalThis.performance?.now?.() ?? Date.now());
    this.stats.bytes += chunk.length;
    return this.framer.push(chunk);
  }

  markEnd() {
    this.ended = true;
  }

  _emit(event) {
    if (this._onEvent) this._onEvent(event);
  }

  _handleFrame(frame, completedAt) {
    this.stats.frames += 1;
    if (frame.type === EventType.NOTE_ON) {
      this.stats.noteFrames += 1;
      this._applyNote(frame, completedAt);
    } else if (frame.type === EventType.CORRECT_DURATION) {
      this.stats.correctionFrames += 1;
      this._applyCorrection(frame, completedAt);
    } else {
      this.stats.otherFrames += 1;
      this._emit({ kind: 'frame', frame, completedAt });
    }
  }

  _applyNote(frame, completedAt) {
    const n = frame.note;
    const segment = {
      id: n.id,
      piano: frame.piano,
      midi: n.midi,
      name: nameOf(n.midi),
      start: n.start >>> 0,
      duration: n.duration >>> 0,
      end: (n.start + n.duration) >>> 0,
      velocity: n.velocity,
      hand: n.hand === 1 ? 1 : 0,
      finger: n.finger >= 1 && n.finger <= 5 ? n.finger : 0,
      corrected: false,
      correctionCount: 0,
      originalDuration: n.duration >>> 0,
      seq: frame.seq,
      receivedAt: completedAt,
    };
    // Wire ids are unique per stream composition; a duplicate id means the
    // same record was re-fed (resume/retry). Keep the first authoritative
    // copy but still surface the event so views stay idempotent.
    const existing = this.segmentsById.get(segment.id);
    if (existing) {
      this._emit({ kind: 'note-duplicate', segment: existing, incoming: segment, frame, completedAt });
      return;
    }
    this.segmentsById.set(segment.id, segment);
    this.order.push(segment.id);
    this._emit({ kind: 'note', segment, frame, completedAt });

    const pending = this._pendingCorrections.get(segment.id);
    if (pending) {
      this._pendingCorrections.delete(segment.id);
      for (const c of pending) this._amend(segment, c.frame, c.completedAt);
    }
  }

  _applyCorrection(frame, completedAt) {
    const c = frame.correction;
    const segment = this.segmentsById.get(c.targetId);
    if (!segment) {
      if (!this._pendingCorrections.has(c.targetId)) this._pendingCorrections.set(c.targetId, []);
      this._pendingCorrections.get(c.targetId).push({ frame, completedAt });
      this._emit({ kind: 'correction-pending', targetId: c.targetId, frame, completedAt });
      return;
    }
    this._amend(segment, frame, completedAt, c.duration >>> 0);
  }

  _amend(segment, frame, completedAt, newDuration) {
    if (newDuration === undefined) newDuration = frame.correction.duration >>> 0;
    const previousDuration = segment.duration;
    const previousEnd = segment.end;
    segment.duration = newDuration;
    segment.end = (segment.start + newDuration) >>> 0;
    segment.corrected = true;
    segment.correctionCount += 1;
    segment.lastCorrectionSeq = frame.seq;
    this._emit({
      kind: 'correction',
      segment,
      frame,
      completedAt,
      previousDuration,
      previousEnd,
      extended: newDuration > previousDuration,
      delta: newDuration - previousDuration,
    });
  }

  /** Segments in arrival order, as plain serializable rows. */
  getSegments() {
    return this.order.map((id) => ({ ...this.segmentsById.get(id) }));
  }

  getSegment(id) {
    const s = this.segmentsById.get(id);
    return s ? { ...s } : null;
  }

  /** Set of (piano,midi) keys that have at least one complete segment. */
  litKeySet() {
    const set = new Set();
    for (const s of this.segmentsById.values()) set.add(`${s.piano}:${s.midi}`);
    return set;
  }
}

// DOM-agnostic key light controller used by the browser UI and by tests.
// Multiple holders (two pianos, repeated notes) share one physical key; the
// key stays lit until every holder releases. Corrections extend the deadline
// of the holder in place.
export class KeyLighter {
  constructor(view, options = {}) {
    this.view = view; // { press(midi,piano,id,segment), release(midi,piano,id) }
    this.schedule = options.schedule || ((fn, ms) => setTimeout(fn, ms));
    this.cancel = options.cancel || ((h) => clearTimeout(h));
    this.now = options.now || (() => (globalThis.performance?.now?.() ?? Date.now()));
    /** midi -> Map(holderKey -> holder) */
    this.holders = new Map();
    this.pressLog = [];
    this.releaseLog = [];
  }

  _holderKey(seg) {
    return `${seg.piano}:${seg.id}`;
  }

  _keyMap(midi) {
    let m = this.holders.get(midi);
    if (!m) {
      m = new Map();
      this.holders.set(midi, m);
    }
    return m;
  }

  onNote(seg) {
    const hk = this._holderKey(seg);
    const map = this._keyMap(seg.midi);
    const pressedAt = this.now();
    const holder = { piano: seg.piano, id: seg.id, seg, pressedAt, until: pressedAt + seg.duration, timer: null };
    map.set(hk, holder);
    this.pressLog.push({ midi: seg.midi, piano: seg.piano, id: seg.id, at: pressedAt, duration: seg.duration });
    this.view.press(seg.midi, seg.piano, seg.id, seg);
    holder.timer = this.schedule(() => this._release(seg.midi, hk), Math.max(0, seg.duration));
    return holder;
  }

  onCorrection({ segment, delta }) {
    const hk = this._holderKey(segment);
    const map = this.holders.get(segment.midi);
    const holder = map && map.get(hk);
    if (!holder) return;
    if (holder.timer !== null) this.cancel(holder.timer);
    const now = this.now();
    holder.seg = segment;
    holder.until = holder.pressedAt + segment.duration;
    const delay = Math.max(0, holder.until - now);
    holder.timer = this.schedule(() => this._release(segment.midi, hk), delay);
    return { delta, delay };
  }

  _release(midi, hk) {
    const map = this.holders.get(midi);
    if (!map || !map.has(hk)) return;
    const holder = map.get(hk);
    map.delete(hk);
    this.releaseLog.push({ midi, piano: holder.piano, id: holder.id, at: this.now() });
    this.view.release(midi, holder.piano, holder.id);
    if (map.size === 0) this.holders.delete(midi);
  }

  releaseAll() {
    for (const [midi, map] of this.holders) {
      for (const [hk, holder] of map) {
        if (holder.timer !== null) this.cancel(holder.timer);
        this.view.release(midi, holder.piano, holder.id);
        this.releaseLog.push({ midi, piano: holder.piano, id: holder.id, at: this.now(), forced: true });
      }
    }
    this.holders.clear();
  }

  activeHolders(midi) {
    const map = this.holders.get(midi);
    return map ? [...map.values()].map((h) => ({ piano: h.piano, id: h.id, until: h.until })) : [];
  }

  isLit(midi) {
    const map = this.holders.get(midi);
    return !!map && map.size > 0;
  }

  reset() {
    this.releaseAll();
    this.pressLog.length = 0;
    this.releaseLog.length = 0;
  }
}
