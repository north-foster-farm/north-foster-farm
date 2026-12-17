// Criteria tests for the owner's sign-off notes on the gift card cart
// (2026-12-16), the parts a browser proves. One test per note, named
// for it, A to E; the notes are his words. The dialog's wording and the
// words in place of Pickup or delivery are also unit tests, in
// test/giftcards-ui-signoff.test.mjs, under the same names.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract:
//
// - A. A cart line's words ([data-gift-what]) are exactly "Gift card,
//   to <recipient name>", however the card travels and whether or not
//   it is anonymous.
// - B. Refused for one field, that field's input has the focus, the
//   class `is-invalid` and `aria-invalid="true"`, and no other field
//   has either. The error, [data-gift-error], keeps today's words and
//   sits right under the field (under the amount's .input-group), in
//   the field's wrapper and above the next field, and the field is in
//   view. Fixed and saved, the marks and the error are gone. A refusal
//   about no one field stays above the buttons.
// - C. With #gift-amount focused, the focus ring (box-shadow) is on its
//   .input-group, as on the footer's sign-up form, and the input has
//   none of its own.
// - D. The legend reads "Delivery method", the labels "Recipient name"
//   and "Recipient email address", and "Send day" stays.
// - E. One emailed card or several: "All items in your cart will be
//   sent by email."
// - F. While the cart holds only emailed cards, the cart's way button
//   [data-way-toggle] is disabled, its name [data-way-name] reads "Sent
//   by email", and the switch does not open. An empty cart, a product
//   or a printed card leaves it enabled and named by the way.
// - G. The order-placed panel of emailed cards alone has no "Receiving
//   your order" section ([data-receiving]) and none of its rows; its
//   Gift cards block lists each card and where it goes. Any other
//   order keeps the section, no row of it blank. Both orders are paid
//   against the fake payment drivers (#265), skipped where none are.
// - H. The account head's credit, above zero, has an info button
//   (.perk-info in #account-credit-info, "About your credit") whose
//   tooltip (.tooltip-perk) reads the no-expiry sentence on hover,
//   focus or tap; the sentence is no line of its own. With no credit,
//   no button. The account page reads canned answers
//   (support/account-page.mjs).
// - J. Off the order page, a saved cart of gift cards alone shows the
//   header's cart link [data-cart-link], its badge counting one a
//   card, named "Your cart, N item(s)"; cards and products add up.

import { readFileSync } from "node:fs";

import {
  CUSTOMER, openAccount, shown,
} from "./support/account-page.mjs";
import {
  GIFT, cartShown, fillGift, giftAdded, orderPage,
} from "./support/gift-cart.mjs";
import {
  OrderPage, expect, paymentFakes, test, uniqueEmail,
} from "./support/order.mjs";

const PHONE = { width: 390, height: 844 };
const WHAT = "[data-gift-what]";
const NO_PICKUP = "[data-no-pickup]";
const BY_EMAIL = "All items in your cart will be sent by email.";
const WAY_TOGGLE = "[data-way-toggle]";
const WAY_NAME = "[data-way-name]";
const GIFT_REMOVE = "[data-gift-remove]";
// The order-placed panel's "Receiving your order" section and its rows.
const RECEIVING_WORDS =
  /Receiving your order|Order type:|Pick-up address:|Date and time:/;
// The account head's words on credit, now its info button's tooltip.
const NO_EXPIRY = "Your credit has no expiration date and carries no fees.";

// The caps, as the dialog's amount error names them.
const caps = () => JSON.parse(readFileSync(
  new URL("../data/gift-cards.json", import.meta.url), "utf8"
));

const ROBIN = {
  by: "email", to: "Robin Example", email: "robin@example.com",
  amount: "50",
};

// The dialog's fields marked invalid, by either mark. -> their ids
const marked = (dialog) => dialog.evaluate((root) => [
  ...root.querySelectorAll("input, textarea, select"),
].filter((el) => el.classList.contains("is-invalid")
  || el.getAttribute("aria-invalid") === "true").map((el) => el.id));

