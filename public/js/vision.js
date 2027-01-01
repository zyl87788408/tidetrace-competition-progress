export async function sha256Blob(blob) {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.86) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function loadBitmap(source) {
  if (source instanceof Blob) {
    try {
      return await createImageBitmap(source, { imageOrientation: 'from-image' });
    } catch {
      return await createImageBitmap(source);
    }
  }
  return source;
}

export async function analyzeImage(source) {
  const bitmap = await loadBitmap(source);
  const width = bitmap.width;
  const height = bitmap.height;
  const sampleWidth = Math.min(256, width);
  const sampleHeight = Math.max(1, Math.round((height / width) * sampleWidth));
  const canvas = document.createElement('canvas');
  canvas.width = sampleWidth;
  canvas.height = sampleHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0, sampleWidth, sampleHeight);
  const pixels = context.getImageData(0, 0, sampleWidth, sampleHeight).data;
  const gray = new Float32Array(sampleWidth * sampleHeight);
  let sum = 0;
  let sumSquared = 0;
  for (let index = 0, pixel = 0; index < pixels.length; index += 4, pixel += 1) {
    const value = pixels[index] * 0.2126 + pixels[index + 1] * 0.7152 + pixels[index + 2] * 0.0722;
    gray[pixel] = value;
    sum += value;
    sumSquared += value * value;
  }
  const count = gray.length;
  const brightness = sum / count;
  const contrast = Math.sqrt(Math.max(0, sumSquared / count - brightness * brightness));
  let laplacianSum = 0;
  let laplacianSq = 0;
  let laplacianCount = 0;
  let edgeCount = 0;
  for (let y = 1; y < sampleHeight - 1; y += 1) {
    for (let x = 1; x < sampleWidth - 1; x += 1) {
      const centerIndex = y * sampleWidth + x;
      const gx = gray[centerIndex + 1] - gray[centerIndex - 1];
      const gy = gray[centerIndex + sampleWidth] - gray[centerIndex - sampleWidth];
      const laplacian = 4 * gray[centerIndex] - gray[centerIndex - 1] - gray[centerIndex + 1]
        - gray[centerIndex - sampleWidth] - gray[centerIndex + sampleWidth];
      laplacianSum += laplacian;
      laplacianSq += laplacian * laplacian;
      laplacianCount += 1;
      if (Math.hypot(gx, gy) > 28) edgeCount += 1;
    }
  }
  const laplacianMean = laplacianCount ? laplacianSum / laplacianCount : 0;
  const blurScore = laplacianCount ? Math.max(0, laplacianSq / laplacianCount - laplacianMean * laplacianMean) : 0;
  const edgeDensity = laplacianCount ? edgeCount / laplacianCount : 0;

  const hashWidth = 9;
  const hashHeight = 8;
  const hashCanvas = document.createElement('canvas');
  hashCanvas.width = hashWidth;
  hashCanvas.height = hashHeight;
  const hashContext = hashCanvas.getContext('2d', { willReadFrequently: true });
  hashContext.drawImage(bitmap, 0, 0, hashWidth, hashHeight);
  const hashPixels = hashContext.getImageData(0, 0, hashWidth, hashHeight).data;
  let hashBits = '';
  for (let y = 0; y < hashHeight; y += 1) {
    for (let x = 0; x < hashWidth - 1; x += 1) {
      const leftIndex = (y * hashWidth + x) * 4;
      const rightIndex = leftIndex + 4;
      const left = hashPixels[leftIndex] * 0.2126 + hashPixels[leftIndex + 1] * 0.7152 + hashPixels[leftIndex + 2] * 0.0722;
      const right = hashPixels[rightIndex] * 0.2126 + hashPixels[rightIndex + 1] * 0.7152 + hashPixels[rightIndex + 2] * 0.0722;
      hashBits += left > right ? '1' : '0';
    }
  }
  const dHash = BigInt(`0b${hashBits}`).toString(16).padStart(16, '0');
  bitmap.close?.();

  const warnings = [];
  if (blurScore < 24) warnings.push('possible_blur');
  if (brightness < 28) warnings.push('too_dark');
  if (brightness > 240) warnings.push('overexposed');
  if (edgeDensity < 0.018 || contrast < 10) warnings.push('low_detail_or_possible_occlusion');

  return {
    width,
    height,
    blurScore: Number(blurScore.toFixed(2)),
    brightness: Number(brightness.toFixed(2)),
    contrast: Number(contrast.toFixed(2)),
    edgeDensity: Number(edgeDensity.toFixed(4)),
    dHash,
    warnings,
    thresholds: {
      blurScoreBelow: 24,
      brightnessBelow: 28,
      brightnessAbove: 240,
      edgeDensityBelow: 0.018
    }
  };
}

