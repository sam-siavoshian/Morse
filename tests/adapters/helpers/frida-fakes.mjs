// Stand-ins for what installing Frida on demand touches
// (src/adapters/native/frida.js): the pins, a Node with npm beside it, npm
// itself, and the download of the native part. Used by
// tests/adapters/frida-install.test.js and its child processes.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

// A tar archive: entries { name, data, type?: "0" | "5" | "x" | "L" }.
// ustar headers, as GNU and bsdtar write them.
export function tar(entries) {
  const blocks = [];
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0, "utf8");
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write("        ", 148);
    h.write(type, 156);
    h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    blocks.push(header(e.name, data.length, e.type || "0"), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

// One pax extended-header record: "<length> key=value\n", the length counting itself.
export function pax(key, value) {
  const body = ` ${key}=${value}\n`;
  let n = body.length + 1;
  while (String(n).length + body.length !== n) n = String(n).length + body.length;
  return `${n}${body}`;
}
export const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export const BINDING_BYTES = Buffer.from("not really a native module, but the bytes Morse pinned");
export const archive = (bytes = BINDING_BYTES) => gzipSync(tar([
  { name: "build/", type: "5" },
  { name: "../../escaped.node", data: "must never be written" },
  { name: "./build/frida_binding.node", data: bytes },
]));

// What `npm ci` leaves for the pins makePins writes: node_modules/frida with
// a module that reads its native part (the file it would load) when imported,
// and says where it was loaded from. Paths are "/"-separated, under the install.
export function fakeTree(version = "17.32.1") {
  return {
    "node_modules/frida/package.json": JSON.stringify({ name: "frida", version, type: "module", exports: { ".": "./build/src/frida.js" } }),
    "node_modules/frida/build/src/frida.js": 'import { readFileSync } from "node:fs";\nexport const binding = readFileSync(new URL("../frida_binding.node", import.meta.url), "utf8");\nexport const loadedFrom = import.meta.url;\n',
  };
}

// app/ondemand/frida as Morse ships it, for `key`: the archive's address and
// SHA-256, and files.json listing fakeTree() and the native part `binding`.
export function makePins(dir, { key = `${process.platform}-${process.arch}`, binding = BINDING_BYTES, bytes = archive(binding), version = "17.32.1" } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "morse-frida", private: true, dependencies: { frida: version } }));
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ name: "morse-frida", lockfileVersion: 3, packages: {} }));
  fs.writeFileSync(path.join(dir, "binding.json"), JSON.stringify({ frida: version, napi: 8, file: "build/frida_binding.node", files: key ? { [key]: { url: "https://downloads.example/frida-binding.tar.gz", sha256: sha256(bytes), size: bytes.length } } : {} }));
  const files = {};
  for (const [rel, text] of Object.entries(fakeTree(version))) files[rel.slice("node_modules/frida/".length)] = sha256(Buffer.from(text));
  fs.writeFileSync(path.join(dir, "files.json"), JSON.stringify({ frida: version, packages: { "node_modules/frida": { version, files } }, bindings: key ? { [key]: { sha256: sha256(binding), size: binding.length } } : {} }));
  return dir;
}

// A Node.js laid out like the one the app downloads: bin/node and npm beside it.
export function makeRuntime(dir) {
  const npm = path.join(dir, "lib", "node_modules", "npm", "bin");
  fs.mkdirSync(npm, { recursive: true });
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(npm, "npm-cli.js"), "");
  fs.writeFileSync(path.join(dir, "bin", "node"), "");
  return path.join(dir, "bin", "node");
}

// `npm ci` as far as the installer can tell: fakeTree(), plus what npm adds
// beside it (its hidden lock file, a .bin link). Appends a line to `counter`
// each run. extra: { path: text } written too (a file files.json doesn't list).
export function fakeNpm({ counter = null, version = "17.32.1", delayMs = 0, fail = null, extra = {} } = {}) {
  const calls = [];
  const run = async (command, args, { cwd }) => {
    calls.push({ command, args, cwd });
    if (counter) fs.appendFileSync(counter, `npm ${process.pid}\n`);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (fail) throw new Error(fail);
    for (const [rel, text] of Object.entries({ ...fakeTree(version), ...extra })) {
      const abs = path.join(cwd, ...rel.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
    }
    fs.writeFileSync(path.join(cwd, "node_modules", ".package-lock.json"), "{}");
    fs.mkdirSync(path.join(cwd, "node_modules", ".bin"), { recursive: true });
    if (process.platform === "win32") fs.writeFileSync(path.join(cwd, "node_modules", ".bin", "frida.cmd"), "");
    else fs.symlinkSync("../frida/build/src/frida.js", path.join(cwd, "node_modules", ".bin", "frida"));
  };
  run.calls = calls;
  return run;
}

// Stands in for loading the native part (a real one would be dlopen'd): keeps
// each path it's given and the bytes that were there at that moment.
export function fakeNative() {
  const calls = [];
  const load = (file) => { calls.push({ file, bytes: fs.readFileSync(file) }); };
  load.calls = calls;
  return load;
}

// fetch, serving `bytes` for the pinned address. hang: never finishes the body.
export function fakeFetch({ bytes = archive(), counter = null, hang = false, routes = {} } = {}) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (counter) fs.appendFileSync(counter, `fetch ${process.pid}\n`);
    if (routes[url]) return routes[url]();
    if (hang) {
      const body = new ReadableStream({ start(c) { c.enqueue(bytes.subarray(0, 10)); } });
      return new Response(body, { status: 200 });
    }
    return new Response(bytes, { status: 200 });
  };
  impl.calls = calls;
  return impl;
}
