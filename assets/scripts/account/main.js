// The account page. Everything is rendered from /api/me and
// /api/account/orders with DOM APIs, never innerHTML, so nothing a
// customer typed can become markup. Sections are tabs keyed by the
// URL hash.

import { drawPerks } from "../order/cart/perk-label.js";
import {
  scheduledChoice, scheduledChoices,
} from "../order/lib/scheduled.mjs";
import {
  pickupTimes, windowLabel,
} from "../order/lib/schedule.mjs";
import "../gift-cards/panel.js";
import { dollars } from "../order/lib/totals.mjs";
import { forgetCustomer } from "../order/draft.js";
import { drawPickupDays, drawRounds } from "../order/pickup-days.js";
import { label, today } from "../order/lib/zoned.mjs";
import { forgetJoined, remember } from "../news/hide.js";
import { drawBalancesHead } from "./balances-head.js";
import { deletionCredit } from "../order/lib/balance-words.mjs";
import { cardWhere } from "../order/lib/gift-lines.mjs";
import { forget, showChick, signOut } from "../session/session.js";
import { api } from "../utils/api.js";
import {
  FAILED, failBusy, isBusy, setBusy, whileBusy,
} from "../utils/busy-button.js";
import { say } from "../utils/contact-link.js";
import { fieldError } from "../utils/field-errors.mjs";
import { announce } from "../utils/maintenance.js";
import {
  confirmHash, isFor, readConfirm, showConfirm,
} from "../utils/email-confirm.js";
import {
  meridiem, setKept, setWhole,
} from "../utils/keep-together.mjs";
import { whileLoading } from "../utils/skeleton.js";
import { Autoplay } from "../video/video.js";
import {
  METHOD, fileName, ordersCsv, receiptsCsv, statusOf,
} from "./lib/history.mjs";
import { paidWith, paidWithLine } from "../order/lib/paid-with.mjs";
import {
  COPIED_MS, LINK_COPIED, LINK_NOT_COPIED, addressLine, joinedLine,
  rounds,
} from "./lib/membership.mjs";
import { showMembership } from "./lib/membership-tab.mjs";
import { orderFromLink } from "./lib/order-link.mjs";
import { watchTabs } from "./tabs-more.js";

const qs = (root, selector) => root.querySelector(selector);
const all = (root, selector) => Array.from(root.querySelectorAll(selector));

// What a gift card line says of its card (criterion 35): whom it is to
// and its send day, or the day its email went. A held card goes after
// the farm's check, in the confirmation's words (#1066). Never its
// code.
const cardState = (line, timeZone) => {
  const g = line.giftCard;

  if (line.held && !g.sentAt) return cardWhere(g, "", true);
  if (g.by !== "email") return `printed for ${g.to}`;
  if (g.sentAt) {
    return `to ${g.to}, sent ${label(today(new Date(g.sentAt), timeZone))}`;
  }

  return `to ${g.to}, by email on ${label(g.on)}`;
};
// A form's busy button (partials/busy-button.html).
const busyButton = (form) => qs(form, ".busy-button");

const total = (items) => (items || [])
  .reduce((s, x) => s + (x.amount || 0), 0);

// A line of text the page writes, each time held to its AM or PM and
// its last two words kept on one line (#593), as bin/orphans/wrap.mjs
// keeps the built pages' prose: each pair in a text-nowrap span, with
// an ordinary space (#598).
const write = (node, text) => {
  setKept(node, text);
};

const el = (tag, className, text) => {
  const node = document.createElement(tag);

  if (className) node.className = className;
  if (text !== undefined) write(node, text);

  return node;
};

const clone = (id) => document.getElementById(id).content.cloneNode(true);

const hour12 = (h) => meridiem(((h + 11) % 12) + 1, h < 12 ? "AM" : "PM");

// The drop site's series code (data/series.json), set by the page.
let dropSeries = "";

// "10:00 – 11:00 AM, at the drop site" or "9:00 AM – 1:00 PM, at
// Foster Farmers’ Market": the window, then the place, as the order
// page reads it.
const at = ({ window, name, series }) => [
  window, `at ${series && series === dropSeries ? "the drop site" : name}`,
].filter(Boolean).join(", ");

const when = (order) => {
  const f = order.fulfilment;
  const day = f.date ? label(f.date) : "";

  if (f.method === "onfarm" && f.onfarm) {
    // The window booked (W11d); a record from before may carry the
    // hours the farm confirmed inside it.
    const c = f.onfarm.confirmed;
    const times = pickupTimes(f.onfarm);
    const window = c ? `${hour12(c.from)} – ${hour12(c.to)}`
      : times ? windowLabel(times) : f.onfarm.window;

    return `${METHOD.onfarm}, ${day}, ${window}`;
  }

  // A scheduled pickup reads from the order's derived pickup (#316),
  // never from a copy of the data. One that no longer resolves names
  // only the day.
  const p = order.pickup;

  if (p) {
    // A group's round reads as a Group order (#749 item 10).
    return `${p.group ? METHOD.group : METHOD.scheduled}, ${day}${
      p.gone ? "" : `, ${at(p)}`}`;
  }

  return [METHOD[f.method] || f.method, day].filter(Boolean).join(", ");
};

const placed = (iso) => new Date(iso).toLocaleDateString("en-US", {
  month: "short", day: "numeric", year: "numeric",
});

// The order page takes ?add=SKU:qty,... and puts those in the cart. A
// gift card is bought anew there, so none is added again (#1029, step
// 4).
const addUrl = (lines) => `/order/?add=${encodeURIComponent(lines
  .filter((l) => !l.giftCard).map((l) => `${l.sku}:${l.qty}`).join(",")
)}`;

class Account {
  constructor() {
    const data = JSON.parse(
      document.getElementById("account-data").textContent
    );

    this.avatars = data.avatars;
    this.terms = data.terms;
    // The public places, for a scheduled pickup's address; a buying
    // group's own place joins them from /api/group (dateList).
    this.locations = data.locations || [];
    dropSeries = ((data.series || []).find((x) => x.kind === "drop-site")
      || {}).code || "";
    this.app = document.getElementById("account-app");
    this.region = document.getElementById("account-region");
    this.flash = document.getElementById("account-flash");
    this.customer = null;
    this.orders = [];
    this.dates = null;
    // The link in the email that changes the address (#345): its
    // fragment is read, and dropped, before anything else looks at
    // the hash, which opens Settings.
    this.confirm = readConfirm("#settings");
  }

  // The page loads as one region (#271): its skeleton holds the place
  // until the account and its orders are both in, or says it failed.
  start() {
    return whileLoading(this.region, () => this.fetch(), {
      render: (got) => this.show(got),
      retry: () => this.start(),
    });
  }

  // -> what the page shows, or null when it could not be had.
  async fetch() {
    const me = await api("/api/me");

    // Maintenance keeps sessions but closes the account (#267): the
    // bar across the top says so, and nothing of the account shows.
    // The bar alone carries the message since #489, so the page never
    // says the same sentence twice.
    if (me.ok && me.data.maintenance) return { maintenance: me.data.message };
    if (this.confirm && (me.status === 401
      || (me.ok && !me.data.signedIn))) {
      // No session here to confirm in: the sign-in page can.
      location.replace(`/login/${confirmHash(this.confirm)}`);

      return new Promise(() => {});
    }
    if (me.status === 401 || (me.ok && !me.data.signedIn)) {
      // Come back to where they were headed, not just the account
      // page, so a link to one order survives signing in.
      location.replace(`/login/?next=${encodeURIComponent(
        location.pathname + location.search + location.hash
      )}`);

      // The page is going; the bars stay until it has.
      return new Promise(() => {});
    }
    if (!me.ok) return null;

    // A buying group's member or host (#495): the Membership tab. Its
    // pane's request starts with the orders' but never holds up the
    // page: a failure stays inside the pane (#577).
    const inGroup = Boolean(me.data.membership);
    const membership = inGroup
      ? api("/api/membership").catch(() => ({ ok: false, data: null }))
      : null;
    const orders = await api("/api/account/orders");

    if (!orders.ok) return null;

    return {
      customer: me.data.customer, orders: orders.data.orders || [],
      // A buying group's member (#471): the group and the credit.
      member: me.data.member || null,
      // Credit kept with no group (#495, decision 6).
      credit: Number(me.data.credit) || 0,
      // The balances the head shows (#1029): the member's, or the
      // account's with no group.
      held: me.data.member || me.data,
      inGroup, membership,
    };
  }

