// src/gfScheduleParser.ts

export type ParsedGfShift = 'M' | 'A' | 'N' | 'H8' | 'ABS' | 'OFF';

export interface GfScheduleParseResult {
  shiftsByDate: Record<string, ParsedGfShift>;
  coloredDaysCount: number;
  confidence: 'high' | 'medium' | 'low';
}

function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return { h: h * 360, s, l };
}

function classifyPixelShift(r: number, g: number, b: number): ParsedGfShift | null {
  const { h, s, l } = rgbToHsl(r, g, b);
  // Ignore near-white, near-black, and low-saturation grays (text / backgrounds / rest circles)
  if (s < 0.30 || l < 0.14 || l > 0.88) return null;

  if (h >= 85 && h <= 165) return 'M';       // Green = Morning
  if (h >= 32 && h < 85) return 'A';         // Yellow/Gold = Afternoon
  if (h >= 240 && h <= 305) return 'N';      // Purple/Violet = Night
  if (h > 305 && h <= 345) return 'H8';      // Pink/Magenta = Leave
  if (h < 32 || h > 345) return 'ABS';       // Red = Absent
  return null;
}

interface Blob {
  cx: number;
  cy: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  count: number;
  shift: ParsedGfShift;
}

/**
 * Pure pixel-grid parser for mobile shift calendar screenshots (7-column Monday-first layout
 * with colored circular badges: Green=M, Yellow=A, Purple=N, Pink=Leave/H8, Red=ABS).
 */