export async function makeThumbnail(source, maxSide = 720) {
  const bitmap = await loadBitmap(source);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  return canvasToBlob(canvas, 'image/jpeg', 0.82);
}

export function hammingDistance(hexLeft, hexRight) {
  if (!hexLeft || !hexRight) return 64;
  let value = BigInt(`0x${hexLeft}`) ^ BigInt(`0x${hexRight}`);
  let count = 0;
  while (value) {
    value &= value - 1n;
    count += 1;
  }
  return count;
}

function quadArea(points) {
  let twiceArea = 0;
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length];
    twiceArea += points[index].x * next.y - next.x * points[index].y;
  }
  return Math.abs(twiceArea) / 2;
}

function isConvexQuad(points) {
  let sign = 0;
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index];
    const b = points[(index + 1) % points.length];
    const c = points[(index + 2) % points.length];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-4) return false;
    const nextSign = Math.sign(cross);
    if (sign && nextSign !== sign) return false;
    sign = nextSign;
  }
  return true;
}

/**
 * Detect the four solid-square fiducials in the printable TideTrace sampling
 * mat. Each marker must be a black square surrounded by a white quiet zone.
 * The function deliberately returns a low confidence and a safe inset fallback
 * instead of pretending that arbitrary scenes have an unambiguous sheet.
 */
