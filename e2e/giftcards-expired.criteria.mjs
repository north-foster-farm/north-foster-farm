// Criteria tests for "Gift cards: drop an expired kept code on every
// page, not only the redeem page" (#1167): its first two "Done when"
// boxes, one test each, named for it. The third box, the docs, is
// test/giftcards-expired.criteria.mjs.
//
// Held out by its name until the change is built. Turn it on by
// renaming it to giftcards-expired.spec.mjs and naming it in
// e2e/dispatch.json.
//
// The redeem page itself keeps the code, from a card's link, and then
// the browser's clock moves on, so nothing here knows how the hold is
// stored. Every answer is canned, so this runs on a local build as on
// staging and no card is issued.
//
// "Any page" is read as a sample: the home, about, news, order, contact
// and sign-in pages signed out, and the home, about, order and account
// pages signed in, since a page's scripts take a different path for
// each. The redeem page is left out of the first test: it drops a
// stale code already.

import { openAccount } from "./support/account-page.mjs";
import { expect, test } from "./support/order.mjs";
import { clearSession } from "./support/staging.mjs";

const REDEEM_PAGE = "/gift-cards/redeem/";
const CARD = { number: "2026-0001", balance: 2500 };
const CODE = "ABCD-EFGH-JKLM-NPQR";
const MINUTE = 60_000;
// The issue's 15 minutes, a minute to either side.
const EXPIRED = 16 * MINUTE;
const IN_TIME = 14 * MINUTE;

const SIGNED_OUT = ["/", "/about/", "/news/", "/order/", "/contact/",
  "/login/"];
const SIGNED_IN = ["/", "/about/", "/order/", "/account/"];

// The keys of localStorage and sessionStorage whose value holds the
// code.
const keysWithCode = (page) => page.evaluate((code) => {
  const entries = [localStorage, sessionStorage]
    .flatMap((store) => Object.entries(store));

  return entries.filter(([, value]) => String(value).includes(code))
    .map(([key]) => key);
}, CODE);

// A browser with canned answers, signed in or out. -> a clock whose
// `pass` moves the browser's time on, for the next page and this one.
const openBrowser = async (page, { context, baseURL }, signedIn) => {
  await openAccount(page, { context, baseURL },
    signedIn ? {} : { me: { signedIn: false } });
  if (!signedIn) await clearSession(context);
  await page.route("**/api/gift-cards/balance", (route) => route.fulfill({
    json: CARD,
  }));

  let now = Date.now();

  await page.clock.setFixedTime(now);

  return {
    pass: (ms) => {
      now += ms;

      return page.clock.setFixedTime(now);
    },
  };
};

// The visitor follows a card's link: the card shows and its code is
// kept, as of the browser's time.
const followCardLink = async (page) => {
  await page.goto(`${REDEEM_PAGE}#${CODE}`);
  await expect(page.locator("[data-gift-card-number]"))
    .toHaveText(CARD.number);
  expect(await keysWithCode(page), "the code is kept to begin with")
    .not.toEqual([]);
};

// Each page in turn, with a code kept afresh and then expired.
const expectDroppedOn = async (page, clock, paths) => {
  for (const path of paths) {
    await followCardLink(page);
    await clock.pass(EXPIRED);
    await page.goto(path);
    await expect.poll(() => keysWithCode(page),
      `storage keys holding the code after ${path} loads`).toEqual([]);
  }
};

test.describe("an expired gift card code on every page (#1167)", () => {
  test("1. A code kept more than 15 minutes ago is gone from the "
    + "browser's storage after any page of the site loads, not only the "
    + "redeem page", async ({ page, context, baseURL }) => {
    await test.step("signed out", async () => {
      const clock = await openBrowser(page, { context, baseURL }, false);

      await expectDroppedOn(page, clock, SIGNED_OUT);
    });

    await test.step("signed in", async () => {
      const clock = await openBrowser(page, { context, baseURL }, true);

      await expectDroppedOn(page, clock, SIGNED_IN);
    });
  });

  test("2. A code kept less than 15 minutes ago is still there after "
    + "another page loads, and the redeem page still offers its card",
  async ({ page, context, baseURL }) => {
    const clock = await openBrowser(page, { context, baseURL }, false);

    await followCardLink(page);
    await clock.pass(IN_TIME);
    for (const path of SIGNED_OUT) {
      await page.goto(path);
      expect(await keysWithCode(page),
        `storage keys holding the code after ${path} loads`)
        .not.toEqual([]);
    }

    // No code in the address: the card comes from the kept one.
    await page.goto(REDEEM_PAGE);
    await expect(page.locator("[data-gift-card]")).toBeVisible();
    await expect(page.locator("[data-gift-card-number]"))
      .toHaveText(CARD.number);
    await expect(page.locator("[data-gift-signed-out]")).toBeVisible();
  });
});
