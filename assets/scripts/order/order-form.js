import { current, heldOf } from "./lib/catalog.mjs";
import { bookedDay, cutoffFor, keptDelivery } from "./lib/dates.mjs";
import {
  draftOccurrence, locationCount,
  locationsLabel,
} from "./lib/scheduled.mjs";
import {
  nextRoundOpens, roundsWhen, withPlaces,
} from "./lib/group.mjs";
import { balanceNote } from "./lib/balance-words.mjs";
import { postedDelivery } from "./lib/posted.mjs";
import { summarize } from "./lib/summary.mjs";
import { computeTotals, dollars } from "./lib/totals.mjs";
import {
  disallowedFor, normalizeCode, validateOrder, zipInfo,
} from "./lib/validate.mjs";
import {
  pickupTimes, windowLabel,
} from "./lib/schedule.mjs";
import { label, today } from "./lib/zoned.mjs";
import { Cart, JOKE_CODE } from "./cart/cart.js";
import { drawTerms } from "./cart/perk-label.js";
import { celebrate } from "./celebrate.js";
import { DateLists } from "./date-lists.js";
import { Draft } from "./draft.js";
import { Errors } from "./errors.js";
import {
  formatPhone, prefill, showContact, wirePhone,
} from "./form/contact.js";
import { all, pulse, qs } from "./form/dom.js";
import { chosenBalances, drawBalances } from "./form/balances.js";
import { GiftCards } from "./form/gift-cards.js";
import { Links } from "./form/links.js";
import { createStore, initialState } from "./form/order-state.mjs";
import { editIdFrom, pageData } from "./form/page-data.mjs";
import {
  amountDue, checkOptions, lockOf, perkTypesOf, pricesOn, rulesOf,
  totalsArgs,
} from "./form/pricing.mjs";
import { pickupAt } from "./form/placed.mjs";
import { showFailed, showLocked, showPlaced } from "./form/result.js";
import { watchSections } from "./form/section-spy.js";
import { Lapsed } from "./lapsed.js";
import { Payment } from "./pay.js";
import { Pending } from "./pending.js";
import { crumb } from "./report.js";
import { wireSwitch } from "./restock.js";
import { Stock } from "./stock.js";
import { wireStockNudges } from "./stock-nudges.js";
import { Submitter } from "./submit.js";
import { announceCart } from "../cart-badge/announce.js";
import { confirmJoin } from "../group/join-dialog.js";
import { stampFrom } from "../session/cache.js";
import {
  SCRUBBED, pullCart, scrubStray,
} from "../session/cart-sync.js";
import { forget, me } from "../session/session.js";
import { watchSignIn } from "../session/watch.js";
import { api } from "../utils/api.js";
import { setBusy as spin } from "../utils/busy-button.js";
import { setWhole } from "../utils/keep-together.mjs";
import { whileLoading } from "../utils/skeleton.js";

// A send that can't get through is tried once more this soon, while
// the page still shows it being placed, and then not again (#154).
const RETRY_DELAY = 3000;

// The longest the ?add= scroll waits for the first stock answer,
// counted from the page's load (#892; the coordinator's provisional
// figure of 2026-11-22, for James to change).
const ADD_SCROLL_CAP_MS = 5000;

// When the ?add= scroll may start: 300 ms on, then once the first
// stock answer has hidden what it hides, so the page doesn't shift
// under the scroll, but no later than ADD_SCROLL_CAP_MS after the
// page loaded: the stock script may keep trying for a minute.
const afterStock = async (stock) => {
  await new Promise((resolve) => { setTimeout(resolve, 300); });

  const left = Math.max(0, ADD_SCROLL_CAP_MS - performance.now());
  const capped = new Promise((resolve) => { setTimeout(resolve, left); });

  await Promise.race([stock.ready(), capped]).catch(() => {});
};

// The customer's details and delivery address: what signing out (or a
// scrub of another account's draft) takes out of the draft (#149).
const DETAIL_FIELDS = "[data-field^='customer.'], [data-field^='delivery.']";

const sha256 = async (text) => {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);

  return Array.from(new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0")).join("");
};

export class OrderForm {
  static init() {
    document.addEventListener("DOMContentLoaded", () => {
      const form = document.getElementById("order-form");

      if (form) new OrderForm(form).start();
    });
  }

  // The prices in force (form/pricing.mjs pricesOn).
  get money() {
    return pricesOn({ money: this.state.terms.money, ...this.pricedOn() });
  }

  // The clock and the day a change was placed, which the prices, the
  // member price and the checks are read by.
  pricedOn() {
    return {
      now: this.dates.now(),
      placed: this.state.editing && this.state.editing.placed,
      timeZone: this.state.terms.timeZone,
    };
  }

  constructor(form) {
    const page = pageData(
      JSON.parse(document.getElementById("order-data").textContent)
    );

    this.form = form;
    this.buildPage(page);
    // The order's state, one record (form/order-state.mjs).
    this.store = createStore({ ...initialState(), terms: page.terms });
    this.buildEdit(form);
    this.buildStock(form);
    this.buildCart(form);
    this.buildParts();
  }

  // What the page embeds, fixed after load (form/page-data.mjs), and
  // /order/?edit=<id>, which changes a paid order (startEdit).
  buildPage(page) {
    this.catalog = page.catalog;
    this.aliases = page.aliases;
    this.dropSeries = page.dropSeries;
    this.drop = page.drop;
    this.contact = page.contact;
    this.codes = page.codes;
    this.raw = page.raw;
    this.index = page.index;
    this.giftCaps = page.giftCaps;
    this.editId = editIdFrom(location.search);
  }

  // A change to a paid order has its own draft, so the cart the header
  // reads is left alone, and its own endpoint.
  buildEdit(form) {
    this.errors = new Errors(form);
    this.draft = new Draft(this.editId ? { name: `nff-edit-${this.editId}` }
      : {});
    this.dates = new DateLists(form, () => this.refresh());
    this.dates.place = (code) => this.state.terms.model.location(code);
    this.lapsed = new Lapsed(document.getElementById("order-lapsed"), {
      onUse: (choice) => this.useLapsed(choice),
      onOther: (method) => this.otherWay(method),
      place: (code) => this.state.terms.model.location(code),
    });
    this.submitter = new Submitter(this.editId
      ? { url: `/api/account/orders/${this.editId}/edit` }
      : {});
    this.saveButton = document.getElementById("order-save");
  }

  buildStock(form) {
    this.stock = new Stock(form, {
      onChange: (notice) => this.stockMoved(notice),
      setQty: (input, n) => this.setQty(input, n),
      inStockOnly: wireSwitch(form),
      onLock: () => this.refresh(),
      nameOf: (sku) => this.index.get(sku)?.lineName,
    });
    wireStockNudges(form, this.stock);
    this.stockNotice = document.getElementById("order-stock");
  }

  // The cart owns its pane; the form tells it what to show and hears
  // back what the customer did in it (docs/cart.md 4.1).
  buildCart(form) {
    this.cart = new Cart(document.getElementById("order-cart"), {
      form,
      bar: document.querySelector(".order-topbar"),
      onRemove: (sku) => this.remove(sku),
      onClear: () => this.clear(),
      onWay: (method) => this.pickWay(method),
      onCode: () => this.applyCode(),
      onCheckout: () => this.proceed(),
      // Stock not known: the notice comes into view, as for Pay.
      onBlocked: (reason) => {
        if (reason === "locked") this.stock.warn();
      },
    });
    // A change to a paid order keeps the prices of its day.
    if (!this.editId) this.cart.setMoney(this.money);
  }

  buildParts() {
    this.result = document.getElementById("order-result");
    this.pending = new Pending(document.getElementById("order-pending"));
    // The links into the page: ?method, ?series, ?add, ?group
    // (form/links.js).
    this.links = new Links(this, { afterStock });
    this.submitButton = document.getElementById("order-submit");
    this.payment = new Payment(document.getElementById("payment"), this);
    this.busy = false;
    // The quantity box with focus, which refresh() keeps open.
    this.typing = null;
    // Gift cards in the cart (#1029, step 4).
    this.gifts = new GiftCards({
      form: this.form, cart: document.getElementById("order-cart"),
    }, {
      caps: this.giftCaps, timeZone: this.state.terms.timeZone,
      now: () => this.dates.now(), onChange: () => this.changed(),
    });
  }

  // The order's state as it is now (form/order-state.mjs).
  get state() {
    return this.store.get();
  }

  // A new record, with `patch` over the one before. Draws nothing: the
  // caller calls refresh() as before.
  update(patch) {
    this.store.set({ ...this.store.get(), ...patch });
  }

