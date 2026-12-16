// Criteria tests for the cart's dialogs on a phone (#1068): a close
// control in view the moment a dialog opens, and in view as it
// scrolls.
//
// Written before the fix, by a different agent. What each test expects
// is the contract. The cart opens one modal dialog, the gift card
// dialog ([data-gift-dialog]), from two buttons: Buy a gift card and a
// card line's Edit. The cart's Add discount and its pickup or delivery
// button unfold controls inside the pane, and Clear cart asks by a
// second press, so none of them is a dialog. The lapsed-time dialog
// opens on paying, not from the cart.
//
// The close control is the dialog's button whose accessible name
// starts with "Close", as the catalog's offcanvas names its own. The
// phone is the phone project's own screen, the shortest the suite
// drives, so the dialog's content always overflows it.

import {
  GIFT, cartShown, giftAdded, orderPage,
} from "./support/gift-cart.mjs";
import { expect, test } from "./support/order.mjs";

const PHONE = { width: 390, height: 664 };
const DESKTOP = { width: 1440, height: 900 };
const TOUCH = 44;
const CANCEL = "[data-gift-cancel]";

// The button each dialog opens from, made ready: Buy a gift card as
// the page draws it, and the Edit of a card put in the cart first.
const OPENERS = [
  { name: "Buy a gift card", ready: (page) => page.locator(GIFT.buy) },
  {
    name: "a gift card line's Edit",
    ready: async (page, order) => {
      await giftAdded(page, { by: "print", amount: "25", to: "Kit Example" });
      await cartShown(order);

      return page.locator(GIFT.line).first().locator("[data-gift-edit]");
    },
  },
];

const closer = (dialog) => dialog.getByRole("button", { name: /^close/i });

// Opens the dialog from `opener` and waits for it.
const opened = async (page, opener) => {
  const dialog = page.locator(GIFT.dialog);

  await opener.click();
  await expect(dialog).toBeVisible();

  return dialog;
};

// The control's box on screen, none at all when it has no box.
const sizeOf = async (locator) => {
  const box = await locator.boundingBox();

  return box ? { width: box.width, height: box.height }
    : { width: 0, height: 0 };
};

// Scrolls every part of the dialog that scrolls to its end, and says
// how far they went in all.
const scrollToEnd = (dialog) => dialog.evaluate((root) => [
  root, ...root.querySelectorAll("*"),
].reduce((went, el) => {
  const before = el.scrollTop;

  el.scrollTop = el.scrollHeight;

  return went + el.scrollTop - before;
}, 0));

// Closed, with the focus back on the button it opened from.
const closedTo = async (dialog, opener) => {
  await expect(dialog).toBeHidden();
  await expect(dialog).not.toHaveAttribute("open");
  await expect(opener).toBeFocused();
};

test.describe("cart dialogs on a phone", () => {
  test("1. At a phone's width, every dialog opened from the cart shows " +
    "a close control inside the screen the moment it opens, before any " +
    "scrolling", async ({ page }) => {
    const { order } = await orderPage(page, PHONE);

    for (const { name, ready } of OPENERS) {
      await test.step(name, async () => {
        const opener = await ready(page, order);
        const dialog = await opened(page, opener);

        await expect(closer(dialog)).toBeVisible();
        await expect(closer(dialog)).toBeInViewport({ ratio: 1 });
        await dialog.locator(CANCEL).click();
        await expect(dialog).toBeHidden();
      });
    }
  });

  test("2. The control closes the dialog and returns focus to the " +
    "button that opened it, as Cancel does today", async ({ page }) => {
    const { order } = await orderPage(page, PHONE);

    for (const { name, ready } of OPENERS) {
      await test.step(name, async () => {
        const opener = await ready(page, order);
        const dialog = await opened(page, opener);

        await closer(dialog).click();
        await closedTo(dialog, opener);
      });
    }
  });

  test("3. The control has an accessible name, and a touch target of " +
    "at least 44 by 44 CSS pixels", async ({ page }) => {
    const { order } = await orderPage(page, PHONE);

    for (const { name, ready } of OPENERS) {
      await test.step(name, async () => {
        const opener = await ready(page, order);
        const dialog = await opened(page, opener);
        const close = closer(dialog);

        await expect(close).toHaveAccessibleName(/\S/);

        const size = await sizeOf(close);

        expect(size.width).toBeGreaterThanOrEqual(TOUCH);
        expect(size.height).toBeGreaterThanOrEqual(TOUCH);
        await dialog.locator(CANCEL).click();
        await expect(dialog).toBeHidden();
      });
    }
  });

  test("4. It stays in view while the dialog's content scrolls",
    async ({ page }) => {
      const { order } = await orderPage(page, PHONE);

      for (const { name, ready } of OPENERS) {
        await test.step(name, async () => {
          const opener = await ready(page, order);
          const dialog = await opened(page, opener);

          expect(await scrollToEnd(dialog)).toBeGreaterThan(0);
          await expect(dialog.locator(CANCEL)).toBeInViewport();
          await expect(closer(dialog)).toBeInViewport({ ratio: 1 });
          await dialog.locator(CANCEL).click();
          await expect(dialog).toBeHidden();
        });
      }
    });

  test("5. Cancel and the Escape key still work, and nothing changes at " +
    "desktop widths beyond the control being there", async ({ page }) => {
    const { order } = await orderPage(page, PHONE);

    for (const { name, ready } of OPENERS) {
      await test.step(name, async () => {
        const opener = await ready(page, order);

        await (await opened(page, opener)).locator(CANCEL).click();
        await closedTo(page.locator(GIFT.dialog), opener);
        await opened(page, opener);
        await page.keyboard.press("Escape");
        await closedTo(page.locator(GIFT.dialog), opener);
      });
    }

    await test.step("at a desktop's width", async () => {
      await page.setViewportSize(DESKTOP);

      const dialog = await opened(page, page.locator(GIFT.buy));
      const box = await dialog.boundingBox();

      expect(box.width).toBeCloseTo(608, 0);
      expect(box.x).toBeCloseTo((DESKTOP.width - 608) / 2, 0);
      await expect(dialog).toHaveCSS("border-radius", "12px");
      await expect(dialog.locator(CANCEL)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    });
  });
});
