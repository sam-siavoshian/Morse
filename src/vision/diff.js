// Fast Pixel Buffer Analysis & Region Diff Watchers for 60fps GPU Frame Streams.
//
// Operates on raw BGRA8888 / RGBA8888 pixel buffers so mods can detect HUD
// cooldowns, DAW playhead movement, canvas button states, unread badges, or
// scene changes at 10-60Hz with zero DOM access.

export function readRegionStats(buf, { width, height, stride = width * 4, format = "bgra", region = null } = {}) {
  if (!buf || !width || !height) throw new Error("readRegionStats requires pixel buffer, width, and height");
  const rx = Math.max(0, Math.min(width - 1, Math.floor(region?.x ?? 0)));
  const ry = Math.max(0, Math.min(height - 1, Math.floor(region?.y ?? 0)));
  const rw = Math.max(1, Math.min(width - rx, Math.floor(region?.width ?? width)));
  const rh = Math.max(1, Math.min(height - ry, Math.floor(region?.height ?? height)));
  const isBgra = String(format).toLowerCase().startsWith("bgra");

  let sumR = 0, sumG = 0, sumB = 0, sumLuma = 0, count = 0;
  for (let y = ry; y < ry + rh; y++) {
    const rowOff = y * stride;
    for (let x = rx; x < rx + rw; x++) {
      const i = rowOff + x * 4;
      if (i + 2 >= buf.length) continue;
      const b = isBgra ? buf[i] : buf[i + 2];
      const g = buf[i + 1];
      const r = isBgra ? buf[i + 2] : buf[i];
      sumR += r;
      sumG += g;
      sumB += b;
      sumLuma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
      count++;
    }
  }
  if (!count) return { count: 0, meanRgb: [0, 0, 0], luma: 0, region: { x: rx, y: ry, width: rw, height: rh } };
  return {
    count,
    meanRgb: [Math.round(sumR / count), Math.round(sumG / count), Math.round(sumB / count)],
    luma: Number((sumLuma / count).toFixed(2)),
    region: { x: rx, y: ry, width: rw, height: rh },
  };
}

export function regionDiffRatio(prevBuf, nextBuf, { width, height, stride = width * 4, region = null, channelThreshold = 18 } = {}) {
  if (!prevBuf || !nextBuf) return 1;
  const rx = Math.max(0, Math.min(width - 1, Math.floor(region?.x ?? 0)));
  const ry = Math.max(0, Math.min(height - 1, Math.floor(region?.y ?? 0)));
  const rw = Math.max(1, Math.min(width - rx, Math.floor(region?.width ?? width)));
  const rh = Math.max(1, Math.min(height - ry, Math.floor(region?.height ?? height)));

  let changed = 0, total = 0;
  for (let y = ry; y < ry + rh; y++) {
    const rowOff = y * stride;
    for (let x = rx; x < rx + rw; x++) {
      const i = rowOff + x * 4;
      if (i + 2 >= prevBuf.length || i + 2 >= nextBuf.length) continue;
      total++;
      const d0 = Math.abs(prevBuf[i] - nextBuf[i]);
      const d1 = Math.abs(prevBuf[i + 1] - nextBuf[i + 1]);
      const d2 = Math.abs(prevBuf[i + 2] - nextBuf[i + 2]);
      if (d0 > channelThreshold || d1 > channelThreshold || d2 > channelThreshold) changed++;
    }
  }
  return total ? Number((changed / total).toFixed(4)) : 0;
}

export function colorMatches(rgb, targetRgb, tolerance = 25) {
  if (!Array.isArray(rgb) || !Array.isArray(targetRgb)) return false;
  return (
    Math.abs(rgb[0] - targetRgb[0]) <= tolerance &&
    Math.abs(rgb[1] - targetRgb[1]) <= tolerance &&
    Math.abs(rgb[2] - targetRgb[2]) <= tolerance
  );
}

/**
 * Stateful watcher evaluating declarative pixel region triggers on each frame:
 *   { id, region: { x, y, width, height }, diffThreshold?, targetRgb?, colorTolerance? }
 */
export class PixelRegionWatcher {
  constructor(watchers = []) {
    this.watchers = watchers.map((w, idx) => ({ id: w.id || `w-${idx}`, ...w }));
    this.lastFrame = null;
  }

  evaluate(buf, meta) {
    const events = [];
    for (const w of this.watchers) {
      const stats = readRegionStats(buf, { ...meta, region: w.region });
      const diff = this.lastFrame
        ? regionDiffRatio(this.lastFrame, buf, { ...meta, region: w.region, channelThreshold: w.channelThreshold ?? 18 })
        : 0;
      const diffFired = w.diffThreshold != null && this.lastFrame && diff >= w.diffThreshold;
      const colorFired = Array.isArray(w.targetRgb) && colorMatches(stats.meanRgb, w.targetRgb, w.colorTolerance ?? 25);
      if (diffFired || colorFired) {
        events.push({
          id: w.id,
          reason: diffFired ? "diff" : "color",
          diff,
          meanRgb: stats.meanRgb,
          luma: stats.luma,
          region: stats.region,
        });
      }
    }
    this.lastFrame = Buffer.from(buf);
    return events;
  }
}

export default { readRegionStats, regionDiffRatio, colorMatches, PixelRegionWatcher };
