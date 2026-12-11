// Left/right hand practice split: hand-separated timelines and student-track
// scoring. DOM-agnostic and shared by the browser window and Node acceptance
// tests, exactly like the rest of src/core.
//
// The hand assignment (hand/finger) and every note's sustain end live in the
// KPR1 event stream (NOTE_ON hand/finger bytes + start/duration, amended by
// CORRECT_DURATION). This module is a pure projection + scorer:
//
//   stream segments -> buildHandTimeline() -> per-hand paired intervals
//   student keystrokes + target hand notes -> scoreHandTrack() -> report
//
// Segmented reads that resume at ANY byte cut produce the same segments (see
// engine/protocol), so a report computed from cut-resumed reads is deep-equal
// to the one-shot report. A half-arrived trailing note id is passed as
// `pending`; its matching student press is `deferred`, never a wrong key.

import { midiToName } from './notes.mjs';

export const HAND_LEFT = 0;
export const HAND_RIGHT = 1;
export const HAND = Object.freeze({ LEFT: HAND_LEFT, RIGHT: HAND_RIGHT });

export const HAND_LABELS = Object.freeze(['左手', '右手']);
export const HAND_FULL_LABELS = Object.freeze(['左手 · Left', '右手 · Right']);
export const HAND_COLORS = Object.freeze(['#8b5cf6', '#10b981']); // L violet / R emerald
// Finger numbering is 1=拇指 .. 5=小指 for BOTH hands.
export const FINGER_LABELS = Object.freeze(['未指定', '1 拇指', '2 食指', '3 中指', '4 无名指', '5 小指']);

export const DEFAULT_WINDOW_MS = 160;

export function normalizeHand(value) {
  return Number(value) === 1 ? HAND_RIGHT : HAND_LEFT;
}

export function normalizeFinger(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 0;
}

export function handLabel(hand) {
  return HAND_LABELS[normalizeHand(hand)];
}

// Resolve the effective teacher assignment for one segment. Teacher edits are
// an id -> { hand, finger } override map; the stream-authored fields are the
// default and remain the authoritative wire record.
export function resolveAssignment(segment, overrides = null) {
  const ov = overrides && typeof overrides.get === 'function' ? overrides.get(segment.id) : null;
  if (ov) {
    return { hand: normalizeHand(ov.hand), finger: normalizeFinger(ov.finger) };
  }
  return { hand: normalizeHand(segment.hand), finger: normalizeFinger(segment.finger) };
}

// Project engine segments into hand-separated timeline notes. Rows keep their
// paired [start,end) interval (end already reflects corrections).
export function buildHandTimeline(segments, overrides = null) {
  const notes = [];
  for (const s of segments) {
    const { hand, finger } = resolveAssignment(s, overrides);
    notes.push({
      id: s.id,
      hand,
      finger,
      piano: s.piano ?? 0,
      midi: s.midi,
      name: s.name || midiToName(s.midi),
      start: s.start >>> 0,
      end: s.end >>> 0,
      duration: s.duration >>> 0,
      velocity: s.velocity ?? 0,
      group: s.group || null,
      corrected: !!s.corrected,
      correctionCount: s.correctionCount || 0,
    });
  }
  notes.sort((a, b) => a.start - b.start || a.id - b.id);
  const byHand = { 0: [], 1: [] };
  for (const n of notes) byHand[n.hand].push(n);
  return { notes, byHand, count: notes.length };
}

// Group timeline notes by exact onset (chord = simultaneous notes). Within a
// chord the returned array is pitch-ascending.
export function groupByOnset(notes) {
  const groups = new Map();
  for (const n of notes) {
    if (!groups.has(n.start)) groups.set(n.start, []);
    groups.get(n.start).push(n);
  }
  for (const rows of groups.values()) rows.sort((a, b) => a.midi - b.midi || a.id - b.id);
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([start, rows]) => ({ start, notes: rows }));
}

function roundMs(v) {
  return Math.round(v * 1000) / 1000;
}

