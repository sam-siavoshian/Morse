import test from "node:test";
import assert from "node:assert/strict";
import { readRegionStats, regionDiffRatio, colorMatches, PixelRegionWatcher } from "../../src/vision/diff.js";
import { reconstructVisualTree } from "../../src/vision/reconstruct.js";
import { parseTesseractTsv, ocrImageFile } from "../../src/vision/ocr.js";

test("Phase 1: PixelRegionWatcher detects HUD/canvas color & diff transitions at high frequency", () => {
  const w = 8, h = 8;
  // Frame 1: solid dark background (BGRA: 20, 20, 20, 255)
  const frame1 = Buffer.alloc(w * h * 4);
  for (let i = 0; i < frame1.length; i += 4) {
    frame1[i] = 20; frame1[i + 1] = 20; frame1[i + 2] = 20; frame1[i + 3] = 255;
  }
  // Frame 2: top-left 4x4 region turns bright green (RGB: 30, 220, 50 -> BGRA: 50, 220, 30, 255)
  const frame2 = Buffer.from(frame1);
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      const idx = (y * w + x) * 4;
      frame2[idx] = 50; frame2[idx + 1] = 220; frame2[idx + 2] = 30; frame2[idx + 3] = 255;
    }
  }

  const stats = readRegionStats(frame2, { width: w, height: h, region: { x: 0, y: 0, width: 4, height: 4 } });
  assert.deepEqual(stats.meanRgb, [30, 220, 50]);
  assert.equal(colorMatches(stats.meanRgb, [35, 215, 55], 15), true);
  assert.equal(regionDiffRatio(frame1, frame2, { width: w, height: h, region: { x: 0, y: 0, width: 4, height: 4 } }), 1);
  assert.equal(regionDiffRatio(frame1, frame2, { width: w, height: h, region: { x: 4, y: 4, width: 4, height: 4 } }), 0);

  const watcher = new PixelRegionWatcher([
    { id: "hud-ready", region: { x: 0, y: 0, width: 4, height: 4 }, diffThreshold: 0.5, targetRgb: [30, 220, 50] },
  ]);
  assert.equal(watcher.evaluate(frame1, { width: w, height: h }).length, 0);
  const events = watcher.evaluate(frame2, { width: w, height: h });
  assert.equal(events.length, 1);
  assert.equal(events[0].id, "hud-ready");
  assert.equal(events[0].reason, "diff");
});

test("Phase 1: reconstructVisualTree fuses pixel OCR, AX nodes, and regions into clickable coordinates", () => {
  const tree = reconstructVisualTree({
    width: 1440,
    height: 900,
    ocrBlocks: [
      { text: "Export PNG", confidence: 0.98, bounds: { x: 1200, y: 40, width: 100, height: 32 } },
      { text: "Layer 1", confidence: 0.94, bounds: { x: 20, y: 120, width: 80, height: 24 } },
    ],
    axTree: [
      { role: "AXButton", title: "Export PNG", identifier: "btn-export", bounds: { x: 1198, y: 38, width: 104, height: 36 } },
      { role: "AXSlider", title: "Zoom", bounds: { x: 600, y: 860, width: 120, height: 20 } },
    ],
    regions: [
      { id: "health-bar", role: "hud", label: "Health", meanRgb: [220, 40, 40], luma: 91, region: { x: 40, y: 820, width: 200, height: 18 } },
    ],
  });

  assert.equal(tree.count, 4);
  const exp = tree.findByText("export")[0];
  assert.equal(exp.source, "hybrid");
  assert.equal(exp.identifier, "btn-export");
  assert.deepEqual(exp.center, { x: 1250, y: 56 });

  const step = tree.clickStepFor("Layer 1");
  assert.deepEqual(step.position, { x: 60, y: 132 });
  assert.equal(tree.elementAt(650, 870).role, "AXSlider");
});

test("Phase 1: OCR parses macOS Vision JSON and Linux Tesseract TSV", async () => {
  const tsv = [
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
    "5\t1\t1\t1\t1\t1\t100\t200\t60\t20\t96\tPlay",
  ].join("\n");
  const blocks = parseTesseractTsv(tsv);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text, "Play");
  assert.deepEqual(blocks[0].bounds, { x: 100, y: 200, width: 60, height: 20 });

  const macRes = await ocrImageFile("/tmp/fake.png", {
    platform: "darwin",
    helperBin: "/fake/morse-video",
    run: async () => ({
      stdout: JSON.stringify({
        ok: true,
        width: 800,
        height: 600,
        blocks: [{ text: "Ready", confidence: 0.99, bounds: { x: 10, y: 20, width: 50, height: 16 } }],
      }),
    }),
  });
  assert.equal(macRes.backend, "apple-vision");
  assert.equal(macRes.blocks[0].text, "Ready");
});
