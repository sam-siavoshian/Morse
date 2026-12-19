import test from "node:test";
import assert from "node:assert/strict";
import { reconstructVisualTree } from "../../src/vision/reconstruct.js";
import { parseTesseractTsv, ocrImageFile } from "../../src/vision/ocr.js";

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
