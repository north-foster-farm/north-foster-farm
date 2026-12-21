// Criteria tests for "Keep the gift card code when the sign-in link
// opens in a new tab" (#1095, part of gift cards, #1029): its first two
// "Done when" boxes, one test each, named for it. The third box, an e2e
// test of the new-tab path, is test/giftcards-new-tab.test.mjs.
//
// The new tab is a fresh page in the same browser context, as a link
// opened from a mail app is: it shares the context's cookies and
// localStorage but not the first tab's sessionStorage. The first tab
// is closed before the link is followed, so the code cannot be handed
// over by the tab the visitor left.
//
// The seam is e2e/giftcards-cards.spec.mjs's: the back office's
// giftCardIssue and giftCardDelete, the redeem page's
// [data-gift-card-number], [data-gift-card-balance], [data-gift-add]
// and [data-gift-result], the sign-in form's #login-email,
// #login-submit and #login-sent, the email "Your secure sign-in link
// to North Foster Farm", and /api/me's `giftCard` in cents.
// A code is compared without regard to case, hyphens or spaces.

import { expect, test, uniqueEmail } from "./support/order.mjs";
import { followLink } from "./support/request-error.mjs";
import {
  BACK_OFFICE_MISSING, backOffice, clearMail, clearSession, linkIn, mailTo,
  op, teardown, waitForMail,
} from "./support/staging.mjs";

// No retries: a code is spent once, and an emailed link used once.
test.describe.configure({ retries: 0 });

const SIGN_IN = "Your secure sign-in link to North Foster Farm";
const REDEEM_PAGE = "/gift-cards/redeem/";
// The sign-in link's path, which linkIn finds among the email's links.
const VERIFY = "/api/auth/verify?token=";

const normal = (code) => String(code).replace(/[\s-]/g, "").toUpperCase();

// Whether `text` holds the code, in any case, with or without its
// hyphens, plain or percent-encoded.
const holdsCode = (text, code) => {
  const flat = (s) => normal(s).replace(/%20|%2D/gi, "");
  let decoded = String(text);

  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // A malformed escape: the text as it came.
  }

  return [text, decoded].some((s) => flat(s).includes(normal(code)));
};

// The account's gift card balance in cents, as /api/me reports it.
const giftCardOf = async (page) => {
  const res = await page.request.get("/api/me");

  return (await res.json()).giftCard || 0;
};

// A signed-out visitor follows the card's link and asks for a sign-in
// link on the redeem page. -> the emailed sign-in link.
const askToSignIn = async (page, { card, email }) => {
  await page.goto(`${REDEEM_PAGE}#${card.code}`);
  await expect(page.locator("[data-gift-card-number]"))
    .toContainText(card.number);

  const field = page.locator("#login-email");

  await expect(field).toBeVisible();
  // The sign-in script must be wired before the submit.
  await page.waitForLoadState("load");

  const asked = new Date();

  await field.fill(email);
  await page.locator("#login-submit").click();
  await expect(page.locator("#login-sent")).toBeVisible();

  const mail = await waitForMail({ to: email, subject: SIGN_IN, since: asked });
  const link = linkIn(mail, { test: (href) => href.includes(VERIFY) });

  expect(link, "the sign-in link").toBeTruthy();

  return link;
};

// The first tab is closed, as a visitor who switched to the mail app
// may have, and the sign-in link opens in a new one. -> the new tab.
const openInNewTab = async (page, context, link) => {
  await page.close();

  const tab = await context.newPage();

  await followLink(tab, link);
  await expect(tab).toHaveURL(/\/gift-cards\/redeem\/?(?:[?#]|$)/);

  return tab;
};

// Every request the context sends, from every tab: its URL and the
// Referer it carries, which a server's access log records.
const recordRequests = (context) => {
  const seen = [];

  context.on("request", (request) => {
    seen.push({
      url: request.url(),
      referer: request.headers().referer || "",
    });
  });

  return seen;
};

test.describe("gift card code kept across a new tab (#1095)", () => {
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

  test("1. A signed-out visitor who follows a card's link and signs in "
    + "from the emailed link in a new tab sees the card ready to add, "
    + "with no code to type", async ({ page, context }) => {
    const card = await seed(2500);
    const email = customer("gift-new-tab");

    await clearSession(context);

    const link = await askToSignIn(page, { card, email });
    const tab = await openInNewTab(page, context, link);

    // The card, shown without a click.
    await expect(tab.locator("[data-gift-card-number]"))
      .toContainText(card.number);
    // Ready to add: one press adds it, with nothing typed.
    await expect(tab.locator("[data-gift-add]")).toBeVisible();
    await tab.locator("[data-gift-add]").click();
    await expect(tab.locator("[data-gift-result]")).toBeVisible();
    await expect.poll(() => giftCardOf(tab)).toBe(2500);
  });

  test("2. The code never appears in a request URL, a server log or an "
    + "email on the new-tab path", async ({ page, context }) => {
    const started = new Date();
    const card = await seed(3500);
    const email = customer("gift-new-tab-quiet");

    await clearSession(context);

    const requests = recordRequests(context);
    const link = await askToSignIn(page, { card, email });

    expect(holdsCode(link, card.code), "the sign-in link holds no code")
      .toBe(false);

    const tab = await openInNewTab(page, context, link);

    await expect(tab.locator("[data-gift-card-number]"))
      .toContainText(card.number);
    await tab.locator("[data-gift-add]").click();
    await expect(tab.locator("[data-gift-result]")).toBeVisible();
    // The redeem page's own address keeps no code either.
    expect(holdsCode(tab.url(), card.code), "the address bar").toBe(false);

    // Request URLs and Referers: what the site's access log records.
    expect(requests.length, "requests were recorded").toBeGreaterThan(0);
    expect(requests.filter(({ url, referer }) => holdsCode(url, card.code)
      || holdsCode(referer, card.code)), "requests holding the code")
      .toEqual([]);

    // Every email to the visitor: the sign-in link's and any after it.
    const mail = await mailTo(email, started);

    expect(mail.length, "the sign-in email was sent").toBeGreaterThan(0);
    expect(mail.filter((m) => [m.subject, m.html, m.text]
      .some((part) => part && holdsCode(part, card.code)))
      .map((m) => m.subject), "emails holding the code").toEqual([]);
  });
});
