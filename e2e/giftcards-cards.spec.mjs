// Criteria tests for gift cards, step 3 (docs/gift-cards.md, "Build
// order", step 3, and #1029, Gift cards and one account balance beside
// farm credit): the redeem page and the account page's add field, criteria
// 14 and 15, one test each, named for it. The rest are
// test/giftcards-cards.criteria.mjs. Held out of every run by its name
// until the feature lands: renamed to giftcards-cards.spec.mjs, it runs.
//
// The back office (POST /api/staging/e2e, lib/e2e.mjs) gains two ops,
// part of this contract, shaped as passIssue and passDelete are:
// - giftCardIssue { amount } issues an active card of `amount` cents,
//   as `bin/nff giftcards issue --no-send` does, with the suite as its
//   buyer. -> { number, code }, the plain code as a customer sees it
//   (XXXX-XXXX-XXXX-XXXX), which nothing else returns.
// - giftCardDelete { number } removes the card and its code record,
//   used or not, when the run is done. -> { removed: true }.
// The account's gift card balance goes with its ledger (creditClear).
//
// The seam, what the tests rely on beyond the design's words:
// - /gift-cards/redeem/#<code> shows the card at load, with no click:
//   its number in [data-gift-card-number], its balance in
//   [data-gift-card-balance], in dollars ("$25" or "$25.00").
// - a signed-out visitor is shown the site's sign-in form, the one on
//   /login/ (#login-email, #login-submit, then #login-sent), at load,
//   on the page or at /login/. Its link brings them back to
//   /gift-cards/redeem/.
// - the sign-in link is the email "Your secure sign-in link to North
//   Foster Farm", read from the outbox.
// - the account's gift card balance is /api/me's `giftCard`, in cents.
// - the account page's field and button are [data-gift-code] and
//   [data-gift-add] inside [data-gift-cards], and the balance after
//   adding is [data-gift-card-balance] there.
// A code is compared without regard to case, hyphens or spaces.

import { expect, test, uniqueEmail } from "./support/order.mjs";
import { followLink } from "./support/request-error.mjs";
import {
  BACK_OFFICE_MISSING, backOffice, clearMail, clearSession, linkIn, op,
  teardown, waitForMail,
} from "./support/staging.mjs";

// No retries: a code is spent once, and an emailed link used once.
test.describe.configure({ retries: 0 });

const SIGN_IN = "Your secure sign-in link to North Foster Farm";
// The account's one balance is "credit" (2026-12-15,
// e2e/one-credit.spec.mjs; this said "Your gift card balance").
const NO_EXPIRY = "Your credit has no expiration date and carries no fees.";
const REDEEM_PAGE = "/gift-cards/redeem/";

const normal = (code) => String(code).replace(/[\s-]/g, "").toUpperCase();

// `$25` or `$25.00`, and no more digits after it.
const dollars = (cents) => new RegExp(`\\$${cents / 100}(?:\\.00)?(?![0-9])`);

// The account's gift card balance in cents, as /api/me reports it.
const giftCardOf = async (page) => {
  const res = await page.request.get("/api/me");

  return (await res.json()).giftCard || 0;
};

// Whether any query string on the page, or the page's own, holds the
// code.
const codeInQueries = (page, code) => page.evaluate((raw) => {
  const holds = (href) => {
    const search = new URL(href, location.href).search;

    return search.replace(/[\s-]|%20|%2D/gi, "").toUpperCase().includes(raw);
  };

  return holds(location.href) || [...document.querySelectorAll("a[href]")]
    .some((a) => holds(a.getAttribute("href")));
}, normal(code));

