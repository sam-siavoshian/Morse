// Pictures for the model fit what Morse's server takes (src/shared/image.js):
// a Retina screenshot of a big window used to fail the whole run with
// "A picture is too large to send".
import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { fitImage, imageSize, PICTURE_MAX_SIDE, PICTURE_TARGET_CHARS } from "../../src/shared/image.js";
import { MAX_IMAGE_BASE64_CHARS } from "../../src/agent/tools.js";
import { psScript } from "../../src/shared/powershell.js";

// A real PNG: RGB rows, each "fill" or random bytes (random doesn't compress: the worst case).
function png(width, height, { noise = false } = {}) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type, "latin1"), data])) >>> 0);
    return Buffer.concat([len, Buffer.from(type, "latin1"), data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = 1 + width * 3;
  const raw = noise ? crypto.randomBytes(row * height) : Buffer.alloc(row * height, 0x80);
  for (let y = 0; y < height; y++) raw[y * row] = 0; // filter: none
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}
const asPicture = (buf, mime = "image/png") => ({ mime, base64: buf.toString("base64") });

test("the app's limit for one picture is under what Morse's server takes", async () => {
  const { LIMITS } = await import("../../cloud/src/config.js");
  const server = LIMITS.input.maxImageChars;
  assert.equal(typeof server, "number");
  // The server counts the data URL: "data:image/jpeg;base64," plus the base64.
  assert.ok(MAX_IMAGE_BASE64_CHARS + "data:image/jpeg;base64,".length <= server, `${MAX_IMAGE_BASE64_CHARS} + prefix fits ${server}`);
  assert.ok(PICTURE_TARGET_CHARS * 4 < 5_400_000, "four pictures at the target fit one step's body");
});

test("imageSize reads a PNG's and a JPEG's size from their bytes", () => {
  assert.deepEqual(imageSize(png(3024, 1964)), { width: 3024, height: 1964 });
  // A minimal JPEG: SOI, an APP0 segment, then SOF0 with height 600, width 800.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x22, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.deepEqual(imageSize(jpeg), { width: 800, height: 600 });
  assert.equal(imageSize(Buffer.from("not a picture at all, nope")), null);
});

test("a picture already small enough goes as it is, with no tool run", async () => {
  const pic = asPicture(png(1200, 800));
  let ran = 0;
  assert.equal(await fitImage(pic, { platform: "darwin", run: async () => { ran++; return ""; } }), pic);
  assert.equal(ran, 0);
});

// A fake tool: writes `sizes[n]` bytes to the --out/last path on its n-th run (null: the tool failed).
function fakeTool(sizes, calls) {
  return async (file, args, opts = {}) => {
    calls.push({ file, args, env: opts.env });
    const n = calls.length - 1;
    if (sizes[n] == null) return null;
    const out = file === "powershell" ? opts.env.MORSE_PIC_OUT : String(args.at(-1)).replace(/^(png|jpeg):/, "");
    await fs.writeFile(out, Buffer.alloc(sizes[n], 7));
    return "ok";
  };
}

test("macOS: sips scales to 2048 px as PNG; still large, JPEG; still large, a smaller JPEG; the first under the target wins", async () => {
  const big = asPicture(png(3024, 1964));
  // PNG still 3 MB (too big), JPEG 80 fits.
  let calls = [];
  const res = await fitImage(big, { platform: "darwin", run: fakeTool([3_000_000, 600_000], calls) });
  assert.equal(res.mime, "image/jpeg");
  assert.equal(Buffer.from(res.base64, "base64").length, 600_000);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].file, "sips");
  assert.deepEqual(calls[0].args.slice(0, 5), ["-Z", "2048", "-s", "format", "png"]);
  assert.deepEqual(calls[1].args.slice(0, 7), ["-Z", "2048", "-s", "format", "jpeg", "-s", "formatOptions"]);
  assert.equal(calls[1].args[7], "80");
  // Nothing under the target: the smallest made (the original here is ~17 MB of noise).
  calls = [];
  const heavy = asPicture(png(3024, 1964, { noise: true }));
  const none = await fitImage(heavy, { platform: "darwin", run: fakeTool([3_000_000, 2_000_000, 1_500_000], calls) });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].args.slice(0, 2), ["-Z", String(Math.round(PICTURE_MAX_SIDE * 0.75))]);
  assert.equal(Buffer.from(none.base64, "base64").length, 1_500_000);
  // No tool at all: the picture as it was (the caller's limit decides).
  assert.equal(await fitImage(big, { platform: "darwin", run: async () => null }), big);
  // Every output larger than the original (a big but light picture): the original.
  assert.equal(await fitImage(big, { platform: "darwin", run: fakeTool([3_000_000, 2_000_000, 1_500_000], []) }), big);
});