export async function detectGridSheet(source) {
  const bitmap = await loadBitmap(source);
  const maxSide = 720;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(64, Math.round(bitmap.width * scale));
  const height = Math.max(64, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(bitmap, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height).data;
  const gray = new Float32Array(width * height);
  let sum = 0;
  let sumSq = 0;
  for (let index = 0; index < gray.length; index += 1) {
    const offset = index * 4;
    const value = pixels[offset] * 0.2126 + pixels[offset + 1] * 0.7152 + pixels[offset + 2] * 0.0722;
    gray[index] = value;
    sum += value;
    sumSq += value * value;
  }
  const mean = sum / gray.length;
  const std = Math.sqrt(Math.max(0, sumSq / gray.length - mean * mean));
  const threshold = Math.max(35, Math.min(105, mean - std * 0.65));
  const dark = new Uint8Array(gray.length);
  for (let index = 0; index < gray.length; index += 1) dark[index] = gray[index] < threshold ? 1 : 0;
  const visited = new Uint8Array(gray.length);
  const queue = new Int32Array(gray.length);
  const minArea = Math.max(24, Math.floor(width * height * 0.00018));
  const maxArea = Math.floor(width * height * 0.025);
  const candidates = [];
  for (let start = 0; start < dark.length; start += 1) {
    if (!dark[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    let count = 0;
    while (head < tail) {
      const current = queue[head++];
      const x = current % width;
      const y = Math.floor(current / width);
      count += 1;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      if (x > 0) {
        const next = current - 1;
        if (dark[next] && !visited[next]) { visited[next] = 1; queue[tail++] = next; }
      }
      if (x + 1 < width) {
        const next = current + 1;
        if (dark[next] && !visited[next]) { visited[next] = 1; queue[tail++] = next; }
      }
      if (y > 0) {
        const next = current - width;
        if (dark[next] && !visited[next]) { visited[next] = 1; queue[tail++] = next; }
      }
      if (y + 1 < height) {
        const next = current + width;
        if (dark[next] && !visited[next]) { visited[next] = 1; queue[tail++] = next; }
      }
    }
    if (count < minArea || count > maxArea) continue;
    const boxWidth = maxX - minX + 1;
    const boxHeight = maxY - minY + 1;
    const aspect = boxWidth / boxHeight;
    const fill = count / (boxWidth * boxHeight);
    if (aspect < 0.68 || aspect > 1.47 || fill < 0.68) continue;
    const pad = Math.max(3, Math.round(Math.max(boxWidth, boxHeight) * 0.28));
    let ringSum = 0;
    let ringCount = 0;
    const left = Math.max(0, minX - pad);
    const right = Math.min(width - 1, maxX + pad);
    const top = Math.max(0, minY - pad);
    const bottom = Math.min(height - 1, maxY + pad);
    for (let y = top; y <= bottom; y += Math.max(1, Math.round(pad / 3))) {
      for (let x = left; x <= right; x += Math.max(1, Math.round(pad / 3))) {
        if (x >= minX && x <= maxX && y >= minY && y <= maxY) continue;
        ringSum += gray[y * width + x];
        ringCount += 1;
      }
    }
    const quietZoneContrast = ringCount ? ringSum / ringCount - threshold : 0;
    if (quietZoneContrast < 42) continue;
    const cx = (minX + maxX + 1) / (2 * width);
    const cy = (minY + maxY + 1) / (2 * height);
    const quadrant = `${cy < 0.55 ? 't' : 'b'}${cx < 0.55 ? 'l' : 'r'}`;
    const squareness = 1 - Math.min(1, Math.abs(aspect - 1));
    const cornerDistance = Math.hypot(quadrant.includes('l') ? cx : 1 - cx, quadrant.includes('t') ? cy : 1 - cy);
    const score = squareness * 1.4 + fill * 0.8 + Math.min(0.5, quietZoneContrast / 180)
      + Math.min(0.6, count / minArea * 0.035) - cornerDistance * 0.35;
    candidates.push({ x: cx, y: cy, width: boxWidth / width, height: boxHeight / height,
      score, quadrant, quietZoneContrast });
  }
  bitmap.close?.();
  const best = {};
  for (const candidate of candidates) {
    if (!best[candidate.quadrant] || candidate.score > best[candidate.quadrant].score) {
      best[candidate.quadrant] = candidate;
    }
  }
  const points = ['tl', 'tr', 'br', 'bl'].map((key) => best[key]).filter(Boolean);
  const diagnostics = {
    candidateCount: candidates.length,
    thresholds: {
      darkThreshold: Number(threshold.toFixed(2)),
      minArea,
      maxArea
    },
    candidates: candidates
      .slice()
      .sort((left, right) => right.score - left.score)
      .slice(0, 8)
      .map((candidate) => ({
        x: Number(candidate.x.toFixed(4)),
        y: Number(candidate.y.toFixed(4)),
        width: Number(candidate.width.toFixed(4)),
        height: Number(candidate.height.toFixed(4)),
        quadrant: candidate.quadrant,
        score: Number(candidate.score.toFixed(3)),
        quietZoneContrast: Number(candidate.quietZoneContrast.toFixed(2))
      }))
  };
  let confidence = 0;
  if (points.length === 4) {
    const corners = points.map(({ x, y }) => ({ x: Number(x.toFixed(6)), y: Number(y.toFixed(6)) }));
    const area = quadArea(corners);
    const sizes = points.map((point) => (point.width + point.height) / 2);
    const sizeSpread = (Math.max(...sizes) - Math.min(...sizes)) / Math.max(...sizes);
    const valid = isConvexQuad(corners) && area >= 0.16 && sizeSpread <= 0.42;
    if (valid) {
      confidence = Math.max(0.05, Math.min(0.99,
        area * 0.82 + (1 - sizeSpread) * 0.18
        + Math.min(0.12, points.reduce((total, point) => total + point.quietZoneContrast, 0) / 2400)));
      return {
        detected: true,
        markerSpec: 'tidetrace-four-squares-v1',
        corners,
        confidence: Number(confidence.toFixed(3)),
        method: 'opencv_like_solid_square_components_v1',
        markerCount: 4,
        diagnostics,
        warning: null
      };
    }
  }
  return {
    detected: false,
    markerSpec: 'tidetrace-four-squares-v1',
    corners: [
      { x: 0.06, y: 0.06 },
      { x: 0.94, y: 0.06 },
      { x: 0.94, y: 0.94 },
      { x: 0.06, y: 0.94 }
    ],
    confidence: 0,
    method: 'manual_required_inset_fallback',
    markerCount: points.length,
    diagnostics,
    warning: 'Four consistent fiducials were not confirmed; adjust the sheet corners before archiving.'
  };
}

function rectifiedPointToSource(point, sourceCorners) {
  const canonicalPoints = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 }
  ];
  const h = destinationToSourceHomography(sourceCorners, canonicalPoints);
  const denominator = h[6] * point.x + h[7] * point.y + 1;
  return {
    x: Number((((h[0] * point.x + h[1] * point.y + h[2]) / denominator).toFixed(6))),
    y: Number((((h[3] * point.x + h[4] * point.y + h[5]) / denominator).toFixed(6)))
  };
}

export const DEFAULT_GRID_CUTS = Object.freeze([1 / 3, 2 / 3, 1 / 3, 2 / 3]);

function normalizeGridCuts(value) {
  const cuts = Array.isArray(value) && value.length === 4
    ? value.map((entry) => Number(entry))
    : [...DEFAULT_GRID_CUTS];
  if (!cuts.every(Number.isFinite)) throw new Error('Grid split lines must contain four numeric positions');
  const [x1, x2, y1, y2] = cuts;
  const valid = x1 >= 0.15 && x2 <= 0.85 && y1 >= 0.15 && y2 <= 0.85
    && x2 - x1 >= 0.12 && y2 - y1 >= 0.12;
  if (!valid) {
    throw new Error('Grid split lines must leave every column and row at least 12% of the rectified field');
  }
  return cuts.map((entry) => Number(entry.toFixed(6)));
}

export async function planGridCapture(source, normalizedCorners, detection = {}, normalizedCuts = DEFAULT_GRID_CUTS) {
  if (!Array.isArray(normalizedCorners) || normalizedCorners.length !== 4) {
    throw new Error('Grid planning requires four normalized sheet corners');
  }
  const corners = normalizedCorners.map((point) => ({
    x: Math.min(1, Math.max(0, Number(point.x))),
    y: Math.min(1, Math.max(0, Number(point.y)))
  }));
  if (!isConvexQuad(corners) || quadArea(corners) < 0.05) {
    throw new Error('Adjusted grid corners must form a convex quadrilateral covering the sampling sheet');
  }
  const cuts = normalizeGridCuts(normalizedCuts);
  const columnEdges = [0, cuts[0], cuts[1], 1];
  const rowEdges = [0, cuts[2], cuts[3], 1];
  const rectifiedWidth = 1800;
  const rectifiedHeight = 1800;
  const inset = 0.012;
  const rectifiedBlob = await perspectiveCorrect(source, corners);
  const bitmap = await createImageBitmap(rectifiedBlob);
  const canvas = document.createElement('canvas');
  canvas.width = rectifiedWidth;
  canvas.height = rectifiedHeight;
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0, rectifiedWidth, rectifiedHeight);
  bitmap.close?.();
  const cells = [];
  const hashes = [];
  for (let index = 0; index < 9; index += 1) {
    const slot = index + 1;
    const row = Math.floor(index / 3);
    const column = index % 3;
    const columnStart = columnEdges[column];
    const columnSpan = columnEdges[column + 1] - columnStart;
    const rowStart = rowEdges[row];
    const rowSpan = rowEdges[row + 1] - rowStart;
    const insetX = inset * columnSpan;
    const insetY = inset * rowSpan;
    const sx = Math.round(columnStart * rectifiedWidth + insetX * rectifiedWidth);
    const sy = Math.round(rowStart * rectifiedHeight + insetY * rectifiedHeight);
    const sw = Math.max(64, Math.round(columnSpan * rectifiedWidth * (1 - inset * 2)));
    const sh = Math.max(64, Math.round(rowSpan * rectifiedHeight * (1 - inset * 2)));
    const cellCanvas = document.createElement('canvas');
    cellCanvas.width = Math.min(420, sw);
    cellCanvas.height = Math.min(420, sh);
    cellCanvas.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, cellCanvas.width, cellCanvas.height);
    const cellBlob = await canvasToBlob(cellCanvas, 'image/jpeg', 0.88);
    // Fiducials sit on the four outer corners of the 3x3 field. Keep them in
    // the full, traceable cell crop, but judge emptiness/quality from the
    // central region so a printed marker cannot turn an empty cell into an
    // apparent object or contaminate the duplicate hash.
    const qualityMargin = 0.15;
    const analysisCanvas = document.createElement('canvas');
    analysisCanvas.width = Math.min(256, cellCanvas.width);
    analysisCanvas.height = Math.min(256, cellCanvas.height);
    const analysisSourceX = Math.round(cellCanvas.width * qualityMargin);
    const analysisSourceY = Math.round(cellCanvas.height * qualityMargin);
    analysisCanvas.getContext('2d').drawImage(
      cellCanvas,
      analysisSourceX,
      analysisSourceY,
      cellCanvas.width - analysisSourceX * 2,
      cellCanvas.height - analysisSourceY * 2,
      0,
      0,
      analysisCanvas.width,
      analysisCanvas.height
    );
    const quality = await analyzeImage(analysisCanvas);
    const similarIndex = hashes.findIndex((hash) => hammingDistance(hash, quality.dHash) <= 3);
    if (similarIndex >= 0) {
      quality.nearDuplicateOfSlot = similarIndex + 1;
      quality.warnings = [...new Set([...(quality.warnings || []), 'near_duplicate_within_sheet'])];
    } else {
      hashes.push(quality.dHash);
    }
    const blank = quality.brightness > 195 && quality.contrast < 12 && quality.edgeDensity < 0.012;
    const status = blank ? 'empty' : (quality.warnings?.length ? 'abnormal' : 'ok');
    const fieldCorners = [
      { x: columnStart, y: rowStart },
      { x: columnEdges[column + 1], y: rowStart },
      { x: columnEdges[column + 1], y: rowEdges[row + 1] },
      { x: columnStart, y: rowEdges[row + 1] }
    ].map((point) => rectifiedPointToSource(point, corners));
    const xs = fieldCorners.map((point) => point.x);
    const ys = fieldCorners.map((point) => point.y);
    const minX = Math.max(0, Math.min(...xs));
    const minY = Math.max(0, Math.min(...ys));
    const maxX = Math.min(1, Math.max(...xs));
    const maxY = Math.min(1, Math.max(...ys));
    cells.push({
      slot,
      row,
      column,
      status,
      occupied: !blank,
      polygon: fieldCorners,
      bbox: [
        Number(minX.toFixed(6)),
        Number(minY.toFixed(6)),
        Number((maxX - minX).toFixed(6)),
        Number((maxY - minY).toFixed(6))
      ],
      rectifiedRect: [
        Number((columnStart + insetX).toFixed(6)),
        Number((rowStart + insetY).toFixed(6)),
        Number((columnSpan * (1 - inset * 2)).toFixed(6)),
        Number((rowSpan * (1 - inset * 2)).toFixed(6))
      ],
      qualityRegion: [
        qualityMargin,
        qualityMargin,
        Number((1 - qualityMargin * 2).toFixed(3)),
        Number((1 - qualityMargin * 2).toFixed(3))
      ],
      quality,
      previewBlob: cellBlob
    });
  }
  return {
    schemaVersion: 'tidetrace-grid-v1',
    markerSpec: 'tidetrace-four-squares-v1',
    corners,
    rectified: { width: rectifiedWidth, height: rectifiedHeight, inset, cuts },
    detection: {
      method: detection.method || 'manual_adjusted',
      confidence: Number.isFinite(Number(detection.confidence)) ? Number(detection.confidence) : 0,
      manualAdjusted: detection.manualAdjusted === true
    },
    cells
  };
}

