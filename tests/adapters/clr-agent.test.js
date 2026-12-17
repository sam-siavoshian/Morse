import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { existsSync, promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import { clrRelaunchEnv, connectClrAgent } from "../../src/adapters/native/clr.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

test("Phase 3: CoreCLR startup hook env preserves existing hooks across macOS/Linux and Windows", () => {
  assert.ok(existsSync(path.join(ROOT, "native/morse-clr/MorseClrAgent.csproj")));
  assert.ok(existsSync(path.join(ROOT, "native/morse-clr/StartupHook.cs")));
  assert.ok(existsSync(path.join(ROOT, "native/morse-clr/PatchEngine.cs")));

  const macEnv = clrRelaunchEnv({
    agentDll: "/opt/morse/MorseClrAgent.dll",
    pipePath: "/tmp/morse-clr-1.sock",
    existingHooks: "/existing/Hook.dll",
    platform: "darwin",
  });
  assert.equal(macEnv.DOTNET_STARTUP_HOOKS, "/existing/Hook.dll:/opt/morse/MorseClrAgent.dll");
  assert.equal(macEnv.MORSE_CLR_PIPE, "/tmp/morse-clr-1.sock");

  const winEnv = clrRelaunchEnv({
    agentDll: "C:\\morse\\MorseClrAgent.dll",
    pipePath: "\\\\.\\pipe\\morse-clr-9",
    existingHooks: "C:\\other\\Hook.dll",
    platform: "win32",
  });
  assert.equal(winEnv.DOTNET_STARTUP_HOOKS, "C:\\other\\Hook.dll;C:\\morse\\MorseClrAgent.dll");
});

test("Phase 3: connectClrAgent reflects assemblies/types/methods and hooks/unhooks over loopback IPC", async () => {
  const sockPath = path.join(os.tmpdir(), `morse-clr-test-${process.pid}-${Date.now()}.sock`);
  const hooks = new Map();
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (d) => {
      buf += d.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        let result = null;
        if (msg.op === "listAssemblies") result = [{ name: "AvaloniaApp", version: "1.0.0.0" }];
        else if (msg.op === "listTypes") result = [{ name: "AvaloniaApp.MainViewModel", assembly: "AvaloniaApp" }];
        else if (msg.op === "listMethods") result = [{ name: "SaveDocument", returnType: "System.Boolean", isStatic: false }];
        else if (msg.op === "hookMethod") {
          hooks.set("clr-1", msg);
          result = { hookId: "clr-1", type: msg.type, method: msg.method, functionPointer: "0x7ff812340000" };
        } else if (msg.op === "unhook") {
          result = { hookId: msg.hookId, removed: hooks.delete(msg.hookId) };
        }
        conn.write(JSON.stringify({ id: msg.id, ok: true, result }) + "\n");
      }
    });
  });

  await new Promise((r) => server.listen(sockPath, r));
  try {
    const client = await connectClrAgent(sockPath);
    const asms = await client.listAssemblies();
    assert.equal(asms[0].name, "AvaloniaApp");
    const types = await client.listTypes("MainView");
    assert.equal(types[0].name, "AvaloniaApp.MainViewModel");
    const methods = await client.listMethods("AvaloniaApp.MainViewModel");
    assert.equal(methods[0].name, "SaveDocument");
    const h = await client.hookMethod("AvaloniaApp.MainViewModel", "SaveDocument", "observe");
    assert.equal(h.hookId, "clr-1");
    assert.equal(h.functionPointer, "0x7ff812340000");
    const un = await client.unhook("clr-1");
    assert.equal(un.removed, true);
    client.close();
  } finally {
    server.close();
    await fs.rm(sockPath, { force: true }).catch(() => {});
  }
});
