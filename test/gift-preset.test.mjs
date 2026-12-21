// Criteria test for the gift card dialog's amount (#1130, Gift card
// dialog: default to the lowest amount and show the chosen preset), the
// box a unit test proves: the default comes from data/gift-cards.json.
// The other boxes, and what the page shows of this one, are
// e2e/gift-preset.criteria.mjs, under the same names.
//
// The name keeps this file out of the runner until the change is
// built: the implementer renames it to gift-preset.test.mjs then.
// Written before the implementation, by a different agent. What each
// test expects is the contract.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const caps = JSON.parse(readFileSync("data/gift-cards.json", "utf8"));

// The files that draw and run the dialog, the one place the issue's
// survey names, and the module that builds it.
const DIALOG = [
  "layouts/partials/order/gift-dialog.html",
  "assets/scripts/order/form/gift-dialog.js",
  "assets/scripts/order/form/gift-cards.js",
];

// Comments set aside: a note may name an amount.
const code = (file) => readFileSync(file, "utf8")
  .replace(/\{\{-?\s*\/\*[\s\S]*?\*\/\s*-?\}\}/g, " ")
  .replace(/\/\*[\s\S]*?\*\//g, " ")
  .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

describe("the gift card dialog's amount (#1130)", () => {
  it("The default amount is read from `data/gift-cards.json`", () => {
    const lowest = Math.min(...caps.presets);
    const literal = new RegExp(`(?<![\\w.])${lowest}(?![\\w.])`);

    assert.ok(caps.presets.length > 1, "presets to choose among");
    // The buttons are the data's presets, and nothing in the dialog
    // writes the lowest of them as a literal of its own.
    assert.match(code(DIALOG[0]), /range[^}]*\$caps\.presets/,
      "the presets drawn from the data");
    for (const file of DIALOG) {
      assert.doesNotMatch(code(file), literal,
        `${file} holds the literal ${lowest}`);
    }
  });
});
