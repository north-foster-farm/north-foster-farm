// Criteria tests for the wallet that never answers, written before the
// fix, one per criterion and each named for it. Written as
// pay-wallets-hang.criteria.mjs and turned on by the rename to
// pay-wallets-hang.test.mjs. The implementer's own tests follow them
// in a block of their own, and changed three waits and no
// expectation: tests 1, 2 and 7 let the wallets' grace pass in a turn
// of its own.
//
// On production a wallet never answered on one customer's Safari. The
// card form and the Venmo button were attached, yet the section stayed
// "loading": at 10 s the card form's skeleton said it couldn't load
// over a loaded card form, and at 20 s the backstop (Loader.timedOut)
// set the section "unavailable" and sent `payment.unavailable`, an
// alert.
//
// The section is driven whole, as the page runs it: `new Payment(root,
// form)` and start(), with its real Card, Wallets, Venmo and Loader.
// Around it stand stand-ins for Square's payments object and its card
// and wallets (shaped as test/pay-card.test.mjs and
// test/pay-wallets.test.mjs shape theirs), for PayPal's Buttons (as in
// test/pay-venmo.test.mjs), for the document, whose head loads or fails
// each script, and for window.nffReport, which catches what report.js
// sends. The config is our own /api/checkout/config's, as
// test/pay-loader.test.mjs gives it. Time is node:test's fake clock,
// moved by the test. A part "that has not answered" waits on a gate()
// the test opens later, or never.
//
// Seams: none new. The tests read what the page reads: the section's
// data-pay-state on [data-pay], the card panel's data-load on
// #pay-card-panel (data-load "failed" shows "We couldn't load the card
// form."), the wallets' buttons' hidden, the form's paymentReady() (the
// checkout port's ready()), and the reports and crumbs. The one
// assumption is that Wallets keeps its constructor and attach(payments)
// for test 6, which drives it alone. pageOf(), opened() and walletsOf()
// are the places the section is built, so the implementer may fit them
// to the fix. The expectations stay as written.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

const ORDER = new URL("../assets/scripts/order/", import.meta.url);

// Imported in each test, as the other pay tests do.
const loadPayment = async () => (await import(
  new URL("pay.js", ORDER))).Payment;
const loadWallets = async () => (await import(
  new URL("pay/wallets.js", ORDER))).Wallets;

// The three wallets, by the method names pay/wallets.js uses, and the
// selector of each one's button.
const WALLETS = [
  ["applepay", "[data-apple-pay]"],
  ["googlepay", "[data-google-pay]"],
  ["cashapp", "[data-cash-app-pay]"],
];

const PAYLOAD = { order: "the form's payload" };
const BACKSTOP_MS = 20_000;
const SKELETON_MS = 10_000;
// The wallets get this long to land beside the card (order/pay.js,
// WALLET_GRACE_MS). After it the section goes on without them.
const GRACE_MS = 3_000;

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await flush();
};

const advance = async (ms) => {
  mock.timers.tick(ms);
  await settle();
};

// A promise the test settles when it says, or never.
const gate = () => {
  const g = {};

  g.promise = new Promise((resolve) => { g.open = resolve; });

  return g;
};

