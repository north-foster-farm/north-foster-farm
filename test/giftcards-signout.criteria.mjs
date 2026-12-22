// Criteria tests for "Keep the gift card code when the sign-in link
// opens in a new tab" (#1095): its fourth "Done when" box, "Signing out
// drops the kept gift card code: after a sign-out, no kept code remains
// in the browser, and the redeem page offers no card to add", with a
// session that ended dropping it too. What storage holds is tested
// here, on every commit. The redeem page itself, and an account
// deletion, need a browser: e2e/giftcards-signout.spec.mjs.
//
// Held out by its name until the box is built. Run it now with
//   node --import ./test/setup.mjs --test test/giftcards-signout.criteria.mjs
// and turn it on by renaming it to giftcards-signout.test.mjs.
//
// A session that ended is known to the next page by the order draft's
// tag, the account it was saved under (#149), so those tests leave a
// tagged cart. Without one, that page cannot tell the last customer
// from a visitor waiting on a sign-in link, whose code the first box
// keeps. A sign-out needs no cart: it is tested with and without one.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { keepCode, keptCode } from "../assets/scripts/gift-cards/kept.mjs";
import { pullCart, wireCartSync } from "../assets/scripts/session/cart-sync.js";
import { signOut } from "../assets/scripts/session/session.js";

const CODE = "ABCD-EFGH-JKLM-NPQR";
const STAMP = "nff_signed_in=1760000000";
const CART = {
  key: "k1", savedAt: 1_760_000_000_000, owner: "owner-ada",
  payload: {
    customer: { firstName: "Ada", email: "ada@example.com" },
    lines: [{ sku: "NFF-CHK-EGG-LG", qty: 2 }],
    fulfilment: { method: "onfarm" },
  },
};

const storage = () => {
  const items = new Map();

  return {
    items,
    getItem: (k) => (items.has(k) ? items.get(k) : null),
    setItem: (k, v) => items.set(k, String(v)),
    removeItem: (k) => items.delete(k),
  };
};

const hold = () => ({
  storage: () => window.localStorage, now: Date.now(), minutes: 15,
});

// A browser whose customer followed a card's link, so the code is kept.
// `cookie` is the page's, `cart` the order draft, and `status` what
// every request is answered with.
const browser = ({ cookie = "", cart = null, status = 200 } = {}) => {
  globalThis.window = {
    localStorage: storage(), crypto: globalThis.crypto,
    addEventListener: () => {}, dispatchEvent: () => true,
  };
  globalThis.localStorage = window.localStorage;
  globalThis.sessionStorage = storage();
  globalThis.location = { href: "https://example.test/account/" };
  globalThis.document = {
    cookie, getElementById: () => null, querySelectorAll: () => [],
    dispatchEvent: () => true,
  };
  globalThis.fetch = async () => ({
    status, ok: status < 300, json: async () => ({}),
  });
  if (cart) {
    window.localStorage.setItem("nff-order-draft", JSON.stringify(cart));
  }
  keepCode(hold(), CODE);
  assert.equal(keptCode(hold()), CODE, "the code is kept to begin with");
};

// No key of either storage holds the code, and the redeem page, which
// asks the holder, has none to offer.
const assertDropped = () => {
  const left = [window.localStorage, sessionStorage]
    .flatMap(({ items }) => [...items])
    .filter((entry) => entry.join(" ").includes(CODE))
    .map(([key]) => key);

  assert.deepEqual(left, [], "no key in storage holds the code");
  assert.equal(keptCode(hold()), "", "the redeem page has no code");
};

const realFetch = globalThis.fetch;

describe("4. Signing out drops the kept gift card code (#1095)", () => {
  afterEach(() => {
    for (const name of ["window", "localStorage", "sessionStorage",
      "location", "document"]) {
      delete globalThis[name];
    }
    globalThis.fetch = realFetch;
  });

  it("after a sign-out, with no cart in the browser", async () => {
    browser({ cookie: STAMP });
    await signOut();
    assert.equal(location.href, "/", "signed out");
    assertDropped();
  });

  it("after a sign-out, with a cart in the browser", async () => {
    browser({ cookie: STAMP, cart: CART });
    await signOut();
    assert.equal(location.href, "/", "signed out");
    assertDropped();
  });

  it("on the next page after the session ended", () => {
    browser({ cart: CART });
    wireCartSync();
    assertDropped();
  });

  it("when the server says the session ended", async () => {
    browser({ cookie: STAMP, cart: CART, status: 401 });
    await pullCart();
    assertDropped();
  });
});