test.describe("gift cards, step 3 (#1029)", () => {
  test.skip(!backOffice().ready, BACK_OFFICE_MISSING);

  const numbers = [];
  const emails = [];
  let since;

  test.beforeAll(() => {
    since = new Date();
  });

  test.afterAll(() => teardown([
    ...numbers.map((number) => () => op("giftCardDelete", { number },
      { allowFail: true })),
    ...emails.flatMap((email) => [
      () => op("creditClear", { email }, { allowFail: true }),
      () => op("customerDelete", { email }, { allowFail: true }),
      () => clearMail({ to: email, since }),
    ]),
  ]));

  const seed = async (amount) => {
    const card = await op("giftCardIssue", { amount });

    numbers.push(card.number);

    return card;
  };

  const customer = (tag) => {
    const email = uniqueEmail(tag);

    emails.push(email);

    return email;
  };

  test("14. The redeem page adds a card for a signed-in customer, and "
    + "takes a signed-out one through sign-in and back with the code kept",
  async ({ page, context }) => {
    // Signed in.
    const first = await seed(2500);
    const member = customer("gift-redeem-in");

    await clearSession(context);
    await followLink(page, (await op("login", { email: member })).url);
    await expect(page).toHaveURL(/\/account\/?/);
    await page.goto(`${REDEEM_PAGE}#${first.code}`);
    await expect(page.locator("[data-gift-card-number]"))
      .toContainText(first.number);
    await expect(page.locator("[data-gift-card-balance]"))
      .toHaveText(dollars(2500));
    await page.locator("[data-gift-add]").click();
    await expect(page.locator("[data-gift-result]")).toBeVisible();
    await expect.poll(() => giftCardOf(page)).toBe(2500);

    // Signed out: asked for an email address, then back with the code.
    const second = await seed(3500);
    const visitor = customer("gift-redeem-out");

    await clearSession(context);
    // A new load, as following the card's link is: from the redeem page
    // itself, a link that differs only after the # would not load it.
    await page.goto("about:blank");
    await page.goto(`${REDEEM_PAGE}#${second.code}`);
    await expect(page.locator("[data-gift-card-number]"))
      .toContainText(second.number);

    const field = page.locator("#login-email");

    await expect(field).toBeVisible();
    expect(await codeInQueries(page, second.code), "no code in a query")
      .toBe(false);
    // The sign-in script must be wired before the submit.
    await page.waitForLoadState("load");

    const asked = new Date();

    await field.fill(visitor);
    await page.locator("#login-submit").click();
    await expect(page.locator("#login-sent")).toBeVisible();

    const mail = await waitForMail({
      to: visitor, subject: SIGN_IN, since: asked,
    });
    const link = linkIn(mail, /\/api\/auth\/verify\?token=/);

    expect(link, "the sign-in link").toBeTruthy();
    expect(normal(link).includes(normal(second.code)),
      "the sign-in link holds no code").toBe(false);

    await followLink(page, link);
    await expect(page).toHaveURL(/\/gift-cards\/redeem\/?(?:[?#]|$)/);
    await expect.poll(async () => normal(await page
      .locator("[data-gift-code]").inputValue()))
      .toBe(normal(second.code));
    expect(await codeInQueries(page, second.code), "no code in a query")
      .toBe(false);

    await page.locator("[data-gift-add]").click();
    await expect(page.locator("[data-gift-result]")).toBeVisible();
    await expect.poll(() => giftCardOf(page)).toBe(3500);
  });

  test("15. The account page's add field adds a card and shows the new "
    + "balance", async ({ page, context }) => {
    const card = await seed(4500);
    const email = customer("gift-account");

    await clearSession(context);
    await followLink(page, (await op("login", { email })).url);
    await expect(page).toHaveURL(/\/account\/?/);

    const panel = page.locator("[data-gift-cards]");

    await panel.locator("[data-gift-code]").fill(card.code);
    await panel.locator("[data-gift-add]").click();
    // The new balance is the account's credit (2026-12-15: this read
    // the panel's gift card balance).
    await expect(panel.locator("[data-gift-result]"))
      .toContainText("Your credit is now $45.");
    await expect.poll(() => giftCardOf(page)).toBe(4500);

    // The account's head, on Sign out's line, in the deck's form (its
    // section D, call G), and the no-expiry words (call H) in the
    // tooltip of the info button beside it, no longer a line of their
    // own (the owner's sign-off, 2026-12-16).
    await page.goto("/account/");
    await expect(page.locator("#account-under"))
      .toContainText("Credit: $45");
    await expect(page.getByText(NO_EXPIRY, { exact: true })).toBeHidden();
    await page.locator("#account-credit-info")
      .getByRole("button", { name: "About your credit" }).focus();
    await expect(page.locator(".tooltip-perk:visible"))
      .toHaveText(NO_EXPIRY);
  });
});