function solveLinearSystem(matrix, vector) {
  const size = vector.length;
  const augmented = matrix.map((row, index) => [...row, vector[index]]);
  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(augmented[row][column]) > Math.abs(augmented[pivot][column])) pivot = row;
    }
    [augmented[column], augmented[pivot]] = [augmented[pivot], augmented[column]];
    const divisor = augmented[column][column];
    if (Math.abs(divisor) < 1e-12) throw new Error('Degenerate perspective corners');
    for (let index = column; index <= size; index += 1) augmented[column][index] /= divisor;
    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = augmented[row][column];
      for (let index = column; index <= size; index += 1) {
        augmented[row][index] -= factor * augmented[column][index];
      }
    }
  }
  return augmented.map((row) => row[size]);
}

function destinationToSourceHomography(sourcePoints, destinationPoints) {
  const matrix = [];
  const vector = [];
  for (let index = 0; index < 4; index += 1) {
    const { x, y } = destinationPoints[index];
    const { x: sourceX, y: sourceY } = sourcePoints[index];
    matrix.push([x, y, 1, 0, 0, 0, -sourceX * x, -sourceX * y]);
    vector.push(sourceX);
    matrix.push([0, 0, 0, x, y, 1, -sourceY * x, -sourceY * y]);
    vector.push(sourceY);
  }
  return solveLinearSystem(matrix, vector);
}