// Score one practiced hand against its target timeline.
//
// `presses` are student keystrokes on the shared timeline clock:
//   { t: number ms, midi: number, seq?: number }
// Every press is attributed to `hand` (the hand the student is practicing),
// including wrong-key presses — a wrong key during a cross-fingering chord is
// recorded against THIS hand, never silently reassigned to the other hand.
//
// `pending` lists target slots whose frame has not fully arrived yet (e.g. a
// half u32 id at the stream tail): { id?, midi?, start }. Presses matching a
// pending slot are `deferred`; pending slots are not counted as misses.
export function scoreHandTrack({ hand, notes, presses, windowMs = DEFAULT_WINDOW_MS, pending = [] }) {
  const targetHand = normalizeHand(hand);
  const win = Math.max(0, Number(windowMs) || 0);
  const targets = notes.map((n) => ({ ...n, status: 'miss', matched: false }));

  // MIDI -> target indices for O(presses * same-pitch candidates) matching.
  const byMidi = new Map();
  targets.forEach((n, i) => {
    if (!byMidi.has(n.midi)) byMidi.set(n.midi, []);
    byMidi.get(n.midi).push(i);
  });

  // Start-sorted view for the wrong-key proximity classification. Nearest
  // onset by absolute distance is always one of the two neighbours around the
  // insertion point, so each unmatched press costs O(log N) plus the small
  // same-onset chord gather instead of scanning every target (100k presses).
  const startOrder = targets.map((n, i) => ({ start: n.start, ti: i }))
    .sort((a, b) => (a.start - b.start) || (a.ti - b.ti));
  const startKeys = startOrder.map((row) => row.start);
  function nearestOnsetIndex(t) {
    let lo = 0;
    let hi = startKeys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (startKeys[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    let bestPos = -1;
    let bestDelta = Infinity;
    // On an exact/equal-distance tie the earlier start (earlier row) wins,
    // matching the original linear scan's strict-improvement iteration order.
    for (const pos of [lo - 1, lo]) {
      if (pos < 0 || pos >= startOrder.length) continue;
      const d = Math.abs(t - startKeys[pos]);
      if (d < bestDelta) { bestDelta = d; bestPos = pos; }
    }
    return bestPos >= 0 && bestDelta <= win ? startOrder[bestPos].ti : -1;
  }
  function chordMembersAt(start) {
    const loKey = start - 1;
    const hiKey = start + 1;
    let left = 0;
    let right = startOrder.length;
    while (left < right) {
      const mid = (left + right) >> 1;
      if (startKeys[mid] < loKey) left = mid + 1;
      else right = mid;
    }
    const from = left;
    right = startOrder.length;
    while (left < right) {
      const mid = (left + right) >> 1;
      if (startKeys[mid] <= hiKey) left = mid + 1;
      else right = mid;
    }
    return startOrder.slice(from, left).map((row) => targets[row.ti]);
  }

  const pendingSlots = (pending || []).map((p, i) => ({
    seq: p.seq ?? i, id: p.id ?? null, midi: p.midi ?? null, start: Number(p.start) || 0, used: false,
  }));
  const pendingByMidi = new Map();
  for (const p of pendingSlots) {
    if (p.midi === null) continue;
    if (!pendingByMidi.has(p.midi)) pendingByMidi.set(p.midi, []);
    pendingByMidi.get(p.midi).push(p);
  }

  const orderedPresses = (presses || []).map((p, i) => ({ ...p, seq: p.seq ?? i }))
    .sort((a, b) => (a.t - b.t) || (a.seq - b.seq));

  const matches = [];
  const wrongPresses = [];
  const deferredPresses = [];

  for (const p of orderedPresses) {
    // 1) Match an unused same-pitch target inside the onset window, nearest.
    const candidates = byMidi.get(p.midi) || [];
    let best = -1;
    let bestDelta = Infinity;
    for (const ti of candidates) {
      const n = targets[ti];
      if (n.matched) continue;
      const delta = p.t - n.start;
      if (Math.abs(delta) <= win && Math.abs(delta) < bestDelta) {
        best = ti;
        bestDelta = Math.abs(delta);
      }
    }
    if (best >= 0) {
      const n = targets[best];
      n.matched = true;
      n.status = 'hit';
      n.matchedAt = p.t;
      n.deltaMs = roundMs(p.t - n.start);
      n.matchedPressSeq = p.seq;
      matches.push({
        seq: p.seq, hand: targetHand, id: n.id, midi: p.midi, name: n.name,
        t: p.t, start: n.start, deltaMs: n.deltaMs,
      });
      continue;
    }

    // 2) Truncation guard: a press for a not-yet-complete tail note is held,
    //    not judged wrong.
    const pCandidates = pendingByMidi.get(p.midi) || [];
    let pendingHit = null;
    let pBest = Infinity;
    for (const slot of pCandidates) {
      if (slot.used) continue;
      const d = Math.abs(p.t - slot.start);
      if (d <= win && d < pBest) { pendingHit = slot; pBest = d; }
    }
    if (pendingHit) {
      pendingHit.used = true;
      deferredPresses.push({
        seq: p.seq, hand: targetHand, id: pendingHit.id, midi: p.midi, t: p.t,
        start: pendingHit.start, kind: 'deferred',
        reason: '目标音号/字段尚未收齐，暂挂不误判',
      });
      continue;
    }

    // 3) Unmatched press: classify wrong-key (lands on a chord onset window of
    //    this hand) vs stray extra keystroke. Attribution is always this hand.
    const nearTi = nearestOnsetIndex(p.t);
    if (nearTi >= 0) {
      const near = targets[nearTi];
      const chordRows = chordMembersAt(near.start);
      const chordMidis = chordRows.map((n) => n.midi).sort((a, b) => a - b);
      const chordIds = chordRows.map((n) => n.id);
      wrongPresses.push({
        seq: p.seq,
        hand: targetHand,
        attributedHand: HAND_LABELS[targetHand],
        midi: p.midi,
        name: midiToName(p.midi),
        t: p.t,
        kind: 'wrong-key',
        chordStart: near.start,
        expectedMidis: chordMidis,
        expectedIds: chordIds,
        deltaToChordMs: roundMs(p.t - near.start),
      });
    } else {
      wrongPresses.push({
        seq: p.seq,
        hand: targetHand,
        attributedHand: HAND_LABELS[targetHand],
        midi: p.midi,
        name: midiToName(p.midi),
        t: p.t,
        kind: 'extra',
      });
    }
  }

  const noteResults = targets.map((n) => ({
    id: n.id, hand: n.hand, finger: n.finger, midi: n.midi, name: n.name,
    start: n.start, end: n.end, duration: n.duration,
    status: n.status,
    deltaMs: n.status === 'hit' ? n.deltaMs : null,
    matchedAt: n.status === 'hit' ? n.matchedAt : null,
  }));
  const misses = noteResults.filter((n) => n.status === 'miss');
  const wrongKeyCount = wrongPresses.filter((p) => p.kind === 'wrong-key').length;
  const extraCount = wrongPresses.filter((p) => p.kind === 'extra').length;
  const hitCount = matches.length;
  const targetCount = targets.length;

  return {
    format: 'kprec-hand-score/v1',
    hand: targetHand,
    handLabel: HAND_LABELS[targetHand],
    windowMs: win,
    targetCount,
    hitCount,
    missCount: misses.length,
    pendingCount: pendingSlots.length,
    pendingResolvedCount: deferredPresses.length,
    wrongKeyCount,
    extraCount,
    wrongCount: wrongPresses.length,
    deferredCount: deferredPresses.length,
    accuracy: targetCount > 0 ? roundMs(hitCount / targetCount) : 0,
    score: targetCount > 0 ? Math.round((100 * hitCount) / targetCount) : 0,
    notes: noteResults,
    matches,
    wrongPresses,
    deferredPresses,
    pending: pendingSlots.map((p) => ({ id: p.id, midi: p.midi, start: p.start, resolved: p.used })),
  };
}

// Compact view model for UI rendering / benchmark "paint the result" path;
// never materializes one DOM row per extra keystroke.
export function summarizeScore(report, { wrongLimit = 200 } = {}) {
  const byStatus = { hit: 0, miss: 0 };
  for (const n of report.notes) byStatus[n.status] = (byStatus[n.status] || 0) + 1;
  return {
    format: report.format,
    hand: report.hand,
    handLabel: report.handLabel,
    windowMs: report.windowMs,
    targetCount: report.targetCount,
    hitCount: report.hitCount,
    missCount: report.missCount,
    pendingCount: report.pendingCount,
    wrongKeyCount: report.wrongKeyCount,
    extraCount: report.extraCount,
    wrongCount: report.wrongCount,
    deferredCount: report.deferredCount,
    accuracy: report.accuracy,
    score: report.score,
    noteStatus: byStatus,
    wrongPreview: report.wrongPresses.slice(0, wrongLimit),
    wrongTruncated: report.wrongPresses.length > wrongLimit,
    missNotes: report.notes.filter((n) => n.status === 'miss').slice(0, wrongLimit),
  };
}

// Stable canonical projection used by cut/resume equivalence tests. Timing
// deltas are deterministic because the same press track is scored.
export function canonicalScore(report) {
  return {
    hand: report.hand,
    windowMs: report.windowMs,
    targetCount: report.targetCount,
    hitCount: report.hitCount,
    missCount: report.missCount,
    pendingCount: report.pendingCount,
    wrongKeyCount: report.wrongKeyCount,
    extraCount: report.extraCount,
    deferredCount: report.deferredCount,
    score: report.score,
    notes: report.notes.map((n) => [n.id, n.hand, n.midi, n.start, n.end, n.status, n.deltaMs]),
    matches: report.matches.map((m) => [m.seq, m.id, m.midi, m.t, m.deltaMs]),
    wrongPresses: report.wrongPresses.map((p) => [p.seq, p.hand, p.midi, p.t, p.kind, p.chordStart ?? null]),
    deferredPresses: report.deferredPresses.map((p) => [p.seq, p.id, p.midi, p.t]),
  };
}

export function canonicalTimeline(timeline) {
  return timeline.notes.map((n) => [n.id, n.hand, n.finger, n.piano, n.midi, n.start, n.end, n.duration]);
}

// Stateful recorder for the live UI practice session. Timestamps use the
// replay timeline clock (ms), the same clock the scorer expects.
export class StudentTrackRecorder {
  constructor() {
    this.presses = [];
    this.startedAt = 0;
  }

  reset() {
    this.presses = [];
    this.startedAt = 0;
  }

  add(tMs, midi, extra = {}) {
    const rec = { seq: this.presses.length, t: Math.max(0, Number(tMs) || 0), midi: Number(midi), ...extra };
    this.presses.push(rec);
    return rec;
  }

  get count() {
    return this.presses.length;
  }
}