// The least of an element the parts and the skeleton touch. Every
// value its data-load takes is kept in `loads`, so a "failed" that
// came and went is still seen.
const element = (name) => {
  const loads = [];
  const dataset = new Proxy({}, {
    set(target, key, value) {
      if (key === "load") loads.push(value);
      target[key] = value;

      return true;
    },
    deleteProperty(target, key) {
      if (key === "load") loads.push(undefined);
      delete target[key];

      return true;
    },
  });

  return {
    name,
    nodeType: 1,
    hidden: true,
    inert: false,
    textContent: "",
    dataset,
    loads,
    listeners: [],
    classList: { toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    scrollIntoView() {},
    addEventListener(type, fn) { this.listeners.push({ type, fn }); },
  };
};

// The payment section as layouts/partials/order/payment.html serves
// it, every element found from the root or from any other.
const SELECTORS = [
  "[data-error-for='payment']", "[data-pay]", "[data-card-choose]",
  "[data-wallets]", "#pay-card-panel", "[data-card]", "[data-apple-pay]",
  "[data-google-pay]", "[data-cash-app-pay]", "[data-venmo-cell]",
  "[data-venmo]", "[data-venmo-soon]",
];

const domOf = () => {
  const found = Object.fromEntries(SELECTORS.map((s) => [s, element(s)]));
  const find = (selector) => found[selector] || null;
  const root = element("#payment");

  for (const el of [root, ...Object.values(found)]) {
    el.querySelector = find;
    el.querySelectorAll = () => [];
  }
  found["[data-pay]"].dataset.payState = "loading";

  return { root, found };
};

// The order form, narrowed to what order/pay.js's checkoutOf reads.
const formOf = () => ({
  readies: 0,
  contact: { name: "North Foster Farm" },
  stock: { locked: false },
  amount: () => 2500,
  prepare: () => PAYLOAD,
  prepareAsync: async () => PAYLOAD,
  pay: async () => {},
  billing: () => ({}),
  referenceId: () => "ref-1",
  venmoCreate: async () => "PPO-1",
  venmoCapture: async () => ({ kind: "paid" }),
  paymentReady() { this.readies += 1; },
});

const OK = { status: "OK", token: "tok" };

// Square's payments object. `holds` names the calls that wait on a
// gate (card, applepay, googlepay, cashapp). `lack` names the wallets
// this browser does not offer, which throw as Square's do.
const squareOf = ({ holds = {}, lack = [], cardFails = false } = {}) => {
  const wait = (name) => holds[name] && holds[name].promise;
  const card = {
    attach: async () => {},
    addEventListener() {},
    focus: async () => {},
    tokenize: async () => OK,
  };
  const wallet = (method) => async () => {
    await wait(method);
    if (lack.includes(method)) {
      throw new Error(`${method} is not supported in this browser`);
    }

    return {
      method, attach: async () => {}, addEventListener() {},
      tokenize: async () => OK,
    };
  };

  return {
    paymentRequest: () => ({ update() {} }),
    card: async () => {
      await wait("card");
      // The implementer's, for its own tests: a card that answers
      // with a failure, as Square's does when it cannot initialize.
      if (cardFails) throw new Error("The card could not initialize");

      return card;
    },
    applePay: wallet("applepay"),
    googlePay: wallet("googlepay"),
    cashAppPay: wallet("cashapp"),
  };
};

// Each page gets its own script URLs: pay/scripts.js remembers every
// script it loaded for the life of the module.
let pages = 0;

// The page around the section: the reporter, the document whose head
// loads each script (or fails those `fail` names: "square", "paypal"),
// Square's and PayPal's globals, and the config. `venmo` is "rendered",
// "ineligible", or a gate the button's render waits on.
const pageOf = ({ square = squareOf(), fail = [], venmo = "rendered" }) => {
  pages += 1;

  const reports = [];
  const crumbs = [];
  const nffReport = (kind, detail) => { reports.push({ kind, ...detail }); };
  const sdkUrl = {
    square: `https://sandbox.web.squarecdn.com/v1/square.js?page=${pages}`,
    paypal: `https://www.paypal.com/sdk/js?client-id=x&page=${pages}`,
  };
  const failing = new Set(fail.map((name) => sdkUrl[name]));
  const button = {
    isEligible: () => venmo !== "ineligible",
    render: async () => { await venmo.promise; },
  };

  nffReport.crumb = (name) => { crumbs.push(name); };
  nffReport.sdk = () => {};
  globalThis.window = {
    nffReport,
    addEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Square: { payments: () => square },
    paypal: { FUNDING: { VENMO: "venmo" }, Buttons: () => button },
  };
  globalThis.document = {
    getElementById: () => null,
    querySelector: () => null,
    addEventListener() {},
    createElement: () => ({}),
    head: {
      appendChild: (s) => {
        queueMicrotask(() => (failing.has(s.src) ? s.onerror() : s.onload()));
      },
    },
  };
  globalThis.location = { href: "https://example.test/order/#payment",
    search: "" };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      square: { sdkUrl: sdkUrl.square, applicationId: "sandbox-sq0idb-x",
        locationId: "L1" },
      paypal: { sdkUrl: sdkUrl.paypal, hidden: false },
    }),
  });

  const kinds = (kind) => reports.filter((r) => r.kind === kind);

  return {
    reports,
    crumbs,
    unavailable: () => kinds("payment.unavailable").map((r) => r.where),
    errors: () => kinds("error").map((r) => `${r.where} ${String(r.error)}`),
  };
};