  async start() {
    if (this.editId) {
      this.startEdit();

      return;
    }

    this.wire();

    // Nothing is retried in the background any more (#154); an order
    // an older page left to retry is forgotten, its draft kept.
    this.draft.clearPending();

    // This browser's draft first, so the form is never empty while the
    // account's copy is on its way: a change made meanwhile saves the
    // whole cart, and is newer than the account's. The account's copy
    // replaces it only when nothing changed here (#149). A draft left
    // by someone not signed in here loses its details before it is
    // shown: signed out, at once; signed in, once /api/me (usually
    // cached) names the account, and only for a draft tagged at all.
    window.addEventListener(SCRUBBED, () => this.clearDetails());
    if (!stampFrom(document.cookie)) {
      scrubStray(null);
    } else if (this.draft.owner()) {
      const who = await me().catch(() => ({ signedIn: false }));

      scrubStray(who.signedIn ? who.owner : null);
    }
    this.resume();
    if (await pullCart()) this.resume({ fresh: true });

    // Another tab changed the cart (search's Add on another page, a
    // line taken out there): take its lines, so the next change here
    // does not save a stale cart over them (#356).
    window.addEventListener("storage", (e) => {
      if (e.key === this.draft.name) this.syncLines();
    });

    this.links.methodFromQuery();
    this.links.addFromQuery();
    this.dates.load();
    // A code that came by the link (links.js), not typed, for the join
    // log (#495).
    this.update({ groupLinked: this.links.groupFromLink() });
    this.applyCode({ quiet: true });
    this.refresh();
    this.stock.start();
    this.payment.start();

    // A signed-in customer sees their discount group as they shop, and
    // their details arrive already filled in, under skeletons while
    // they come (#271). Someone with no session stamp is signed out,
    // so their fields never wait; if the answer fails, they type.
    const fields = stampFrom(document.cookie)
      ? all(this.form, "[data-prefill-region]")
      : [];

    const asked = me();

    whileLoading(fields, () => asked, { render: (who) => this.signedIn(who) });
    // No stamp yet a live session (#985): the same answer still fills
    // the form; signedIn() takes only a signed-in one.
    if (!fields.length) asked.then((who) => this.signedIn(who), () => {});

    // Signed in since in another tab, or in this one after Back
    // (#521): the perks, the group and the credit apply before Pay, or
    // the server's total would differ from the page's and refuse it.
    // Signed out in another tab: a page that showed the account's
    // prices and details reloads once, as a signed-out visitor's, so
    // its perks and Pay don't linger. The draft keeps the cart.
    watchSignIn(() => {
      me().then((who) => this.signedIn(who)).catch(() => {});
    }, {
      key: this.draft.name,
      onSignOut: () => {
        if (this.state.signedIn) location.reload();
      },
    });
  }

  signedIn(who) {
    if (!who.signedIn || !who.customer) return;

    this.update({ signedIn: true });
    // "Have an account?" (#521) goes by the session alone.
    this.hideSignInPrompt();

    const group = who.customer.discountGroup || null;

    if (group && group !== this.state.group) {
      this.update({ group });
      this.refresh();
    }

    const perks = Array.isArray(who.customer.perks) ? who.customer.perks : [];
    // A buying group's member has the group's line with the perks
    // (#717, revised).
    const member = who.member || null;

    // A change keeps the perks its order was priced with (startEdit), so
    // the account's own are not laid over them.
    if (!this.state.editing
      && (perks.length || this.state.perks.length || member
        || this.state.shownMember)) {
      this.update({ perks });
      this.update({ shownMember: member });
      this.cart.setPerks(perks, { member });
      // The Delivery choice's fee and minimum, as the account has them.
      for (const tip of this.state.termTips) tip.stop();
      this.update({ termTips: drawTerms(perks, this.form) });
      this.refresh();
    }
    // A buying group's member (#471) needs no code: the account's
    // group is asked for, and its pickup and prices follow. Its host is
    // a member by /api/me's `member` alone, with no `memberGroup` (#772).
    if ((who.customer.memberGroup || who.member) && !this.state.member
      && !this.state.editing) {
      this.applyGroup("").catch(() => {});
    }
    // The account's balances (#1029): a member's on `member`, and the
    // store credit kept after leaving a group (#495) beside the gift
    // card money otherwise. Each is offered with a box, and comes off
    // only once its box is checked, as the server takes it.
    const held = who.member || who;

    this.update({ ownCredit: Number(held.credit) || 0 });
    this.update({ giftCard: Number(held.giftCard) || 0 });
    if (!this.state.editing) {
      this.update({ credit: this.state.ownCredit });
      this.refresh();
    }
    prefill(this.form, who.customer, () => this.draft.save(this.collect()));
  }

  hideSignInPrompt() {
    const prompt = qs(this.form, "[data-signin-prompt]");

    if (prompt) prompt.hidden = true;
  }

  // /order/?edit=<id>: the page opens one of the customer's paid orders
  // for a change (#160), priced by the same code as a new order. What
  // is paid shows under the total with the difference, which is all
  // the payment section takes; with nothing to pay, Save changes sends
  // it. An order that cannot be changed goes back to the account page.
  async startEdit() {
    this.wire();

    const { ok, status, data } = await api("/api/account/orders");

    if (status === 401) {
      location.replace(`/login/?next=${encodeURIComponent(
        location.pathname + location.search
      )}`);

      return;
    }

    const order = ok
      ? (data.orders || []).find((o) => o.id === this.editId)
      : null;

    if (!order || !order.canChange) {
      location.replace("/account/#orders");

      return;
    }

    const sum = (list) => (list || []).reduce((s, x) => s + (x.amount || 0),
      0);

    // A fee a missed delivery kept paid for that trip: it counts toward
    // nothing now (#193).
    this.update({ editing: {
      id: order.id, held: sum(order.payments) - sum(order.refunds),
      kept: order.keptFee || 0, keptDate: order.keptDate || null,
      placed: order.submittedAt,
      // The delivery day the order holds, which its change may keep
      // though the farm has since moved that week (#643).
      booked: bookedDay(order),
    } });
    this.keepBooked();
    // Held and capped under each line's current SKU, the one its row
    // carries (#287). Its gift cards stay as they are (#1029, step 4).
    this.stock.held = heldOf(order.lines.filter((l) => !l.giftCard),
      this.aliases);
    for (const [sku, qty] of Object.entries(this.stock.held)) {
      this.hold({ sku, qty });
    }

    const who = await me().catch(() => ({}));
    const customer = (who && who.customer) || {};

    // The orders answer just named the customer: signed in (#521).
    this.hideSignInPrompt();

    // The orders answer just named the customer, so a cached /api/me
    // that says signed out is stale (the header shows Sign in while
    // the account's own answers come): forgotten, so the next page
    // asks again. The order's own address fills the form either way
    // (#284); the edit keeps the record's whatever is sent.
    if (who && who.signedIn === false) forget();

    this.update({ group: customer.discountGroup || null });
    // The perks the order was priced with that the account still holds,
    // as the server prices the change (lib/edit.mjs). With no answer
    // from /api/me, those of the order; the server has the last word.
    const holds = Array.isArray(customer.perks)
      ? customer.perks.map((p) => p.type) : null;

    this.update({ perks: ((order.totals && order.totals.perks) || [])
      .filter((type) => !holds || holds.includes(type))
      .map((type) => ({ type })) });
    this.update({ pass: order.pass || null });
    this.update({ passFee: !!(order.pass && order.passWaivesFee) });

    const saved = this.draft.load();

    this.restore(saved ? saved.payload : {
      customer: {
        ...order.customer, email: order.customer.email || customer.email,
      },
      lines: order.lines.map((l) => (l.giftCard ? l
        : { sku: l.sku, qty: l.qty })),
      fulfilment: order.fulfilment,
      code: order.code,
    });

    const banner = document.getElementById("order-editing");

    // Draft wording.
    banner.textContent = `You're changing order ${order.id}. You pay ` +
      "only the difference, or we refund it.";
    banner.hidden = false;
    for (const heading of document.querySelectorAll(
      ".page-heading h1, [data-topbar-title]"
    )) {
      heading.textContent = "Change your order";
    }
    this.saveButton.addEventListener("click", (e) => this.submit(e));

    this.dates.load();
    // A member's change is offered the group's rounds (#749).
    if (customer.memberGroup || (who && who.member)) this.editRounds();
    this.applyCode({ quiet: true });
    this.refresh();
    this.stock.start();
    this.payment.start();
  }

  // The Delivery day select of an order on a Thursday the farm has
  // since moved shows that Thursday, marked "(as booked)", and selects
  // it unless the customer chooses another day (#643). Past its cutoff
  // it stays: a refresh of the lists must never put another day in
  // its place, and the server then refuses the change in its own words.
  keepBooked() {
    const { booked } = this.state.editing;

    if (!booked) return;

    const cutoff = cutoffFor(booked, this.state.terms).getTime();

    this.dates.shown = (method, list) => method === "delivery"
      ? keptDelivery(list, booked,
        new Date(Math.min(this.dates.now().getTime(), cutoff)),
        this.state.terms)
      : list;
  }

