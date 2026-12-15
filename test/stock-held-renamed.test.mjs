// A paid order being changed (?edit=) counts what it holds as
// available, so a line that sold out since can stay (order/stock.js,
// `held`). The order page seeds `held` from the order's lines, and the
// rows carry each product's current SKU, so a line stored under a
// renamed one (#287: the feet, 2026-12-15) must be held under the SKU
// its row has. The seeding is inside OrderForm.startEdit, which needs
// a browser, so this holds the helper it is to call, `heldOf` in
// lib/catalog.mjs ({ [current SKU]: qty } through data/skuAliases.json),
// and that the page calls it. The browser case is in
// e2e/sku-alias.spec.mjs.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import aliases from "../data/skuAliases.json" with { type: "json" };
import * as catalogLib from "../assets/scripts/order/lib/catalog.mjs";
import { Stock } from "../assets/scripts/order/stock.js";
import { element, stockRow } from "./stock-page.mjs";

const OLD_FEET = "NFF-CHK-FET-0075-0125";
const NEW_FEET = "NFF-CHK-FET-10-14";
const FEET = "Feet, 1.0 – 1.4 lbs";

globalThis.document ||= { getElementById: () => null, ...element() };

// A paid order's two packs of feet, stored before the rename.
const LINES = [{ sku: OLD_FEET, label: FEET, qty: 2 }];

// The feet's row on the page being changed, at the order's 2, once
// stock answers `state` for the feet.
const rowAfter = (state) => {
  const { form, input } = stockRow({ sku: NEW_FEET, qty: 2, label: "Feet" });
  const stock = new Stock(form, { onChange() {} });

  stock.held = catalogLib.heldOf(LINES, aliases);
  stock.items = { [NEW_FEET]: state };
  stock.apply();

  return Number(input.value);
};

describe("a renamed SKU in a paid order being changed (#287)", () => {
  it("keeps its line at the quantity the order holds, opened for " +
    "editing while that product is sold out or short", () => {
    assert.equal(typeof catalogLib.heldOf, "function",
      "lib/catalog.mjs has no heldOf");
    assert.deepEqual(catalogLib.heldOf(LINES, aliases), { [NEW_FEET]: 2 });

    assert.equal(rowAfter({ inStock: false, available: 0 }), 2,
      "sold out");
    assert.equal(rowAfter({ inStock: true, available: 1 }), 2,
      "one left");

    const page = readFileSync(new URL(
      "../assets/scripts/order/order-form.js", import.meta.url
    ), "utf8");

    assert.match(page, /this\.stock\.held\s*=\s*heldOf\(/,
      "order-form.js seeds the held packs with heldOf");
  });
});