// The section, started on the page as order-form.js starts it, with
// everything that answers at once given its turn.
const opened = async (options = {}) => {
  const page = pageOf(options);
  const Payment = await loadPayment();
  const { root, found } = domOf();
  const form = formOf();
  const payment = new Payment(root, form);

  payment.start();
  await settle();

  return {
    ...page,
    payment,
    form,
    found,
    state: () => found["[data-pay]"].dataset.payState,
    panel: found["#pay-card-panel"],
  };
};

// Wallets alone, attached to `square`, which may never settle.
const walletsOf = async (square) => {
  const page = pageOf({ square });
  const Wallets = await loadWallets();
  const { root, found } = domOf();
  const section = {
    busy: false, setBusy() {}, fail() {}, clearError() {}, showWallets() {},
  };
  const checkout = {
    amount: () => 2500, label: () => "North Foster Farm",
    referenceId: () => "ref-1", prepare: () => PAYLOAD, pay: async () => {},
  };

  new Wallets({ root, section, checkout }).attach(square).catch(() => {});
  await settle();

  return { crumbs: page.crumbs, found };
};

const naming = (crumbs, method) => crumbs.filter((c) =>
  String(c).includes(method));

describe("A wallet that never answers", () => {
  const saved = {};

  beforeEach(() => {
    for (const name of ["window", "document", "location", "fetch"]) {
      saved[name] = globalThis[name];
    }
    mock.method(console, "error", () => {});
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
  });

  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
    for (const [name, value] of Object.entries(saved)) {
      globalThis[name] = value;
    }
  });

  it("With the card attached, the section is ready and the form is told "
    + "so while a wallet (Apple Pay, Google Pay or Cash App Pay) has "
    + "still not answered", async () => {
    for (const [method, selector] of WALLETS) {
      const silent = gate();
      const page = await opened({
        square: squareOf({ holds: { [method]: silent } }),
      });

      await advance(GRACE_MS);
      assert.equal(page.found[selector].hidden, true,
        `${method} has not answered`);
      assert.equal(page.state(), "ready",
        `${method} silent: the section is ready`);
      assert.equal(page.form.readies, 1,
        `${method} silent: the form is told the section is ready`);
    }
  });

  it("A wallet that answers after the section is ready still shows its "
    + "button", async () => {
    for (const [method, selector] of WALLETS) {
      const late = gate();
      const page = await opened({
        square: squareOf({ holds: { [method]: late } }),
      });

      await advance(GRACE_MS);
      // The criterion's premise: the section was ready first.
      assert.equal(page.state(), "ready",
        `the section is ready before ${method} answers`);
      late.open();
      await settle();
      assert.equal(page.found[selector].hidden, false,
        `${method}, answering late, shows its button`);
      assert.equal(page.state(), "ready", `${method}: still ready`);
    }
  });

  it("When the 20-second backstop fires with the card attached, the "
    + "section is ready and nothing alerts: the part that never "
    + "answered is sent as `error`, naming the part", async () => {
    // Square's half answers in full. The Venmo button's render never
    // settles.
    const page = await opened({ venmo: gate() });

    await advance(SKELETON_MS);
    await advance(BACKSTOP_MS - SKELETON_MS);

    assert.equal(page.state(), "ready", "the section is ready");
    assert.equal(page.form.readies, 1, "the form is told so");
    assert.deepEqual(page.unavailable(), [], "nothing alerts");
    assert.ok(page.errors().some((line) => /venmo|paypal/i.test(line)),
      `an error names Venmo, the part that never answered: ${
        JSON.stringify(page.errors())}`);
  });

  it("When the 20-second backstop fires with no card, the section is "
    + "\"venmo-only\" if the Venmo button rendered and \"unavailable\" "
    + "otherwise, and `payment.unavailable` is sent as today", async () => {
    const cases = [
      // Square's card never answers, and Venmo turns out not offered.
      ["ineligible", "unavailable"],
      // Square's card never answers, and the Venmo button renders.
      ["rendered", "venmo-only"],
    ];

    for (const [venmo, state] of cases) {
      const page = await opened({
        square: squareOf({ holds: { card: gate() } }), venmo,
      });

      await advance(SKELETON_MS);
      await advance(BACKSTOP_MS - SKELETON_MS);

      assert.equal(page.state(), state, `Venmo ${venmo}: ${state}`);
      assert.ok(page.unavailable().length >= 1,
        `Venmo ${venmo}: payment.unavailable is sent`);
    }
  });

  it("One page load sends `payment.unavailable` at most once", async () => {
    const cases = [
      // Square's script fails to load and so does PayPal's: today
      // square.load, then sdks.gone.
      ["both scripts fail", { fail: ["square", "paypal"] }],
      // Square's script fails to load and the Venmo button never
      // renders: today square.load, then the backstop's checkout.init.
      ["Square fails, Venmo silent", { fail: ["square"], venmo: gate() }],
    ];

    for (const [name, options] of cases) {
      const page = await opened(options);

      await advance(SKELETON_MS);
      await advance(BACKSTOP_MS - SKELETON_MS);
      await advance(BACKSTOP_MS);

      assert.ok(page.unavailable().length <= 1,
        `${name}: sent ${page.unavailable().length} times, ${
          JSON.stringify(page.unavailable())}`);
    }
  });

  it("Each wallet leaves a crumb when it settles, shown or absent, so a "
    + "report names the wallet that never answered", async () => {
    const shown = await walletsOf(squareOf());
    const absent = await walletsOf(squareOf({
      lack: WALLETS.map(([method]) => method),
    }));

    for (const [method] of WALLETS) {
      assert.ok(naming(shown.crumbs, method).length > 0,
        `${method}, shown, leaves a crumb naming it: ${
          JSON.stringify(shown.crumbs)}`);
      assert.ok(naming(absent.crumbs, method).length > 0,
        `${method}, absent, leaves a crumb naming it: ${
          JSON.stringify(absent.crumbs)}`);
    }

    // Apple Pay never settles: the other two leave theirs, it leaves
    // none, so the trail names it by its gap.
    const silent = await walletsOf(squareOf({
      holds: { applepay: gate() },
    }));

    assert.deepEqual(naming(silent.crumbs, "applepay"), [],
      "a wallet that never settles leaves no crumb");
    for (const method of ["googlepay", "cashapp"]) {
      assert.ok(naming(silent.crumbs, method).length > 0,
        `${method} leaves its crumb while Apple Pay is silent`);
    }
  });

  it("The card form's \"We couldn't load the card form\" never shows over "
    + "an attached card", async () => {
    const cases = [
      ["Apple Pay silent", {
        square: squareOf({ holds: { applepay: gate() } }),
      }],
      ["Venmo silent", { venmo: gate() }],
    ];

    for (const [name, options] of cases) {
      const page = await opened(options);

      // The grace ends seconds before the skeleton gives up, so each
      // gets its own turn, as on a real clock.
      await advance(GRACE_MS);
      await advance(SKELETON_MS - GRACE_MS);
      await advance(BACKSTOP_MS - SKELETON_MS);
      await advance(BACKSTOP_MS);

      assert.ok(page.payment.card, `${name}: the card is attached`);
      assert.equal(page.panel.loads.includes("failed"), false,
        `${name}: the card panel never failed: ${
          JSON.stringify(page.panel.loads)}`);
    }
  });

  // Not criteria tests: the implementer's, for what the review of the
  // fix added. The wallets get a short grace to land beside the card,
  // so their buttons do not move the page after it is ready, and a
  // wallet that never answers is logged.
  describe("The implementer's additions", () => {
    const walletErrors = (page) => page.errors().filter((line) =>
      line.startsWith("wallets.attach"));

    it("A slow wallet holds the section for the grace and no longer",
      async () => {
        const page = await opened({
          square: squareOf({ holds: { googlepay: gate() } }),
        });

        await advance(GRACE_MS - 1);
        assert.equal(page.state(), "loading", "inside the grace it waits");
        assert.equal(page.form.readies, 0);
        await advance(1);
        assert.equal(page.state(), "ready", "after the grace it goes on");
        assert.equal(page.form.readies, 1);
      });

    it("A wallet silent for 20 s is logged, naming it, and nothing alerts",
      async () => {
        const page = await opened({
          square: squareOf({ holds: { cashapp: gate() } }),
        });

        await advance(GRACE_MS);
        await advance(BACKSTOP_MS - GRACE_MS - 1);
        assert.deepEqual(walletErrors(page), [], "nothing before 20 s");
        await advance(1);
        assert.deepEqual(walletErrors(page),
          ["wallets.attach No answer in 20 s from cashapp."]);
        assert.deepEqual(page.unavailable(), []);
      });

    // The card answers late and Apple Pay never does: the grace must
    // not hide the card's answer from the skeleton or the backstop.
    const lateCard = async () => {
      const card = gate();
      const page = await opened({
        square: squareOf({ holds: { card, applepay: gate() } }),
      });

      return { card, page };
    };

    it("A card that attaches at 8 s is never called failed while the "
      + "grace runs", async () => {
      const { card, page } = await lateCard();

      await advance(8_000);
      card.open();
      await settle();
      // The skeleton stops waiting on the wallets at 9.5 s, and would
      // have given up at 10 s.
      await advance(1_500);
      await advance(500);
      await advance(BACKSTOP_MS);
      assert.ok(page.payment.card, "the card is attached");
      assert.equal(page.panel.loads.includes("failed"), false,
        JSON.stringify(page.panel.loads));
      assert.equal(page.state(), "ready");
    });

    it("A card that attaches at 18.5 s passes the backstop with no "
      + "alert, and is ready when its grace ends", async () => {
      const { card, page } = await lateCard();

      await advance(SKELETON_MS);
      await advance(8_500);
      card.open();
      await settle();
      await advance(1_500);
      assert.deepEqual(page.reports, [], "at 20 s nothing is sent");
      await advance(GRACE_MS - 1_500);
      assert.equal(page.state(), "ready", "at 21.5 s, the grace over");
      assert.equal(page.form.readies, 1);
      assert.deepEqual(page.reports, [], "and still nothing is sent");
    });

    it("A card that fails at 18.5 s with Venmo up passes the backstop "
      + "with no alert, and the section is Venmo's", async () => {
      const card = gate();
      const page = await opened({
        square: squareOf({
          holds: { card, applepay: gate() }, cardFails: true,
        }),
      });

      await advance(SKELETON_MS);
      await advance(8_500);
      card.open();
      await settle();
      await advance(1_500);
      assert.deepEqual(page.unavailable(), [], "at 20 s nothing alerts");
      await advance(GRACE_MS - 1_500);
      assert.equal(page.state(), "venmo-only");
      assert.deepEqual(page.unavailable(), [], "nor when the grace ends");
    });

    it("Wallets that all answer leave nothing to report", async () => {
      const page = await opened();

      assert.equal(page.state(), "ready", "ready at once, with no grace");
      await advance(BACKSTOP_MS * 2);
      assert.deepEqual(page.reports, []);
    });
  });
});
