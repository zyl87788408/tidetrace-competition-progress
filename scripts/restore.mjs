#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function argValue(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function verifyBackup(backupDir) {
  const manifestPath = path.join(backupDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error('manifest.json is missing');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.format !== 'tidetrace-backup-v1') throw new Error(`Unsupported backup format: ${manifest.format}`);
  const errors = [];
  for (const entry of manifest.files) {
    const filePath = path.resolve(backupDir, entry.path);
    const base = path.resolve(backupDir);
    if (!filePath.startsWith(`${base}${path.sep}`)) {
      errors.push(`Unsafe path in manifest: ${entry.path}`);
      continue;
    }
    if (!fs.existsSync(filePath)) {
      errors.push(`Missing file: ${entry.path}`);
      continue;
    }
    const bytes = fs.statSync(filePath).size;
    if (bytes !== entry.bytes) errors.push(`Size mismatch: ${entry.path}`);
    if (sha256File(filePath) !== entry.sha256) errors.push(`SHA-256 mismatch: ${entry.path}`);
  }
  if (errors.length) throw new Error(`Backup verification failed:\n${errors.join('\n')}`);
  return manifest;
}

export function restoreBackup({ backupDir, targetDir }) {
  const manifest = verifyBackup(backupDir);
  if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
    throw new Error(`Restore target must be absent or empty: ${targetDir}`);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  fs.copyFileSync(path.join(backupDir, 'database.sqlite'), path.join(targetDir, 'tidetrace.sqlite'));
  for (const folder of ['uploads', 'queries']) {
    const source = path.join(backupDir, folder);
    if (fs.existsSync(source)) fs.cpSync(source, path.join(targetDir, folder), { recursive: true, preserveTimestamps: true });
  }
  fs.writeFileSync(
    path.join(targetDir, 'restore-manifest.json'),
    `${JSON.stringify({ restoredAt: new Date().toISOString(), backupCreatedAt: manifest.createdAt, files: manifest.files.length }, null, 2)}\n`
  );
  return { targetDir, files: manifest.files.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const backupDir = argValue('backup');
  const targetDir = path.resolve(argValue('target', path.join(ROOT_DIR, 'data-restored')));
  if (!backupDir) throw new Error('Usage: node scripts/restore.mjs --backup <backup-dir> --target <empty-target-dir>');
  const result = restoreBackup({ backupDir: path.resolve(backupDir), targetDir });
  console.log(`Backup verified and restored to: ${result.targetDir}`);
  console.log(`Files: ${result.files}`);
  console.log('Start the server with TIDETRACE_DATA_DIR pointing at the restored directory.');
}

