// Criteria tests for gift cards, step 4 (cards in the cart), the parts
// a browser proves: the order page's gift card dialog and the cart's
// card lines, and the page's face of criteria 3, 5 and 6. The criteria
// come word for word from docs/gift-cards.md, "Build order", step 4,
// and #1029 (Gift cards and one account balance beside farm credit).
// One test per criterion, named and numbered as there. The rest are
// unit tests in test/giftcards-cart.criteria.mjs, under the same names.
//
// The name keeps this file out of the Playwright run, which takes
// *.spec.mjs, until the feature is built: the implementer renames it
// to giftcards-cart.spec.mjs then. Written before the implementation,
// by a different agent. What each test expects is the contract.
//
// No back office is needed: every test drives the page alone, and the
// one order it sends is caught in the browser before it reaches the
// server. The page's today is the functions' clock, which /api/dates
// answers with as `now` and the page follows.
//
// Hooks from the contract: [data-buy-gift-card] opens [data-gift-dialog],
// which holds [data-gift-amount] (typed), [data-gift-preset] (a button
// per preset, its value the dollars), [data-gift-by] (radios, email or
// print), [data-gift-to], [data-gift-email], [data-gift-message],
// [data-gift-on] (a date input), [data-gift-save] and
// [data-gift-error]. Each card is a [data-cart-gift-line] holding
// [data-gift-edit] and [data-gift-remove]. [data-no-pickup] stands in
// for the pickup or delivery section.

import { readFileSync } from "node:fs";

import { addDays, today } from "../assets/scripts/order/lib/zoned.mjs";
import { TODAY, moneyFor } from "./support/money-day.mjs";
import {
  OrderPage, expect, test, unfoldCart, uniqueEmail,
} from "./support/order.mjs";

const TZ = "America/New_York";
const XL = { width: 1440, height: 900 };

const BUY = "[data-buy-gift-card]";
const DIALOG = "[data-gift-dialog]";
const AMOUNT = "[data-gift-amount]";
const PRESET = "[data-gift-preset]";
const TO = "[data-gift-to]";
const EMAIL = "[data-gift-email]";
const MESSAGE = "[data-gift-message]";
const ON = "[data-gift-on]";
const SAVE = "[data-gift-save]";
const ERROR = "[data-gift-error]";
const LINE = "[data-cart-gift-line]";
const EDIT = "[data-gift-edit]";
const REMOVE = "[data-gift-remove]";
const NO_PICKUP = "[data-no-pickup]";
// In place of Pickup or delivery, for one emailed card and for more
// (the owner's sign-off, 2026-12-16: one wording for both).
const ONE_BY_EMAIL = "All items in your cart will be sent by email.";
const MORE_BY_EMAIL = ONE_BY_EMAIL;

// The caps, read when a test runs: data/gift-cards.json comes with the
// feature.
const caps = () => JSON.parse(readFileSync(
  new URL("../data/gift-cards.json", import.meta.url), "utf8"
));

const dollars = (n) => `$${n}`;

// The same day a year on: "2026-12-15" -> "2027-12-15".
const yearOn = (day) => `${Number(day.slice(0, 4)) + 1}${day.slice(4)}`;

// The cart open where it folds, so its lines can be pressed.
const showCart = async (order) => {
  if (await order.cart.getAttribute("data-fold") === "closed") {
    await unfoldCart(order);
  }
};

// Opens /order/ and answers with the page's today.
const openPage = async (page, cart = null) => {
  const order = new OrderPage(page);
  const dates = page.waitForResponse(
    (r) => r.url().includes("/api/dates") && r.ok()
  );

  await page.setViewportSize(XL);
  await order.open(cart);

  const { now } = await (await dates).json();

  return { order, day: today(new Date(now), TZ) };
};

const openDialog = async (page) => {
  await page.locator(BUY).click();
  await expect(page.locator(DIALOG)).toBeVisible();

  return page.locator(DIALOG);
};

