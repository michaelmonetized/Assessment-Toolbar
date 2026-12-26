#!/usr/bin/env node
/**
 * Single-session headless Chromium CDP verifier for Assessment-Toolbar.
 * Runs 8 real-Blink functional & layout checks against ONE reused Chromium instance
 * (no Playwright/Puppeteer install required; uses Node built-in WebSocket + HTTP).
 */
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const contentJs = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
const contentCss = fs.readFileSync(path.join(ROOT, 'content.css'), 'utf8');
const icon16 = fs.readFileSync(path.join(ROOT, 'images/icon-16.png'));

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    'chromium',
    'chromium-browser',
    'google-chrome',
    'google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      if (bin.startsWith('/')) {
        if (fs.existsSync(bin)) return bin;
      } else {
        const resolved = execFileSync('which', [bin], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (resolved) return resolved;
      }
    } catch {
      // try next candidate
    }
  }
  throw new Error('No Chromium/Chrome binary found. Set CHROME_BIN to your browser path.');
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function launchChrome(bin, userDataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      bin,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-sync',
        '--metrics-recording-only',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );

    let stderr = '';
    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Timed out waiting for Chromium CDP endpoint. stderr:\n${stderr}`));
    }, 15000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timeout);
        resolve({ proc, browserWsUrl: m[1] });
      }
    });

    proc.on('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Chromium exited early (${code}). stderr:\n${stderr}`));
    });
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.eventWaiters = new Map();
    this.networkUrls = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (err) => reject(err));
      this.ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        } else if (msg.method) {
          if (msg.method === 'Network.requestWillBeSent') {
            this.networkUrls.push(msg.params.request.url);
          }
          const waiters = this.eventWaiters.get(msg.method);
          if (waiters && waiters.length > 0) {
            this.eventWaiters.set(msg.method, []);
            for (const fn of waiters) fn(msg.params);
          }
        }
      });
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), timeoutMs);
      if (!this.eventWaiters.has(method)) this.eventWaiters.set(method, []);
      this.eventWaiters.get(method).push((params) => {
        clearTimeout(timer);
        resolve(params);
      });
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text;
      throw new Error(`Runtime exception: ${desc}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

const t0 = performance.now();
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mabar-cdp-'));
let chromeProc = null;
let primaryServer = null;
let xoriginServer = null;
let client = null;

try {
  // Cross-origin CSS server for real SecurityError fallback test
  xoriginServer = await startServer((req, res) => {
    if (req.url === '/xorigin.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      res.end('.x-fixed { position: fixed; top: 5px; left: 0; width: 100%; height: 24px; }');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const fillerDivs = Array.from({ length: 2000 }, (_, i) => `<div class="n">n${i}</div>`).join('');

  primaryServer = await startServer((req, res) => {
    if (req.url === '/images/icon-16.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(icon16);
      return;
    }
    if (req.url === '/same-origin') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Same Origin Test</title><style>
        .fix-top { position: fixed; top: 0; left: 0; width: 100%; height: 30px; margin-block-start: 6px; }
        .fix-120 { position: fixed; top: 120px; left: 0; width: 100px; height: 20px; }
        .fix-40 { position: fixed; top: 40px; left: 0; width: 100px; height: 20px; }
        .fix-bottom { position: fixed; bottom: 0; left: 0; width: 100px; height: 20px; }
        #wpadminbar { position: fixed; top: 0; left: 0; width: 100%; height: 32px; }
        ${contentCss}
      </style></head><body>
        <header id="h-top" class="fix-top" style="margin-block-start: 6px">Header</header>
        <div id="h-120" class="fix-120">120</div>
        <div id="h-40" class="fix-40">40</div>
        <div id="h-bottom" class="fix-bottom">bottom</div>
        <div id="wpadminbar">wp</div>
        <img id="img-missing-1" src="/images/icon-16.png">
        <img id="img-missing-2" src="/images/icon-16.png">
        <img id="img-empty-alt" src="/images/icon-16.png" alt="">
        <img id="img-with-alt" src="/images/icon-16.png" alt="ok">
        ${fillerDivs}
      </body></html>`);
      return;
    }
    if (req.url === '/xss-title') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt; &amp; &quot;hi&quot;</title><style>${contentCss}</style></head><body><p>ok</p></body></html>`);
      return;
    }
    if (req.url === '/cross-origin') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>Cross Origin CSS</title><link rel="stylesheet" href="${xoriginServer.origin}/xorigin.css"><style>${contentCss}</style></head><body><div id="xf" class="x-fixed">x</div></body></html>`);
      return;
    }
    if (req.url === '/svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const chromeBin = findChrome();
  const { proc, browserWsUrl } = await launchChrome(chromeBin, userDataDir);
  chromeProc = proc;

  const port = new URL(browserWsUrl).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  assert.ok(pageTarget?.webSocketDebuggerUrl, 'No CDP page target found');

  client = new CDPClient(pageTarget.webSocketDebuggerUrl);
  await client.connect();
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Network.enable');

  const injectScript = `
    window.chrome = { runtime: { getURL: (rel) => ${JSON.stringify(primaryServer.origin + '/')} + rel } };
    ${contentJs}
  `;

  async function navigate(urlPath) {
    client.networkUrls = [];
    const loaded = client.waitForEvent('Page.loadEventFired');
    await client.send('Page.navigate', { url: `${primaryServer.origin}${urlPath}` });
    await loaded;
  }

  const passed = [];
  async function scenario(name, fn) {
    await fn();
    passed.push(name);
  }

  // Scenarios 1-5 run on the same loaded 2k-node page (zero extra navigations!)
  await navigate('/same-origin');
  await client.eval(injectScript);

  await scenario('1. 2k-node same-origin mount, fixed-element boundaries, and 0 external requests', async () => {
    const r = await client.eval(`(() => {
      const bar = document.getElementById('marketing-assessments-bar-container');
      const barStyle = getComputedStyle(bar);
      return {
        hasBar: !!bar,
        enabled: document.body.classList.contains('marketing-assessments-bar-enabled'),
        position: barStyle.position,
        height: barStyle.height,
        topShifted: document.getElementById('h-top').style.marginBlockStart,
        fixed120: document.getElementById('h-120').style.marginBlockStart,
        fixed40: document.getElementById('h-40').style.marginBlockStart,
        fixedBottom: document.getElementById('h-bottom').style.marginBlockStart,
        wpAdmin: document.getElementById('wpadminbar').style.marginBlockStart,
        linkCount: bar.querySelectorAll('a').length,
      };
    })()`);
    assert.equal(r.hasBar, true);
    assert.equal(r.enabled, true);
    assert.equal(r.position, 'fixed');
    assert.equal(r.height, '40px');
    assert.equal(r.topShifted, '40px');
    assert.equal(r.fixed120, '');
    assert.equal(r.fixed40, '');
    assert.equal(r.fixedBottom, '');
    assert.equal(r.wpAdmin, '');
    assert.equal(r.linkCount, 14);
    const external = client.networkUrls.filter((u) => !u.startsWith('http://127.0.0.1:'));
    assert.deepEqual(external, [], `Unexpected external requests: ${external.join(', ')}`);
  });

  await scenario('2. zero active transition-property: all inside toolbar (real Blink computed style)', async () => {
    const countAll = await client.eval(`(() => {
      const bar = document.getElementById('marketing-assessments-bar-container');
      return [bar, ...bar.querySelectorAll('*')].filter((el) => {
        const s = getComputedStyle(el);
        return s.transitionProperty === 'all' && parseFloat(s.transitionDuration) > 0;
      }).length;
    })()`);
    assert.equal(countAll, 0);
  });

  await scenario('3. hide/show toggle restores prior marginBlockStart and keeps toggle button visible', async () => {
    const hiddenState = await client.eval(`(() => {
      const toggle = document.querySelector('.marketing-assessments-bar-toggle');
      toggle.click();
      const bar = document.getElementById('marketing-assessments-bar-container');
      // Force transition end check via target styles & toggle rect
      const rect = toggle.getBoundingClientRect();
      return {
        isHidden: document.body.classList.contains('marketing-assessments-bar-hidden'),
        restoredMargin: document.getElementById('h-top').style.marginBlockStart,
        barTranslate: getComputedStyle(bar).translate,
        toggleHeight: rect.height,
        toggleWidth: rect.width,
      };
    })()`);
    assert.equal(hiddenState.isHidden, true);
    assert.equal(hiddenState.restoredMargin, '6px');
    assert.ok(hiddenState.toggleHeight >= 39 && hiddenState.toggleWidth >= 39);

    const shownState = await client.eval(`(() => {
      document.querySelector('.marketing-assessments-bar-toggle').click();
      return {
        isHidden: document.body.classList.contains('marketing-assessments-bar-hidden'),
        shiftedMargin: document.getElementById('h-top').style.marginBlockStart,
      };
    })()`);
    assert.equal(shownState.isHidden, false);
    assert.equal(shownState.shiftedMargin, '40px');
  });

  await scenario('4. Ctrl+Alt+M keyboard shortcut toggles visibility', async () => {
    const r = await client.eval(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, altKey: true, key: 'm', bubbles: true }));
      const after1 = document.body.classList.contains('marketing-assessments-bar-hidden');
      document.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, altKey: true, key: 'm', bubbles: true }));
      const after2 = document.body.classList.contains('marketing-assessments-bar-hidden');
      return { after1, after2 };
    })()`);
    assert.equal(r.after1, true);
    assert.equal(r.after2, false);
  });

  await scenario('5. missing-alt counter and real Blink 3px outline highlight toggle', async () => {
    const r = await client.eval(`(() => {
      const btn = document.querySelector('.marketing-assessments-bar-images');
      const label = btn.textContent.trim();
      btn.click();
      const s = (id) => {
        const cs = getComputedStyle(document.getElementById(id));
        return cs.outlineStyle + ':' + cs.outlineWidth;
      };
      return {
        label,
        m1: s('img-missing-1'),
        m2: s('img-missing-2'),
        empty: s('img-empty-alt'),
        ok: s('img-with-alt'),
      };
    })()`);
    assert.equal(r.label, '2 imgs missing alt');
    assert.equal(r.m1, 'solid:3px');
    assert.equal(r.m2, 'solid:3px');
    assert.ok(r.empty.startsWith('none:'));
    assert.ok(r.ok.startsWith('none:'));
  });

  await scenario('6. HTML characters in <title> are escaped via textContent (no XSS)', async () => {
    await navigate('/xss-title');
    await client.eval(injectScript);
    const r = await client.eval(`(() => {
      const btn = document.querySelector('.marketing-assessments-bar-title');
      return {
        xss: Boolean(window.__xss),
        text: btn.textContent,
        childImgs: btn.querySelectorAll('img').length,
      };
    })()`);
    assert.equal(r.xss, false);
    assert.equal(r.childImgs, 0);
    assert.equal(r.text, '<img src=x onerror="window.__xss=1"> & "hi"');
  });

  await scenario('7. real cross-origin stylesheet triggers SecurityError fallback and shifts fixed header', async () => {
    await navigate('/cross-origin');
    await client.eval(injectScript);
    const r = await client.eval(`(() => {
      let threw = false;
      try { void document.styleSheets[0].cssRules; } catch { threw = true; }
      return {
        threw,
        shifted: document.getElementById('xf').style.marginBlockStart,
      };
    })()`);
    assert.equal(r.threw, true, 'Expected real cross-origin stylesheet to throw SecurityError');
    assert.equal(r.shifted, '40px');
  });

  await scenario('8. SVG document (document.body === null) exits cleanly', async () => {
    await navigate('/svg');
    await client.eval(injectScript);
    const r = await client.eval(`(() => ({
      bodyIsNull: document.body === null,
      barExists: !!document.getElementById('marketing-assessments-bar-container'),
    }))()`);
    assert.equal(r.bodyIsNull, true);
    assert.equal(r.barExists, false);
  });

  const elapsedMs = (performance.now() - t0).toFixed(1);
  console.log(`PASS: ${passed.length}/${passed.length} real-Chromium CDP checks in ${elapsedMs}ms`);
} finally {
  client?.close();
  if (chromeProc && !chromeProc.killed) {
    chromeProc.kill('SIGKILL');
  }
  primaryServer?.server.close();
  xoriginServer?.server.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