// Where the error sits against the field `id`: in the field's wrapper,
// after the field (its .input-group when it has a prefix), below it,
// and above the next field shown.
const placement = (page, id) => page.evaluate((fieldId) => {
  const input = document.getElementById(fieldId);
  const error = document.querySelector("[data-gift-error]");
  const box = input.closest(".input-group") || input;
  const wrap = box.closest(".mb-3, fieldset");
  const rect = (el) => el.getBoundingClientRect();
  let next = wrap.nextElementSibling;

  while (next && !next.checkVisibility()) next = next.nextElementSibling;

  return {
    inWrapper: wrap.contains(error),
    afterField: Boolean(box.compareDocumentPosition(error)
      & Node.DOCUMENT_POSITION_FOLLOWING),
    belowField: rect(error).top >= rect(box).bottom - 1,
    aboveNext: !next || rect(error).bottom <= rect(next).top + 1,
  };
}, id);

// Whether the field `id` is in view and not covered (by the dialog's
// sticky heading, say).
const inView = (page, id) => page.evaluate((fieldId) => {
  const input = document.getElementById(fieldId);
  const r = input.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2,
    r.top + r.height / 2);

  return r.top >= 0 && r.bottom <= window.innerHeight
    && (hit === input || input.contains(hit));
}, id);

// The field `id` refused with `words`: focused, marked, in view, its
// error right under it.
const refusedAt = async (page, id, words) => {
  const dialog = page.locator(GIFT.dialog);
  const input = dialog.locator(`#${id}`);
  const error = dialog.locator(GIFT.error);

  await expect(dialog, id).toBeVisible();
  await expect(error, id).toBeVisible();
  if (words) await expect(error, id).toHaveText(words);
  else await expect(error, id).not.toBeEmpty();
  await expect(input, id).toBeFocused();
  await expect(input, id).toHaveClass(/(^|\s)is-invalid(\s|$)/);
  await expect(input, id).toHaveAttribute("aria-invalid", "true");
  expect(await marked(dialog), `${id}: no other field marked`)
    .toEqual([id]);
  expect(await placement(page, id), `${id}: the error under it`).toEqual({
    inWrapper: true, afterField: true, belowField: true, aboveNext: true,
  });
  await expect.poll(() => inView(page, id), `${id}: in view`).toBe(true);
};

// A field's border color, as drawn.
const border = (locator) => locator
  .evaluate((el) => getComputedStyle(el).borderTopColor);

// The box-shadows of the amount's group and of the amount itself.
const rings = (dialog) => dialog.locator(GIFT.amount).evaluate((input) => ({
  group: getComputedStyle(input.closest(".input-group")).boxShadow,
  input: getComputedStyle(input).boxShadow,
}));

