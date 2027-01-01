import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.mjs';
import { createUser, createWorkerToken } from '../src/auth.mjs';
import { createBackup } from '../scripts/backup.mjs';
import { restoreBackup, verifyBackup } from '../scripts/restore.mjs';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);
const PINNED_MODEL_SHA256 = '6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18';
const SERVER_ENTRY = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const temporaryDirectories = [];

function tempDir(label) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `tidetrace-${label}-`));
  temporaryDirectories.push(directory);
  return directory;
}

after(() => {
  for (const directory of temporaryDirectories) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function b64json(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function jsonFetch(url, options = {}) {
  const rawBody = Buffer.isBuffer(options.body) || typeof options.body === 'string';
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body && !rawBody ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {})
    },
    body: options.body && !rawBody ? JSON.stringify(options.body) : options.body
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { response, body };
}

function sseReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async nextEvent(timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let event = 'message';
          const data = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (data.length) return { event, data: JSON.parse(data.join('\n')) };
          continue;
        }
        const result = await Promise.race([
          reader.read(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), Math.max(1, deadline - Date.now())))
        ]);
        if (result.done) throw new Error('SSE stream closed');
        buffer += decoder.decode(result.value, { stream: true }).replaceAll('\r\n', '\n');
      }
      throw new Error('SSE timeout');
    },
    cancel() {
      return reader.cancel();
    }
  };
}

function registerTestCleanup(t, app, { controllers = [], readers = [] } = {}) {
  t.after(async () => {
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(readers.map((reader) => reader.cancel()));
    await app?.close().catch(() => {});
  });
}

