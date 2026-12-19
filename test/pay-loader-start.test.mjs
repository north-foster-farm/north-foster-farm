// Criteria tests for loading the payment section once the page is
// usable, written before the change, one per criterion and each named
// for it. Written as pay-loader-start.criteria.mjs and turned on by
// the rename to pay-loader-start.test.mjs, with nothing else changed.
//
// Today Loader.start() loads the section (Square's card and wallets,
// PayPal's Venmo button) only when it comes within 600 px of the screen
// or when anything inside it takes the focus. The change adds a third
// trigger: after the window's `load` event, in the browser's next idle
// moment (requestIdleCallback), and within 1 second of that event at
// the latest. The two triggers of today stay.
//
// Loader is driven alone, as test/pay-loader.test.mjs drives it: `new
// Loader({ root, section, checkout, square, paypal })`, then start().
// "Starts loading" is read as that file reads it, by the request for
// /api/checkout/config, which load() makes the moment it begins. The
// config is the stand-in that file uses, and Square's and PayPal's
// halves are pending stand-ins that never answer, so nothing past the
// request runs.
//
// The page around it is a stand-in for what a browser offers:
// - window.addEventListener, whose `load` listeners the test fires,
//   and document.readyState, "loading" until then and "complete" after
// - window.requestIdleCallback, present or absent; when present it
//   runs its callbacks only when the test says the browser is idle,
//   or, as a browser does, when a timeout it was asked for runs out
// - IntersectionObserver, whose callback the test fires with the
//   section near the screen or far from it
// - the root element's focusin listeners, which the test fires
// Time is node:test's fake clock. Nothing sleeps for real time.
//
// Seams assumed: the loader reads `load`, requestIdleCallback and
// readyState from window and document, the globals a browser has. The
// stand-ins are also set on globalThis, so the bare names work too.
// pageOf() and build() are the places the page and the loader are
// made, so the implementer may fit them to the change. The
// expectations stay as written.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

const LOADER = new URL("../assets/scripts/order/pay/loader.js",
  import.meta.url);

const SQUARE = { sdkUrl: "https://sandbox.web.squarecdn.com/v1/square.js",
  applicationId: "sandbox-sq0idb-x", locationId: "L1" };
const PAYPAL = { sdkUrl: "https://www.paypal.com/sdk/js?client-id=x",
  hidden: false };

// The latest the load may start after the window's `load` event.
const WITHIN_MS = 1_000;

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await flush();
};

const advance = async (ms) => {
  mock.timers.tick(ms);
  await settle();
};

// Listeners by type, honoring `once`, as an EventTarget keeps them.
const listenersOf = () => {
  const all = [];

  return {
    add(type, fn, options) {
      all.push({ type, fn, once: Boolean(options?.once) });
    },
    remove(type, fn) {
      const at = all.findIndex((l) => l.type === type && l.fn === fn);

      if (at >= 0) all.splice(at, 1);
    },
    fire(type, event) {
      for (const l of all.filter((x) => x.type === type)) {
        if (l.once) all.splice(all.indexOf(l), 1);
        l.fn(event);
      }
    },
  };
};

