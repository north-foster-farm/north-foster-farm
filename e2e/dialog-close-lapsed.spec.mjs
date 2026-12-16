// The lapsed-time dialog's close control (#1068), the implementer's
// own test beside e2e/dialog-close.spec.mjs: at the phone project's
// size it is in view as the dialog opens, has an accessible name and a
// 44 by 44 box, and does what "Never mind" does. The pickup lapses as
// in picker-out.spec.mjs: the order's POST answers 409 with a fresh
// list of scheduled pickups.

import { OrderPage, expect, test } from "./support/order.mjs";
import { DROP, cannedScheduled, payable } from "./support/scheduled.mjs";

const PHONE = { width: 390, height: 664 };
const TOUCH = 44;

// The order paid for with a scheduled pickup that lapses. -> the order
// page and its lapsed-time dialog, open
const lapsed = async (page) => {
  const lists = payable();

  await page.setViewportSize(PHONE);
  await cannedScheduled(page, lists);
  await page.route("**/api/orders", (route) => (
    route.request().method() === "POST"
      ? route.fulfill({
        status: 409, json: { ok: false, dates: lists.scheduled },
      })
      : route.fallback()
  ));

  const order = new OrderPage(page);

  await order.open({ eggs: 1 }, { method: "scheduled" });
  await order.scheduled(DROP.series);
  await order.contact({ email: "lapsed-close@example.com" });
  await order.openCard();
  await order.card();
  await order.submit.click();

  const dialog = page.locator("#order-lapsed");

  await expect(dialog).toBeVisible();

  return { order, dialog };
};

test.describe("the lapsed-time dialog's close control (#1068)", () => {
  test("is in view as it opens, named, and 44 by 44 on a phone",
    async ({ page }) => {
      const { dialog } = await lapsed(page);
      const close = dialog.getByRole("button", { name: /^close/i });

      await expect(close).toBeInViewport({ ratio: 1 });
      await expect(close).toHaveAccessibleName(/\S/);

      const box = await close.boundingBox();

      expect(box && box.width).toBeGreaterThanOrEqual(TOUCH);
      expect(box && box.height).toBeGreaterThanOrEqual(TOUCH);
    });

  test("does what Never mind does", async ({ page }) => {
    const { order, dialog } = await lapsed(page);

    await dialog.getByRole("button", { name: /^close/i }).click();
    await expect(dialog).toBeHidden();
    await expect(dialog).not.toHaveAttribute("open");
    await expect(order.submit).toBeFocused();

    // Never mind, from the dialog opened again, ends the same way.
    await order.submit.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Never mind" }).click();
    await expect(dialog).toBeHidden();
    await expect(order.submit).toBeFocused();
  });
});
