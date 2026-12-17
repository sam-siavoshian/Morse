// Morse Pixel-First Visual Perception & Reconstruction Engine.
//
// Reads raw GPU compositor pixels (via ScreenCaptureKit SCStream, Windows DXGI
// Desktop Duplication / WGC, or Linux PipeWire) and reconstructs structured text,
// pixel regions, diff events, and clickable UI coordinates for any app on screen.

import { ocrImageFile, ocrWindow, parseTesseractTsv } from "./ocr.js";
import { readRegionStats, regionDiffRatio, colorMatches, PixelRegionWatcher } from "./diff.js";
import { reconstructVisualTree } from "./reconstruct.js";

export async function perceiveImage(imagePath, { axTree = null, platform = process.platform, run, helperBin } = {}) {
  const ocr = await ocrImageFile(imagePath, { platform, run, helperBin });
  const tree = reconstructVisualTree({
    width: ocr.width,
    height: ocr.height,
    ocrBlocks: ocr.blocks,
    axTree,
  });
  return { backend: ocr.backend, ...tree };
}

export async function perceiveWindow(windowId, { axTree = null, platform = process.platform, run, helperBin } = {}) {
  const ocr = await ocrWindow(windowId, { platform, run, helperBin });
  const tree = reconstructVisualTree({
    width: ocr.width,
    height: ocr.height,
    ocrBlocks: ocr.blocks,
    axTree,
  });
  return { backend: ocr.backend, windowId, ...tree };
}

export {
  ocrImageFile,
  ocrWindow,
  parseTesseractTsv,
  readRegionStats,
  regionDiffRatio,
  colorMatches,
  PixelRegionWatcher,
  reconstructVisualTree,
};

export default {
  perceiveImage,
  perceiveWindow,
  ocrImageFile,
  ocrWindow,
  readRegionStats,
  regionDiffRatio,
  colorMatches,
  PixelRegionWatcher,
  reconstructVisualTree,
};