// The least of an element the loader and the skeleton touch, with
// listeners the test can fire.
const element = () => {
  const listeners = listenersOf();

  return {
    nodeType: 1,
    dataset: {},
    hidden: false,
    setAttribute() {},
    removeAttribute() {},
    toggleAttribute() {},
    addEventListener: listeners.add,
    removeEventListener: listeners.remove,
    listeners,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
};

// A processor's setup that never answers.
const pending = () => {
  const job = { calls: [] };

  job.run = (cfg) => {
    job.calls.push(cfg);

    return new Promise(() => {});
  };

  return job;
};

// The browser's requestIdleCallback: callbacks wait until idle() says
// the browser is idle, or until the timeout they asked for runs out.
const idlerOf = () => {
  const queued = new Map();
  let last = 0;

  const request = (fn, options) => {
    last += 1;

    const id = last;
    const entry = { fn, timer: null };

    if (options?.timeout > 0) {
      entry.timer = setTimeout(() => {
        queued.delete(id);
        fn({ didTimeout: true, timeRemaining: () => 0 });
      }, options.timeout);
    }
    queued.set(id, entry);

    return id;
  };

  const cancel = (id) => {
    clearTimeout(queued.get(id)?.timer);
    queued.delete(id);
  };

  // Runs every callback queued so far, as an idle period does.
  const idle = () => {
    for (const [id, entry] of [...queued]) {
      queued.delete(id);
      clearTimeout(entry.timer);
      entry.fn({ didTimeout: false, timeRemaining: () => 50 });
    }
  };

  return { request, cancel, idle };
};

const GLOBALS = [
  "window", "document", "fetch", "IntersectionObserver",
  "requestIdleCallback", "cancelIdleCallback", "addEventListener",
  "removeEventListener",
];

describe("pay/loader.js Loader.start, once the page is usable", () => {
  const saved = {};

  beforeEach(() => {
    for (const name of GLOBALS) saved[name] = globalThis[name];
    mock.timers.enable({ apis: ["setTimeout"] });
  });

  afterEach(() => {
    mock.timers.reset();
    for (const name of GLOBALS) {
      if (saved[name] === undefined) delete globalThis[name];
      else globalThis[name] = saved[name];
    }
  });

  // The page: `idle` says whether the browser has requestIdleCallback,
  // `readyState` what the document's is when start() runs.
  const pageOf = ({ idle = true, readyState = "loading" } = {}) => {
    const asked = [];
    const observers = [];
    const events = listenersOf();
    const idler = idlerOf();
    const report = () => {};

    report.crumb = () => {};
    report.sdk = () => {};

    class IntersectionObserver {
      constructor(callback, options) {
        this.callback = callback;
        this.options = options;
        this.targets = [];
        observers.push(this);
      }

      observe(target) { this.targets.push(target); }

      unobserve() {}

      disconnect() { this.targets = []; }
    }

    const win = {
      nffReport: report,
      addEventListener: events.add,
      removeEventListener: events.remove,
      IntersectionObserver,
      setTimeout: (...args) => setTimeout(...args),
      clearTimeout: (id) => clearTimeout(id),
    };

    if (idle) {
      win.requestIdleCallback = idler.request;
      win.cancelIdleCallback = idler.cancel;
    }
    globalThis.window = win;
    globalThis.document = {
      readyState,
      head: { appendChild() {} },
      createElement: () => element(),
      getElementById: () => null,
      querySelector: () => null,
      addEventListener() {},
      removeEventListener() {},
    };
    globalThis.fetch = async (url, options) => {
      asked.push({ url: String(url), options });

      return { ok: true, status: 200,
        json: async () => ({ square: SQUARE, paypal: PAYPAL }) };
    };
    for (const name of ["IntersectionObserver", "requestIdleCallback",
      "cancelIdleCallback", "addEventListener", "removeEventListener"]) {
      if (name in win) globalThis[name] = win[name];
      else delete globalThis[name];
    }

    return {
      // How many times the section has started loading.
      starts: () => asked.filter((a) =>
        /\/api\/checkout\/config$/.test(a.url)).length,
      // The window's `load` event, the document complete.
      load: () => {
        globalThis.document.readyState = "complete";
        events.fire("load", { type: "load", target: win });
      },
      idle: idler.idle,
      // The section comes near the screen, or stays far from it.
      seen: (near) => {
        for (const o of [...observers]) {
          const entries = o.targets.map((target) => ({
            target, isIntersecting: near,
          }));

          if (entries.length) o.callback(entries, o);
        }
      },
    };
  };

  const build = async (page) => {
    const { Loader } = await import(LOADER);
    const panel = element();
    const root = element();

    root.querySelector = (sel) => (sel === "#pay-card-panel" ? panel : null);

    const section = { state: "loading", setState(s) { this.state = s; } };
    const checkout = { ready() {} };
    const square = pending();
    const paypal = pending();
    const loader = new Loader({
      root, section, checkout, square: square.run, paypal: paypal.run,
    });

    return {
      ...page,
      loader,
      square,
      focus: () => root.listeners.fire("focusin", {
        type: "focusin", target: root,
      }),
    };
  };

  // The page, the loader, and start(), with the section far from the
  // screen, as the observer first reports it.
  const started = async (options) => {
    const page = await build(pageOf(options));

    page.loader.start();
    page.seen(false);
    await settle();

    return page;
  };

  it("The payment section starts loading after the page's `load` event "
    + "with no scroll and no focus, in the browser's next idle moment "
    + "and within 1 second", async () => {
    // The browser is idle soon after `load`.
    const idling = await started();

    assert.equal(idling.starts(), 0, "nothing starts before `load`");
    idling.load();
    assert.equal(idling.starts(), 0,
      "it does not start inside the `load` event's handler");
    await settle();
    assert.equal(idling.starts(), 0,
      "it waits for the browser's idle moment");
    idling.idle();
    assert.equal(idling.starts(), 1,
      "it starts when the idle callback runs");

    // The browser is never idle: it starts by 1 second all the same.
    const busy = await started();

    busy.load();
    await settle();
    assert.equal(busy.starts(), 0,
      "it does not start inside the `load` event's handler");
    await advance(WITHIN_MS);
    assert.equal(busy.starts(), 1,
      "it starts within 1 second of `load` with no idle moment");
  });

  it("It does not start before the `load` event while the section is far "
    + "from the screen and has no focus", async () => {
    const page = await started();

    page.idle();
    await advance(WITHIN_MS);
    page.idle();
    await advance(5 * WITHIN_MS);
    page.seen(false);
    await settle();
    assert.equal(page.starts(), 0,
      "no load before `load`, however long and however idle");
  });

  it("The section coming near the screen, or taking the focus, before "
    + "then still starts it at once", async () => {
    const near = await started();

    near.seen(true);
    assert.equal(near.starts(), 1,
      "coming near the screen starts it at once, before `load`");

    const focused = await started();

    focused.focus();
    assert.equal(focused.starts(), 1,
      "taking the focus starts it at once, before `load`");
  });

  it("However many of those happen, it starts once", async () => {
    const sequences = {
      "load, idle, timer": async (p) => {
        p.load();
        p.idle();
        await advance(WITHIN_MS);
        await advance(5 * WITHIN_MS);
      },
      "load, timer, idle": async (p) => {
        p.load();
        await advance(WITHIN_MS);
        p.idle();
        await advance(5 * WITHIN_MS);
      },
      "near, focus, load, idle, timer": async (p) => {
        p.seen(true);
        p.focus();
        p.load();
        p.idle();
        await advance(WITHIN_MS);
      },
      "load, idle, timer, near, focus": async (p) => {
        p.load();
        p.idle();
        await advance(WITHIN_MS);
        p.seen(true);
        p.focus();
        await advance(5 * WITHIN_MS);
      },
      "focus, load, timer, near, idle": async (p) => {
        p.focus();
        p.load();
        await advance(WITHIN_MS);
        p.seen(true);
        p.idle();
      },
    };

    for (const [name, steps] of Object.entries(sequences)) {
      const page = await started();

      await steps(page);
      await settle();
      assert.equal(page.starts(), 1, `${name}: the config is asked once`);
      assert.equal(page.square.calls.length, 1,
        `${name}: Square is started once`);
    }
  });

  it("A browser with no `requestIdleCallback` starts it within 1 second "
    + "of `load` all the same", async () => {
    const page = await started({ idle: false });

    assert.equal("requestIdleCallback" in globalThis.window, false,
      "the premise: this browser has no requestIdleCallback");
    page.load();
    await advance(WITHIN_MS);
    assert.equal(page.starts(), 1, "it starts within 1 second of `load`");
  });

  it("A page that had already finished loading when the form starts "
    + "begins it without waiting for another event", async () => {
    for (const idle of [true, false]) {
      const page = await started({ idle, readyState: "complete" });

      await advance(WITHIN_MS);
      assert.equal(page.starts(), 1,
        `requestIdleCallback ${idle ? "present" : "absent"}: it starts `
          + "within 1 second, with no `load` event, scroll or focus");
    }
  });

  // Not a criteria test: the implementer's, from the review of the
  // change. Changing a paid order with nothing more to pay hides the
  // section (order-form.js, renderEdit), and a hidden section must
  // not load scripts for a payment the page never shows.
  it("The implementer's: a hidden section loads nothing when the page "
    + "becomes usable, and loads once it shows near the screen",
  async () => {
    for (const idle of [true, false]) {
      const page = await build(pageOf({ idle }));

      page.loader.root.hidden = true;
      page.loader.start();
      page.seen(false);
      await settle();
      page.load();
      if (idle) page.idle();
      await advance(5 * WITHIN_MS);
      assert.equal(page.starts(), 0, "hidden: nothing loads");

      page.loader.root.hidden = false;
      page.seen(true);
      await settle();
      assert.equal(page.starts(), 1, "shown and near: it loads");
    }
  });
});