  show({
    maintenance, customer, orders, member = null, credit = 0,
    held = {}, inGroup = false, membership = null,
  }) {
    if (maintenance) {
      announce(maintenance);

      return;
    }

    this.member = member;
    this.credit = credit;
    this.held = held;

    // Signed in as someone the link isn't for: the sign-in page's
    // card takes it, as it does for any browser (#345).
    if (this.confirm && !isFor(this.confirm, customer)) {
      location.replace(`/login/${confirmHash(this.confirm)}`);

      return;
    }

    this.customer = customer;
    this.wire();
    this.renderHead();
    this.renderAddress();
    this.renderProfile();
    this.orders = orders;
    // The orders download (#165) shows once there is an order to
    // download; the receipts one, in renderReceipts, once there is a
    // payment.
    document.querySelector("[data-download='orders']")
      .closest("[data-download-row]").hidden = this.orders.length === 0;
    this.renderOrders();
    this.renderReceipts();
    this.renderSupportOrders();
    const pane = this.loadMembership(inGroup, membership);

    this.app.hidden = false;
    this.showTab(location.hash.replace("#", "") || "orders");
    watchTabs(qs(document, "[data-tabs-wrap]"));
    // The banner names the group, so it waits for the pane.
    pane.then(() => this.joined());
    // The session says whose order it is; the link carries only the id.
    this.openOrder(orderFromLink(location));
    this.emailChanged();
    this.confirmChange();
  }

  // The card that asks whether to move the account to the new address
  // (#345): on Settings, above the form. Cancel puts the focus back
  // on Change; the link stays good until it expires.
  confirmChange() {
    if (!this.confirm) return;

    const panel = document.getElementById("account-confirm");

    this.showTab("settings");
    showConfirm(panel, this.confirm, () => {
      document.getElementById("email-change-open").focus();
    });
    panel.focus();
  }

  // Arrived from the link that moved the account (#240): say so once,
  // then drop the flag so a reload doesn't repeat it.
  emailChanged() {
    const params = new URLSearchParams(location.search);

    if (params.get("email") !== "changed") return;

    params.delete("email");
    history.replaceState(null, "", location.pathname
      + (params.toString() ? `?${params}` : "") + location.hash);
    write(document.getElementById("email-change-sent"),
      `Your email address has been changed to ${this.customer.email}.`);
  }

  // Arrived from a group's sign-up link (#495): say so once, then drop
  // the flag so a reload doesn't repeat it. Draft wording.
  joined() {
    const params = new URLSearchParams(location.search);

    if (params.get("joined") !== "1") return;

    params.delete("joined");
    params.delete("via");
    history.replaceState(null, "", location.pathname
      + (params.toString() ? `?${params}` : "") + location.hash);

    const banner = document.getElementById("membership-joined");
    const own = this.membership && this.membership.member;

    if (!banner || !own) return;

    write(banner, `You've joined ${own.group.name}.`);
    banner.hidden = false;
    this.showTab("membership");
  }

  // The Membership tab (#495, #577): /api/me's membership shows it, as
  // it does the account menu's Membership, and for anyone in no group
  // the tab and its pane leave the page, so no hash can open them.
  // `first` is the /api/membership request fetch() started; Try again
  // asks afresh. -> once the pane has rendered or failed.
  loadMembership(inGroup, first) {
    let pending = first;

    return showMembership({
      inGroup,
      region: document.getElementById("mem-region"),
      request: () => {
        const res = pending || api("/api/membership");

        pending = null;

        return res;
      },
      render: (view) => this.renderMembership(view),
      reveal: () => {
        qs(document, "[data-tab='membership']").hidden = false;
      },
      remove: () => {
        for (const node of all(document, "[data-membership-only]")) {
          node.remove();
        }
      },
    });
  }

  // The pane: the group's facts for a member, and the QR code and
  // member list for every group this address hosts, each its own block
  // (James, 6458200999). Draft wording.
  renderMembership(view) {
    this.membership = view;

    const own = view.member;
    // The member's own group first, with the host's part when they
    // host it too, then each other group they host.
    const blocks = [
      ...(own ? [[own, view.hosts.find((h) => h.key === own.key)]] : []),
      ...view.hosts.filter((h) => !own || h.key !== own.key)
        .map((h) => [h, h]),
    ];

    // The member's own two sections, the code and Leave the group,
    // sit in the pane until their group is drawn, then in its block
    // (#602). Held here so a second render can't lose them with the
    // old blocks.
    this.ownParts = this.ownParts || [
      qs(document, "[data-mem-code]"), qs(document, "[data-mem-leave]"),
    ];

    const groups = blocks.map(([g, hosted]) => this.renderGroup(g, hosted));

    if (own) groups[0].append(...this.ownParts);
    document.getElementById("mem-groups").replaceChildren(...groups);
    this.renderCode(own && own.code);
    this.renderLeave(view);
  }

  // The member's own code (#131) as its QR code. While the code does
  // nothing at a market (#602) the page has only the image, under its
  // "Coming soon" badge. With `memberCode` on, the ID in text is there
  // too. None yet (the site in maintenance): no block.
  renderCode(code) {
    const [box] = this.ownParts;

    box.hidden = !code;
    if (!code) return;

    const img = qs(box, "#mem-code-qr");
    const id = qs(box, "#mem-code-id");

    if (id) id.textContent = code.id;
    img.src = `/api/membership/code?v=${encodeURIComponent(code.id)}`;
    img.hidden = false;
  }

  // One group's block: its name and address, its rounds, and the
  // host's part when `hosted`.
  renderGroup(g, hosted) {
    const item = clone("tpl-mem-group");
    const box = qs(item, "[data-mem-group]");
    const out = (name, text) => write(qs(box, `[data-mem='${name}']`), text);
    const label = (section, part) => {
      const id = `mem-${g.key}-${part}`;

      qs(box, `[data-mem='${part}']`).id = id;
      section.setAttribute("aria-labelledby", id);
    };
    const address = addressLine(g.group.place, g.group.name);

    // The block is labelled by the group's name, and each section by
    // its heading, its id unique per group.
    label(box, "name");
    for (const section of all(box, "[data-mem-labelled]")) {
      label(section, section.dataset.memLabelled);
    }
    out("name", g.group.name);
    if (address) out("address", address);
    else qs(box, "[data-mem='address']").remove();

    // Each round the data gives (#602), and no Pickups at all without
    // one. The date and the window are each whole in the template's
    // text-nowrap spans; the line under them keeps its time with its
    // AM or PM and its last two words together (#593).
    const listed = new Map(rounds(g.rounds, this.terms.timeZone)
      .map((round) => [round.state, round]));

    for (const col of all(box, "[data-mem-round]")) {
      const round = listed.get(col.dataset.memRound);

      if (!round) {
        col.remove();
        continue;
      }
      qs(col, "[data-round='date']").textContent = round.date;
      qs(col, "[data-round='window']").textContent = round.window;
      // No hours: the date alone, with no dot after it.
      if (!round.window) qs(col, "[data-round='dot']").remove();
      write(qs(col, "[data-round='line']"), round.line);
    }
    if (!listed.size) qs(box, "[data-mem='pickups']").remove();

    qs(box, "[data-mem-host]").hidden = !hosted;
    if (hosted) this.renderHost(box, hosted);

    return box;
  }