test('local shutdown requires the per-launch key and invokes the graceful close hook', async (t) => {
  const dataDir = tempDir('local-shutdown');
  const localLaunchKey = 'b'.repeat(64);
  let shutdownCalls = 0;
  const app = createApp({
    dataDir,
    activeModel: 'dinov2-small-onnx',
    localLaunchKey,
    onLocalShutdown: () => {
      shutdownCalls += 1;
    }
  });
  registerTestCleanup(t, app);
  const { url } = await app.listen(0, '127.0.0.1');

  const missingKey = await jsonFetch(`${url}/api/local/shutdown`, { method: 'POST' });
  assert.equal(missingKey.response.status, 404);

  const wrongKey = await jsonFetch(`${url}/api/local/shutdown`, {
    method: 'POST',
    headers: { 'x-tidetrace-launch-key': 'c'.repeat(64) }
  });
  assert.equal(wrongKey.response.status, 404);
  assert.equal(shutdownCalls, 0);

  const accepted = await jsonFetch(`${url}/api/local/shutdown`, {
    method: 'POST',
    headers: { 'x-tidetrace-launch-key': localLaunchKey }
  });
  assert.equal(accepted.response.status, 202);
  assert.deepEqual(accepted.body, { ok: true, closing: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shutdownCalls, 1);
});

test('standalone server process exits cleanly through the authenticated local shutdown endpoint', async () => {
  const dataDir = tempDir('shutdown-process');
  const localLaunchKey = 'd'.repeat(64);
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      TIDETRACE_DATA_DIR: dataDir,
      TIDETRACE_LOCAL_LAUNCH_KEY: localLaunchKey,
      TIDETRACE_MODEL: 'dinov2-small-onnx'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Standalone server did not exit after local shutdown')), 5000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });

  try {
    const listening = new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const inspect = () => {
        const match = stdout.match(/TideTrace listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) {
          resolve(match[1]);
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error(`Standalone server did not report its loopback URL: ${stderr}`));
          return;
        }
        setTimeout(inspect, 20);
      };
      inspect();
    });
    const url = await listening;
    const response = await fetch(`${url}/api/local/shutdown`, {
      method: 'POST',
      headers: { 'x-tidetrace-launch-key': localLaunchKey }
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, closing: true });
    assert.deepEqual(await exited, { code: 0, signal: null });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('TideTrace API end-to-end: evidence, worker embedding, search, review, export and backup', async (t) => {
  const dataDir = tempDir('data');
  const publicDir = tempDir('public');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>TideTrace</title>');
  const app = createApp({ dataDir, publicDir, activeModel: 'test-dinov2' });
  const sseControllers = [];
  const sseStreams = [];
  registerTestCleanup(t, app, { controllers: sseControllers, readers: sseStreams });
  const address = await app.listen(0, '127.0.0.1');
  const base = address.url;

  const user = createUser(app.db, { username: 'reviewer', displayName: 'Reviewer', password: 'correct-horse-battery' });
  const worker = createWorkerToken(app.db, { name: 'test-worker', createdBy: user.id });
  const login = await jsonFetch(`${base}/api/auth/login`, {
    method: 'POST',
    body: { username: 'reviewer', password: 'correct-horse-battery' }
  });
  assert.equal(login.response.status, 200);
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const auth = { cookie };

  const me = await jsonFetch(`${base}/api/auth/me`, { headers: auth });
  assert.equal(me.body.user.username, 'reviewer');

  const createdProject = await jsonFetch(`${base}/api/projects`, {
    method: 'POST',
    headers: auth,
    body: { name: 'Engineering Integration Project', description: 'Uses synthetic vectors only for software testing.' }
  });
  assert.equal(createdProject.response.status, 201);
  const projectId = createdProject.body.project.id;

  async function registerWithInvite(role, username) {
    const invite = await jsonFetch(`${base}/api/projects/${projectId}/invites`, {
      method: 'POST',
      headers: auth,
      body: { role, ttlHours: 24 }
    });
    assert.equal(invite.response.status, 201);
    const registered = await jsonFetch(`${base}/api/auth/register`, {
      method: 'POST',
      body: {
        username,
        displayName: `${role} integration user`,
        password: 'correct-horse-battery',
        inviteCode: invite.body.invite.token
      }
    });
    assert.equal(registered.response.status, 201);
    return registered.response.headers.get('set-cookie').split(';')[0];
  }

  const recorderCookie = await registerWithInvite('recorder', 'integration-recorder');
  const reviewerCookie = await registerWithInvite('reviewer', 'integration-reviewer');
  const recorderAuth = { cookie: recorderCookie };
  const reviewerAuth = { cookie: reviewerCookie };

  const batchResponse = await jsonFetch(`${base}/api/projects/${projectId}/batches`, {
    method: 'POST',
    headers: auth,
    body: {
      code: 'B-001',
      areaName: 'Test Transect',
      areaM2: 100,
      durationMin: 20,
      latitude: 22.5,
      longitude: 114.2,
      surveyedAt: '2026-01-10T09:00:00Z'
    }
  });
  assert.equal(batchResponse.response.status, 201);
  const batchId = batchResponse.body.batch.id;

  const categoryResponse = await jsonFetch(`${base}/api/projects/${projectId}/categories`, {
    method: 'POST',
    headers: auth,
    body: { name: '未预设测试类', definition: 'Engineering-only category used to verify retrospective classification.' }
  });
  assert.equal(categoryResponse.response.status, 201);
  const categoryId = categoryResponse.body.category.id;

  const recorderReview = await jsonFetch(`${base}/api/items/not-a-real-item/review`, {
    method: 'POST',
    headers: recorderAuth,
    body: { state: 'unable_to_determine' }
  });
  assert.equal(recorderReview.response.status, 404);
  const recorderInvite = await jsonFetch(`${base}/api/projects/${projectId}/invites`, {
    method: 'POST',
    headers: recorderAuth,
    body: { role: 'recorder' }
  });
  assert.equal(recorderInvite.response.status, 403);
  const reviewerInvite = await jsonFetch(`${base}/api/projects/${projectId}/invites`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { role: 'recorder' }
  });
  assert.equal(reviewerInvite.response.status, 403);
  const reviewerReindex = await jsonFetch(`${base}/api/projects/${projectId}/reindex`, {
    method: 'POST',
    headers: reviewerAuth,
    body: {}
  });
  assert.equal(reviewerReindex.response.status, 403);

  const sseAbort = new AbortController();
  sseControllers.push(sseAbort);
  const workerStreamResponse = await fetch(`${base}/api/worker/events`, {
    headers: { authorization: `Bearer ${worker.token}` },
    signal: sseAbort.signal
  });
  assert.equal(workerStreamResponse.status, 200);
  const workerEvents = sseReader(workerStreamResponse);
  sseStreams.push(workerEvents);

  const uploadMeta = {
    clientId: 'client-fixture-001',
    batchId,
    filename: 'engineering-fixture.png',
    mime: 'image/png',
    sha256: cryptoHash(TINY_PNG),
    capturedAt: '2026-01-10T09:15:00Z',
    quality: { blurScore: 120, syntheticEngineeringFixture: true }
  };
  const upload = await jsonFetch(`${base}/api/projects/${projectId}/items/upload`, {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'image/png',
      'x-tidetrace-meta': b64json(uploadMeta)
    },
    body: TINY_PNG
  });
  assert.equal(upload.response.status, 201);
  assert.equal(upload.body.duplicate, false);
  const itemId = upload.body.item.id;

  const duplicate = await jsonFetch(`${base}/api/projects/${projectId}/items/upload`, {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'image/png',
      'x-tidetrace-meta': b64json({ ...uploadMeta, clientId: 'different-client-same-image' })
    },
    body: TINY_PNG
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.item.id, itemId);

  const embedEvent = await workerEvents.nextEvent();
  assert.equal(embedEvent.event, 'job');
  assert.equal(embedEvent.data.kind, 'embed_item');
  assert.equal(embedEvent.data.itemId, itemId);

  const workerImage = await fetch(`${base}${embedEvent.data.imageUrl}`, {
    headers: { authorization: `Bearer ${worker.token}` }
  });
  assert.equal(workerImage.status, 200);
  assert.deepEqual(Buffer.from(await workerImage.arrayBuffer()), TINY_PNG);

  const vectorA = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const embedResult = await jsonFetch(`${base}/api/worker/jobs/${embedEvent.data.id}/result`, {
    method: 'POST',
    headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json' },
    body: { model: 'test-dinov2', vector: vectorA, dimension: vectorA.length }
  });
  assert.equal(embedResult.response.status, 200);
  assert.equal(embedResult.body.status, 'completed');
  assert.equal(embedResult.body.duplicate, undefined);
  const embedDuplicate = await jsonFetch(`${base}/api/worker/jobs/${embedEvent.data.id}/result`, {
    method: 'POST',
    headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json' },
    body: { model: 'test-dinov2', vector: vectorA, dimension: vectorA.length }
  });
  assert.equal(embedDuplicate.response.status, 200);
  assert.equal(embedDuplicate.body.duplicate, true);

  const searchAbort = new AbortController();
  sseControllers.push(searchAbort);
  const projectEventsResponse = await fetch(`${base}/api/projects/${projectId}/events`, {
    headers: { cookie },
    signal: searchAbort.signal
  });
  const projectEvents = sseReader(projectEventsResponse);
  sseStreams.push(projectEvents);

  const searchCreate = await jsonFetch(`${base}/api/projects/${projectId}/search-jobs`, {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'image/png',
      'x-tidetrace-meta': b64json({ topK: 20, filters: { area: 'Test Transect' } })
    },
    body: TINY_PNG
  });
  assert.equal(searchCreate.response.status, 202);
  const searchJobId = searchCreate.body.job.id;
  const searchEvent = await workerEvents.nextEvent();
  assert.equal(searchEvent.data.kind, 'search_query');
  assert.equal(searchEvent.data.id, searchJobId);

  const queryVector = [...vectorA];
  queryVector[1] = 0.1;
  const queryResult = await jsonFetch(`${base}/api/worker/jobs/${searchJobId}/result`, {
    method: 'POST',
    headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json' },
    body: { model: 'test-dinov2', vector: queryVector }
  });
  assert.equal(queryResult.response.status, 200);
  assert.equal(queryResult.body.candidateCount, 1);

  const searchStatus = await jsonFetch(`${base}/api/search-jobs/${searchJobId}`, { headers: auth });
  assert.equal(searchStatus.body.job.status, 'completed');
  assert.equal(searchStatus.body.job.result.candidates[0].itemId, itemId);
  assert.ok(searchStatus.body.job.result.candidates[0].similarity > 0.99);
  assert.equal(searchStatus.body.job.result.metricDisclaimer.includes('not an identification probability'), true);
  assert.equal('similarityPercent' in searchStatus.body.job.result.candidates[0], false);
  assert.equal(searchStatus.body.job.result.scoreSummary.twentieth, null);
  assert.ok(searchStatus.body.job.result.scoreSummary.top > 0.99);
  const pendingQueue = await jsonFetch(`${base}/api/projects/${projectId}/review-queue`, { headers: auth });
  assert.equal(pendingQueue.response.status, 200);
  assert.ok(pendingQueue.body.jobs.some((job) => job.id === searchJobId && job.pendingCount === 1));

  const recorderReviewExisting = await jsonFetch(`${base}/api/items/${itemId}/review`, {
    method: 'POST',
    headers: recorderAuth,
    body: { state: 'unable_to_determine' }
  });
  assert.equal(recorderReviewExisting.response.status, 403);
  const recorderFeedback = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/feedback`, {
    method: 'POST',
    headers: recorderAuth,
    body: { decision: 'uncertain', itemId }
  });
  assert.equal(recorderFeedback.response.status, 403);

  const searchQueued = await projectEvents.nextEvent();
  assert.equal(searchQueued.event, 'search_queued');
  const searchReady = await projectEvents.nextEvent();
  assert.equal(searchReady.event, 'search_ready');

  const review = await jsonFetch(`${base}/api/items/${itemId}/review`, {
    method: 'POST',
    headers: auth,
    body: { state: 'human_confirmed', categoryId, note: 'Human verification completed.' }
  });
  assert.equal(review.response.status, 200);
  assert.equal(review.body.item.state, 'human_confirmed');
  const revisionId = review.body.revisionId;

  const bbox = await jsonFetch(`${base}/api/items/${itemId}`, {
    method: 'PATCH',
    headers: auth,
    body: { bbox: [0.1, 0.1, 0.8, 0.8], note: 'Manual box recorded.' }
  });
  assert.equal(bbox.response.status, 200);
  assert.deepEqual(bbox.body.item.bbox, [0.1, 0.1, 0.8, 0.8]);

  const detail = await jsonFetch(`${base}/api/items/${itemId}`, { headers: auth });
  assert.ok(detail.body.revisions.length >= 3);
  assert.equal(detail.body.item.hasEmbedding, true);
  assert.equal(detail.body.item.embeddingModels.length, 1);

  const revert = await jsonFetch(`${base}/api/revisions/${revisionId}/revert`, {
    method: 'POST',
    headers: auth,
    body: {}
  });
  assert.equal(revert.response.status, 200);
  assert.equal(revert.body.item.state, 'unclassified');
  assert.equal(revert.body.item.bbox, null);

  const overview = await jsonFetch(`${base}/api/projects/${projectId}/overview`, { headers: auth });
  assert.equal(overview.body.report.summary.total, 1);
  assert.equal(overview.body.report.categoryCounts[0].count, 0);
  assert.ok(overview.body.report.caveats.some((item) => item.includes('fewer than 30')));

  const retrospective = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/feedback`, {
    method: 'POST',
    headers: reviewerAuth,
    body: {
      decision: 'confirmed',
      itemId,
      categoryId,
      applyToItem: true,
      applyState: 'human_confirmed',
      note: 'Reviewer confirmed candidate and reclassified the historical item.'
    }
  });
  assert.equal(retrospective.response.status, 200);
  assert.ok(retrospective.body.revisionId > 0);
  const afterRetrospective = await jsonFetch(`${base}/api/projects/${projectId}/overview`, { headers: auth });
  assert.equal(afterRetrospective.body.report.summary.human_confirmed, 1);
  assert.equal(afterRetrospective.body.report.categoryCounts.find((row) => row.categoryId === categoryId).count, 1);

  const favorite = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/favorites`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { itemId, favorite: true }
  });
  assert.equal(favorite.response.status, 200);
  assert.equal(favorite.body.favorites.length, 1);
  const unfavorite = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/favorites`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { itemId, favorite: false }
  });
  assert.equal(unfavorite.body.favorites.length, 0);

  // A later manual edit must block automatic undo instead of silently
  // detaching the search confirmation from its original undo snapshot.
  const laterEdit = await jsonFetch(`${base}/api/items/${itemId}`, {
    method: 'PATCH',
    headers: auth,
    body: { note: 'Later manual edit that must not be silently overwritten.' }
  });
  assert.equal(laterEdit.response.status, 200);
  const conflict = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/feedback`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { decision: 'excluded', itemId }
  });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.body.error.code, 'later_changes_exist');
  const laterRevisions = await jsonFetch(`${base}/api/items/${itemId}`, { headers: auth });
  const latestLaterRevision = laterRevisions.body.revisions.find((entry) =>
    entry.action === 'item_details_updated'
  );
  assert.ok(latestLaterRevision);
  const restoreAppliedState = await jsonFetch(`${base}/api/revisions/${latestLaterRevision.id}/revert`, {
    method: 'POST',
    headers: auth,
    body: {}
  });
  assert.equal(restoreAppliedState.response.status, 200);
  assert.equal(restoreAppliedState.body.item.state, 'human_confirmed');

  const excluded = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/feedback`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { decision: 'excluded', itemId, note: 'Candidate exclusion recorded as feedback.' }
  });
  assert.equal(excluded.response.status, 200);
  assert.equal(excluded.body.feedback.find((entry) => entry.itemId === itemId).decision, 'excluded');
  assert.equal(excluded.body.undo.reverted, true);
  const afterExcluded = await jsonFetch(`${base}/api/projects/${projectId}/overview`, { headers: auth });
  assert.equal(afterExcluded.body.report.summary.human_confirmed, 0);
  assert.equal(afterExcluded.body.report.categoryCounts.find((row) => row.categoryId === categoryId).count, 0);

  const uncertain = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/feedback`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { decision: 'uncertain', itemId, note: 'Reviewer cannot determine from this view.' }
  });
  assert.equal(uncertain.response.status, 200);
  assert.equal(uncertain.body.feedback.find((entry) => entry.itemId === itemId).decision, 'uncertain');
  const cleared = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/feedback`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { decision: 'clear', itemId }
  });
  assert.equal(cleared.response.status, 200);
  assert.equal(cleared.body.feedback.some((entry) => entry.itemId === itemId), false);

  const withdrawn = await jsonFetch(`${base}/api/items/${itemId}/withdraw`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { note: 'Integration check: withdrawn items leave statistics.' }
  });
  assert.equal(withdrawn.response.status, 200);
  const afterWithdraw = await jsonFetch(`${base}/api/projects/${projectId}/overview`, { headers: auth });
  assert.equal(afterWithdraw.body.report.summary.total, 0);
  assert.equal(afterWithdraw.body.report.summary.withdrawn, 1);
  assert.equal(afterWithdraw.body.report.categoryCounts.find((row) => row.categoryId === categoryId).count, 0);

  const restoredItem = await jsonFetch(`${base}/api/items/${itemId}/restore`, {
    method: 'POST',
    headers: reviewerAuth,
    body: {}
  });
  assert.equal(restoredItem.response.status, 200);
  const afterRestore = await jsonFetch(`${base}/api/projects/${projectId}/overview`, { headers: auth });
  assert.equal(afterRestore.body.report.summary.total, 1);
  assert.equal(afterRestore.body.report.summary.withdrawn, 0);
  assert.equal(afterRestore.body.report.categoryCounts.find((row) => row.categoryId === categoryId).count, 0);

  const noMatch = await jsonFetch(`${base}/api/search-jobs/${searchJobId}/feedback`, {
    method: 'POST',
    headers: reviewerAuth,
    body: { decision: 'excluded_all', note: 'Human review found no matching item.' }
  });
  assert.equal(noMatch.response.status, 200);
  assert.ok(noMatch.body.feedback.some((entry) => entry.decision === 'excluded_all'));
  const noMatchJob = await jsonFetch(`${base}/api/search-jobs/${searchJobId}`, { headers: reviewerAuth });
  assert.equal(noMatchJob.body.job.reviewState, 'human_marked_no_match');
  assert.equal(noMatchJob.body.job.feedback.some((entry) => entry.decision === 'excluded_all'), true);

  const csv = await fetch(`${base}/api/projects/${projectId}/reports/export.csv`, { headers: { cookie } });
  assert.equal(csv.status, 200);
  const csvText = await csv.text();
  assert.ok(csvText.includes(itemId));
  assert.ok(csvText.includes('Original filename'.replace(' ', '_').toLowerCase()) || csvText.includes('original_filename'));

  const pdf = await fetch(`${base}/api/projects/${projectId}/reports/export.pdf`, { headers: { cookie } });
  assert.equal(pdf.status, 200);
  const pdfBytes = Buffer.from(await pdf.arrayBuffer());
  assert.equal(pdfBytes.subarray(0, 8).toString('ascii'), '%PDF-1.4');
  assert.ok(pdfBytes.includes(Buffer.from('TideTrace Evidence Report')));

  const systemStatus = await jsonFetch(`${base}/api/system/status`, { headers: auth });
  assert.equal(systemStatus.response.status, 200);
  assert.equal(systemStatus.body.app.version, '0.3.0');
  assert.equal(systemStatus.body.runtime.mode, 'production');
  assert.equal(systemStatus.body.model.activeModel, 'test-dinov2');
  assert.equal(typeof systemStatus.body.storage.dataBytes, 'number');

  workerEvents.cancel();
  projectEvents.cancel();
  sseAbort.abort();
  searchAbort.abort();
  await app.close();

  const backupRoot = tempDir('backups');
  const backup = createBackup({ dataDir, outputRoot: backupRoot });
  assert.ok(backup.manifest.files.some((file) => file.path === 'database.sqlite'));
  assert.ok(backup.manifest.files.some((file) => file.path.startsWith('uploads/images/')));
  assert.equal(verifyBackup(backup.backupDir).format, 'tidetrace-backup-v1');

  const restoredDir = tempDir('restored-empty');
  fs.rmSync(restoredDir, { recursive: true, force: true });
  const restored = restoreBackup({ backupDir: backup.backupDir, targetDir: restoredDir });
  assert.ok(restored.files >= 3);
  const restoredApp = createApp({ dataDir: restoredDir, publicDir, activeModel: 'test-dinov2' });
  const restoredAddress = await restoredApp.listen(0, '127.0.0.1');
  const integrity = restoredApp.db.prepare('PRAGMA integrity_check').get();
  assert.equal(Object.values(integrity)[0], 'ok');
  const restoredLogin = await jsonFetch(`${restoredAddress.url}/api/auth/login`, {
    method: 'POST',
    body: { username: 'reviewer', password: 'correct-horse-battery' }
  });
  assert.equal(restoredLogin.response.status, 200);
  const restoredCookie = restoredLogin.response.headers.get('set-cookie').split(';')[0];
  const restoredOverview = await jsonFetch(`${restoredAddress.url}/api/projects/${projectId}/overview`, {
    headers: { cookie: restoredCookie }
  });
  assert.equal(restoredOverview.body.report.summary.total, 1);
  await restoredApp.close();
});

