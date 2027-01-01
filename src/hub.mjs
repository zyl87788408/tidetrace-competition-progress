import { nowIso, parseJson } from './util.mjs';

function finishSse(res) {
  try {
    res.end();
  } catch {
    // Client already closed.
  }
}

export class EventHub {
  constructor(db, activeModel = 'dinov2-small-onnx') {
    this.db = db;
    this.activeModel = activeModel;
    this.workers = new Set();
    this.projects = new Map();
    this.heartbeat = setInterval(() => {
      const ping = `: heartbeat ${Date.now()}\n\n`;
      for (const client of this.workers) {
        try {
          client.res.write(ping);
        } catch {
          this.removeWorker(client);
        }
      }
      for (const clients of this.projects.values()) {
        for (const res of clients) {
          try {
            res.write(ping);
          } catch {
            clients.delete(res);
          }
        }
      }
    }, 15000);
    this.heartbeat.unref?.();
  }

  configureSse(res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.write('retry: 3000\n\n');
  }

  addWorker(res, worker) {
    const client = { res, worker, connectedAt: nowIso() };
    this.workers.add(client);
    this.configureSse(res);
    this.touchWorker(worker.id);
    res.on('close', () => this.removeWorker(client));
    this.notifyWorkerStatus();
    this.dispatchPending(worker.id);
    return client;
  }

  removeWorker(client) {
    const removed = this.workers.delete(client);
    this.touchWorker(client.worker.id);
    if (removed) this.notifyWorkerStatus();
  }

  touchWorker(workerId) {
    const now = nowIso();
    try {
      this.db.prepare('UPDATE worker_tokens SET last_seen_at = ? WHERE id = ?').run(now, workerId);
    } catch {
      // Shutdown may close the database before connections.
    }
  }

  workerConnectionCount() {
    return this.workers.size;
  }

  notifyWorkerStatus() {
    let projects = [];
    try {
      projects = this.db.prepare('SELECT id FROM projects').all();
    } catch {
      return;
    }
    for (const project of projects) {
      this.emitProject(project.id, 'worker_status', { connections: this.workers.size });
    }
  }

  addProject(projectId, res) {
    if (!this.projects.has(projectId)) this.projects.set(projectId, new Set());
    this.projects.get(projectId).add(res);
    this.configureSse(res);
    res.on('close', () => {
      this.projects.get(projectId)?.delete(res);
    });
  }

  emitProject(projectId, event, data) {
    const clients = this.projects.get(projectId);
    if (!clients) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...clients]) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }

  dispatchPending(onlyWorkerId = null) {
    const now = nowIso();
    this.db.prepare(`
      UPDATE jobs
      SET status = 'queued', worker_token_id = NULL, lease_expires_at = NULL
      WHERE status = 'dispatched' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
    `).run(now);

    const queue = this.db.prepare(`
      SELECT * FROM jobs
      WHERE status = 'queued'
      ORDER BY created_at ASC
      LIMIT 50
    `).all();
    for (const job of queue) {
      const worker = this.pickWorker(onlyWorkerId);
      if (!worker) break;
      this.dispatchOne(job, worker.worker);
    }
  }

  pickWorker(preferredId = null) {
    if (preferredId) {
      for (const client of this.workers) {
        if (client.worker.id === preferredId) return client;
      }
    }
    return this.workers.values().next().value || null;
  }

  dispatchOne(job, worker) {
    const now = nowIso();
    const lease = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const result = this.db.prepare(`
      UPDATE jobs
      SET status = 'dispatched', worker_token_id = ?, dispatched_at = ?, lease_expires_at = ?,
        attempts = attempts + 1
      WHERE id = ? AND status = 'queued'
    `).run(worker.id, now, lease, job.id);
    if (!result.changes) return false;

    const fresh = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
    let input = null;
    if (fresh.kind === 'embed_item' && fresh.item_id) {
      const item = this.db.prepare('SELECT segmentation_json FROM items WHERE id = ?').get(fresh.item_id);
      const segmentation = parseJson(item?.segmentation_json, null);
      if (segmentation?.corners && segmentation?.rectified && segmentation?.rectifiedRect) {
        input = {
          type: 'rectified_grid_cell',
          corners: segmentation.corners,
          rectified: segmentation.rectified,
          cellRect: segmentation.rectifiedRect
        };
      }
    }
    const payload = {
      event: 'job',
      data: JSON.stringify({
        id: fresh.id,
        kind: fresh.kind,
        projectId: fresh.project_id,
        itemId: fresh.item_id,
        model: this.activeModel,
        imageUrl: `/api/worker/jobs/${encodeURIComponent(fresh.id)}/image`,
        input,
        createdAt: fresh.created_at
      })
    };
    let delivered = false;
    for (const client of [...this.workers]) {
      if (client.worker.id !== worker.id) continue;
      try {
        client.res.write(`event: ${payload.event}\ndata: ${payload.data}\n\n`);
        delivered = true;
      } catch {
        this.removeWorker(client);
      }
    }
    if (!delivered) {
      this.db.prepare(`
        UPDATE jobs SET status = 'queued', worker_token_id = NULL, lease_expires_at = NULL
        WHERE id = ? AND status = 'dispatched'
      `).run(job.id);
    }
    return delivered;
  }

  notifyNewJob(jobId) {
    this.dispatchPending();
  }

  close() {
    clearInterval(this.heartbeat);
    for (const client of this.workers) finishSse(client.res);
    for (const clients of this.projects.values()) {
      for (const res of clients) finishSse(res);
    }
    this.workers.clear();
    this.projects.clear();
  }
}

