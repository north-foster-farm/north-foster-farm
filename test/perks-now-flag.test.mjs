// `bin/nff perks add --now` is a bare flag (#1099): a value given to it
// is refused before anything is written.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("perks add refuses a value for --now and writes nothing", () => {
  for (const flag of ["--now=yes", "--now=1", "--now=false"]) {
    const r = spawnSync(process.execPath, [
      join(root, "bin", "nff"), "perks", "add", "now-flag@example.test",
      "free-delivery", flag, "--yes",
    ], {
      cwd: root, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    const text = `${r.stdout}\n${r.stderr}`;

    assert.equal(r.status, 1, `${flag} exits 1:\n${text}`);
    assert.match(r.stderr, /--now takes no value/, `${flag} says why`);
    assert.doesNotMatch(text, /Added free-delivery/, "no success line");
    assert.doesNotMatch(text, /perk\.added/, "no perk written");
  }
});
