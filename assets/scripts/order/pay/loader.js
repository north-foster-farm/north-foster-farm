// The payment section's loading (docs/refactors/pay.md, phase 6):
// when the SDKs load (once the page is usable, #1115, or sooner if
// the customer gets to the section first), the config
// /api/checkout/config gives for this deploy, the state the section
// ends in, and the backstop for an SDK that never answers. The SDKs
// themselves are the parts': `square` runs Square's half, the card,
// and `paypal` the Venmo button, each given its config and answering
// with what it attached. The card and
// Venmo decide the state. The wallets are extras that Square's half
// starts: `extras` is their short grace, which the end state and the
// card's skeleton wait out and nothing else does (#1112). The
// section's DOM is pay/section.js's, and the form hears through the
// `checkout` port that order/pay.js builds.

import { endState } from "./states.mjs";
import { crumb, reportError, reportUnavailable } from "../report.js";
import { GIVE_UP_MS, whileLoading } from "../../utils/skeleton.js";

const qs = (root, selector) => root.querySelector(selector);

// How long the card and Venmo get to answer before the page settles
// on what it has and reports the rest (#268, rec 8). The skeleton over
// the card fields gives up at 10 s with Try again; this is the
// backstop.
const INIT_TIMEOUT_MS = 20_000;

// How long after the page's load event the section may wait for the
// browser to be idle before it loads anyway (#1115).
const IDLE_WITHIN_MS = 1_000;

// The skeleton stops waiting on the wallets this long before it would
// give up, so it never fails over a card that attached late.
const SKELETON_MARGIN_MS = 500;

export class Loader {
  constructor({
    root, section, checkout, square, paypal,
    extras = () => Promise.resolve(),
  }) {
    this.root = root;
    this.section = section;
    this.checkout = checkout;
    this.square = square;
    this.paypal = paypal;
    // The wallets' grace: a promise that always settles, and soon.
    this.extras = extras;
    this.config = null;
    this.ready = false;
    this.starting = null;
    // The section's data-pay-state, which the page starts at
    // "loading" and only setState below changes.
    this.payState = "loading";
    // What has not answered yet, for the backstop's report, and what
    // each half attached once it did.
    this.waiting = new Set(["config"]);
    this.got = { card: null, venmo: null };
    // Settles once the card's outcome is known, or no card is coming.
    this.cardKnown = new Promise((resolve) => { this.cardDone = resolve; });
  }

