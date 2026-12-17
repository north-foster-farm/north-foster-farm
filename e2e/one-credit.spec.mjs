// Criteria tests for one named balance, "credit" (James, 2026-12-15),
// the side a browser proves: the account page's one line (criterion
// 2), the order page's one box and the request it sends (3), the
// account's order view (7), adding a card (8) and the deletion dialog
// (9). One test per criterion, named for it. The rest are
// test/one-credit.test.mjs.
//
// Written before the implementation, by a different agent. What each
// test expects is the contract.
//
// Runs where the back office answers (E2E_STAGING_TOKEN), with its ops
// as they are: creditGrant and giftCardGrant put each kind on an
// account, giftCardIssue makes a card to add, creditClear takes both
// away. The seam beyond the criteria's words: the one box keeps
// [data-use-credit], the cart's one row [data-cart-credit], and the
// account head's one line [data-credit-balance]. Every customer string
// here that the criteria do not give is a draft for James.

import {
  OrderPage, expect, test, unfoldCart, uniqueEmail,
} from "./support/order.mjs";
import { followLink } from "./support/request-error.mjs";
import {
  BACK_OFFICE_MISSING, backOffice, clearSession, op, teardown,
} from "./support/staging.mjs";

// No retries: a card is added once and an order spends its credit.
test.describe.configure({ retries: 0 });

const GROUP = "vff";
// $45 of store credit and $50 of gift card money: $95 of credit.
const STORE = 4_500;
const GIFT = 5_000;
const BOX = "input[type=checkbox][data-use-credit]";
const BOXES = "[data-balances] input[type=checkbox]:visible";

// 9500 -> "$95", 950 -> "$9.50", and back.
const money = (n) => `$${n % 100 ? (n / 100).toFixed(2) : n / 100}`;
const cents = (text) => Math.round(100 * Number(text.replace(/[$,\s]/g, "")));

// What the box's label reads.
const labelOf = (box) => box.evaluate((el) =>
  el.labels[0].textContent.trim().replace(/\s+/g, " "));

// The row of a <dl> whose term is `term`.
const rowOf = (list, term) => list.locator("div").filter({
  has: list.page().locator("dt", { hasText: new RegExp(`^${term}$`) }),
});

