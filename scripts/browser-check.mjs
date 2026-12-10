#!/usr/bin/env node
// Real-browser end-to-end check for the keyboard replay window.
// Playwright is intentionally installed outside the project (/tmp/pwcheck) so
// the app itself stays zero-dependency. Chromium system libs are extracted
// under /tmp/chromelibs on this container; override via env if needed.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(resolve(root, 'reports'), { recursive: true });

const PORT = Number(process.env.E2E_PORT || 5199);
const BASE = `http://127.0.0.1:${PORT}/`;
const PW_MODULE = process.env.PLAYWRIGHT_MODULE || '/tmp/pwcheck/node_modules/playwright/index.js';
const LIB_PATH = process.env.KPR_CHROMIUM_LIB_PATH ||
  '/tmp/chromelibs/usr/lib/aarch64-linux-gnu:/tmp/chromelibs/lib/aarch64-linux-gnu';

const results = [];
function check(name, pass, detail = '') {
  results.push({ name, pass: !!pass, detail: String(detail) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(BASE);
      if (res.ok || res.status === 404) return;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('server did not start');
}

const server = spawn(process.execPath, [resolve(root, 'src/web/server.mjs')], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

let browser;
try {
  await waitForServer();
  const pw = await import(PW_MODULE);
  const chromium = pw.chromium || pw.default.chromium;
  browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    env: { ...process.env, LD_LIBRARY_PATH: LIB_PATH },
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 }, acceptDownloads: true });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message || err)));

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });

  // 1. In-page shared verification suite renders all green.
  await page.waitForFunction(() => document.querySelector('#verify-summary')?.classList.contains('ok'), null, { timeout: 15000 });
  const verifyInfo = await page.evaluate(() => ({
    ok: window.__kprec.verifyReport.ok,
    checks: window.__kprec.verifyReport.checks.length,
    failed: window.__kprec.verifyReport.checks.filter((c) => !c.pass).map((c) => c.name),
    listFails: document.querySelectorAll('#verify-list li.fail').length,
    keys: document.querySelectorAll('.key').length,
    rows: document.querySelectorAll('#ref-tbody tr').length,
  }));
  check('页面内自检 14 项全过并渲染 37 键 / 35 行',
    verifyInfo.ok && verifyInfo.checks === 14 && verifyInfo.failed.length === 0 &&
    verifyInfo.listFails === 0 && verifyInfo.keys === 37 && verifyInfo.rows === 35,
    JSON.stringify(verifyInfo));

  // 2. Auto scripted drill reaches the exact narrative cut.
  await page.waitForFunction(() => window.__kprec.state.broken === true, null, { timeout: 30000 });
  const breakState = await page.evaluate(() => {
    const k64 = document.querySelector('.key[data-midi="64"]');
    return {
      connClass: document.querySelector('#conn-pill').className,
      bannerVisible: !document.querySelector('#break-banner').hidden,
      breakText: document.querySelector('#break-text').textContent,
      e4Class: k64.className,
      seg29: window.__kprec.engine().getSegment(29),
      has30: window.__kprec.engine().segmentsById.has(30),
      buffered: window.__kprec.engine().framer.bufferedBytes,
      notes: window.__kprec.engine().stats.noteFrames,
      resumeDisabled: document.querySelector('#btn-resume').disabled,
      pendingCount: document.querySelector('#cnt-pending').textContent,
    };
  });
  check('断流点：横幅/胶囊/缓冲状态正确',
    breakState.bannerVisible && /尾字节/.test(breakState.breakText) &&
    breakState.connClass.includes('pill-broken') && breakState.buffered === 27 &&
    breakState.notes === 29 && breakState.resumeDisabled === false &&
    Number(breakState.pendingCount) === 6,
    `buffered=${breakState.buffered} notes=${breakState.notes} pending=${breakState.pendingCount}`);
  check('断流点：琴一 #29 更正生效（2600ms），琴二 #30 不存在',
    breakState.seg29 && breakState.seg29.corrected && breakState.seg29.duration === 2600 &&
    breakState.seg29.end === 10800 && breakState.has30 === false,
    JSON.stringify(breakState.seg29));
  check('断流点：共享 E4 键此刻只亮琴一（id29），未被琴二残帧点亮',
    /lit-p0/.test(breakState.e4Class) && !/lit-p1/.test(breakState.e4Class) && !/lit-dual/.test(breakState.e4Class),
    breakState.e4Class);
  await page.screenshot({ path: resolve(root, 'reports/shot-break.png') });

  // 3. Resume via the real button; final state must equal one-shot read.
  await page.click('#btn-resume');
  await page.waitForFunction(() => window.__kprec.state.complete === true, null, { timeout: 20000 });
  const finalState = await page.evaluate(() => ({
    segments: window.__kprec.engine().getSegments().length,
    ended: window.__kprec.engine().ended,
    matchText: document.querySelector('#match-pill').textContent,
    matchClass: document.querySelector('#match-pill').className,
    connClass: document.querySelector('#conn-pill').className,
    pending: document.querySelector('#cnt-pending').textContent,
    corrected: document.querySelector('#cnt-corrected').textContent,
    e4: document.querySelector('.key[data-midi="64"]').className,
  }));
  check('补全续传：35 段齐、匹配胶囊逐键一致、待续收归零',
    finalState.segments === 35 && finalState.ended && /35\/35/.test(finalState.matchText) &&
    finalState.matchClass.includes('pill-ok') && finalState.connClass.includes('pill-ok') &&
    finalState.pending === '0' && finalState.corrected === '1',
    JSON.stringify(finalState));
  await page.screenshot({ path: resolve(root, 'reports/shot-final.png') });

  // 4. Exported per-note segments have paired start/end and no double count.
  const downloadPromiseJson = page.waitForEvent('download', { timeout: 10000 });
  await page.click('#btn-export-json');
  const dlJson = await downloadPromiseJson;
  const jsonPath = resolve(root, 'reports/e2e-segments.json');
  await dlJson.saveAs(jsonPath);
  const exported = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const pairOk = exported.segments.length === 35 && exported.segments.every(
    (s) => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs === s.startMs + s.durationMs && s.durationMs > 0,
  );
  const id29 = exported.segments.find((s) => s.id === 29);
  const id30 = exported.segments.find((s) => s.id === 30);
  const id29Rows = exported.segments.filter((s) => s.id === 29).length;
  check('导出 JSON：35 行全部成对起止；#29 单段 2600ms 不重复；#30 为琴二段',
    pairOk && id29.durationMs === 2600 && id29.endMs === 10800 && id29.corrected === true &&
    id29Rows === 1 && id30.piano === 1 && id30.startMs === 8800 && id30.endMs === 10300 &&
    exported.pendingReferenceIds.length === 0,
    `totalDuration=${exported.totalDurationMs} pending=${exported.pendingReferenceIds.length}`);

  const downloadPromiseCsv = page.waitForEvent('download', { timeout: 10000 });
  await page.click('#btn-export-csv');
  const dlCsv = await downloadPromiseCsv;
  const csvPath = resolve(root, 'reports/e2e-reference-status.csv');
  await dlCsv.saveAs(csvPath);
  const csv = readFileSync(csvPath, 'utf8').replace(/^﻿/, '');
  const csvLines = csv.trim().split('\r\n');
  check('导出 CSV：表头 + 35 行参考清单且含状态列',
    csvLines.length === 36 && /接收状态/.test(csvLines[0]) && /已更正 · 可听/.test(csv) && /已收完整 · 可听/.test(csv),
    `lines=${csvLines.length}`);

  // 5. In-browser performance self-check with real DOM writes.
  await page.click('#btn-perf');
  await page.waitForFunction(() => window.__kprec.perfReport !== null, null, { timeout: 20000 });
  const perf = await page.evaluate(() => window.__kprec.perfReport);
  check('浏览器性能自检：核心 >=60k/s 且核心/DOM P95 <22ms',
    perf.core.gates.throughput60k && perf.core.gates.p95Under22ms && perf.dom.p95Ms < 22 &&
    perf.core.eventsPerSecond >= 60000,
    `core=${perf.core.eventsPerSecond}/s p95=${perf.core.latency.p95Ms}ms; dom=${perf.dom.eventsPerSecond}/s p95=${perf.dom.p95Ms}ms`);

  // 6. Timeline replay drives the keyboard from paired intervals.
  //    Start at t=0 where the opening C chord (ids 1-3) is active; poll for
  //    the paint instead of sampling a fixed wall delay (the score has real
  //    gaps between melody notes).
  await page.click('#btn-tl-stop');
  await page.evaluate(() => window.__kprec.timeline.seek(0));
  await page.click('#btn-tl-play');
  await page.waitForFunction(
    () => document.querySelectorAll('.key.lit-p0, .key.lit-p1, .key.lit-dual').length > 0,
    null,
    { timeout: 5000 },
  );
  const playState = await page.evaluate(() => ({
    time: Number(document.querySelector('#tl-time').textContent),
    lit: document.querySelectorAll('.key.lit-p0, .key.lit-p1, .key.lit-dual').length,
    litMidis: [...document.querySelectorAll('.key.lit-p0, .key.lit-p1, .key.lit-dual')]
      .map((k) => Number(k.dataset.midi)).sort((a, b) => a - b),
    playheadDisplay: getComputedStyle(document.querySelector('#lane-playhead')).display,
    btn: document.querySelector('#btn-tl-play').textContent,
  }));
  await page.screenshot({ path: resolve(root, 'reports/shot-playback.png') });
  check('时间线回放：时钟前进且开场 C 和弦按成对区间点亮',
    playState.time >= 0 && playState.lit >= 3 &&
    JSON.stringify(playState.litMidis) === JSON.stringify([60, 64, 67]) &&
    playState.playheadDisplay === 'block' && /暂停/.test(playState.btn),
    JSON.stringify(playState));

  // 6a. Simultaneous chord notes occupy separate vertical stacks in the lane
  //     so every per-note segment stays visible (no overlap paint-over).
  const chordLanes = await page.evaluate(() => {
    const bars = [...document.querySelectorAll('#lane-0 .lane-bar')];
    const zero = bars
      .filter((b) => parseFloat(b.style.left || 'NaN') === 0)
      .map((b) => ({ text: b.textContent.trim(), top: b.style.top }))
      .sort((a, b) => a.top.localeCompare(b.top, undefined, { numeric: true }));
    return { trackH: document.querySelector('#lane-0').clientHeight, zero };
  });
  check('泳道分层：开场 C 和弦三条逐音段纵向错开、全部可见',
    chordLanes.trackH >= 88 && chordLanes.zero.length === 3 &&
    chordLanes.zero.map((b) => b.text).join('|') === 'C4|E4|G4' &&
    chordLanes.zero.map((b) => b.top).join(',') === '4px,32px,60px',
    JSON.stringify(chordLanes));

  // 6b. Seek to 9000ms: corrected Piano I E4 (#29, [8200,10800)) and the
  //     still-legato Piano II E4 (#30, [8800,10300)) overlap on one key.
  await page.evaluate(() => window.__kprec.timeline.seek(9000));
  await sleep(250);
  const climaxState = await page.evaluate(() => {
    const e4 = document.querySelector('.key[data-midi="64"]');
    const h = window.__kprec.keyboard.holders.get(64);
    return {
      time: Number(document.querySelector('#tl-time').textContent),
      e4Class: e4 ? e4.className : null,
      lit: document.querySelectorAll('.key.lit-p0, .key.lit-p1, .key.lit-dual').length,
      holderCount: h ? h.p0.size + h.p1.size : 0,
      holderSides: h ? { p0: [...h.p0], p1: [...h.p1] } : null,
    };
  });
  await page.screenshot({ path: resolve(root, 'reports/shot-climax.png') });
  check('时间线高潮：9000ms 两只琴同音 E4 双持（lit-dual），区间各自成对',
    climaxState.time > 8.9 && climaxState.time < 10.6 &&
    /lit-dual/.test(climaxState.e4Class || '') && climaxState.lit === 1 &&
    climaxState.holderCount === 2 &&
    climaxState.holderSides?.p0.includes('tl-29') &&
    climaxState.holderSides?.p1.includes('tl-30'),
    JSON.stringify(climaxState));
  await page.click('#btn-tl-stop');

  // 7. Reset returns to the all-pending reference view without duplicates.
  await page.click('#btn-reset');
  await sleep(200);
  const resetState = await page.evaluate(() => ({
    rows: document.querySelectorAll('#ref-tbody tr').length,
    bars: document.querySelectorAll('.lane-bar').length,
    pending: document.querySelector('#cnt-pending').textContent,
    litKeys: document.querySelectorAll('.key.lit-p0, .key.lit-p1, .key.lit-dual').length,
    conn: document.querySelector('#conn-pill').textContent,
  }));
  check('重置：35 行 / 35 泳道占位 / 35 待续收 / 键盘清空',
    resetState.rows === 35 && resetState.bars === 35 && resetState.pending === '35' &&
    resetState.litKeys === 0 && /待机/.test(resetState.conn),
    JSON.stringify(resetState));

  await page.screenshot({ path: resolve(root, 'reports/shot-reset.png'), fullPage: true });

  const unexpectedConsole = consoleErrors.filter((t) => !/favicon|Failed to load resource.*favicon/i.test(t));
  check('浏览器无未捕获页面错误', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 500));
  check('浏览器控制台无意外 error', unexpectedConsole.length === 0, unexpectedConsole.join(' | ').slice(0, 500));

  await context.close();
  await browser.close();
} catch (err) {
  console.error('E2E HARNESS ERROR:', err.stack || err);
  results.push({ name: 'harness', pass: false, detail: String(err && err.message || err) });
  if (browser) await browser.close().catch(() => {});
} finally {
  server.kill('SIGTERM');
}

const passed = results.filter((r) => r.pass).length;
const report = {
  finishedAt: new Date().toISOString(),
  base: BASE,
  passed,
  total: results.length,
  ok: passed === results.length,
  results,
  serverLogTail: serverLog.slice(-1200),
};
writeFileSync(resolve(root, 'reports/browser-check.json'), JSON.stringify(report, null, 2) + '\n');
console.log(`\n=== browser e2e: ${passed}/${results.length} ${report.ok ? 'PASS' : 'FAIL'} ===`);
process.exit(report.ok ? 0 : 1);
