import { csvEscape, nowIso } from './util.mjs';

export function buildCsv(project, items, batches, categories) {
  const batchMap = new Map(batches.map((batch) => [batch.id, batch]));
  const categoryMap = new Map(categories.map((category) => [category.id, category]));
  const headers = [
    'item_id', 'item_code', 'state', 'category_id', 'category_name', 'category_definition',
    'captured_at', 'batch_id', 'batch_code', 'area_name', 'area_m2', 'duration_min',
    'latitude', 'longitude', 'image_sha256', 'original_filename', 'image_bytes',
    'blur_score', 'duplicate_hint', 'bbox_json', 'note', 'withdrawn_at', 'project_id'
  ];
  const lines = [headers.join(',')];
  for (const item of items) {
    const batch = batchMap.get(item.batch_id) || {};
    const category = categoryMap.get(item.category_id) || {};
    const quality = JSON.parse(item.quality_json || '{}');
    lines.push([
      item.id, item.item_code, item.state, item.category_id, category.name,
      category.definition, item.captured_at, item.batch_id, batch.code, batch.area_name,
      batch.area_m2, batch.duration_min, item.latitude, item.longitude,
      item.image_sha256, item.original_filename, item.image_bytes,
      quality.blurScore ?? '', quality.duplicateHint ?? '', item.bbox_json,
      item.note, item.withdrawn_at, item.project_id
    ].map(csvEscape).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

function pdfEscape(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '?')
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
}

function wrapAscii(text, width = 92) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > width) {
      if (current) lines.push(current);
      current = word.slice(0, width);
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

export function buildPdf(project, report) {
  const generatedAt = nowIso();
  const lines = [
    'TideTrace Evidence Report',
    `Project: ${project.name || project.id}`,
    `Generated: ${generatedAt}`,
    `Project ID: ${project.id}`,
    '',
    'SUMMARY',
    `Archive items: ${report.summary.total}`,
    `Human confirmed: ${report.summary.human_confirmed}`,
    `AI candidate: ${report.summary.ai_candidate}`,
    `Unable to determine: ${report.summary.unable_to_determine}`,
    `Unclassified: ${report.summary.unclassified}`,
    `Withdrawn: ${report.summary.withdrawn}`,
    `Batches: ${report.summary.batches}`,
    `Categories: ${report.summary.categories}`,
    '',
    'CONFIRMED COUNTS AND EVIDENCE ITEM IDS',
    ...report.categoryCounts.map((row) => {
      const label = /^[\x20-\x7E]+$/.test(row.name) ? row.name : row.categoryId;
      const ids = row.itemIds.join(', ');
      return `- ${label}: ${row.count} | ${ids}`;
    }),
    '',
    'BATCH SUMMARY',
    ...report.batchCounts.map((row) =>
      `- ${row.batchCode} | ${row.areaName} | items=${row.total} | confirmed=${row.confirmed} | area_m2=${row.areaM2 ?? 'unknown'} | duration_min=${row.durationMin ?? 'unknown'}`
    ),
    '',
    'EVIDENCE RULES',
    'Every number maps to item IDs above. Original images are immutable and stored by SHA-256.',
    'Similarity scores are candidate-ranking values and are not identification accuracy.',
    'Missing sampling area or small samples must not be used to infer pollution sources.',
    'Chinese category labels are preserved in CSV and the HTML print report; this canonical PDF uses IDs for non-ASCII labels.'
  ];

  const pageLines = [];
  let current = [];
  for (const raw of lines) {
    for (const line of wrapAscii(raw)) {
      if (current.length >= 48) {
        pageLines.push(current);
        current = [];
      }
      current.push(line);
    }
  }
  if (current.length) pageLines.push(current);
  if (!pageLines.length) pageLines.push(['TideTrace Evidence Report']);

  const objects = [];
  const addObject = (body) => {
    objects.push(body);
    return objects.length;
  };
  const fontId = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds = [];
  const contentIds = [];
  for (const page of pageLines) {
    const escaped = page.map((line, index) => {
      const size = index === 0 && page === pageLines[0] ? 16 : 10;
      const y = 790 - index * 16 - (size === 16 ? 4 : 0);
      return `BT /F1 ${size} Tf 44 ${y} Td (${pdfEscape(line)}) Tj ET`;
    }).join('\n');
    contentIds.push(addObject(`<< /Length ${Buffer.byteLength(escaped, 'ascii')} >>\nstream\n${escaped}\nendstream`));
  }
  for (const contentId of contentIds) {
    pageIds.push(addObject(`<< /Type /Page /Parent PAGES 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`));
  }
  const pagesId = addObject(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  const parts = [];
  let offset = 0;
  const push = (text) => {
    const buffer = Buffer.from(text, 'binary');
    parts.push(buffer);
    offset += buffer.length;
  };
  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(offset);
    push(`${index + 1} 0 obj\n${body.replace('PAGES', `${pagesId}`)}\nendobj\n`);
  });
  const xrefOffset = offset;
  push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let index = 1; index <= objects.length; index += 1) {
    push(`${String(offsets[index]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(parts);
}

export function buildReportData(db, projectId) {
  const items = db.prepare(`
    SELECT i.*, b.code AS batch_code, b.area_name, b.area_m2, b.duration_min,
      c.name AS category_name
    FROM items i
    JOIN batches b ON b.id = i.batch_id
    LEFT JOIN categories c ON c.id = i.category_id
    WHERE i.project_id = ?
    ORDER BY i.captured_at, i.item_code
  `).all(projectId);
  const batches = db.prepare('SELECT * FROM batches WHERE project_id = ? ORDER BY surveyed_at').all(projectId);
  const categories = db.prepare('SELECT * FROM categories WHERE project_id = ? ORDER BY created_at').all(projectId);
  const activeItems = items.filter((item) => !item.withdrawn_at);
  const summary = {
    total: activeItems.length,
    withdrawn: items.length - activeItems.length,
    human_confirmed: activeItems.filter((item) => item.state === 'human_confirmed').length,
    ai_candidate: activeItems.filter((item) => item.state === 'ai_candidate').length,
    unable_to_determine: activeItems.filter((item) => item.state === 'unable_to_determine').length,
    unclassified: activeItems.filter((item) => item.state === 'unclassified').length,
    batches: batches.length,
    categories: categories.filter((category) => category.active).length
  };

  const categoryCounts = categories.map((category) => {
    const confirmed = activeItems.filter((item) => item.state === 'human_confirmed' && item.category_id === category.id);
    const ai = activeItems.filter((item) => item.state === 'ai_candidate' && item.category_id === category.id);
    return {
      categoryId: category.id,
      name: category.name,
      definition: category.definition,
      count: confirmed.length,
      aiCandidateCount: ai.length,
      itemIds: confirmed.map((item) => item.id)
    };
  }).filter((row) => row.count > 0 || row.aiCandidateCount > 0 || row.definition);

  const batchCounts = batches.map((batch) => {
    const rows = activeItems.filter((item) => item.batch_id === batch.id);
    const confirmed = rows.filter((item) => item.state === 'human_confirmed');
    return {
      batchId: batch.id,
      batchCode: batch.code,
      areaName: batch.area_name,
      surveyedAt: batch.surveyed_at,
      areaM2: batch.area_m2,
      durationMin: batch.duration_min,
      total: rows.length,
      confirmed: confirmed.length,
      confirmedPer100M2: batch.area_m2 > 0 ? Number(((confirmed.length / batch.area_m2) * 100).toFixed(4)) : null,
      itemIds: rows.map((item) => item.id),
      confirmedItemIds: confirmed.map((item) => item.id)
    };
  });

  const states = ['human_confirmed', 'ai_candidate', 'unable_to_determine', 'unclassified'];
  const stateEvidence = Object.fromEntries(states.map((state) => [
    state,
    activeItems.filter((item) => item.state === state).map((item) => item.id)
  ]));

  const caveats = [];
  if (batchCounts.some((batch) => batch.areaM2 == null || batch.areaM2 <= 0)) {
    caveats.push('Some batches lack sampled area; raw counts cannot be compared as pollution density.');
  }
  if (batchCounts.some((batch) => batch.durationMin == null)) {
    caveats.push('Some batches lack survey duration; sampling effort is incomplete.');
  }
  if (activeItems.length < 30) {
    caveats.push('Small archive (fewer than 30 active items); avoid regional or source attribution claims.');
  }

  return {
    generatedAt: nowIso(),
    projectId,
    summary,
    stateEvidence,
    categoryCounts,
    batchCounts,
    caveats,
    items,
    batches,
    categories
  };
}