// Fills the dialog: how the card travels, the name, and what else is
// given. `amount` is typed, and `preset` presses that preset instead.
const fill = async (dialog, {
  by = "print", to = "Sam Example", email, amount, preset, message, on,
}) => {
  await dialog.locator(`[data-gift-by][value='${by}']`).check();
  await dialog.locator(TO).fill(to);
  if (email !== undefined) await dialog.locator(EMAIL).fill(email);
  if (preset !== undefined) {
    await dialog.locator(`${PRESET}[value='${preset}']`).click();
  }
  if (amount !== undefined) await dialog.locator(AMOUNT).fill(amount);
  if (message !== undefined) await dialog.locator(MESSAGE).fill(message);
  if (on !== undefined) await dialog.locator(ON).fill(on);
};

// Save, refused: the dialog stays open with its error, and the cart
// gains no line.
const refused = async (page, what) => {
  const lines = await page.locator(LINE).count();
  const dialog = page.locator(DIALOG);

  await dialog.locator(SAVE).click();
  await expect(dialog.locator(ERROR), what).toBeVisible();
  await expect(dialog.locator(ERROR), what).not.toBeEmpty();
  await expect(dialog, what).toBeVisible();
  await expect(page.locator(LINE), what).toHaveCount(lines);
};

// Save, taken: the dialog closes and the cart gains a line.
const taken = async (page, what) => {
  const lines = await page.locator(LINE).count();
  const dialog = page.locator(DIALOG);

  await dialog.locator(SAVE).click();
  await expect(dialog, what).toBeHidden();
  await expect(page.locator(LINE), what).toHaveCount(lines + 1);
};

// A card set up whole, from opening the dialog to saving it.
const addCard = async (page, card) => {
  await fill(await openDialog(page), card);
  await taken(page, JSON.stringify(card));
};

// The order the page sends, caught before it leaves the browser.
const catchOrder = (page) => new Promise((resolve) => {
  page.route("**/api/orders", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    resolve(route.request().postDataJSON());

    return route.abort();
  });
});

// Presses a row's Add as a tap would, under the cart.
const addItem = (order, name) => order.item(name)
  .locator(".order-qty-add").evaluate((el) => el.click());

