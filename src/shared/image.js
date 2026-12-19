// Pictures for the model, at a size Morse's server takes and the model uses.
//
// Morse's server refuses a picture over maxImageChars (cloud/src/config.js:
// 4,000,000 characters of base64, data URL included), and a step's whole body
// over 5.5 MB. The model scales every picture to fit 2048 px anyway, so more
// pixels than that only cost upload time and can fail the run: a Retina
// screenshot of a large window easily goes past 4 MB.
//
// fitImage({ mime, base64 }) gives back a picture no larger than 2048 px on
// its long side and, where it can, under PICTURE_TARGET_CHARS of base64 (PNG
// first; JPEG when the PNG is still large; smaller JPEG after that). It uses
// the system's own tools: sips on macOS, ImageMagick on Linux, .NET's drawing
// classes on Windows, on files in a private temporary folder (no picture data
// on any command line). Without a tool it returns the picture unchanged, and
// the caller's own limit (MAX_IMAGE_BASE64_CHARS) decides.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { psArgs } from "./powershell.js";

/** Longest side the model uses. */
export const PICTURE_MAX_SIDE = 2048;
/** A picture's base64 Morse aims for: up to 4 of them fit one step's body. */
export const PICTURE_TARGET_CHARS = 1_200_000;

const run0 = (file, args, { timeout = 30000, env } = {}) => new Promise((resolve) => {
  execFile(file, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 1 << 20, ...(env && { env }) }, (err, out) => resolve(err ? null : out));
});

/** "png" or "jpeg" from the bytes' own signature, or null (whatever the label says). */
export function imageKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpeg";
  return null;
}

/** { width, height } of a PNG or JPEG from its bytes, or null. */
export function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // PNG: the IHDR chunk right after the 8-byte signature.
  if (buf.readUInt32BE(0) === 0x89504e47 && buf.toString("latin1", 12, 16) === "IHDR") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: walk the markers to the first start-of-frame.
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

const b64Len = (n) => 4 * Math.ceil(n / 3);

/**
 * picture: { mime, base64 }. Returns { mime, base64 } (maybe the same one).
 * opts (tests): platform, run(file, args, { env }) -> stdout|null, tmpdir,
 * maxSide, targetChars.
 */
export async function fitImage(picture, { platform = process.platform, run = run0, tmpdir = os.tmpdir(), maxSide = PICTURE_MAX_SIDE, targetChars = PICTURE_TARGET_CHARS } = {}) {
  const mime = picture?.mime || "image/png";
  const base64 = picture?.base64;
  if (typeof base64 !== "string" || !/^image\/(png|jpeg)$/.test(mime)) return picture;
  const buf = Buffer.from(base64, "base64");
  // The tools run only on bytes that are really a PNG or a JPEG, read as that
  // (an attached file labelled PNG could be anything: ImageMagick would pick a
  // decoder from its content). Anything else goes as it is, and the caller's
  // limit decides.
  const kind = imageKind(buf);
  const size = kind ? imageSize(buf) : null;
  if (!kind || !size) return picture;
  if (Math.max(size.width, size.height) <= maxSide && base64.length <= targetChars) return picture;

  const dir = await fs.mkdtemp(path.join(tmpdir, "morse-picture-"));
  try {
    const input = path.join(dir, kind === "png" ? "in.png" : "in.jpg");
    await fs.writeFile(input, buf, { mode: 0o600 });
    // Each try: a side and a format; the first one under the target wins,
    // else the smallest made.
    const tries = [
      { side: maxSide, jpeg: false },
      { side: maxSide, jpeg: true, quality: 80 },
      { side: Math.round(maxSide * 0.75), jpeg: true, quality: 70 },
    ];
    let best = null;
    for (const t0 of tries) {
      // Never larger than it is: a tool may scale a small picture up to the side asked for.
      const t = { ...t0, side: Math.min(t0.side, Math.max(size.width, size.height)) };
      const out = path.join(dir, `out-${t.side}-${t.jpeg ? `q${t.quality}.jpg` : "png.png"}`);
      if (!(await shrink(input, out, { ...t, from: kind }, { platform, run }))) continue;
      const made = await fs.readFile(out).catch(() => null);
      if (!made || made.length < 8) continue;
      const cand = { mime: t.jpeg ? "image/jpeg" : "image/png", base64: made.toString("base64") };
      if (!best || cand.base64.length < best.base64.length) best = cand;
      if (cand.base64.length <= targetChars) return cand;
    }
    // Nothing could shrink it (no tool): as it was. Else the smallest made, if smaller.
    return best && best.base64.length < b64Len(buf.length) ? best : picture;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// Scales `input` to fit `side` px on its long side (never up) and writes `out`
// as PNG or JPEG. true when the tool ran.
async function shrink(input, out, { side, jpeg, quality, from }, { platform, run }) {
  if (platform === "darwin") {
    const args = ["-Z", String(side), ...(jpeg ? ["-s", "format", "jpeg", "-s", "formatOptions", String(quality)] : ["-s", "format", "png"]), input, "--out", out];
    return (await run("sips", args)) != null;
  }
  if (platform === "win32") {
    // The paths go in through the environment, never inside the script.
    const script = `Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($env:MORSE_PIC_IN)
$scale = [Math]::Min(1.0, ${Number(side)} / [Math]::Max($src.Width, $src.Height))
$w = [Math]::Max(1, [int]($src.Width * $scale)); $h = [Math]::Max(1, [int]($src.Height * $scale))
$dst = New-Object System.Drawing.Bitmap $w, $h
$g = [System.Drawing.Graphics]::FromImage($dst)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.DrawImage($src, 0, 0, $w, $h)
${jpeg
    ? `$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$p = New-Object System.Drawing.Imaging.EncoderParameters 1
$p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]${Number(quality)})
$dst.Save($env:MORSE_PIC_OUT, $codec, $p)`
    : `$dst.Save($env:MORSE_PIC_OUT, [System.Drawing.Imaging.ImageFormat]::Png)`}
$g.Dispose(); $dst.Dispose(); $src.Dispose()
'ok'`;
    return (await run("powershell", psArgs(script), { env: { ...process.env, MORSE_PIC_IN: input, MORSE_PIC_OUT: out } })) != null;
  }
  // Linux: ImageMagick ("convert", or "magick" in version 7). ">" scales down only.
  // The decoder and encoder are named ("png:", "jpeg:"), never guessed from the
  // content, and its memory and size are bounded.
  const args = ["-limit", "memory", "256MiB", "-limit", "map", "512MiB", "-limit", "width", "16KP", "-limit", "height", "16KP",
    `${from}:${input}`, "-resize", `${side}x${side}>`, ...(jpeg ? ["-quality", String(quality)] : []), `${jpeg ? "jpeg" : "png"}:${out}`];
  return (await run("convert", args)) != null || (await run("magick", args)) != null;
}