  // Loads once the page is usable (whenUsable), or sooner if the
  // section comes near the screen or anything inside it is focused,
  // whichever comes first. However many of them happen, load runs
  // once.
  start() {
    const go = () => this.load();

    if ("IntersectionObserver" in window) {
      const watcher = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          watcher.disconnect();
          go();
        }
      }, { rootMargin: "600px 0px" });

      watcher.observe(this.root);
    } else {
      go();
    }
    this.root.addEventListener("focusin", go, { once: true });
    this.whenUsable(go);
  }

  // The page is usable once the window's load event has fired, so the
  // payment scripts never compete with the page's own first render
  // (#1115). Then the section loads in the browser's next idle
  // moment, and within IDLE_WITHIN_MS whatever the browser is doing.
  // A browser with no requestIdleCallback (Safari) loads it in the
  // next turn. A page that had already loaded does not wait for an
  // event that will not come again. A section the page has hidden
  // (changing a paid order with nothing more to pay, order-form.js)
  // loads nothing here: shown later, it loads as it nears the screen.
  whenUsable(go) {
    const shown = () => {
      if (!this.root.hidden) go();
    };
    const idle = () => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(shown, { timeout: IDLE_WITHIN_MS });
      } else {
        setTimeout(shown, 0);
      }
    };

    if (document.readyState === "complete") idle();
    else window.addEventListener("load", idle, { once: true });
  }

  // The card fields wait under a skeleton (#271), which stands for the
  // card alone, whatever Venmo is doing (#1112). A payment that turns
  // out unavailable says so itself; a card still loading after the
  // skeleton gives up offers Try again, a reload. -> a promise for the
  // whole section's loading.
  load() {
    if (this.starting) return this.starting;

    const settled = this.settle();
    const shown = whileLoading(qs(this.root, "#pay-card-panel"),
      () => this.cardShown(), { failed: (done) => !done });

    this.starting = Promise.all([shown, settled]).then(([done]) => done);

    return this.starting;
  }

  // What the skeleton waits for: the card's outcome, then the wallets'
  // grace, so their buttons land before the fields show. It never
  // waits on the wallets up to its own giving up, so a card that
  // attached late is not called failed.
  async cardShown() {
    let timer;
    const patience = new Promise((resolve) => {
      timer = setTimeout(resolve, GIVE_UP_MS - SKELETON_MARGIN_MS);
    });

    await this.cardKnown;
    await Promise.race([this.extras(), patience]);
    clearTimeout(timer);

    return true;
  }

  // An SDK that loads but never settles (payments() or attach()
  // hanging) left the page loading for good, with Pay disabled and
  // nothing reported (#268, rec 8). After INIT_TIMEOUT_MS the section
  // settles on what did attach; a late answer still takes over.
  settle() {
    const timer = setTimeout(() => this.timedOut(), INIT_TIMEOUT_MS);

    return this.init().then(() => true, (error) => {
      console.error(error);
      this.threw(error);

      return true;
    }).finally(() => {
      clearTimeout(timer);
      this.cardDone();
    });
  }

  // The loading threw. With the card attached the section is still
  // the card's, and the error is only logged (#1112).
  threw(error) {
    if (this.got.card) {
      reportError("checkout.init", error);
      this.end("ready");

      return;
    }
    reportUnavailable("checkout.init", error);
    this.setState("unavailable");
  }

  // The backstop (#1112). With the card attached the section is ready
  // and the silent part is only logged. With no card it alerts, and
  // the section is Venmo's if that button rendered. When the card and
  // Venmo have both answered, only the wallets' grace is still
  // running: it ends in a moment and finish decides, so the backstop
  // stands aside.
  timedOut() {
    if (this.ready || this.payState !== "loading") return;
    if (!this.waiting.size) return;

    const { card, venmo } = this.got;

    if (card) reportError("checkout.init", this.late());
    else reportUnavailable("checkout.init", this.late());
    this.end(endState({ card, venmo }));
  }

  // What the backstop reports: who was silent, and a card that
  // answered with nothing, so the report does not blame Venmo alone.
  late() {
    const gone = this.config?.square && !this.got.card
      && !this.waiting.has("card");

    return `No answer in ${INIT_TIMEOUT_MS / 1000} s from ${
      [...this.waiting].join(", ")}.${gone ? " The card did not attach." : ""}`;
  }

  setState(state) {
    this.payState = state;
    this.section.setState(state);
  }

  // The state the section ends in. The form hears once, the first
  // time there is a way to pay.
  end(state) {
    this.setState(state);
    if (state === "unavailable" || this.ready) return;
    this.ready = true;
    this.checkout.ready();
  }

  async init() {
    crumb("pay.load");

    const res = await fetch("/api/checkout/config", { cache: "no-store" });

    this.config = res.ok ? await res.json() : {};
    this.waiting.delete("config");
    crumb(res.ok ? "config.ok" : "config.failed");

    if (this.config.off) {
      crumb("config.off");
      this.setState("off");

      return;
    }

    await this.attach(res.status);
  }

  // One half of the section, started if the config names it. What it
  // attached is kept for the backstop.
  part(name, cfg, start) {
    if (!cfg) return null;
    this.waiting.add(name);

    return start(cfg).then((made) => {
      this.waiting.delete(name);
      this.got[name] = made;

      return made;
    });
  }

  // Square's half first, then PayPal's, each that the config names.
  async attach(status) {
    const card = this.part("card", this.config.square, this.square);
    const venmo = this.part("venmo", this.config.paypal, this.paypal);

    Promise.resolve(card).then(this.cardDone, this.cardDone);

    if (!card && !venmo) {
      reportUnavailable("checkout.config", `No payment configured (HTTP ${
        status}).`);
      this.setState("unavailable");

      return;
    }

    const made = await Promise.all([card, venmo]);

    // Both have answered. The wallets get the rest of their grace.
    await this.extras();
    this.finish(made);
  }

  finish([card, venmo]) {
    const state = endState({ card, venmo });

    if (state === "unavailable") {
      reportUnavailable("sdks.gone", "Neither the card nor Venmo is " +
        "available.");
    }
    this.end(state);
  }
}
