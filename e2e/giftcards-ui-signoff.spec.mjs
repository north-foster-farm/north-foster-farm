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
// - D. The legend reads "Delivery method", the labels "Recipient name
//   (optional)" and "Recipient email address (optional)" (both
//   optional since T), and "Send day" stays.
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
// - K. For a signed-in customer with credit, "Use credit"
//   ([data-use-credit]) is checked the first time it shows, so the
//   cart's "Credit" row ([data-cart-credit]) and the lower total show
//   on load, and the order posts `use` { credit: true, giftCard: true }.
//   An uncheck stays through adding a product and changing the way,
//   and posts both false. No credit: no box and no `use`.
// - L. Gift cards alone: no box, no "Credit" row and no `use`. A
//   product brings the box back, as the customer last left it.
// - O. With a gift card in the cart and credit held, the pane says
//   "Credit can't be used to buy gift cards." ([data-balances-note]),
//   and the credit covers the products, never the card.
// K, L and O sign in with canned answers (support/account-page.mjs),
// and the order each sends is held in the browser with a refusal.
// - P1. The order-placed panel of an order credit paid toward shows
//   "Order total" ([data-out='before']) and "Credit: −$N"
//   ([data-out='credit']) above the payment line, adding up to it.
//   Covered whole, the two rows and the payment line as before. No
//   credit: neither row. Signed in with canned answers, the order is
//   placed for real against the fake payment drivers without `use`
//   (the canned credit is not the server's), and its answer is given
//   the credit the page took: the server's own answer, its totals
//   alone moved.
// - T4. Whichever way the card goes, the labels read "Recipient name
//   (optional)" and "Recipient email address (optional)", and under
//   the email address the help reads "Leave this empty and we'll email
//   the card to you." A typed address that is none is refused under
//   it. An emailed card with neither name nor address, and a printed
//   one with no name, are added: each line reads "Gift card", its
//   buttons "Edit gift card" and "Remove gift card from your cart". An
//   emailed card with an address and no name reads "Gift card, to
//   robin@example.com".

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
import { orderLimitHeaders } from "./support/staging.mjs";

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
// The Place your order pane's credit box, its pane and the cart's row.
const CREDIT_BOX = "input[type=checkbox][data-use-credit]";
const BALANCES = "[data-balances]";
const CREDIT_ROW = "[data-cart-credit]";
const BALANCES_NOTE = "[data-balances-note]";
// O's words, a draft for the owner.
const NO_CARDS_BY_CREDIT = "Credit can't be used to buy gift cards.";
// P1's row labels, drafts for the owner.
const P1 = { before: "Order total:", credit: "Credit:" };
// T4's help under the email address.
const EMAIL_HELP = "Leave this empty and we'll email the card to you.";

// 2500 -> "$25", 1250 -> "$12.50".
const usd = (n) => `$${n % 100 ? (n / 100).toFixed(2) : n / 100}`;

// Signed in, with `credit` cents of credit. -> the canned answers'
// state (set `me` to change what /api/me answers next)
const withCredit = (page, { context, baseURL }, credit) => openAccount(page,
  { context, baseURL }, {
    me: { signedIn: true, customer: CUSTOMER, ...(credit ? { credit } : {}) },
  });

// "$12.50" -> 1250.
const centsIn = async (locator) => Math.round(100 * Number(
  (await locator.textContent()).replace(/[^\d.]/g, "")));

// Presses Place your order and holds the request with a refusal: ->
// the body it sent. The server never sees it.
const sentBody = async (page, order) => {
  let body = null;

  await page.route("**/api/orders", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    body = route.request().postDataJSON();

    return route.fulfill({
      status: 422, json: { errors: { payment: "Held by the test." } },
    });
  });
  await order.submit.click();
  await expect.poll(() => body).not.toBeNull();
  await page.unroute("**/api/orders");

  return body;
};

