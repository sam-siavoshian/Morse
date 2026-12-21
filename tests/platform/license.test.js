// One license for the code, said the same way everywhere.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = p => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

test("every package names the license in LICENSE", () => {
  assert.match(read("LICENSE"), /^Required Notice: Copyright \(c\) \d{4} .+\n\n# PolyForm Noncommercial License 1\.0\.0\n/);
  for (const p of ["", "app/", "app/renderer/", "backend/", "cloud/", "demo/electron-app/"]) {
    assert.equal(JSON.parse(read(`${p}package.json`)).license, "PolyForm-Noncommercial-1.0.0", `${p}package.json`);
  }
});

test("the README, the terms and the contributing guide agree with it", () => {
  for (const p of ["README.md", "CONTRIBUTING.md", "docs/legal/terms.md"]) {
    const text = read(p);
    assert.match(text, /PolyForm Noncommercial License 1\.0\.0/, p);
    assert.doesNotMatch(text, /MIT license|closed-source software|open.source software|COMPANY LEGAL NAME/i, p);
  }
  assert.match(read("CONTRIBUTING.md"), /sell and license it, under this license or any other/, "Morse can sell what others add");
});
