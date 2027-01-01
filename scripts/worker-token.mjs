#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.mjs';
import { createWorkerToken } from '../src/auth.mjs';
import { ensureDir } from '../src/util.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function argValue(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

const dataDir = path.resolve(argValue('data-dir', process.env.TIDETRACE_DATA_DIR || path.join(ROOT_DIR, 'data')));
const name = argValue('name', 'Windows 视觉计算端');
const model = argValue('model', process.env.TIDETRACE_MODEL || 'dinov2-small-onnx');
const serverUrl = argValue('server-url', 'http://127.0.0.1:8787');
const rotate = process.argv.includes('--rotate');
ensureDir(dataDir);
const db = openDatabase(dataDir);
const admin = db.prepare('SELECT id FROM users ORDER BY created_at LIMIT 1').get();
const worker = createWorkerToken(db, { name, createdBy: admin?.id || null });
if (rotate) {
  db.prepare('UPDATE worker_tokens SET revoked_at = ? WHERE id != ? AND revoked_at IS NULL').run(new Date().toISOString(), worker.id);
}
db.close();
const configPath = path.join(dataDir, 'worker-config.json');
fs.writeFileSync(configPath, `${JSON.stringify({ serverUrl, workerName: name, token: worker.token, model, modelDir: './models' }, null, 2)}\n`, { mode: 0o600 });
console.log(`Worker token created and written to ${configPath}`);
console.log(rotate ? 'Previous worker tokens were revoked.' : 'Previous worker tokens remain active.');

