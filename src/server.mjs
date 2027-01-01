import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, transaction, cleanExpiredState } from './db.mjs';
import {
  ROLES, createUser, authenticateUser, createSession, sessionCookie, clearSessionCookie,
  getSessionUser, deleteSession, createProject, createInvite, redeemInvite, requireMembership,
  authenticateWorker, getMembership
} from './auth.mjs';
import { EventHub } from './hub.mjs';
import {
  createJob, storeEmbedding, runSearch, normalizeVector, indexedItemCount, activeItemCount
} from './search.mjs';
import { buildCsv, buildPdf, buildReportData } from './reports.mjs';
import {
  HttpError, nowIso, uid, randomToken, sha256Buffer, parseCookies, parseJson,
  base64UrlJson, parseBase64UrlJson, clamp, asFiniteNumber, normalizeText, isoOrNow,
  jsonResponse, errorResponse, readBody, readJson, safeJoin, ensureDir, atomicWrite,
  imageExtension, detectImageMime, sendFile
} from './util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_THUMB_BYTES = 2 * 1024 * 1024;
const MAX_QUERY_BYTES = 15 * 1024 * 1024;
const KNOWN_MODEL_DIMENSIONS = Object.freeze({
  'dinov2-small-onnx': 384
});
const PINNED_REAL_MODEL_SHA256 = '6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18';

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function requestIsSecure(req) {
  return Boolean(req.socket.encrypted || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
}

function cookieToken(req) {
  return parseCookies(req.headers.cookie || '').tt_session || null;
}

function stripItemPaths(item) {
  if (!item) return item;
  const { image_path, thumb_path, corrected_path, ...safe } = item;
  return safe;
}

function publicItem(db, item, activeModel) {
  if (!item) return null;
  const safe = stripItemPaths(item);
  safe.quality = parseJson(item.quality_json, {});
  safe.bbox = parseJson(item.bbox_json, null);
  safe.segmentation = parseJson(item.segmentation_json, {});
  delete safe.quality_json;
  delete safe.bbox_json;
  delete safe.segmentation_json;
  safe.imageUrl = `/api/items/${encodeURIComponent(item.id)}/image`;
  safe.thumbnailUrl = item.thumb_path ? `/api/items/${encodeURIComponent(item.id)}/thumbnail` : safe.imageUrl;
  safe.correctedUrl = item.corrected_path ? `/api/items/${encodeURIComponent(item.id)}/corrected` : null;
  safe.hasEmbedding = Boolean(db.prepare('SELECT 1 AS present FROM embeddings WHERE item_id = ? AND model = ?')
    .get(item.id, activeModel));
  safe.embeddingModels = db.prepare('SELECT model, dimension, created_at FROM embeddings WHERE item_id = ? ORDER BY created_at')
    .all(item.id);
  safe.revisionCount = db.prepare('SELECT COUNT(*) AS count FROM revisions WHERE item_id = ?').get(item.id).count;
  return safe;
}

function publicJob(job, feedback = [], favorites = []) {
  if (!job) return null;
  const excludedAll = feedback.some((entry) => entry.decision === 'excluded_all');
  const itemFeedback = feedback.filter((entry) => entry.itemId);
  const candidateCount = Number(parseJson(job.result_json, null)?.candidateCount) || 0;
  const reviewedCount = new Set(itemFeedback.map((entry) => entry.itemId)).size;
  const pendingCount = Math.max(0, candidateCount - reviewedCount);
  const reviewState = job.kind !== 'search_query'
    ? null
    : excludedAll
      ? 'human_marked_no_match'
      : candidateCount > 0 && pendingCount === 0
        ? 'human_review_complete'
        : 'pending_human_review';
  return {
    id: job.id,
    projectId: job.project_id,
    kind: job.kind,
    status: job.status,
    itemId: job.item_id,
    topK: job.top_k,
    filters: parseJson(job.filters_json, {}),
    result: parseJson(job.result_json, null),
    error: job.error,
    createdAt: job.created_at,
    dispatchedAt: job.dispatched_at,
    completedAt: job.completed_at,
    attempts: job.attempts,
    queryImageUrl: job.kind === 'search_query' ? `/api/search-jobs/${encodeURIComponent(job.id)}/query-image` : null,
    feedback,
    favorites,
    reviewSummary: job.kind === 'search_query'
      ? { candidateCount, reviewedCount, pendingCount, favoriteCount: favorites.length, excludedAll }
      : null,
    reviewState
  };
}

function searchFeedbackForJob(db, jobId) {
  return db.prepare(`
    SELECT f.id, f.job_id, f.item_id, f.decision, f.actor_id, f.note,
      f.applied_revision_id, f.created_at,
      u.username, u.display_name
    FROM search_feedback f
    JOIN users u ON u.id = f.actor_id
    WHERE f.job_id = ?
    ORDER BY f.id
  `).all(jobId).map((row) => ({
    id: row.id,
    jobId: row.job_id,
    itemId: row.item_id,
    decision: row.decision,
    actorId: row.actor_id,
    actorUsername: row.username,
    actorDisplayName: row.display_name,
    note: row.note,
    isApplied: row.applied_revision_id != null,
    appliedRevisionId: row.applied_revision_id ?? null,
    createdAt: row.created_at
  }));
}

function searchFavoritesForJob(db, jobId) {
  return db.prepare(`
    SELECT f.job_id, f.item_id, f.actor_id, f.created_at, u.username, u.display_name
    FROM search_favorites f
    JOIN users u ON u.id = f.actor_id
    WHERE f.job_id = ?
    ORDER BY f.created_at DESC
  `).all(jobId).map((row) => ({
    jobId: row.job_id,
    itemId: row.item_id,
    actorId: row.actor_id,
    actorUsername: row.username,
    actorDisplayName: row.display_name,
    createdAt: row.created_at
  }));
}

function itemSnapshot(row) {
  return {
    state: row.state,
    categoryId: row.category_id,
    bbox: parseJson(row.bbox_json, null),
    segmentation: parseJson(row.segmentation_json, {}),
    note: row.note,
    capturedAt: row.captured_at,
    withdrawnAt: row.withdrawn_at,
    correctedSha256: row.corrected_sha256
  };
}

function addRevision(db, { projectId, itemId = null, actorId = null, actorType = 'user', action, before = null, after = null, note = '' }) {
  return db.prepare(`
    INSERT INTO revisions(project_id, item_id, actor_id, actor_type, created_at, action, before_json, after_json, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(projectId, itemId, actorId, actorType, nowIso(), action, JSON.stringify(before), JSON.stringify(after), note).lastInsertRowid;
}

function undoAppliedSearchFeedback(db, job, feedback, actorId) {
  if (!feedback?.applied_revision_id || !feedback?.item_id) return { reverted: false, reason: 'not_applied' };
  const undo = parseJson(feedback.undo_json, null);
  const current = db.prepare('SELECT * FROM items WHERE id = ?').get(feedback.item_id);
  if (!undo || !current) return { reverted: false, reason: 'undo_snapshot_missing' };
  const latest = db.prepare('SELECT id FROM revisions WHERE item_id = ? ORDER BY id DESC LIMIT 1')
    .get(feedback.item_id);
  const appliedSnapshot = undo.appliedSnapshot || null;
  const currentSnapshot = itemSnapshot(current);
  const restoredToAppliedState = Boolean(appliedSnapshot)
    && currentSnapshot.state === appliedSnapshot.state
    && currentSnapshot.categoryId === (appliedSnapshot.categoryId || null)
    && currentSnapshot.note === (appliedSnapshot.note || '')
    && currentSnapshot.withdrawnAt === (appliedSnapshot.withdrawnAt || null);
  if (
    Number(latest?.id) !== Number(feedback.applied_revision_id)
    && !restoredToAppliedState
  ) {
    return { reverted: false, reason: 'later_changes_exist' };
  }
  const before = itemSnapshot(current);
  db.prepare('UPDATE items SET state = ?, category_id = ?, note = ? WHERE id = ?')
    .run(undo.state || 'unclassified', undo.categoryId || null, undo.note || '', current.id);
  const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(current.id);
  const revisionId = Number(addRevision(db, {
    projectId: job.project_id,
    itemId: current.id,
    actorId,
    action: 'search_review_undone',
    before,
    after: itemSnapshot(updated),
    note: `Undo search feedback in ${job.id}`
  }));
  return { reverted: true, revisionId };
}

function itemWithJoins(db, itemId) {
  return db.prepare(`
    SELECT i.*, b.code AS batch_code, b.area_name, b.area_m2, b.duration_min,
      b.latitude AS batch_latitude, b.longitude AS batch_longitude, b.surveyed_at,
      c.name AS category_name, c.definition AS category_definition
    FROM items i
    JOIN batches b ON b.id = i.batch_id
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE i.id = ?
  `).get(itemId);
}

function getProjectOr404(db, projectId) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new HttpError(404, 'project_not_found', 'Project not found');
  return project;
}

function getItemOr404(db, itemId) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item) throw new HttpError(404, 'item_not_found', 'Item not found');
  return item;
}

function validateImage(buffer, declaredMime = null) {
  if (!buffer.length) throw new HttpError(400, 'empty_image', 'Image is empty');
  const detected = detectImageMime(buffer);
  if (!detected) throw new HttpError(415, 'unsupported_image', 'Unsupported or invalid image format');
  if (declaredMime && declaredMime.startsWith('image/') && declaredMime !== detected) {
    const compatible = declaredMime === 'image/heif' && detected === 'image/heic';
    if (!compatible) throw new HttpError(415, 'image_mime_mismatch', `Declared ${declaredMime} does not match detected ${detected}`);
  }
  return detected;
}

function validateInferenceEvidence(job, value, activeModel, db) {
  if (activeModel !== 'dinov2-small-onnx') {
    return value && typeof value === 'object' ? {
      kind: normalizeText(value.kind, 80),
      runtime: normalizeText(value.runtime, 80),
      modelSha256: normalizeText(value.modelSha256, 64),
      imageSha256: normalizeText(value.imageSha256, 64),
      inferenceMs: Number.isFinite(Number(value.inferenceMs)) ? Number(value.inferenceMs) : null,
      regionApplied: value.regionApplied === true
    } : null;
  }
  if (!value || typeof value !== 'object') {
    throw new Error('The pinned ONNX model requires real inference evidence');
  }
  if (value.kind !== 'onnxruntime_real_image_inference') {
    throw new Error('Evidence does not identify an ONNX Runtime real-image inference');
  }
  if (String(value.modelSha256 || '').toLowerCase() !== PINNED_REAL_MODEL_SHA256) {
    throw new Error('Evidence model SHA-256 does not match the pinned DINOv2-small ONNX model');
  }
  if (!/^onnxruntime-\d+\.\d+\.\d+/i.test(String(value.runtime || ''))) {
    throw new Error('Evidence must include the ONNX Runtime version');
  }
  let expectedImageSha = job.query_sha256;
  if (job.kind === 'embed_item') {
    const item = db.prepare('SELECT image_sha256, corrected_sha256, segmentation_json FROM items WHERE id = ?').get(job.item_id);
    if (!item) throw new Error('Embedding item no longer exists');
    const segmentation = parseJson(item.segmentation_json, null);
    const usesSourceGridRegion = Boolean(
      segmentation?.corners && segmentation?.rectified && segmentation?.rectifiedRect
    );
    // A grid item is always embedded from the immutable full source image plus
    // its normalized cell coordinates. corrected_path is a display derivative
    // and must not become a second, implicit crop.
    expectedImageSha = usesSourceGridRegion
      ? item.image_sha256
      : (item.corrected_sha256 || item.image_sha256);
  }
  if (!expectedImageSha || String(value.imageSha256 || '').toLowerCase() !== expectedImageSha.toLowerCase()) {
    throw new Error('Evidence image SHA-256 does not match the exact bytes served for this job');
  }
  const inferenceMs = Number(value.inferenceMs);
  if (!Number.isFinite(inferenceMs) || inferenceMs <= 0 || inferenceMs > 30 * 60 * 1000) {
    throw new Error('Evidence inferenceMs is missing or outside a plausible range');
  }
  return {
    kind: value.kind,
    runtime: String(value.runtime),
    modelSha256: PINNED_REAL_MODEL_SHA256,
    imageSha256: expectedImageSha,
    inferenceMs: Number(inferenceMs.toFixed(2)),
    regionApplied: value.regionApplied === true
  };
}

function makeItemCode(db, projectId, capturedAt) {
  const datePart = capturedAt.slice(0, 10).replaceAll('-', '');
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const code = `TT-${datePart}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const exists = db.prepare('SELECT 1 AS present FROM items WHERE project_id = ? AND item_code = ?').get(projectId, code);
    if (!exists) return code;
  }
  throw new HttpError(500, 'item_code_exhausted', 'Unable to allocate a unique item code');
}

function normalizedPoint(value, label) {
  if (!value || !Number.isFinite(Number(value.x)) || !Number.isFinite(Number(value.y))) {
    throw new HttpError(400, 'invalid_grid_geometry', `${label} must contain numeric x and y`);
  }
  const x = Number(value.x);
  const y = Number(value.y);
  if (x < 0 || x > 1 || y < 0 || y > 1) {
    throw new HttpError(400, 'invalid_grid_geometry', `${label} must be normalized to 0–1`);
  }
  return { x: Number(x.toFixed(6)), y: Number(y.toFixed(6)) };
}

function validateGridMetadata(value) {
  if (!value || typeof value !== 'object') {
    throw new HttpError(400, 'grid_metadata_required', 'Grid capture metadata is required');
  }
  if (!Array.isArray(value.corners) || value.corners.length !== 4) {
    throw new HttpError(400, 'invalid_grid_corners', 'Grid detection requires four sheet corners');
  }
  const corners = value.corners.map((point, index) => normalizedPoint(point, `corner ${index + 1}`));
  const rectified = value.rectified && typeof value.rectified === 'object' ? value.rectified : {};
  const width = Number(rectified.width);
  const height = Number(rectified.height);
  const inset = Number(rectified.inset ?? 0.012);
  const cutsInput = Array.isArray(rectified.cuts) ? rectified.cuts : [1 / 3, 2 / 3, 1 / 3, 2 / 3];
  const cuts = cutsInput.map(Number);
  const cutsValid = cuts.length === 4 && cuts.every(Number.isFinite)
    && cuts[0] >= 0.15 && cuts[1] <= 0.85
    && cuts[2] >= 0.15 && cuts[3] <= 0.85
    && cuts[1] - cuts[0] >= 0.12 && cuts[3] - cuts[2] >= 0.12;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 300 || height < 300
      || width > 4096 || height > 4096 || Math.abs(width - height) > 2) {
    throw new HttpError(400, 'invalid_rectified_size', 'Rectified sampling field must be a square from 300 to 4096 px');
  }
  if (!cutsValid) {
    throw new HttpError(400, 'invalid_grid_cuts',
      'Grid split lines must leave every column and row at least 12% of the rectified field');
  }
  if (!Number.isFinite(inset) || inset < 0 || inset > 0.1) {
    throw new HttpError(400, 'invalid_cell_inset', 'Grid cell inset must be between 0 and 0.1');
  }
  if (!Array.isArray(value.cells) || value.cells.length !== 9) {
    throw new HttpError(400, 'invalid_grid_cells', 'Grid capture must describe exactly nine cells');
  }
  const seen = new Set();
  const cells = value.cells.map((cell, index) => {
    const slot = Number(cell?.slot);
    if (!Number.isInteger(slot) || slot < 1 || slot > 9 || seen.has(slot)) {
      throw new HttpError(400, 'invalid_grid_cell_slot', 'Grid slots must be unique integers from 1 to 9');
    }
    seen.add(slot);
    if (!Array.isArray(cell.polygon) || cell.polygon.length !== 4) {
      throw new HttpError(400, 'invalid_grid_cell_polygon', `Cell ${slot} requires a four-point source polygon`);
    }
    const polygon = cell.polygon.map((point, pointIndex) => normalizedPoint(point, `cell ${slot} point ${pointIndex + 1}`));
    const xs = polygon.map((point) => point.x);
    const ys = polygon.map((point) => point.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const bbox = [
      Number(minX.toFixed(6)),
      Number(minY.toFixed(6)),
      Number((Math.max(...xs) - minX).toFixed(6)),
      Number((Math.max(...ys) - minY).toFixed(6))
    ];
    const status = ['ok', 'abnormal', 'empty'].includes(cell.status) ? cell.status : 'abnormal';
    const occupied = cell.occupied === true;
    const row = Math.floor((slot - 1) / 3);
    const column = (slot - 1) % 3;
    const columnEdges = [0, cuts[0], cuts[1], 1];
    const rowEdges = [0, cuts[2], cuts[3], 1];
    const cellStartX = columnEdges[column];
    const cellWidth = columnEdges[column + 1] - cellStartX;
    const cellStartY = rowEdges[row];
    const cellHeight = rowEdges[row + 1] - cellStartY;
    const cellRect = [
      Number((cellStartX + inset * cellWidth).toFixed(6)),
      Number((cellStartY + inset * cellHeight).toFixed(6)),
      Number((cellWidth * (1 - inset * 2)).toFixed(6)),
      Number((cellHeight * (1 - inset * 2)).toFixed(6))
    ];
    return {
      slot,
      row,
      column,
      status,
      occupied,
      polygon,
      bbox,
      rectifiedRect: cellRect,
      quality: cell.quality && typeof cell.quality === 'object' ? cell.quality : {}
    };
  });
  const confidence = Number(value.detection?.confidence);
  const grid = {
    schemaVersion: 'tidetrace-grid-v1',
    markerSpec: normalizeText(value.markerSpec || 'tidetrace-four-squares-v1', 80),
    corners,
    rectified: {
      width: Math.round(width),
      height: Math.round(height),
      inset,
      cuts: cuts.map((entry) => Number(entry.toFixed(6)))
    },
    detection: {
      method: normalizeText(value.detection?.method || 'unverified', 80),
      confidence: Number.isFinite(confidence) ? clamp(confidence, 0, 1) : 0,
      manualAdjusted: value.detection?.manualAdjusted === true
    },
    cells
  };
  if (Buffer.byteLength(JSON.stringify(grid)) > 48000) {
    throw new HttpError(400, 'grid_metadata_too_large', 'Grid metadata is too large');
  }
  return grid;
}

function sanitizeFilters(value) {
  const input = value && typeof value === 'object' ? value : {};
  const output = {};
  if (input.dateFrom && Number.isFinite(Date.parse(input.dateFrom))) output.dateFrom = new Date(input.dateFrom).toISOString();
  if (input.dateTo && Number.isFinite(Date.parse(input.dateTo))) output.dateTo = new Date(input.dateTo).toISOString();
  if (input.area) output.area = normalizeText(input.area, 160);
  if (input.batchId) output.batchId = normalizeText(input.batchId, 80);
  if (input.categoryId) output.categoryId = normalizeText(input.categoryId, 80);
  if (['unclassified', 'ai_candidate', 'human_confirmed', 'unable_to_determine'].includes(input.state)) {
    output.state = input.state;
  }
  return output;
}

export function createApp(options = {}) {
  const mode = (options.mode || process.env.TIDETRACE_MODE || 'production') === 'demo' ? 'demo' : 'production';
  const productionDefault = path.join(ROOT_DIR, 'data');
  const dataDir = mode === 'demo'
    // Demo is not a label on production rows. It has a separate process-level
    // database, upload tree and dedicated environment variable.
    ? path.resolve(options.dataDir || process.env.TIDETRACE_DEMO_DATA_DIR || path.join(ROOT_DIR, 'demo-data'))
    : path.resolve(options.dataDir || process.env.TIDETRACE_DATA_DIR || productionDefault);
  if (mode === 'demo' && dataDir === path.resolve(productionDefault)) {
    throw new Error('Demo mode cannot use the production data directory');
  }
  const publicDir = path.resolve(options.publicDir || path.join(ROOT_DIR, 'public'));
  const activeModel = options.activeModel || process.env.TIDETRACE_MODEL || 'dinov2-small-onnx';
  const localLaunchKey =
    options.localLaunchKey ?? process.env.TIDETRACE_LOCAL_LAUNCH_KEY ?? '';
  ensureDir(dataDir);
  ensureDir(path.join(dataDir, 'uploads'));
  ensureDir(path.join(dataDir, 'queries'));
  const db = openDatabase(dataDir);
  cleanExpiredState(db);
  const hub = new EventHub(db, activeModel);
  const server = http.createServer();
  const urlEncoded = (value) => encodeURIComponent(value);
  let storageStatusCache = null;

  function directoryBytes(directory) {
    let total = 0;
    let files = 0;
    const stack = [directory];
    while (stack.length) {
      const current = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const entryPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(entryPath);
        } else if (entry.isFile()) {
          try {
            total += fs.statSync(entryPath).size;
            files += 1;
          } catch {
            // A concurrent write can replace a file while storage is sampled.
          }
        }
      }
    }
    return { bytes: total, files };
  }

  function buildSystemStatus() {
    const now = Date.now();
    if (!storageStatusCache || now - storageStatusCache.at > 15000) {
      const usage = directoryBytes(dataDir);
      let disk = null;
      try {
        const fsStat = fs.statfsSync(dataDir);
        disk = {
          totalBytes: Number(fsStat.blocks) * Number(fsStat.bsize),
          freeBytes: Number(fsStat.bavail) * Number(fsStat.bsize)
        };
      } catch {
        // Some Windows filesystem bridges do not expose statfs consistently.
      }
      storageStatusCache = {
        at: now,
        dataBytes: usage.bytes,
        fileCount: usage.files,
        databaseBytes: fs.existsSync(path.join(dataDir, 'tidetrace.sqlite'))
          ? fs.statSync(path.join(dataDir, 'tidetrace.sqlite')).size
          : 0,
        ...disk
      };
    }
    const workers = db.prepare(`
      SELECT id, name, last_seen_at, revoked_at
      FROM worker_tokens
      WHERE revoked_at IS NULL
      ORDER BY name
    `).all().map((worker) => ({
      id: worker.id,
      name: worker.name,
      lastSeenAt: worker.last_seen_at,
      online: hub.workerConnectionCount() > 0 && worker.last_seen_at != null
        && Date.now() - Date.parse(worker.last_seen_at) < 45000
    }));
    return {
      app: { name: 'TideTrace', version: APP_VERSION },
      runtime: {
        node: process.version,
        platform: process.platform,
        mode,
        demoDataIsolated: mode === 'demo'
      },
      model: {
        activeModel,
        workerConnections: hub.workerConnectionCount(),
        workers,
        state: hub.workerConnectionCount() > 0 ? 'ready' : 'waiting_for_worker'
      },
      storage: {
        dataDirectoryName: path.basename(dataDir),
        dataBytes: storageStatusCache.dataBytes,
        databaseBytes: storageStatusCache.databaseBytes,
        fileCount: storageStatusCache.fileCount,
        diskTotalBytes: storageStatusCache.totalBytes ?? null,
        diskFreeBytes: storageStatusCache.freeBytes ?? null
      },
      demo: {
        enabled: mode === 'demo',
        separateInstance: true,
        url: normalizeText(process.env.TIDETRACE_DEMO_URL || '', 300) || null,
        isolation: 'separate_database_and_process'
      },
      generatedAt: nowIso()
    };
  }

  db.prepare(`
    UPDATE jobs
    SET status = 'queued', worker_token_id = NULL, lease_expires_at = NULL
    WHERE status = 'dispatched' AND (lease_expires_at IS NULL OR lease_expires_at < ?)
  `).run(nowIso());

  async function requireUser(req) {
    const user = getSessionUser(db, cookieToken(req));
    if (!user) throw new HttpError(401, 'auth_required', 'Sign in required');
    return user;
  }

  async function routeApi(req, res, url) {
    const method = req.method || 'GET';
    const parts = url.pathname.split('/').filter(Boolean);
    const pathName = url.pathname;
    const isLoopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    const hasValidLocalLaunchKey = (suppliedValue) => {
      const suppliedKey = typeof suppliedValue === 'string' ? suppliedValue : '';
      const configuredBuffer = Buffer.from(localLaunchKey);
      const suppliedBuffer = Buffer.from(suppliedKey);
      return configuredBuffer.length >= 32
        && configuredBuffer.length === suppliedBuffer.length
        && crypto.timingSafeEqual(configuredBuffer, suppliedBuffer);
    };

    if (method === 'GET' && pathName === '/api/local/launch') {
      if (!isLoopback || !hasValidLocalLaunchKey(url.searchParams.get('key') || '')) {
        throw new HttpError(404, 'not_found', 'Local launch endpoint is unavailable');
      }
      const localAdmin = db.prepare(`
        SELECT u.* FROM users u
        JOIN project_members pm ON pm.user_id = u.id
        WHERE pm.role = 'admin'
        ORDER BY u.created_at LIMIT 1
      `).get();
      if (!localAdmin) throw new HttpError(409, 'local_admin_missing', 'Local TideTrace setup has no project administrator');
      const session = createSession(db, localAdmin.id);
      res.writeHead(302, {
        location: '/',
        'set-cookie': sessionCookie(session.token, session.expiresAt, false),
        'cache-control': 'no-store'
      });
      return res.end();
    }

    if (method === 'POST' && pathName === '/api/local/shutdown') {
      const shutdownHandler = typeof options.onLocalShutdown === 'function'
        ? options.onLocalShutdown
        : null;
      const suppliedKey = req.headers['x-tidetrace-launch-key'];
      if (!shutdownHandler || !isLoopback || !hasValidLocalLaunchKey(suppliedKey)) {
        throw new HttpError(404, 'not_found', 'Local shutdown endpoint is unavailable');
      }
      res.writeHead(202, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      res.end(JSON.stringify({ ok: true, closing: true }));
      setImmediate(async () => {
        try {
          await shutdownHandler();
        } catch (error) {
          console.error(`Local shutdown handler failed: ${error?.name || 'Error'}`);
        }
      });
      return;
    }

    if (method === 'GET' && pathName === '/api/health') {
      return jsonResponse(res, 200, {
        ok: true,
        name: 'TideTrace',
        version: APP_VERSION,
        now: nowIso(),
        activeModel,
        workerConnections: hub.workerConnectionCount(),
        node: process.version,
        mode
      });
    }

    if (method === 'POST' && pathName === '/api/auth/login') {
      const body = await readJson(req);
      const user = authenticateUser(db, body.username, body.password);
      const session = createSession(db, user.id);
      return jsonResponse(res, 200, {
        user: { id: user.id, username: user.username, displayName: user.display_name }
      }, { 'set-cookie': sessionCookie(session.token, session.expiresAt, requestIsSecure(req)) });
    }

    if (method === 'POST' && pathName === '/api/auth/register') {
      const body = await readJson(req);
      const user = transaction(db, () => {
        const created = createUser(db, {
          username: body.username,
          displayName: body.displayName,
          password: body.password
        });
        const membership = redeemInvite(db, body.inviteCode, created, { nested: true });
        return { ...created, membership };
      });
      const session = createSession(db, user.id);
      return jsonResponse(res, 201, {
        user: { id: user.id, username: user.username, displayName: user.display_name },
        projectId: user.membership.project_id
      }, { 'set-cookie': sessionCookie(session.token, session.expiresAt, requestIsSecure(req)) });
    }

    if (method === 'POST' && pathName === '/api/auth/logout') {
      deleteSession(db, cookieToken(req));
      return jsonResponse(res, 200, { ok: true }, { 'set-cookie': clearSessionCookie(requestIsSecure(req)) });
    }

    if (method === 'GET' && pathName === '/api/auth/me') {
      const user = getSessionUser(db, cookieToken(req));
      return jsonResponse(res, 200, { user });
    }

    if (pathName.startsWith('/api/worker/')) {
      const worker = authenticateWorker(db, req.headers.authorization);
      if (method === 'GET' && pathName === '/api/worker/events') {
        hub.addWorker(res, worker);
        return undefined;
      }
      const workerImageMatch = /^\/api\/worker\/jobs\/([^/]+)\/image$/.exec(pathName);
      if (method === 'GET' && workerImageMatch) {
        const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(decodeURIComponent(workerImageMatch[1]));
        if (!job) throw new HttpError(404, 'job_not_found', 'Job not found');
        let relativePath = job.query_path;
        let mime = job.query_mime;
        if (job.kind === 'embed_item') {
          const item = getItemOr404(db, job.item_id);
          const segmentation = parseJson(item.segmentation_json, null);
          const usesSourceGridRegion = Boolean(
            segmentation?.corners && segmentation?.rectified && segmentation?.rectifiedRect
          );
          relativePath = usesSourceGridRegion
            ? item.image_path
            : (item.corrected_path || item.image_path);
          mime = usesSourceGridRegion || !item.corrected_path
            ? item.image_mime
            : detectImageMime(fs.readFileSync(safeJoin(dataDir, relativePath))) || item.image_mime;
        }
        const filePath = safeJoin(dataDir, relativePath);
        if (!fs.existsSync(filePath)) throw new HttpError(404, 'image_not_found', 'Job image not found');
        return sendFile(res, filePath, { 'content-type': mime, 'cache-control': 'no-store' });
      }
      const workerResultMatch = /^\/api\/worker\/jobs\/([^/]+)\/result$/.exec(pathName);
      if (method === 'POST' && workerResultMatch) {
        const jobId = decodeURIComponent(workerResultMatch[1]);
        const body = await readJson(req, 2 * 1024 * 1024);
        const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
        if (!job) throw new HttpError(404, 'job_not_found', 'Job not found');
        if (job.status === 'completed') return jsonResponse(res, 200, { ok: true, duplicate: true });
        if (job.status === 'failed') {
          throw new HttpError(409, 'job_not_active', 'This job was superseded or already failed');
        }
        if (job.worker_token_id && job.worker_token_id !== worker.id) {
          throw new HttpError(409, 'job_owned_by_other_worker', 'Job was dispatched to another worker');
        }
        if (body.error) {
          db.prepare("UPDATE jobs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?")
            .run(normalizeText(body.error, 500), nowIso(), job.id);
          hub.emitProject(job.project_id, 'job_failed', { jobId: job.id, error: normalizeText(body.error, 500) });
          return jsonResponse(res, 200, { ok: true, status: 'failed' });
        }
        if (body.model !== activeModel) {
          throw new HttpError(409, 'model_mismatch', `Worker model ${body.model ?? 'missing'} does not match active model ${activeModel}`);
        }

        let normalized;
        try {
          const expectedDimension = KNOWN_MODEL_DIMENSIONS[activeModel] ?? null;
          const declaredDimension = body.dimension == null ? null : Number(body.dimension);
          if (expectedDimension != null && declaredDimension != null && declaredDimension !== expectedDimension) {
            throw new Error(`Embedding dimension ${declaredDimension} does not match ${activeModel} (${expectedDimension})`);
          }
          normalized = normalizeVector(body.vector, expectedDimension ?? declaredDimension);
        } catch (error) {
          db.prepare("UPDATE jobs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?")
            .run(error.message, nowIso(), job.id);
          throw new HttpError(422, 'invalid_embedding', error.message);
        }
        let inferenceEvidence;
        try {
          inferenceEvidence = validateInferenceEvidence(job, body.evidence, activeModel, db);
        } catch (error) {
          db.prepare("UPDATE jobs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?")
            .run(error.message, nowIso(), job.id);
          throw new HttpError(422, 'invalid_inference_evidence', error.message);
        }

        if (job.kind === 'embed_item') {
          const item = getItemOr404(db, job.item_id);
          transaction(db, () => {
            storeEmbedding(db, {
              itemId: item.id,
              projectId: item.project_id,
              model: activeModel,
              values: Array.from(normalized.vector)
            });
            db.prepare(`
              UPDATE jobs SET status = 'completed', completed_at = ?, result_json = ?, error = NULL
              WHERE id = ?
            `).run(nowIso(), JSON.stringify({
              itemId: item.id,
              dimension: normalized.vector.length,
              model: activeModel,
              evidence: inferenceEvidence
            }), job.id);
          });
          hub.emitProject(job.project_id, 'embedding_ready', { jobId: job.id, itemId: item.id, model: activeModel });
          return jsonResponse(res, 200, { ok: true, status: 'completed' });
        }

        const result = runSearch(db, job, Array.from(normalized.vector), activeModel);
        result.inferenceEvidence = inferenceEvidence;
        db.prepare(`
          UPDATE jobs SET status = 'completed', completed_at = ?, result_json = ?, error = NULL
          WHERE id = ?
        `).run(nowIso(), JSON.stringify(result), job.id);
        hub.emitProject(job.project_id, 'search_ready', { jobId: job.id, candidateCount: result.candidateCount });
        return jsonResponse(res, 200, { ok: true, status: 'completed', candidateCount: result.candidateCount });
      }
      throw new HttpError(404, 'not_found', 'Worker endpoint not found');
    }

    if (method === 'GET' && pathName === '/api/items/image') {
      throw new HttpError(404, 'not_found', 'Not found');
    }

    const user = await requireUser(req);

    if (method === 'GET' && pathName === '/api/system/status') {
      return jsonResponse(res, 200, buildSystemStatus());
    }

    if (method === 'GET' && pathName === '/api/projects') {
      const projects = db.prepare(`
        SELECT p.id, p.name, p.description, p.created_by, p.created_at, pm.role,
          (SELECT COUNT(*) FROM items i WHERE i.project_id = p.id AND i.withdrawn_at IS NULL) AS item_count
        FROM projects p
        JOIN project_members pm ON pm.project_id = p.id
        WHERE pm.user_id = ?
        ORDER BY p.created_at DESC
      `).all(user.id);
      return jsonResponse(res, 200, { projects, workerConnections: hub.workerConnectionCount() });
    }

    if (method === 'POST' && pathName === '/api/projects') {
      const body = await readJson(req);
      const project = createProject(db, user.id, body);
      return jsonResponse(res, 201, { project: { ...project, role: 'admin' } });
    }

    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathName);
    if (projectMatch) {
      const projectId = decodeURIComponent(projectMatch[1]);
      const membership = requireMembership(db, projectId, user.id, 'recorder');
      const project = getProjectOr404(db, projectId);
      if (method === 'GET') {
        return jsonResponse(res, 200, {
          project: { ...project, role: membership.role },
          workerConnections: hub.workerConnectionCount(),
          activeModel
        });
      }
    }

    const projectActionMatch = /^\/api\/projects\/([^/]+)\/(invites|reindex|events|overview|items|batches|categories|members|worker-status|review-queue|search-jobs|reports\/summary|reports\/export\.csv|reports\/export\.pdf)$/.exec(pathName);
    if (projectActionMatch) {
      const projectId = decodeURIComponent(projectActionMatch[1]);
      const action = projectActionMatch[2];
      const required = action === 'invites' || action === 'reindex' ? 'admin'
        : action === 'reports/export.pdf' ? 'recorder' : 'recorder';
      const membership = requireMembership(db, projectId, user.id, required);
      const project = getProjectOr404(db, projectId);

      if (method === 'GET' && action === 'events') {
        hub.addProject(projectId, res);
        return undefined;
      }

      if (method === 'POST' && action === 'invites') {
        const body = await readJson(req);
        const invite = createInvite(db, projectId, user.id, body.role || 'recorder', body.ttlHours);
        return jsonResponse(res, 201, { invite });
      }

      if (method === 'GET' && action === 'members') {
        const members = db.prepare(`
          SELECT pm.user_id, pm.role, pm.joined_at, u.username, u.display_name
          FROM project_members pm JOIN users u ON u.id = pm.user_id
          WHERE pm.project_id = ? ORDER BY pm.joined_at
        `).all(projectId);
        return jsonResponse(res, 200, { members });
      }

      if (method === 'POST' && action === 'reindex') {
        const items = db.prepare(`
          SELECT i.id FROM items i
          LEFT JOIN embeddings e ON e.item_id = i.id AND e.model = ?
          WHERE i.project_id = ? AND i.withdrawn_at IS NULL AND e.item_id IS NULL
        `).all(activeModel, projectId);
        const jobs = [];
        transaction(db, () => {
          for (const item of items) {
            const job = createJob(db, { projectId, kind: 'embed_item', itemId: item.id, createdBy: user.id });
            jobs.push(job);
          }
        });
        for (const job of jobs) hub.notifyNewJob(job.id);
        return jsonResponse(res, 202, { queued: jobs.length, activeModel });
      }

      if (method === 'GET' && action === 'overview') {
        const report = buildReportData(db, projectId);
        const compactItems = report.items.map((item) => publicItem(db, item, activeModel));
        return jsonResponse(res, 200, {
          report: {
            ...report,
            items: compactItems
          },
          activeModel,
          workerConnections: hub.workerConnectionCount()
        });
      }

      if (method === 'GET' && action === 'review-queue') {
        const searchJobs = db.prepare(`
          SELECT * FROM jobs
          WHERE project_id = ? AND kind = 'search_query' AND status = 'completed'
          ORDER BY completed_at DESC, created_at DESC
          LIMIT 100
        `).all(projectId);
        const jobs = [];
        let pendingCandidateCount = 0;
        let completedSearchCount = 0;
        for (const job of searchJobs) {
          const result = parseJson(job.result_json, null);
          const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
          const feedback = searchFeedbackForJob(db, job.id);
          const favorites = searchFavoritesForJob(db, job.id);
          const excludedAll = feedback.some((entry) => entry.decision === 'excluded_all');
          const reviewedIds = new Set(feedback.filter((entry) => entry.itemId).map((entry) => entry.itemId));
          const pending = candidates.filter((candidate) => !reviewedIds.has(candidate.itemId));
          if (excludedAll) continue;
          completedSearchCount += 1;
          pendingCandidateCount += pending.length;
          if (!pending.length) continue;
          jobs.push({
            id: job.id,
            projectId: job.project_id,
            queryImageUrl: `/api/search-jobs/${encodeURIComponent(job.id)}/query-image`,
            createdAt: job.created_at,
            completedAt: job.completed_at,
            model: result?.model || activeModel,
            candidateCount: candidates.length,
            reviewedCount: candidates.length - pending.length,
            pendingCount: pending.length,
            favoriteCount: favorites.length,
            topSimilarity: pending[0]?.similarity ?? null,
            pendingPreview: pending.slice(0, 3).map((candidate) => ({
              itemId: candidate.itemId,
              itemCode: candidate.itemCode,
              similarity: candidate.similarity,
              capturedAt: candidate.capturedAt,
              areaName: candidate.areaName,
              batchCode: candidate.batchCode,
              imageUrl: candidate.imageUrl
            }))
          });
        }
        const report = buildReportData(db, projectId);
        return jsonResponse(res, 200, {
          jobs,
          summary: {
            pendingSearchCount: jobs.length,
            pendingCandidateCount,
            completedSearchCount
          },
          archiveSummary: report.summary,
          activeModel,
          workerConnections: hub.workerConnectionCount()
        });
      }

      if (method === 'GET' && action === 'items') {
        const state = url.searchParams.get('state');
        const categoryId = url.searchParams.get('categoryId');
        const batchId = url.searchParams.get('batchId');
        const search = normalizeText(url.searchParams.get('q'), 100);
        const conditions = ['i.project_id = ?'];
        const params = [projectId];
        if (state) {
          conditions.push('i.state = ?');
          params.push(state);
        }
        if (categoryId) {
          conditions.push('i.category_id = ?');
          params.push(categoryId);
        }
        if (batchId) {
          conditions.push('i.batch_id = ?');
          params.push(batchId);
        }
        if (search) {
          conditions.push('(i.item_code LIKE ? OR i.note LIKE ? OR i.original_filename LIKE ?)');
          params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        if (url.searchParams.get('includeWithdrawn') !== '1') conditions.push('i.withdrawn_at IS NULL');
        const rows = db.prepare(`
          SELECT i.*, b.code AS batch_code, b.area_name, b.area_m2, b.duration_min,
            b.latitude AS batch_latitude, b.longitude AS batch_longitude, b.surveyed_at,
            c.name AS category_name, c.definition AS category_definition
          FROM items i
          JOIN batches b ON b.id = i.batch_id
          LEFT JOIN categories c ON c.id = i.category_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY i.captured_at DESC, i.item_code DESC
        `).all(...params);
        return jsonResponse(res, 200, {
          items: rows.map((row) => publicItem(db, row, activeModel)),
          total: rows.length
        });
      }

      if (method === 'POST' && action === 'batches') {
        const body = await readJson(req);
        const id = uid('bat_');
        const createdAt = nowIso();
        const code = normalizeText(body.code, 40);
        if (!code) throw new HttpError(400, 'batch_code_required', 'Batch code is required');
        const areaName = normalizeText(body.areaName, 160);
        if (!areaName) throw new HttpError(400, 'area_required', 'Area name is required');
        try {
          db.prepare(`
            INSERT INTO batches(id, project_id, code, area_name, area_m2, duration_min, latitude, longitude,
              surveyed_at, notes, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id, projectId, code, areaName,
            asFiniteNumber(body.areaM2), asFiniteNumber(body.durationMin),
            asFiniteNumber(body.latitude), asFiniteNumber(body.longitude),
            isoOrNow(body.surveyedAt), normalizeText(body.notes, 1000), user.id, createdAt
          );
        } catch (error) {
          if (String(error.message).includes('UNIQUE')) {
            throw new HttpError(409, 'batch_code_exists', 'Batch code already exists in this project');
          }
          throw error;
        }
        const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(id);
        addRevision(db, { projectId, actorId: user.id, action: 'batch_created', after: batch, note: code });
        hub.emitProject(projectId, 'batch_created', { batchId: id });
        return jsonResponse(res, 201, { batch });
      }

      if (method === 'POST' && action === 'categories') {
        const body = await readJson(req);
        const name = normalizeText(body.name, 120);
        if (!name) throw new HttpError(400, 'category_name_required', 'Category name is required');
        const id = uid('cat_');
        const color = /^#[0-9a-fA-F]{6}$/.test(body.color || '') ? body.color : '#1aa6a6';
        try {
          db.prepare(`
            INSERT INTO categories(id, project_id, name, definition, color, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(id, projectId, name, normalizeText(body.definition, 1000), color, user.id, nowIso());
        } catch (error) {
          if (String(error.message).includes('UNIQUE')) {
            throw new HttpError(409, 'category_name_exists', 'Category name already exists');
          }
          throw error;
        }
        const category = db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
        addRevision(db, { projectId, actorId: user.id, action: 'category_created', after: category, note: name });
        hub.emitProject(projectId, 'category_created', { categoryId: id });
        return jsonResponse(res, 201, { category });
      }

      if (method === 'GET' && action === 'worker-status') {
        const workers = db.prepare(`
          SELECT id, name, created_at, last_seen_at FROM worker_tokens
          WHERE revoked_at IS NULL ORDER BY created_at DESC
        `).all();
        const counts = new Map();
        for (const client of hub.workers) counts.set(client.worker.id, (counts.get(client.worker.id) || 0) + 1);
        return jsonResponse(res, 200, {
          connected: hub.workerConnectionCount(),
          activeModel,
          workers: workers.map((worker) => ({
            ...worker,
            connections: counts.get(worker.id) || 0,
            online: (counts.get(worker.id) || 0) > 0
          }))
        });
      }

      if (method === 'POST' && action === 'search-jobs') {
        const meta = parseBase64UrlJson(req.headers['x-tidetrace-meta']);
        if (!meta) throw new HttpError(400, 'search_meta_required', 'x-tidetrace-meta header must contain base64url JSON');
        const buffer = await readBody(req, MAX_QUERY_BYTES);
        const mime = validateImage(buffer, normalizeText(req.headers['content-type'], 80));
        const sha256 = sha256Buffer(buffer);
        const ext = imageExtension(mime);
        const relativePath = path.join('queries', `${sha256}${ext}`);
        atomicWrite(safeJoin(dataDir, relativePath), buffer, { replaceExisting: false });
        const filters = sanitizeFilters(meta.filters);
        const job = createJob(db, {
          projectId,
          kind: 'search_query',
          query: { sha256, mime, relativePath },
          topK: meta.topK,
          filters,
          createdBy: user.id
        });
        hub.notifyNewJob(job.id);
        hub.emitProject(projectId, 'search_queued', { jobId: job.id });
        return jsonResponse(res, 202, { job: publicJob(job, []), workerConnected: hub.workerConnectionCount() > 0 });
      }

      if (method === 'GET' && action === 'reports/summary') {
        return jsonResponse(res, 200, { report: buildReportData(db, projectId) });
      }

      if (method === 'GET' && action === 'reports/export.csv') {
        const report = buildReportData(db, projectId);
        const csv = buildCsv(project, report.items, report.batches, report.categories);
        const filename = `tidetrace-${projectId}-${nowIso().slice(0, 10)}.csv`;
        res.writeHead(200, {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="${filename}"`,
          'content-length': Buffer.byteLength(csv),
          'cache-control': 'no-store'
        });
        return res.end(csv);
      }

      if (method === 'GET' && action === 'reports/export.pdf') {
        const report = buildReportData(db, projectId);
        const pdf = buildPdf(project, report);
        const filename = `tidetrace-${projectId}-${nowIso().slice(0, 10)}.pdf`;
        res.writeHead(200, {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filename}"`,
          'content-length': pdf.length,
          'cache-control': 'no-store'
        });
        return res.end(pdf);
      }
    }

    const batchMatch = /^\/api\/batches\/([^/]+)$/.exec(pathName);
    if (batchMatch) {
      const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(decodeURIComponent(batchMatch[1]));
      if (!batch) throw new HttpError(404, 'batch_not_found', 'Batch not found');
      requireMembership(db, batch.project_id, user.id, 'recorder');
      if (method === 'PATCH') {
        const body = await readJson(req);
        const before = { ...batch };
        const next = {
          areaName: body.areaName === undefined ? batch.area_name : normalizeText(body.areaName, 160),
          areaM2: body.areaM2 === undefined ? batch.area_m2 : asFiniteNumber(body.areaM2),
          durationMin: body.durationMin === undefined ? batch.duration_min : asFiniteNumber(body.durationMin),
          latitude: body.latitude === undefined ? batch.latitude : asFiniteNumber(body.latitude),
          longitude: body.longitude === undefined ? batch.longitude : asFiniteNumber(body.longitude),
          surveyedAt: body.surveyedAt === undefined ? batch.surveyed_at : isoOrNow(body.surveyedAt),
          notes: body.notes === undefined ? batch.notes : normalizeText(body.notes, 1000)
        };
        db.prepare(`
          UPDATE batches SET area_name = ?, area_m2 = ?, duration_min = ?, latitude = ?, longitude = ?,
            surveyed_at = ?, notes = ? WHERE id = ?
        `).run(next.areaName, next.areaM2, next.durationMin, next.latitude, next.longitude, next.surveyedAt, next.notes, batch.id);
        const after = db.prepare('SELECT * FROM batches WHERE id = ?').get(batch.id);
        addRevision(db, { projectId: batch.project_id, actorId: user.id, action: 'batch_updated', before, after, note: normalizeText(body.note, 500) });
        hub.emitProject(batch.project_id, 'batch_updated', { batchId: batch.id });
        return jsonResponse(res, 200, { batch: after });
      }
    }

    const categoryMatch = /^\/api\/categories\/([^/]+)$/.exec(pathName);
    if (categoryMatch) {
      const category = db.prepare('SELECT * FROM categories WHERE id = ?').get(decodeURIComponent(categoryMatch[1]));
      if (!category) throw new HttpError(404, 'category_not_found', 'Category not found');
      requireMembership(db, category.project_id, user.id, 'reviewer');
      if (method === 'PATCH') {
        const body = await readJson(req);
        const before = { ...category };
        const name = body.name === undefined ? category.name : normalizeText(body.name, 120);
        const definition = body.definition === undefined ? category.definition : normalizeText(body.definition, 1000);
        const active = body.active === undefined ? category.active : (body.active ? 1 : 0);
        const color = body.color === undefined ? category.color : (/^#[0-9a-fA-F]{6}$/.test(body.color) ? body.color : category.color);
        db.prepare('UPDATE categories SET name = ?, definition = ?, active = ?, color = ? WHERE id = ?')
          .run(name, definition, active, color, category.id);
        const after = db.prepare('SELECT * FROM categories WHERE id = ?').get(category.id);
        addRevision(db, { projectId: category.project_id, actorId: user.id, action: 'category_updated', before, after, note: normalizeText(body.note, 500) });
        hub.emitProject(category.project_id, 'category_updated', { categoryId: category.id });
        return jsonResponse(res, 200, { category: after });
      }
    }

    const memberMatch = /^\/api\/projects\/([^/]+)\/members\/([^/]+)$/.exec(pathName);
    if (method === 'PATCH' && memberMatch) {
      const projectId = decodeURIComponent(memberMatch[1]);
      const targetUserId = decodeURIComponent(memberMatch[2]);
      requireMembership(db, projectId, user.id, 'admin');
      const body = await readJson(req);
      if (!ROLES.includes(body.role)) throw new HttpError(400, 'invalid_role', 'Invalid role');
      const target = db.prepare('SELECT * FROM project_members WHERE project_id = ? AND user_id = ?').get(projectId, targetUserId);
      if (!target) throw new HttpError(404, 'member_not_found', 'Project member not found');
      if (target.role === 'admin' && body.role !== 'admin') {
        const adminCount = db.prepare("SELECT COUNT(*) AS count FROM project_members WHERE project_id = ? AND role = 'admin'").get(projectId).count;
        if (adminCount <= 1) throw new HttpError(409, 'last_admin', 'A project must retain at least one admin');
      }
      db.prepare('UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?').run(body.role, projectId, targetUserId);
      addRevision(db, {
        projectId, actorId: user.id, action: 'member_role_updated',
        before: { userId: targetUserId, role: target.role },
        after: { userId: targetUserId, role: body.role },
        note: normalizeText(body.note, 500)
      });
      hub.emitProject(projectId, 'member_updated', { userId: targetUserId });
      return jsonResponse(res, 200, { ok: true, userId: targetUserId, role: body.role });
    }

    const gridUploadMatch = /^\/api\/projects\/([^/]+)\/items\/grid$/.exec(pathName);
    if (method === 'POST' && gridUploadMatch) {
      const projectId = decodeURIComponent(gridUploadMatch[1]);
      requireMembership(db, projectId, user.id, 'recorder');
      getProjectOr404(db, projectId);
      const meta = parseBase64UrlJson(req.headers['x-tidetrace-meta']);
      if (!meta) throw new HttpError(400, 'upload_meta_required', 'x-tidetrace-meta header must contain base64url JSON');
      const buffer = await readBody(req, MAX_IMAGE_BYTES);
      const mime = validateImage(buffer, meta.mime);
      const sha256 = sha256Buffer(buffer);
      if (meta.sha256 && meta.sha256 !== sha256) {
        throw new HttpError(422, 'checksum_mismatch', 'Uploaded image SHA-256 does not match metadata');
      }
      const batchId = normalizeText(meta.batchId, 80);
      const batch = db.prepare('SELECT * FROM batches WHERE id = ? AND project_id = ?').get(batchId, projectId);
      if (!batch) throw new HttpError(400, 'invalid_batch', 'Batch does not belong to this project');
      const grid = validateGridMetadata(meta.grid);
      const capturedAt = isoOrNow(meta.capturedAt);
      const ext = imageExtension(mime);
      const relativePath = path.join('uploads', 'images', sha256.slice(0, 2), `${sha256}${ext}`);
      atomicWrite(safeJoin(dataDir, relativePath), buffer, { replaceExisting: false });
      const baseQuality = meta.quality && typeof meta.quality === 'object' ? meta.quality : {};
      if (Buffer.byteLength(JSON.stringify(baseQuality)) > 12000) {
        throw new HttpError(400, 'quality_payload_too_large', 'Quality metadata too large');
      }
      const baseClient = normalizeText(meta.clientId, 82) || uid('grid');
      const existingSource = db.prepare('SELECT * FROM source_images WHERE project_id = ? AND sha256 = ?')
        .get(projectId, sha256);
      if (existingSource) {
        const existingItems = db.prepare(`
          SELECT i.*, b.code AS batch_code, b.area_name, b.area_m2, b.duration_min,
            b.latitude AS batch_latitude, b.longitude AS batch_longitude, b.surveyed_at,
            c.name AS category_name, c.definition AS category_definition
          FROM items i
          JOIN batches b ON b.id = i.batch_id
          LEFT JOIN categories c ON c.id = i.category_id
          WHERE i.source_image_id = ? ORDER BY i.grid_slot
        `).all(existingSource.id);
        return jsonResponse(res, 200, {
          duplicate: true,
          reason: 'source_image_sha256',
          sourceId: existingSource.id,
          items: existingItems.map((item) => publicItem(db, item, activeModel)),
          embeddingJobIds: []
        });
      }
      const sourceId = uid('src_');
      const uploadedAt = nowIso();
      const latitude = asFiniteNumber(meta.latitude, batch.latitude);
      const longitude = asFiniteNumber(meta.longitude, batch.longitude);
      const occupiedCells = grid.cells.filter((cell) => cell.occupied);
      const created = [];
      try {
        transaction(db, () => {
          db.prepare(`
            INSERT INTO source_images(id, project_id, batch_id, original_filename, sha256, mime, bytes, path,
              captured_at, uploaded_at, latitude, longitude, quality_json, grid_json, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            sourceId, projectId, batchId,
            normalizeText(meta.filename || req.headers['x-filename'] || 'grid-original', 240),
            sha256, mime, buffer.length, relativePath, capturedAt, uploadedAt,
            latitude, longitude, JSON.stringify(baseQuality), JSON.stringify(grid), user.id
          );
          for (const cell of occupiedCells) {
            const id = uid('itm_');
            const clientId = `${baseClient}:cell:${cell.slot}`;
            const itemCode = makeItemCode(db, projectId, capturedAt);
            const segmentation = {
              schemaVersion: grid.schemaVersion,
              markerSpec: grid.markerSpec,
              corners: grid.corners,
              rectified: grid.rectified,
              detection: grid.detection,
              row: cell.row,
              column: cell.column,
              status: cell.status,
              occupied: true,
              polygon: cell.polygon,
              rectifiedRect: cell.rectifiedRect
            };
            db.prepare(`
              INSERT INTO items(id, project_id, batch_id, source_image_id, item_code, client_id,
                original_filename, image_sha256, image_mime, image_bytes, image_path, captured_at, uploaded_at,
                latitude, longitude, grid_slot, quality_json, bbox_json, segmentation_json, note, created_by)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              id, projectId, batchId, sourceId, itemCode, clientId,
              normalizeText(meta.filename || req.headers['x-filename'] || 'grid-original', 240),
              sha256, mime, buffer.length, relativePath, capturedAt, uploadedAt,
              latitude, longitude, cell.slot, JSON.stringify({ ...baseQuality, cell: cell.quality }),
              JSON.stringify(cell.bbox), JSON.stringify(segmentation),
              normalizeText(meta.note, 1000), user.id
            );
            const item = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
            addRevision(db, {
              projectId, itemId: id, actorId: user.id, action: 'grid_cell_captured',
              after: itemSnapshot(item),
              note: `Source image SHA-256 ${sha256}; slot ${cell.slot}; ${cell.status}`
            });
            const job = createJob(db, { projectId, kind: 'embed_item', itemId: id, createdBy: user.id });
            created.push({ itemId: id, jobId: job.id });
          }
        });
      } catch (error) {
        if (String(error.message).includes('UNIQUE')) {
          const raced = db.prepare('SELECT * FROM source_images WHERE project_id = ? AND sha256 = ?')
            .get(projectId, sha256);
          if (raced) {
            const items = db.prepare(`
              SELECT i.*, b.code AS batch_code, b.area_name, b.area_m2, b.duration_min,
                b.latitude AS batch_latitude, b.longitude AS batch_longitude, b.surveyed_at,
                c.name AS category_name, c.definition AS category_definition
              FROM items i JOIN batches b ON b.id = i.batch_id
              LEFT JOIN categories c ON c.id = i.category_id
              WHERE i.source_image_id = ? ORDER BY i.grid_slot
            `).all(raced.id);
            return jsonResponse(res, 200, {
              duplicate: true,
              reason: 'race',
              sourceId: raced.id,
              items: items.map((item) => publicItem(db, item, activeModel)),
              embeddingJobIds: []
            });
          }
        }
        throw error;
      }
      for (const job of created) hub.notifyNewJob(job.jobId);
      for (const item of created) hub.emitProject(projectId, 'item_uploaded', item);
      const rows = occupiedCells.map((cell) => created.find((row) => {
        const item = db.prepare('SELECT grid_slot FROM items WHERE id = ?').get(row.itemId);
        return item?.grid_slot === cell.slot;
      })).filter(Boolean);
      return jsonResponse(res, 201, {
        duplicate: false,
        sourceId,
        items: rows.map((row) => publicItem(db, itemWithJoins(db, row.itemId), activeModel)),
        embeddingJobIds: rows.map((row) => row.jobId)
      });
    }

    const uploadMatch = /^\/api\/projects\/([^/]+)\/items\/upload$/.exec(pathName);
    if (method === 'POST' && uploadMatch) {
      const projectId = decodeURIComponent(uploadMatch[1]);
      requireMembership(db, projectId, user.id, 'recorder');
      getProjectOr404(db, projectId);
      const meta = parseBase64UrlJson(req.headers['x-tidetrace-meta']);
      if (!meta) throw new HttpError(400, 'upload_meta_required', 'x-tidetrace-meta header must contain base64url JSON');
      const buffer = await readBody(req, MAX_IMAGE_BYTES);
      const mime = validateImage(buffer, meta.mime);
      const sha256 = sha256Buffer(buffer);
      if (meta.sha256 && meta.sha256 !== sha256) {
        throw new HttpError(422, 'checksum_mismatch', 'Uploaded image SHA-256 does not match metadata');
      }
      const clientId = normalizeText(meta.clientId, 100) || uid('cli_');
      const existingClient = db.prepare('SELECT * FROM items WHERE project_id = ? AND client_id = ?').get(projectId, clientId);
      if (existingClient) {
        if (existingClient.image_sha256 !== sha256) {
          throw new HttpError(409, 'client_id_conflict', 'clientId already exists with different image bytes');
        }
        return jsonResponse(res, 200, { duplicate: true, reason: 'client_id', item: publicItem(db, itemWithJoins(db, existingClient.id), activeModel) });
      }
      const existingSha = db.prepare('SELECT * FROM items WHERE project_id = ? AND image_sha256 = ?').get(projectId, sha256);
      if (existingSha) {
        return jsonResponse(res, 200, { duplicate: true, reason: 'image_sha256', item: publicItem(db, itemWithJoins(db, existingSha.id), activeModel) });
      }
      const batchId = normalizeText(meta.batchId, 80);
      const batch = db.prepare('SELECT * FROM batches WHERE id = ? AND project_id = ?').get(batchId, projectId);
      if (!batch) throw new HttpError(400, 'invalid_batch', 'Batch does not belong to this project');
      const capturedAt = isoOrNow(meta.capturedAt);
      const ext = imageExtension(mime);
      const relativePath = path.join('uploads', 'images', sha256.slice(0, 2), `${sha256}${ext}`);
      atomicWrite(safeJoin(dataDir, relativePath), buffer, { replaceExisting: false });
      const id = uid('itm_');
      const itemCode = makeItemCode(db, projectId, capturedAt);
      const quality = meta.quality && typeof meta.quality === 'object' ? meta.quality : {};
      if (Buffer.byteLength(JSON.stringify(quality)) > 12000) throw new HttpError(400, 'quality_payload_too_large', 'Quality metadata too large');
      const latitude = asFiniteNumber(meta.latitude, batch.latitude);
      const longitude = asFiniteNumber(meta.longitude, batch.longitude);
      const gridSlot = asFiniteNumber(meta.gridSlot);
      const uploadedAt = nowIso();
      let jobId = null;
      try {
        transaction(db, () => {
          db.prepare(`
            INSERT INTO items(id, project_id, batch_id, item_code, client_id, original_filename,
              image_sha256, image_mime, image_bytes, image_path, captured_at, uploaded_at,
              latitude, longitude, grid_slot, quality_json, note, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id, projectId, batchId, itemCode, clientId,
            normalizeText(meta.filename || req.headers['x-filename'] || 'image', 240),
            sha256, mime, buffer.length, relativePath, capturedAt, uploadedAt,
            latitude, longitude, gridSlot, JSON.stringify(quality), normalizeText(meta.note, 1000), user.id
          );
          const created = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
          addRevision(db, {
            projectId, itemId: id, actorId: user.id, action: 'item_captured',
            after: itemSnapshot(created), note: `Original image SHA-256 ${sha256}`
          });
          const job = createJob(db, { projectId, kind: 'embed_item', itemId: id, createdBy: user.id });
          jobId = job.id;
        });
      } catch (error) {
        if (String(error.message).includes('UNIQUE')) {
          const duplicate = db.prepare('SELECT * FROM items WHERE project_id = ? AND (client_id = ? OR image_sha256 = ?)')
            .get(projectId, clientId, sha256);
          if (duplicate) {
            return jsonResponse(res, 200, { duplicate: true, reason: 'race', item: publicItem(db, itemWithJoins(db, duplicate.id), activeModel) });
          }
        }
        throw error;
      }
      hub.notifyNewJob(jobId);
      hub.emitProject(projectId, 'item_uploaded', { itemId: id, jobId });
      return jsonResponse(res, 201, {
        duplicate: false,
        item: publicItem(db, itemWithJoins(db, id), activeModel),
        embeddingJobId: jobId
      });
    }

    const searchJobMatch = /^\/api\/search-jobs\/([^/]+)$/.exec(pathName);
    if (method === 'GET' && searchJobMatch) {
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(decodeURIComponent(searchJobMatch[1]));
      if (!job) throw new HttpError(404, 'job_not_found', 'Job not found');
      requireMembership(db, job.project_id, user.id, 'recorder');
      return jsonResponse(res, 200, {
        job: publicJob(job, searchFeedbackForJob(db, job.id), searchFavoritesForJob(db, job.id)),
        workerConnections: hub.workerConnectionCount()
      });
    }

    const searchFeedbackMatch = /^\/api\/search-jobs\/([^/]+)\/feedback$/.exec(pathName);
    if (method === 'POST' && searchFeedbackMatch) {
      const jobId = decodeURIComponent(searchFeedbackMatch[1]);
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
      if (!job || job.kind !== 'search_query') throw new HttpError(404, 'job_not_found', 'Search job not found');
      requireMembership(db, job.project_id, user.id, 'reviewer');
      const body = await readJson(req);
      const decision = body.decision;
      if (!['confirmed', 'excluded', 'uncertain', 'excluded_all', 'clear'].includes(decision)) {
        throw new HttpError(400, 'invalid_decision', 'Invalid search feedback decision');
      }
      const itemId = ['excluded_all', 'clear'].includes(decision) && decision === 'excluded_all'
        ? null
        : normalizeText(body.itemId, 80);
      if (!['excluded_all'].includes(decision) && !itemId) {
        throw new HttpError(400, 'item_required', 'itemId is required for this decision');
      }
      let item = null;
      if (itemId) {
        item = db.prepare('SELECT * FROM items WHERE id = ? AND project_id = ?').get(itemId, job.project_id);
        if (!item) throw new HttpError(400, 'item_not_in_search', 'Candidate does not belong to this search project');
        const candidateIds = new Set((parseJson(job.result_json, null)?.candidates || []).map((entry) => entry.itemId));
        if (!candidateIds.has(itemId)) {
          throw new HttpError(400, 'item_not_a_candidate', 'Item was not a candidate in this search result');
        }
      }
      const note = normalizeText(body.note, 1000);
      let categoryId = body.categoryId || null;
      if (decision === 'confirmed' && body.applyToItem) {
        if (!['human_confirmed', 'unable_to_determine'].includes(body.applyState || 'human_confirmed')) {
          throw new HttpError(400, 'invalid_apply_state', 'Invalid item state');
        }
        if ((body.applyState || 'human_confirmed') === 'human_confirmed' && !categoryId) {
          throw new HttpError(400, 'category_required', 'A confirmed classification requires categoryId');
        }
        if (categoryId) {
          const category = db.prepare('SELECT 1 AS present FROM categories WHERE id = ? AND project_id = ?').get(categoryId, job.project_id);
          if (!category) throw new HttpError(400, 'invalid_category', 'Category does not belong to this project');
        }
      }

      let revisionId = null;
      let undoResult = null;
      transaction(db, () => {
        const existing = itemId
          ? db.prepare('SELECT * FROM search_feedback WHERE job_id = ? AND item_id = ?').get(jobId, itemId)
          : null;
        if (existing?.applied_revision_id) {
          undoResult = undoAppliedSearchFeedback(db, job, existing, user.id);
          if (!undoResult.reverted) {
            // Never detach a previous automatic reclassification from its undo
            // record when a later human edit exists. The reviewer can still
            // revert that later revision from the evidence drawer first.
            throw new HttpError(
              409,
              'later_changes_exist',
              'This candidate decision cannot be changed because the historical item has later revisions'
            );
          }
          revisionId = undoResult.revisionId;
          if (itemId) item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
        }
        if (decision === 'clear') {
          if (existing) db.prepare('DELETE FROM search_feedback WHERE id = ?').run(existing.id);
        } else if (existing) {
          db.prepare(`
            UPDATE search_feedback
            SET decision = ?, actor_id = ?, note = ?, created_at = ?,
              applied_revision_id = NULL, undo_json = NULL
            WHERE id = ?
          `).run(decision, user.id, note, nowIso(), existing.id);
        } else {
          db.prepare(`
            INSERT INTO search_feedback(job_id, project_id, item_id, decision, actor_id, note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(jobId, job.project_id, itemId, decision, user.id, note, nowIso());
        }
        if (!['clear', 'excluded_all'].includes(decision) && decision === 'confirmed' && body.applyToItem && item) {
          const before = itemSnapshot(item);
          const nextState = body.applyState || 'human_confirmed';
          db.prepare('UPDATE items SET state = ?, category_id = ?, note = ? WHERE id = ?')
            .run(nextState, categoryId, note || item.note, item.id);
          const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(item.id);
          revisionId = Number(addRevision(db, {
            projectId: job.project_id, itemId: item.id, actorId: user.id,
            action: 'search_match_confirmed_and_reclassified',
            before, after: itemSnapshot(updated),
            note: note || `Confirmed from search ${job.id}`
          }));
          db.prepare(`
            UPDATE search_feedback
            SET applied_revision_id = ?, undo_json = ?
            WHERE job_id = ? AND item_id = ?
          `).run(
            revisionId,
            JSON.stringify({
              state: item.state,
              categoryId: item.category_id,
              note: item.note,
              appliedSnapshot: {
                state: updated.state,
                categoryId: updated.category_id,
                note: updated.note,
                withdrawnAt: updated.withdrawn_at
              }
            }),
            jobId,
            item.id
          );
        }
      });
      const feedback = searchFeedbackForJob(db, jobId);
      hub.emitProject(job.project_id, 'search_feedback', { jobId, itemId, decision, revisionId });
      return jsonResponse(res, 200, {
        feedback,
        favorites: searchFavoritesForJob(db, jobId),
        revisionId,
        undo: undoResult
      });
    }

    const searchFavoriteMatch = /^\/api\/search-jobs\/([^/]+)\/favorites$/.exec(pathName);
    if (method === 'POST' && searchFavoriteMatch) {
      const jobId = decodeURIComponent(searchFavoriteMatch[1]);
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
      if (!job || job.kind !== 'search_query') throw new HttpError(404, 'job_not_found', 'Search job not found');
      requireMembership(db, job.project_id, user.id, 'reviewer');
      const body = await readJson(req);
      const itemId = normalizeText(body.itemId, 80);
      const candidateIds = new Set((parseJson(job.result_json, null)?.candidates || []).map((entry) => entry.itemId));
      if (!itemId || !candidateIds.has(itemId)) {
        throw new HttpError(400, 'item_not_a_candidate', 'Item was not a candidate in this search result');
      }
      if (body.favorite === false) {
        db.prepare('DELETE FROM search_favorites WHERE job_id = ? AND item_id = ?').run(jobId, itemId);
      } else {
        db.prepare(`
          INSERT INTO search_favorites(job_id, project_id, item_id, actor_id, created_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(job_id, item_id) DO UPDATE SET
            actor_id = excluded.actor_id,
            created_at = excluded.created_at
        `).run(jobId, job.project_id, itemId, user.id, nowIso());
      }
      const favorites = searchFavoritesForJob(db, jobId);
      hub.emitProject(job.project_id, 'search_favorite', { jobId, itemId, favorite: body.favorite !== false });
      return jsonResponse(res, 200, { favorites });
    }

    const queryImageMatch = /^\/api\/search-jobs\/([^/]+)\/query-image$/.exec(pathName);
    if (method === 'GET' && queryImageMatch) {
      const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(decodeURIComponent(queryImageMatch[1]));
      if (!job || job.kind !== 'search_query') throw new HttpError(404, 'job_not_found', 'Search job not found');
      requireMembership(db, job.project_id, user.id, 'recorder');
      return sendFile(res, safeJoin(dataDir, job.query_path), { 'content-type': job.query_mime, 'cache-control': 'private, max-age=60' });
    }

    const itemMatch = /^\/api\/items\/([^/]+)$/.exec(pathName);
    if (itemMatch) {
      const itemId = decodeURIComponent(itemMatch[1]);
      const row = getItemOr404(db, itemId);
      const membership = requireMembership(db, row.project_id, user.id, 'recorder');
      if (method === 'GET') {
        const joined = itemWithJoins(db, itemId);
        const revisions = db.prepare(`
          SELECT r.*, u.username, u.display_name
          FROM revisions r LEFT JOIN users u ON u.id = r.actor_id
          WHERE r.item_id = ? ORDER BY r.id DESC
        `).all(itemId).map((revision) => ({
          ...revision,
          before_json: parseJson(revision.before_json, null),
          after_json: parseJson(revision.after_json, null)
        }));
        return jsonResponse(res, 200, {
          item: { ...publicItem(db, joined, activeModel), role: membership.role },
          revisions
        });
      }
      if (method === 'PATCH') {
        requireMembership(db, row.project_id, user.id, 'reviewer');
        const body = await readJson(req);
        const before = itemSnapshot(row);
        let bbox = parseJson(row.bbox_json, null);
        if (body.bbox !== undefined) {
          if (body.bbox === null) {
            bbox = null;
          } else if (Array.isArray(body.bbox) && body.bbox.length === 4 && body.bbox.every((value) => Number.isFinite(Number(value)))) {
            const [x, y, width, height] = body.bbox.map(Number);
            if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1.001 || y + height > 1.001) {
              throw new HttpError(400, 'invalid_bbox', 'bbox must contain normalized [x, y, width, height] values');
            }
            bbox = [clamp(x, 0, 1), clamp(y, 0, 1), clamp(width, 0, 1 - x), clamp(height, 0, 1 - y)];
          } else {
            throw new HttpError(400, 'invalid_bbox', 'bbox must be null or [x, y, width, height]');
          }
        }
        const capturedAt = body.capturedAt === undefined ? row.captured_at : isoOrNow(body.capturedAt);
        const note = body.note === undefined ? row.note : normalizeText(body.note, 1000);
        db.prepare('UPDATE items SET bbox_json = ?, captured_at = ?, note = ? WHERE id = ?')
          .run(bbox ? JSON.stringify(bbox) : null, capturedAt, note, itemId);
        const afterRow = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
        addRevision(db, {
          projectId: row.project_id, itemId, actorId: user.id, action: 'item_details_updated',
          before, after: itemSnapshot(afterRow), note: normalizeText(body.revisionNote, 500)
        });
        hub.emitProject(row.project_id, 'item_updated', { itemId });
        return jsonResponse(res, 200, { item: publicItem(db, itemWithJoins(db, itemId), activeModel) });
      }
    }

    const reviewMatch = /^\/api\/items\/([^/]+)\/(review|withdraw|restore|thumbnail|corrected)$/.exec(pathName);
    if (reviewMatch) {
      const itemId = decodeURIComponent(reviewMatch[1]);
      const action = reviewMatch[2];
      const row = getItemOr404(db, itemId);
      const required = ['thumbnail'].includes(action) ? 'recorder' : 'reviewer';
      requireMembership(db, row.project_id, user.id, required);

      if (method === 'POST' && action === 'review') {
        const body = await readJson(req);
        const states = ['unclassified', 'ai_candidate', 'human_confirmed', 'unable_to_determine'];
        if (!states.includes(body.state)) throw new HttpError(400, 'invalid_state', 'Invalid review state');
        let categoryId = body.categoryId || null;
        if (categoryId) {
          const category = db.prepare('SELECT * FROM categories WHERE id = ? AND project_id = ?').get(categoryId, row.project_id);
          if (!category) throw new HttpError(400, 'invalid_category', 'Category does not belong to this project');
        }
        if (body.state === 'human_confirmed' && !categoryId) {
          throw new HttpError(400, 'category_required', 'A human-confirmed item requires a category');
        }
        if (body.state === 'ai_candidate' && !categoryId) {
          throw new HttpError(400, 'category_required', 'An AI candidate requires a suggested category');
        }
        const before = itemSnapshot(row);
        const note = normalizeText(body.note, 1000);
        db.prepare('UPDATE items SET state = ?, category_id = ?, note = ? WHERE id = ?')
          .run(body.state, categoryId, note || row.note, itemId);
        const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
        const revisionId = addRevision(db, {
          projectId: row.project_id, itemId, actorId: user.id, action: 'review_updated',
          before, after: itemSnapshot(updated), note
        });
        hub.emitProject(row.project_id, 'item_reviewed', { itemId, revisionId });
        return jsonResponse(res, 200, {
          item: publicItem(db, itemWithJoins(db, itemId), activeModel),
          revisionId: Number(revisionId)
        });
      }

      if (method === 'POST' && action === 'withdraw') {
        if (row.withdrawn_at) return jsonResponse(res, 200, { item: publicItem(db, itemWithJoins(db, itemId), activeModel) });
        const before = itemSnapshot(row);
        const body = await readJson(req).catch(() => ({}));
        const withdrawnAt = nowIso();
        db.prepare('UPDATE items SET withdrawn_at = ? WHERE id = ?').run(withdrawnAt, itemId);
        const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
        const revisionId = addRevision(db, {
          projectId: row.project_id, itemId, actorId: user.id, action: 'item_withdrawn',
          before, after: itemSnapshot(updated), note: normalizeText(body.note, 500)
        });
        hub.emitProject(row.project_id, 'item_withdrawn', { itemId, revisionId });
        return jsonResponse(res, 200, { item: publicItem(db, itemWithJoins(db, itemId), activeModel), revisionId: Number(revisionId) });
      }

      if (method === 'POST' && action === 'restore') {
        if (!row.withdrawn_at) return jsonResponse(res, 200, { item: publicItem(db, itemWithJoins(db, itemId), activeModel) });
        const before = itemSnapshot(row);
        db.prepare('UPDATE items SET withdrawn_at = NULL WHERE id = ?').run(itemId);
        const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
        const revisionId = addRevision(db, {
          projectId: row.project_id, itemId, actorId: user.id, action: 'item_restored',
          before, after: itemSnapshot(updated)
        });
        hub.emitProject(row.project_id, 'item_restored', { itemId, revisionId });
        return jsonResponse(res, 200, { item: publicItem(db, itemWithJoins(db, itemId), activeModel), revisionId: Number(revisionId) });
      }

      if (method === 'POST' && action === 'thumbnail') {
        const buffer = await readBody(req, MAX_THUMB_BYTES);
        const mime = validateImage(buffer, req.headers['content-type']);
        const relativePath = path.join('uploads', 'thumbs', `${itemId}${imageExtension(mime)}`);
        atomicWrite(safeJoin(dataDir, relativePath), buffer, { replaceExisting: false });
        db.prepare('UPDATE items SET thumb_path = ?, thumb_mime = ? WHERE id = ?').run(relativePath, mime, itemId);
        hub.emitProject(row.project_id, 'item_updated', { itemId });
        return jsonResponse(res, 200, { ok: true });
      }

      if (method === 'POST' && action === 'corrected') {
        const buffer = await readBody(req, MAX_IMAGE_BYTES);
        const mime = validateImage(buffer, req.headers['content-type']);
        const sha256 = sha256Buffer(buffer);
        const relativePath = path.join('uploads', 'corrected', `${itemId}-${sha256.slice(0, 12)}${imageExtension(mime)}`);
        atomicWrite(safeJoin(dataDir, relativePath), buffer);
        const before = itemSnapshot(row);
        const segmentation = parseJson(row.segmentation_json, null);
        const usesSourceGridRegion = Boolean(
          segmentation?.corners && segmentation?.rectified && segmentation?.rectifiedRect
        );
        const correctedAt = nowIso();
        transaction(db, () => {
          db.prepare('UPDATE items SET corrected_path = ?, corrected_sha256 = ? WHERE id = ?').run(relativePath, sha256, itemId);
          if (!usesSourceGridRegion) {
            db.prepare('DELETE FROM embeddings WHERE item_id = ? AND model = ?').run(itemId, activeModel);
            // A normal perspective correction changes the exact bytes fed to
            // the model. Invalidate queued/dispatched work before creating one
            // replacement job so a late result can never win the race.
            db.prepare(`
              UPDATE jobs SET status = 'failed', error = 'superseded_by_corrected_image',
                completed_at = ?
              WHERE item_id = ? AND kind = 'embed_item' AND status IN ('queued','dispatched')
            `).run(correctedAt, itemId);
          }
          const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
          addRevision(db, {
            projectId: row.project_id, itemId, actorId: user.id, action: 'perspective_correction_added',
            before, after: itemSnapshot(updated), note: `Original retained; derived SHA-256 ${sha256}`
          });
        });
        let job = null;
        if (!usesSourceGridRegion) {
          job = createJob(db, {
            projectId: row.project_id, kind: 'embed_item', itemId, createdBy: user.id
          });
          hub.notifyNewJob(job.id);
        }
        hub.emitProject(row.project_id, 'item_updated', { itemId });
        return jsonResponse(res, 201, { ok: true, sha256, embeddingJobId: job?.id || null });
      }
    }

    const imageMatch = /^\/api\/items\/([^/]+)\/(image|thumbnail|corrected)$/.exec(pathName);
    if (method === 'GET' && imageMatch) {
      const itemId = decodeURIComponent(imageMatch[1]);
      const variant = imageMatch[2];
      const row = getItemOr404(db, itemId);
      requireMembership(db, row.project_id, user.id, 'recorder');
      if (variant === 'image') {
        return sendFile(res, safeJoin(dataDir, row.image_path), { 'content-type': row.image_mime });
      }
      if (variant === 'thumbnail' && row.thumb_path) {
        return sendFile(res, safeJoin(dataDir, row.thumb_path), { 'content-type': row.thumb_mime || row.image_mime });
      }
      if (variant === 'corrected' && row.corrected_path) {
        const mime = detectImageMime(fs.readFileSync(safeJoin(dataDir, row.corrected_path))) || row.image_mime;
        return sendFile(res, safeJoin(dataDir, row.corrected_path), { 'content-type': mime });
      }
      throw new HttpError(404, 'image_variant_not_found', 'Image variant not found');
    }

    const revertMatch = /^\/api\/revisions\/(\d+)\/revert$/.exec(pathName);
    if (method === 'POST' && revertMatch) {
      const revision = db.prepare('SELECT * FROM revisions WHERE id = ?').get(Number(revertMatch[1]));
      if (!revision) throw new HttpError(404, 'revision_not_found', 'Revision not found');
      requireMembership(db, revision.project_id, user.id, 'reviewer');
      if (!revision.item_id) throw new HttpError(400, 'not_revertable', 'Only item revisions can be reverted here');
      const row = getItemOr404(db, revision.item_id);
      const beforeTarget = parseJson(revision.before_json, null);
      if (!beforeTarget || !beforeTarget.state) throw new HttpError(400, 'not_revertable', 'Revision has no item state snapshot');
      const current = itemSnapshot(row);
      let categoryId = beforeTarget.categoryId || null;
      if (categoryId) {
        const category = db.prepare('SELECT 1 AS present FROM categories WHERE id = ? AND project_id = ?').get(categoryId, row.project_id);
        if (!category) categoryId = null;
      }
      const restoredState = ['unclassified', 'ai_candidate', 'human_confirmed', 'unable_to_determine'].includes(beforeTarget.state)
        ? beforeTarget.state : 'unclassified';
      db.prepare(`
        UPDATE items SET state = ?, category_id = ?, bbox_json = ?, note = ?, captured_at = ?,
          withdrawn_at = ? WHERE id = ?
      `).run(
        restoredState, categoryId,
        beforeTarget.bbox ? JSON.stringify(beforeTarget.bbox) : null,
        normalizeText(beforeTarget.note, 1000),
        isoOrNow(beforeTarget.capturedAt), beforeTarget.withdrawnAt || null, row.id
      );
      const updated = db.prepare('SELECT * FROM items WHERE id = ?').get(row.id);
      const newRevisionId = addRevision(db, {
        projectId: row.project_id, itemId: row.id, actorId: user.id, action: 'revision_reverted',
        before: current, after: itemSnapshot(updated), note: `Reverts revision #${revision.id}; history retained`
      });
      hub.emitProject(row.project_id, 'item_restored_from_revision', { itemId: row.id, revisionId: Number(newRevisionId) });
      return jsonResponse(res, 200, {
        item: publicItem(db, itemWithJoins(db, row.id), activeModel),
        revisionId: Number(newRevisionId)
      });
    }

    throw new HttpError(404, 'not_found', 'API endpoint not found');
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return jsonResponse(res, 405, { error: { code: 'method_not_allowed', message: 'Method not allowed' } });
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'invalid_path', 'Invalid URL path');
    }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    let filePath = safeJoin(publicDir, relative);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      if (path.extname(relative)) throw new HttpError(404, 'not_found', 'File not found');
      filePath = path.join(publicDir, 'index.html');
    }
    const ext = path.extname(filePath).toLowerCase();
    const stat = fs.statSync(filePath);
    const headers = {
      'content-type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'content-length': stat.size,
      'cache-control': ext === '.html' || relative === 'sw.js' ? 'no-cache' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(self), geolocation=(self), microphone=()',
      'content-security-policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    };
    if (ext === '.html') headers['cache-control'] = 'no-cache';
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(filePath).pipe(res);
  }

  server.on('request', async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname.startsWith('/api/')) {
        await routeApi(req, res, url);
      } else {
        serveStatic(req, res, url);
      }
    } catch (error) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // Connection already closed.
        }
      } else {
        errorResponse(res, error);
      }
    }
  });

  return {
    server,
    db,
    hub,
    dataDir,
    activeModel,
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      const address = server.address();
      return { port: address.port, host: address.address, url: `http://${host}:${address.port}` };
    },
    async close() {
      hub.close();
      await new Promise((resolve) => server.close(resolve));
      try {
        db.close();
      } catch {
        // Already closed.
      }
    }
  };
}

export async function startFromEnvironment() {
  const port = Number(process.env.PORT || process.env.TIDETRACE_PORT || 8787);
  const host = process.env.HOST || process.env.TIDETRACE_HOST || '127.0.0.1';
  let app;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('TideTrace shutting down');
    try {
      await app.close();
    } finally {
      process.exit(0);
    }
  };
  app = createApp({ onLocalShutdown: () => shutdown() });
  const result = await app.listen(port, host);
  console.log(`TideTrace listening on ${result.url}`);
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startFromEnvironment().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

