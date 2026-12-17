// Visual UI Tree Reconstructor:
// Fuses raw GPU pixel OCR boxes + detected interactive visual elements + optional
// OS Accessibility nodes into one unified, coordinate-addressable VisualTree.
//
// Lets Morse inspect, target, click, type, or anchor interactive overlays over
// ANY app (macOS SIP apps, Figma/Blender/Photoshop canvases, cross-origin iframes,
// and 3D game HUDs) with zero DOM access.

function centerOf(b) {
  return {
    x: Math.round((b?.x || 0) + (b?.width || 0) / 2),
    y: Math.round((b?.y || 0) + (b?.height || 0) / 2),
  };
}

function iou(a, b) {
  if (!a || !b) return 0;
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

function flattenAx(nodes, out = []) {
  for (const n of Array.isArray(nodes) ? nodes : []) {
    if (!n || typeof n !== "object") continue;
    if (n.bounds && n.bounds.width > 0 && n.bounds.height > 0) {
      out.push({
        source: "ax",
        role: n.role || "element",
        text: String(n.title || n.label || n.value || "").trim(),
        identifier: n.identifier || null,
        bounds: {
          x: Math.round(n.bounds.x || 0),
          y: Math.round(n.bounds.y || 0),
          width: Math.round(n.bounds.width || 0),
          height: Math.round(n.bounds.height || 0),
        },
        confidence: 1,
      });
    }
    if (Array.isArray(n.children)) flattenAx(n.children, out);
  }
  return out;
}

/**
 * Reconstruct a unified visual scene graph from OCR text blocks, pixel regions,
 * and optional accessibility tree nodes.
 */
export function reconstructVisualTree({ width = 0, height = 0, ocrBlocks = [], axTree = null, regions = [] } = {}) {
  const elements = [];
  let seq = 0;

  // 1. Start with OCR text elements (works on every pixel surface: Canvas, WebGL, SIP, 3D HUDs)
  for (const blk of Array.isArray(ocrBlocks) ? ocrBlocks : []) {
    if (!blk?.text || !blk?.bounds) continue;
    const b = {
      x: Math.round(blk.bounds.x || 0),
      y: Math.round(blk.bounds.y || 0),
      width: Math.max(1, Math.round(blk.bounds.width || 0)),
      height: Math.max(1, Math.round(blk.bounds.height || 0)),
    };
    elements.push({
      id: `vis-${++seq}`,
      source: "pixel-ocr",
      role: "text",
      text: String(blk.text).trim(),
      confidence: typeof blk.confidence === "number" ? blk.confidence : 0.9,
      bounds: b,
      center: centerOf(b),
    });
  }

  // 2. Merge optional AX nodes (enriching overlapping OCR boxes or adding unlabeled controls)
  const axNodes = flattenAx(Array.isArray(axTree) ? axTree : (axTree ? [axTree] : []));
  for (const ax of axNodes) {
    const match = elements.find((e) => iou(e.bounds, ax.bounds) > 0.45);
    if (match) {
      match.role = ax.role || match.role;
      if (ax.identifier) match.identifier = ax.identifier;
      match.source = "hybrid";
    } else {
      elements.push({
        id: `vis-${++seq}`,
        ...ax,
        center: centerOf(ax.bounds),
      });
    }
  }

  // 3. Attach custom pixel-monitored regions (HUD meters, canvas palettes, badges)
  for (const r of Array.isArray(regions) ? regions : []) {
    if (!r?.region) continue;
    elements.push({
      id: r.id || `vis-${++seq}`,
      source: "pixel-region",
      role: r.role || "region",
      text: r.label || "",
      meanRgb: r.meanRgb || null,
      luma: r.luma ?? null,
      bounds: r.region,
      center: centerOf(r.region),
      confidence: 1,
    });
  }

  return {
    width,
    height,
    count: elements.length,
    elements,
    findByText(query) {
      const rx = query instanceof RegExp ? query : new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      return elements.filter((e) => rx.test(e.text || ""));
    },
    elementAt(x, y) {
      return elements.find((e) => {
        const b = e.bounds;
        return x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height;
      }) || null;
    },
    clickStepFor(queryOrId) {
      const el = elements.find((e) => e.id === queryOrId) || this.findByText(queryOrId)[0];
      if (!el) return null;
      return { action: "click", position: el.center, matched: el };
    },
  };
}

export default { reconstructVisualTree };
