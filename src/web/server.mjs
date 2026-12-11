// Zero-dependency static server for the keyboard replay window.
// Serves /src/web as the site root and /core/* from src/core so the browser
// runs the exact same protocol/engine/verify modules as `npm test`.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, normalize, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // /workspace/src/web
const root = resolve(here, '..', '..'); // /workspace
const WEB_ROOT = join(root, 'src', 'web');
const CORE_ROOT = join(root, 'src', 'core');
const FIXTURE_ROOT = join(root, 'fixtures');
const REPORT_ROOT = join(root, 'reports');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.kprec': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function safeJoin(base, urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const target = normalize(join(base, decoded));
  if (!target.startsWith(base + '/') && target !== base) return null;
  return target;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let pathname = url.pathname;
    if (pathname === '/' || pathname === '/index.html') pathname = '/index.html';

    let file = null;
    if (pathname.startsWith('/core/')) {
      file = safeJoin(CORE_ROOT, pathname.slice('/core/'.length));
    } else if (pathname.startsWith('/fixtures/')) {
      file = safeJoin(FIXTURE_ROOT, pathname.slice('/fixtures/'.length));
    } else if (pathname.startsWith('/reports/')) {
      file = safeJoin(REPORT_ROOT, pathname.slice('/reports/'.length));
    } else {
      file = safeJoin(WEB_ROOT, pathname.replace(/^\/+/, ''));
    }
    if (!file || !existsSync(file) || !file.startsWith(root)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`500 ${err.message}`);
  }
});

const PORT = Number(process.env.PORT || 5173);
const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  console.log(`KPR keyboard replay window: http://${HOST}:${PORT}/`);
  console.log(`core modules: http://${HOST}:${PORT}/core/  | fixtures: /fixtures/etude-reference.json`);
});
