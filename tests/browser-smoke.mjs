#!/usr/bin/env node
/**
 * Click-level TideTrace browser smoke test.
 *
 * This test uses the explicit `test-dinov2` engineering model and a local SSE
 * worker that produces deterministic test vectors. It verifies browser/API
 * orchestration, offline IndexedDB persistence, upload, retrieval, review,
 * correction, exports and responsive layout. It is not evidence of visual
 * model quality.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { createApp } from '../src/server.mjs';
import { createUser, createWorkerToken } from '../src/auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/root/.cache/ms-playwright/chromium-1259/chrome-linux64/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
].filter(Boolean);

function parseArgs() {
  const args = process.argv.slice(2);
  const result = { report: '', evidenceDir: '' };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--report') result.report = path.resolve(args[++index]);
    else if (args[index] === '--evidence-dir') result.evidenceDir = path.resolve(args[++index]);
    else throw new Error(`Unknown argument: ${args[index]}`);
  }
  return result;
}

function findChrome() {
  const found = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error('No Chromium/Chrome binary found. Set CHROME_PATH to run browser-smoke.');
  }
  return found;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(label, check, { timeout = 30000, interval = 100 } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.diagnostics = { network: [], console: [], exceptions: [] };
  }

  async connect() {
    this.socket = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.socket.addEventListener('open', resolve, { once: true });
      this.socket.addEventListener('error', () => reject(new Error('CDP WebSocket connection failed')), { once: true });
    });
    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result || {});
        return;
      }
      for (const listener of this.listeners.get(message.method) || []) {
        Promise.resolve(listener(message.params)).catch(() => {});
      }
    });
    this.socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
    return this;
  }

  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(listener);
    return () => this.listeners.get(method)?.delete(listener);
  }

  send(method, params = {}, { timeoutMs = 30000 } = {}) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP is not connected (${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, method, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || 'Browser evaluation failed';
      throw new Error(description);
    }
    return result.result?.value;
  }

  async elementInfo(selector, { index = 0, text = null } = {}) {
    const expression = `(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const filtered = ${text === null ? 'nodes' : `nodes.filter((node) => (node.textContent || '').includes(${JSON.stringify(text)}))`};
      const element = filtered[${index}];
      if (!element) return null;
      // The product uses smooth scrolling for people. Automated pointer events
      // must wait until scrolling has actually stopped; otherwise a pointer can
      // land on a different control while the viewport is still moving.
      document.documentElement.style.scrollBehavior = 'auto';
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        width: rect.width,
        height: rect.height,
        atPoint: Boolean(hit && (hit === element || element.contains(hit))),
        disabled: Boolean(element.disabled),
        text: (element.textContent || '').trim(),
        value: 'value' in element ? element.value : null
      };
    })()`;
    return this.evaluate(expression);
  }

  async click(selector, options = {}) {
    const info = await waitFor(`clickable ${selector}`, async () => {
      const element = await this.elementInfo(selector, options);
      return element && element.width > 0 && element.height > 0 && element.atPoint && !element.disabled ? element : null;
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: info.x, y: info.y, button: 'none'
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: info.x, y: info.y, button: 'left', clickCount: 1
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: info.x, y: info.y, button: 'left', clickCount: 1
    });
    await sleep(60);
  }

  async drag(selector, deltaX, deltaY, options = {}) {
    const info = await waitFor(`draggable ${selector}`, async () => {
      const element = await this.elementInfo(selector, options);
      return element && element.width > 0 && element.height > 0 && element.atPoint ? element : null;
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: info.x, y: info.y, button: 'none'
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: info.x, y: info.y, button: 'left', clickCount: 1
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: info.x + deltaX, y: info.y + deltaY, button: 'left', buttons: 1
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: info.x + deltaX, y: info.y + deltaY, button: 'left', clickCount: 1
    });
    await sleep(100);
  }

  async fillText(selector, value) {
    const expression = `(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return false;
      element.scrollIntoView({ block: 'center' });
      element.focus();
      if ('value' in element) {
        element.value = '';
        element.dispatchEvent(new Event('input', { bubbles: true }));
      }
      return true;
    })()`;
    assert.equal(await this.evaluate(expression), true, `missing input ${selector}`);
    await this.send('Input.insertText', { text: String(value) });
    await this.evaluate(`document.querySelector(${JSON.stringify(selector)})
      ?.dispatchEvent(new Event('change', { bubbles: true }))`);
  }

  async setValue(selector, value, eventName = 'change') {
    const result = await this.evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return false;
      element.value = ${JSON.stringify(String(value))};
      element.dispatchEvent(new Event(${JSON.stringify(eventName)}, { bubbles: true }));
      return true;
    })()`);
    assert.equal(result, true, `missing control ${selector}`);
    await sleep(30);
  }

  async pressKey(key) {
    const definitions = {
      ArrowLeft: { code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
      ArrowRight: { code: 'ArrowRight', windowsVirtualKeyCode: 39 },
      z: { code: 'KeyZ', windowsVirtualKeyCode: 90 },
      f: { code: 'KeyF', windowsVirtualKeyCode: 70 }
    };
    const definition = definitions[key] || {
      code: `Key${String(key).toUpperCase()}`,
      windowsVirtualKeyCode: String(key).toUpperCase().charCodeAt(0)
    };
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code: definition.code,
      windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
      nativeVirtualKeyCode: definition.windowsVirtualKeyCode
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: definition.code,
      windowsVirtualKeyCode: definition.windowsVirtualKeyCode,
      nativeVirtualKeyCode: definition.windowsVirtualKeyCode
    });
    await sleep(60);
  }

  async chooseFile(selector, filePath) {
    const documentNode = await this.send('DOM.getDocument', { depth: -1, pierce: true });
    const node = await this.send('DOM.querySelector', {
      nodeId: documentNode.root.nodeId,
      selector
    });
    assert.ok(node.nodeId, `file input not found: ${selector}`);
    await this.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [path.resolve(filePath)] });
  }

  async screenshot(filePath, clip = null) {
    const result = await this.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      optimizeForSpeed: true,
      captureBeyondViewport: Boolean(clip),
      ...(clip ? { clip: { ...clip, scale: 1 } } : {})
    }, { timeoutMs: 45000 });
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.from(result.data, 'base64'));
    return fs.statSync(filePath).size;
  }

  async close() {
    try {
      await Promise.race([this.send('Page.close'), sleep(1000)]);
    } catch {
      // Target may already be closed.
    }
    try {
      this.socket?.close();
    } catch {
      // Ignore shutdown races.
    }
  }
}

function summarizeDiagnostics(client) {
  if (!client) return null;
  const network = client.diagnostics.network || [];
  return {
    apiRequests: network.length,
    api5xx: network.filter((entry) => entry.status >= 500),
    consoleErrors: (client.diagnostics.console || []).filter((entry) => entry.type === 'error'),
    exceptions: [...(client.diagnostics.exceptions || [])]
  };
}

async function newPage(port, url = 'about:blank') {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT'
  });
  if (!response.ok) throw new Error(`Cannot create Chromium target: ${response.status}`);
  const target = await response.json();
  const client = await new CdpClient(target.webSocketDebuggerUrl).connect();
  await client.send('Runtime.enable');
  await client.send('Page.enable');
  await client.send('Network.enable');
  await client.send('DOM.enable');
  client.on('Network.responseReceived', ({ response }) => {
    if (String(response.url).includes('/api/')) {
      client.diagnostics.network.push({
        status: response.status,
        method: response.requestHeadersText ? 'unknown' : undefined,
        url: response.url,
        at: new Date().toISOString()
      });
      if (client.diagnostics.network.length > 100) client.diagnostics.network.shift();
    }
  });
  client.on('Runtime.consoleAPICalled', ({ type, args }) => {
    client.diagnostics.console.push({
      type,
      text: args.map((arg) => arg.value ?? arg.description ?? '').join(' ').slice(0, 1000),
      at: new Date().toISOString()
    });
    if (client.diagnostics.console.length > 100) client.diagnostics.console.shift();
  });
  client.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    client.diagnostics.exceptions.push({
      text: (exceptionDetails.exception?.description || exceptionDetails.text || '').slice(0, 1000),
      at: new Date().toISOString()
    });
    if (client.diagnostics.exceptions.length > 100) client.diagnostics.exceptions.shift();
  });
  client.on('Page.javascriptDialogOpening', () => {
    client.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  });
  return client;
}

async function startChromium() {
  const chromePath = findChrome();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidetrace-chrome-'));
  const child = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-component-update',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1440,1000',
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8000); });
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const raw = await waitFor('Chromium DevToolsActivePort', async () => {
    if (child.exitCode != null) throw new Error(`Chromium exited early: ${stderr}`);
    if (!fs.existsSync(portFile)) return null;
    const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
    return lines[0] ? lines.join('\n') : null;
  }, { timeout: 15000 });
  const port = Number(raw.split(/\r?\n/)[0]);
  assert.ok(Number.isInteger(port) && port > 0, 'invalid Chromium debugging port');
  return { child, port, userDataDir };
}

function deterministicVector(label, dimension = 32) {
  const digest = crypto.createHash('sha256').update(String(label)).digest();
  const values = Array.from({ length: dimension }, (_, index) => {
    const byte = digest[index % digest.length];
    return (byte / 127.5) - 1;
  });
  const norm = Math.hypot(...values) || 1;
  return values.map((value) => Number((value / norm).toFixed(7)));
}

async function startEngineeringWorker(base, token) {
  const abort = new AbortController();
  const response = await fetch(`${base}/api/worker/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: abort.signal
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const state = { error: null, completed: 0 };

  const processJob = async (job) => {
    const imageResponse = await fetch(`${base}${job.imageUrl}`, {
      headers: { authorization: `Bearer ${token}` }
    });
    assert.equal(imageResponse.status, 200);
    const bytes = Buffer.from(await imageResponse.arrayBuffer());
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const vector = deterministicVector(
      job.kind === 'search_query'
        ? `query:${sha256}`
        : job.input?.type === 'rectified_grid_cell'
          ? `grid:${sha256}:${JSON.stringify(job.input.cellRect)}`
          : `single:${sha256}`
    );
    if (job.kind === 'search_query') await sleep(800);
    const result = await fetch(`${base}/api/worker/jobs/${job.id}/result`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'test-dinov2',
        dimension: vector.length,
        vector,
        evidence: {
          kind: 'browser_smoke_engineering_vector',
          runtime: 'node-test',
          imageSha256: sha256,
          regionApplied: Boolean(job.input)
        }
      })
    });
    assert.equal(result.status, 200, `worker result failed for ${job.id}`);
    state.completed += 1;
  };

  const stream = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replaceAll('\r\n', '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let event = 'message';
          const data = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (event === 'job' && data.length) await processJob(JSON.parse(data.join('\n')));
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) state.error = error;
    }
  })();

  return {
    state,
    async close() {
      abort.abort();
      await Promise.race([stream, sleep(1000)]);
    }
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, crc]);
}

class Raster {
  constructor(width, height, color) {
    this.width = width;
    this.height = height;
    this.pixels = Buffer.alloc(width * height * 3);
    this.fillAll(color);
  }

  fillAll([red, green, blue]) {
    for (let offset = 0; offset < this.pixels.length; offset += 3) {
      this.pixels[offset] = red;
      this.pixels[offset + 1] = green;
      this.pixels[offset + 2] = blue;
    }
  }

  pixel(x, y, color) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const offset = (Math.round(y) * this.width + Math.round(x)) * 3;
    this.pixels[offset] = color[0];
    this.pixels[offset + 1] = color[1];
    this.pixels[offset + 2] = color[2];
  }

  rect(x, y, width, height, color) {
    for (let py = Math.max(0, y); py < Math.min(this.height, y + height); py += 1) {
      for (let px = Math.max(0, x); px < Math.min(this.width, x + width); px += 1) this.pixel(px, py, color);
    }
  }

  circle(cx, cy, radius, color) {
    for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y += 1) {
      for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x += 1) {
        if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) this.pixel(x, y, color);
      }
    }
  }

  polygon(points, color) {
    const minY = Math.max(0, Math.floor(Math.min(...points.map((point) => point[1]))));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(...points.map((point) => point[1]))));
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        let inside = false;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
          const [xi, yi] = points[i];
          const [xj, yj] = points[j];
          if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) this.pixel(x, y, color);
      }
    }
  }

  toPng() {
    const stride = this.width * 3;
    const raw = Buffer.alloc((stride + 1) * this.height);
    for (let y = 0; y < this.height; y += 1) {
      raw[y * (stride + 1)] = 0;
      this.pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(this.width, 0);
    header.writeUInt32BE(this.height, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', header),
      pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
      pngChunk('IEND', Buffer.alloc(0))
    ]);
  }
}

function bilinear(corners, u, v) {
  const [tl, tr, br, bl] = corners;
  const topX = tl[0] + (tr[0] - tl[0]) * u;
  const topY = tl[1] + (tr[1] - tl[1]) * u;
  const bottomX = bl[0] + (br[0] - bl[0]) * u;
  const bottomY = bl[1] + (br[1] - bl[1]) * u;
  return [topX + (bottomX - topX) * v, topY + (bottomY - topY) * v];
}

function makeSingleFixture() {
  const raster = new Raster(640, 480, [232, 228, 210]);
  raster.rect(95, 100, 450, 280, [30, 72, 90]);
  raster.circle(250, 235, 84, [16, 162, 170]);
  raster.rect(355, 150, 125, 180, [238, 176, 55]);
  raster.circle(415, 205, 30, [245, 243, 231]);
  return raster.toPng();
}

function makeQueryFixture() {
  const raster = new Raster(640, 480, [215, 222, 214]);
  raster.rect(120, 105, 390, 270, [20, 95, 112]);
  raster.circle(300, 230, 92, [29, 175, 178]);
  raster.rect(330, 150, 105, 165, [232, 164, 48]);
  return raster.toPng();
}

function makePerspectiveGridFixture() {
  const raster = new Raster(1200, 900, [41, 62, 69]);
  const sheet = [[145, 72], [1085, 112], [1072, 827], [119, 783]];
  raster.polygon(sheet, [249, 249, 246]);
  const corners = [[228, 176], [973, 190], [1004, 718], [191, 706]];
  for (const [cx, cy] of corners) raster.rect(Math.round(cx - 37), Math.round(cy - 37), 74, 74, [4, 7, 9]);
  const itemSpecs = {
    1: { color: [218, 65, 52], shape: 'circle' },
    2: { color: [45, 108, 190], shape: 'circle' },
    4: { color: [45, 108, 190], shape: 'rect' },
    5: { color: [59, 143, 78], shape: 'circle' },
    6: { color: [8, 9, 10], shape: 'rect' },
    7: { color: [218, 65, 52], shape: 'rect' },
    8: { color: [227, 171, 48], shape: 'circle' }
  };
  for (const [slotText, spec] of Object.entries(itemSpecs)) {
    const slot = Number(slotText);
    const row = Math.floor((slot - 1) / 3);
    const column = (slot - 1) % 3;
    const [cx, cy] = bilinear(corners, (column + 0.5) / 3, (row + 0.5) / 3);
    if (spec.shape === 'circle') raster.circle(cx, cy, 58, spec.color);
    else raster.rect(Math.round(cx - 58), Math.round(cy - 42), 116, 84, spec.color);
  }
  // Slots 3 and 9 intentionally remain clean white cells.
  return raster.toPng();
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function writeEvidenceChecksums(directory) {
  const names = fs.readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== 'SHA256SUMS.txt')
    .map((entry) => entry.name)
    .sort();
  const lines = names.map((name) => {
    const filePath = path.join(directory, name);
    return `${sha256(fs.readFileSync(filePath))}  ./${name}`;
  });
  const manifestPath = path.join(directory, 'SHA256SUMS.txt');
  const temporaryPath = path.join(directory, `.SHA256SUMS.${process.pid}.tmp`);
  fs.writeFileSync(temporaryPath, `${lines.join('\n')}\n`);
  fs.renameSync(temporaryPath, manifestPath);
  return names.length;
}

async function browserJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

async function main() {
  const args = parseArgs();
  let completedSearchJobId = null;
  const reportDir = args.evidenceDir || fs.mkdtempSync(path.join(os.tmpdir(), 'tidetrace-browser-evidence-'));
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = args.report || path.join(reportDir, 'browser-report.json');
  const report = {
    schemaVersion: 'tidetrace-browser-smoke-v2',
    startedAt: new Date().toISOString(),
    status: 'running',
    modelBoundary: 'Uses activeModel=test-dinov2 and deterministic engineering vectors. This proves UI/API orchestration only; it is not real DINOv2 model evidence.',
    browser: null,
    steps: [],
    responsive: [],
    viewportMatrix: [],
    artifacts: {},
    limitation: 'Generated board fixtures are engineering fiducial tests, not beach-field photographs or a visual-accuracy evaluation. Linux Chromium viewport/device-scale emulation is not Windows DPI or real-device acceptance.'
  };
  const mark = (name, details = {}) => {
    report.steps.push({ name, status: 'passed', at: new Date().toISOString(), ...details });
  };

  const tempData = fs.mkdtempSync(path.join(os.tmpdir(), 'tidetrace-browser-data-'));
  const tempDownloads = fs.mkdtempSync(path.join(os.tmpdir(), 'tidetrace-browser-downloads-'));
  const singlePath = path.join(reportDir, 'engineering-single.png');
  const queryPath = path.join(reportDir, 'engineering-query.png');
  const gridPath = path.join(reportDir, 'engineering-perspective-grid.png');
  const singleBuffer = makeSingleFixture();
  const queryBuffer = makeQueryFixture();
  const gridBuffer = makePerspectiveGridFixture();
  fs.writeFileSync(singlePath, singleBuffer);
  fs.writeFileSync(queryPath, queryBuffer);
  fs.writeFileSync(gridPath, gridBuffer);
  report.artifacts.fixtures = {
    single: { file: path.basename(singlePath), sha256: sha256(singleBuffer), bytes: singleBuffer.length },
    query: { file: path.basename(queryPath), sha256: sha256(queryBuffer), bytes: queryBuffer.length },
    perspectiveGrid: { file: path.basename(gridPath), sha256: sha256(gridBuffer), bytes: gridBuffer.length }
  };

  const app = createApp({ dataDir: tempData, publicDir: PUBLIC_DIR, activeModel: 'test-dinov2' });
  const address = await app.listen(0, '127.0.0.1');
  const base = address.url;
  const user = createUser(app.db, {
    username: 'browser-admin',
    displayName: 'Browser Test Admin',
    password: 'browser-test-password'
  });
  const workerToken = createWorkerToken(app.db, { name: 'browser-engineering-worker', createdBy: user.id });
  const worker = await startEngineeringWorker(base, workerToken.token);
  await waitFor('engineering worker connection', async () => {
    const health = await browserJson(`${base}/api/health`);
    return health.body?.workerConnections === 1;
  });
  const chrome = await startChromium();
  let page = null;
  let matPage = null;
  let interactivePageDiagnostics = null;

  try {
    page = await newPage(chrome.port, base);
    await waitFor('landing page', () => page.evaluate(`Boolean(document.querySelector('.landing-hero'))`));
    report.browser = await page.evaluate('navigator.userAgent');
    mark('landing_rendered');

    await page.click('a[data-nav="/auth"]');
    await waitFor('login form', () => page.evaluate(`Boolean(document.querySelector('#auth-form'))`));
    await page.fillText('#auth-username', 'browser-admin');
    await page.fillText('#auth-password', 'browser-test-password');
    await page.click('#auth-form button[type="submit"]');
    await waitFor('first project setup', () => page.evaluate(`Boolean(document.querySelector('#first-project-form'))`));
    await page.fillText('#first-project-form [name="name"]', 'TideTrace 浏览器实测档案');
    await page.fillText('#first-project-form [name="description"]', '自动化交互测试工程档案，非现场数据。');
    await page.click('#first-project-form button[type="submit"]');
    await waitFor('capture batch form', () => page.evaluate(`Boolean(document.querySelector('#batch-form'))`));
    mark('login_and_project_creation');

    await page.fillText('#batch-form [name="code"]', 'ENG-B01');
    await page.fillText('#batch-form [name="areaName"]', '工程测试样带');
    await page.fillText('#batch-form [name="areaM2"]', '120');
    await page.fillText('#batch-form [name="durationMin"]', '25');
    await page.fillText('#batch-form [name="latitude"]', '22.31');
    await page.fillText('#batch-form [name="longitude"]', '114.17');
    await page.click('#batch-form button[type="submit"]');
    await waitFor('batch created', () => page.evaluate(`Boolean(document.querySelector('#capture-batch'))`));
    mark('batch_created_from_capture_ui');

    await page.click('a[data-nav="/archive"]');
    await waitFor('archive category form', () => page.evaluate(`Boolean(document.querySelector('#archive-category-form'))`));
    for (const [name, definition] of [
      ['工程类别甲', '用于人工纠错和历史重分类验证'],
      ['工程类别乙', '用于验证纠错后类别确实改变']
    ]) {
      await page.fillText('#archive-category-form [name="name"]', name);
      await page.fillText('#archive-category-form [name="definition"]', definition);
      await page.click('#archive-category-form button[type="submit"]');
      await waitFor(`rendered category ${name}`, async () => {
        const stored = app.db.prepare(
          'SELECT 1 AS present FROM categories WHERE name = ?'
        ).get(name);
        const rendered = await page.evaluate(`(() => {
          const form = document.querySelector('#archive-category-form');
          return Boolean(form && document.body.innerText.includes(${JSON.stringify(name)}) && !form.elements.name.value);
        })()`);
        return stored && rendered;
      });
    }
    mark('dynamic_categories_created');

    // Ensure the service worker controls the page and has a complete online GET
    // cache before testing an actual offline reload.
    await page.evaluate(`navigator.serviceWorker.ready.then(() => true)`);
    // A cache-bypassing CDP reload also bypasses the service worker network
    // path in Chromium. Use a normal reload here; the server serves the worker
    // and shell with no-cache headers in development/production.
    await page.send('Page.reload', {});
    await waitFor('service worker navigation control', () => page.evaluate(`Boolean(navigator.serviceWorker.controller)`));
    await page.click('a[data-nav="/capture"]');
    await waitFor('capture page after reload', () => page.evaluate(`Boolean(document.querySelector('#capture-files'))`));
    await page.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0
    });
    await waitFor('navigator offline', () => page.evaluate(`navigator.onLine === false`));
    await page.send('Page.reload', {});
    await waitFor('offline capture app shell from API cache', () => page.evaluate(`Boolean(document.querySelector('#capture-files'))`));
    mark('offline_reload_restores_authenticated_capture');

    await page.chooseFile('#capture-files', singlePath);
    await waitFor('first offline outbox row', () => page.evaluate(`document.querySelectorAll('.queue-item').length === 1`));
    await page.chooseFile('#capture-files', singlePath);
    await waitFor('duplicate-hinted second offline outbox row', () => page.evaluate(`document.querySelectorAll('.queue-item').length === 2`));
    const offlineRows = await page.evaluate(`new Promise((resolve, reject) => {
      const request = indexedDB.open('tidetrace-offline-v1', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('outbox', 'readonly');
        const all = tx.objectStore('outbox').getAll();
        all.onerror = () => reject(all.error);
        all.onsuccess = () => resolve({ count: all.result.length, blobs: all.result.map((row) => row.blob instanceof Blob), hashes: all.result.map((row) => row.sha256) });
      };
    })`);
    assert.equal(offlineRows.count, 2);
    assert.ok(offlineRows.blobs.every(Boolean));
    assert.ok(offlineRows.hashes.every((value) => value === sha256(singleBuffer)));
    await page.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1
    });
    await waitFor('automatic reconnect sync', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM items WHERE original_filename = 'engineering-single.png'"
    ).get().count, { timeout: 40000 });
    const singleCount = app.db.prepare("SELECT COUNT(*) AS count FROM items WHERE original_filename = 'engineering-single.png'").get().count;
    assert.equal(singleCount, 1, 'same SHA duplicates must collapse through server idempotency');
    await waitFor('outbox empty after sync', () => page.evaluate(`document.querySelectorAll('.queue-item').length === 0`));
    mark('offline_capture_indexeddb_and_automatic_idempotent_sync', {
      queued: offlineRows.count,
      serverItemsAfterSync: singleCount
    });

    await page.click('[data-capture-grid]');
    await waitFor('grid mode', () => page.evaluate(`Boolean(document.querySelector('.grid-nine'))`));
    report.artifacts.gridBrowserInspection = await page.evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(gridBuffer.toString('base64'))}), (char) => char.charCodeAt(0));
      const blob = new Blob([bytes], { type: 'image/png' });
      const vision = await import('/js/vision.js');
      const detection = await vision.detectGridSheet(blob);
      const plan = await vision.planGridCapture(blob, detection.corners, detection);
      return {
        detection,
        cells: plan.cells.map((cell) => ({
          slot: cell.slot,
          status: cell.status,
          occupied: cell.occupied,
          quality: cell.quality
        }))
      };
    })()`);
    await page.evaluate(`(() => {
      window.__tidetraceGridProbe = { change: 0, input: 0, toasts: [] };
      const input = document.querySelector('#capture-files');
      input.addEventListener('input', () => { window.__tidetraceGridProbe.input += 1; });
      input.addEventListener('change', () => { window.__tidetraceGridProbe.change += 1; });
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType === Node.ELEMENT_NODE) {
              window.__tidetraceGridProbe.toasts.push({
                className: node.className,
                text: node.textContent
              });
            }
          }
        }
      }).observe(document.querySelector('#toast-root'), { childList: true });
      return true;
    })()`);
    await page.chooseFile('#capture-files', gridPath);
    // Queueing a grid photo immediately re-renders the capture page and
    // replaces the file input, so its `.files` collection is short-lived.
    // Observe the dispatched change event instead; the editor assertion below
    // still verifies that the selected bytes were actually processed.
    await waitFor('grid file selection dispatched', () => page.evaluate(`
      window.__tidetraceGridProbe?.change > 0
        || Boolean(document.querySelector('#grid-editor-canvas'))
    `));
    await waitFor('grid editor opened', () => page.evaluate(`Boolean(document.querySelector('#grid-editor-canvas'))`), { timeout: 40000 });
    await waitFor('grid planning complete', () => page.evaluate(`
      document.querySelector('#grid-editor-save') && !document.querySelector('#grid-editor-save').disabled
    `), { timeout: 45000 });
    const initialHandle = await page.evaluate(`(() => {
      const handle = document.querySelector('[data-grid-corner="0"]');
      return { left: handle.style.left, top: handle.style.top };
    })()`);
    await page.drag('[data-grid-corner="0"]', 12, -8);
    await waitFor('manual corner recomputation', () => page.evaluate(`(() => {
      const handle = document.querySelector('[data-grid-corner="0"]');
      const save = document.querySelector('#grid-editor-save');
      return handle && save && !save.disabled
        && (handle.style.left !== ${JSON.stringify(initialHandle.left)}
          || handle.style.top !== ${JSON.stringify(initialHandle.top)});
    })()`), { timeout: 45000 });
    const initialCut = await page.evaluate(`document.querySelector('[data-grid-cut="0"]').style.left`);
    await page.drag('[data-grid-cut="0"]', 24, 0);
    await page.evaluate(`new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        const handle = document.querySelector('[data-grid-cut="0"]');
        const save = document.querySelector('#grid-editor-save');
        if (
          handle?.style.left !== ${JSON.stringify(initialCut)}
          && save && !save.disabled
        ) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - started > 45000) {
          clearInterval(timer);
          resolve(false);
        }
      }, 50);
    })`).then((updated) => {
      assert.equal(updated, true, 'manual internal split line must be stored and re-planned');
    });
    const overrideResult = await page.evaluate(`(() => {
      const unchecked = [...document.querySelectorAll('[data-grid-cell-toggle]')].find((input) => !input.checked);
      if (!unchecked) return { performed: false, checkedStates: [...document.querySelectorAll('[data-grid-cell-toggle]')].map((input) => input.checked) };
      const slot = Number(unchecked.dataset.gridCellToggle);
      unchecked.click();
      const checkedAfter = unchecked.checked;
      unchecked.click();
      return { performed: true, slot, checkedAfter, restored: unchecked.checked };
    })()`);
    assert.equal(overrideResult.performed, true, 'fixture must auto-detect at least one empty slot');
    assert.equal(overrideResult.checkedAfter, true);
    assert.equal(overrideResult.restored, false);
    report.artifacts.gridEditorScreenshot = path.join(reportDir, 'grid-editor.png');
    await page.screenshot(report.artifacts.gridEditorScreenshot);
    await page.click('#grid-editor-save');
    await waitFor('grid items archived and worker embedded', () => {
      const source = app.db.prepare('SELECT * FROM source_images WHERE sha256 = ?').get(sha256(gridBuffer));
      if (!source) return false;
      const total = app.db.prepare(`
        SELECT COUNT(*) AS count FROM items WHERE source_image_id = ?
      `).get(source.id).count;
      const embedded = app.db.prepare(`
        SELECT COUNT(*) AS count FROM items i JOIN embeddings e ON e.item_id = i.id
        WHERE i.source_image_id = ?
      `).get(source.id).count;
      return total > 0 && embedded === total ? embedded : false;
    }, { timeout: 50000 });
    const gridSource = app.db.prepare('SELECT * FROM source_images WHERE sha256 = ?').get(sha256(gridBuffer));
    const gridRows = app.db.prepare(`
      SELECT i.id, i.grid_slot, i.segmentation_json, i.image_sha256, i.source_image_id,
        COUNT(e.item_id) AS embeddings
      FROM items i LEFT JOIN embeddings e ON e.item_id = i.id AND e.model = 'test-dinov2'
      WHERE i.source_image_id = ? GROUP BY i.id ORDER BY i.grid_slot
    `).all(gridSource.id);
    assert.ok(gridRows.length >= 7, 'grid should create independent records for occupied cells');
    assert.equal(new Set(gridRows.map((row) => row.id)).size, gridRows.length);
    assert.equal(new Set(gridRows.map((row) => row.image_sha256)).size, 1);
    assert.ok(gridRows.every((row) => row.source_image_id === gridSource.id && row.embeddings === 1));
    assert.ok(gridRows.every((row) => JSON.parse(row.segmentation_json).detection.manualAdjusted === true));
    const manualCuts = JSON.parse(gridRows[0].segmentation_json).rectified.cuts;
    assert.ok(Math.abs(manualCuts[0] - 1 / 3) > 0.001, 'manually moved split line must be stored');
    mark('single_photo_grid_detection_perspective_cells_and_vectors', {
      sourceCount: 1,
      itemCount: gridRows.length,
      slots: gridRows.map((row) => row.grid_slot),
      oneImmutableFullOriginal: true,
      manualCornerAdjustmentStored: true,
      manualInternalBoundaryStored: true
    });

    const gridItemId = gridRows[0].id;
    const queryJobCountBefore = app.db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'search_query'").get().count;
    await page.evaluate(`(() => {
      window.__navigationProbe = { pointerdown: [], click: [], hashchange: [], hashBefore: location.hash };
      document.addEventListener('pointerdown', (event) => {
        window.__navigationProbe.pointerdown.push({
          target: event.target.closest?.('[data-nav]')?.dataset.nav || null,
          tag: event.target.tagName
        });
      }, true);
      document.addEventListener('click', (event) => {
        window.__navigationProbe.click.push({
          target: event.target.closest?.('[data-nav]')?.dataset.nav || null,
          tag: event.target.tagName,
          defaultPrevented: event.defaultPrevented
        });
      }, true);
      window.addEventListener('hashchange', () => {
        window.__navigationProbe.hashchange.push(location.hash);
      });
      return true;
    })()`);
    await page.click('a[data-nav="/search"]');
    await waitFor('search page', () => page.evaluate(`Boolean(document.querySelector('#search-file'))`));
    report.artifacts.navigationProbe = await page.evaluate(`({
      ...window.__navigationProbe,
      hashAfter: location.hash
    })`);
    await page.chooseFile('#search-file', queryPath);
    await waitFor('query selected', () => page.evaluate(`
      !document.querySelector('#search-form button[type="submit"]')?.disabled
      && Boolean(document.querySelector('.query-drop img')?.complete)
    `));
    await page.evaluate(`(() => {
      window.__searchSubmitProbe = { clicks: [], submits: [], toasts: [] };
      document.addEventListener('click', (event) => {
        if (event.target.closest?.('#search-form')) {
          window.__searchSubmitProbe.clicks.push({
            target: event.target.tagName,
            type: event.target.type || null,
            defaultPrevented: event.defaultPrevented
          });
        }
      }, true);
      document.addEventListener('submit', (event) => {
        if (event.target.id === 'search-form') {
          window.__searchSubmitProbe.submits.push({
            submitter: event.submitter?.type || null,
            defaultPrevented: event.defaultPrevented
          });
        }
      }, true);
      return true;
    })()`);
    await page.click('#search-form button[type="submit"]');
    await waitFor('search queued before worker result', () => page.evaluate(`
      Boolean(document.querySelector('.search-stage.empty'))
    `));
    await page.evaluate(`document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
    try {
      await waitFor('worker completes while pointer is held', () => app.db.prepare(
        "SELECT COUNT(*) AS count FROM jobs WHERE kind = 'search_query' AND status = 'completed'"
      ).get().count > 0);
      await sleep(200);
    } finally {
      await page.evaluate(`document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))`);
    }
    report.artifacts.searchSubmitProbe = await page.evaluate(`window.__searchSubmitProbe`);
    await waitFor('search candidates rendered', () => page.evaluate(`document.querySelectorAll('.filmstrip-item').length >= 3`), { timeout: 40000 });
    completedSearchJobId = app.db.prepare(`
      SELECT id FROM jobs
      WHERE kind = 'search_query' AND status = 'completed'
      ORDER BY completed_at DESC, created_at DESC LIMIT 1
    `).get().id;
    assert.ok(completedSearchJobId, 'completed search job must be available for visual evidence');
    // Worker completion and search-ready SSE notifications can schedule one
    // final page refresh. Let that bounded refresh finish before measuring
    // click-level review behavior; this is not a polling loop in the product.
    await sleep(700);
    await waitFor('review controls settled', () => page.evaluate(`(() => {
      const button = document.querySelector('[data-search-decision="excluded"]');
      return Boolean(button && !button.disabled && button.getBoundingClientRect().height > 0);
    })()`));
    assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'search_query'").get().count, queryJobCountBefore + 1);
    const rawSimilarity = await page.evaluate(`document.querySelector('.raw-score')?.textContent?.trim() || ''`);
    assert.match(rawSimilarity, /^[01]\.\d{3}$/, 'UI must show raw cosine similarity, not a percentage or accuracy claim');
    assert.ok(!rawSimilarity.endsWith('%'));

    const focusedCandidateId = await page.evaluate(`(() => {
      const stage = document.querySelector('#search-compare-viewport');
      stage?.focus();
      return document.querySelector('.filmstrip-item.is-current')?.dataset.filmstripItem || null;
    })()`);
    assert.ok(focusedCandidateId);
    await page.pressKey('f');
    await waitFor('keyboard favorite persisted', () => app.db.prepare(
      'SELECT COUNT(*) AS count FROM search_favorites WHERE item_id = ?'
    ).get(focusedCandidateId).count === 1);
    await waitFor('keyboard favorite interaction settled', () => page.evaluate(`
      document.querySelector('#search-workbench')?.getAttribute('aria-busy') !== 'true'
        && !document.querySelector('[data-toggle-favorite]')?.disabled
    `));
    await page.pressKey('ArrowRight');
    await waitFor('keyboard moved to next candidate', () => page.evaluate(`
      document.querySelector('.filmstrip-item.is-current')?.dataset.filmstripItem !== ${JSON.stringify(focusedCandidateId)}
    `));
    await page.pressKey('ArrowLeft');
    await waitFor('keyboard returned to original candidate', () => page.evaluate(`
      document.querySelector('.filmstrip-item.is-current')?.dataset.filmstripItem === ${JSON.stringify(focusedCandidateId)}
    `));

    await page.click('[data-compare-mode="slide"]');
    await waitFor('slide comparison mode', () => page.evaluate(`Boolean(document.querySelector('.slide-compare'))`));
    await page.setValue('.slide-range', '68', 'input');
    await waitFor('slide divider moved', () => page.evaluate(`
      getComputedStyle(document.querySelector('.slide-compare')).getPropertyValue('--split').trim() === '68'
    `));
    await page.click('[data-compare-mode="side"]');
    await waitFor('side-by-side comparison mode', () => page.evaluate(`Boolean(document.querySelector('.side-compare'))`));
    await page.click('[data-search-zoom="0.25"]');
    await waitFor('zoom readout updated', () => page.evaluate(`
      document.querySelector('[data-zoom-readout]')?.textContent.trim() === '125%'
    `));
    let transforms = await page.evaluate(`
      [...document.querySelectorAll('.side-compare [data-image-role]')].map((node) => node.style.transform)
    `);
    assert.equal(transforms.length, 2);
    assert.ok(transforms.every((value) => value.includes('scale(1.25)')));
    await page.click('[data-toggle-sync-zoom]');
    await waitFor('unsynchronized zoom applied only to candidate', () => page.evaluate(`(() => {
      const query = document.querySelector('.side-compare [data-image-role="query"]');
      const candidate = document.querySelector('.side-compare [data-image-role="candidate"]');
      return query?.style.transform === 'none' && candidate?.style.transform.includes('scale(1.25)');
    })()`));
    await page.click('[data-toggle-sync-zoom]');
    await waitFor('synchronized zoom restored', () => page.evaluate(`(() => {
      const transforms = [...document.querySelectorAll('.side-compare [data-image-role]')]
        .map((node) => node.style.transform);
      return transforms.length === 2 && transforms.every((value) => value.includes('scale(1.25)'));
    })()`));
    const transformBeforeDrag = await page.evaluate(`
      document.querySelector('.side-compare [data-image-role="candidate"]')?.style.transform || ''
    `);
    await page.drag('#search-compare-viewport', 30, 18);
    await waitFor('pan transform updated', () => page.evaluate(`
      (document.querySelector('.side-compare [data-image-role="candidate"]')?.style.transform || '')
        !== ${JSON.stringify(transformBeforeDrag)}
    `));
    await page.click('[data-search-zoom-reset]');
    await waitFor('zoom reset', () => page.evaluate(`(() => {
      const readout = document.querySelector('[data-zoom-readout]')?.textContent.trim() === '100%';
      const transforms = [...document.querySelectorAll('.side-compare [data-image-role]')]
        .map((node) => node.style.transform);
      return readout && transforms.length === 2 && transforms.every((value) => value.includes('translate(0px, 0px)'));
    })()`));
    await page.click('#toggle-review-panel');
    await waitFor('review panel collapsed', () => page.evaluate(`
      Boolean(document.querySelector('#search-workbench.is-panel-collapsed'))
    `));
    await page.click('#toggle-review-panel');
    await waitFor('review panel expanded', () => page.evaluate(`
      Boolean(document.querySelector('#search-workbench:not(.is-panel-collapsed)'))
    `));
    mark('search_compare_zoom_pan_sync_favorite_and_keyboard', {
      rawCosineSimilarity: rawSimilarity,
      slideDivider: 68,
      synchronizedZoom: true,
      unsynchronizedZoomDemonstrated: true,
      panDemonstrated: true,
      keyboardFavorite: true,
      keyboardCandidateNavigation: true,
      panelCollapse: true
    });

    const uncertainBeforeBulk = app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'uncertain'"
    ).get().count;
    await page.click('.filmstrip-select', { index: 0 });
    await waitFor('first bulk candidate selected', () => page.evaluate(`
      document.querySelectorAll('[data-select-candidate]:checked').length === 1
    `));
    await page.click('.filmstrip-select', { index: 1 });
    await waitFor('two bulk candidates selected', () => page.evaluate(`
      document.querySelectorAll('[data-select-candidate]:checked').length === 2
        && Boolean(document.querySelector('.bulk-actions'))
    `));
    await page.click('[data-bulk-decision="uncertain"]');
    await waitFor('bulk uncertain review stored', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'uncertain'"
    ).get().count >= uncertainBeforeBulk + 2);
    await waitFor('bulk review controls re-rendered', () => page.evaluate(`
      !document.querySelector('.bulk-actions')
        && document.querySelectorAll('[data-select-candidate]:checked').length === 0
        && !document.querySelector('#search-workbench[aria-busy="true"]')
    `));
    mark('search_batch_review', {
      selected: 2,
      decision: 'uncertain',
      storedRows: uncertainBeforeBulk + 2
    });
    mark('cross_time_search_real_worker_roundtrip', {
      candidates: await page.evaluate(`document.querySelectorAll('.filmstrip-item').length`),
      modelBoundary: 'engineering vectors only'
    });

    const excludedId = await page.evaluate(`
      document.querySelector('[data-search-decision="excluded"]')?.dataset.searchItem || null
    `);
    assert.ok(excludedId);
    const excludedBefore = app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'excluded'"
    ).get().count;
    await page.click('[data-search-decision="excluded"]');
    await waitFor('candidate excluded feedback', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'excluded'"
    ).get().count === excludedBefore + 1);
    await page.click(`[data-pick-candidate="${excludedId}"]`);
    await waitFor('excluded candidate selected for undo', () => page.evaluate(`
      document.querySelector('.filmstrip-item.is-current')?.dataset.filmstripItem
        === ${JSON.stringify(excludedId)}
    `));
    await page.evaluate(`document.querySelector('#search-compare-viewport')?.focus()`);
    await page.pressKey('z');
    await waitFor('keyboard undo cleared excluded decision', () => !app.db.prepare(
      'SELECT 1 AS present FROM search_feedback WHERE item_id = ? AND decision = ?'
    ).get(excludedId, 'excluded'));
    await page.click('[data-search-decision="excluded"]');
    await waitFor('excluded decision restored after undo test', () => Boolean(app.db.prepare(
      'SELECT 1 AS present FROM search_feedback WHERE item_id = ? AND decision = ?'
    ).get(excludedId, 'excluded')));
    const uncertainBeforeIndividual = app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'uncertain'"
    ).get().count;
    await page.click('[data-search-decision="uncertain"]');
    await waitFor('candidate uncertain feedback', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'uncertain'"
    ).get().count === uncertainBeforeIndividual + 1);
    await page.click('[data-search-confirm]');
    await waitFor('search confirm modal', () => page.evaluate(`Boolean(document.querySelector('#search-confirm-form'))`));
    const categoryA = app.db.prepare("SELECT * FROM categories WHERE name = '工程类别甲'").get();
    await page.setValue('#search-confirm-form [name="categoryId"]', categoryA.id);
    await page.fillText('#search-confirm-form [name="note"]', '人工确认同类轮廓并重分类历史证据');
    await page.click('#search-confirm-form button[type="submit"]');
    await waitFor('historical reclassification revision', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM revisions WHERE action = 'search_match_confirmed_and_reclassified'"
    ).get().count > 0);
    const confirmedRevision = app.db.prepare(
      "SELECT * FROM revisions WHERE action = 'search_match_confirmed_and_reclassified' ORDER BY id DESC"
    ).get();
    assert.ok(confirmedRevision.item_id);
    assert.equal(confirmedRevision.after_json.includes(categoryA.id), true);
    await waitFor('confirmed search feedback rendered', () => page.evaluate(`(() => {
      return !document.querySelector('#search-confirm-form')
        && Boolean(document.querySelector('#mark-no-match'));
    })()`));
    await waitFor('confirmed feedback stored before automatic next candidate', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'confirmed'"
    ).get().count === 1);
    await page.evaluate(`(() => {
      window.__reviewClickProbe = [];
      for (const type of ['pointerdown', 'pointerup', 'click']) {
        document.addEventListener(type, (event) => {
          window.__reviewClickProbe.push({
            type,
            target: event.target?.id || event.target?.className || event.target?.tagName || '',
            modal: Boolean(document.querySelector('#modal-root')?.firstElementChild)
          });
        }, true);
      }
      return true;
    })()`);
    await page.click('#mark-no-match');
    await waitFor('no match modal', () => page.evaluate(`Boolean(document.querySelector('#confirm-no-match'))`));
    await page.click('#confirm-no-match');
    await waitFor('human-reviewed no-match persisted', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM search_feedback WHERE decision = 'excluded_all'"
    ).get().count === 1);
    mark('search_human_feedback_and_retrospective_reclassification', {
      confirmed: true,
      excluded: true,
      uncertain: true,
      keyboardUndo: true,
      emptyTaskHumanConfirmed: true
    });

    const ordinaryItem = app.db.prepare(
      "SELECT * FROM items WHERE original_filename = 'engineering-single.png'"
    ).get();
    await page.click('a[data-nav="/archive"]');
    await waitFor('archive loaded', () => page.evaluate(`Boolean(document.querySelector('#archive-filter-form'))`));
    await page.evaluate(`location.hash = '#/archive?item=${encodeURIComponent(ordinaryItem.id)}'`);
    await waitFor('item evidence drawer', () => page.evaluate(`Boolean(document.querySelector('#item-review-form'))`));
    const categoryB = app.db.prepare("SELECT * FROM categories WHERE name = '工程类别乙'").get();
    await page.setValue('#item-review-form [name="state"]', 'human_confirmed');
    await page.setValue('#item-review-form [name="categoryId"]', categoryB.id);
    await page.fillText('#item-review-form [name="note"]', '人工纠错：改判为工程类别乙');
    await page.click('#item-review-form button[type="submit"]');
    await waitFor('manual review correction persisted', () => {
      const row = app.db.prepare('SELECT category_id, state FROM items WHERE id = ?').get(ordinaryItem.id);
      return row?.state === 'human_confirmed' && row.category_id === categoryB.id;
    });
    // A successful review re-renders the evidence drawer. Wait for that new
    // DOM before arming the next interaction; otherwise an automated pointer
    // can land on the detached button and the replacement drawer will save a
    // null box while still showing a success toast.
    await waitFor('review drawer re-rendered after correction', () => page.evaluate(`(() => {
      const note = document.querySelector('#item-review-form [name="note"]');
      const image = document.querySelector('#drawer-image');
      return Boolean(
        note?.value === '人工纠错：改判为工程类别乙'
        && image?.complete
        && image?.naturalWidth > 0
        && document.querySelector('#bbox-arm')
      );
    })()`));

    await page.click('#bbox-arm');
    // Use the rendered image's bounding box. The outer stage can be wider than
    // a portrait image and its extra background is not part of the archive
    // coordinate space.
    const imageInfo = await page.elementInfo('#drawer-image');
    const startX = imageInfo.x - imageInfo.width * 0.2;
    const startY = imageInfo.y - imageInfo.height * 0.2;
    const endX = imageInfo.x + imageInfo.width * 0.2;
    const endY = imageInfo.y + imageInfo.height * 0.2;
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX, y: startY, button: 'none' });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: endX, y: endY, button: 'left', buttons: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: endY, button: 'left', clickCount: 1 });
    await waitFor('manual bbox overlay drawn', () => page.evaluate(`(() => {
      const overlay = document.querySelector('#bbox-overlay');
      if (!overlay || overlay.classList.contains('hidden')) return false;
      return parseFloat(overlay.style.width) > 0 && parseFloat(overlay.style.height) > 0;
    })()`));
    await page.click('#bbox-save');
    await waitFor('manual bbox persisted', () => {
      const bbox = app.db.prepare('SELECT bbox_json FROM items WHERE id = ?').get(ordinaryItem.id)?.bbox_json;
      return bbox && JSON.parse(bbox).length === 4;
    });
    await waitFor('drawer re-rendered after bbox save', () => page.evaluate(`(() => {
      const save = document.querySelector('#bbox-save');
      return Boolean(save && !save.disabled && document.querySelector('#perspective-open'));
    })()`));

    await page.click('#perspective-open');
    await waitFor('perspective modal ready', () => page.evaluate(`(() => {
      const button = document.querySelector('#perspective-apply');
      return button && !button.disabled;
    })()`), { timeout: 20000 });
    await page.click('#perspective-apply');
    await waitFor('perspective derivative stored', () => {
      const row = app.db.prepare('SELECT corrected_path, corrected_sha256 FROM items WHERE id = ?').get(ordinaryItem.id);
      return row?.corrected_path && /^[a-f0-9]{64}$/.test(row.corrected_sha256 || '');
    }, { timeout: 30000 });
    await waitFor('corrected image re-embedded once', () => app.db.prepare(`
      SELECT COUNT(*) AS count FROM jobs
      WHERE item_id = ? AND kind = 'embed_item' AND status = 'completed'
    `).get(ordinaryItem.id).count >= 2, { timeout: 30000 });
    mark('manual_review_bbox_and_perspective_correction', {
      originalStillStored: Boolean(app.db.prepare('SELECT image_path FROM items WHERE id = ?').get(ordinaryItem.id).image_path)
    });

    await page.click('#item-withdraw');
    await waitFor('withdraw persisted', () => Boolean(app.db.prepare(
      'SELECT withdrawn_at FROM items WHERE id = ?'
    ).get(ordinaryItem.id).withdrawn_at));
    await page.click('#item-restore');
    await waitFor('restore persisted', () => !app.db.prepare(
      'SELECT withdrawn_at FROM items WHERE id = ?'
    ).get(ordinaryItem.id).withdrawn_at);
    await waitFor('restored drawer re-rendered', () => page.evaluate(`(() => {
      const button = document.querySelector('#item-withdraw');
      return Boolean(button && !button.disabled);
    })()`));
    const revisionsBeforeRevert = app.db.prepare('SELECT COUNT(*) AS count FROM revisions WHERE item_id = ?').get(ordinaryItem.id).count;
    await page.click('[data-revert-revision]');
    await waitFor('revision appended by revert', () => app.db.prepare(
      'SELECT COUNT(*) AS count FROM revisions WHERE item_id = ?'
    ).get(ordinaryItem.id).count > revisionsBeforeRevert);
    await waitFor('reverted drawer re-rendered', () => page.evaluate(`(() => {
      const button = document.querySelector('#item-restore');
      return Boolean(button && !button.disabled);
    })()`));
    await page.click('#item-restore');
    await waitFor('item active after revert cleanup', () => !app.db.prepare(
      'SELECT withdrawn_at FROM items WHERE id = ?'
    ).get(ordinaryItem.id).withdrawn_at);
    mark('withdraw_restore_and_revision_revert', {
      adjacentRevisionCompared: true,
      originalAndHistoryRetained: true
    });

    await page.click('[data-drawer-close]');
    await page.click('a[data-nav="/team"]');
    await waitFor('team export controls', () => page.evaluate(`Boolean(document.querySelector('a[href$="export.csv"]'))`));
    await page.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: tempDownloads });
    await page.click('a[href$="export.csv"]');
    await page.click('a[href$="export.pdf"]');
    await waitFor('CSV and PDF browser downloads', () => {
      const files = fs.readdirSync(tempDownloads);
      return files.some((file) => file.endsWith('.csv')) && files.some((file) => file.endsWith('.pdf'));
    }, { timeout: 20000 });
    const csvFile = fs.readdirSync(tempDownloads).find((file) => file.endsWith('.csv'));
    const pdfFile = fs.readdirSync(tempDownloads).find((file) => file.endsWith('.pdf'));
    const csvText = fs.readFileSync(path.join(tempDownloads, csvFile), 'utf8');
    const pdfBytes = fs.readFileSync(path.join(tempDownloads, pdfFile));
    assert.ok(csvText.includes(ordinaryItem.id));
    assert.equal(pdfBytes.subarray(0, 8).toString('ascii'), '%PDF-1.4');
    report.artifacts.downloads = {
      csv: { bytes: Buffer.byteLength(csvText), traceableItemIdPresent: true },
      pdf: { bytes: pdfBytes.length, signature: '%PDF-1.4' }
    };
    mark('traceable_csv_and_pdf_browser_downloads');

    // Empty and explicit controls that are part of the real user path.
    await page.click('[data-open-worker]');
    await waitFor('worker guide modal', () => page.evaluate(`Boolean(document.querySelector('[data-modal-close]'))`));
    await page.click('.modal [data-modal-close]');
    await page.click('[data-edit-batch]');
    await waitFor('batch edit modal', () => page.evaluate(`Boolean(document.querySelector('#batch-edit-form'))`));
    await page.fillText('#batch-edit-form [name="note"]', '浏览器交互测试修订工作量');
    await page.click('#batch-edit-form button[type="submit"]');
    await waitFor('batch edit persisted', () => app.db.prepare(
      "SELECT COUNT(*) AS count FROM revisions WHERE action = 'batch_updated'"
    ).get().count > 0);
    await waitFor('team page re-rendered after batch edit', () => page.evaluate(`
      Boolean(document.querySelector('#reindex-button') && !document.querySelector('#batch-edit-form'))
    `));
    const reindexBefore = app.db.prepare(`
      SELECT COUNT(*) AS count FROM jobs
      WHERE item_id = ? AND kind = 'embed_item'
    `).get(ordinaryItem.id).count;
    // Simulate a missing cache row so the operator-facing "backfill" control
    // has real work to dispatch. The vector itself is recomputed by the
    // running engineering worker after the browser click.
    app.db.prepare(`
      DELETE FROM embeddings WHERE item_id = ? AND model = 'test-dinov2'
    `).run(ordinaryItem.id);
    await page.click('#reindex-button');
    await waitFor('missing embedding recreated by reindex worker', () => {
      const embedding = app.db.prepare(`
        SELECT 1 AS present FROM embeddings
        WHERE item_id = ? AND model = 'test-dinov2'
      `).get(ordinaryItem.id);
      const jobs = app.db.prepare(`
        SELECT COUNT(*) AS count FROM jobs
        WHERE item_id = ? AND kind = 'embed_item'
      `).get(ordinaryItem.id).count;
      return Boolean(embedding) && jobs > reindexBefore;
    });
    mark('worker_guide_batch_effort_edit_and_reindex_buttons', {
      backfilledOneMissingEngineeringEmbedding: true
    });

    await page.evaluate(`(() => {
      window.__languageProbe = { pointerdown: [], pointerup: [], click: [], hashBefore: location.hash };
      for (const type of ['pointerdown', 'pointerup', 'click']) {
        document.addEventListener(type, (event) => {
          const target = event.target.closest?.('[data-action="lang-toggle"]');
          if (target) {
            window.__languageProbe[type].push({
              lang: document.documentElement.lang,
              pointerType: event.pointerType || null,
              defaultPrevented: event.defaultPrevented
            });
          }
        }, true);
      }
      return true;
    })()`);
    await page.click('[data-action="lang-toggle"]');
    await waitFor('English language switch', () => page.evaluate(`document.documentElement.lang === 'en'`));
    await page.click('[data-action="lang-toggle"]');
    await waitFor('Chinese language switch', () => page.evaluate(`document.documentElement.lang === 'zh-CN'`));
    report.artifacts.languageProbe = await page.evaluate(`({
      ...window.__languageProbe,
      langAfter: document.documentElement.lang
    })`);
    mark('zh_en_switch');

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 1, mobile: true
    });
    for (const route of ['capture', 'search', 'archive', 'analysis', 'team', 'report']) {
      await page.evaluate(`location.hash = '#/${route}'`);
      await waitFor(`mobile ${route} rendered`, () => page.evaluate(`
        location.hash === '#/${route}' && Boolean(document.querySelector('#app main'))
      `), { timeout: 20000 });
      await sleep(250);
      const metrics = await page.evaluate(`({
        route: ${JSON.stringify(route)},
        innerWidth,
        documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        clientWidth: document.documentElement.clientWidth
      })`);
      report.responsive.push(metrics);
      assert.ok(
        metrics.documentWidth <= metrics.clientWidth + 1,
        `horizontal overflow on ${route}: document=${metrics.documentWidth}, viewport=${metrics.clientWidth}`
      );
    }
    report.artifacts.mobileScreenshot = path.join(reportDir, 'mobile-team.png');
    await page.evaluate(`location.hash = '#/team'`);
    await waitFor('mobile team screenshot route', () => page.evaluate(`location.hash === '#/team' && Boolean(document.querySelector('.team-grid'))`));
    await waitFor('transient mobile toasts dismissed before screenshot', () => page.evaluate(`
      document.querySelector('#toast-root')?.childElementCount === 0
    `), { timeout: 12000 });
    await page.screenshot(report.artifacts.mobileScreenshot);
    mark('mobile_390px_layout_without_horizontal_overflow', { routes: report.responsive.map((row) => row.route) });
    await page.send('Emulation.clearDeviceMetricsOverride');

    // Render the exact shipped sampling mat SVG in a real browser and retain the
    // generated engineering fixture. Both are explicitly not field photographs.
    matPage = await newPage(chrome.port, 'about:blank');
    await matPage.send('Emulation.setDeviceMetricsOverride', {
      width: 1040, height: 1040, deviceScaleFactor: 1, mobile: false
    });
    await matPage.send('Page.navigate', { url: `${base}/` });
    await waitFor('same-origin page for sampling mat render', () => matPage.evaluate(`document.readyState === 'complete'`));
    await matPage.evaluate(`(() => {
      document.head.innerHTML = '<style>html,body{margin:0;background:#fff}img{display:block;width:1000px;height:1000px;margin:20px}</style>';
      document.body.innerHTML = '<img id="mat" src="/sampling-mat.svg" alt="Official TideTrace sampling mat">';
      return true;
    })()`);
    await waitFor('sampling mat image rendered', () => matPage.evaluate(`
      document.querySelector('#mat')?.complete && document.querySelector('#mat')?.naturalWidth > 0
    `));
    report.artifacts.samplingMatRendered = path.join(reportDir, 'sampling-mat-rendered.png');
    await matPage.screenshot(report.artifacts.samplingMatRendered, { x: 20, y: 20, width: 1000, height: 1000 });
    const matBytes = fs.readFileSync(report.artifacts.samplingMatRendered);

    await page.evaluate(`location.hash = '#/home'`);
    await waitFor('main page for vision module evaluation', () => page.evaluate(`Boolean(document.querySelector('#app main'))`));
    const visionBase64 = {
      officialMat: matBytes.toString('base64'),
      perspectiveGrid: gridBuffer.toString('base64')
    };
    const visionEvidence = await page.evaluate(`(async () => {
      const decode = (value) => {
        const binary = atob(value);
        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        return new Blob([bytes], { type: 'image/png' });
      };
      const vision = await import('/js/vision.js');
      const inspect = async (blob) => {
        const detection = await vision.detectGridSheet(blob);
        const plan = await vision.planGridCapture(blob, detection.corners, detection);
        return {
          detection,
          rectified: plan.rectified,
          cells: plan.cells.map((cell) => ({
            slot: cell.slot,
            row: cell.row,
            column: cell.column,
            status: cell.status,
            occupied: cell.occupied,
            polygon: cell.polygon,
            bbox: cell.bbox,
            rectifiedRect: cell.rectifiedRect,
            quality: cell.quality
          }))
        };
      };
      return {
        officialMat: await inspect(decode(${JSON.stringify(visionBase64.officialMat)})),
        perspectiveGrid: await inspect(decode(${JSON.stringify(visionBase64.perspectiveGrid)}))
      };
    })()`);
    assert.equal(visionEvidence.officialMat.detection.detected, true);
    assert.equal(visionEvidence.officialMat.detection.markerCount, 4);
    assert.equal(visionEvidence.officialMat.cells.length, 9);
    assert.equal(visionEvidence.perspectiveGrid.detection.detected, true);
    assert.equal(visionEvidence.perspectiveGrid.cells.length, 9);
    assert.deepEqual(
      visionEvidence.perspectiveGrid.cells.filter((cell) => cell.status === 'empty').map((cell) => cell.slot),
      [3, 9]
    );
    const abnormalCells = visionEvidence.perspectiveGrid.cells.filter((cell) => cell.status === 'abnormal');
    assert.ok(abnormalCells.length >= 1, 'fixture must surface engineering quality warnings');
    assert.ok(
      abnormalCells.every((cell) => cell.occupied && (cell.quality.warnings || []).length > 0),
      'abnormal cells must carry an explicit quality warning'
    );
    report.artifacts.visionEvidence = path.join(reportDir, 'grid-vision-evidence.json');
    fs.writeFileSync(report.artifacts.visionEvidence, JSON.stringify({
      scopeNote: report.limitation,
      officialMatSvg: { sha256: sha256(fs.readFileSync(path.join(PUBLIC_DIR, 'sampling-mat.svg'))), renderedBytes: matBytes.length },
      perspectiveFixture: report.artifacts.fixtures.perspectiveGrid,
      ...visionEvidence
    }, null, 2) + '\n');
    mark('shipped_sampling_mat_and_perspective_grid_detection_evidence', {
      markerCount: visionEvidence.officialMat.detection.markerCount,
      perspectiveEmptySlots: [3, 9],
      abnormalSlots: abnormalCells.map((cell) => cell.slot),
      evidenceKind: 'engineering_render_not_field_sample'
    });

    // Screenshot the product from a clean, authenticated tab. The long-lived
    // interaction tab has exercised IndexedDB, downloads, offline mode and
    // several modal workflows; Chromium occasionally stops returning
    // captureScreenshot on that compositor state. A fresh tab preserves the
    // same origin cookies/localStorage while isolating visual evidence.
    interactivePageDiagnostics = summarizeDiagnostics(page);
    const completedInteractionPage = page;
    page = await newPage(chrome.port, 'about:blank');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false
    });
    await page.send('Page.navigate', { url: `${base}/#/home` });
    await waitFor('fresh evidence tab authenticated', () => page.evaluate(`
      Boolean(document.querySelector('.home-hero'))
        && Boolean(document.querySelector('.sidebar'))
    `), { timeout: 30000 });
    await completedInteractionPage.close();

    const primaryRoutes = [
      ['home', '.home-hero'],
      ['capture', '#capture-files'],
      ['search', '#search-file'],
      ['archive', '#archive-filter-form'],
      ['analysis', '.analysis-grid'],
      ['review', '.review-queue-section'],
      ['team', '.team-grid'],
      ['settings', '.settings-grid']
    ];
    report.artifacts.pageScreenshots = {};
    for (const [route, selector] of primaryRoutes) {
      const hash = route === 'search' && completedSearchJobId
        ? `#/search?jobId=${encodeURIComponent(completedSearchJobId)}`
        : `#/${route}`;
      await page.evaluate(`location.hash = ${JSON.stringify(hash)}`);
      await waitFor(`primary page ${route}`, () => page.evaluate(`
        location.hash === ${JSON.stringify(hash)} && Boolean(document.querySelector(${JSON.stringify(selector)}))
      `), { timeout: 20000 });
      await sleep(250);
      const file = path.join(reportDir, `page-${route}-1440x900.png`);
      const bytes = await page.screenshot(file);
      const metrics = await page.evaluate(`({
        scrollWidth: document.documentElement.scrollWidth,
        scrollHeight: document.documentElement.scrollHeight,
        clientWidth: document.documentElement.clientWidth,
        clientHeight: document.documentElement.clientHeight
      })`);
      report.artifacts.pageScreenshots[route] = {
        file: path.relative(reportDir, file),
        bytes,
        viewport: '1440x900',
        ...metrics
      };
    }
    mark('primary_pages_browser_screenshots', {
      routes: primaryRoutes.map(([route]) => route),
      viewport: '1440x900'
    });

    await page.click('[data-action="toggle-sidebar"]');
    await waitFor('sidebar collapsed', () => page.evaluate(`document.body.classList.contains('sidebar-collapsed')`));
    await sleep(300);
    assert.equal(
      await page.evaluate(`document.querySelector('[data-action="toggle-sidebar"]')?.getAttribute('aria-expanded')`),
      'false'
    );
    await page.click('[data-action="toggle-sidebar"]');
    await waitFor('sidebar expanded again', () => page.evaluate(`!document.body.classList.contains('sidebar-collapsed')`));
    await sleep(300);
    assert.equal(
      await page.evaluate(`document.querySelector('[data-action="toggle-sidebar"]')?.getAttribute('aria-expanded')`),
      'true'
    );
    await page.click('[data-action="focus-mode"]');
    await waitFor('focus mode enabled', () => page.evaluate(`document.body.classList.contains('focus-mode')`));
    await sleep(300);
    await page.click('[data-action="focus-mode"]');
    await waitFor('focus mode disabled', () => page.evaluate(`!document.body.classList.contains('focus-mode')`));
    await sleep(300);
    mark('sidebar_collapse_and_focus_mode', { collapsed: true, restored: true, focusModeRoundTrip: true });

    for (const theme of ['light', 'dark', 'system']) {
      await page.click(`[data-set-theme="${theme}"]`);
      await waitFor(`theme ${theme} applied`, () => page.evaluate(`
        document.documentElement.dataset.themePreference === ${JSON.stringify(theme)}
          && Boolean(document.querySelector('[data-set-theme="${theme}"].active'))
      `));
    }
    await page.click('[data-set-theme="dark"]');
    await waitFor('dark theme applied for screenshot', () => page.evaluate(`
      document.documentElement.dataset.theme === 'dark'
        && Boolean(document.querySelector('[data-set-theme="dark"].active'))
    `));
    await page.evaluate(`location.hash = ${JSON.stringify(`#/search?jobId=${encodeURIComponent(completedSearchJobId)}`)}`);
    await waitFor('search page in dark theme', () => page.evaluate(`
      document.documentElement.dataset.theme === 'dark'
        && Boolean(document.querySelector('#search-file'))
        && Boolean(document.querySelector('#search-workbench'))
    `));
    report.artifacts.darkSearchScreenshot = path.join(reportDir, 'search-dark-1440x900.png');
    await page.screenshot(report.artifacts.darkSearchScreenshot);
    await page.evaluate(`location.hash = '#/settings'`);
    await waitFor('settings page after dark screenshot', () => page.evaluate(`
      Boolean(document.querySelector('.settings-grid'))
    `));
    await page.click('[data-set-theme="system"]');
    await waitFor('system theme preference restored', () => page.evaluate(`
      document.documentElement.dataset.themePreference === 'system'
        && Boolean(document.querySelector('[data-set-theme="system"].active'))
    `));
    mark('light_dark_and_system_theme_controls', {
      darkScreenshot: path.basename(report.artifacts.darkSearchScreenshot),
      systemPreferenceRestored: true
    });

    const viewportMatrix = [
      { width: 1366, height: 768, deviceScaleFactor: 1, label: '1366x768-100' },
      { width: 1920, height: 1080, deviceScaleFactor: 1.25, label: '1920x1080-125' },
      { width: 2560, height: 1440, deviceScaleFactor: 1.5, label: '2560x1440-150' }
    ];
    report.artifacts.viewportScreenshots = {};
    for (const viewport of viewportMatrix) {
      await page.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: viewport.deviceScaleFactor,
        mobile: false
      });
      for (const [route, selector] of primaryRoutes) {
        await page.evaluate(`location.hash = '#/${route}'`);
        await waitFor(`${viewport.label} ${route}`, () => page.evaluate(`
          location.hash === '#/${route}' && Boolean(document.querySelector(${JSON.stringify(selector)}))
        `), { timeout: 20000 });
        await sleep(80);
        const metrics = await page.evaluate(`({
          route: ${JSON.stringify(route)},
          viewportWidth: innerWidth,
          viewportHeight: innerHeight,
          clientWidth: document.documentElement.clientWidth,
          documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
          devicePixelRatio
        })`);
        const normalized = {
          label: viewport.label,
          requestedWidth: viewport.width,
          requestedHeight: viewport.height,
          requestedScale: viewport.deviceScaleFactor,
          ...metrics
        };
        report.viewportMatrix.push(normalized);
        assert.ok(
          normalized.documentWidth <= normalized.clientWidth + 1,
          `horizontal overflow at ${viewport.label} on ${route}: document=${normalized.documentWidth}, viewport=${normalized.clientWidth}`
        );
      }
      await page.evaluate(`location.hash = '#/search'`);
      await waitFor(`${viewport.label} search screenshot`, () => page.evaluate(`
        Boolean(document.querySelector('#search-file')) && Boolean(document.querySelector('#search-workbench'))
      `));
      const file = path.join(reportDir, `search-${viewport.label}.png`);
      const bytes = await page.screenshot(file);
      report.artifacts.viewportScreenshots[viewport.label] = {
        file: path.relative(reportDir, file),
        bytes
      };
    }
    assert.equal(report.viewportMatrix.length, primaryRoutes.length * viewportMatrix.length);
    mark('desktop_viewport_and_browser_scale_matrix', {
      combinations: viewportMatrix.map((viewport) => viewport.label),
      routeChecks: report.viewportMatrix.length,
      boundary: 'Linux Chromium CSS viewport/device-scale emulation; not Windows DPI acceptance'
    });

    await page.send('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, deviceScaleFactor: 1, mobile: false
    });
    await page.click('[data-action="logout"]');
    await waitFor('logout returns to landing', () => page.evaluate(`Boolean(document.querySelector('.landing-hero'))`));
    mark('logout');

    report.browserDiagnostics = {
      page: summarizeDiagnostics(page),
      interactionPage: interactivePageDiagnostics,
      samplingMatPage: summarizeDiagnostics(matPage)
    };
    for (const [label, diagnostics] of Object.entries(report.browserDiagnostics)) {
      assert.equal(
        diagnostics.api5xx.length,
        0,
        `${label} observed API 5xx responses: ${JSON.stringify(diagnostics.api5xx)}`
      );
      assert.equal(
        diagnostics.consoleErrors.length,
        0,
        `${label} emitted browser console errors: ${JSON.stringify(diagnostics.consoleErrors)}`
      );
      assert.equal(
        diagnostics.exceptions.length,
        0,
        `${label} emitted uncaught browser exceptions: ${JSON.stringify(diagnostics.exceptions)}`
      );
    }
    mark('browser_network_console_and_exception_cleanliness', {
      api5xx: 0,
      consoleErrors: 0,
      uncaughtExceptions: 0
    });
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.error = { message: error.message, stack: String(error.stack || '') };
    report.browserDiagnostics = {
      page: summarizeDiagnostics(page),
      interactionPage: interactivePageDiagnostics,
      samplingMatPage: summarizeDiagnostics(matPage)
    };
    report.failureState = await page?.evaluate(`(async () => {
      const form = document.querySelector('#batch-form');
      return {
        hash: location.hash,
        online: navigator.onLine,
        formPresent: Boolean(form),
        formValid: form ? form.checkValidity() : null,
        invalidFields: form
          ? [...form.elements].filter((field) => field.willValidate && !field.checkValidity()).map((field) => ({
              name: field.name,
              value: field.value,
              message: field.validationMessage
            }))
          : [],
        toast: document.querySelector('#toast-root')?.textContent?.trim() || '',
        capturedToasts: window.__tidetraceGridProbe?.toasts || [],
        gridProbe: window.__tidetraceGridProbe || null,
        navigationProbe: window.__navigationProbe || null,
        languageProbe: window.__languageProbe || null,
        reviewClickProbe: window.__reviewClickProbe || null,
        searchSubmitProbe: window.__searchSubmitProbe || null,
        bboxState: {
          stageRect: (() => {
            const rect = document.querySelector('#bbox-stage')?.getBoundingClientRect();
            return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
          })(),
          wrapRect: (() => {
            const rect = document.querySelector('#bbox-wrap')?.getBoundingClientRect();
            return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
          })(),
          imageRect: (() => {
            const rect = document.querySelector('#drawer-image')?.getBoundingClientRect();
            return rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
          })(),
          overlay: (() => {
            const overlay = document.querySelector('#bbox-overlay');
            return overlay ? {
              hidden: overlay.classList.contains('hidden'),
              left: overlay.style.left,
              top: overlay.style.top,
              width: overlay.style.width,
              height: overlay.style.height
            } : null;
          })()
        },
        serviceWorker: {
          controller: Boolean(navigator.serviceWorker?.controller),
          registrations: navigator.serviceWorker
            ? await navigator.serviceWorker.getRegistrations().then((items) => items.map((item) => ({
                scope: item.scope,
                installing: item.installing?.state || null,
                waiting: item.waiting?.state || null,
                active: item.active?.state || null
              })))
            : [],
          caches: await caches.keys()
        },
        bodyText: document.body.innerText.slice(0, 3000)
      };
    })()`).catch(() => null);
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    if (worker.state.error) report.engineeringWorkerError = worker.state.error.message;
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    writeEvidenceChecksums(reportDir);
    await page?.close().catch(() => {});
    await matPage?.close().catch(() => {});
    await worker.close().catch(() => {});
    await app.close().catch(() => {});
    if (chrome.child && chrome.child.exitCode == null) chrome.child.kill('SIGTERM');
    for (const directory of [tempData, tempDownloads, chrome.userDataDir]) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of directories created by this test only.
      }
    }
    console.log(JSON.stringify({
      status: report.status,
      report: reportPath,
      steps: report.steps.length,
      responsiveRoutes: report.responsive.length,
      error: report.error?.message || null
    }));
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
