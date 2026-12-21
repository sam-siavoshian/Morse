// One license for the code, said the same way everywhere.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = p => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");

test("every package names the license in LICENSE", () => {
  assert.match(read("LICENSE"), /^\s*GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3, 19 November 2007/);
  for (const p of ["", "app/", "app/renderer/", "backend/", "cloud/", "demo/electron-app/"]) {
    assert.equal(JSON.parse(read(`${p}package.json`)).license, "AGPL-3.0-only", `${p}package.json`);
  }
});

test("the README, the terms and the contributing guide agree with it", () => {
  for (const p of ["README.md", "CONTRIBUTING.md", "docs/legal/terms.md"]) {
    const text = read(p);
    assert.match(text, /GNU Affero General Public License v3\.0/, p);
    assert.doesNotMatch(text, /MIT license|closed-source software|noncommercial|all rights reserved|COMPANY LEGAL NAME/i, p);
  }
  assert.match(read("CONTRIBUTING.md"), /sell and license it, under this license or any other/, "Morse can sell what others add");
  assert.doesNotMatch(read("docs/legal/terms.md"), /reverse engineer, decompile|change the Morse app itself/i, "the terms don't take back what the license gives");
});
