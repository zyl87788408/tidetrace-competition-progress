import { nowIso, randomToken, sha256Text, uid, hashPassword, verifyPassword, HttpError, normalizeText, safeEqualText } from './util.mjs';

export const ROLES = ['recorder', 'reviewer', 'admin'];
const ROLE_RANK = { recorder: 1, reviewer: 2, admin: 3 };

export function createUser(db, { username, displayName, password }) {
  const cleanUsername = normalizeText(username, 40).toLowerCase();
  if (!/^[a-z0-9_.-]{3,32}$/.test(cleanUsername)) {
    throw new HttpError(400, 'invalid_username', 'Username must use 3–32 lowercase letters, digits, dot, dash or underscore');
  }
  const cleanDisplayName = normalizeText(displayName || cleanUsername, 80);
  const id = uid('usr_');
  const createdAt = nowIso();
  try {
    db.prepare(`
      INSERT INTO users(id, username, display_name, password_hash, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, cleanUsername, cleanDisplayName, hashPassword(password), createdAt);
  } catch (error) {
    if (String(error.message).includes('UNIQUE')) {
      throw new HttpError(409, 'username_exists', 'Username already exists');
    }
    throw error;
  }
  return db.prepare('SELECT id, username, display_name, created_at FROM users WHERE id = ?').get(id);
}

export function authenticateUser(db, username, password) {
  const cleanUsername = normalizeText(username, 40).toLowerCase();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(cleanUsername);
  if (!user || !verifyPassword(String(password ?? ''), user.password_hash)) {
    throw new HttpError(401, 'invalid_credentials', 'Invalid username or password');
  }
  return user;
}

export function createSession(db, userId) {
  const token = randomToken(32);
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT INTO sessions(token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(sha256Text(token), userId, expiresAt, createdAt);
  return { token, expiresAt };
}

export function sessionCookie(token, expiresAt, secure = false) {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  return `tt_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(secure = false) {
  return `tt_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function getSessionUser(db, cookieToken) {
  if (!cookieToken) return null;
  const session = db.prepare(`
    SELECT s.user_id, s.expires_at, u.username, u.display_name, u.created_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(sha256Text(cookieToken));
  if (!session || session.expires_at <= nowIso()) return null;
  return {
    id: session.user_id,
    username: session.username,
    displayName: session.display_name,
    createdAt: session.created_at
  };
}

export function deleteSession(db, cookieToken) {
  if (cookieToken) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Text(cookieToken));
}

export function getMembership(db, projectId, userId) {
  return db.prepare(`
    SELECT project_id, user_id, role, joined_at
    FROM project_members
    WHERE project_id = ? AND user_id = ?
  `).get(projectId, userId) || null;
}

export function requireMembership(db, projectId, userId, minimumRole = 'recorder') {
  const membership = getMembership(db, projectId, userId);
  if (!membership) throw new HttpError(403, 'project_forbidden', 'You are not a member of this project');
  if (ROLE_RANK[membership.role] < ROLE_RANK[minimumRole]) {
    throw new HttpError(403, 'role_forbidden', `This action requires the ${minimumRole} role`);
  }
  return membership;
}

export function createProject(db, userId, { name, description = '' }) {
  const cleanName = normalizeText(name, 120);
  if (cleanName.length < 2) throw new HttpError(400, 'invalid_project_name', 'Project name is too short');
  const id = uid('prj_');
  const createdAt = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO projects(id, name, description, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, cleanName, normalizeText(description, 1000), userId, createdAt);
    db.prepare('INSERT INTO project_members(project_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
      .run(id, userId, 'admin', createdAt);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
}

export function createInvite(db, projectId, actorId, role, ttlHours = 72) {
  if (!ROLES.includes(role)) throw new HttpError(400, 'invalid_role', 'Invalid invite role');
  const id = uid('inv_');
  const token = randomToken(24);
  const createdAt = nowIso();
  const hours = Math.min(24 * 30, Math.max(1, Number(ttlHours) || 72));
  const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
  db.prepare(`
    INSERT INTO invites(id, project_id, token_hash, role, created_by, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, projectId, sha256Text(token), role, actorId, createdAt, expiresAt);
  return { id, token, role, expiresAt, projectId };
}

export function redeemInvite(db, token, user, { nested = false } = {}) {
  const invite = db.prepare('SELECT * FROM invites WHERE token_hash = ?').get(sha256Text(String(token ?? '')));
  if (!invite || invite.used_at || invite.expires_at <= nowIso()) {
    throw new HttpError(400, 'invalid_invite', 'Invite is invalid, used or expired');
  }
  const apply = () => {
    db.prepare(`
      INSERT INTO project_members(project_id, user_id, role, joined_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id, user_id) DO UPDATE SET role = CASE
        WHEN project_members.role = 'admin' THEN 'admin'
        WHEN excluded.role = 'admin' THEN 'admin'
        WHEN project_members.role = 'reviewer' AND excluded.role = 'recorder' THEN 'reviewer'
        ELSE excluded.role
      END
    `).run(invite.project_id, user.id, invite.role, nowIso());
    db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?').run(user.id, nowIso(), invite.id);
    return getMembership(db, invite.project_id, user.id);
  };
  if (nested) return apply();
  db.exec('BEGIN IMMEDIATE');
  try {
    const membership = apply();
    db.exec('COMMIT');
    return membership;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createWorkerToken(db, { name, createdBy = null }) {
  const id = uid('wrk_');
  const token = randomToken(32);
  db.prepare(`
    INSERT INTO worker_tokens(id, name, token_hash, created_by, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(id, normalizeText(name || 'Windows visual worker', 80), sha256Text(token), createdBy, nowIso());
  return { id, name: normalizeText(name || 'Windows visual worker', 80), token };
}

export function authenticateWorker(db, authorizationHeader) {
  const match = /^Bearer\s+(.+)$/i.exec(String(authorizationHeader || ''));
  if (!match) throw new HttpError(401, 'worker_auth_required', 'Worker bearer token required');
  const tokenHash = sha256Text(match[1].trim());
  const worker = db.prepare(`
    SELECT id, name, created_at, last_seen_at
    FROM worker_tokens
    WHERE token_hash = ? AND revoked_at IS NULL
  `).get(tokenHash);
  if (!worker) throw new HttpError(401, 'invalid_worker_token', 'Invalid or revoked worker token');
  return worker;
}

export function safeTokenEquals(left, right) {
  return safeEqualText(left, right);
}