  // A member's own Leave group (#495), asked first. Gone, the page
  // starts again without the tab. A host who is a member only by
  // hosting (#772) has nothing to leave.
  renderLeave(view) {
    const box = this.ownParts[1];
    const leaves = view.member && !view.member.byHost;

    box.hidden = !leaves;
    if (!leaves || this.leaveWired) return;
    this.leaveWired = true;

    const open = document.getElementById("mem-leave");
    const confirm = document.getElementById("mem-leave-confirm");
    const yes = document.getElementById("mem-leave-yes");
    const ask = (on) => {
      confirm.hidden = !on;
      open.setAttribute("aria-expanded", String(on));
      (on ? yes : open).focus();
    };

    qs(box, "[data-mem='leave-name']").textContent = view.member.group.name;
    open.addEventListener("click", () => ask(true));
    document.getElementById("mem-leave-keep").addEventListener("click",
      () => ask(false));
    yes.addEventListener("click", async () => {
      if (isBusy(yes)) return;

      const { ok, data } = await whileBusy(yes, api("/api/membership/leave", {
        method: "POST", body: {},
      }).catch(() => ({ ok: false, data: null })));

      if (!ok) {
        failBusy(yes, data && data.message);

        return;
      }
      // /api/me changes: the header's menu and this page ask again.
      forget();
      location.replace("/account/#orders");
      location.reload();
    });
  }

