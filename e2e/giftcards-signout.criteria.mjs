// Criteria tests for "Keep the gift card code when the sign-in link
// opens in a new tab" (#1095): its fourth "Done when" box, "Signing out
// drops the kept gift card code: after a sign-out, no kept code remains
// in the browser, and the redeem page offers no card to add", one test
// for each way the box names: a sign-out, a session that ended and an
// account deletion. test/giftcards-signout.test.mjs tests storage alone
// on every commit.
//
// Held out by its name until the box is built. Turn it on by renaming
// it to giftcards-signout.spec.mjs and naming it in e2e/dispatch.json.
//
// Every answer is canned, so this runs on a local build as on staging
// and no card is issued. In each test a signed-in customer opens a
// card's link, their session goes, and then the same browser is looked
// at as a customer would: its storage, the redeem page signed out, and
// the redeem page with the next person signed in.
//
// The customer has no cart where they sign out or delete the account.
// A session that ended is known to the next page by the order draft's
// tag, the account it was saved under (#149), so that test has a cart.

import { CUSTOMER, openAccount, shown } from "./support/account-page.mjs";
import { expect, test } from "./support/order.mjs";
import { clearSession } from "./support/staging.mjs";

const REDEEM_PAGE = "/gift-cards/redeem/";
const CARD = { number: "2026-0001", balance: 2500 };
const CODE = "ABCD-EFGH-JKLM-NPQR";
const NEXT = { ...CUSTOMER, email: "qa-e2e-next@example.com",
  firstName: "Bo", lastName: "Ray" };
const CART = {
  payload: {
    customer: { email: CUSTOMER.email },
    lines: [{ sku: "NFF-CHK-EGG-LG", qty: 1 }],
    fulfilment: { method: "onfarm" }, code: "",
  },
  savedAt: 1_760_000_000_000,
};

// The storage keys, of both kinds, whose value holds the code.
const keysWithCode = (page) => page.evaluate((code) => [
  localStorage, sessionStorage,
].flatMap((store) => Object.entries(store))
  .filter((entry) => entry.join(" ").includes(code))
  .map(([key]) => key), CODE);

// The server's end of the session: the stamp goes and /api/me says so.
const endSession = async (context, state) => {
  await clearSession(context);
  state.me = { signedIn: false };
};

// A signed-in customer opens a card's link: the card is ready to add
// and its code is kept. `cart` is the account's. -> openAccount's state
const openCard = async (page, { context, baseURL }, cart = null) => {
  const state = await openAccount(page, { context, baseURL });

  await page.route("**/api/gift-cards/balance", (route) => route.fulfill({
    json: CARD,
  }));
  await page.route("**/api/account/cart", (route) => route.fulfill({
    json: { ok: true, cart, owner: "owner-ada" },
  }));
  await page.goto(`${REDEEM_PAGE}#${CODE}`);
  await expect(page.locator("[data-gift-card-number]"))
    .toHaveText(CARD.number);
  await expect(page.locator("[data-gift-code]")).toHaveValue(CODE);
  expect(await keysWithCode(page), "the code is kept to begin with")
    .not.toEqual([]);

  return state;
};

// Nothing kept, and no card offered: signed out, then with the next
// person signed in at this browser.
const expectDropped = async (page, { context, baseURL }, state) => {
  expect(await keysWithCode(page), "storage keys holding the code")
    .toEqual([]);

  await page.goto(REDEEM_PAGE);
  await page.waitForLoadState("networkidle");
  await expect(page.locator("[data-gift-check]")).toBeVisible();
  await expect(page.locator("[data-gift-card]")).toBeHidden();
  await expect(page.locator("[data-gift-signed-out]")).toBeHidden();

  state.me = { signedIn: true, customer: NEXT };
  await context.addCookies([{
    name: "nff_signed_in", value: "2", url: baseURL,
  }]);
  await page.goto(REDEEM_PAGE);
  // The field shows once the page has settled who is signed in.
  await expect(page.locator("[data-gift-code]")).toBeVisible();
  await expect(page.locator("[data-gift-code]")).toHaveValue("");
  await page.waitForLoadState("networkidle");
  await expect(page.locator("[data-gift-card]")).toBeHidden();
};

const home = (page) => page.waitForURL((url) => url.pathname === "/");

test.describe("4. Signing out drops the kept gift card code (#1095)", () => {
  test("after a sign-out, no kept code remains and the redeem page "
    + "offers no card", async ({ page, context, baseURL }) => {
    const state = await openCard(page, { context, baseURL });

    await page.route("**/api/auth/signout", async (route) => {
      await endSession(context, state);

      return route.fulfill({ json: {} });
    });
    await page.goto("/account/");
    await page.locator("#account-signout").click();
    await home(page);
    await expectDropped(page, { context, baseURL }, state);
  });

  test("after a session ended without a sign-out, no kept code remains "
    + "and the redeem page offers no card", async ({
    page, context, baseURL,
  }) => {
    const state = await openCard(page, { context, baseURL }, CART);

    // The account's cart has arrived, tagged with its account.
    await expect.poll(() => page.evaluate(() => JSON.parse(
      localStorage.getItem("nff-order-draft") || "{}"
    ).owner)).toBe("owner-ada");
    await endSession(context, state);
    await page.goto("/");
    await expectDropped(page, { context, baseURL }, state);
  });

  test("after an account deletion, no kept code remains and the redeem "
    + "page offers no card", async ({ page, context, baseURL }) => {
    const state = await openCard(page, { context, baseURL });

    await page.route("**/api/account/delete", async (route) => {
      await endSession(context, state);

      return route.fulfill({ json: { ok: true } });
    });
    await page.goto("/account/#settings");
    await shown(page);
    await page.locator("#account-delete").click();
    await page.locator("#delete-confirm-email").fill(CUSTOMER.email);
    await page.locator("#delete-confirm-form .busy-button").click();
    await home(page);
    await expectDropped(page, { context, baseURL }, state);
  });
});