test.describe("one balance, called credit (2026-12-15)", () => {
  test.skip(!backOffice().ready, BACK_OFFICE_MISSING);

  const tag = Date.now().toString(36).toUpperCase();
  const both = uniqueEmail("credit-both");
  const giftOnly = uniqueEmail("credit-gift");
  const storeOnly = uniqueEmail("credit-store");
  const none = uniqueEmail("credit-none");
  const payer = uniqueEmail("credit-payer");
  const adder = uniqueEmail("credit-adder");
  const blind = uniqueEmail("credit-blind");
  const everyone = [both, giftOnly, storeOnly, none, payer, adder, blind];
  const cards = [];
  let orderId;

  test.beforeAll(async () => {
    await op("groupCode", { key: GROUP });
    await op("customerJoin", { email: none, key: GROUP });
    for (const email of [both, storeOnly, payer, adder, blind]) {
      await op("creditGrant", { email, amount: STORE, round: email });
    }
    for (const [i, email] of [both, giftOnly, payer].entries()) {
      await op("giftCardGrant", {
        email, amount: GIFT, card: `E2E-${tag}-${i}`,
      });
    }
  });

  test.afterAll(() => teardown([
    () => (orderId ? op("orderDelete", { id: orderId },
      { allowFail: true }) : null),
    ...cards.map((number) => () => op("giftCardDelete", { number },
      { allowFail: true })),
    ...everyone.flatMap((email) => [
      () => op("creditClear", { email }, { allowFail: true }),
      () => op("customerDelete", { email }, { allowFail: true }),
    ]),
  ]));

  // Signed in as `email` by the back office's link, which lands on the
  // account page.
  const signIn = async (page, context, email) => {
    const { url } = await op("login", { email });

    await clearSession(context);
    await followLink(page, url);
    await expect(page).toHaveURL(/\/account\/?/);
  };

  // The order page with three birds, a pick-up time and a name.
  const ready = async (page) => {
    const order = new OrderPage(page);

    await order.open({ whole: 3 });
    await order.firstDate("onfarm");
    await order.contact({ first: "Credit" });
    await unfoldCart(order);

    return order;
  };

  // Presses Place your order and holds the request: -> its `use`. The
  // server never sees it, so nothing is charged or spent.
  const sentUse = async (page, order) => {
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

    return body.use;
  };

  test("2. The account page shows one line", async ({ page, context }) => {
    await signIn(page, context, both);

    const head = page.locator("#account-app .account-head");
    const line = page.locator("#account-app [data-credit-balance]");

    await expect(line).toHaveText(`Credit: ${money(STORE + GIFT)}`);
    await expect(page.locator("#account-under [data-gift-card-balance]"))
      .toBeHidden();
    await expect(head).not.toContainText(/store credit|gift card/i,
      { useInnerText: true });

    // A member with nothing of either kind: no balance line at all.
    await signIn(page, context, none);
    await expect(line).toBeHidden();
    await expect(head).not.toContainText("Credit", { useInnerText: true });
  });

  test("3. Checkout has one choice", async ({ page, context }) => {
    await signIn(page, context, both);

    const order = await ready(page);
    const box = page.locator(BOX);
    const row = order.cart.locator("[data-cart-credit]");

    await expect(page.locator(BOXES)).toHaveCount(1);
    // Checked when it first shows (the owner's sign-off, 2026-12-16;
    // it was unchecked), so the credit is off the total already.
    await expect(box).toBeChecked();
    await expect.poll(() => labelOf(box))
      .toBe(`Use credit (${money(STORE + GIFT)})`);
    await expect(row).toBeVisible();
    await expect(order.total).toHaveText("$0");

    // Unchecked: no row, the whole amount owed, and neither asked for.
    await box.uncheck();
    await expect(row).toBeHidden();

    const owed = cents((await order.total.textContent()).trim());

    expect(owed, "the credit covers the birds").toBeLessThanOrEqual(
      STORE + GIFT);
    await order.openCard();
    await order.card();
    expect(await sentUse(page, order)).toEqual({
      credit: false, giftCard: false,
    });

    // Checked again: one row, "Credit", and both kinds asked for.
    await box.check();
    await expect(row).toHaveText(
      new RegExp(`^\\s*Credit\\s*−\\${money(owed)}\\s*$`));
    await expect(order.cart).not.toContainText(/store credit|gift card/i,
      { useInnerText: true });
    await expect(order.total).toHaveText("$0");
    expect(await sentUse(page, order)).toEqual({
      credit: true, giftCard: true,
    });

    // No credit, no box.
    await signIn(page, context, none);
    await ready(page);
    await expect(page.locator(BOXES)).toHaveCount(0);
  });

  test("7. The customer's order email and the account's order view show " +
    "one \"Credit\" line", async ({ page, context }) => {
    await signIn(page, context, payer);

    const order = await ready(page);
    const credit = order.cart.locator("[data-cart-credit]");

    // The box is checked when it first shows (2026-12-16), so the
    // credit's row already says what it takes: all of the birds.
    await expect(page.locator(BOX)).toBeChecked();
    await expect(credit).toBeVisible();
    await expect(order.total).toHaveText("$0");

    const owed = cents((await credit.textContent())
      .match(/\$[\d,.]+/)[0]);

    const { status, body } = await order.pay();

    expect(status, JSON.stringify(body)).toBe(200);
    orderId = body.orderId;

    // Both kinds paid, and the account's view of it names one.
    await page.goto("/account/");

    const totals = page.locator("#orders-list [data-out='totals']").first();

    await expect(rowOf(totals, "Credit"))
      .toHaveText(new RegExp(`^\\s*Credit\\s*−\\${money(owed)}\\s*$`));
    await expect(rowOf(totals, "Paid with").locator("dd")).toHaveText("Credit");
    await expect(totals).not.toContainText(/store credit|gift card/i);
  });

  test("8. Adding a gift card adds to credit", async ({ page, context }) => {
    // Signs `email` in, adds a new card, and -> the card and the
    // page's answer. `blind` makes the account's total unreadable
    // once the page has loaded.
    const add = async (email, blind = false) => {
      const card = await op("giftCardIssue", { amount: GIFT });

      cards.push(card.number);
      await signIn(page, context, email);
      if (blind) {
        await page.route("**/api/me", (route) => route.fulfill({
          status: 500, json: { error: "unavailable" } }));
      }

      const panel = page.locator("[data-gift-cards]");

      await panel.locator("[data-gift-code]").fill(card.code);
      await panel.locator("[data-gift-add]").click();

      return { card, panel, said: panel.locator("[data-gift-result]") };
    };
    const { card, panel, said } = await add(adder);

    await expect(said).toHaveText(
      `We added ${money(GIFT)} from gift card No. ${card.number}. Your ` +
      `credit is now ${money(STORE + GIFT)}.`);
    await expect(page.locator("#account-app [data-credit-balance]"))
      .toHaveText(`Credit: ${money(STORE + GIFT)}`);
    await expect(panel).not.toContainText(/gift card balance/i,
      { useInnerText: true });

    // When the page can't read the account's total, it says what was
    // added and gives no total.
    const unread = await add(blind, true);

    await expect(unread.said).toContainText(`We added ${money(GIFT)} from ` +
      `gift card No. ${unread.card.number}.`);
    await expect(unread.said).not.toContainText(/is now/);
    expect((await unread.said.textContent()).match(/\$/g), "one amount")
      .toHaveLength(1);
    await page.unroute("**/api/me");
  });

  test("9. Deleting an account says what happens to the credit",
    async ({ page, context }) => {
      const GOES = `We'll email you a gift card for ${money(GIFT)} of your ` +
        "credit.";
      const OTHER = `The other ${money(STORE)} will be deleted with your ` +
        "account.";
      const ALONE = `${money(STORE)} of your credit will be deleted with ` +
        "your account.";
      const ALL = [GOES, OTHER, ALONE];
      // [who, the sentences the dialog says in order, those it does
      // not].
      const cases = [
        [both, [GOES, OTHER], [ALONE]],
        [giftOnly, [GOES], [OTHER, ALONE]],
        [storeOnly, [ALONE], [GOES, OTHER]],
        [none, [], ALL],
      ];

      for (const [email, says, not] of cases) {
        await signIn(page, context, email);
        await page.goto("/account/#settings");
        await page.locator("#account-delete").click();

        const dialog = page.locator("#delete-dialog");

        await expect(dialog).toBeVisible();
        for (const line of says) await expect(dialog).toContainText(line);
        for (const line of not) await expect(dialog).not.toContainText(line);

        const said = await dialog.textContent();
        const at = says.map((line) => said.indexOf(line));

        expect(at, "the gift card sentence first").toEqual(
          [...at].sort((a, b) => a - b));
        await expect(dialog).not.toContainText(
          /store credit|gift card balance|your balance|balances/i);
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
      }
    });
});
