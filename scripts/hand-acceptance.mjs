#!/usr/bin/env node
// Hand-split acceptance gate: 32 cross-fingering chords, exhaustive
// id/finger field cuts with resume equivalence, half-id pending guard,
// wrong-key attribution, and the same-note hand-switch release proof.
// Writes reports/hand-acceptance.json and exits non-zero on any failure.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHandAcceptance } from '../src/core/hand-acceptance.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(resolve(root, 'reports'), { recursive: true });

const started = Date.now();
const result = runHandAcceptance();

console.log('\n=== 左右手分轨验收（32 交叉指法和弦 + 字段断口续读）===');
for (const c of result.checks) {
  console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  — ${c.detail}` : ''}`);
}

const artifact = {
  ok: result.ok,
  finishedAt: result.finishedAt,
  durationMs: Date.now() - started,
  checks: result.checks,
  summary: result.summary,
};
writeFileSync(resolve(root, 'reports/hand-acceptance.json'), JSON.stringify(artifact, null, 2) + '\n');

console.log(`\n=== 手部分轨验收: ${result.ok ? 'ALL CHECKS PASS' : 'CHECKS FAILED'} ===`);
console.log('报告已写入 reports/hand-acceptance.json');
process.exit(result.ok ? 0 : 1);