test.describe("gift cards in the cart, the owner's sign-off", () => {
  test("A. In the cart, the gift card items only need to say gift card, " +
    "comma, to then the recipient's name. They don't need to also include " +
    "the email address and the delivery method.", async ({ page }) => {
    const { order } = await orderPage(page);

    await giftAdded(page, ROBIN);
    await giftAdded(page, { by: "print", to: "Sam Example", amount: "25" });
    await giftAdded(page, {
      ...ROBIN, to: "Lee Example", email: "lee@example.com",
      anonymous: true,
    });
    await cartShown(order);

    const lines = page.locator(GIFT.line);

    await expect(lines.locator(WHAT)).toHaveText([
      "Gift card, to Robin Example", "Gift card, to Sam Example",
      "Gift card, to Lee Example",
    ]);
    await expect(lines.first()).not.toContainText("robin@example.com");
    await expect(lines.first()).not.toContainText(/by email|today/i);
    await expect(lines.nth(1)).not.toContainText(/printed/i);
  });

  test("B. the gift card modal form needs, the form inputs themselves need " +
    "validation styling when there's an error. For instance, when I type " +
    "in 501 and I clicked add to cart, it gives a validation error " +
    "message above the add to cart button, but I would actually expect " +
    "the modal window to scroll back to focus the invalid input, for that " +
    "input to receive an outline style, and for the validation message to " +
    "appear below it.", async ({ page }) => {
    const { max, min } = caps();
    const { order } = await orderPage(page, PHONE);
    const dialog = page.locator(GIFT.dialog);
    const save = dialog.locator(GIFT.save);

    // 501, typed, and Add to cart.
    await fillGift(page, { ...ROBIN, amount: String(max + 1) });
    await refusedAt(page, "gift-amount",
      `Enter a whole-dollar amount from $${min} to $${max}.`);
    expect(await border(dialog.locator(GIFT.amount)), "drawn invalid")
      .not.toBe(await border(dialog.locator(GIFT.to)));

    // Fixed, the amount is clear, and the next refusal is the name's.
    await dialog.locator(GIFT.amount).fill("50");
    await dialog.locator(GIFT.to).fill("");
    await save.click();
    await refusedAt(page, "gift-to", "Enter the recipient's name.");

    await dialog.locator(GIFT.to).fill("Robin Example");
    await dialog.locator(GIFT.email).fill("robin@");
    await save.click();
    await refusedAt(page, "gift-email");

    // Fixed and saved: the card is taken, and the dialog opens clear.
    await dialog.locator(GIFT.email).fill("robin@example.com");
    await save.click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(GIFT.line)).toHaveCount(1);
    await page.locator(GIFT.buy).click();
    await expect(dialog).toBeVisible();
    expect(await marked(dialog), "nothing marked").toEqual([]);
    await expect(dialog.locator(GIFT.error)).toBeHidden();
    await dialog.locator("[data-gift-cancel]").click();

    // Save changes, from a line's Edit, refuses the same way.
    await cartShown(order);
    await page.locator(GIFT.line).locator("[data-gift-edit]").click();
    await expect(save).toHaveText("Save changes");
    await dialog.locator(GIFT.amount).fill(String(max + 1));
    await save.click();
    await refusedAt(page, "gift-amount",
      `Enter a whole-dollar amount from $${min} to $${max}.`);
    await dialog.locator(GIFT.amount).fill("75");
    await save.click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(GIFT.line)).toContainText("$75");

    // A refusal about no one field stays above the buttons.
    for (let i = 1; i < 20; i += 1) {
      await giftAdded(page, { by: "print", amount: "5", to: `Card ${i}` });
    }
    await fillGift(page, { by: "print", amount: "5", to: "Card 21" });
    await expect(dialog.locator(GIFT.error)).toBeVisible();
    await expect(dialog.locator(GIFT.error)).toContainText("20");
    expect(await marked(dialog), "no field marked").toEqual([]);
    expect(await dialog.locator(GIFT.error).evaluate((error) => {
      const next = error.nextElementSibling;

      return !!next && !!next.querySelector("[data-gift-save]");
    }), "above the buttons").toBe(true);
  });

  test("C. there is a UI issue where the focused input on that form, when " +
    "it has a character prefix to it, like the dollar button or the " +
    "dollar icon in the amount input, focusing that field produces the " +
    "green outline effect around only the text input portion rather than " +
    "the entire element. This should work the same way as it does on the " +
    "footer sign up form in terms of the outline wrapping around the " +
    "entire element.", async ({ page }) => {
    await orderPage(page);
    await page.locator(GIFT.buy).click();

    const dialog = page.locator(GIFT.dialog);

    await expect(dialog).toBeVisible();
    await dialog.locator(GIFT.to).focus();
    await expect.poll(async () => (await rings(dialog)).group,
      "no ring on the group while the amount is not focused")
      .toBe("none");

    await dialog.locator(GIFT.amount).focus();
    await expect(dialog.locator(GIFT.amount)).toBeFocused();
    await expect.poll(async () => (await rings(dialog)).group,
      "the ring wraps the $ and the field").not.toBe("none");
    await expect.poll(async () => (await rings(dialog)).input,
      "the field draws no ring of its own").toBe("none");

    await dialog.locator(GIFT.to).focus();
    await expect.poll(async () => (await rings(dialog)).group,
      "the ring goes with the focus").toBe("none");
  });

  test("D. In the dialog: the subheading, how it goes, change that to " +
    "delivery method. Who it's for, change that to recipient name. Their " +
    "email address, change to recipient email address. Send day. That's " +
    "fine.", async ({ page }) => {
    await orderPage(page);
    await page.locator(GIFT.buy).click();

    const dialog = page.locator(GIFT.dialog);

    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("group", { name: "Delivery method" }))
      .toBeVisible();
    await expect(dialog.getByLabel("Recipient name", { exact: true }))
      .toHaveAttribute("id", "gift-to");
    await expect(dialog.getByLabel("Recipient email address",
      { exact: true })).toHaveAttribute("id", "gift-email");
    await expect(dialog.getByLabel("Send day", { exact: true }))
      .toHaveAttribute("id", "gift-on");
    await expect(dialog).not.toContainText(
      /How it goes|Who it's for|Their email address/);
  });

  test("E. On the order page under Pickup or delivery, the text \"Your " +
    "gift cards go by email, so there's nothing to pick up.\" (and its " +
    "one-card form) becomes, for one card or several: \"All items in " +
    "your cart will be sent by email.\"", async ({ page }) => {
    await orderPage(page);

    const noPickup = page.locator(NO_PICKUP);

    await giftAdded(page, ROBIN);
    await expect(noPickup).toBeVisible();
    await expect(noPickup).toHaveText(BY_EMAIL);

    await giftAdded(page, {
      ...ROBIN, to: "Kit Example", email: "kit@example.com",
    });
    await expect(noPickup).toHaveText(BY_EMAIL);
  });

  test("F. When there's a gift card sent by email, the toggle button " +
    "probably should be disabled and read ... sent by email, or like a " +
    "label that makes sense. The page shouldn't start like that. It " +
    "should only be when there are gift cards present in the cart, and " +
    "they have indicated email.", async ({ page }) => {
    const { order } = await orderPage(page);
    const toggle = order.cart.locator(WAY_TOGGLE);
    const name = order.cart.locator(WAY_NAME);
    const lines = page.locator(GIFT.line);
    const open = async (what) => {
      await expect(toggle, what).toBeEnabled();
      await expect(name, what).toHaveText("On-farm pickup");
    };
    const emailOnly = async (what) => {
      await expect(toggle, what).toBeDisabled();
      await expect(name, what).toHaveText("Sent by email");
      await toggle.evaluate((el) => el.click());
      await expect(order.cart, what).not.toHaveAttribute("data-share", "way");
      await expect(toggle, what).toHaveAttribute("aria-expanded", "false");
    };

    await open("an empty cart");
    await giftAdded(page, ROBIN);
    await emailOnly("one emailed card");
    await giftAdded(page, { by: "print", to: "Sam Example", amount: "25" });
    await open("a printed card beside it");
    await cartShown(order);
    await lines.filter({ hasText: "Sam Example" }).locator(GIFT_REMOVE)
      .click();
    await emailOnly("the printed card removed");
    await lines.locator(GIFT_REMOVE).click();
    await expect(lines).toHaveCount(0);
    await open("the last emailed card removed");
    await giftAdded(page, ROBIN);
    await emailOnly("an emailed card again");
    await order.item("eggs").locator(".order-qty-add")
      .evaluate((el) => el.click());
    await open("a product beside it");
  });

  test("G. The confirmation is missing some details as seen in the " +
    "screenshot.", async ({ page, request }) => {
    test.skip(!(await paymentFakes(request)).square,
      "places orders against the fake payment drivers");

    // Emailed cards alone: nothing to receive, so no section for it.
    const { order } = await orderPage(page);

    await giftAdded(page, ROBIN);
    await order.contact({ email: uniqueEmail("signoff-g") });
    await order.openCard();
    await order.card();
    expect((await order.pay()).status, "the emailed card's order")
      .toBe(200);
    await expect(order.result).toBeVisible();
    await expect(order.result.locator("[data-receiving]")).toHaveCount(0);
    await expect(order.result).not.toContainText(RECEIVING_WORDS);

    const cards = order.result.locator("[data-out='cardsBlock']");

    await expect(cards).toBeVisible();
    await expect(cards.locator("li")).toHaveCount(1);
    await expect(cards.locator("li")).toContainText("Robin Example");
    await expect(cards.locator("li")).toContainText("robin@example.com");

    // A printed card and a product, picked up: the section stays,
    // every row of it filled.
    const fresh = await page.context().newPage();
    const other = new OrderPage(fresh);

    await fresh.setViewportSize({ width: 1440, height: 900 });
    await other.open({ eggs: 1 });
    await giftAdded(fresh, { by: "print", to: "Sam Example", amount: "25" });
    await other.method("onfarm");
    await other.contact({ email: uniqueEmail("signoff-g-pickup") });
    await other.firstDate("onfarm");
    await other.openCard();
    await other.card();
    expect((await other.pay()).status, "the pickup order").toBe(200);
    await expect(other.result).toBeVisible();
    await expect(other.result.getByText("Receiving your order",
      { exact: true })).toBeVisible();

    const rows = other.result.locator("ul[data-receiving] li");

    await expect(rows.filter({ hasText: "Order type:" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "Date and time:" })).toHaveCount(1);
    for (const value of await rows.locator("strong").all()) {
      await expect(value).not.toBeEmpty();
    }
  });

  test("H. that subline that reads, \"Your credit has no expiration date " +
    "and carries no fees,\" that text should be put into a tooltip, which " +
    "is visible on hover. ... The same pattern can be used next to credit " +
    "with a little eye icon next to credit so that the your credit text " +
    "goes there.", async ({ page, context, baseURL }, testInfo) => {
    const state = await openAccount(page, { context, baseURL }, {
      me: { signedIn: true, customer: CUSTOMER, credit: 4500 },
    });

    await page.goto("/account/");
    await shown(page);
    await expect(page.locator("#account-credit")).toHaveText("Credit: $45");
    await expect(page.locator("#account-credit-note")).toHaveCount(0);
    await expect(page.getByText(NO_EXPIRY, { exact: true })).toBeHidden();

    const slot = page.locator("#account-credit-info");
    const info = slot.getByRole("button", { name: "About your credit" });
    const tip = page.locator(".tooltip-perk:visible");

    await expect(info).toBeVisible();
    await expect(info).toHaveClass(/(^|\s)perk-info(\s|$)/);

    const ways = [
      ["hover", () => info.hover()],
      ["focus", () => info.focus()],
      ["tap", () => (testInfo.project.use.hasTouch ? info.tap()
        : info.click())],
    ];

    for (const [way, open] of ways) {
      await expect(tip, `shut before the ${way}`).toHaveCount(0);
      await open();
      await expect(tip, `open on ${way}`).toHaveText(NO_EXPIRY);
      // Off the button, and the focus elsewhere, for the next way.
      await page.mouse.move(0, 0);
      await info.evaluate((el) => el.blur());
      await page.keyboard.press("Escape");
    }

    // With no credit, no button.
    state.me = { signedIn: true, customer: CUSTOMER, credit: 0 };
    await page.reload();
    await shown(page);
    await expect(slot).toBeHidden();
    await expect(page.getByText(NO_EXPIRY, { exact: true })).toBeHidden();
  });

  test("J. gift card, when there's only gift cards in the cart, the button " +
    "in the header doesn't change to include the cart icon on other " +
    "pages.", async ({ page }) => {
    const cartLink = page.locator("[data-cart-link]");
    const badge = page.locator("header .site-actions [data-cart-badge]");
    const home = async (count, label) => {
      await page.goto("/");
      await expect(cartLink, label).toBeVisible();
      await expect(badge, label).toHaveText(String(count));
      await expect(cartLink, label).toHaveAttribute("aria-label",
        `Your cart, ${label}`);
    };

    // Cards alone, one and then two.
    await orderPage(page);
    await giftAdded(page, ROBIN);
    await home(1, "1 item");
    await orderPage(page);
    await giftAdded(page, { by: "print", to: "Sam Example", amount: "25" });
    await home(2, "2 items");

    // Two eggs and a card count three.
    await page.evaluate(() => localStorage.clear());
    await new OrderPage(page).open({ eggs: 2 });
    await giftAdded(page, ROBIN);
    await home(3, "3 items");

    // Nothing saved: no cart link.
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await expect(cartLink).toBeHidden();
  });
});