  // The host's part of one hosted group: the QR code, its download, the
  // short link it holds, and the members. Every request names the
  // group.
  renderHost(box, hosted) {
    const el = (name) => qs(box, `[data-mem='${name}']`);
    const group = encodeURIComponent(hosted.key);
    const img = el("qr");
    const link = el("link");
    const linkBox = el("link-box");
    const copied = el("link-copied");
    const copy = el("link-copy");
    // The short link the QR code holds (#579, #589), beside it.
    const url = (hosted.qr && hosted.qr.link) || "";

    el("download").href = `/api/membership/qr?group=${group}&download=1`;
    link.id = `mem-${hosted.key}-link`;
    el("link-label").htmlFor = link.id;
    img.src = `/api/membership/qr?group=${group}`;
    img.hidden = false;
    link.value = url;
    linkBox.hidden = !url;
    // The staging card's copy (staging/card.js): a word that it worked,
    // gone after a moment. Where the browser won't write the clipboard,
    // the link is selected to copy by hand.
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(link.value);
        write(copied, LINK_COPIED);
      } catch (error) {
        console.error("Copy failed", error);
        link.select();
        write(copied, LINK_NOT_COPIED);
      }
      clearTimeout(copy.copiedTimer);
      copy.copiedTimer = setTimeout(() => {
        copied.textContent = "";
      }, COPIED_MS);
    });
    this.renderMembers(box, hosted.key, hosted.members || []);
  }

  renderMembers(box, key, members) {
    const el = (name) => qs(box, `[data-mem='${name}']`);
    const list = el("list");

    list.replaceChildren();
    el("list-empty").hidden = members.length > 0;
    write(el("list-h"), members.length
      ? `Members (${members.length})` : "Members");

    for (const m of members) {
      const item = clone("tpl-member");
      const row = qs(item, "[data-member]");

      write(qs(row, "[data-out='name']"), m.name || "No name yet");
      qs(row, "[data-out='email']").textContent = m.email;
      write(qs(row, "[data-out='joined']"), joinedLine(m, placed));
      this.wireRemove(box, key, row, m);
      list.append(item);
    }
  }

  // The host's Remove on one member of the hosted group `key` (#495),
  // asked first. The host's own row has none: they leave with Leave
  // group.
  wireRemove(box, key, row, m) {
    const remove = qs(row, "[data-out='remove']");
    const confirm = qs(row, "[data-out='confirm']");
    const yes = qs(row, "[data-out='yes']");
    const ask = (on) => {
      confirm.hidden = !on;
      remove.hidden = on;
      (on ? yes : remove).focus();
    };

    if (m.email === this.customer.email) {
      remove.remove();
      confirm.remove();

      return;
    }

    qs(row, "[data-out='who']").textContent = m.name || m.email;
    remove.setAttribute("aria-label", `Remove ${m.name || m.email}`);
    remove.addEventListener("click", () => ask(true));
    qs(row, "[data-out='keep']").addEventListener("click", () => ask(false));
    yes.addEventListener("click", async () => {
      if (isBusy(yes)) return;

      const { ok, data } = await whileBusy(yes, api("/api/membership/remove", {
        method: "POST", body: { group: key, email: m.email },
      }).catch(() => ({ ok: false, data: null })));

      if (!ok) {
        failBusy(yes, data && data.message);

        return;
      }
      this.renderMembers(box, key, data.members || []);
      this.say(`${m.name || m.email} is no longer in the group.`);
    });
  }

  // Arrived from an email about one order: show that order rather
  // than the top of the list.
  openOrder(id) {
    if (!id) return;

    const card = document.getElementById(`order-${id}`);

    if (!card) {
      this.say(`We couldn't find order ${id} on this account. Here's ` +
        "everything you've ordered.");

      return;
    }

    this.showTab("orders");
    card.classList.add("is-linked");
    card.tabIndex = -1;
    // This runs inside the skeleton's render, while the region still
    // hides its content: the focus waits until the region shows (#924).
    queueMicrotask(() => {
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "center" });
    });
  }

  wire() {
    window.addEventListener("hashchange", () => {
      this.showTab(location.hash.replace("#", "") || "orders");
    });

    document.getElementById("account-signout").addEventListener("click",
      signOut);
    this.wireReview();
    this.wireDelete();

    for (const button of all(document, "[data-download]")) {
      button.addEventListener("click", () => this.download(
        button.dataset.download
      ));
    }

    // The address saves once the street, town and ZIP are there; the
    // settings once both names are.
    this.autosave(document.getElementById("address-form"),
      () => this.saveAddress(),
      (f) => f.address1.trim() && f.town.trim()
        && f.zip.replace(/\D/g, "").length === 5);
    this.autosave(document.getElementById("profile-form"),
      () => this.saveProfile(),
      (f) => f.firstName.trim() && f.lastName.trim());
    // The chicken saves the moment one is picked, on its own: saved
    // with the names, it was lost whenever they were blank or another
    // field was wrong (#238). The one at the top and the header's
    // change at once.
    const profile = document.getElementById("profile-form");

    profile.addEventListener("change", (e) => {
      if (e.target.dataset.field !== "avatar") return;

      // The radio's value names a sprite; nothing else is a fragment.
      if (/^[\w-]+$/.test(e.target.value)) {
        qs(document, "#account-avatar use").setAttribute(
          "href", `#avatar-${e.target.value}`
        );
      }
      showChick(document, e.target.value);
      this.saving(profile, "avatar", () => this.saveAvatar(e.target.value),
        e.target);
    });
    // Videos playing on their own save the moment the box changes,
    // and this page follows at once (#161).
    profile.addEventListener("change", (e) => {
      if (e.target.dataset.field !== "autoplay") return;

      const on = e.target.checked;

      Autoplay.set(on, { from: "account" });
      this.saving(profile, "autoplay", () => this.saveAutoplay(on),
        e.target);
    });
    document.getElementById("support-form").addEventListener("submit",
      (e) => this.sendSupport(e));
    this.wireEmailChange();
  }

  // The email changes by a link to the new address (#240): the page
  // asks for it, and following it moves the account and signs in
  // there. Until then nothing changes.
  wireEmailChange() {
    const open = document.getElementById("email-change-open");
    const panel = document.getElementById("email-change");
    const input = document.getElementById("email-new");
    const send = document.getElementById("email-change-send");
    const error = document.getElementById("err-email-new");
    const sent = document.getElementById("email-change-sent");
    const show = (on) => {
      panel.hidden = !on;
      open.hidden = on;
      open.setAttribute("aria-expanded", String(on));
      input.classList.remove("is-invalid");
      error.textContent = "";
      if (on) {
        sent.textContent = "";
        input.focus();
      } else {
        open.focus();
      }
    };
    const fail = (message) => {
      input.classList.add("is-invalid");
      say(error, message);
      input.focus();
    };
    const request = async () => {
      if (isBusy(send)) return;

      const email = input.value.trim();

      if (!email) {
        fail(fieldError("email", email));

        return;
      }

      const { ok, data } = await whileBusy(send, api("/api/account/email", {
        method: "POST", body: { email },
      }).catch(() => ({ ok: false, data: {} })));

      if (!ok) {
        fail((data && data.errors && data.errors.email)
          || "We couldn't send a link just now. Please try again.");

        return;
      }

      input.value = "";
      show(false);
      write(sent, `We sent a link to ${data.email}. Open it to ` +
        "confirm this change.");
    };

    open.addEventListener("click", () => show(true));
    document.getElementById("email-change-cancel").addEventListener("click",
      () => show(false));
    send.addEventListener("click", request);
    // Enter sends the link, never the settings form around it.
    input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") show(false);
      if (e.key !== "Enter") return;
      e.preventDefault();
      request();
    });
  }

  showTab(name) {
    const known = all(document, "[data-section]").map((s) => s.dataset.section);
    const tab = known.includes(name) ? name : "orders";

    for (const section of all(document, "[data-section]")) {
      section.hidden = section.dataset.section !== tab;
    }
    for (const link of all(document, "[data-tab]")) {
      const active = link.dataset.tab === tab;

      link.classList.toggle("is-active", active);
      if (active) {
        link.setAttribute("aria-current", "page");
      } else {
        link.removeAttribute("aria-current");
      }
    }
  }

  say(message) {
    write(this.flash, message);
    this.flash.hidden = !message;
    if (message) this.flash.scrollIntoView({ block: "nearest" });
  }

  // A form that saves itself: a checkbox or radio as soon as it
  // changes, a text field when the customer leaves it, and Enter as
  // before. Nothing is sent while `ready` says the form is still
  // being filled in, or when its values are the ones last sent. The
  // chicken and the videos setting save on their own (saveAvatar,
  // saveAutoplay), and so does anything inside [data-own-save] (the
  // email change), so they are left out here.
  autosave(form, save, ready) {
    const alone = (name) => name === "avatar" || name === "autoplay";
    const own = (f) => f && f.closest && f.closest("[data-own-save]");
    const fields = () => all(form, "input, textarea")
      .filter((f) => !alone(f.name) && !own(f));
    const snapshot = () => JSON.stringify(fields()
      .map((f) => (f.type === "checkbox" || f.type === "radio"
        ? [f.name, f.value, f.checked]
        : [f.name, f.value])));
    const values = () => Object.fromEntries(all(form, "[data-field]")
      .filter((f) => f.type !== "checkbox" && f.type !== "radio")
      .map((f) => [f.dataset.field, f.value]));
    let last = null;
    const run = async (e) => {
      if (e && e.target && (alone(e.target.name) || own(e.target))) {
        return;
      }

      const now = snapshot();

      if (now === last || !ready(values())) return;
      last = now;
      await this.saving(form, e && e.target && e.target.name, save,
        e && e.target);
    };

    // The values are the saved ones once the page has filled them in,
    // so the first edit is measured against those.
    form.addEventListener("focusin", () => {
      if (last === null) last = snapshot();
    });
    form.addEventListener("change", run);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      run();
    });
  }

  // One save, told beside the heading of the group that changed
  // (#238, #344): "Saving…" with a spinner while it is out, "Saved 👍"
  // for ten seconds, or "We couldn't save that. <Why>" until the next save.
  // `anchor` is the field that changed; with none (Enter), the form's
  // first group tells it. A failure also goes to the console with the
  // field that sent it. `save` resolves to { ok, error }.
  async saving(form, field, save, anchor = null) {
    const line = Account.lineFor(form, anchor);

    this.saveLine(line, "saving", "Saving…");

    let result;

    try {
      result = await save();
    } catch (error) {
      result = { ok: false, error: "please try again in a moment." };
      console.error("Account save failed", { field, error });
    }

    if (result.ok) {
      this.saveLine(line, "saved", "Saved ", "👍");
    } else {
      console.error("Account save failed", { field, error: result.error });
      const why = String(result.error);
      const sentence = why.charAt(0).toUpperCase() + why.slice(1);

      this.saveLine(line, "failed", `We couldn't save that. ${sentence}`);
      // The Address tab's one group is a screen tall on a phone, so the
      // heading's status can sit out of sight above the field.
      line.scrollIntoView({ block: "nearest" });
    }

    return result.ok;
  }

  // The status line of the group `anchor` sits in, else the form's
  // first.
  static lineFor(form, anchor) {
    const group = anchor && anchor.closest && anchor.closest(".account-group");

    return qs(group || form, "[data-autosave]");
  }

  // `mark` is a decoration the screen reader skips.
  saveLine(line, state, text, mark = "") {
    this.fades ||= new Map();
    clearTimeout(this.fades.get(line));
    line.classList.remove("is-fading");
    line.dataset.save = state;
    const out = qs(line, "[data-save-text]");

    write(out, text);
    if (mark) {
      const span = document.createElement("span");

      span.setAttribute("aria-hidden", "true");
      span.textContent = mark;
      out.append(span);
    }
    if (state !== "saved") return;

    this.fades.set(line, setTimeout(() => {
      line.classList.add("is-fading");
      this.fades.set(line, setTimeout(() => {
        line.dataset.save = "";
        qs(line, "[data-save-text]").textContent = "";
        line.classList.remove("is-fading");
      }, 600));
    }, 10_000));
  }

  // What went wrong, in the words the server gave: the first field
  // error, or its message, or a plain fallback.
  static why(data) {
    const errors = Object.values((data && data.errors) || {});

    return errors[0] || (data && data.error)
      || "something went wrong on our side. Try again.";
  }

  // Field errors from the API, next to the fields of one form. A form
  // that saves itself does not pull the focus back to the error.
  showErrors(form, errors, { focus = true } = {}) {
    // A key with a slot in more than one part (a pickup's occurrence,
    // under Pick-up days or Group orders) is shown in the visible one.
    const shown = (selector) => all(form, selector)
      .find((el) => !el.closest("[hidden]")) || qs(form, selector);

    this.clearErrors(form);
    for (const [key, message] of Object.entries(errors || {})) {
      const slot = shown(`[data-error-for="${key}"]`);
      const field = shown(`[data-field="${key}"], [name="${key}"]`);

      if (slot) {
        write(slot, message);
        slot.style.display = "block";
      }
      if (field) field.classList.add("is-invalid");
    }
    const first = qs(form, ".is-invalid");

    if (first && focus) first.focus();
  }

  clearErrors(form) {
    for (const slot of all(form, "[data-error-for]")) {
      slot.textContent = "";
      slot.style.display = "";
    }
    for (const field of all(form, ".is-invalid")) {
      field.classList.remove("is-invalid");
    }
  }

  // Head, address and settings

  renderHead() {
    const c = this.customer;

    qs(document, "#account-avatar use").setAttribute(
      "href", `#avatar-${c.avatar || "hen-brown"}`
    );
    // An address too long for its line breaks before the @ first, then
    // before a dot, never inside a word (#601): the name and the domain
    // are a span each, which the styles keep whole while they fit, and
    // a <wbr> stands ahead of the @ and of every dot.
    const wbr = () => document.createElement("wbr");
    const at = c.email.lastIndexOf("@");
    const halves = at > 0 ? [c.email.slice(0, at), c.email.slice(at)]
      : [c.email];

    document.getElementById("account-email").replaceChildren(
      ...halves.flatMap((half, i) => {
        const span = document.createElement("span");

        span.append(...half.split(/(?=\.)/).flatMap((part, j) => (j
          ? [wbr(), part] : [part])));

        return i ? [wbr(), span] : [span];
      })
    );

    // The credit (#471, #608, #1029): both kinds as one amount on Sign
    // out's line, a member's or, as credit is the account's (#495,
    // decision 6), anyone's.
    const m = this.member;

    drawBalancesHead({
      ...this.held,
      credit: m ? m.credit || 0 : this.credit || 0,
    });
  }

  renderAddress() {
    const a = this.customer.address;
    const form = document.getElementById("address-form");
    const status = document.getElementById("address-status");

    for (const key of [
      "address1", "address2", "town", "zip", "cooler", "gate", "notes",
    ]) {
      qs(form, `[data-field="${key}"]`).value = (a && a[key]) || "";
    }

    let text = "";
    let tone = "";

    if (a && a.status === "approved") {
      text = "Approved for delivery.";
      tone = "ok";
    } else if (a && a.status === "pending") {
      text = "This address is outside our usual area. We're checking " +
        "whether we can deliver here and will email you.";
      tone = "wait";
    } else if (a && a.status === "denied") {
      text = "We can't deliver to this address. On-farm pickup and " +
        "our pick-up days are open to everyone.";
      tone = "no";
    }
    write(status, text);
    status.dataset.tone = tone;
    status.hidden = !text;
  }

  renderProfile() {
    const c = this.customer;
    const form = document.getElementById("profile-form");

    qs(form, "[data-field='firstName']").value = c.firstName || "";
    qs(form, "[data-field='lastName']").value = c.lastName || "";
    qs(form, "[data-field='phone']").value = c.phone || "";
    qs(form, "[data-field='marketing']").checked = c.marketing === true;
    // Never chosen: what this browser does now.
    qs(form, "[data-field='autoplay']").checked = c.autoplay
      ? c.autoplay === "on"
      : Autoplay.allowed();
    const email = document.getElementById("prof-email");

    email.value = c.email;
    // As wide as the address, so Change sits beside it (#240).
    email.size = Math.max(Math.ceil(c.email.length * 1.2) + 1, 10);
    document.getElementById("account-review").hidden =
      c.reviewDismissed === true;
    for (const radio of all(form, "[data-field='avatar']")) {
      radio.checked = radio.value === c.avatar;
    }
    for (const box of all(form, "[data-reminder]")) {
      box.checked = !c.reminders || c.reminders[box.dataset.reminder] !== false;
    }

    const groups = (this.terms.money && this.terms.money.discountGroups) || {};
    const group = c.discountGroup && groups[c.discountGroup];
    const row = document.getElementById("prof-group-row");

    // And the customer's perks (#514) as pricing labels, each keeping
    // its end date beside it (#717, James: the cart shows none), after
    // a buying group's member line (#717, revised).
    const place = document.getElementById("prof-group");
    const perks = Array.isArray(c.perks) ? c.perks : [];

    for (const tip of this.perkTips || []) tip.stop();
    this.perkTips = drawPerks(place, perks, {
      dates: true, member: this.member,
    });
    if (group) {
      const line = el("span", "d-block", `${group.label}: ` +
        `${group.percent}% off, whenever that beats the bulk discount.`);

      place.prepend(line);
    }
    row.hidden = !place.childElementCount;
  }

  async saveAddress() {
    const form = document.getElementById("address-form");
    const body = {};

    for (const field of all(form, "[data-field]")) {
      body[field.dataset.field] = field.value;
    }

    const { ok, data } = await api("/api/account/address", {
      method: "PUT", body,
    });

    if (!ok) {
      this.showErrors(form, data && data.errors, { focus: false });

      return { ok: false, error: Account.why(data) };
    }

    // The save line says it saved; the address's own status line says
    // whether we'll check it first.
    this.clearErrors(form);
    this.customer = data.customer;
    this.renderAddress();

    return { ok: true };
  }

  async saveProfile() {
    const form = document.getElementById("profile-form");
    const body = {
      firstName: qs(form, "[data-field='firstName']").value,
      lastName: qs(form, "[data-field='lastName']").value,
      phone: qs(form, "[data-field='phone']").value,
      marketing: qs(form, "[data-field='marketing']").checked,
      reminders: Object.fromEntries(all(form, "[data-reminder]")
        .map((box) => [box.dataset.reminder, box.checked])),
    };
    const { ok, data } = await api("/api/account/profile", {
      method: "PATCH", body,
    });

    if (!ok) {
      this.showErrors(form, data && data.errors, { focus: false });

      return { ok: false, error: Account.why(data) };
    }

    this.clearErrors(form);
    this.customer = data.customer;
    this.renderHead();
    forget();
    // This browser's sign-up flag follows the account, so signing out
    // after an opt-out shows the forms again.
    if (data.customer && data.customer.marketing) remember();
    else forgetJoined();

    return { ok: true };
  }

  // The chicken or the videos setting alone, so a blank name or a
  // wrong phone never holds it back. The header's cached answer is
  // dropped so the next page asks again.
  saveAvatar(avatar) {
    return this.saveAlone({ avatar });
  }

  saveAutoplay(on) {
    return this.saveAlone({ autoplay: on ? "on" : "off" });
  }

  async saveAlone(body) {
    const form = document.getElementById("profile-form");
    const { ok, data } = await api("/api/account/profile", {
      method: "PATCH", body,
    });

    if (!ok) {
      this.showErrors(form, data && data.errors, { focus: false });

      return { ok: false, error: Account.why(data) };
    }

    this.customer = data.customer;
    forget();

    return { ok: true };
  }

  async sendSupport(e) {
    e.preventDefault();

    const form = e.target;
    const button = busyButton(form);
    const body = {};

    if (isBusy(button)) return;

    for (const field of all(form, "[data-field]")) {
      body[field.dataset.field] = field.value;
    }

    const { ok, data } = await whileBusy(button, api("/api/account/support", {
      method: "POST", body,
    }));

    if (!ok) {
      this.showErrors(form, data.errors);

      return;
    }

    this.clearErrors(form);
    form.reset();
    this.say("Thanks. We'll answer by email.");
  }

  // Leave us a review (#303): Dismiss hides the section at once and the
  // customer record keeps it hidden; if the save fails, it comes back.
  wireReview() {
    const section = document.getElementById("account-review");

    document.getElementById("account-review-dismiss").addEventListener(
      "click", async () => {
        section.hidden = true;
        document.getElementById("prof-delete-h").focus();

        let answer;

        try {
          answer = await api("/api/account/profile", {
            method: "PATCH", body: { reviewDismissed: true },
          });
        } catch (error) {
          console.error("Dismiss failed", error);
          answer = { ok: false };
        }

        if (!answer.ok) {
          section.hidden = false;
          this.say(FAILED);

          return;
        }

        this.customer = answer.data.customer;
      });
  }

  // Deleting your details (#189): Delete my account opens a full-screen
  // dialog (#303), and its Confirm sends only when the address typed is
  // this account's. The dialog is modal, so the page behind is inert;
  // Escape and the close button shut it, except while it sends.
  wireDelete() {
    const dialog = document.getElementById("delete-dialog");
    const form = document.getElementById("delete-confirm-form");
    const field = document.getElementById("delete-confirm-email");
    const note = document.getElementById("delete-confirm-note");
    const button = busyButton(form);

    const address = document.getElementById("delete-address");
    const copied = document.getElementById("delete-copied");
    const copy = document.getElementById("delete-copy");

    this.deleteUi = { dialog, form, field, note, button };
    document.getElementById("account-delete").addEventListener("click",
      () => {
        form.reset();
        this.deleteNote("");
        this.drawDeleteCredit();
        address.textContent = this.customer.email;
        copied.textContent = "";
        copy.textContent = "Copy";
        dialog.showModal();
        field.focus();
      });
    // The address to paste into the field (#346). Where the browser
    // won't write the clipboard, the address is selected to copy by
    // hand.
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(address.textContent);
        copy.textContent = "Copied";
        write(copied, "Email address copied.");
      } catch (error) {
        console.error("Copy failed", error);
        getSelection().selectAllChildren(address);
        write(copied, "Copying failed. The address is selected: " +
          "copy it yourself.");
      }
    });
    qs(dialog, "[data-delete-close]").addEventListener("click", () => {
      if (!isBusy(button)) dialog.close();
    });
    dialog.addEventListener("cancel", (e) => {
      if (isBusy(button)) e.preventDefault();
    });
    field.addEventListener("input", () => this.deleteNote(""));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      this.deleteDetails();
    });
  }

  // What deletion does to the account's credit (2026-12-15): as the
  // page loaded it, then read afresh, as a gift card added since then
  // changed it.
  async drawDeleteCredit() {
    const line = document.getElementById("delete-credit");
    const draw = (held) => {
      const text = deletionCredit(held.giftCard || 0, held.credit || 0);

      line.textContent = text;
      line.hidden = !text;
    };

    draw(this.held || {});

    const { ok, data } = await api("/api/me");

    if (ok && data && data.signedIn) draw(data.member || data);
  }

  // The line under the field: why Confirm did nothing, or why the
  // deletion failed. Empty clears it.
  deleteNote(message) {
    const { field, note } = this.deleteUi;

    write(note, message);
    note.dataset.tone = message ? "no" : "";
    field.classList.toggle("is-invalid", !!message);
    if (message) field.setAttribute("aria-invalid", "true");
    else field.removeAttribute("aria-invalid");
  }

  // Final: the session ends with the details, and the order draft
  // forgets who you were. The wording of the two checks is a draft.
  async deleteDetails() {
    const { field, button } = this.deleteUi;
    const typed = field.value.trim().toLowerCase();
    const mine = String(this.customer.email || "").trim().toLowerCase();

    if (isBusy(button)) return;
    if (!typed) {
      this.deleteNote("Enter your email address.");
      field.focus();

      return;
    }
    if (typed !== mine) {
      this.deleteNote("That isn't the email address on this account.");
      field.focus();

      return;
    }

    // Busy until the home page takes over, or it fails.
    setBusy(button, true);

    let answer;

    try {
      answer = await api("/api/account/delete", {
        method: "POST", body: { email: field.value },
      });
    } catch (error) {
      console.error("Delete failed", error);
      answer = { ok: false, data: null };
    }

    const { ok, data } = answer;

    if (!ok) {
      setBusy(button, false);
      this.deleteNote((data && data.message) || FAILED);

      return;
    }

    forget();
    forgetCustomer();
    location.href = "/";
  }

  // Orders and receipts

  // The whole order or receipt history as a CSV file (#165).
  download(kind) {
    const text = kind === "receipts"
      ? receiptsCsv(this.orders) : ordersCsv(this.orders);
    const url = URL.createObjectURL(
      new Blob([text], { type: "text/csv;charset=utf-8" })
    );
    const a = el("a");

    a.href = url;
    a.download = fileName(kind);
    document.body.appendChild(a);
    a.click();
    a.remove();
    // The browser reads the file after the click returns; older iOS
    // Safari and a busy machine need the link a moment longer.
    setTimeout(() => URL.revokeObjectURL(url), 2_000);
  }

  renderOrders() {
    const list = document.getElementById("orders-list");

    list.textContent = "";
    document.getElementById("orders-empty").hidden = this.orders.length > 0;
    for (const order of this.orders) list.appendChild(this.orderCard(order));
  }

  orderCard(order) {
    const node = clone("tpl-order");
    const card = qs(node, "[data-order]");
    const set = (name, text) => write(qs(node, `[data-out="${name}"]`), text);

    card.id = `order-${order.id}`;
    card.dataset.status = order.status;
    set("when", when(order));
    set("id", order.id);
    set("placed", placed(order.submittedAt));
    set("status", order.cancelRequested
      ? "Cancellation requested"
      : (statusOf(order) || order.status));

    // A booked pickup time the farm gave up asks them to pick again
    // (W11d).
    const pickup = qs(node, "[data-out='pickup']");
    const q = order.question;

    // A scheduled pickup whose occurrence no longer resolves has no
    // change control. Draft wording.
    if (order.pickup && order.pickup.gone) {
      write(pickup, "We can't change this pickup here. Please " +
        "call, text, or email us, and we'll work it out.");
      pickup.hidden = false;
    }

    if (q && !q.answeredAt && q.kind === "window") {
      write(pickup, "We can't make that pick-up time" +
        `${q.reason ? `: ${q.reason}` : "."} Please choose another day and ` +
        "time with Change pickup, or cancel the order.");
      pickup.hidden = false;
    }
    // A delivery we couldn't leave (#193). James approved the words on
    // 2026-10-26 (#304), and the fee-kept version again, as written, on
    // 2026-11-02 (#237).
    if (q && !q.answeredAt && q.kind === "missed") {
      const back = total(order.payments) - total(order.refunds)
        - order.keptFee;
      const day = order.keptFee
        ? "another delivery day (with another delivery fee)"
        : "another delivery day";
      const ifUnanswered = `If we don't hear from you by then, we'll ` +
        `cancel it and refund you${order.keptFee
          ? `, though the delivery fee of ${dollars(order.keptFee)} ` +
            "isn't refunded because we made the trip"
          : " in full"}.`;

      write(pickup, "We couldn't deliver this order, so we're " +
        `holding it until ${label(q.until)}. Choose ${day} or a pickup ` +
        `with Change items, or cancel it for a refund of ${dollars(back)}. ` +
        `${ifUnanswered}`);
      pickup.hidden = false;
    }

    const note = qs(node, "[data-out='note']");

    if (order.cancelRequested) {
      write(note, "We're refunding this order. Your money goes back " +
        "to the way you paid.");
      note.hidden = false;
    } else if (order.refunds.length) {
      const back = total(order.refunds);
      const what = back >= total(order.payments)
        ? "Refunded"
        : `Refunded ${dollars(back)}`;

      write(note, `${what} on ${
        placed(order.refunds.at(-1).at)}, back to the way you paid.`);
      note.hidden = false;
    } else if (order.status === "unpaid" && order.due > 0) {
      // An order the farm made (#181). Draft wording.
      write(note, `Not paid yet: ${dollars(order.due)} due.`);
      note.hidden = false;
    } else if (order.status === "abandoned") {
      write(note, "This order wasn't paid by the cutoff, so it was " +
        "canceled.");
      note.hidden = false;
    }

    const lines = qs(node, "[data-out='lines']");

    // Each line links back to the order page with that item in the
    // cart; a plain link, so it works everywhere and needs no state.
    for (const line of order.lines) {
      const li = clone("tpl-line");
      const add = qs(li, "[data-out='add']");

      qs(li, "[data-out='qty']").textContent = `${line.qty} ×`;
      write(qs(li, "[data-out='label']"), line.giftCard
        ? `${line.label}, ${cardState(line, this.terms.timeZone)}`
        : line.label);
      qs(li, "[data-out='total']").textContent = dollars(line.lineTotal * 100);
      if (line.giftCard) {
        add.remove();
      } else {
        add.href = addUrl([line]);
        add.setAttribute("aria-label", `Add ${line.qty} × ${line.label} ` +
          "to your cart again");
      }
      lines.appendChild(li);
    }

    const totals = qs(node, "[data-out='totals']");
    const row = (dt, dd, className) => {
      const wrap = el("div", className);

      wrap.appendChild(el("dt", "", dt));
      wrap.appendChild(el("dd", "", dd));
      totals.appendChild(wrap);
    };
    const t = order.totals;

    if (t.discountAmount) {
      row(t.discountLabel || "Discount", `−${dollars(t.discountAmount)}`);
    }
    if (order.fulfilment.method === "delivery") {
      row("Delivery fee",
        t.deliveryFee ? `+${dollars(t.deliveryFee)}` : "Free");
    }
    // The credit the order used (#1029), both kinds in one row as the
    // cart showed it (2026-12-15: a row for each).
    const used = (t.credit || 0) + (t.giftCard || 0);

    if (used) row("Credit", `−${dollars(used)}`);
    row("Total", dollars(t.total), "account-totals-total");
    if (order.payments.length) {
      row("Paid with", paidWithLine(order.payments));
    }

    const actions = qs(node, "[data-out='actions']");
    const button = (text, className, onClick) => {
      const b = el("button", `btn btn-sm ${className}`, text);

      b.type = "button";
      b.addEventListener("click", onClick);
      actions.appendChild(b);
    };

    // Reorder is a plain link: the order page does the adding. An order
    // of gift cards alone has nothing it could add (#1029, criterion
    // 28).
    if (order.lines.some((l) => !l.giftCard)) {
      const again = el("a", "btn btn-sm btn-outline-primary", "Reorder");

      again.href = addUrl(order.lines);
      again.setAttribute("aria-label", `Add everything in ${order.id} to ` +
        "your cart again");
      actions.appendChild(again);
    }

    if (order.canChange) {
      // Named by what it changes, beside Change items (#442). Draft
      // wording.
      button(order.fulfilment.method === "delivery"
        ? "Change delivery" : "Change pickup", "btn-outline-primary",
      () => this.openChange(order, card));

      // What is in it and how it comes are changed on the order page,
      // which prices the change (#160). Draft wording.
      const items = el("a", "btn btn-sm btn-outline-primary", "Change items");

      items.href = `/order/?edit=${encodeURIComponent(order.id)}`;
      actions.appendChild(items);
    }
    if (order.canCancel) {
      button("Cancel order", "btn-outline-secondary",
        () => this.openCancel(order, card));
    }
    if (["paid", "fulfilled"].includes(order.status)) {
      button("Report a problem", "btn-outline-secondary",
        () => this.openReturn(order, card));
    }
    for (const r of order.returns || []) {
      const p = el("p", "account-return", `Problem reported ${placed(r.at)}: ${
        r.status === "requested" ? "we're on it." : r.status}`);

      actions.appendChild(p);
    }

    return node;
  }

  // A one-press action on an order. The answer is the order as it now
  // stands, or an error.
  async post(order, action, thanks) {
    const { ok, data } = await api(
      `/api/account/orders/${order.id}/${action}`, { method: "POST", body: {} }
    );

    if (!ok) {
      this.say((data.errors && data.errors.order)
        || "Something went wrong. Please try again.");

      return;
    }

    this.replaceOrder(data.order);
    this.say(thanks);
  }

  panel(card) {
    const p = qs(card, "[data-out='panel']");

    p.textContent = "";
    p.hidden = false;

    return p;
  }

  closePanel(card) {
    const p = qs(card, "[data-out='panel']");

    p.textContent = "";
    p.hidden = true;
  }

  // A location by its code, or null.
  place(code) {
    return this.locations.find((l) => l.code === code) || null;
  }

  async dateList(method) {
    if (!this.dates) {
      const { ok, data } = await api("/api/dates");

      this.dates = ok ? data : {};
      // A buying group's member (#471) moves a round order among the
      // group's open rounds, which /api/dates never lists: the
      // account's group is asked for them. They are Group orders'
      // (#749, #762), never among the pick-up days. A host is a member
      // that /api/me names but the record never does (#772).
      if (ok && this.customer && (this.customer.memberGroup || this.member)) {
        const mine = await api("/api/group", { method: "POST", body: {} })
          .catch(() => ({ ok: false, data: null }));

        if (mine.ok && mine.data && mine.data.dates) {
          this.dates.group = mine.data.dates;
          this.roundSeries = mine.data.group && mine.data.group.series;
          this.locations = [...this.locations,
            ...((mine.data.group || {}).places || {}).locations || []];
        }
      }
    }

    return this.dates[method] || [];
  }

  async openChange(order, card) {
    const isDelivery = order.fulfilment.method === "delivery";
    const node = clone(
      isDelivery ? "tpl-change-delivery" : "tpl-change-pickup"
    );
    const form = qs(node, "form");
    const select = qs(form, "[data-dates]");
    const scheduled = !!order.pickup;
    // A round order changes among the group's rounds (#762).
    const round = scheduled && !!order.pickup.group;
    const list = round ? "[data-rounds]" : "[data-pickups]";
    const dates = await this.dateList(round ? "group"
      : scheduled ? "scheduled" : order.fulfilment.method);

    // A scheduled pickup chooses an occurrence, any open date at any
    // place, in the order page's layout (#703). The others choose a
    // date.
    if (scheduled) {
      this.drawPickups(form, order, dates, round);
    } else {
      const held = order.fulfilment.date;

      for (const d of dates) {
        const option = document.createElement("option");

        option.value = d.date;
        option.textContent = d.label;
        select.appendChild(option);
      }
      if (!dates.some((d) => d.date === held)) {
        const option = document.createElement("option");

        option.value = held;
        option.textContent = `${when(order).replace(
          `${METHOD.scheduled}, `, ""
        )} (as booked)`;
        select.prepend(option);
      }
      select.value = held;
    }
    qs(form, "[name='notes']").value = order.notes || "";

    if (isDelivery) {
      const d = order.fulfilment.delivery || {};

      qs(form, "[name='cooler']").value = d.cooler || "";
      qs(form, "[name='gate']").value = d.gate || "";
      qs(form, "[name='dnotes']").value = d.notes || "";
    } else {
      for (const part of all(form, "[data-onfarm]")) {
        part.hidden = order.fulfilment.method !== "onfarm";
      }
      qs(form, "[data-day]").hidden = scheduled;
      qs(form, "[data-scheduled]").hidden = !scheduled || round;
      qs(form, "[data-group]").hidden = !round;
      if (order.fulfilment.method === "onfarm") {
        const draw = () => this.drawWindows(form, order, dates, select.value);

        select.addEventListener("change", draw);
        draw();
      }
    }

    qs(form, "[data-close]").addEventListener("click",
      () => this.closePanel(card));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (isBusy(busyButton(form))) return;

      const body = { notes: qs(form, "[name='notes']").value };

      if (scheduled) {
        body.method = "scheduled";
        body.occurrence = (qs(form, `${list} input:checked`)
          || {}).value || "";
      } else {
        body.date = select.value;
      }

      if (isDelivery) {
        body.delivery = {
          cooler: qs(form, "[name='cooler']").value,
          gate: qs(form, "[name='gate']").value,
          notes: qs(form, "[name='dnotes']").value,
        };
      } else if (order.fulfilment.method === "onfarm") {
        const window = qs(form, "[name='window']:checked");

        body.onfarm = { window: window ? window.value : "" };
      }

      const { ok, data } = await whileBusy(busyButton(form), api(
        `/api/account/orders/${order.id}/change`, { method: "POST", body }
      ));

      if (!ok) {
        this.showErrors(form, data.errors);

        return;
      }

      this.replaceOrder(data.order);
      this.say("Order updated. We emailed you the new details.");
    });

    this.panel(card).appendChild(node);
    (scheduled ? qs(form, `${list} input:checked`) : select).focus();
  }

  // Every open scheduled pickup as the order page shows it, grouped
  // under its date (#703, order/pickup-days.js), the booked one
  // chosen. A booked pickup no longer open is offered too, marked as
  // booked, so the notes can change without moving it. A round order
  // (`round`) offers the group's open rounds instead, under Group
  // orders, as the order page does (#749, #762); a pickup never does.
  drawPickups(form, order, dates, round = false) {
    const p = order.pickup;
    const f = order.fulfilment;
    const held = p.occurrence || f.occurrence;
    const part = round ? "rounds" : "pickups";
    const box = qs(form, `[data-${part}]`);
    const name = qs(form, `[data-${part}-label]`);
    const id = `change-${order.id}`;
    const choices = scheduledChoices(round ? dates
      : dates.filter((d) => d.series !== this.roundSeries));

    if (!choices.some((d) => d.value === held)) {
      choices.push(scheduledChoice({
        occurrence: held, date: f.date, label: label(f.date),
        series: p.series, name: p.name, location: p.location,
        window: [p.window, "(as booked)"].filter(Boolean).join(" "),
      }));
    }
    name.id = `${id}-label`;
    box.setAttribute("aria-labelledby", name.id);
    (round ? drawRounds : drawPickupDays)(box, choices, {
      place: (code) => this.place(code), name: "occurrence", id, pick: held,
    });
  }

  // The chosen day's pickup times, from the farm's schedule (W11d),
  // each on its own line with its times in full, as on the order page
  // (#616); the booked time reads as the order card does.
  // The day as booked, if the schedule no longer has it, keeps just
  // the booked time, so the notes can change without moving it.
  drawWindows(form, order, dates, date) {
    const box = qs(form, "[data-windows]");
    const tpl = qs(form, "#tpl-change-window");
    const o = order.fulfilment.onfarm || {};
    const checked = qs(box, "input:checked");
    const current = checked ? checked.value : o.window;
    const day = dates.find((d) => d.date === date);
    const booked = pickupTimes(o);
    const windows = day ? day.windows
      : date === order.fulfilment.date && booked
        ? [{ id: o.window, label: `${windowLabel(booked)} (as booked)` }]
        : [];
    const pick = windows.some((w) => w.id === current) ? current
      : windows[0] && windows[0].id;

    box.textContent = "";
    for (const w of windows) {
      const node = tpl.content.cloneNode(true);
      const input = qs(node, "input");

      input.value = w.id;
      input.checked = w.id === pick;
      if (w.from && w.to) setWhole(qs(node, "span"), windowLabel(w));
      else write(qs(node, "span"), w.label);
      box.appendChild(node);
    }
  }

  openCancel(order, card) {
    const node = clone("tpl-cancel");
    const form = qs(node, "form");

    // After a missed delivery the fee stays (#193). James's words of
    // 2026-11-02 (#237).
    write(qs(form, "[data-out='explain']"), order.keptFee
      ? `The delivery fee of ${dollars(order.keptFee)} isn't refunded ` +
        "because we made the trip. We'll refund the rest the way you " +
        "paid, usually within a few business days."
      : "We'll refund you the way you paid, usually within a few " +
        "business days.");
    qs(form, "[data-close]").addEventListener("click",
      () => this.closePanel(card));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (isBusy(busyButton(form))) return;

      const { ok, data } = await whileBusy(busyButton(form), api(
        `/api/account/orders/${order.id}/cancel`, { method: "POST", body: {} }
      ));

      if (!ok) {
        this.say((data.errors && data.errors.order)
          || "Something went wrong. Please try again.");

        return;
      }

      this.replaceOrder(data.order);
      // When the refund couldn't go through at once, the order is only
      // flagged for the farm to refund (copy's #158 review; draft).
      this.say(data.order.status === "cancelled"
        ? "Your order's canceled, and your refund is on its way."
        : "We've received your cancellation request. We'll refund you " +
          "the way you paid and email you when it's done.");
    });

    this.panel(card).appendChild(node);
    qs(card, "[data-close]").focus();
  }

  openReturn(order, card) {
    const node = clone("tpl-return");
    const form = qs(node, "form");
    const items = qs(form, "[data-items]");

    // An order of cards alone has no items to ask about.
    if (!order.lines.some((l) => !l.giftCard)) {
      qs(form, "[data-out='which']").remove();
    }

    // A gift card is no item to return, so none is offered here.
    for (const line of order.lines.filter((l) => !l.giftCard)) {
      const wrap = el("label", "form-check");
      const box = el("input", "form-check-input");

      box.type = "checkbox";
      box.name = "skus";
      box.value = line.sku;
      wrap.appendChild(box);
      wrap.appendChild(el("span", "form-check-label",
        ` ${line.qty} × ${line.label}`));
      items.appendChild(wrap);
    }

    qs(form, "[data-close]").addEventListener("click",
      () => this.closePanel(card));
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (isBusy(busyButton(form))) return;

      const body = {
        reason: qs(form, "[name='reason']").value,
        skus: all(form, "[name='skus']:checked").map((b) => b.value),
      };
      const { ok, data } = await whileBusy(busyButton(form), api(
        `/api/account/orders/${order.id}/return`, { method: "POST", body }
      ));

      if (!ok) {
        this.showErrors(form, data.errors);

        return;
      }

      this.replaceOrder(data.order);
      this.say("Thanks. We'll answer by email.");
    });

    this.panel(card).appendChild(node);
    qs(card, "[name='reason']").focus();
  }

  replaceOrder(order) {
    this.orders = this.orders.map((o) => (o.id === order.id ? order : o));
    this.renderOrders();
    this.renderReceipts();
    const card = document.getElementById(`order-${order.id}`);

    if (card) card.scrollIntoView({ block: "nearest" });
  }

  renderReceipts() {
    const list = document.getElementById("receipts-list");
    // One item per payment: an order changed after paying has several.
    const rows = this.orders.flatMap((order) => order.payments
      .map((payment, i) => ({ order, payment, i })));

    list.textContent = "";
    document.getElementById("receipts-empty").hidden = rows.length > 0;
    list.hidden = rows.length === 0;
    document.querySelector("[data-download='receipts']")
      .closest("[data-download-row]").hidden = rows.length === 0;

    for (const { order, payment, i } of rows) {
      const node = clone("tpl-receipt");
      const item = qs(node, "[data-receipt-item]");
      const set = (name, text) => write(qs(node, `[data-out="${name}"]`),
        text);
      const back = total(order.refunds.filter((r) => r.payment === i));
      const link = qs(node, "[data-out='link']");

      item.dataset.status = back >= payment.amount ? "cancelled"
        : order.status;
      set("id", order.id);
      set("paid", payment.at ? `Paid ${placed(payment.at)}` : "");
      set("amount", dollars(payment.amount));
      set("method", paidWith(payment));
      if (back) {
        set("status", back >= payment.amount ? "Refunded" : `Refunded ${
          dollars(back)}`);
      } else {
        set("status", statusOf(order) || "");
      }

      if (payment.receiptUrl) {
        const a = el("a", "", "Receipt");

        a.href = payment.receiptUrl;
        a.target = "_blank";
        a.rel = "noopener";
        link.appendChild(a);
      } else if (payment.method === "venmo") {
        // PayPal gives Venmo no receipt link: ours, under the table.
        const a = el("a", "", "Receipt");

        a.href = "#receipt-card";
        a.addEventListener("click", (e) => {
          e.preventDefault();
          this.showReceipt(order, payment);
        });
        link.appendChild(a);
      }
      list.appendChild(node);
    }
  }

  // Our receipt for one Venmo payment (#238): what PayPal and the
  // order hold, and the farm's name and address.
  showReceipt(order, payment) {
    const card = document.getElementById("receipt-card");
    const set = (key, text) => write(qs(card, `[data-receipt="${key}"]`),
      text);
    const row = (key, text) => {
      const dt = qs(card, `[data-receipt-row="${key}"]`);

      dt.hidden = !text;
      dt.nextElementSibling.hidden = !text;
      set(key, text || "");
    };

    write(document.getElementById("receipt-card-h"),
      `Receipt for ${order.id}`);
    set("paid", payment.at ? placed(payment.at) : "");
    set("amount", dollars(payment.amount));
    row("payer", payment.payer);
    row("capture", payment.paypalCaptureId
      ? `PayPal ${payment.paypalCaptureId}` : "");
    card.hidden = false;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  renderSupportOrders() {
    const select = document.getElementById("sup-order");

    for (const order of this.orders) {
      const option = document.createElement("option");

      option.value = order.id;
      option.textContent = `${order.id}, ${when(order)}`;
      select.appendChild(option);
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  if (document.getElementById("account-app")) new Account().start();
});
