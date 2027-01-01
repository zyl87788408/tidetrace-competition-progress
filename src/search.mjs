import crypto from 'node:crypto';
import { nowIso, parseJson } from './util.mjs';

export function normalizeVector(values, expectedDimension = null) {
  if (!Array.isArray(values) || values.length < 32 || values.length > 8192) {
    throw new Error('Embedding must be an array with 32–8192 numeric values');
  }
  if (expectedDimension != null && values.length !== Number(expectedDimension)) {
    throw new Error(`Embedding dimension ${values.length} does not match ${expectedDimension}`);
  }
  const vector = new Float32Array(values.length);
  let squared = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error('Embedding contains a non-finite value');
    }
    vector[index] = value;
    squared += value * value;
  }
  const norm = Math.sqrt(squared);
  if (!Number.isFinite(norm) || norm < 1e-12) throw new Error('Embedding norm is zero');
  for (let index = 0; index < vector.length; index += 1) vector[index] /= norm;
  return { vector, norm };
}

export function vectorToBuffer(vector) {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function bufferToVector(buffer) {
  const copy = Buffer.from(buffer);
  const start = copy.byteOffset;
  return new Float32Array(copy.buffer, start, Math.floor(copy.byteLength / 4));
}

export function cosineSimilarity(left, right) {
  if (left.length !== right.length) throw new Error('Vector dimensions differ');
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    leftNorm += left[index] * left[index];
    rightNorm += right[index] * right[index];
  }
  const denominator = Math.sqrt(leftNorm * rightNorm);
  return denominator > 0 ? dot / denominator : 0;
}

export function activeItemCount(db, projectId) {
  return db.prepare('SELECT COUNT(*) AS count FROM items WHERE project_id = ? AND withdrawn_at IS NULL')
    .get(projectId).count;
}

export function indexedItemCount(db, projectId, model) {
  return db.prepare(`
    SELECT COUNT(*) AS count
    FROM embeddings e
    JOIN items i ON i.id = e.item_id
    WHERE e.project_id = ? AND e.model = ? AND i.withdrawn_at IS NULL
  `).get(projectId, model).count;
}

export function storeEmbedding(db, { itemId, projectId, model, values, createdAt = nowIso() }) {
  const { vector, norm } = normalizeVector(values);
  db.prepare(`
    INSERT INTO embeddings(item_id, project_id, model, dimension, vector, norm, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id, model) DO NOTHING
  `).run(itemId, projectId, model, vector.length, vectorToBuffer(vector), norm, createdAt);
  return db.prepare('SELECT dimension, created_at FROM embeddings WHERE item_id = ? AND model = ?')
    .get(itemId, model);
}

export function createJob(db, { projectId, kind, itemId = null, query = null, topK = 20, filters = {}, createdBy = null }) {
  const id = `job_${crypto.randomUUID()}`;
  const safeTopK = Math.min(100, Math.max(1, Number(topK) || 20));
  db.prepare(`
    INSERT INTO jobs(id, project_id, kind, item_id, query_sha256, query_mime, query_path,
      top_k, filters_json, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    projectId,
    kind,
    itemId,
    query?.sha256 ?? null,
    query?.mime ?? null,
    query?.relativePath ?? null,
    safeTopK,
    JSON.stringify(filters || {}),
    createdBy,
    nowIso()
  );
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

export function runSearch(db, job, queryVectorValues, model) {
  const query = normalizeVector(queryVectorValues).vector;
  const filters = parseJson(job.filters_json, {}) || {};
  const conditions = [
    'e.project_id = ?',
    'e.model = ?',
    'i.withdrawn_at IS NULL'
  ];
  const params = [job.project_id, model];

  if (filters.dateFrom) {
    conditions.push('i.captured_at >= ?');
    params.push(new Date(filters.dateFrom).toISOString());
  }
  if (filters.dateTo) {
    const end = new Date(filters.dateTo);
    end.setUTCHours(23, 59, 59, 999);
    conditions.push('i.captured_at <= ?');
    params.push(end.toISOString());
  }
  if (filters.area) {
    conditions.push('b.area_name = ?');
    params.push(String(filters.area));
  }
  if (filters.batchId) {
    conditions.push('i.batch_id = ?');
    params.push(String(filters.batchId));
  }
  if (filters.categoryId) {
    conditions.push('i.category_id = ?');
    params.push(String(filters.categoryId));
  }
  if (filters.state) {
    conditions.push('i.state = ?');
    params.push(String(filters.state));
  }

  const rows = db.prepare(`
    SELECT i.id, i.item_code, i.captured_at, i.state, i.category_id, i.image_sha256,
      i.image_mime, i.original_filename, i.quality_json, i.bbox_json,
      i.corrected_path, i.thumb_path, i.grid_slot,
      b.id AS batch_id, b.code AS batch_code, b.area_name, b.surveyed_at,
      b.latitude, b.longitude, c.name AS category_name, e.vector
    FROM embeddings e
    JOIN items i ON i.id = e.item_id
    JOIN batches b ON b.id = i.batch_id
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE ${conditions.join(' AND ')}
  `).all(...params);

  const ranked = rows.map((row) => {
    const vector = bufferToVector(row.vector);
    const raw = cosineSimilarity(query, vector);
    return {
      itemId: row.id,
      itemCode: row.item_code,
      similarity: Number(raw.toFixed(6)),
      capturedAt: row.captured_at,
      surveyedAt: row.surveyed_at,
      batchId: row.batch_id,
      batchCode: row.batch_code,
      areaName: row.area_name,
      latitude: row.latitude,
      longitude: row.longitude,
      state: row.state,
      categoryId: row.category_id,
      categoryName: row.category_name,
      quality: parseJson(row.quality_json, {}),
      bbox: parseJson(row.bbox_json, null),
      imageUrl: `/api/items/${encodeURIComponent(row.id)}/${row.corrected_path ? 'corrected' : 'image'}`,
      originalImageUrl: `/api/items/${encodeURIComponent(row.id)}/image`,
      gridSlot: row.grid_slot,
      matchBasis: 'cosine_similarity_of_frozen_image_embedding'
    };
  }).sort((a, b) => b.similarity - a.similarity);

  const totalMatched = ranked.length;
  const candidates = ranked.slice(0, job.top_k);
  const expected = activeItemCount(db, job.project_id);
  const indexed = indexedItemCount(db, job.project_id, model);
  const scoreSummary = candidates.length
    ? {
        top: candidates[0].similarity,
        // A missing twentieth candidate must stay missing. Reusing the last
        // available value would invent a rank that does not exist.
        twentieth: candidates.length >= 20 ? candidates[19].similarity : null,
        minimum: candidates[candidates.length - 1].similarity
      }
    : null;

  return {
    generatedAt: nowIso(),
    model,
    metric: 'cosine_similarity',
    metricDisclaimer: 'Similarity ranks visual candidates. It is not an identification probability or accuracy estimate.',
    filters,
    topK: job.top_k,
    expectedArchiveItems: expected,
    indexedArchiveItems: indexed,
    archiveCoverage: expected > 0 ? Number((indexed / expected).toFixed(4)) : 1,
    completeIndex: indexed >= expected,
    totalCandidatesAfterFilters: totalMatched,
    candidateCount: candidates.length,
    scoreSummary,
    candidates,
    status: candidates.length === 0 ? 'empty_candidate_set' : 'candidates_require_human_review'
  };
}

