// SKUs renamed on 2026-10-21 and 2026-12-15 (#267, #287,
// docs/sku-map.csv). A past order's Reorder link and a saved cart
// still carry the old ones: the order page maps them to the new ones
// (data/skuAliases.json), names an archived one, and never shows a
// customer a raw SKU. A paid order holding a renamed SKU can be
// changed, its line under the new SKU. One holding a SKU no alias
// leads to can't be changed, only cancelled (test/edit.test.mjs and
// test/account.test.mjs hold the server's side). (2026-12-15, #287:
// this said no order holding an old SKU could be changed.)

import { CUSTOMER, ORDER, cannedDates } from "./support/canned.mjs";
import { OrderPage, SUITE_STOCK, expect, test } from "./support/order.mjs";

const OLD = "NFF-CHK-BRSBL-0000-0125";
const NEW = "NFF-CHK-BRSBL-10-12";
const HEN = "NFF-CHK-CRN-0000-0300";

// The archived hen pinned at none beside the suite's SKUs (#507), so
// no line here reads a count the spec didn't set.
test.use({ stockPins: { ...SUITE_STOCK, [HEN]: 0 } });
const qty = (page, sku) => page.locator(`[data-qty="${sku}"]`);

// In neither the catalog nor data/skuAliases.json.
const UNKNOWN = "NFF-CHK-GONE-10-12";

// A paid order of two packs under `sku`, as /api/account/orders sends
// it.
const holding = (sku, canChange) => ({
  ...ORDER,
  lines: [{ sku, label: "Boneless Breasts, 1.0 – 1.2 lbs",
    qty: 2, unitPrice: 15, lineTotal: 30 }],
  totals: { ...ORDER.totals, subtotal: 3000, total: 3000 },
  canChange,
});

// The account and the dates canned, so this runs on a local build.
const canned = async (page, order) => {
  await page.route("**/api/me", (route) => route.fulfill({
    json: { signedIn: true, customer: CUSTOMER },
  }));
  await page.route("**/api/account/orders", (route) => route.fulfill({
    json: { orders: [order] },
  }));
  await cannedDates(page);
};

test.describe("old SKUs (#267)", () => {
  test("a Reorder link with an old SKU adds the product", async ({ page }) => {
    await page.goto(`/order/?add=${OLD}:2`);

    const notice = page.locator("#order-added");

    await expect(notice)
      .toHaveText("Added to your cart: 2 × Boneless Breasts, 1.0 – 1.2 lbs.");
    await expect(qty(page, NEW)).toHaveValue("2");
    await expect(new OrderPage(page).count).toHaveText("2 items");
  });

  test("an archived one is named, and an unknown one never shown",
    async ({ page }) => {
      await page.goto(`/order/?add=${HEN}:1,NFF-CHK-NOPE:1`);

      const notice = page.locator("#order-added");

      await expect(notice).toHaveText("Not available: Cornish " +
        "Hens, under 3.0 lbs. Some items from that order have changed. " +
        "Please add them again.");
      await expect(notice).not.toContainText("NFF-");
    });

  test("a saved cart with an old SKU keeps the line", async ({ page }) => {
    await page.addInitScript(([sku]) => {
      if (sessionStorage.getItem("qa-seeded")) return;
      sessionStorage.setItem("qa-seeded", "1");
      localStorage.setItem("nff-order-draft", JSON.stringify({
        payload: { lines: [{ sku, qty: 3 }] }, savedAt: Date.now(),
      }));
    }, [OLD]);
    await page.goto("/order/");
    await expect(qty(page, NEW)).toHaveValue("3");
  });

  test("an order holding one can be changed without losing the line",
    async ({ page }) => {
      // As the server answers once a renamed SKU can change (#287).
      const held = holding(OLD, true);

      await canned(page, held);
      await page.goto("/account/#orders");

      const card = page.locator(`#order-${ORDER.id}`);

      await expect(card.getByRole("link", { name: "Change items" }))
        .toBeVisible();

      const stock = page.waitForResponse("**/api/stock");

      await page.goto(`/order/?edit=${ORDER.id}`);
      await stock;
      await expect(qty(page, NEW)).toHaveValue("2");
      await expect(qty(page, OLD)).toHaveCount(0);
    });

  test("an order holding a SKU no alias leads to offers Cancel, not a " +
    "change", async ({ page }) => {
    await canned(page, holding(UNKNOWN, false));
    await page.goto("/account/#orders");

    const card = page.locator(`#order-${ORDER.id}`);

    await expect(card.getByRole("button", { name: "Cancel order" }))
      .toBeVisible();
    await expect(card.getByRole("link", { name: "Change items" }))
      .toHaveCount(0);
    await expect(card.getByRole("button", {
      name: /^Change (delivery|pickup)$/,
    })).toHaveCount(0);
  });
});

// The feet, renamed 2026-12-15 (#287), in a paid order of two packs
// stored under the old SKU, opened for editing while the feet are sold
// out, then with one left: the packs the order holds count as
// available (order/stock.js, `held`), under the row's new SKU.
const OLD_FEET = "NFF-CHK-FET-0075-0125";
const NEW_FEET = "NFF-CHK-FET-10-14";
const FEET = {
  ...ORDER,
  lines: [{ sku: OLD_FEET, label: "Feet, 1.0 – 1.4 lbs", qty: 2,
    unitPrice: 5, lineTotal: 10 }],
  totals: { ...ORDER.totals, subtotal: 1000, total: 1000 },
  canChange: true,
};

for (const [left, when] of [[0, "sold out"], [1, "one left"]]) {
  test.describe(`a renamed SKU held by a paid order, ${when} (#287)`, () => {
    test.use({ stockPins: { ...SUITE_STOCK, [HEN]: 0, [NEW_FEET]: left } });

    test("A paid order holding a renamed SKU, opened for editing while " +
      "that product is sold out or short, keeps its line at the quantity " +
      `the order holds (${when})`, async ({ page }) => {
      await canned(page, FEET);

      const stock = page.waitForResponse("**/api/stock");

      await page.goto(`/order/?edit=${ORDER.id}`);
      await stock;

      // Stock has marked the row (order/stock.js, apply): a few left,
      // or out.
      const row = page.locator(`.order-item[data-sku="${NEW_FEET}"]`);

      await expect(row.and(page.locator(":is([data-stock], [data-out])")))
        .toHaveCount(1);
      await expect(row).not.toHaveAttribute("data-out");
      await expect(qty(page, NEW_FEET)).toHaveValue("2");
    });
  });
}