test.describe("gift cards in the cart (#1029, step 4)", () => {
  test("1. The order page offers a gift card. Choosing it opens a dialog " +
    "that takes a whole-dollar amount within the caps, by preset or " +
    "typed, and how the card travels: by email (an optional name and " +
    "email address, an optional message of 300 characters or fewer, a " +
    "send day from today to one year out) or printed (an optional name, " +
    "an optional message). The send day starts as today, and a card set " +
    "up without touching it is sent when the order is paid.",
  async ({ page }) => {
    const { max, min, presets } = caps();
    const { order, day } = await openPage(page);

    await expect(page.locator(BUY)).toBeVisible();

    // The send day starts as today. Set up without touching it, the
    // card goes in the order with no later day.
    const first = await openDialog(page);

    await first.locator("[data-gift-by][value='email']").check();
    await expect(first.locator(ON)).toHaveValue(day);
    await fill(first, {
      by: "email", to: "Robin Example", email: "robin@example.com",
      amount: "50", message: "x".repeat(300),
    });
    await taken(page, "a card by email, the day untouched");

    const posted = catchOrder(page);

    await order.contact({ email: uniqueEmail("giftcard") });
    await order.openCard();
    await order.card();
    await order.submit.click();

    const cards = (await posted).lines.filter((l) => l.giftCard);

    expect(cards).toHaveLength(1);
    expect(cards[0].giftCard).toMatchObject({
      amount: 50, by: "email", to: "Robin Example",
      email: "robin@example.com",
    });
    expect([undefined, null, "", day]).toContain(cards[0].giftCard.on);

    // The amounts the dialog refuses, on a printed card.
    await page.reload();
    await expect(page.locator("#onfarm-date")).toBeEnabled();
    await fill(await openDialog(page), { by: "print" });
    for (const amount of ["0", "-5", String(max + 1), "12.50", ""]) {
      await page.locator(DIALOG).locator(AMOUNT).fill(amount);
      await refused(page, `the amount "${amount}"`);
    }

    // The caps' ends, typed, and each preset, pressed.
    await page.locator(DIALOG).locator(AMOUNT).fill(String(min));
    await taken(page, `the amount ${min}`);
    await addCard(page, { by: "print", amount: String(max) });

    const [preset, ...more] = presets;
    const dialog = await openDialog(page);

    await expect.poll(() => dialog.locator(PRESET)
      .evaluateAll((els) => els.map((el) => Number(el.value))))
      .toEqual(presets);
    await fill(dialog, { by: "print", preset });
    await taken(page, `the preset ${preset}`);
    for (const each of more) await addCard(page, { by: "print", preset: each });

    // By email: a name and an email address, each optional (the owner,
    // 2026-12-16), an address typed that is one, a message of 300
    // characters at most, and a send day from today to a year out.
    const email = {
      by: "email", to: "Robin Example", email: "robin@example.com",
      amount: "25",
    };

    await fill(await openDialog(page), { ...email, email: "robin" });
    await refused(page, "an email address that is none");
    await fill(page.locator(DIALOG), { ...email, message: "x".repeat(301) });
    await refused(page, "a message of 301 characters");
    await fill(page.locator(DIALOG), {
      ...email, message: "", on: addDays(day, -1),
    });
    await refused(page, "the day before today");
    await fill(page.locator(DIALOG), { ...email, on: addDays(yearOn(day), 1) });
    await refused(page, "a day past a year out");
    await fill(page.locator(DIALOG), { ...email, on: yearOn(day) });
    await taken(page, "a year out");

    // Printed: no name and no message needed (the owner, 2026-12-16).
    await fill(await openDialog(page), { by: "print", to: "", amount: "25" });
    await taken(page, "a printed card with no name");
    await fill(await openDialog(page), { by: "print", amount: "25" });
    await taken(page, "a printed card with no message");
  });

  test("2. Each card set up is its own cart line, showing its amount and " +
    "where it goes, and can be edited and removed.", async ({ page }) => {
    const { order } = await openPage(page);
    const lines = page.locator(LINE);

    await addCard(page, {
      by: "email", to: "Sam Example", email: "sam@example.com", preset: 50,
    });
    await addCard(page, { by: "print", to: "Robin Example", amount: "25" });
    await showCart(order);
    await expect(lines).toHaveCount(2);

    const sam = lines.filter({ hasText: "Sam" });
    const robin = lines.filter({ hasText: "Robin" });

    await expect(sam).toHaveCount(1);
    await expect(sam).toContainText(dollars(50));
    // The cart names the recipient alone (the owner's sign-off,
    // 2026-12-16): no email address and no way it travels.
    await expect(sam.locator("[data-gift-what]"))
      .toHaveText("Gift card, to Sam Example");
    await expect(robin).toHaveCount(1);
    await expect(robin).toContainText(dollars(25));
    await expect(robin).not.toContainText(/email/i);

    // Edit reopens the dialog with the card in it.
    await sam.locator(EDIT).click();

    const dialog = page.locator(DIALOG);

    await expect(dialog).toBeVisible();
    await expect(dialog.locator(TO)).toHaveValue("Sam Example");
    await expect(dialog.locator(EMAIL)).toHaveValue("sam@example.com");
    await dialog.locator(AMOUNT).fill("75");
    await dialog.locator(SAVE).click();
    await expect(dialog).toBeHidden();
    await expect(lines).toHaveCount(2);
    await expect(sam).toContainText(dollars(75));
    await expect(sam).not.toContainText(dollars(50));

    // Remove takes the line out, and the other stays.
    await robin.locator(REMOVE).click();
    await expect(lines).toHaveCount(1);
    await expect(robin).toHaveCount(0);
    await expect(order.total).toHaveText(dollars(75));
  });

  test("3. A card line adds its amount to the total and to nothing else: " +
    "no discount, tier, member price, perk or code applies to it, it does " +
    "not count toward the delivery minimum or free delivery, and it holds " +
    "no stock.", async ({ page }) => {
    const money = moneyFor(TODAY);
    // $30 of wings: under the first tier, the minimum and free delivery.
    const { order } = await openPage(page, { wings: 3 });

    await addCard(page, { by: "print", amount: "25" });
    await showCart(order);
    await expect(order.total).toHaveText(dollars(55));
    await expect(order.discountRow).toBeHidden();
    await expect(order.cart.locator("[data-badge='delivery']"))
      .toHaveAttribute("data-on", "false");

    // $155 with a second card, and still no free delivery.
    await addCard(page, { by: "print", amount: "100" });
    await expect(order.total).toHaveText(dollars(155));
    await expect(order.discountRow).toBeHidden();
    await expect(order.cart.locator("[data-badge='free-delivery']"))
      .toHaveAttribute("data-on", "false");

    await order.method("delivery");
    await expect(order.feeRow).toBeVisible();
    await expect(order.fee).toHaveText(`+${dollars(money.deliveryFee)}`);
  });

  test("5. An order holding only emailed cards asks for no pickup or " +
    "delivery, is recorded with `fulfilment.method: \"email\"`, and " +
    "closes itself once its cards are sent.", async ({ page }) => {
    const { order } = await openPage(page);
    const noPickup = page.locator(NO_PICKUP);
    const onFarm = page.locator("label[for='method-onfarm']");

    await addCard(page, {
      by: "email", to: "Robin Example", email: "robin@example.com",
      amount: "50",
    });
    await expect(noPickup).toBeVisible();
    await expect(noPickup).toHaveText(ONE_BY_EMAIL);
    await expect(onFarm).toBeHidden();

    await addCard(page, {
      by: "email", to: "Kit Example", email: "kit@example.com",
      amount: "25",
    });
    await expect(noPickup).toHaveText(MORE_BY_EMAIL);
    await expect(onFarm).toBeHidden();

    // A printed card travels with the order, so the section is back.
    await addCard(page, { by: "print", amount: "25" });
    await expect(noPickup).toBeHidden();
    await expect(onFarm).toBeVisible();

    await showCart(order);
    await page.locator(LINE).filter({ hasText: "Sam" }).locator(REMOVE)
      .click();
    await expect(noPickup).toBeVisible();
    await expect(noPickup).toHaveText(MORE_BY_EMAIL);
    await expect(onFarm).toBeHidden();

    // So does any product.
    await addItem(order, "eggs");
    await expect(noPickup).toBeHidden();
    await expect(onFarm).toBeVisible();
  });

  test("6. An order with a printed card needs a pickup or delivery, and " +
    "its delivery minimum is met by products alone.", async ({ page }) => {
    const { deliveryMinimum: MIN } = moneyFor(TODAY);
    const { order } = await openPage(page, { wings: 3 });

    await addCard(page, { by: "print", amount: "50" });
    await expect(page.locator(NO_PICKUP)).toBeHidden();
    await expect(page.locator("label[for='method-onfarm']")).toBeVisible();

    // $30 of wings and a $50 card: short of the minimum.
    await order.method("delivery");
    await expect(order.short).toBeVisible();
    await expect(order.short).toContainText(`$${MIN}`);

    // Wings up to the minimum, and the delivery is no longer short.
    for (let dollarsIn = 30; dollarsIn < MIN; dollarsIn += 10) {
      await addItem(order, "wings");
    }
    await expect(order.short).toBeHidden();
  });
});