// One more, or one fewer, of a product, pressed as a tap would.
const step = (order, name, by) => order.item(name)
  .locator(by > 0 ? ".order-qty-add" : ".order-qty-step [data-step='-1']")
  .evaluate((el) => el.click());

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

    // Fixed, the amount is clear, and the next refusal is the
    // address's (the name is optional since T).
    await dialog.locator(GIFT.amount).fill("50");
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
    await expect(dialog.getByLabel("Recipient name (optional)",
      { exact: true })).toHaveAttribute("id", "gift-to");
    await expect(dialog.getByLabel("Recipient email address (optional)",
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

  test("K. I believe it should be checked by default if there is credit. " +
    "Also, the cart tab does not seem to update when that box is " +
    "checked. I would expect the cart to update its total",
  async ({ page, context, baseURL }) => {
    const state = await withCredit(page, { context, baseURL }, 500);
    const order = new OrderPage(page);
    const box = page.locator(CREDIT_BOX);
    const row = order.cart.locator(CREDIT_ROW);

    await order.open({ eggs: 2 });
    await cartShown(order);

    // Checked as it first shows, and the cart already counts it.
    await expect(box).toBeVisible();
    await expect(box).toBeChecked();
    await expect(row).toBeVisible();

    const first = await centsIn(order.total);

    await order.contact({ first: "Credit" });
    await order.firstDate("onfarm");
    await order.openCard();
    await order.card();
    expect((await sentBody(page, order)).use, "by default").toEqual({
      credit: true, giftCard: true,
    });

    // Unchecked: the row goes and the total is whole again.
    await box.uncheck();
    await expect(row).toBeHidden();
    expect(await centsIn(order.total), "the credit was off the total")
      .toBe(first + 500);

    // The uncheck stays through another product and another way.
    await step(order, "eggs", 1);
    await expect(box).not.toBeChecked();
    await order.method("delivery");
    await expect(box).not.toBeChecked();
    await order.method("onfarm");
    await order.firstDate("onfarm");
    await expect(box).not.toBeChecked();
    await expect(row).toBeHidden();
    expect((await sentBody(page, order)).use, "unchecked").toEqual({
      credit: false, giftCard: false,
    });

    // Checked again: the row is back.
    await box.check();
    await expect(row).toBeVisible();

    // No credit: no box, and no `use` posted.
    state.me = { signedIn: true, customer: CUSTOMER };
    await page.reload();
    await expect(page.locator("#onfarm-date")).toBeEnabled();
    await expect(box).toBeHidden();
    await expect(row).toBeHidden();
    await order.firstDate("onfarm");
    await order.openCard();
    await order.card();
    expect(await sentBody(page, order), "no credit").not.toHaveProperty(
      "use");
  });

  test("L. I placed an order for another gift card, single gift card " +
    "here, and I paid $25 with credit. ... The credit doesn't seem to " +
    "have been deducted from the header and still appears against my " +
    "account.", async ({ page, context, baseURL }) => {
    await withCredit(page, { context, baseURL }, 2500);

    const order = new OrderPage(page);
    const box = page.locator(CREDIT_BOX);
    const row = order.cart.locator(CREDIT_ROW);

    // An empty cart shows the box, checked.
    await order.open();
    await expect(box).toBeVisible();
    await expect(box).toBeChecked();

    // Gift cards alone: no box, no row, no `use`.
    await giftAdded(page, ROBIN);
    await cartShown(order);
    await expect(box).toBeHidden();
    await expect(page.locator(BALANCES).locator("[data-balance]"))
      .toBeHidden();
    await expect(row).toBeHidden();
    await expect(order.total).toHaveText("$50");
    await order.contact({ first: "Credit" });
    await order.openCard();
    await order.card();
    expect(await sentBody(page, order), "cards alone").not.toHaveProperty(
      "use");

    // A product brings it back, checked; the last one gone hides it.
    await step(order, "eggs", 1);
    await expect(box).toBeVisible();
    await expect(box).toBeChecked();
    await expect(row).toBeVisible();
    await step(order, "eggs", -1);
    await expect(box).toBeHidden();
    await expect(row).toBeHidden();

    // An uncheck survives the box going and coming back.
    await step(order, "eggs", 1);
    await box.uncheck();
    await step(order, "eggs", -1);
    await expect(box).toBeHidden();
    await step(order, "eggs", 1);
    await expect(box).toBeVisible();
    await expect(box).not.toBeChecked();
    await expect(row).toBeHidden();
  });

  test("O. if the order contained other items other than gift cards, the " +
    "use credit button the checkbox should be there. And it just needs " +
    "to be very clear that gift cards can't be used to pay for other " +
    "gift cards. The UI needs to indicate that somehow.",
  async ({ page, context, baseURL }) => {
    const state = await withCredit(page, { context, baseURL }, 10_000);
    const order = new OrderPage(page);
    const box = page.locator(CREDIT_BOX);
    const row = order.cart.locator(CREDIT_ROW);
    const note = page.locator(BALANCES).locator(BALANCES_NOTE);
    const CARD = 25;

    // No gift card: no line.
    await order.open({ eggs: 1 });
    await cartShown(order);
    await expect(box).toBeVisible();
    await expect(note).toBeHidden();

    // A card beside the product: the line, under the box, and the
    // credit takes the product but never the card.
    await giftAdded(page, { by: "print", to: "Sam Example",
      amount: String(CARD) });
    await expect(note).toBeVisible();
    await expect(note).toHaveText(NO_CARDS_BY_CREDIT);
    await expect(box).toBeVisible();
    expect(await note.evaluate((el, sel) => {
      const shown = document.querySelector(sel);

      return shown.getBoundingClientRect().bottom
        <= el.getBoundingClientRect().top + 1;
    }, CREDIT_BOX), "the line under the box").toBe(true);
    await expect(box).toBeChecked();
    await expect(order.total, "the card alone is owed")
      .toHaveText(`$${CARD}`);
    await box.uncheck();

    const whole = await centsIn(order.total);

    await box.check();
    await expect(row).toBeVisible();
    expect(await centsIn(row), "the credit row, the product alone")
      .toBe(whole - CARD * 100);

    // Gift cards alone: the line without the box.
    await step(order, "eggs", -1);
    await expect(box).toBeHidden();
    await expect(note).toBeVisible();
    await expect(note).toHaveText(NO_CARDS_BY_CREDIT);

    // No credit: no line.
    state.me = { signedIn: true, customer: CUSTOMER };
    await page.reload();
    await expect(page.locator("#onfarm-date")).toBeEnabled();
    await expect(page.locator(GIFT.line)).toHaveCount(1);
    await expect(note).toBeHidden();
  });

  test("P1. Everything looks okay, except I think the usage of credit and " +
    "the amount of credit used is still unclear.", async ({
    page, context, baseURL, request,
  }) => {
    test.skip(!(await paymentFakes(request)).square,
      "places an order against the fake payment drivers");

    const USED = 500;
    const state = await withCredit(page, { context, baseURL }, USED);
    const order = new OrderPage(page);
    const out = (name) => order.result.locator(`[data-out='${name}']`);
    let real = null;

    // The page's order, sent on without the credit it chose, as one
    // paid in full by card; its answer, given that credit back.
    await page.route("**/api/orders", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();

      const { use, ...sent } = route.request().postDataJSON();
      const answer = await route.fetch({
        headers: { ...route.request().headers(), ...orderLimitHeaders() },
        postData: JSON.stringify({ ...sent,
          claimedTotal: sent.claimedTotal + (use ? USED : 0) }),
      });

      real = await answer.json();
      expect(answer.status(), JSON.stringify(real)).toBe(200);

      return route.fulfill({ response: answer, json: { ...real, totals: {
        ...real.totals, credit: USED, total: real.totals.total - USED,
      } } });
    });
    await order.open({ eggs: 2 });
    await order.contact({ email: uniqueEmail("signoff-p") });
    await order.firstDate("onfarm");
    await expect(page.locator(CREDIT_BOX)).toBeChecked();
    await order.openCard();
    await order.card();
    await order.submit.click();
    await expect(order.result).toBeVisible();

    // Toward: total, credit, then the payment, which add up.
    const whole = real.totals.total;

    await expect(out("beforeRow")).toBeVisible();
    await expect(out("beforeRow")).toContainText(P1.before);
    await expect(out("before")).toHaveText(usd(whole));
    await expect(out("creditRow")).toBeVisible();
    await expect(out("creditRow")).toContainText(P1.credit);
    await expect(out("credit")).toHaveText(`−${usd(USED)}`);
    await expect(out("total")).toHaveText(usd(whole - USED));

    const at = await out("orderId").evaluate((id) => {
      const rows = [...id.closest("ul").children];
      const find = (name) => rows.findIndex((li) => li.matches(
        `[data-out='${name}']`) || !!li.querySelector(`[data-out='${name}']`));

      return [find("beforeRow"), find("creditRow"), find("total")];
    });

    expect(at[0] < at[1] && at[1] < at[2], `in order: ${at}`).toBe(true);

    // Covered whole: the two rows, the payment line as it was.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    state.me = { signedIn: true, customer: CUSTOMER, credit: 100_000 };
    await openAccount(page, { context, baseURL }, { me: state.me });
    await page.route("**/api/orders", (route) => (route.request().method()
      === "POST" ? route.fulfill({ json: { ...real,
        totals: { ...real.totals, credit: whole, total: 0 },
        payment: { via: "credit", method: "credit", brand: null,
          last4: null, wallet: null, receiptUrl: null } } })
      : route.fallback()));
    await order.open({ eggs: 2 });
    await order.contact({ email: uniqueEmail("signoff-p") });
    await order.firstDate("onfarm");
    await expect(order.total).toHaveText("$0");
    await order.submit.click();
    await expect(order.result).toBeVisible();
    await expect(out("before")).toHaveText(usd(whole));
    await expect(out("credit")).toHaveText(`−${usd(whole)}`);
    await expect(out("total")).toBeVisible();

    // No credit used: neither row.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await openAccount(page, { context, baseURL }, {
      me: { signedIn: true, customer: CUSTOMER },
    });
    await page.route("**/api/orders", (route) => (route.request().method()
      === "POST" ? route.fulfill({ json: real }) : route.fallback()));
    await order.open({ eggs: 2 });
    await order.contact({ email: uniqueEmail("signoff-p") });
    await order.firstDate("onfarm");
    await order.openCard();
    await order.card();
    await order.submit.click();
    await expect(order.result).toBeVisible();
    await expect(out("beforeRow")).toBeHidden();
    await expect(out("creditRow")).toBeHidden();
    await expect(out("total")).toHaveText(usd(whole));
  });

  test("T4. it should be possible to omit the recipient name and email " +
    "address for printed gift cards so that someone is able to " +
    "essentially send themselves a gift card and then give it to someone " +
    "with no name on it... So that just needs to be supported in the UI. " +
    "actually, I changed my mind, emailed cards should also allow " +
    "name/email to be omitted", async ({ page }) => {
    const { order } = await orderPage(page);
    const dialog = page.locator(GIFT.dialog);
    const by = (way) => dialog.locator(`[data-gift-by][value='${way}']`);
    const labelled = (words) => dialog.getByLabel(words, { exact: true });
    const help = dialog.getByText(EMAIL_HELP, { exact: true });

    // The labels say both may be left out, whichever way it goes.
    await page.locator(GIFT.buy).click();
    await expect(dialog).toBeVisible();
    for (const way of ["print", "email"]) {
      await by(way).check();
      await expect(labelled("Recipient name (optional)"), way)
        .toHaveAttribute("id", "gift-to");
      await expect(labelled("Recipient email address (optional)"), way)
        .toHaveAttribute("id", "gift-email");
    }

    // The help, under the email address.
    await expect(help).toBeVisible();
    expect(await help.evaluate((el) => {
      const input = document.getElementById("gift-email");
      const wrap = input.closest(".mb-3");

      return wrap.contains(el) && el.getBoundingClientRect().top
        >= input.getBoundingClientRect().bottom - 1;
    }), "the help under the email address").toBe(true);
    await dialog.locator("[data-gift-cancel]").click();
    await expect(dialog).toBeHidden();

    // An address typed that is none: refused under it, as today.
    await fillGift(page, { ...ROBIN, email: "robin" });
    await refusedAt(page, "gift-email");
    await dialog.locator("[data-gift-cancel]").click();
    await expect(dialog).toBeHidden();

    // Emailed with neither, emailed with an address alone, printed
    // with no name: each added, with no error.
    await giftAdded(page, { by: "email", to: "", email: "", amount: "25" });
    await giftAdded(page, {
      by: "email", to: "", email: "robin@example.com", amount: "25",
    });
    await giftAdded(page, { by: "print", to: "", amount: "25" });
    await cartShown(order);

    const lines = page.locator(GIFT.line);

    await expect(lines).toHaveCount(3);
    await expect(lines.locator(WHAT)).toHaveText([
      "Gift card", "Gift card, to robin@example.com", "Gift card",
    ]);
    for (const i of [0, 2]) {
      await expect(lines.nth(i).locator("[data-gift-edit]"), `line ${i}`)
        .toHaveAccessibleName("Edit gift card");
      await expect(lines.nth(i).locator(GIFT_REMOVE), `line ${i}`)
        .toHaveAccessibleName("Remove gift card from your cart");
    }
  });
});
