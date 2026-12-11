// Exportable per-note segments and invariant checks.
// Every exported row has exactly one paired start/end; corrections amend the
// row in place instead of appending overlapping reopen segments.

export const HAND_NAMES = ['左手', '右手'];

export function segmentRow(s) {
  return {
    id: s.id,
    piano: s.piano,
    pianoName: s.piano === 0 ? '琴一 · Piano I' : '琴二 · Piano II',
    hand: s.hand === 1 ? 1 : 0,
    handName: HAND_NAMES[s.hand === 1 ? 1 : 0],
    finger: s.finger || 0,
    midi: s.midi,
    note: s.name,
    startMs: s.start,
    endMs: s.end,
    durationMs: s.duration,
    velocity: s.velocity,
    corrected: !!s.corrected,
    correctionCount: s.correctionCount || 0,
    originalDurationMs: s.originalDuration ?? s.duration,
    seq: s.seq,
  };
}

export function serializeSegments(engine, extra = {}) {
  const segments = engine.getSegments().map(segmentRow);
  const byPiano = {};
  const byHand = { 0: { hand: 0, handName: HAND_NAMES[0], segmentCount: 0, totalDurationMs: 0 },
    1: { hand: 1, handName: HAND_NAMES[1], segmentCount: 0, totalDurationMs: 0 } };
  let totalDurationMs = 0;
  for (const row of segments) {
    byPiano[row.piano] = byPiano[row.piano] || { piano: row.piano, segmentCount: 0, totalDurationMs: 0 };
    byPiano[row.piano].segmentCount += 1;
    byPiano[row.piano].totalDurationMs += row.durationMs;
    byHand[row.hand].segmentCount += 1;
    byHand[row.hand].totalDurationMs += row.durationMs;
    totalDurationMs += row.durationMs;
  }
  return {
    format: 'kprec-segments/v1',
    exportedAt: new Date().toISOString(),
    streamEnded: !!engine.ended,
    stats: { ...engine.stats },
    segmentCount: segments.length,
    totalDurationMs,
    byPiano: Object.values(byPiano),
    byHand: Object.values(byHand),
    segments,
    ...extra,
  };
}

function csvEscape(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function referenceToCsv(referenceRows, statusById = new Map()) {
  const header = [
    '序号', 'id', '琴流', '琴名', '分手', '指法', '音名', 'midi',
    '起始ms', '结束ms', '回放时值ms', '参考时值ms',
    '已更正', '更正说明', '和弦组', '接收状态',
  ];
  const lines = [header.join(',')];
  for (const r of referenceRows) {
    const status = statusById.get(r.id) || { state: 'pending', label: '待续收' };
    const handName = r.hand === 1 ? '右手' : '左手';
    lines.push([
      r.order, r.id, r.piano, r.pianoLabel, handName, r.finger || 0, r.name, r.midi,
      r.start, r.end, r.duration, r.duration,
      r.corrected ? 'yes' : 'no',
      r.correctionReason || '',
      r.group || '',
      status.label || status.state,
    ].map(csvEscape).join(','));
  }
  return '﻿' + lines.join('\r\n'); // BOM so Excel reads UTF-8
}

// Returns a list of invariant violations (empty = all good).
export function checkSegmentInvariants(segments) {
  const violations = [];
  const byId = new Map();
  for (const s of segments) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || !Number.isFinite(s.duration)) {
      violations.push(`segment ${s.id}: non-finite timing`);
    }
    if (s.end !== s.start + s.duration) {
      violations.push(`segment ${s.id}: end ${s.end} != start+duration ${s.start + s.duration}`);
    }
    if (s.duration <= 0) violations.push(`segment ${s.id}: non-positive duration`);
    if (byId.has(s.id)) violations.push(`segment ${s.id}: duplicate row (reopen counted twice)`);
    byId.set(s.id, s);
  }
  // No two rows with the same identity key (piano,id) and overlapping via
  // duplicate amendment is impossible by construction; cross-stream same
  // pitch overlap is legitimate and must NOT be flagged.
  return violations;
}

// Union of intervals per (piano,midi) for coverage accounting. The overlap of
// an amended long note is represented by its single extended interval, so
// summing row durations already counts it once.
export function unionCoverageMs(segments, pianoFilter = null) {
  const groups = new Map();
  for (const s of segments) {
    if (pianoFilter !== null && s.piano !== pianoFilter) continue;
    const k = `${s.piano}:${s.midi}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push([s.start, s.end]);
  }
  let total = 0;
  for (const intervals of groups.values()) {
    intervals.sort((a, b) => a[0] - b[0]);
    let [curStart, curEnd] = intervals[0];
    for (let i = 1; i < intervals.length; i++) {
      const [a, b] = intervals[i];
      if (a <= curEnd) {
        curEnd = Math.max(curEnd, b);
      } else {
        total += curEnd - curStart;
        [curStart, curEnd] = [a, b];
      }
    }
    total += curEnd - curStart;
  }
  return total;
}
