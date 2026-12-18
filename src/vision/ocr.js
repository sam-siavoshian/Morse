// Cross-OS Fast Native OCR for Morse's Pixel Perception Engine.
//   - macOS: Apple Vision VNRecognizeTextRequest via native/morse-video (--ocr-file / --ocr-window)
//   - Windows: WinRT Windows.Media.Ocr via PowerShell
//   - Linux: Tesseract TSV (`tesseract <imgPath> stdout tsv`)

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { videoHelperBin } from "../adapters/video/index.js";

const execFileAsync = promisify(execFile);

export function parseTesseractTsv(tsv) {
  const blocks = [];
  const lines = String(tsv || "").split(/\r?\n/).slice(1);
  for (const line of lines) {
    const cols = line.split("\t");
    if (cols.length < 12) continue;
    const text = (cols[11] || "").trim();
    const conf = Number(cols[10]);
    if (!text || !Number.isFinite(conf) || conf < 0) continue;
    blocks.push({
      text,
      confidence: Math.max(0, Math.min(1, conf / 100)),
      bounds: {
        x: Number(cols[6]) || 0,
        y: Number(cols[7]) || 0,
        width: Number(cols[8]) || 0,
        height: Number(cols[9]) || 0,
      },
    });
  }
  return blocks;
}

export async function ocrImageFile(imagePath, { platform = process.platform, run = execFileAsync, helperBin } = {}) {
  // A full path, so a name like "-x.png" is never read as an option.
  imagePath = path.resolve(String(imagePath));
  const bin = helperBin !== undefined ? helperBin : videoHelperBin(platform);
  if (platform === "darwin" && bin) {
    const { stdout } = await run(bin, ["--ocr-file", String(imagePath)], { timeout: 15_000 });
    const parsed = JSON.parse(String(stdout).trim().split(/\r?\n/).pop() || "{}");
    if (parsed.ok === false) throw new Error(parsed.error || "Vision OCR failed");
    return {
      backend: "apple-vision",
      width: parsed.width || 0,
      height: parsed.height || 0,
      blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
    };
  }
  if (platform === "win32") {
    const ps = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
function Await($op, $t) { $m = $asTask.MakeGenericMethod($t); $task = $m.Invoke($null, @($op)); $task.Wait(); $task.Result }
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:MORSE_OCR_IMAGE)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
$res = Await ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
$out = @()
foreach ($ln in $res.Lines) {
  foreach ($w in $ln.Words) {
    $r = $w.BoundingRect
    $out += @{ text = $w.Text; confidence = 0.95; bounds = @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height } }
  }
}
@{ ok = $true; width = [int]$bmp.PixelWidth; height = [int]$bmp.PixelHeight; blocks = $out } | ConvertTo-Json -Depth 6 -Compress`;
    // The path goes in as an environment variable, never inside the script:
    // PowerShell expands $(...) and backticks in strings.
    const { stdout } = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 20_000, windowsHide: true, env: { ...process.env, MORSE_OCR_IMAGE: imagePath } });
    const parsed = JSON.parse(String(stdout).trim() || "{}");
    return {
      backend: "winrt-ocr",
      width: parsed.width || 0,
      height: parsed.height || 0,
      blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
    };
  }
  const { stdout } = await run("tesseract", [String(imagePath), "stdout", "tsv"], { timeout: 15_000 });
  return { backend: "tesseract", width: 0, height: 0, blocks: parseTesseractTsv(stdout) };
}

export async function ocrWindow(windowId, { platform = process.platform, run = execFileAsync, helperBin } = {}) {
  const bin = helperBin !== undefined ? helperBin : videoHelperBin(platform);
  if (platform === "darwin" && bin) {
    if (!/^\d{1,10}$/.test(String(windowId))) throw new Error("windowId must be a window number");
    const { stdout } = await run(bin, ["--ocr-window", String(windowId)], { timeout: 15_000 });
    const parsed = JSON.parse(String(stdout).trim().split(/\r?\n/).pop() || "{}");
    if (parsed.ok === false) throw new Error(parsed.error || "Vision window OCR failed");
    return {
      backend: "apple-vision",
      windowId,
      width: parsed.width || 0,
      height: parsed.height || 0,
      blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
    };
  }
  throw new Error(`direct window OCR needs a compiled video helper on ${platform} (or pass a captured frame path to ocrImageFile)`);
}

export default { parseTesseractTsv, ocrImageFile, ocrWindow };