test('one grid original creates nine independent evidence records without whole-image SHA deduplication', async (t) => {
  const dataDir = tempDir('grid-data');
  const publicDir = tempDir('grid-public');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>TideTrace</title>');
  const app = createApp({ dataDir, publicDir, activeModel: 'test-dinov2' });
  const workerAbort = new AbortController();
  let workerEvents = null;
  registerTestCleanup(t, app, { controllers: [workerAbort], readers: [] });
  const address = await app.listen(0, '127.0.0.1');
  const base = address.url;
  const user = createUser(app.db, {
    username: 'grid-reviewer',
    displayName: 'Grid Reviewer',
    password: 'correct-horse-battery'
  });
  const worker = createWorkerToken(app.db, { name: 'grid-worker', createdBy: user.id });
  const login = await jsonFetch(`${base}/api/auth/login`, {
    method: 'POST',
    body: { username: 'grid-reviewer', password: 'correct-horse-battery' }
  });
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const auth = { cookie };
  const project = await jsonFetch(`${base}/api/projects`, {
    method: 'POST',
    headers: auth,
    body: { name: 'Grid Migration Project' }
  });
  const projectId = project.body.project.id;
  const batch = await jsonFetch(`${base}/api/projects/${projectId}/batches`, {
    method: 'POST',
    headers: auth,
    body: { code: 'GRID-001', areaName: 'Fiducial Test Area', surveyedAt: '2026-12-30T08:00:00Z' }
  });
  const workerResponse = await fetch(`${base}/api/worker/events`, {
    headers: { authorization: `Bearer ${worker.token}` },
    signal: workerAbort.signal
  });
  workerEvents = sseReader(workerResponse);
  t.after(() => workerEvents.cancel());
  const corners = [
    { x: 0.1, y: 0.1 },
    { x: 0.9, y: 0.1 },
    { x: 0.9, y: 0.9 },
    { x: 0.1, y: 0.9 }
  ];
  const cells = Array.from({ length: 9 }, (_, index) => {
    const row = Math.floor(index / 3);
    const column = index % 3;
    const x = 0.1 + column * (0.8 / 3);
    const y = 0.1 + row * (0.8 / 3);
    const size = 0.8 / 3;
    return {
      slot: index + 1,
      status: index === 8 ? 'abnormal' : 'ok',
      occupied: true,
      polygon: [
        { x, y },
        { x: x + size, y },
        { x: x + size, y: y + size },
        { x, y: y + size }
      ],
      quality: { engineeringFixture: true }
    };
  });
  const grid = {
    markerSpec: 'tidetrace-four-squares-v1',
    corners,
    rectified: { width: 900, height: 900, inset: 0.012, cuts: [0.25, 0.7, 0.3, 0.68] },
    detection: { method: 'engineering_fixture', confidence: 0.9, manualAdjusted: false },
    cells
  };
  const meta = {
    clientId: 'grid-client-fixture',
    batchId: batch.body.batch.id,
    filename: 'one-original-nine-items.png',
    mime: 'image/png',
    sha256: cryptoHash(TINY_PNG),
    capturedAt: '2026-12-30T08:30:00Z',
    quality: { syntheticEngineeringFixture: true },
    grid
  };
  const created = await jsonFetch(`${base}/api/projects/${projectId}/items/grid`, {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'image/png',
      'x-tidetrace-meta': b64json(meta)
    },
    body: TINY_PNG
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.items.length, 9);
  assert.equal(new Set(created.body.items.map((item) => item.id)).size, 9);
  assert.equal(new Set(created.body.items.map((item) => item.image_sha256)).size, 1);
  assert.equal(new Set(created.body.items.map((item) => item.source_image_id)).size, 1);
  assert.deepEqual(created.body.items.map((item) => item.grid_slot).sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(created.body.items[8].segmentation.status, 'abnormal');
  assert.deepEqual(created.body.items[0].segmentation.rectified.cuts, [0.25, 0.7, 0.3, 0.68]);
  assert.ok(
    Math.abs(created.body.items[0].segmentation.rectifiedRect[2] - 0.244) < 0.00001,
    `unexpected rectified cell: ${JSON.stringify(created.body.items[0].segmentation.rectifiedRect)}`
  );
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM source_images').get().count, 1);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM items').get().count, 9);

  for (let index = 0; index < 9; index += 1) {
    const event = await workerEvents.nextEvent();
    assert.equal(event.event, 'job');
    assert.equal(event.data.kind, 'embed_item');
    assert.equal(event.data.input.type, 'rectified_grid_cell');
    assert.equal(event.data.input.corners.length, 4);
    assert.equal(event.data.input.cellRect.length, 4);
    if (index === 0) {
      assert.ok(Math.abs(event.data.input.cellRect[2] - 0.244) < 0.00001);
    }
  }
  const firstItem = created.body.items[0];
  const firstJobId = created.body.embeddingJobIds[0];
  const derivedDisplayImage = Buffer.concat([TINY_PNG, Buffer.from('display-only-grid-crop')]);
  const corrected = await jsonFetch(`${base}/api/items/${firstItem.id}/corrected`, {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'image/png'
    },
    body: derivedDisplayImage
  });
  assert.equal(corrected.response.status, 201);
  assert.equal(corrected.body.embeddingJobId, null);
  assert.equal(corrected.body.sha256, cryptoHash(derivedDisplayImage));
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE kind = 'embed_item'").get().count, 9);
  assert.equal(app.db.prepare("SELECT status FROM jobs WHERE id = ?").get(firstJobId).status, 'dispatched');
  const workerSourceImage = await fetch(`${base}/api/worker/jobs/${firstJobId}/image`, {
    headers: { authorization: `Bearer ${worker.token}` }
  });
  assert.equal(workerSourceImage.status, 200);
  assert.deepEqual(Buffer.from(await workerSourceImage.arrayBuffer()), TINY_PNG,
    'grid inference must use the immutable full original plus coordinates, never the display crop again');
  const duplicate = await jsonFetch(`${base}/api/projects/${projectId}/items/grid`, {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'image/png',
      'x-tidetrace-meta': b64json({ ...meta, clientId: 'different-client-same-original' })
    },
    body: TINY_PNG
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.body.duplicate, true);
  assert.equal(duplicate.body.items.length, 9);
  workerEvents.cancel();
  workerAbort.abort();
  await app.close();
});