export async function perspectiveCorrect(source, normalizedQuad) {
  const bitmap = await loadBitmap(source);
  const sourceMax = 1600;
  const sourceScale = Math.min(1, sourceMax / Math.max(bitmap.width, bitmap.height));
  const sourceWidth = Math.max(1, Math.round(bitmap.width * sourceScale));
  const sourceHeight = Math.max(1, Math.round(bitmap.height * sourceScale));
  const sourceCanvas = document.createElement('canvas');
  sourceCanvas.width = sourceWidth;
  sourceCanvas.height = sourceHeight;
  const sourceContext = sourceCanvas.getContext('2d', { willReadFrequently: true });
  sourceContext.drawImage(bitmap, 0, 0, sourceWidth, sourceHeight);
  bitmap.close?.();
  const sourcePixels = sourceContext.getImageData(0, 0, sourceWidth, sourceHeight).data;
  const [topLeft, topRight, bottomRight, bottomLeft] = normalizedQuad.map((point) => ({
    x: point.x * (sourceWidth - 1),
    y: point.y * (sourceHeight - 1)
  }));
  const topWidth = Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y);
  const bottomWidth = Math.hypot(bottomRight.x - bottomLeft.x, bottomRight.y - bottomLeft.y);
  const leftHeight = Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y);
  const rightHeight = Math.hypot(bottomRight.x - topRight.x, bottomRight.y - topRight.y);
  const destinationMax = 1200;
  let destinationWidth = Math.max(64, (topWidth + bottomWidth) / 2);
  let destinationHeight = Math.max(64, (leftHeight + rightHeight) / 2);
  const destinationScale = Math.min(1, destinationMax / Math.max(destinationWidth, destinationHeight));
  destinationWidth = Math.max(64, Math.round(destinationWidth * destinationScale));
  destinationHeight = Math.max(64, Math.round(destinationHeight * destinationScale));
  const destinationPoints = [
    { x: 0, y: 0 },
    { x: destinationWidth - 1, y: 0 },
    { x: destinationWidth - 1, y: destinationHeight - 1 },
    { x: 0, y: destinationHeight - 1 }
  ];
  const h = destinationToSourceHomography([topLeft, topRight, bottomRight, bottomLeft], destinationPoints);
  const destinationCanvas = document.createElement('canvas');
  destinationCanvas.width = destinationWidth;
  destinationCanvas.height = destinationHeight;
  const destinationContext = destinationCanvas.getContext('2d');
  const output = destinationContext.createImageData(destinationWidth, destinationHeight);
  const out = output.data;
  for (let y = 0; y < destinationHeight; y += 1) {
    for (let x = 0; x < destinationWidth; x += 1) {
      const denominator = h[6] * x + h[7] * y + 1;
      const sx = (h[0] * x + h[1] * y + h[2]) / denominator;
      const sy = (h[3] * x + h[4] * y + h[5]) / denominator;
      if (sx < 0 || sy < 0 || sx >= sourceWidth - 1 || sy >= sourceHeight - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const topLeftIndex = (y0 * sourceWidth + x0) * 4;
      const topRightIndex = topLeftIndex + 4;
      const bottomLeftIndex = topLeftIndex + sourceWidth * 4;
      const bottomRightIndex = bottomLeftIndex + 4;
      const destinationIndex = (y * destinationWidth + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        const top = sourcePixels[topLeftIndex + channel] * (1 - fx) + sourcePixels[topRightIndex + channel] * fx;
        const bottom = sourcePixels[bottomLeftIndex + channel] * (1 - fx) + sourcePixels[bottomRightIndex + channel] * fx;
        out[destinationIndex + channel] = Math.round(top * (1 - fy) + bottom * fy);
      }
      out[destinationIndex + 3] = 255;
    }
  }
  destinationContext.putImageData(output, 0, 0);
  return canvasToBlob(destinationCanvas, 'image/jpeg', 0.9);
}
