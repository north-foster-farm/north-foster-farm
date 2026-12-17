// Criteria tests for gift cards, step 2 (checkout chooses), the three
// a browser proves: the order page's balance checkboxes, the cart they
// redraw, and the account page's two balances. The criteria come word
// for word from docs/gift-cards.md, "Build order", step 2, and issue
// #1029 (Gift cards and one account balance beside farm credit), as
// the owner revised them on 2026-12-15: the promotional balance is
// called store credit, and gift card money may pay the delivery fee.
// One test per criterion, numbered as there. The rest are unit tests in
// test/giftcards-checkout.criteria.mjs.
//
// The name keeps this file out of the Playwright run, which takes
// *.spec.mjs, until the feature is built: the implementer renames it
// to giftcards-checkout.spec.mjs then. Written before the
// implementation, by a different agent. What each test expects is the
// contract.
//
// Runs where the back office answers (E2E_STAGING_TOKEN), as
// e2e/group-credit.spec.mjs does: it makes the customers, grants the
// balances and signs them in. The contract adds one op to
// lib/e2e.mjs:
//
//   giftCardGrant { email, amount, card }
//     grantGiftCard(stores, email, { amount, card }), `amount` in
//     cents, once per card. It answers { balance }, the account's
//     gift card balance in cents.
//
// creditClear, which deletes the ledger, clears both kinds.
//
// Selectors from the contract. The order page has
// input[type=checkbox][data-use-gift-card] and [data-use-credit], each
// labeled with its amount, and the cart rows [data-cart-gift-card] and
// [data-cart-credit]. The account page has [data-gift-card-balance]
// and [data-credit-balance].
//
// Later on 2026-12-15 the owner gave the customer one balance,
// "credit" (e2e/one-credit.spec.mjs): one box, [data-use-credit], one
// cart row, [data-cart-credit], and one line in the account's head,
// [data-credit-balance]. Criteria 9, 10 and 11 and "No expiry 5" here
// read those.

import {
  OrderPage, expect, test, unfoldCart, uniqueEmail,
} from "./support/order.mjs";
import {
  BACK_OFFICE_MISSING, backOffice, clearSession, op, teardown,
} from "./support/staging.mjs";
import { followLink } from "./support/request-error.mjs";
import { scopeCookie } from "./support/stock.mjs";

const GROUP = "vff";
// $10 of store credit and a $25 gift card, and for the delivery a
// $100 gift card, more than the order and its fee.
const CREDIT = 1_000;
const GIFT = 2_500;
const PLENTY = 10_000;
const GIFT_BOX = "input[type=checkbox][data-use-gift-card]";
const CREDIT_BOX = "input[type=checkbox][data-use-credit]";
// A date written out: "December 31, 2026".
const WRITTEN = new RegExp("\\b(?:January|February|March|April|May|June|" +
  "July|August|September|October|November|December) \\d{1,2}, \\d{4}\\b");

// Words that name an expiry: "expires", "expired", "expiry". The gift
// card's "no expiration date" is not one of them.
const EXPIRY = /\bexpir(?:es|ed|y)\b/i;

// What a checkbox's labels say, as one line.
const labelOf = (box) => box.evaluate((el) => [...el.labels]
  .map((l) => l.textContent).join(" ").replace(/\s+/g, " ").trim());

// "$55" -> 5500.
const cents = (text) => Math.round(Number(text.replace(/[^\d.]/g, "")) * 100);

const dollars = (n) => (n % 100 ? `$${(n / 100).toFixed(2)}` : `$${n / 100}`);

// A cart row in the copy deck's form (2026-12-15, C), "Gift card −$25",
// whatever space the row's markup leaves around and between its two
// cells: a pattern is matched against the text unnormalized.
const cartRow = (label, n) => new RegExp(
  `^\\s*${label}\\s*−${
    dollars(n).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\s*$`
);

// The holder's credit: both kinds together.
const HELD = CREDIT + GIFT;

