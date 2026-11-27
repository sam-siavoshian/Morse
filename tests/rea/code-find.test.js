// How native_find_function ranks what REA finds, on a scripted REA client.
// Seen for real on galculator (GTK, symbols kept): a name search listed thirty
// imported GTK stubs ("<EXTERNAL>::gtk_…") before the app's own handlers, and a
// string search read references for the first 16 matching strings only — all
// of them symbol names nothing refers to — and found no function at all.
import { test } from "node:test";
import assert from "node:assert/strict";
import { openCode, nameRank } from "../../src/rea/code.js";
import { rankCandidates } from "../../src/rea/dossier.js";

const self = process.execPath; // any real file: start() stats it

function client(answers) {
  const calls = [];
  return {
    calls,
    async call(name, args) {
      calls.push([name, args]);
      const a = answers[name];
      return typeof a === "function" ? a(args) : a;
    },
    async stop() {},
  };
}
const session = { result: { analysis_provider_binding: { provider: { id: "ghidra" } } } };
const segs = { normalized_result: [{ start: "0x100000", image_base: "0x100000" }] };

test("find by name: the program's own functions first, best match first; import stubs last and marked", async () => {
  const proc = (address, value, extra = {}) => ({ address, value, procedure: { external: false, thunk: false, ...extra } });
  const c = client({
    open_binary: {}, binary_session: session, list_segments: segs,
    search_procedures: { normalized_result: [
      { address: "EXTERNAL:0x20", value: "<EXTERNAL>::gtk_button_get_label", procedure: { external: true } },
      proc("0x10d200", "<EXTERNAL>::gtk_button_set_label", { thunk: true }),
      proc("0x116b10", "on_gfunc_button_clicked"),
      proc("0x115480", "on_operation_button_clicked"),
      proc("0x1169d0", "button"),
    ] },
  });
  const v = openCode(self, { client: c, engine: "rea" });
  const r = await v.find({ name: "button" });
  assert.deepEqual(r.functions.map((f) => f.name), ["button", "on_gfunc_button_clicked", "on_operation_button_clicked", "gtk_button_set_label"]);
  assert.equal(r.functions.at(-1).import, true);
  assert.match(r.limits.join(" "), /1 match\(es\) are imported library functions/);
  assert.ok(nameRank("save", "save") < nameRank("save_as", "save") && nameRank("save_as", "save") < nameRank("autosave", "save") && nameRank("autosave", "save") < nameRank("autosaved", "save"));
});

test("find by string: exact and short strings first, and unreferenced ones don't stop the search", async () => {
  const strings = [
    ...Array.from({ length: 20 }, (_, i) => ({ address: `0x105${String(i).padStart(3, "0")}`, value: `display_symbol_name_${i}` })),
    { address: "0x124c3f", value: "display" },
    { address: "0x124d00", value: "result display: %s" },
  ];
  const refs = { "0x124c3f": ["0x11b266"], "0x124d00": ["0x11c010"] };
  const c = client({
    open_binary: {}, binary_session: session, list_segments: segs,
    search_strings: { normalized_result: strings },
    xrefs: ({ address }) => ({ normalized_result: refs[address] || [] }),
    resolve_containing_procedure: ({ address }) => ({ normalized_result: { found: true, procedure: { address: address === "0x11b266" ? "0x11b220" : "0x11c000", name: address === "0x11b266" ? "show_display" : "log_result" } } }),
  });
  const v = openCode(self, { client: c, engine: "rea" });
  const r = await v.find({ string: "display" });
  assert.deepEqual(r.functions.map((f) => f.name), ["show_display", "log_result"]);
  assert.equal(c.calls.filter(([n]) => n === "xrefs")[0][1].address, "0x124c3f", "the exact string is read first");
  assert.ok(c.calls.filter(([n]) => n === "xrefs").length <= 48, "bounded");

  // Nothing refers to any of them: say why, and what to try.
  const c2 = client({ open_binary: {}, binary_session: session, list_segments: segs, search_strings: { normalized_result: strings.slice(0, 3) }, xrefs: { normalized_result: [] } });
  const r2 = await openCode(self, { client: c2, engine: "rea" }).find({ string: "display" });
  assert.deepEqual(r2.functions, []);
  assert.match(r2.limits.join(" "), /3 matching string\(s\) have no references from code[\s\S]*search by `name`/);
});

test("a string referenced only from data says how to find the code that uses it", async () => {
  const c = client({
    open_binary: {}, binary_session: session, list_segments: segs,
    search_strings: { normalized_result: [{ address: "0x1250e1", value: "button_percent" }] },
    xrefs: { normalized_result: ["0x12db88"] },
    resolve_containing_procedure: { normalized_result: { found: false } },
  });
  const r = await openCode(self, { client: c, engine: "rea" }).find({ string: "button_percent" });
  assert.equal(r.functions[0].address, null);
  assert.match(r.functions[0].why.note, /it is data \(a table or structure that holds the string's address\), not code[\s\S]*ref:"0x12db88"/);
});

test("dossier hook candidates: UI handlers first, runtime symbols last", () => {
  const rows = ["_init", "alg_free", "on_number_button_clicked", "main", "save_cb", "display_result_get", "__libc_csu_init", "onSaveClicked", "file_activate"].map((name) => ({ name }));
  assert.deepEqual(rankCandidates(rows).map((r) => r.name), ["on_number_button_clicked", "save_cb", "onSaveClicked", "file_activate", "alg_free", "display_result_get", "_init", "main", "__libc_csu_init"]);
});
