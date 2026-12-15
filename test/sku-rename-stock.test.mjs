// The store's stock counts and an order's lines read through
// data/skuAliases.json (#287, 2026-12-15): what the criteria tests in
// stock.test.mjs and edit.test.mjs reach only from outside.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  currentSkus, heldOf, linesByCurrent,
} from "../assets/scripts/order/lib/catalog.mjs";
import {
  adjust, COUNTS, getCounts, setCount, setCounts,
} from "../netlify/functions/lib/stock.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const OLD_FEET = "NFF-CHK-FET-0075-0125";
const NEW_FEET = "NFF-CHK-FET-10-14";
const EGGS = "NFF-CHK-EGG-LG";

// What the store holds, as written, with no alias read over it.
const kept = (stores) => stores.stock.get(COUNTS);

// A store holding counts as an older deploy wrote them.
const legacy = async (counts) => {
  const stores = testStores();

  await stores.stock.set(COUNTS, counts);

  return stores;
};

describe("stock counts kept under a renamed SKU", () => {
  it("read as the new SKU's", async () => {
    const stores = await legacy({ [OLD_FEET]: 4, [EGGS]: 9 });

    assert.deepEqual(await getCounts(stores), { [NEW_FEET]: 4, [EGGS]: 9 });
  });

  it("give way to a count the new SKU has of its own", async () => {
    const stores = await legacy({ [OLD_FEET]: 4, [NEW_FEET]: 2 });

    assert.deepEqual(await getCounts(stores), { [NEW_FEET]: 2 });
  });

  it("move to the new key on the next write", async () => {
    const stores = await legacy({ [OLD_FEET]: 4, [EGGS]: 9 });

    await setCount(stores, EGGS, 8);

    assert.deepEqual(await kept(stores), { [NEW_FEET]: 4, [EGGS]: 8 });
  });

  it("are written under the new key when set whole", async () => {
    const stores = testStores();

    await setCounts(stores, { [OLD_FEET]: 6 });

    assert.deepEqual(await kept(stores), { [NEW_FEET]: 6 });
  });

  it("are set through the old SKU as the new one's", async () => {
    const stores = await legacy({ [NEW_FEET]: 3 });

    await setCount(stores, OLD_FEET, 5);
    assert.deepEqual(await kept(stores), { [NEW_FEET]: 5 });

    await setCount(stores, OLD_FEET, null);
    assert.deepEqual(await kept(stores), {});
  });

  it("move by an order line under either SKU", async () => {
    const stores = await legacy({ [OLD_FEET]: 5 });

    await adjust(stores, [{ sku: OLD_FEET, qty: 2 }], -1);
    assert.deepEqual(await kept(stores), { [NEW_FEET]: 3 });

    await adjust(stores, [{ sku: NEW_FEET, qty: 1 }], 1);
    assert.deepEqual(await kept(stores), { [NEW_FEET]: 4 });
  });
});

describe("currentSkus", () => {
  const aliases = { OLD: "NEW" };

  it("renames each line's SKU and changes nothing else", () => {
    const lines = [
      { sku: "OLD", qty: 2, unitPrice: 5, lineTotal: 10 },
      { sku: "NEW", qty: 1.5 },
      { sku: "OTHER", qty: "x" },
    ];

    assert.deepEqual(currentSkus(lines, aliases), [
      { sku: "NEW", qty: 2, unitPrice: 5, lineTotal: 10 },
      { sku: "NEW", qty: 1.5 },
      { sku: "OTHER", qty: "x" },
    ]);
    assert.equal(lines[0].sku, "OLD", "the lines given are not changed");
  });

  it("passes a line with no SKU through as it is", () => {
    const odd = [null, { qty: 1 }, { sku: 7, qty: 1 }];

    assert.deepEqual(currentSkus(odd, aliases), odd);
  });
});

// The sweep after QA's review (#287): every place that compares a
// stored order's lines with another set reads them by current SKU.
describe("heldOf", () => {
  const aliases = { OLD: "NEW" };

  it("sums a product stored under both SKUs into its current one", () => {
    assert.deepEqual(heldOf([
      { sku: "OLD", qty: 2 }, { sku: "NEW", qty: 1 }, { sku: "X", qty: 4 },
    ], aliases), { NEW: 3, X: 4 });
  });

  it("holds nothing for no lines", () => {
    assert.deepEqual(heldOf(undefined, aliases), {});
  });
});

describe("linesByCurrent", () => {
  const aliases = { OLD: "NEW" };

  it("keys each line by its current SKU, the first line's fields kept " +
    "and the quantities summed", () => {
    const map = linesByCurrent([
      { sku: "OLD", label: "Feet", qty: 2 },
      { sku: "NEW", label: "Feet, new", qty: 3 },
      { sku: "X", label: "Eggs", qty: 1 },
    ], aliases);

    assert.deepEqual([...map], [
      ["NEW", { sku: "NEW", label: "Feet", qty: 5 }],
      ["X", { sku: "X", label: "Eggs", qty: 1 }],
    ]);
  });
});
