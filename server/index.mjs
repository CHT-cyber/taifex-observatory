import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaifexDataStore } from './dataStore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const CHARTS_BUNDLE = path.join(ROOT_DIR, 'node_modules', 'lightweight-charts', 'dist', 'lightweight-charts.standalone.production.js');

const PORT = Number(process.env.PORT || 3888);
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const store = new TaifexDataStore();
const sseClients = new Set();

function broadcastSse(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

store.on('tick', payload => broadcastSse('tick', payload));
store.on('backfill', payload => broadcastSse('backfill', payload));
store.on('selection', payload => broadcastSse('selection', payload));

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function serveFile(res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.js' || ext === '.css' ? 'no-cache' : 'no-store'
  });
  fs.createReadStream(filePath).pipe(res);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, ts: Date.now() });
    }

    if (pathname === '/api/bootstrap' && req.method === 'GET') {
      return sendJson(res, 200, store.getBootstrapPayload());
    }

    if (pathname === '/api/candles' && req.method === 'GET') {
      const product = url.searchParams.get('product') || store.activeProduct;
      const session = url.searchParams.get('session') || 'all';
      const tf = url.searchParams.get('tf') || '5m';
      const candles = store.getCandles({ product, session, tf });
      return sendJson(res, 200, {
        product,
        session,
        tf,
        count: candles.length,
        candles
      });
    }

    if (pathname === '/api/regime' && req.method === 'GET') {
      const product = url.searchParams.get('product') || store.activeProduct;
      const session = url.searchParams.get('session') || 'all';
      return sendJson(res, 200, store.getRegimeSummary(product, session));
    }

    if (pathname === '/api/selection' && req.method === 'POST') {
      const raw = await readRequestBody(req);
      const body = JSON.parse(raw || '{}');
      await store.setSelection(body.product || 'TX', body.contractIdx || 0);
      return sendJson(res, 200, store.getBootstrapPayload());
    }

    if (pathname === '/api/stream' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(`event: bootstrap\ndata: ${JSON.stringify(store.getBootstrapPayload())}\n\n`);
      sseClients.add(res);

      const keepAlive = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(keepAlive);
          sseClients.delete(res);
        }
      }, 15000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/vendor/lightweight-charts.js') {
      return serveFile(res, CHARTS_BUNDLE);
    }

    // Serve static frontend files safely
    let rel = pathname === '/' ? '/index.html' : pathname;
    rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, rel);
    if (!fullPath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    serveFile(res, fullPath);
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message });
    }
  }
});

async function boot() {
  console.log('======================================================');
  console.log('  台指期點數跳動觀測站 (TAIFEX Observatory)');
  console.log('  資料來源: 臺灣期貨交易所 MIS / 官方日盤與夜盤行情');
  console.log('======================================================');
  console.log('正在連線期交所 MIS 取得最新契約與即時報價...');

  await store.start();

  server.listen(PORT, HOST, () => {
    console.log(`\n服務已啟動: http://${HOST}:${PORT}`);
    console.log('按 Ctrl+C 可停止觀測站。');
  });
}

process.on('SIGINT', () => {
  store.stop();
  server.close(() => process.exit(0));
});

boot().catch(err => {
  console.error('啟動失敗:', err);
  process.exit(1);
});