export function extractGirlfriendScheduleFromPixels(
  width: number,
  height: number,
  data: Uint8ClampedArray | Uint8Array,
  year: number,
  month: number
): GfScheduleParseResult {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDayDow = (new Date(year, month, 1).getDay() + 6) % 7; // 0=Mon..6=Sun
  const totalRows = Math.ceil((firstDayDow + daysInMonth) / 7);

  const shiftsByDate: Record<string, ParsedGfShift> = {};
  for (let day = 1; day <= daysInMonth; day++) {
    const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    shiftsByDate[iso] = 'OFF';
  }

  // Scan the middle region of the screenshot (skip status bar at top and nav bar at bottom)
  const yStart = Math.floor(height * 0.14);
  const yEnd = Math.floor(height * 0.82);

  // Connected-component clustering of colored pixels (4-connected BFS on classified pixels)
  const visited = new Uint8Array(width * height);
  const labelGrid = new Array<ParsedGfShift | null>(width * height).fill(null);

  for (let y = yStart; y < yEnd; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      labelGrid[y * width + x] = classifyPixelShift(data[idx], data[idx + 1], data[idx + 2]);
    }
  }

  const blobs: Blob[] = [];
  const queueX: number[] = [];
  const queueY: number[] = [];

  for (let y = yStart; y < yEnd; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const sh = labelGrid[p];
      if (!sh || visited[p]) continue;

      visited[p] = 1;
      queueX.length = 0;
      queueY.length = 0;
      queueX.push(x);
      queueY.push(y);

      let head = 0;
      let sumX = 0;
      let sumY = 0;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;

      while (head < queueX.length) {
        const cx = queueX[head];
        const cy = queueY[head];
        head++;
        sumX += cx;
        sumY += cy;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const neighbors = [
          [cx + 1, cy],
          [cx - 1, cy],
          [cx, cy + 1],
          [cx, cy - 1],
        ];
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || nx >= width || ny < yStart || ny >= yEnd) continue;
          const np = ny * width + nx;
          if (!visited[np] && labelGrid[np] === sh) {
            visited[np] = 1;
            queueX.push(nx);
            queueY.push(ny);
          }
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      const count = queueX.length;
      const aspect = bw / Math.max(1, bh);

      // Calendar day circles are compact (aspect ~ 0.7..1.45), whereas legend pills are wide (aspect > 1.7)
      const minDiam = Math.max(8, width * 0.03);
      const maxDiam = width * 0.16;
      if (
        bw >= minDiam &&
        bh >= minDiam &&
        bw <= maxDiam &&
        bh <= maxDiam &&
        aspect >= 0.65 &&
        aspect <= 1.55 &&
        count >= minDiam * minDiam * 0.35
      ) {
        blobs.push({
          cx: sumX / count,
          cy: sumY / count,
          minX,
          maxX,
          minY,
          maxY,
          count,
          shift: sh,
        });
      }
    }
  }

  if (blobs.length === 0) {
    return { shiftsByDate, coloredDaysCount: 0, confidence: 'low' };
  }

  // Group blobs into horizontal rows by Y proximity, then keep the main calendar cluster
  // (at most totalRows rows with consistent vertical spacing)
  const avgRadius = blobs.reduce((s, b) => s + (b.maxY - b.minY + 1), 0) / blobs.length;
  const sortedByY = [...blobs].sort((a, b) => a.cy - b.cy);
  const yGroups: Blob[][] = [];
  for (const b of sortedByY) {
    const last = yGroups[yGroups.length - 1];
    if (last && Math.abs(b.cy - last[0].cy) <= avgRadius * 0.8) {
      last.push(b);
    } else {
      yGroups.push([b]);
    }
  }

  // Estimate column pitch (colWidth) and grid left edge using 7-column Monday-first alignment
  // Every blob's cx should fall near leftX + col * colWidth for some col in 0..6.
  const marginEst = width * 0.03;
  const colStepEst = (width - marginEst * 2) / 7;

  // Refine row/col grid by scoring candidate (originX, colStep, originY, rowStep) against blobs
  let bestOriginX = marginEst + colStepEst * 0.5;
  let bestColStep = colStepEst;

  // Quick 1D grid search over colStep and originX using blobs' cx
  let bestXScore = Infinity;
  for (let step = width * 0.11; step <= width * 0.15; step += width * 0.002) {
    for (let ox = step * 0.35; ox <= width - step * 6.35; ox += width * 0.004) {
      let err = 0;
      for (const b of blobs) {
        const c = Math.max(0, Math.min(6, Math.round((b.cx - ox) / step)));
        err += Math.abs(b.cx - (ox + c * step));
      }
      if (err < bestXScore) {
        bestXScore = err;
        bestOriginX = ox;
        bestColStep = step;
      }
    }
  }

  // Estimate rowStep from yGroups differences (median/GCD of row gaps)
  const rowCenters = yGroups.map((g) => g.reduce((s, b) => s + b.cy, 0) / g.length);
  const candidateSteps: number[] = [];
  for (let i = 0; i < rowCenters.length; i++) {
    for (let j = i + 1; j < rowCenters.length; j++) {
      const diff = rowCenters[j] - rowCenters[i];
      for (let k = 1; k < totalRows; k++) {
        const s = diff / k;
        if (s >= bestColStep * 0.85 && s <= bestColStep * 1.95) {
          candidateSteps.push(s);
        }
      }
    }
  }
  if (candidateSteps.length === 0) {
    candidateSteps.push(bestColStep * 1.18);
  }

  let bestOriginY = rowCenters[0];
  let bestRowStep = candidateSteps[0];
  let bestYScore = -1;

  for (const rStep of candidateSteps) {
    for (const rc of rowCenters) {
      for (let startRow = 0; startRow < totalRows; startRow++) {
        const oy = rc - startRow * rStep;
        if (oy < yStart * 0.5 || oy + (totalRows - 1) * rStep > yEnd * 1.05) continue;

        let matched = 0;
        let penalty = 0;
        for (const b of blobs) {
          const r = Math.round((b.cy - oy) / rStep);
          const c = Math.round((b.cx - bestOriginX) / bestColStep);
          if (r < 0 || r >= totalRows || c < 0 || c > 6) continue;
          const dayNum = r * 7 + c - firstDayDow + 1;
          if (dayNum < 1 || dayNum > daysInMonth) continue;
          const dy = Math.abs(b.cy - (oy + r * rStep));
          const dx = Math.abs(b.cx - (bestOriginX + c * bestColStep));
          if (dy <= rStep * 0.35 && dx <= bestColStep * 0.35) {
            matched++;
            penalty += dy + dx;
          }
        }
        const score = matched * 1000 - penalty;
        if (score > bestYScore) {
          bestYScore = score;
          bestOriginY = oy;
          bestRowStep = rStep;
        }
      }
    }
  }

  let coloredDaysCount = 0;
  for (const b of blobs) {
    const r = Math.round((b.cy - bestOriginY) / bestRowStep);
    const c = Math.round((b.cx - bestOriginX) / bestColStep);
    if (r < 0 || r >= totalRows || c < 0 || c > 6) continue;
    const day = r * 7 + c - firstDayDow + 1;
    if (day < 1 || day > daysInMonth) continue;
    const dy = Math.abs(b.cy - (bestOriginY + r * bestRowStep));
    const dx = Math.abs(b.cx - (bestOriginX + c * bestColStep));
    if (dy <= bestRowStep * 0.4 && dx <= bestColStep * 0.4) {
      const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      shiftsByDate[iso] = b.shift;
      coloredDaysCount++;
    }
  }

  const confidence: GfScheduleParseResult['confidence'] =
    coloredDaysCount >= 8 ? 'high' : coloredDaysCount >= 3 ? 'medium' : 'low';

  return { shiftsByDate, coloredDaysCount, confidence };
}

/**
 * Loads an uploaded image file in the browser, renders it onto an offscreen canvas,
 * and parses the 7-column shift calendar for `(year, month)`.
 */
export async function parseGirlfriendScheduleImage(
  file: File,
  year: number,
  month: number
): Promise<GfScheduleParseResult> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to load screenshot image.'));
      el.src = url;
    });

    const targetWidth = Math.min(420, img.naturalWidth || img.width);
    const scale = targetWidth / (img.naturalWidth || img.width);
    const targetHeight = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context.');
    }
    ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
    const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    return extractGirlfriendScheduleFromPixels(targetWidth, targetHeight, imageData.data, year, month);
  } finally {
    URL.revokeObjectURL(url);
  }
}
