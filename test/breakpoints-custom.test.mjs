// The custom widths in assets/scripts/utils/breakpoints.mjs, held to
// the stylesheet queries its comment names (#1135), so the table
// cannot drift from the SCSS before Tailwind's `@theme` reads it.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CUSTOM_BREAKPOINTS } from "../assets/scripts/utils/breakpoints.mjs";

const STYLES = join(import.meta.dirname, "..", "assets/styles/components");

const read = (name) => readFileSync(join(STYLES, `_${name}.scss`), "utf8");

const px = (width) => `${width}px`;
const pxBelow = (width) => `${(width - 0.02).toFixed(2)}px`;
const rem = (width) => `${width / 16}rem`;
const remBelow = (width) => `${(width / 16 - 0.02).toFixed(2)}rem`;

// Each width, the query it builds and the stylesheets that hold it.
const USES = [
  ["phone", "max-width", pxBelow, ["cart", "header", "touch", "account"]],
  ["phoneLg", "max-width", pxBelow, ["cart"]],
  ["narrow", "max-width", rem, ["order", "policy"]],
  ["narrow", "max-width", remBelow, ["policy"]],
  ["wide", "min-width", px, ["home"]],
];

describe("the custom breakpoints", () => {
  it("names the four custom widths", () => {
    assert.deepEqual(Object.keys(CUSTOM_BREAKPOINTS).sort(),
      ["narrow", "phone", "phoneLg", "wide"]);
  });

  for (const [name, feature, form, sheets] of USES) {
    const query = `@media (${feature}: ${form(CUSTOM_BREAKPOINTS[name])})`;
    for (const sheet of sheets) {
      it(`${name} gives _${sheet}.scss its ${query}`, () => {
        assert.ok(read(sheet).includes(query),
          `_${sheet}.scss holds no ${query}`);
      });
    }
  }
});
