#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase, transaction } from '../src/db.mjs';
import { createUser, createProject, createWorkerToken, authenticateUser } from '../src/auth.mjs';
import { ensureDir, sha256Text } from '../src/util.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function argValue(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function randomPassword() {
  return `${crypto.randomBytes(12).toString('base64url')}aA1!`;
}

function writePrivateJson(filePath, value) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
}

const dataDir = path.resolve(argValue('data-dir', process.env.TIDETRACE_DATA_DIR || path.join(ROOT_DIR, 'data')));
const username = (argValue('admin-user', process.env.TIDETRACE_ADMIN_USER || 'admin')).toLowerCase();
const suppliedPassword = argValue('admin-password', process.env.TIDETRACE_ADMIN_PASSWORD || null);
const projectName = argValue('project-name', process.env.TIDETRACE_PROJECT_NAME || 'TideTrace 环境调查');
const workerName = argValue('worker-name', process.env.TIDETRACE_WORKER_NAME || 'Windows 视觉计算端');
const workerConfigPath = path.join(dataDir, 'worker-config.json');
const bootstrapPath = path.join(dataDir, 'bootstrap.json');

ensureDir(dataDir);
const db = openDatabase(dataDir);
let bootstrap = fs.existsSync(bootstrapPath) ? JSON.parse(fs.readFileSync(bootstrapPath, 'utf8')) : null;
let password = suppliedPassword || bootstrap?.admin?.password || randomPassword();
let user = db.prepare('SELECT id, username, display_name, created_at FROM users WHERE username = ?').get(username);

if (!user) {
  user = transaction(db, () => createUser(db, {
    username,
    displayName: argValue('admin-name', 'TideTrace Admin'),
    password
  }));
} else {
  try {
    authenticateUser(db, username, password);
  } catch {
    if (!suppliedPassword && !bootstrap?.admin?.password) {
      throw new Error('Admin already exists. Supply --admin-password for the existing account.');
    }
    if (bootstrap?.admin?.password === password) throw new Error('Stored bootstrap password no longer matches the existing account.');
    throw new Error('Existing admin password does not match the supplied value.');
  }
}

let projectId = bootstrap?.project?.id || argValue('project-id', null);
if (!projectId) {
  const existing = db.prepare(`
    SELECT p.* FROM projects p JOIN project_members pm ON pm.project_id = p.id
    WHERE pm.user_id = ? ORDER BY p.created_at LIMIT 1
  `).get(user.id);
  if (existing) {
    projectId = existing.id;
  } else {
    const project = createProject(db, user.id, {
      name: projectName,
      description: '可追溯的海岸与河流环境调查数字档案。'
    });
    projectId = project.id;
  }
}
const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
if (!project) throw new Error(`Project ${projectId} does not exist`);

let workerConfig = fs.existsSync(workerConfigPath) ? JSON.parse(fs.readFileSync(workerConfigPath, 'utf8')) : null;
if (!workerConfig?.token) {
  const worker = createWorkerToken(db, { name: workerName, createdBy: user.id });
  workerConfig = {
    serverUrl: 'http://127.0.0.1:8787',
    workerName,
    token: worker.token,
    model: process.env.TIDETRACE_MODEL || 'dinov2-small-onnx',
    modelDir: './models'
  };
  writePrivateJson(workerConfigPath, workerConfig);
}

bootstrap = {
  createdAt: bootstrap?.createdAt || new Date().toISOString(),
  admin: { username: user.username, password, userId: user.id },
  project: { id: project.id, name: project.name },
  paths: {
    bootstrap: 'data/bootstrap.json (private, gitignored)',
    workerConfig: 'data/worker-config.json (contains worker token, private, gitignored)'
  }
};
writePrivateJson(bootstrapPath, bootstrap);
db.close();

console.log('TideTrace setup complete.');
console.log(`Project: ${project.name} (${project.id})`);
console.log(`Admin user: ${user.username}`);
console.log('Credentials and worker token were written to private files under data/.');
console.log('No secret values are printed to stdout.');