  // Whether the order's own delivery day has passed its cutoff: the
  // server refuses any change then (lib/account.mjs canChange), so the
  // page sends it for that refusal rather than offer other days.
  bookedClosed(payload) {
    const booked = this.state.editing && this.state.editing.booked;

    return Boolean(booked) && payload.fulfilment.method === "delivery"
      && payload.fulfilment.date === booked
      && this.dates.now().getTime()
        > cutoffFor(booked, this.state.terms).getTime();
  }

  // A line the paid order holds. An archived one's row shows, and its
  // quantity can fall but never rise past what is held (6305650920):
  // the line stays in the order rather than vanishing and being
  // refunded on save.
  hold({ sku, qty }) {
    const input = this.form.querySelector(`[data-qty="${CSS.escape(sku)}"]`);
    const row = input && input.closest(".order-item[data-archived]");

    if (!row) return;
    row.dataset.held = "";
    input.dataset.max = String(qty);
  }

  // Changing a paid order: with nothing to pay, Save changes stands in
  // for the payment section. The cart shows what is paid and the
  // difference (cart.js renderEdit).
  renderEdit(total) {
    if (!this.state.editing) return;

    const { held, kept } = this.state.editing;
    const diff = total - (held - kept);

    this.payment.root.hidden = diff <= 0;
    this.saveButton.hidden = diff > 0;
    // The card's own Pay button shows only with the card chosen.
    this.submitButton.hidden = diff <= 0
      || this.payment.state.dataset.cardOpen !== "true";
  }

  // The remove icon on a cart line takes every unit of that product
  // out.
  remove(sku) {
    const input = qs(this.form, `[data-qty="${CSS.escape(sku)}"]`);

    if (!input) return;
    this.setQty(input, 0);
    this.changed();
  }

  // Clear cart, confirmed (#531): every line out, and the draft saved
  // with none, so the header, another tab and the account's copy empty
  // too. The way, the details and a code stay.
  clear() {
    for (const input of all(this.form, "[data-qty]")) this.setQty(input, 0);
    this.gifts.clear();
    this.changed();
  }

  // A pick in the cart's switch sets the page's radio, as a click on
  // its card would, less the scroll to its fields: the customer is in
  // the cart, not at the section (#203).
  pickWay(method) {
    const radio = qs(this.form, `[name='method'][value='${method}']`);

    if (!radio || radio.checked) return;
    radio.checked = true;
    this.quietMethod = true;
    radio.dispatchEvent(new Event("change", { bubbles: true }));
    this.quietMethod = false;
  }

  // Proceed to checkout (#706): to the next thing the order still
  // needs, in the page's order. The way's own fields first, with their
  // messages, the same for all three ways; then Contact information,
  // with its messages; then Payment, until the card is entered (or
  // nothing is left to pay); then Place your order. The cart says why
  // when the button cannot go on, and never calls this.
  async proceed() {
    const check = this.check(this.collect());
    const errors = check.ok ? {} : check.errors;
    const only = (test) => Object.fromEntries(
      Object.entries(errors).filter(([key]) => test(key))
    );
    const way = only((key) => /^(fulfilment|onfarm|delivery)\./.test(key));
    const contact = only((key) => key.startsWith("customer."));

    if (Object.keys(way).length) {
      this.showErrors(way, { hint: true });

      return;
    }
    if (Object.keys(contact).length) {
      this.showErrors(contact);

      return;
    }
    if (!await this.payment.complete()) {
      this.goTo(document.getElementById("payment"), "legend");

      return;
    }

    const place = [this.submitButton, this.saveButton]
      .find((button) => !button.hidden && !button.disabled);

    this.goTo(document.getElementById("confirm"), place || "legend");
  }

  // The errors on the page, brought into view: the first field focused,
  // or, for a group with no focus of its own (the pickup times) or a
  // list of dates (#703), its first choice. `options` go to Errors.
  showErrors(errors, options) {
    this.errors.show(errors, {
      ...options,
      focusIn: (field) => {
        if (field.hasAttribute("data-dates")
          || document.activeElement !== field) {
          qs(field, "input:not([disabled])")?.focus({ preventScroll: true });
        }
      },
    });
  }

