#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function argValue(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function walkFiles(root, current = root) {
  if (!fs.existsSync(current)) return [];
  const files = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(root, full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

export function createBackup({ dataDir, outputRoot }) {
  const sourceDb = path.join(dataDir, 'tidetrace.sqlite');
  if (!fs.existsSync(sourceDb)) throw new Error(`Database not found: ${sourceDb}`);
  fs.mkdirSync(outputRoot, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const backupDir = path.join(outputRoot, `tidetrace-backup-${stamp}`);
  if (fs.existsSync(backupDir)) throw new Error(`Backup target already exists: ${backupDir}`);
  fs.mkdirSync(backupDir, { recursive: false });

  const db = new DatabaseSync(sourceDb);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  const snapshotDb = path.join(backupDir, 'database.sqlite');
  const quoted = snapshotDb.replaceAll("'", "''");
  db.exec(`VACUUM INTO '${quoted}'`);
  db.close();

  for (const folder of ['uploads', 'queries']) {
    const source = path.join(dataDir, folder);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(backupDir, folder), { recursive: true, preserveTimestamps: true });
  }

  const manifest = {
    format: 'tidetrace-backup-v1',
    createdAt: new Date().toISOString(),
    sourceDataDir: dataDir,
    files: []
  };
  for (const file of walkFiles(backupDir)) {
    if (path.basename(file) === 'manifest.json') continue;
    const relative = path.relative(backupDir, file).split(path.sep).join('/');
    manifest.files.push({
      path: relative,
      bytes: fs.statSync(file).size,
      sha256: sha256File(file)
    });
  }
  fs.writeFileSync(path.join(backupDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { backupDir, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir = path.resolve(argValue('data-dir', process.env.TIDETRACE_DATA_DIR || path.join(ROOT_DIR, 'data')));
  const outputRoot = path.resolve(argValue('output', path.join(ROOT_DIR, 'backups')));
  const result = createBackup({ dataDir, outputRoot });
  console.log(`Backup created: ${result.backupDir}`);
  console.log(`Files: ${result.manifest.files.length}`);
}

