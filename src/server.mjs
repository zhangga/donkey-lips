import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DiscussionEngine } from './engine.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT) || 3456;
const HOST = process.env.HOST || '0.0.0.0';

const VIRTUAL_IFACE_RE =
  /vethernet|wsl|hyper-v|vmware|virtualbox|vbox|docker|loopback|bluetooth|isatap|teredo/i;

export function detectPreferredLanIp(interfaces = os.networkInterfaces()) {
  const candidates = [];

  for (const [name, addrs] of Object.entries(interfaces || {})) {
    if (!Array.isArray(addrs)) continue;
    const isVirtual = VIRTUAL_IFACE_RE.test(name);
    for (const info of addrs) {
      if (!info || info.internal) continue;
      if (info.family !== 'IPv4' && info.family !== 4) continue;
      const ip = info.address;
      if (!ip || ip.startsWith('169.254.')) continue;

      let score = 0;
      if (!isVirtual) score += 100;
      if (/以太网|ethernet|wi-?fi|wlan|en0|eth0/i.test(name)) score += 20;
      if (ip.startsWith('100.')) score += 40;
      else if (ip.startsWith('192.168.')) score += 30;
      else if (ip.startsWith('10.')) score += 25;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) score += 15;

      candidates.push({ ip, name, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.ip || '127.0.0.1';
}

export function getShareUrl(port = PORT, host = HOST) {
  const displayHost =
    host && host !== '0.0.0.0' && host !== '::' ? host : detectPreferredLanIp();
  return `http://${displayHost}:${port}`;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

export function createServer({ rootDir = ROOT_DIR, driverFn } = {}) {
  const engine = new DiscussionEngine({ rootDir, driverFn });
  const sseClients = new Set();

  const broadcast = (eventObj) => {
    const data = `event: ${eventObj.type}\ndata: ${JSON.stringify(eventObj.payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  engine.on('event', broadcast);

  const keepAliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15000);
  keepAliveTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
        sendJson(res, 200, {
          ok: true,
          status: engine.state.status,
          shareUrl: getShareUrl(actualPort, HOST),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
        sendJson(res, 200, {
          ...engine.getSnapshot(),
          shareUrl: getShareUrl(actualPort, HOST),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
        res.write(
          `event: snapshot\ndata: ${JSON.stringify({
            ...engine.getSnapshot(),
            shareUrl: getShareUrl(actualPort, HOST),
          })}\n\n`
        );
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/roster/generate') {
        const body = await readJsonBody(req);
        const result = await engine.generateRosterPreview(body);
        sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/start') {
        const body = await readJsonBody(req);
        const snapshot = await engine.start(body);
        sendJson(res, 200, snapshot);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/interject') {
        const body = await readJsonBody(req);
        const message = engine.interject(body.text);
        sendJson(res, 200, { ok: true, message });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/stop') {
        const body = await readJsonBody(req);
        const generateSummary = body.generateSummary !== false;
        const snapshot = await engine.stop({ generateSummary });
        sendJson(res, 200, snapshot);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const snapshot = engine.updateLiveConfig(body);
        sendJson(res, 200, snapshot);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reload') {
        engine.loadConfigs();
        const snapshot = engine.getSnapshot();
        broadcast({ type: 'config_reloaded', payload: snapshot });
        sendJson(res, 200, snapshot);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/runs') {
        sendJson(res, 200, { runs: engine.listRuns() });
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/api/runs/')) {
        const rawName = decodeURIComponent(pathname.slice('/api/runs/'.length));
        const safeName = path.basename(rawName);
        if (!safeName.endsWith('.md')) {
          sendJson(res, 400, { error: '无效的文件名' });
          return;
        }
        const target = path.join(rootDir, 'runs', safeName);
        if (!fs.existsSync(target)) {
          sendJson(res, 404, { error: '未找到该会议记录' });
          return;
        }
        const content = fs.readFileSync(target, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(content);
        return;
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const htmlPath = path.join(PUBLIC_DIR, 'index.html');
        const html = fs.readFileSync(htmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      sendJson(res, 404, { error: `Not Found: ${pathname}` });
    } catch (err) {
      sendJson(res, 400, { error: err.message || String(err) });
    }
  });

  server.on('close', () => {
    clearInterval(keepAliveTimer);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  return { server, engine };
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

function openInBrowser(url) {
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    }
    child.unref();
  } catch {
    // non-fatal if browser cannot be opened automatically
  }
}

if (isMain) {
  const { server, engine } = createServer();
  const shouldOpen = process.argv.includes('--open');
  server.listen(PORT, HOST, () => {
    const shareUrl = getShareUrl(PORT, HOST);
    console.log(`[donkey-lips] 驴唇不对马嘴会议室已启动`);
    console.log(`[donkey-lips] 局域网访问（可发给他人）: ${shareUrl}`);
    if (HOST === '0.0.0.0' || HOST === '::') {
      console.log(`[donkey-lips] 本机回环访问: http://127.0.0.1:${PORT}`);
    }
    if (shouldOpen) {
      openInBrowser(shareUrl);
    }
  });

  const shutdown = async () => {
    try {
      await engine.stop({ generateSummary: false });
    } catch {
      // ignore
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