test('pinned ONNX model rejects missing or mismatched real-inference evidence', async (t) => {
  const dataDir = tempDir('evidence-data');
  const publicDir = tempDir('evidence-public');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>TideTrace</title>');
  const app = createApp({ dataDir, publicDir, activeModel: 'dinov2-small-onnx' });
  const workerAbort = new AbortController();
  registerTestCleanup(t, app, { controllers: [workerAbort] });
  const address = await app.listen(0, '127.0.0.1');
  const base = address.url;
  const user = createUser(app.db, {
    username: 'evidence-reviewer',
    displayName: 'Evidence Reviewer',
    password: 'correct-horse-battery'
  });
  const worker = createWorkerToken(app.db, { name: 'evidence-worker', createdBy: user.id });
  const login = await jsonFetch(`${base}/api/auth/login`, {
    method: 'POST',
    body: { username: 'evidence-reviewer', password: 'correct-horse-battery' }
  });
  const auth = { cookie: login.response.headers.get('set-cookie').split(';')[0] };
  const project = await jsonFetch(`${base}/api/projects`, {
    method: 'POST',
    headers: auth,
    body: { name: 'Evidence Gate Project' }
  });
  const projectId = project.body.project.id;
  const batch = await jsonFetch(`${base}/api/projects/${projectId}/batches`, {
    method: 'POST',
    headers: auth,
    body: { code: 'EV-001', areaName: 'Evidence Gate Area', surveyedAt: '2026-01-01T12:00:00.000Z' }
  });
  const workerResponse = await fetch(`${base}/api/worker/events`, {
    headers: { authorization: `Bearer ${worker.token}` },
    signal: workerAbort.signal
  });
  const workerEvents = sseReader(workerResponse);
  t.after(() => workerEvents.cancel());
  const vector = Array.from({ length: 384 }, (_, index) => index === 0 ? 1 : 0);

  async function uploadAndDispatch(label) {
    const image = Buffer.concat([TINY_PNG, Buffer.from(`-${label}`)]);
    const upload = await jsonFetch(`${base}/api/projects/${projectId}/items/upload`, {
      method: 'POST',
      headers: {
        ...auth,
        'content-type': 'image/png',
        'x-tidetrace-meta': b64json({
          clientId: `evidence-${label}`,
          batchId: batch.body.batch.id,
          filename: `${label}.png`,
          sha256: cryptoHash(image)
        })
      },
      body: image
    });
    assert.equal(upload.response.status, 201);
    const event = await workerEvents.nextEvent();
    assert.equal(event.data.kind, 'embed_item');
    return { image, itemId: upload.body.item.id, jobId: event.data.id };
  }

  async function submit(jobId, evidence) {
    return jsonFetch(`${base}/api/worker/jobs/${jobId}/result`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${worker.token}`,
        'content-type': 'application/json'
      },
      body: {
        model: 'dinov2-small-onnx',
        vector,
        dimension: 384,
        evidence
      }
    });
  }

  const missing = await uploadAndDispatch('missing');
  const missingResult = await submit(missing.jobId);
  assert.equal(missingResult.response.status, 422);
  assert.equal(missingResult.body.error.code, 'invalid_inference_evidence');

  const wrongModel = await uploadAndDispatch('wrong-model');
  const wrongModelResult = await submit(wrongModel.jobId, {
    kind: 'onnxruntime_real_image_inference',
    runtime: 'onnxruntime-1.20.1',
    modelSha256: '0'.repeat(64),
    imageSha256: cryptoHash(wrongModel.image),
    inferenceMs: 12.5
  });
  assert.equal(wrongModelResult.response.status, 422);
  assert.match(wrongModelResult.body.error.message, /pinned DINOv2-small ONNX model/);

  const wrongImage = await uploadAndDispatch('wrong-image');
  const wrongImageResult = await submit(wrongImage.jobId, {
    kind: 'onnxruntime_real_image_inference',
    runtime: 'onnxruntime-1.20.1',
    modelSha256: PINNED_MODEL_SHA256,
    imageSha256: 'f'.repeat(64),
    inferenceMs: 12.5
  });
  assert.equal(wrongImageResult.response.status, 422);
  assert.match(wrongImageResult.body.error.message, /exact bytes served/);

  const valid = await uploadAndDispatch('valid');
  const validResult = await submit(valid.jobId, {
    kind: 'onnxruntime_real_image_inference',
    runtime: 'onnxruntime-1.20.1',
    modelSha256: PINNED_MODEL_SHA256,
    imageSha256: cryptoHash(valid.image),
    inferenceMs: 123.456,
    regionApplied: false
  });
  assert.equal(validResult.response.status, 200);
  assert.equal(validResult.body.status, 'completed');
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM embeddings').get().count, 1);
  const stored = JSON.parse(app.db.prepare('SELECT result_json FROM jobs WHERE id = ?').get(valid.jobId).result_json);
  assert.equal(stored.evidence.runtime, 'onnxruntime-1.20.1');
  assert.equal(stored.evidence.inferenceMs, 123.46);
  workerEvents.cancel();
  workerAbort.abort();
  await app.close();
});

test('TideTrace rejects worker embeddings with the wrong dimension for the active model', async (t) => {
  const dataDir = tempDir('model-dimension-data');
  const publicDir = tempDir('model-dimension-public');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>TideTrace</title>');
  const app = createApp({ dataDir, publicDir, activeModel: 'dinov2-small-onnx' });
  const workerAbort = new AbortController();
  registerTestCleanup(t, app, { controllers: [workerAbort] });
  const address = await app.listen(0, '127.0.0.1');
  const base = address.url;

  const user = createUser(app.db, {
    username: 'dimension-reviewer',
    displayName: 'Dimension Reviewer',
    password: 'correct-horse-battery'
  });
  const worker = createWorkerToken(app.db, { name: 'dimension-worker', createdBy: user.id });
  const login = await jsonFetch(`${base}/api/auth/login`, {
    method: 'POST',
    body: { username: 'dimension-reviewer', password: 'correct-horse-battery' }
  });
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const auth = { cookie };
  const project = await jsonFetch(`${base}/api/projects`, {
    method: 'POST',
    headers: auth,
    body: { name: 'Dimension Validation Project' }
  });
  const projectId = project.body.project.id;
  const batch = await jsonFetch(`${base}/api/projects/${projectId}/batches`, {
    method: 'POST',
    headers: auth,
    body: {
      code: 'DIM-001',
      areaName: 'Dimension Test Area',
      surveyedAt: '2026-01-01T12:00:00.000Z'
    }
  });

  const workerResponse = await fetch(`${base}/api/worker/events`, {
    headers: { authorization: `Bearer ${worker.token}` },
    signal: workerAbort.signal
  });
  const workerEvents = sseReader(workerResponse);
  t.after(() => workerEvents.cancel());
  const upload = await jsonFetch(`${base}/api/projects/${projectId}/items/upload`, {
    method: 'POST',
    headers: {
      ...auth,
      'content-type': 'image/png',
      'x-tidetrace-meta': b64json({
        clientId: 'dimension-client',
        batchId: batch.body.batch.id,
        filename: 'tiny.png',
        sha256: cryptoHash(TINY_PNG)
      })
    },
    body: TINY_PNG
  });
  assert.equal(upload.response.status, 201);
  const event = await workerEvents.nextEvent();
  const invalidResult = await jsonFetch(`${base}/api/worker/jobs/${event.data.id}/result`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${worker.token}`,
      'content-type': 'application/json'
    },
    body: {
      model: 'dinov2-small-onnx',
      vector: new Array(32).fill(0).map((_, index) => index === 0 ? 1 : 0),
      dimension: 32
    }
  });

  assert.equal(invalidResult.response.status, 422);
  assert.equal(invalidResult.body.error.code, 'invalid_embedding');
  assert.match(invalidResult.body.error.message, /does not match dinov2-small-onnx \(384\)/);
  workerEvents.cancel();
  workerAbort.abort();
  await app.close();
});

function cryptoHash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

