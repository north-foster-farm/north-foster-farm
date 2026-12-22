import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { configDrift, findCopies, scan } from "../bin/facts/check.mjs";

const values = (file, text) => scan(file, text).map((f) => f.value);

describe("one source for every fact (Q21b)", () => {
  it("finds no copy of a data/ value outside data/", () => {
    const found = findCopies().map((f) =>
      `${f.file}:${f.line}: ${f.fact} "${f.value}", from ${f.source}`);

    assert.deepEqual(found, [], "read these from data/ instead " +
      `(node bin/facts/check.mjs lists them):\n${found.join("\n")}`);
  });

  it("keeps netlify.toml's copies in step with data/", () => {
    assert.deepEqual(configDrift(), []);
  });

  it("finds a fee, a day, a window and the phone in page text", () => {
    assert.deepEqual(values("content/x.md",
      "Delivery is $5 on Thursdays, 10:00 AM to 4:00 PM."),
    ["$5", "Thursday", "10:00 AM to 4:00 PM"]);
    assert.deepEqual(values("layouts/x.html", "Call (401) 578-3713"),
      ["(401) 578-3713"]);
  });

  it("finds the farm's name in templates and code, not in content", () => {
    assert.deepEqual(values("layouts/x.html",
      "<a aria-label=\"North Foster Farm, home\">"), ["North Foster Farm"]);
    assert.deepEqual(values("assets/scripts/x.js",
      "label: \"North Foster Farm\""), ["North Foster Farm"]);
    assert.deepEqual(values("content/x.md",
      "North Foster Farm is a small family farm"), []);
  });

  it("finds a copy of the Use credit sentence, however it is quoted", () => {
    const copy = "copy of data/emails/credit.json";
    assert.equal(values("netlify/x.mjs",
      "p(\"At checkout, select \\\"Use credit\\\".\")").length, 1, copy);
    assert.equal(values("netlify/x.mjs",
      "p('At checkout, select \"Use credit\".')").length, 1, copy);
    for (const quoted of ["“Use credit”", "&quot;Use credit&quot;",
      "&#34;Use credit&#34;", "‘Use credit’"]) {
      assert.equal(values("layouts/x.html",
        `<p>At checkout, select ${quoted}.</p>`).length, 1, quoted);
    }
    assert.equal(values("netlify/x.mjs",
      "p(\"At checkout, SELECT 'use credit'.\")").length, 1, copy);
    assert.deepEqual(values("assets/scripts/x.js",
      "label = `Use credit (${dollars(cents)})`"), []);
    assert.deepEqual(values("data/emails/credit.json",
      "{ \"useCredit\": \"At checkout, select \\\"Use credit\\\".\" }"), []);
  });

  it("finds the Use credit sentence in any email data but its source", () => {
    const line = "{ \"useIt\": \"At checkout, select \\\"Use credit\\\".\" }";
    assert.equal(values("data/emails/launch.json", line).length, 1);
    assert.deepEqual(values("data/emails/credit.json", line), []);
  });

  it("finds the Use credit sentence quoted with HTML entities", () => {
    for (const quoted of ["&ldquo;Use credit&rdquo;",
      "&#x22;Use credit&#x22;", "&#X22;Use credit&#X22;"]) {
      assert.equal(values("layouts/x.html",
        `<p>At checkout, select ${quoted}.</p>`).length, 1, quoted);
    }
    for (const other of ["select a use credit option", "Use credit ($5.50)"]) {
      assert.ok(!scan("layouts/x.html", `<p>${other}</p>`)
        .some((f) => f.fact === "use credit"), other);
    }
  });

  it("reads a dollar amount whole", () => {
    assert.deepEqual(values("content/x.md", "$55 or $400"), []);
    assert.deepEqual(values("content/x.md", "$50 or $5.00"), ["$5", "$50"]);
  });

  it("skips comments, but not strings, in a script", () => {
    assert.deepEqual(values("assets/scripts/x.js",
      "// a $5 fee\nconst s = \"Thursday\"; /* $40 */"), ["Thursday"]);
    assert.deepEqual(values("layouts/x.html",
      "{{/* $40 */}}<!-- $40 -->{{- /* $150 */ -}}"), []);
  });
});
