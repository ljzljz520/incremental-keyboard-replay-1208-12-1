#!/usr/bin/env node
// Emits the built-in etude as a raw .kprec byte stream plus the corresponding
// per-note reference manifest (the verification artifact shipped with the app).
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEtude, REFERENCE } from '../src/core/etude.mjs';
import { runVerification } from '../src/core/verify.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = resolve(root, 'fixtures');
mkdirSync(fixtureDir, { recursive: true });

const etude = buildEtude();
writeFileSync(resolve(fixtureDir, 'etude.kprec'), etude.bytes);

const manifest = {
  format: 'kprec-reference/v1',
  generatedAt: new Date().toISOString(),
  meta: etude.meta,
  wire: {
    magic: 'KP',
    protocolVersion: 1,
    headerSize: 12,
    crc: 'CRC-16/IBM',
    scenarioCutOffset: etude.scenario.cutOffset,
    scenario: etude.scenario,
  },
  pianos: [
    { id: 0, label: '琴一 · Piano I' },
    { id: 1, label: '琴二 · Piano II' },
  ],
  notes: etude.reference,
};
writeFileSync(resolve(fixtureDir, 'etude-reference.json'), JSON.stringify(manifest, null, 2) + '\n');

const verification = runVerification();
writeFileSync(
  resolve(root, 'reports', 'validation-report.json'),
  JSON.stringify({ generatedAt: new Date().toISOString(), verification }, null, 2) + '\n',
  { flag: 'w' },
);

console.log(`wrote fixtures/etude.kprec (${etude.bytes.length} bytes, ${etude.frames.length} frames)`);
console.log(`wrote fixtures/etude-reference.json (${REFERENCE.length} notes)`);
console.log(`verification: ${verification.ok ? 'ALL PASS' : 'FAIL'} (${verification.checks.filter((c) => c.pass).length}/${verification.checks.length})`);
if (!verification.ok) {
  for (const c of verification.checks.filter((c) => !c.pass)) console.error('FAIL', c.name, c.detail);
  process.exit(1);
}
