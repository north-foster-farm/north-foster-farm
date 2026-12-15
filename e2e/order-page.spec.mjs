// The order page and the cart: what a customer sees before paying.
// docs/qa-launch.md, "The order page and cart".

import { readFileSync } from "node:fs";

import { TODAY, moneyFor } from "./support/money-day.mjs";
import {
  OrderPage, SKU, expect, settleCart, test,
} from "./support/order.mjs";
import { PLENTY } from "./support/stock.mjs";

const catalog = JSON.parse(readFileSync(
  new URL("../data/catalog.json", import.meta.url), "utf8"
));
// The delivery minimum in force on the day the spec runs: $50 from
// 2027-01-01 (data/delivery.json, money.changes).
const MINIMUM = `$${moneyFor(TODAY).deliveryMinimum}`;

test.describe("order page", () => {
  test("an empty cart owes nothing and cannot continue", async ({ page }) => {
    const order = new OrderPage(page);

    await order.open();
    await expect(page.locator("#method-onfarm")).toBeChecked();
    await order.method("delivery");
    await expect(order.count).toHaveText("0 items");
    await expect(order.subtotal).toHaveText("$0");
    await expect(order.total).toHaveText("$0");
    await expect(order.feeRow).toBeHidden();
    await expect(order.discountRow).toBeHidden();
    await expect(order.next).toBeDisabled();
    await expect(order.nudge).toHaveText(
      `Delivery requires ${MINIMUM} or more.`
    );
    await expect(order.short).toHaveText(
      `Delivery requires ${MINIMUM} or more after discounts.`
    );
  });

  test("the ways to get an order: the farm first, then scheduled " +
    "pickup, then delivery", async ({ page }) => {
    const order = new OrderPage(page);

    await order.open();
    await expect(page.locator(".order-method-title")).toHaveText([
      "On-farm pickup", "Pick-up days", "Delivery",
    ]);
    await expect(page.locator("#method-onfarm")).toBeChecked();
  });

  test("the steps run items, pickup or delivery, contact, payment",
    async ({ page }) => {
      const order = new OrderPage(page);

      await order.open();
      await expect(page.locator(".order-rest > .order-section > legend"))
        .toHaveText([
          "Pickup or delivery", "Contact information", "Payment",
          "Place your order",
        ]);
      // Farm news is in its own card directly above the Place your
      // order pane, so above Pay (#705, James's revision of
      // 2026-11-21; the top of the pane until then, and it closed the
      // pane, after the agreement, from #352). The full order is
      // e2e/place-order-pane.spec.mjs, the card e2e/optin-card.spec.mjs.
      expect(await page.evaluate(() => {
        const optin = document.getElementById("customer-marketing");
        const pay = document.getElementById("order-submit");

        return Boolean(optin && pay) &&
          Boolean(optin.compareDocumentPosition(pay) &
            Node.DOCUMENT_POSITION_FOLLOWING);
      })).toBe(true);
    });

  test("Add becomes a stepper and the cart itemizes the line",
    async ({ page }) => {
      const order = new OrderPage(page);
      const eggs = order.item("eggs");

      await order.open(null, { method: "delivery" });
      // Delivery scrolled the cart settled, open; back up, it floats.
      await order.showRow("eggs");
      // Add is aria-hidden (the stepper's + is the accessible control).
      await eggs.locator(".order-qty-add").click();
      await expect(eggs.locator(".order-qty")).toHaveAttribute(
        "data-qty-state", "active"
      );
      await expect(order.qty("eggs")).toHaveValue("1");
      await order.showRow("eggs");
      await eggs.getByRole("button", { name: "One more" }).click();
      await expect(order.qty("eggs")).toHaveValue("2");

      const line = order.cart.locator(".order-cart-item");

      await expect(line).toHaveCount(1);
      await expect(line.locator(".order-cart-item-name"))
        .toHaveText("Grade A · Large");
      await expect(line.locator(".order-cart-item-qty")).toHaveText("2 × $7");
      await expect(line.locator(".order-cart-item-sub")).toHaveText("$14");
      await expect(order.cart.locator(".order-cart-group-name"))
        .toHaveText("Eggs");
      await expect(order.count).toHaveText("2 items");
      await expect(order.subtotal).toHaveText("$14");
      // Delivery is chosen and $14 is short: fee shown, total $19.
      await expect(order.fee).toHaveText("+$5");
      await expect(order.total).toHaveText("$19");
    });

  test("the stepper's minus at one removes the item", async ({ page }) => {
    const order = new OrderPage(page);
    const eggs = order.item("eggs");

    await order.open({ eggs: 1 });
    await order.showRow("eggs");
    await expect(eggs.getByRole("button", { name: "Remove" })).toBeVisible();
    await eggs.getByRole("button", { name: "Remove" }).click();
    await expect(order.qty("eggs")).toHaveValue("0");
    await expect(eggs.locator(".order-qty")).toHaveAttribute(
      "data-qty-state", "empty"
    );
    await expect(order.count).toHaveText("0 items");
  });

  // Clicks the wings line's remove icon in a settled cart. The icon is
  // in full view first, so the click needs no scroll of its own.
  const removeWings = async (order) => {
    const remove = order.cart.getByRole("button", {
      name: "Remove Wings, 1.0 – 1.9 lbs from your cart",
    });

    await expect(remove).toBeInViewport({ ratio: 1 });
    await remove.click();
    await expect(order.qty("wings")).toHaveValue("0");
  };

  test("the remove icon on a cart line takes every unit out",
    async ({ page }) => {
      const order = new OrderPage(page);

      await order.open({ eggs: 3, wings: 2 });
      await expect(order.count).toHaveText("5 items");
      // On a phone the cart is still easing in when open returns, and
      // the click's own scroll to reach the line is a page scroll,
      // which folds the floating cart and hides the line (#559; run
      // 45187196088, #998). Settle it open first, as the next test
      // does.
      await settleCart(order);
      await removeWings(order);
      await expect(order.count).toHaveText("3 items");
      await expect(order.subtotal).toHaveText("$21");
    });

  test("the remove icon works on the first click after typing in a field",
    async ({ page }) => {
      const order = new OrderPage(page);

      // The ZIP field is in Delivery's fields, which are inert until
      // Delivery is chosen: filled under on-farm pickup, it never took
      // focus, and the click blurred nothing.
      await order.open({ wings: 5, eggs: 1 }, { method: "delivery" });
      // Choosing a way scrolls its first field into view, smoothly,
      // 240 ms later (order-form.js revealMethod); a fill and a settle
      // made before that scroll ends would be undone by it. The timer
      // leaves no mark to wait on, so: past it, then its field wholly
      // in view and the page still. The wait is a page timer, queued
      // after the reveal's (the radio was checked before open
      // returned) with a later deadline, so it cannot run first even
      // when a loaded runner's main thread is late; a wait timed in
      // Node could.
      await page.evaluate(() => new Promise((done) => {
        setTimeout(done, 300);
      }));
      await expect(page.locator("[data-method-body='delivery']")
        .locator("select, input").first()).toBeInViewport({ ratio: 1 });
      await order.scrollSettled();
      // Leaving a changed field re-renders the cart lines; the click
      // that caused the blur must still land on its remove control.
      await order.zip.fill("02857");
      // On a phone the fill leaves the cart easing into its slot, and
      // the click's own scroll could set the line at the screen's
      // foot, where the cart lifts off folded and hides it (full run
      // 44417511060). Settle it first: a scroll moves no focus, so the
      // field is still the one the click blurs.
      await settleCart(order);
      await expect(order.zip).toBeFocused();
      await removeWings(order);
      await expect(order.count).toHaveText("1 item");
    });

  test("a typed quantity keeps to two digits", async ({ page }) => {
    const order = new OrderPage(page);

    await order.open({ eggs: 1 });
    await order.qty("eggs").fill("");
    await order.qty("eggs").pressSequentially("150");
    await order.qty("eggs").blur();
    await expect(order.qty("eggs")).toHaveValue("15");
    await order.qty("eggs").fill("abc");
    await order.qty("eggs").blur();
    await expect(order.qty("eggs")).toHaveValue("0");
  });

  test("?add= fills the cart, names what it added and clears the query",
    async ({ page }) => {
      const order = new OrderPage(page);

      await order.open({ eggs: 2, "NFF-CHK-EGG-MD": 1 });
      await expect(page.locator("#order-added")).toHaveText(
        new RegExp("^Added to your cart: 2 × Eggs, Grade A · Large\\. " +
          "Not available: Eggs, Grade A · Medium\\.$")
      );
      await expect(order.qty("eggs")).toHaveValue("2");
      await expect(page).toHaveURL(/\/order\/$/);
    });

  test("the draft survives a reload", async ({ page }) => {
    const order = new OrderPage(page);

    await order.open({ wings: 5 });
    await order.method("scheduled");
    await page.locator("#customer-first-name").fill("Draft");
    await page.reload();
    await expect(page.locator("#onfarm-date")).toBeEnabled();
    await expect(order.qty("wings")).toHaveValue("5");
    await expect(page.locator("#method-scheduled")).toBeChecked();
    await expect(page.locator("#customer-first-name")).toHaveValue("Draft");
    await expect(order.total).toHaveText("$45");
  });

  // From the keyboard at 1280 the cart is a column and Pickup or
  // delivery far below the foot. The keyboard's lift of #549 must not
  // cut the smooth scroll short and leave it at the foot (#549 qa).
  // With no pickup time chosen, Proceed goes to the on-farm times
  // (#706; e2e/checkout-go.spec.mjs holds where it goes).
  test("Enter on Proceed at 1280 brings the pickup time into view",
    async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });

      const order = new OrderPage(page);
      const message = page.locator("[data-error-for='onfarm.window']");

      await order.open({ wings: 5 });
      await expect(order.cart).toHaveAttribute("data-placement", "column");
      await expect(order.next).toBeEnabled();
      await order.next.focus();
      await page.keyboard.press("Enter");
      await expect(message).toHaveText("Please select a pick-up time.");
      await expect.poll(() => message.evaluate((el) => {
        const r = el.getBoundingClientRect();

        return r.top >= 0 && r.bottom <= innerHeight;
      }), { timeout: 5_000 }).toBe(true);
    });

  test("the site's own scripts log no errors", async ({ page, baseURL }) => {
    const errors = [];
    const ours = new URL(baseURL).host;

    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      const url = m.location().url || "";

      // Vendor SDKs (Square, Cash App, PayPal, Google Pay) log their
      // own CSP and telemetry noise; only our origin's errors count.
      if (m.type() === "error" && url.includes(ours)
        && !url.includes("/api/staging/")) {
        errors.push(`${m.text()} (${url})`);
      }
    });

    const order = new OrderPage(page);

    await order.open({ eggs: 2 });
    await page.locator("#payment").scrollIntoViewIfNeeded();
    await expect(page.locator("[data-pay]")).toHaveAttribute(
      "data-pay-state", /ready|venmo-only/, { timeout: 30_000 }
    );
    expect(errors).toEqual([]);
  });

  test("every in-stock product has a row and an Add button",
    async ({ page, stock }) => {
      const order = new OrderPage(page);

      // Every product counted for this test (#507), so the page and the
      // answer below agree whatever the farm has.
      await stock.pin(Object.fromEntries(catalog.groups
        .flatMap((g) => g.items).map((item) => [item.sku, PLENTY])));
      await order.open();

      const answer = await (await page.request.get("/api/stock")).json();
      const inStock = Object.entries(answer.items)
        .filter(([, s]) => s.inStock && s.available !== 0)
        .map(([sku]) => sku);
      const rows = await page.locator(".order-item:not([hidden])")
        .evaluateAll((items) => items.map((li) => li.dataset.sku));

      expect(rows.sort()).toEqual(inStock.sort());
      expect(rows).toContain(SKU.eggs);
    });

  // Square is the database; by default the page shows only what is in
  // stock. An item out of stock shows no row, not a sold-out one
  // (#267); Show "Full catalog" shows it (restock.spec.mjs).
  test("an out-of-stock item has no row", async ({ page }) => {
    const order = new OrderPage(page);

    await order.open();

    const out = catalog.groups.flatMap((g) => g.items)
      .filter((item) => !item.inStock)
      .map((item) => item.sku);

    expect(out).toEqual(expect.arrayContaining(
      ["NFF-CHK-EGG-MD", "NFF-CHK-EGG-SM"]
    ));
    for (const sku of out) {
      await expect(page.locator(`.order-item[data-sku="${sku}"]`))
        .toBeHidden();
    }
    await expect(page.locator(
      "#cat-eggs .order-item:visible .order-item-name"
    )).toHaveText([/Large/]);
  });

  // A stock count of 0 is out of stock too: the row goes, never a
  // sold-out one, and a category it leaves empty goes with its link.
  // Every thigh goes, a counted category.
  test("a product whose count reaches 0 loses its row, and its " +
    "category when empty", async ({ page, stock }) => {
    const thighs = catalog.groups.find((g) => g.key === "thighs").items
      .map((item) => item.sku);
    const gone = [...thighs, "NFF-CHK-DRM-15-99"];

    // Pinned for this test (#507): the server sells them out, so the
    // page and the order check agree.
    await stock.pin(Object.fromEntries(gone.map((sku) => [sku, 0])));

    const order = new OrderPage(page);

    await order.open({ thighs: 1 });

    const row = (sku) => page.locator(`.order-item[data-sku="${sku}"]`);

    for (const sku of gone) await expect(row(sku)).toBeHidden();
    await expect(page.getByText("Sold out", { exact: true }))
      .toHaveCount(0);
    await expect(page.locator("#cat-thighs")).toBeHidden();
    await expect(page.locator("#order-nav a[href='#cat-thighs']"))
      .toBeHidden();
    await expect(row(SKU.drums)).toBeVisible();
    await expect(page.locator("#order-stock"))
      .toContainText("Bone-In Thighs, 1.0 – 1.4 lbs: out of stock, so we"
        + " removed it from your cart.");
    await expect(order.count).toHaveText("0 items");
  });

  test("the rail's Cart link reaches the cart in the xl column (#337)",
    async ({ page }) => {
      const order = new OrderPage(page);

      await page.setViewportSize({ width: 1280, height: 800 });
      await order.open({ eggs: 1 });
      await page.evaluate(() => window.scrollTo(0, 1200));
      await page.locator("#order-nav a[href='#order-cart']").click();
      await expect(page.locator("#order-cart")).toBeInViewport();
      await expect(page.locator("#order-cart")).toBeFocused();
    });

  // From xl the cart is on screen beside the catalog, so the link
  // seemed to do nothing. It now rings the whole pane in the green for
  // a moment, or holds a still ring under reduced motion (#337).
  const ring = (page) => page.locator("#order-cart").evaluate(
    (el) => getComputedStyle(el, "::after").opacity
  );

  test("the rail's Cart link rings the cart in the xl column (#337)",
    async ({ page }) => {
      const order = new OrderPage(page);
      const cart = page.locator("#order-cart");

      await page.setViewportSize({ width: 1280, height: 800 });
      await order.open({ eggs: 1 });
      await expect(cart).toBeInViewport();
      await page.locator("#order-nav a[href='#order-cart']").click();
      await expect(cart).toHaveClass(/\bis-ringed\b/);
      await expect(cart).toBeInViewport();
      await expect(cart).toBeFocused();
      await expect.poll(async () => Number(await ring(page)), {
        message: "the ring shows round the pane",
      }).toBeGreaterThan(0.5);
      await expect(cart).not.toHaveClass(/\bis-ringed\b/, {
        timeout: 4000,
      });
      expect(Number(await ring(page))).toBe(0);
    });

  test("under reduced motion the cart's ring holds still (#337)",
    async ({ page }) => {
      const order = new OrderPage(page);
      const cart = page.locator("#order-cart");

      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1280, height: 800 });
      await order.open({ eggs: 1 });
      await page.locator("#order-nav a[href='#order-cart']").click();
      await expect(cart).toHaveClass(/\bis-ringed\b/);

      const look = () => cart.evaluate((el) => {
        const after = getComputedStyle(el, "::after");

        return { opacity: after.opacity, animation: after.animationName };
      });

      expect(await look()).toEqual({ opacity: "1", animation: "none" });
      await page.waitForTimeout(800);
      expect(await look()).toEqual({ opacity: "1", animation: "none" });
      await expect(cart).not.toHaveClass(/\bis-ringed\b/, {
        timeout: 4000,
      });
    });

  // Below xl the link scrolls as before, and rings a cart that was in
  // view already. When it rings is ringsCart's (cart-scroll.test.mjs).
  test("below xl the link rings a cart already in view (#337)",
    async ({ page }) => {
      const order = new OrderPage(page);
      const cart = page.locator("#order-cart");
      const link = page.locator("#order-nav a[href='#order-cart']");
      const heading = page.locator("#order-cart-heading");

      await page.setViewportSize({ width: 1100, height: 800 });
      await order.open({ eggs: 1 });
      // Settled below the catalog, the cart is in view once the page is
      // scrolled to it. It is no longer the page's last part: the
      // Place your order section follows it (bc0570ae).
      await cart.evaluate((el) => el.scrollIntoView({ block: "center" }));
      await order.scrollSettled();
      await expect(cart).toBeInViewport({ ratio: 1 });
      await link.click();
      await expect(cart).toHaveClass(/\bis-ringed\b/);
      await order.scrollSettled();
      await expect(heading).toBeInViewport();
      await expect(heading).toBeFocused();
      await expect(cart).not.toHaveClass(/\bis-ringed\b/, {
        timeout: 4000,
      });
    });

  // The glide measures its destination as it starts, and the layout
  // moves under it (a cart lifting off or settling resizes the page),
  // so it ended short or at the foot. The link now looks again when
  // the glide ends and jumps the rest (#337, James, walkthrough b).
  for (const size of [
    { width: 1010, height: 900 },
    { width: 1100, height: 700 },
  ]) {
    test(`the rail's Cart link lands on the cart after a flick up at ${
      size.width} px (#337)`, async ({ page }) => {
      const order = new OrderPage(page);

      await page.setViewportSize(size);
      await order.open({ eggs: 1, wings: 1, thighs: 1, drums: 1 });
      await page.evaluate(
        () => window.scrollTo({ top: document.body.scrollHeight })
      );
      await order.scrollSettled();
      // Up in a flick, and the link at once, as the cart lifts off.
      await page.evaluate(() => {
        window.scrollTo({ top: 0, behavior: "instant" });
        document.querySelector("#order-nav a[href='#order-cart']").click();
      });
      await order.scrollSettled();

      const heading = page.locator("#order-cart-heading");

      await expect(heading).toBeInViewport();
      await expect.poll(async () => (await heading.boundingBox()).y, {
        message: "the heading sits at the top of the page",
      }).toBeLessThan(120);
      await expect(heading).toBeFocused();
    });
  }
});