test("never scaled up: a small picture that's only heavy keeps its size", async () => {
  const heavy = asPicture(png(1000, 800, { noise: true })); // ~3.2 MB of noise, 1000 px wide
  assert.ok(heavy.base64.length > PICTURE_TARGET_CHARS);
  const calls = [];
  await fitImage(heavy, { platform: "darwin", run: fakeTool([500_000], calls) });
  assert.equal(calls[0].args[1], "1000", "the long side asked for is the picture's own, not 2048");
});

test("Windows: .NET drawing, the paths only in the environment; Linux: ImageMagick, down only", async () => {
  const big = asPicture(png(3024, 1964));
  const calls = [];
  const res = await fitImage(big, { platform: "win32", run: fakeTool([400_000], calls) });
  assert.equal(res.mime, "image/png");
  assert.equal(calls[0].file, "powershell");
  const script = psScript(calls[0].args);
  assert.match(script, /\$env:MORSE_PIC_IN/);
  assert.match(script, /2048/);
  assert.doesNotMatch(script, /morse-picture-/, "no path inside the script");
  assert.match(calls[0].env.MORSE_PIC_IN, /morse-picture-.*in\.png$/);

  const lin = [];
  await fitImage(big, { platform: "linux", run: fakeTool([null, 400_000], lin) });
  assert.equal(lin[0].file, "convert");
  // Named decoder and encoder (never sniffed from the content), bounded memory.
  const i = lin[0].args.findIndex((a) => /^png:.*in\.png$/.test(a));
  assert.ok(i > 0, JSON.stringify(lin[0].args));
  assert.deepEqual(lin[0].args.slice(i + 1, i + 3), ["-resize", "2048x2048>"]);
  assert.match(lin[0].args.at(-1), /^png:/);
  assert.ok(lin[0].args.includes("-limit"));
  assert.equal(lin[1].file, "magick", "ImageMagick 7's name when convert isn't there");
});

test("only a real PNG or JPEG goes to a tool, read as what its bytes are; anything else goes as it is", async () => {
  let ran = 0;
  const run = async () => { ran++; return ""; };
  // An SVG (or anything) labelled PNG: no tool sees it.
  const svg = { mime: "image/png", base64: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><image href='file:///etc/passwd'/></svg>".repeat(30000)).toString("base64") };
  assert.equal(await fitImage(svg, { platform: "linux", run }), svg);
  assert.equal(ran, 0);
  // A PNG labelled JPEG is read as a PNG.
  const calls = [];
  await fitImage({ mime: "image/jpeg", base64: png(3024, 1964).toString("base64") }, { platform: "linux", run: fakeTool([400_000], calls) });
  assert.ok(calls[0].args.some((a) => /^png:.*in\.png$/.test(a)), JSON.stringify(calls[0].args));
});

test("the temporary folder is private and gone afterwards", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "morse-picture-test-"));
  try {
    let seen = null;
    await fitImage(asPicture(png(3024, 1964)), { platform: "darwin", tmpdir: tmp, run: async (f, args) => { seen = path.dirname(args.at(-1)); seen = { dir: seen, mode: (await fs.stat(seen)).mode & 0o777 }; await fs.writeFile(args.at(-1), Buffer.alloc(100)); return ""; } });
    // A folder only this user can open (Windows keeps no such mode bits).
    if (process.platform !== "win32") assert.equal(seen.mode, 0o700);
    assert.deepEqual(await fs.readdir(tmp), []);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test("macOS for real: a 3000×2000 worst-case screenshot comes back at most 2048 px and under the server's limit", { skip: process.platform !== "darwin" && "macOS only (sips)" }, async () => {
  const big = asPicture(png(3000, 2000, { noise: true }));
  assert.ok(big.base64.length > 20_000_000, "the input is far over the limit");
  const res = await fitImage(big);
  const size = imageSize(Buffer.from(res.base64, "base64"));
  assert.ok(Math.max(size.width, size.height) <= PICTURE_MAX_SIDE, JSON.stringify(size));
  assert.ok(res.base64.length <= MAX_IMAGE_BASE64_CHARS, `${res.base64.length} chars`);
});