  // A section brought into view, smoothly, and `focus` focused in it: a
  // selector or an element. The focus moves first: WebKit ends a smooth
  // scroll early when the focus moves during it (#1013).
  goTo(section, focus) {
    const el = typeof focus === "string" ? qs(section, focus) : focus;

    el.focus({ preventScroll: true });
    el.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  wire() {
    this.form.addEventListener("input", () => {
      this.changed();
      this.revalidate();
    });
    this.form.addEventListener("change", (e) => {
      this.changed();
      this.revalidate();
      if (e.target.name === "method" && !this.quietMethod) {
        this.revealMethod();
      }
      if (e.target.name === "customer.marketing" && e.target.checked) {
        celebrate(e.target);
      }
    });
    this.form.addEventListener("submit", (e) => this.submit(e));
    this.form.addEventListener("click", (e) => this.step(e));

    // Blur normalises whatever was typed into a quantity box.
    this.form.addEventListener("focusin", (e) => {
      if (e.target.matches("[data-qty]")) this.typing = e.target;
    });
    this.form.addEventListener("focusout", (e) => {
      if (e.target.matches("[data-qty]")) {
        this.typing = null;
        this.setQty(e.target, this.qty(e.target));
        this.refresh();
      }
      this.revalidate(e.target);
    });

    wirePhone(this.form);

    // The rail's Cart link, the header's cart link and #order-cart in
    // the URL bring the cart into view and focus it at every width
    // (#337, #402).
    document.getElementById("order-nav")
      ?.querySelector("a[href='#order-cart']")
      ?.addEventListener("click", (e) => {
        e.preventDefault();
        this.cart.show({ smooth: true, ring: true });
      });
    window.addEventListener("hashchange", () => {
      if (location.hash === "#order-cart") this.cart.show({ smooth: true });
    });
    if (location.hash === "#order-cart") this.cart.show();

    watchSections();
  }

  changed() {
    this.refresh();
    this.draft.save(this.collect());
    // A change after a payment attempt began means the next attempt
    // must not reuse that attempt's keys (the order may differ).
    this.draft.touch();
  }

  // Stock changed under the cart: quantities were already brought into
  // line by Stock; say so, and let a submission in flight stop.
  stockMoved(notice) {
    this.moved = true;
    this.stockNotice.textContent = notice;
    this.stockNotice.hidden = false;
    this.stockNotice.scrollIntoView({ block: "nearest", behavior: "smooth" });
    this.changed();
  }


  // Quantity controls.

  qty(input) {
    const n = parseInt(String(input.value).replace(/\D/g, ""), 10);

    return Number.isFinite(n) ? Math.min(99, Math.max(0, n)) : 0;
  }

  // Both the property and the attribute, so CSS can see the state.
  setQty(input, n) {
    const value = String(n);

    input.value = value;
    input.setAttribute("value", value);
  }

  step(e) {
    const button = e.target.closest("[data-step]");

    if (!button) return;

    const box = button.closest(".order-qty");
    const input = qs(box, "[data-qty]");
    const was = this.qty(input);
    const max = Number(input.dataset.max) || 99;
    const next = Math.min(max, Math.max(0, was + Number(button.dataset.step)));

    this.setQty(input, next);
    pulse(input, "order-qty-tick");

    if (was === 0 && next > 0) {
      qs(box, ".order-qty-step [data-step='1']").focus();
    } else if (next === 0) {
      button.closest(".order-item").focus();
    }

    // The first item into an empty cart opens the pane on its own for
    // a restored draft; an Add has its own say (added() below).
    this.adding = next > was;
    this.changed();
    if (this.adding) {
      const item = this.index.get(input.dataset.qty);

      if (item) this.cart.added(input.dataset.qty, item.lineName);
    }
    this.adding = false;
  }


  // The way chosen, as its card's radio names it: onfarm, scheduled,
  // delivery or group (#749).
  way() {
    const checked = qs(this.form, "[name='method']:checked");

    return checked ? checked.value : "";
  }

  // The way as the order is priced and posted: Group orders is a
  // pickup day at the group's round, as the server stores one.
  method() {
    // Emailed gift cards alone go by email (#1029, step 4).
    if (this.gifts && this.gifts.emailOnly(this.lines().length)) {
      return "email";
    }

    const way = this.way();

    return way === "group" ? "scheduled" : way;
  }

  lines() {
    return all(this.form, "[data-qty]")
      .map((input) => ({ sku: input.dataset.qty, qty: this.qty(input) }))
      .filter((line) => line.qty > 0);
  }

  // Lines with their catalog entries, for rules that need the group.
  lineDetails() {
    return this.lines().map((line) => ({
      ...line, groupKey: this.index.get(line.sku).groupKey,
    }));
  }

  // The order's totals (form/pricing.mjs totalsArgs).
  totals() {
    const s = this.state;

    return computeTotals(totalsArgs({
      lines: this.lines(),
      method: this.method(),
      index: this.index,
      money: this.money,
      group: s.group,
      code: s.code,
      lock: this.lock(),
      zip: qs(this.form, "[data-field='delivery.zip']").value,
      area: s.terms.area,
      pass: s.pass,
      passFee: s.passFee,
      editing: s.editing,
      credit: s.credit,
      giftCard: s.giftCard,
      use: this.use(),
      perks: this.perkTypes(),
      giftCards: this.gifts.total(),
    }));
  }

  // Looks the typed code up by its hash. A known one becomes
  // `this.state.code` and shows in the totals; the joke starts its clock;
  // anything else is ignored by the server, and the cart's note says
  // so (cart.js codeResult).
  async applyCode({ quiet = false } = {}) {
    const typed = normalizeCode(this.cart.codeValue());
    const accepted = (text) => this.cart.codeResult({
      text, tone: "good", accepted: true,
    });

    this.cart.setCodeValue(typed);
    // Apply pressed: whatever is on now was typed.
    if (!quiet) this.update({ groupLinked: false });

    // Apply with the field empty takes the code off again, and a pass
    // with it; a change keeps the pass its order was placed with.
    if (!typed) {
      this.cart.stopJoke();
      this.update({ code: null });
      if (!this.state.editing) {
        this.update({ pass: null });
        this.update({ passFee: false });
      }
      this.cart.codeResult();
      this.refresh();

      return;
    }

    if (typed === JOKE_CODE) {
      this.update({ code: null });
      this.cart.startJoke();
      accepted("Code applied.");
      this.refresh();

      return;
    }

    const hash = await sha256(typed);
    const found = this.codes.find((c) => c.hash === hash);

    if (found) {
      this.cart.stopJoke();
      this.update({
        code: { code: typed, label: found.label, off: found.off },
      });
      accepted(`Code applied: $${found.off} off.`);
      this.refresh();

      return;
    }

    // A buying group's code (#471): the server says what it unlocks.
    // Only its own shape, six characters or more, is worth a request.
    const member = this.state.editing || typed.length < 6
      ? { ok: false }
      : await this.applyGroup(typed);

    // Cancel in the join dialog (#495, decision 5): the code stays in
    // the box, unapplied, and nothing is said.
    if (member.declined) {
      this.cart.codeResult();
      this.refresh();

      return;
    }
    if (member.ok) {
      // James's wording (2026-10-26, through the coordinator); a
      // member typing the code again is told so (#495, approved). A
      // member of another group gets its prices for this order only
      // (draft).
      accepted(member.already ? "You're already in the group."
        : member.elsewhere ? "Code applied to this order. You stay in your " +
          "own group."
          : "Code applied. Welcome to the group!");
      this.refresh();

      return;
    }

    const pass = this.state.editing
      ? { ok: false } : await this.applyPass(typed);

    // James's wording (6333286808, and on #182 since): the minimum is
    // the live one from data/delivery.json; a code that waives the fee
    // says only "Applied.", as the fee cell already shows $0.
    if (pass.ok) {
      accepted(this.state.passFee ? "Applied."
        : "Applied: this order can be delivered under the " +
          `$${this.money.deliveryMinimum} minimum.`);
    } else if (!quiet) {
      // The code that was on stays on. Every code refused says only
      // this (James, on #182). The rate limit's "wait a few minutes"
      // stays until the next Apply instead of fading, though the field
      // still folds (#532).
      this.cart.codeResult({
        text: pass.message || "That code isn't valid.", refused: true,
        stays: !!pass.limited,
      });
    }
    this.refresh();
  }

  // Asks the server whether a typed code is a pass (#182). Only the
  // pass shape, eight letters and digits, is worth a request.
  // -> { ok, message? }; an accepted one becomes `this.state.pass`.
  async applyPass(value) {
    const raw = String(value || "").replace(/[^A-Z0-9]/gi, "").toUpperCase();

    if (raw.length !== 8) return { ok: false };

    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    // The submission's key: a pass it holds, after a declined card and
    // a reload, is still its own.
    const holder = encodeURIComponent(this.draft.key());
    const { ok, status, data } = await api(
      `/api/pass?code=${encodeURIComponent(code)}&holder=${holder}`
    ).catch(() => ({ ok: false, data: null }));

    if (ok) {
      this.update({ pass: code });
      this.update({ passFee: !!(data && data.waivesFee) });
    }

    // `limited`: the server's rate limit answered, not the pass.
    return { ok, limited: status === 429, message: data && data.message };
  }

  // Takes a pass the server refused off the order and says why by the
  // code box, as a code refused on Apply would.
  dropPass(message) {
    this.update({ pass: null });
    this.update({ passFee: false });
    this.cart.codeResult({ text: message });
    this.refresh();
  }

  // Asks the server what a buying group's code unlocks (#471), or,
  // with no code, what the signed-in account's group is. An accepted
  // answer unlocks the group. A code, typed or linked, for a group the
  // customer isn't in asks first in the join dialog (#495, decision
  // 5); Cancel unlocks nothing.
  // -> { ok, already?, elsewhere?, declined?, message? }.
  async applyGroup(code) {
    const { ok, data } = await api("/api/group", {
      method: "POST", body: code ? { code } : {},
    }).catch(() => ({ ok: false, data: null }));
    const found = !!(ok && data && data.group);
    const already = !!(data && data.already);
    const elsewhere = !!(data && data.elsewhere);
    const asks = found && !!code && !already && !elsewhere
      && !this.state.joinConfirmed.has(normalizeCode(code));

    if (asks) {
      if (!(await confirmJoin(data.group.name))) {
        return { ok: false, declined: true };
      }
      this.update({ joinConfirmed: new Set([
        ...this.state.joinConfirmed, normalizeCode(code),
      ]) });
    }
    if (found) this.unlockGroup(data, code || null);

    return {
      ok: found, already, elsewhere, message: data && data.message,
    };
  }

  // The group's place and series join the model and its rounds the
  // pickup list, its member prices set the totals, and the order carries
  // the code (or, for a member signed in, nothing: the server knows).
  unlockGroup(data, code) {
    this.update({ member: data.group });
    this.update({ groupCode: code });
    this.update({ credit: Number(data.credit) || 0 });
    this.offerRounds(data);
    this.draft.save(this.collect());
  }

  // The group's place and series join the model and its rounds Group
  // orders (#749). A draft's or a paid order's round, waiting for
  // them, is chosen there, under Group orders.
  offerRounds(data) {
    this.update({ roundGroup: data.group });
    this.update({ terms: withPlaces(this.state.terms, this.raw, data.group) });
    this.dates.addRounds(data.dates || [], data.group.series);

    const wanted = this.state.wantedOccurrence;

    this.refresh();
    if (wanted && String(wanted).startsWith(`${data.group.series}-`)) {
      // Chosen now if the lists are here, or as they come (want).
      this.update({ wantedOccurrence: null });
      this.dates.want("group", wanted);
      qs(this.form, "#method-group").checked = true;
      this.refresh();
    } else if (wanted && this.dates.choose(wanted)) {
      this.update({ wantedOccurrence: null });
    }
  }

  // A change to a member's paid order (#749): the group's rounds are
  // offered under Group orders, as on a new order, while the prices and
  // credit stay as the order has them (startEdit).
  async editRounds() {
    const { ok, data } = await api("/api/group", {
      method: "POST", body: {},
    }).catch(() => ({ ok: false, data: null }));

    if (ok && data && data.group) this.offerRounds(data);
  }

  // The member price while it holds (form/pricing.mjs lockOf).
  lock() {
    return lockOf({ member: this.state.member, ...this.pricedOn() });
  }

  // The balances the customer chose (#1029), from the credit box in
  // Place your order (form/balances.js). A change to a paid order uses
  // none.
  use() {
    return this.state.editing ? null : chosenBalances(this.form);
  }

  // The order's `use` while the credit box is shown, checked or not
  // (2026-12-15: only when checked), so an order from an account with
  // no credit posts as it always has.
  useField() {
    const use = this.use();

    return use ? { use } : {};
  }

  // The one credit box while the account holds any, none while a paid
  // order is being changed or the cart holds gift cards alone.
  renderBalances() {
    const s = this.state;

    // Credit pays for no gift card: alone, they leave it nothing to pay.
    const any = !!this.gifts && this.gifts.count() > 0;

    drawBalances(this.form, {
      held: { credit: s.credit, giftCard: s.giftCard },
      shown: s.signedIn && !s.editing,
      cards: { any, only: any && this.lines().length === 0 },
    });
  }

  // The account's balances in the payment section (#471, #1029): what
  // they cover and what is left to pay. Covering the whole order, they
  // are the payment: the card and the wallets step aside and the
  // button places the order with nothing to charge.
  renderCredit(totals) {
    const note = qs(this.form, "[data-credit-note]");

    if (!note) return;

    const used = ((totals && totals.credit) || 0)
      + ((totals && totals.giftCard) || 0);
    // A family order (#514) has nothing to pay either, and places the
    // same way.
    const family = !!totals && totals.discountPerk === "family"
      && totals.total === 0;
    const covered = family || (used > 0 && totals.total === 0);

    note.hidden = used === 0 && !family;
    if (family) {
      // Approved by James (#514, 2026-11-02).
      note.textContent = "There's nothing to pay on this order.";
    } else if (used > 0) {
      note.textContent = balanceNote(used, totals.total);
    }
    if (covered !== this.covered) {
      this.covered = covered;
      this.payment.setCovered(covered);
      this.submitLabel();
    }
  }

  // A code the server refused at submission (replaced since the page
  // applied it): the group comes off, its pickup with it, and the
  // words go by the code box, as for a pass.
  dropGroup(message) {
    this.update({ member: null });
    this.update({ roundGroup: null });
    this.update({ groupCode: null });
    this.update({ credit: this.state.ownCredit || 0 });
    this.update({ terms: withPlaces(this.state.terms, this.raw) });
    this.dates.dropExtra();
    if (message) this.cart.codeResult({ text: message });
    this.refresh();
    this.draft.save(this.collect());
  }

  // A group's round refused as the customer isn't in the group (#749
  // item 9): Group orders comes off, as the account no longer offers
  // it, and the words go by Pay, where the customer is. Under a field
  // they would go at the next revalidate, whose check has no such
  // error.
  notMember(errors) {
    this.dropGroup();
    this.payment.fail(errors["fulfilment.method"]);
  }

  // The money rules the page holds the order to (form/pricing.mjs
  // rulesOf).
  rules() {
    return rulesOf({
      money: this.money, pass: this.state.pass, perks: this.perkTypes(),
    });
  }

  // The customer's perk types (form/pricing.mjs perkTypesOf).
  perkTypes() {
    return perkTypesOf(this.state.perks);
  }

  // Everything derived from the current field values.

  refresh() {
    // First: an empty list unchooses scheduled pickup, and the rest
    // reads the way that leaves.
    this.renderScheduledCard();
    this.renderGroupCard();

    const method = this.method();
    const way = this.way();

    this.renderBalances();

    const totals = this.totals();

    this.renderWindows();
    this.renderCredit(totals);

    for (const input of all(this.form, "[data-qty]")) {
      const qty = this.qty(input);
      const box = input.closest(".order-qty");
      // A box being typed in stays open at 0 or blank: an empty box
      // hides its stepper, which would blur the box and lose what the
      // customer types after clearing it. Leaving it settles the state.
      const state = qty > 0 || input === this.typing ? "active" : "empty";

      if (box.dataset.qtyState !== state) box.dataset.qtyState = state;
      qs(box, "[data-step='-1']").setAttribute(
        "aria-label", qty === 1 ? "Remove" : "One fewer"
      );
    }

    for (const body of all(this.form, "[data-method-body]")) {
      body.toggleAttribute("inert", body.dataset.methodBody !== way);
    }

    // Delivery needs a phone for the driver; the rest can do without.
    const phone = qs(this.form, "[data-field='customer.phone']");

    phone.required = method === "delivery";
    qs(this.form, "[data-phone-optional]").hidden = method === "delivery";

    this.renderCart(totals, method);
    this.renderZipNote();
  }

  // What the cart shows, from the totals (lib/summary.mjs), and what
  // the form keeps for itself: the payment's amount, the submit
  // button's label, the header's count and the Delivery card's own
  // warning.
  renderCart(totals, method) {
    const lines = this.lines();
    const count = lines.reduce((n, line) => n + line.qty, 0)
      + this.gifts.count();
    const s = summarize({
      totals, method, money: this.rules(), count, lines, index: this.index,
    });

    // Gift cards alone have no subtotal (#1029, step 4).
    if (!lines.length && this.gifts.count()) s.subtotal = "";

    // The cart's switch has the three ways everyone has; Group orders,
    // chosen on its card, is named on the switch's button (#749).
    // Emailed gift cards alone need none.
    const way = method === "email" ? "email" : this.way();

    this.gifts.render(lines.length);

    this.cart.render(s, {
      method: way,
      ways: {
        scheduled: !!this.dates.lists && this.dates.lists.scheduled.length > 0,
        name: way === "group" ? "Group orders" : "",
      },
      edit: this.state.editing
        ? { ...this.state.editing, total: totals.total } : null,
      locked: !!(this.stock && this.stock.locked),
      down: !!(this.stock && this.stock.down),
      adding: !!this.adding,
    });
    this.total = totals.total;
    this.payment.setAmount(this.amount());
    this.submitLabel();
    this.renderEdit(totals.total);
    // The header's Order link shows the same count; a change to a paid
    // order is not the cart.
    if (!this.state.editing) announceCart(count);

    const short = qs(this.form, "[data-delivery-short]");

    if (short.textContent !== s.deliveryShort) {
      short.textContent = s.deliveryShort;
    }
    short.hidden = !s.deliveryShort;
  }

  // The Pickup days card from the list: its Where counts the locations
  // the list reaches, "2 locations (map)" (#534), the map link as
  // built, so a focused one stays focused; an empty list says so and
  // the card cannot be chosen; the lists not yet here leave it as
  // built.
  renderScheduledCard() {
    const lists = this.dates.lists;
    const radio = qs(this.form, "#method-scheduled");
    const facts = qs(this.form, "[data-scheduled-facts]");

    if (!lists || !radio || !facts) return;

    const choices = lists.scheduled;
    const none = !choices.length;
    const count = qs(facts, "[data-scheduled-count]");

    if (!none) {
      const text = locationsLabel(locationCount(choices));

      if (count.textContent !== text) count.textContent = text;
    }
    facts.hidden = none;
    qs(this.form, "[data-scheduled-none]").hidden = !none;
    radio.disabled = none;
    if (none && radio.checked) qs(this.form, "#method-onfarm").checked = true;
    this.links.chooseSeries();
  }

  // The Group orders card (#749): shown only while a group's rounds
  // are offered, its When and Where from the group's series and place
  // in the model, never typed into the page. A round open: "Every
  // other Sunday, 8:30 – 9:00 AM" and the earliest round's orders-close
  // line atop its body. None open: "· no open group order" on its
  // heading, the day the next opens (or "Not currently scheduled") for
  // its When, and it can't be chosen. Until the lists come it reads as
  // open, its body saying "Loading group orders…".
  renderGroupCard() {
    const g = this.state.roundGroup;
    let wrap = qs(this.form, "[data-group-way]");

    if (!g) {
      if (wrap) {
        if (qs(wrap, "#method-group").checked) {
          qs(this.form, "#method-onfarm").checked = true;
        }
        wrap.remove();
      }

      return;
    }
    if (!wrap) {
      const tpl = document.getElementById("tpl-group-way");

      if (!tpl) return;
      qs(this.form, ".order-methods").appendChild(tpl.content.cloneNode(true));
      wrap = qs(this.form, "[data-group-way]");
      if (this.dates.lists) {
        this.dates.fill(qs(wrap, "[data-dates='group']"),
          this.dates.lists.group || []);
      }
    }

    const radio = qs(wrap, "#method-group");

    const lists = this.dates.lists;
    const rounds = lists ? lists.group || [] : null;
    const open = rounds ? rounds.length > 0 : true;
    const { model, timeZone } = this.state.terms;
    const series = g.series && model.seriesOf(g.series);
    const loc = model.location(g.location);
    const title = qs(wrap, ".order-method-title");
    const when = open && series ? roundsWhen(series)
      : nextRoundOpens(series, this.dates.now(), timeZone);
    const where = loc ? loc.short || [loc.name, loc.city]
      .filter(Boolean).join(", ") : "";
    const set = (el, text) => {
      if (el.textContent !== text) el.textContent = text;
    };

    const heading = `Group orders${open ? "" : " · no open group order"}`;

    if (title.textContent !== heading) title.textContent = "Group orders";
    if (title.textContent !== heading) {
      const note = document.createElement("span");

      note.className = "order-method-closed";
      note.textContent = " · no open group order";
      title.appendChild(note);
    }
    set(qs(wrap, "[data-group-when]"), when);
    set(qs(wrap, "[data-group-where]"), where);
    // The close notice, Delivery's countdown to the round's cutoff
    // (#749), is the date lists' to write and keep counting.
    this.dates.noteGroup();
    radio.disabled = !open;
    if (!open && radio.checked) qs(this.form, "#method-onfarm").checked = true;
  }

  // The chosen pickup day's windows, one radio each, from the farm's
  // schedule (W11d), each on its own line with its times in full
  // (#616). The time chosen carries over to a new day that has it;
  // otherwise none is chosen until the customer chooses one (#706).
  renderWindows() {
    const box = qs(this.form, "[data-windows]");
    const select = qs(this.form, "[data-dates='onfarm']");

    if (!box || !select) return;

    const lists = this.dates.lists;
    const day = lists && (lists.onfarm || [])
      .find((d) => d.date === select.value);
    const windows = day ? day.windows : [];
    const key = `${select.value} ${windows.map((w) => w.id).join(" ")}`;

    if (box.dataset.key === key && !this.state.wantedWindow) return;

    const checked = qs(box, "input:checked");
    const current = this.state.wantedWindow || (checked && checked.value);
    const pick = windows.some((w) => w.id === current) ? current : null;

    box.dataset.key = key;
    box.textContent = "";
    if (!windows.length) {
      const none = document.createElement("p");

      none.className = "order-windows-none";
      none.textContent = lists ? "No pick-up times on this day."
        : "Loading times…";
      box.appendChild(none);
    }
    for (const w of windows) {
      const node = document.getElementById("tpl-window").content
        .cloneNode(true);
      const input = qs(node, "input");
      const text = qs(node, "label");

      input.id = `onfarm-window-${w.id.replace(/\D/g, "")}`;
      input.value = w.id;
      input.checked = w.id === pick;
      text.htmlFor = input.id;
      setWhole(text, windowLabel(w));
      box.appendChild(node);
    }
    if (lists) this.update({ wantedWindow: null });
  }

  // The dialog's choice, put on the form; the customer pays again with
  // the same button (U1).
  useLapsed({ method, date, window }) {
    const select = qs(this.form, `[data-dates="${method}"]`);
    const status = document.querySelector("[data-lapsed-status]");
    // A group's round (#749) is a pickup at its place, as a pickup
    // day's is.
    const pickup = method === "scheduled" || method === "group";
    const place = pickup
      && pickupAt({ occurrence: date }, this.placedCtx());

    if (pickup) this.dates.choose(date);
    else if (select) select.value = date;
    if (window) this.update({ wantedWindow: window });
    this.refresh();
    this.errors.clear();
    this.draft.save(this.collect());

    const chosen = pickup && this.dates.occurrence(date);
    const day = label(chosen ? chosen.date : date);
    const times = window && windowLabel(pickupTimes({ window }));

    if (status) {
      // A round by its date as the group lists it (#761, 1b).
      status.textContent = `${method === "group"
        ? `Your group order is now for ${(chosen && chosen.label) || day}`
        : method === "onfarm" ? `Pickup is now ${day}, ${times}`
          : pickup ? `Pickup is now ${day}, ${place}`
            : `Delivery is now ${day}`}. Pay again to place your order.`;
      status.hidden = false;
    }

    const pay = [this.submitButton, this.saveButton]
      .find((button) => !button.hidden)
      || qs(document.getElementById("payment"), "legend");

    pay.focus();
  }

  // The dialog's other way: to the choice of ways, which the customer
  // makes themselves.
  otherWay(method) {
    const other = qs(this.form, `[name="method"]:not([value="${method}"])`);

    document.getElementById("pickup").scrollIntoView({ block: "start" });
    if (other) other.focus({ preventScroll: true });
  }

  // A 409: what was chosen lapsed. The fresh list goes on the form and
  // the dialog offers it (U1, U3).
  // `way` is the form's: a group's round lapsed is offered the group's
  // rounds still open (#749), a pickup day the other pickups.
  lapse(way, dates) {
    const method = way;

    this.dates.replace(method, dates);

    const lists = this.dates.lists;
    const list = ["scheduled", "group"].includes(method)
      ? (lists && lists[method]) || this.dates.scheduled(dates) : dates;

    this.lapsed.open(method, list, this.submitButton.hidden ? null
      : this.submitButton);
  }

  revealMethod() {
    const body = qs(this.form, `[data-method-body="${this.way()}"]`);

    if (!body) return;

    setTimeout(() => {
      const field = qs(body, "select, input");

      if (field) {
        field.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }, 240);
  }


  renderZipNote() {
    const zip = qs(this.form, "[data-field='delivery.zip']");
    const note = qs(this.form, "[data-zip-note]");
    const info = zipInfo(zip.value, this.state.terms.area);
    const bad = disallowedFor(this.lineDetails(), info.state);

    note.classList.remove("text-danger-emphasis");

    if (info.status === "outside") {
      note.textContent = "That's outside our delivery area. On-farm pickup " +
        "and our pick-up days are open to everyone.";
      note.classList.add("text-danger-emphasis");
    } else if (info.status === "unlisted") {
      note.textContent = "A little outside our usual area: delivery is " +
        `$${this.money.outsideAreaFee} more. If we can't get to your ` +
        "address, we'll call, text, or email you.";
    } else if (bad.length) {
      note.textContent = "We can only deliver " +
        `${info.state.onlyGroups.join(" and ")} to ${info.state.name} ` +
        "for now. Remove the chicken, or choose pickup.";
      note.classList.add("text-danger-emphasis");
    } else if (info.state && info.state.note) {
      note.textContent = info.state.note;
    } else {
      note.textContent = "";
    }
  }

  // The payload as the server expects it.

  collect() {
    const value = (key) => {
      const el = qs(this.form, `[data-field="${key}"]`);

      if (!el) return "";
      if (el.type === "checkbox") return el.checked;
      if (el.type === "radio" || el.getAttribute("role") === "radiogroup") {
        // A group drawn from the lists (the pickup times) may have no
        // radios yet.
        const first = el.getAttribute("name") ? el : qs(el, "input");
        const checked = first
          && qs(this.form, `[name="${first.name}"]:checked`);

        return checked ? checked.value : "";
      }

      return el.value;
    };
    // Group orders posts as a pickup day at its round (#749).
    const chosen = this.way();
    const way = this.method();
    const dateSelect = qs(this.form, `[data-dates="${way}"]`);
    // Scheduled pickup stores its occurrence, which holds the date; the
    // picker's value is the occurrence id.
    const picked = way === "scheduled" ? this.dates.scheduledValue(chosen)
      : dateSelect ? dateSelect.value : "";

    return {
      formVersion: this.form.dataset.version,
      customer: {
        firstName: value("customer.firstName"),
        lastName: value("customer.lastName"),
        email: value("customer.email"),
        phone: value("customer.phone"),
        contact: value("customer.contact"),
        // A customer on the list is not shown the box (news/hide.js),
        // so a hidden one says nothing. Unticked never changes a
        // record that says yes (records.mjs) either way.
        marketing: !qs(this.form, "[data-farm-list-block]")?.hidden
          && value("customer.marketing") === true,
      },
      lines: [...this.lines(), ...this.gifts.lines()],
      fulfilment: {
        method: way,
        ...(way === "scheduled" ? { occurrence: picked } : { date: picked }),
        onfarm: {
          window: value("onfarm.window"),
        },
        // Never names the group's place (#626): an edit of an order
        // that went there keeps it.
        delivery: postedDelivery({
          address1: value("delivery.address1"),
          address2: value("delivery.address2"),
          town: value("delivery.town"),
          zip: value("delivery.zip"),
          cooler: value("delivery.cooler"),
          notes: value("delivery.notes"),
        }),
      },
      code: this.state.code
        ? this.state.code.code
        : normalizeCode(qs(this.form, "[data-field='code']").value),
      pass: this.state.pass,
      // A buying group's code (#471), when one was typed or linked.
      groupCode: this.state.groupCode,
      // Whether that code came by the group's link (#495).
      ...(this.state.groupCode && this.state.groupLinked
        ? { groupLink: true } : {}),
      // The balances chosen (#1029), only when any is.
      ...this.useField(),
      claimedTotal: this.totals().total,
      website: qs(this.form, "[name='website']").value,
    };
  }

  // Empties the details and address on the form, as a scrub of the
  // draft did (#149), then fills in the signed-in customer's own.
  clearDetails({ prefill = true } = {}) {
    for (const el of all(this.form, DETAIL_FIELDS)) {
      if (!["checkbox", "radio"].includes(el.type)) el.value = "";
    }
    if (prefill) me().then((who) => this.signedIn(who)).catch(() => {});
  }

  // Brings the quantities to the saved draft's lines and leaves every
  // other field as it is: what another tab did to the cart, without
  // touching what is being typed here.
  syncLines() {
    const draft = this.draft.load();
    const lines = (draft && draft.payload && draft.payload.lines) || [];
    const wanted = new Map(
      lines.map((l) => [current(l.sku, this.aliases), l.qty])
    );
    let moved = false;

    for (const input of all(this.form, "[data-qty]")) {
      const qty = Math.min(99, Math.max(0, wanted.get(input.dataset.qty) || 0));

      if (input !== this.typing && this.qty(input) !== qty) {
        this.setQty(input, qty);
        moved = true;
      }
    }
    if (moved) this.refresh();
  }

  // Fills the form from the saved draft. `fresh` first empties the
  // cart, for a draft that replaced the one already shown.
  resume({ fresh = false } = {}) {
    const draft = this.draft.load();

    if (!draft || !draft.payload) return;
    if (fresh) {
      for (const input of all(this.form, "[data-qty]")) this.setQty(input, 0);
      // Details shown before go first (perhaps another account's, now
      // scrubbed), since restore() fills only what the draft holds.
      this.clearDetails({ prefill: false });
    }
    this.restore(draft.payload);
  }

  restore(payload) {
    if (!payload) return;

    const set = (key, v) => {
      const el = qs(this.form, `[data-field="${key}"]`);

      if (!el || v === undefined || v === null) return;
      if (el.type === "checkbox") {
        el.checked = !!v;
      } else if (el.type === "radio" || el.getAttribute("role")) {
        const name = el.getAttribute("name") || qs(el, "input").name;
        const radio = qs(this.form, `[name="${name}"][value="${v}"]`);

        if (radio) radio.checked = true;
      } else {
        el.value = v;
      }
    };
    const c = payload.customer || {};
    const f = payload.fulfilment || {};
    const o = f.onfarm || {};
    const d = f.delivery || {};

    set("customer.firstName", c.firstName);
    set("customer.lastName", c.lastName);
    set("customer.email", c.email);
    set("customer.phone", c.phone);
    formatPhone(this.form);
    set("customer.contact", c.contact);
    set("code", payload.code);
    // A saved draft's pass is asked about again: it may be gone.
    if (payload.pass && !this.state.editing) {
      this.applyPass(payload.pass).then(() => this.refresh());
    }
    // So is a buying group's code (#471): replaced since, it is gone,
    // and the pickup it unlocked with it.
    // Said Join to when it went on the draft: not asked again.
    if (payload.groupCode && !this.state.editing) {
      this.update({ joinConfirmed: new Set([
        ...this.state.joinConfirmed, normalizeCode(payload.groupCode),
      ]) });
      this.applyGroup(payload.groupCode).catch(() => {});
    }

    // A paid order being changed keeps its gift cards as they are.
    this.gifts.restore(payload.lines || [], { fixed: !!this.state.editing });
    for (const line of (payload.lines || []).filter((l) => !l.giftCard)) {
      // A saved cart or a paid order being changed may predate a
      // rename, so either shows its line under the new SKU (2026-12-15,
      // #287: a paid order skipped the aliases, which hid the feet's
      // line from an order placed under their old SKU).
      const sku = current(line.sku, this.aliases);
      const input = qs(this.form, `[data-qty="${CSS.escape(sku)}"]`);

      if (input) this.setQty(input, line.qty);
    }

    // A draft saved before scheduled pickup holds `scituate`, which is
    // scheduled pickup at the drop site.
    const way = f.method === "scituate" ? "scheduled" : f.method;

    if (way) set("fulfilment.method", way);
    // The radios are drawn from the lists when they come.
    this.update({ wantedWindow: o.window || null });

    // A draft saved with the group's delivery ticked (#471, parked in
    // #626) holds the group's place, which is no longer offered: it
    // comes back as an ordinary delivery with the address to type.
    // A paid order being changed keeps its own address.
    const ticked = d.toGroup === true && !this.state.editing;

    for (const key of [
      "address1", "address2", "town", "zip", "cooler", "notes",
    ]) {
      set(`delivery.${key}`, ticked && key !== "notes" ? "" : d[key]);
    }

    // Kept until the real list arrives; fill() honours it if the date
    // is still valid (#284).
    if (way === "scheduled") {
      this.dates.want(way, draftOccurrence(f, this.dropSeries),
        f.method === "scituate" ? this.dropSeries : "");
      // A round of a buying group is not in the lists until the group
      // is unlocked (#471); it is chosen then, under Group orders
      // (#749), or now, if the group's rounds are here already.
      this.update({ wantedOccurrence: f.occurrence || null });
      if (f.occurrence && this.state.roundGroup
        && f.occurrence.startsWith(`${this.state.roundGroup.series}-`)) {
        this.dates.want("group", f.occurrence);
        set("fulfilment.method", "group");
      }
    } else if (way && f.date) {
      this.dates.want(way, f.date);
    }
    showContact(this.form);
  }

  // What the payment section asks of the form (pay.js).

  amount() {
    return amountDue({ total: this.total, editing: this.state.editing });
  }

  referenceId() {
    return this.draft.key();
  }

  paymentReady() {
    this.submitButton.disabled = false;
    this.submitLabel();
  }

  // The customer's details for the card's verification, and the
  // delivery address when there is one.
  billing(payload) {
    const c = payload.customer;
    const d = payload.fulfilment.method === "delivery"
      ? payload.fulfilment.delivery
      : {};

    return {
      firstName: c.firstName, lastName: c.lastName, email: c.email,
      phone: c.phone,
      address1: d.address1 || "", address2: d.address2 || "",
      town: d.town || "", zip: d.zip || "",
      state: d.zip
        ? (zipInfo(d.zip, this.state.terms.area).state || {}).code : "",
    };
  }

  // Validates now and returns the payload the server expects, with
  // its key and attempt, or null after showing the errors. Nothing
  // asynchronous: a wallet must tokenise inside its click.
  check(payload) {
    const s = this.state;
    const check = validateOrder(payload, checkOptions({
      index: this.index, terms: s.terms, now: this.dates.now(),
      editing: s.editing, group: s.group, code: s.code,
      schedule: this.dates.schedule(), lock: this.lock(), credit: s.credit,
      giftCard: s.giftCard, use: this.use(), pass: s.pass, passFee: s.passFee,
      perks: this.perkTypes(), giftCaps: this.giftCaps,
      keepCards: s.editing ? this.gifts.lines() : null,
    }));

    // Group orders posts as a pickup day (#749), so a missing round
    // comes back as a missing day; it is said as a round (#761, 2b).
    const round = payload.fulfilment.occurrence;

    if (!check.ok && check.errors && this.way() === "group" && !round
      && check.errors["fulfilment.occurrence"]) {
      check.errors["fulfilment.occurrence"] = "Choose a group order date.";
    }

    return check;
  }

  // Once errors are showing, each change clears the ones it fixes and
  // rewords the ones it changes; leaving a field shows its own. Before
  // the first attempt nothing is said while the customer fills in.
  revalidate(left = null) {
    if (this.busy || !this.errors.showing()) return;

    const check = this.check(this.collect());

    this.errors.update(check.ok ? {} : check.errors, left);
    this.refresh();
  }

  prepare() {
    if (this.busy) return null;
    // No order is taken while stock is unknown (#333). Shut behind the
    // notice, the notice is brought into view; not yet answered, the
    // press says so rather than nothing (#284).
    if (this.stock.locked) {
      this.stock.warn();
      // James's wording (2026-10-26, through the coordinator).
      if (!this.stock.down) {
        this.payment.fail("We're still checking what's in stock. "
          + "Please try again in a moment.");
      }

      return null;
    }

    const payload = this.collect();
    const check = this.check(payload);
    const status = document.querySelector("[data-lapsed-status]");

    if (status) status.hidden = true;
    // Only the order's own day lapsed, past its cutoff: no dialog of
    // other days, which the server would refuse too. The change goes
    // as it is, and the server's refusal says why (#643).
    const closed = !check.ok && check.status === 409
      && this.bookedClosed(payload);

    if (!check.ok && !closed) {
      // Only the day or time lapsed: the dialog. Before the lists have
      // come there is nothing to offer, so the errors say it.
      if (check.status === 409 && this.dates.lists) {
        this.lapse(this.way(), check.dates);

        return null;
      }
      if (check.dates && this.dates.lists) {
        this.dates.replace(payload.fulfilment.method, check.dates);
      }
      this.errors.show(check.errors);
      this.refresh();

      return null;
    }

    this.errors.clear();
    this.payment.clearError();
    payload.idempotencyKey = this.draft.key();
    payload.attempt = this.draft.attempt();
    this.draft.save(payload);

    return payload;
  }

  // The same with one last look at stock. If the cart had to change,
  // the customer sees why and decides again; nothing is sent.
  async prepareAsync() {
    // Pressed before the dates came: wait for them, rather than check
    // the order against no dates at all and send nothing (#284).
    if (!this.dates.lists) await this.dates.refresh();
    // Pressed before stock answered: wait for that too. Save on a
    // change to a paid order waits on no SDK, so it can be pressed
    // within a moment of the page asking for stock; refused then, it
    // had nothing to say, since the notice only shows once the first
    // load has given up, and Save did nothing (#284). The button spins
    // while it waits.
    if (this.stock.locked && !this.stock.down) {
      this.setBusy(true);
      await this.stock.ready();
      this.setBusy(false);
    }

    const payload = this.prepare();

    if (!payload) return null;

    // The farm may have dropped the time since the page loaded: ask
    // now, before a wallet or Venmo opens (UX's point 2). The server
    // checks again whatever happens here.
    if (await this.dates.refresh()) {
      const again = this.check(payload);

      if (!again.ok && again.status === 409 && !this.bookedClosed(payload)) {
        this.lapse(this.way(), again.dates);

        return null;
      }
    }

    this.moved = false;
    // A last look at stock that fails shuts the page and stops the
    // order (#333).
    if (!await this.stock.refresh({ final: true })) {
      this.stock.warn();

      return null;
    }
    if (this.moved) return null;

    return payload;
  }

  // A wallet's token, or the card's: send it.
  pay(payload, source) {
    return this.deliver({ ...payload, payment: source });
  }

  // Venmo's two steps. The first answers with the PayPal order the
  // button pays; the second captures it and records the order. A draft
  // whose payment already went through (its answer was lost) gets the
  // paid order instead and no PayPal order: it is done, and the button
  // is told so with null, to stop without a word (#253).
  async venmoCreate(payload) {
    this.setBusy(true);

    const outcome = await this.submitter.send({
      ...payload, payment: { method: "venmo", stage: "create" },
    });

    this.setBusy(false);
    if (outcome.kind === "ok" && outcome.data && outcome.data.paypalOrderId) {
      this.draft.markAttempted();

      return outcome.data.paypalOrderId;
    }
    if (outcome.kind === "ok" && outcome.data && outcome.data.orderId) {
      this.paid(outcome.data, payload);

      return null;
    }

    this.settle(outcome, payload);
    throw new Error(outcome.message
      || "We couldn't start the Venmo payment.");
  }

  // `restart`: the capture after the Venmo sheet was reopened on the
  // same PayPal order (#721). The payload is the one the PayPal order
  // was made from, so its attempt is that order's. -> the outcome.
  venmoCapture(payload, paypalOrderId, { restart = false } = {}) {
    return this.deliver({
      ...payload,
      payment: {
        method: "venmo", stage: "capture", paypalOrderId,
        ...(restart ? { restart: true } : {}),
      },
    });
  }

  // Submission and recovery.

  // The main button: the card form.
  // A second press while the first is still checking the dates and the
  // stock (before the button goes busy) is ignored: it would tokenize
  // and send again (#268, rec 7). The server would only dedupe it.
  async submit(e) {
    e.preventDefault();
    if (this.preparing) return;

    crumb("pay.press");

    this.preparing = true;

    let payload;

    try {
      payload = await this.prepareAsync();
    } finally {
      this.preparing = false;
    }

    if (!payload) return;
    // A change with nothing more to pay: no payment at all.
    if (this.state.editing && this.amount() <= 0) {
      await this.deliver(payload);

      return;
    }
    // A member's credit covers the whole order (#471): nothing to
    // charge, and the server checks the ledger again.
    if (this.covered) {
      await this.deliver({ ...payload, payment: { method: "credit" } });

      return;
    }

    let source;

    // Busy from here to the answer, so the spinner runs unbroken.
    this.setBusy(true);
    try {
      source = await this.payment.tokenizeCard(payload);
    } catch (error) {
      this.setBusy(false);
      this.payment.fail(error.message);

      return;
    }
    await this.pay(payload, source);
  }

  // A send that can't get through goes once more, under the same keys,
  // so it can't pay twice. If that one can't either, it stops.
  // -> the outcome, already acted on.
  async deliver(payload) {
    this.setBusy(true);
    this.draft.markAttempted();

    let outcome = await this.submitter.send(payload);

    if (outcome.kind === "retry") {
      await new Promise((resolve) => { setTimeout(resolve, RETRY_DELAY); });
      outcome = await this.submitter.send(payload);
    }

    this.setBusy(false);
    crumb(outcome.kind === "ok" ? "pay.ok" : "pay.failed");

    switch (outcome.kind) {
    case "ok":
      this.paid(outcome.data, payload);
      break;
    case "retry":
      // Draft wording.
      showFailed(this.resultView(), payload,
        "We couldn't reach our payment system.");
      break;
    default:
      this.settle(outcome, payload);
    }

    return outcome;
  }

  // The order is paid: the draft goes, and the page says so.
  paid(data, payload) {
    this.draft.clearPending();
    this.draft.clear();
    if (this.state.editing) {
      location.assign("/account/#orders");

      return;
    }
    announceCart(0);
    showPlaced(this.resultView(), data, payload);
  }

  // Every answer but success and retry: the customer decides again.
  settle(outcome, payload) {
    switch (outcome.kind) {
    case "invalid":
      if (outcome.stock) {
        this.stock.items = outcome.stock;
        this.stock.apply();
      }
      // A code the server refused (#182): it comes off, the totals
      // follow, and the words go by the code box, not under a field.
      if (outcome.errors.pass) {
        this.dropPass(outcome.errors.pass);

        return;
      }
      // A buying group's code the server no longer knows (#471), the
      // same way.
      if (outcome.errors.groupCode) {
        this.dropGroup(outcome.errors.groupCode);

        return;
      }
      // The fields first: showing them clears every slot, the
      // payment's too, so the changed total is said after (#302).
      this.errors.show(outcome.errors);
      if (outcome.errors.total) {
        this.refresh();
        this.payment.fail(outcome.errors.total);
      }
      break;
    case "stale":
      this.lapse(this.way(), outcome.dates);
      break;
    case "notMember":
      this.notMember(outcome.errors);
      break;
    case "declined":
      // The next try is a new attempt: fresh keys for the processor.
      this.draft.nextAttempt();
      this.payment.fail(outcome.message);
      break;
    case "checkout":
      this.draft.nextAttempt();
      this.payment.fail(outcome.message);
      break;
    case "busy":
      this.payment.fail(outcome.message);
      break;
    default:
      if (outcome.locked && this.state.editing) {
        showLocked(this.resultView(), outcome.message,
          `Order ${this.state.editing.id}`, () => this.draft.clear());
        break;
      }
      showFailed(this.resultView(), payload, outcome.message);
    }
  }

  // While an order is sent, the button that sent it spins its egg. A
  // wallet or Venmo has no button of ours on show, so the notice says
  // it instead. The busy flag and the form's pointer-events stop a
  // second press; the button is not disabled, which would dim it.
  setBusy(busy) {
    const shown = [this.submitButton, this.saveButton]
      .find((button) => !button.hidden);

    this.busy = busy;
    this.form.classList.toggle("order-busy", busy);
    this.submitButton.disabled = !busy && !this.payment.ready;
    for (const button of [this.submitButton, this.saveButton]) {
      spin(button, busy && button === shown);
    }
    if (busy && !shown) {
      this.pending.sending();
    } else {
      this.pending.hide();
    }
  }

  // The cart says the total; the button says what it does.
  submitLabel() {
    qs(this.submitButton, ".busy-button-idle").textContent = this.state.editing
      // Draft wording.
      ? `Pay ${dollars(this.amount())} and save`
      : "Place your order";
  }

  // What the placed panel's words read from the page
  // (form/placed.mjs), as it is now.
  placedCtx() {
    return {
      occurrence: (id) => this.dates.occurrence(id),
      drop: this.drop,
      dropSeries: this.dropSeries,
      deliveryWindow: this.state.terms.delivery
        && this.state.terms.delivery.window,
      location: (id) => this.state.terms.model.location(id),
    };
  }

  // What the result panels draw on (form/result.js).
  resultView() {
    return {
      form: this.form,
      pending: this.pending,
      result: this.result,
      contact: this.contact,
      ctx: this.placedCtx(),
      day: today(this.dates.now(), this.state.terms.timeZone),
      signedIn: this.state.signedIn,
      group: this.state.roundGroup,
      item: (sku) => this.index.get(sku),
      total: () => this.totals().total,
    };
  }
}