test.describe("checkout chooses a balance (#1029, step 2)", () => {
  test.skip(!backOffice().ready, BACK_OFFICE_MISSING);

  const holder = uniqueEmail("balances");
  // A second holder of the same balances, for 11 and "No expiry 5".
  // The back office's login op makes its link as the public form does,
  // three an address in 15 minutes (lib/auth.mjs LINKS_PER_WINDOW), so
  // one holder's fourth sign-in was refused as "rate" until a retry's
  // new worker brought new addresses.
  const holderToo = uniqueEmail("balances");
  const empty = uniqueEmail("nobalance");
  const rich = uniqueEmail("giftcard");
  const card = `E2E-${Date.now().toString(36).toUpperCase()}`;

  test.beforeAll(async () => {
    await op("groupCode", { key: GROUP });
    await op("customerJoin", { email: holder, key: GROUP });
    await op("customerJoin", { email: holderToo, key: GROUP });
    await op("customerJoin", { email: empty, key: GROUP });
    await op("customerJoin", { email: rich, key: GROUP });
    await op("creditGrant", { email: holder, amount: CREDIT, round: holder });
    await op("giftCardGrant", { email: holder, amount: GIFT, card });
    await op("creditGrant", {
      email: holderToo, amount: CREDIT, round: holderToo,
    });
    await op("giftCardGrant", {
      email: holderToo, amount: GIFT, card: `${card}-3`,
    });
    await op("giftCardGrant", {
      email: rich, amount: PLENTY, card: `${card}-2`,
    });
  });

  test.afterAll(() => teardown([
    () => op("creditClear", { email: holder }, { allowFail: true }),
    () => op("customerDelete", { email: holder }, { allowFail: true }),
    () => op("creditClear", { email: holderToo }, { allowFail: true }),
    () => op("customerDelete", { email: holderToo }, { allowFail: true }),
    () => op("customerDelete", { email: empty }, { allowFail: true }),
    () => op("creditClear", { email: rich }, { allowFail: true }),
    () => op("customerDelete", { email: rich }, { allowFail: true }),
  ]));

  // Signed in by a link the back office makes, onto the account page.
  const signIn = async (page, context, email) => {
    await clearSession(context);
    await followLink(page, (await op("login", { email })).url);
    await expect(page.locator("#account-app")).toBeVisible();
  };

  test("9. The order page shows a checkbox for each balance the " +
    "signed-in customer holds, unchecked, each with its amount and no " +
    "expiry date (2026-12-15: store credit never expires). A customer " +
    "with no balance sees neither. (Later on 2026-12-15: one box for " +
    "both, \"Use credit ($N)\".) (2026-12-16: checked at first.)", async ({
    page, context, browser, baseURL, stockScope,
  }) => {
    await signIn(page, context, holder);

    const order = new OrderPage(page);
    const store = page.locator(CREDIT_BOX);

    await order.open({ whole: 3 });
    await expect(store).toBeVisible();
    // Checked when it first shows (the owner's sign-off, 2026-12-16;
    // this said unchecked).
    await expect(store).toBeChecked();
    await expect(page.locator(GIFT_BOX)).toBeHidden();
    await expect.poll(() => labelOf(store))
      .toBe(`Use credit (${dollars(HELD)})`);

    // Signed in with nothing held: the form is filled from the account,
    // and neither box is there. A browser of its own, as a second
    // customer has: the first's draft and details stay in the first's.
    const own = await browser.newContext();

    await own.addCookies([scopeCookie(stockScope, baseURL)]);

    const fresh = await own.newPage();
    const theirs = new OrderPage(fresh);

    await signIn(fresh, own, empty);
    await theirs.open({ whole: 3 });
    await expect(fresh.locator("#customer-email")).toHaveValue(empty);
    await expect(fresh.locator(GIFT_BOX)).toBeHidden();
    await expect(fresh.locator(CREDIT_BOX)).toBeHidden();
    await own.close();
  });

  test("10. Checking a box redraws the cart with a row for that balance " +
    "and a lower total. Unchecking it restores them. (Later on " +
    "2026-12-15: one box and one row, \"Credit\".)",
  async ({ page, context, browser, baseURL, stockScope }) => {
    await signIn(page, context, holder);

    const order = new OrderPage(page);

    await order.open({ whole: 3 });
    await unfoldCart(order);

    const check = page.locator(CREDIT_BOX);
    const line = order.cart.locator("[data-cart-credit]");

    // Checked at first (2026-12-16), so the row is there on load:
    // unchecked, the total is the whole amount.
    await expect(line).toBeVisible();
    await check.uncheck();
    await expect(line).toBeHidden();

    const before = (await order.total.textContent()).trim();

    await check.check();
    await expect(line).toBeVisible();
    await expect(line).toHaveText(cartRow("Credit", HELD));
    await expect(order.cart.locator("[data-cart-gift-card]")).toBeHidden();
    await expect(order.total).toHaveText(dollars(cents(before) - HELD));

    await check.uncheck();
    await expect(line).toBeHidden();
    await expect(order.total).toHaveText(before);

    // A delivery and gift card money enough for it: the total goes
    // down by the products and by the fee as well.
    // A browser of its own, as a second customer has: the first's cart
    // stays in the first's, so this one holds the three birds alone.
    const own = await browser.newContext();

    await own.addCookies([scopeCookie(stockScope, baseURL)]);

    const fresh = await own.newPage();
    const theirs = new OrderPage(fresh);

    await signIn(fresh, own, rich);
    await theirs.open({ whole: 3 });
    await theirs.delivery();
    await unfoldCart(theirs);
    await expect(theirs.feeRow).toBeVisible();
    // The cart redrawn for the delivery, past the markup's placeholder.
    await expect(theirs.fee).not.toHaveText("+$0");
    // The box starts checked (2026-12-16): unchecked, the total is
    // what is owed.
    await fresh.locator(CREDIT_BOX).uncheck();
    await expect(theirs.cart.locator("[data-cart-credit]")).toBeHidden();

    const fee = cents((await theirs.fee.textContent()).trim());
    const owed = cents((await theirs.total.textContent()).trim());
    const giftLine = theirs.cart.locator("[data-cart-credit]");

    // The fee is in the total, and the gift card money takes it all.
    expect(fee).toBeGreaterThan(0);
    await fresh.locator(CREDIT_BOX).check();
    await expect(giftLine).toHaveText(cartRow("Credit", owed));
    await expect(theirs.total).toHaveText("$0");
    await own.close();
  });

  test("11. The account page shows the gift card balance and the store " +
    "credit as two lines, and neither shows an expiry date (2026-12-15: " +
    "store credit never expires). (Later on 2026-12-15: one line for " +
    "both, \"Credit: $N\".)",
  async ({ page, context }) => {
    await signIn(page, context, holderToo);

    const gift = page.locator("#account-under [data-gift-card-balance]");
    const store = page.locator("#account-app [data-credit-balance]");

    await expect(store).toBeVisible();
    await expect(gift).toBeHidden();
    // The head's one line, with no date in it.
    await expect(store).toHaveText(`Credit: ${dollars(HELD)}`);
    await expect(store).not.toHaveText(WRITTEN);
  });

  // The owner's decision of 2026-12-15, criterion 5 of
  // test/no-expiry.test.mjs: store credit never expires, like gift card
  // money. The emails and /api/me are unit tests there.
  test("No expiry 5. Nothing the customer sees names an expiry for " +
    "store credit.", async ({ page, context }) => {
    await signIn(page, context, holderToo);

    // The account head and the Membership tab (the holder is a member).
    const store = page.locator("#account-app [data-credit-balance]");

    await expect(store).toHaveText(`Credit: ${dollars(HELD)}`);
    await expect(store).not.toHaveText(WRITTEN);
    await expect(page.locator("#account-under")).not.toContainText(EXPIRY);
    await expect(page.locator("#acct-membership")).not.toContainText(EXPIRY);

    // The order page's box and the cart it redraws.
    const order = new OrderPage(page);
    const box = page.locator(CREDIT_BOX);

    await order.open({ whole: 3 });
    await unfoldCart(order);
    await expect.poll(() => labelOf(box))
      .toBe(`Use credit (${dollars(HELD)})`);
    // Checked when it first shows (2026-12-16): no click.
    await expect(box).toBeChecked();
    await expect(order.cart.locator("[data-cart-credit]")).toBeVisible();
    await expect(order.cart).not.toContainText(EXPIRY);
    expect(await labelOf(box)).not.toMatch(EXPIRY);
  });
});
