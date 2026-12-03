// A tiny static file server for the bundled viewer (web/). Loopback only, GET/HEAD only, no
// dependencies. It exists because browsers refuse to load ES modules from file:// URLs.
import { createServer } from 'node:http';
import { open } from 'node:fs/promises';
import { constants, realpathSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Serve `root` on the loopback interface.
 * @param {{root: string, port?: number, host?: string}} options  port 0 picks a free one
 * @returns {Promise<{url: string, port: number, close: () => Promise<void>}>}
 */
export function serveViewer({ root, port = 0, host = '127.0.0.1' }) {
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error('viewer requires a loopback host');
  const base = realpathSync(root) + sep;
  const server = createServer(async (req, res) => {
    const send = (status, body, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const port = server.address().port;
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return send(403, 'forbidden host');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'method not allowed');
    let path;
    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//')) return send(400, 'bad request');
      path = decodeURIComponent(req.url.split('?')[0]);
      if (/[\\\0]/.test(path)) return send(404, 'not found');
    } catch {
      return send(400, 'bad request');
    }
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(base, path));
    // stay inside the viewer folder, and never serve dotfiles
    if (!file.startsWith(base) || path.split('/').some((part) => part.startsWith('.'))) return send(404, 'not found');
    try {
      if (realpathSync(file) !== file) return send(404, 'not found');
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (!(await handle.stat()).isFile()) return send(404, 'not found');
        send(200, await handle.readFile(), TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
      } finally {
        await handle.close();
      }
    } catch {
      send(404, 'not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actual = server.address().port;
      resolve({
        url: `http://${host}:${actual}/`,
        port: actual,
        close: () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
      });
    });
  });
}
