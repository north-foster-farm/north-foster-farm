// Server-side validation. The browser runs the same checks for
// guidance, but this is the gate: nothing the client claims about
// money or dates is trusted.

import { archived } from "./catalog.mjs";
import {
  cutoffFor, datesFor, graceRound, isDeliveryDay, occurrenceFor,
} from "./dates.mjs";
import { legacyOccurrence } from "./events.mjs";
import { moneyOn } from "./money-on.mjs";
import { perkEffects } from "./perks.mjs";
import {
  emailOnly, isGiftLine, readGiftLines, toBuyer, totalOf,
} from "./gift-lines.mjs";
import { giverError, plainText } from "./gift-plain.mjs";
import { computeTotals, meetsMinimum } from "./totals.mjs";
import { today } from "./zoned.mjs";
import {
  enterField, fieldError,
} from "../../utils/field-errors.mjs";
import { normalizeEmail, receivedEmail } from "../../utils/email.js";

export const METHODS = ["onfarm", "scheduled", "delivery"];
export const CONTACT = ["text", "call"];

const text = (value, max = 200) =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

const digits = (value) => text(value).replace(/\D/g, "");

export const phoneOk = (value) => {
  const d = digits(value);

  return d.length === 10 || (d.length === 11 && d.startsWith("1"));
};

// Approved ZIP passes; an unlisted ZIP with an in-state prefix warns
// and flags the order; anything else is blocked. A state can limit
// what it may receive (Connecticut takes eggs only for now).
export const zipInfo = (zip, area) => {
  const z = digits(zip).slice(0, 5);

  if (z.length !== 5) return { status: "invalid", state: null };

  for (const state of area.states) {
    for (const town of state.towns) {
      if (town.zips.includes(z)) return { status: "approved", state };
    }
  }

  const nearby = area.warnPrefixes.some((p) => z.startsWith(p));

  return { status: nearby ? "unlisted" : "outside", state: null };
};

export const zipStatus = (zip, area) => zipInfo(zip, area).status;

// Items a state cannot receive, given the lines and the state entry.
export const disallowedFor = (lines, state) => {
  if (!state || !state.onlyGroups) return [];

  return lines.filter((line) => !state.onlyGroups.includes(line.groupKey));
};

// The typed code, normalised: upper case, letters and digits only.
export const normalizeCode = (value) =>
  text(value, 40).toUpperCase().replace(/[^A-Z0-9-]/g, "");

// The entry for a typed code, or null. Unknown codes are harmless:
// the order goes through without one, and the page says so.
export const findCode = (value, codes) => {
  const wanted = normalizeCode(value);

  if (!wanted) return null;

  const found = (codes || []).find((c) => normalizeCode(c.code) === wanted);

  return found ? { ...found, code: wanted } : null;
};

// The payload's gift cards (#1029, step 4), or a change's kept ones,
// and whether they are all the order holds and all go by email.
// -> { cards, total, error, only }
const cardsOf = (p, { now, terms, giftCaps, keepCards }) => {
  const read = keepCards
    ? { cards: keepCards, total: totalOf(keepCards), error: null }
    : readGiftLines(p.lines, { now, timeZone: terms.timeZone,
      caps: giftCaps });
  const items = (Array.isArray(p.lines) ? p.lines : [])
    .filter((raw) => !isGiftLine(raw));

  // Refused, the cards ask for no way to get the order: their own
  // error is the one to fix.
  return { ...read, only: !items.length
    && (!!read.error || emailOnly(read.cards)) };
};

// A buyer's names in their plain form when the order holds a card,
// which may carry them (criterion 22).
const giverPlain = (customer, lines) => {
  if (!(Array.isArray(lines) && lines.some(isGiftLine))) return customer;

  const plain = (v) => (typeof v === "string" ? plainText(v) : v);

  return { ...customer, firstName: plain(customer.firstName),
    lastName: plain(customer.lastName) };
};

// Why the buyer can't give the order's cards under the name typed at
// checkout, or null: a card sent anonymously does not use it.
const giverOf = (customer, gifts, keepCards) => (keepCards
  || !gifts.cards.some((line) => !line.giftCard.anonymous) ? null
  : giverError(customer));

// Returns { ok: true, order } or { ok: false, status, errors, dates? }.
// `group` is the signed-in customer's discount group, never the
// payload's: the server decides who gets it. `codes` is the list of
// discount codes, on the server; the page, which has no list, passes
// the entry it resolved as `code`. `schedule` is the farm's parsed
// pickup windows (lib/schedule.mjs): the functions read them from the
// environment, the page from /api/dates.
// `held`, for a paid order being changed, is { [sku]: qty } of what it
// already holds: a line that sold out or was archived since may keep
// up to that many, and never gain (6305650920).
// `farm` is the farm's own change from the CLI: it may book any
// occurrence of a series that isn't archived, whatever the pickup
// schedule has opened.
// `kept` is the occurrence the order already holds: the customer's own
// edit may keep it, though no customer could choose it now.
// `keptDate` is the delivery day the order already holds: the
// customer's own edit may keep it until its cutoff, though the farm
// has since moved that week's delivery to another day (#640).
// `waive.minimum` lets a delivery under the minimum through, and
// `waive.fee` takes the delivery fee off: the caller has checked the
// customer's pass (lib/passes.mjs, #182), and the order says it used
// one in `flags.minimumWaived` and `totals.feeWaived`.
// `lock` is a buying group member's member price list (#471), the
// group's `priceLock`, which the caller has settled from the group
// code or the customer's record; `terms.groups` then names the group
// too, so its pickup is offered. `deliverTo` is the group's place
// (data/locations.json): a delivery with `delivery.toGroup` true goes
// to its address, a Thursday delivery like any other (James,
// 6406932945), with the usual minimum and fee. The order page no
// longer offers it (#626, parked on `parked/group-delivery`); the
// server still takes it, and an edit keeps a stored one.
// `credit` and `giftCard` are the signed-in account's store credit and
// gift card money in cents (lib/credit.mjs), which the caller has read,
// and `use` which of them the customer chose (#1029); the totals take
// as much of each chosen one as the order needs, and `total` is then
// the money due.
// `perks` is the customer's perk types in force (#514), never the
// payload's: like `group`, the server reads them from the signed-in
// account, or the farm's command from the record. One that lifts the
// minimum lets a delivery under it through, as a pass does, and the
// totals take the rest.
// `giftCaps` is data/gift-cards.json, where gift cards are sold (the
// order page, #1029 step 4): the payload's card lines are checked by
// the dialog's rules (gift-lines.mjs). Without it a card line is
// refused. `keepCards` is a paid order's own card lines, which a
// change keeps as they are. An order of emailed cards alone has
// nothing to hand over: its method is "email", with no date.
export const validateOrder = (payload, {
  index, terms, now, group, codes, code, lock = null, deliverTo = null,
  credit = 0, giftCard = 0, use = null, schedule = [], held = {}, waive = {},
  placed = null, farm = false, kept = null, keptDate = null, perks = [],
  giftCaps = null, keepCards = null,
}) => {
  const errors = {};
  const p = payload && typeof payload === "object" ? payload : {};
  const discountCode = codes ? findCode(p.code, codes) : code || null;
  const customer = giverPlain(p.customer || {}, p.lines);
  const gifts = cardsOf(p, { now, terms, giftCaps, keepCards });
  const fulfilment = gifts.only ? {} : p.fulfilment || {};

  const giftError = gifts.error || giverOf(customer, gifts, keepCards);

  if (giftError) errors.giftCard = giftError;
  // An order being changed keeps the prices of the day it was placed.
  const money = moneyOn(terms.money,
    today(placed ? new Date(placed) : now, terms.timeZone));

  const firstName = text(customer.firstName, 60);
  const lastName = text(customer.lastName, 60);
  // The full name stays on the record: templates, Square, the CLI and
  // orders placed before the split all read it.
  const name = [firstName, lastName].filter(Boolean).join(" ");
  // Normalized before it is checked, so the record and Square carry
  // the address without a trailing period (#678).
  // Decoded once, cleaned and checked first (#758).
  const typed = text(customer.email, 254);
  const checked = receivedEmail(typed);
  const email = checked || normalizeEmail(typed);
  const phone = text(customer.phone, 40);
  const contact = text(customer.contact, 10);
  // The farm-news box. Only a ticked box means anything: it opts the
  // customer in; unticked leaves the record as it was.
  const marketing = customer.marketing === true;

  if (!firstName) {
    errors["customer.firstName"] = "Please enter your first name.";
  }
  if (!lastName) errors["customer.lastName"] = "Please enter your last name.";
  if (!checked) {
    errors["customer.email"] = fieldError("email", email);
  }
  // Delivery needs a phone for the driver; pickup and the drop site
  // can do without. A number given must be one we could use.
  if (!phone) {
    if (fulfilment.method === "delivery") {
      errors["customer.phone"] = enterField("phone");
    }
  } else if (!phoneOk(phone)) {
    errors["customer.phone"] = fieldError("phone", phone);
  }
  if (!CONTACT.includes(contact)) {
    errors["customer.contact"] = "Choose text or call.";
  }

  const lines = [];
  const seen = new Set();

  for (const raw of Array.isArray(p.lines) ? p.lines : []) {
    const sku = text(raw && raw.sku, 40);
    const qty = Number(raw && raw.qty);
    const item = index.get(sku);

    if (!item || seen.has(sku)) continue;
    seen.add(sku);

    if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
      errors[`lines.${sku}`] = "Quantities are whole numbers from 1 to 99.";
      continue;
    }
    if ((!item.inStock || archived(item)) && qty > (held[sku] || 0)) {
      errors[`lines.${sku}`] = archived(item)
        ? `${item.lineName} is not available.`
        : `${item.lineName}: out of stock.`;
      continue;
    }

    lines.push({ sku, qty, item, groupKey: item.groupKey });
  }

  const lineErrors = Object.keys(errors).some((k) => k.startsWith("lines."));

  // A change keeps the cards a paid order holds, and is still refused
  // when it would leave them alone, as any change that leaves nothing
  // (#1029, step 4, criterion 21): the cards are paid already.
  if (lines.length === 0 && !lineErrors
    && (keepCards || !gifts.cards.length) && !gifts.error) {
    errors.lines = "Add at least one item.";
  }

  // A page from before the model posts `scituate`, or `market` and a
  // site, with a date: the same occurrence, named the old way.
  const posted = text(fulfilment.method, 20);
  const method = gifts.only ? "email"
    : posted === "scituate" || posted === "market" ? "scheduled" : posted;

  if (!METHODS.includes(method) && !gifts.only) {
    errors["fulfilment.method"] = "Choose how you'd like to get your order.";
  }

  // A scheduled pickup names its occurrence; the date check below holds
  // a customer to the ones the pickup schedule has opened.
  const occurrence = method !== "scheduled" ? null
    : posted === "scheduled" ? text(fulfilment.occurrence, 20)
      : legacyOccurrence(terms.model, posted, text(fulfilment.site, 40),
        text(fulfilment.date, 10)) || "";

  if (method !== "scheduled" && text(fulfilment.occurrence, 20)) {
    errors["fulfilment.occurrence"] = "Choose where you'd like to pick up.";
  }

  // A member's delivery to the group's place (#471) takes the place's
  // address, never the payload's; the cooler line is a draft.
  const given = fulfilment.delivery || {};
  const toGroup = method === "delivery" && !!deliverTo
    && given.toGroup === true;
  const where = toGroup
    ? {
      ...given,
      address1: deliverTo.street, address2: "", town: deliverTo.city,
      zip: deliverTo.zip,
      cooler: text(given.cooler, 300) || `The cooler at ${deliverTo.name}`,
    }
    : given;

  // The ZIP's status feeds the totals (an unlisted Rhode Island ZIP
  // adds the outside-area fee) before the delivery block reads it.
  const zipStatus = method === "delivery"
    ? zipInfo(where.zip, terms.area).status
    : null;
  const totals = computeTotals({
    lines, method, index, money, group, code: discountCode, lock,
    zipStatus, waiveFee: !!waive.fee, credit, giftCard, use, perks,
    giftCards: gifts.total,
  });
  const waiveMinimum = !!waive.minimum || perkEffects(perks).minimum;
  const out = {
    customer: {
      firstName, lastName, name, email, phone, contact, marketing,
    },
    method,
  };

  if (method === "onfarm") {
    const f = fulfilment.onfarm || {};
    const window = text(f.window, 20);

    // James's wording (#706), as Proceed to checkout shows it.
    if (!window) errors["onfarm.window"] = "Please select a pick-up time.";
    out.onfarm = { window };
  }

  // Nothing is chosen for the customer: a scheduled pickup without its
  // occurrence is incomplete, like an on-farm pickup without its time.
  if (method === "scheduled" && posted === "scheduled" && !occurrence) {
    errors["fulfilment.occurrence"] = "Choose a pick-up day and place.";
  }

  if (method === "delivery") {
    const f = where;

    // A pass is used only when the order needs it.
    if (!meetsMinimum(totals, money) && waiveMinimum) {
      out.minimumWaived = true;
    } else if (!meetsMinimum(totals, money)) {
      errors["delivery.minimum"] =
        `Delivery requires $${money.deliveryMinimum} or more after ` +
        "discounts. On-farm pickup and our pick-up days have no " +
        "minimum.";
    }

    const { status, state } = zipInfo(f.zip, terms.area);

    if (status === "invalid") {
      errors["delivery.zip"] = fieldError("zip", f.zip);
    } else if (status === "outside") {
      errors["delivery.zip"] = "That's outside our delivery area.";
    } else if (disallowedFor(lines, state).length) {
      errors["delivery.zip"] = state.note;
    }
    if (!text(f.address1)) {
      errors["delivery.address1"] = "Please enter your street address.";
    }
    if (!text(f.town)) {
      errors["delivery.town"] = "Please enter your city or town.";
    }
    if (!text(f.cooler)) {
      errors["delivery.cooler"] = "Tell us where the cooler will be.";
    }

    out.delivery = {
      address1: text(f.address1, 200),
      address2: text(f.address2, 200),
      town: text(f.town, 100),
      state: state ? state.code : null,
      zip: digits(f.zip).slice(0, 5),
      cooler: text(f.cooler, 300),
      notes: text(f.notes, 1000),
      zipStatus: status,
      // Only on a delivery to the group's place, so no other record
      // changes.
      ...(toGroup ? { toGroup: true } : {}),
    };
  }

  // The chosen date must still be valid now, not when the page loaded.
  // A scheduled pickup with nothing chosen has no date to hold yet: the
  // error above is all there is to say, not a lapsed pickup.
  const unchosen = method === "scheduled" && posted === "scheduled"
    && !occurrence;

  if (METHODS.includes(method) && !unchosen) {
    const dates = datesFor(method, now, terms, schedule, farm);
    const date = text(fulfilment.date, 10);
    // The occurrence an order already holds stays valid for the
    // customer's own edit of it, though no longer offered to choose.
    const holding = method === "scheduled" && occurrence === kept
      ? occurrenceFor(terms, occurrence) : null;
    // A buying group's round takes orders until 6:00 AM after its
    // cutoff (#749): a member paying as it closes is not turned away.
    const grace = method === "scheduled" && !farm && occurrence
      ? graceRound(now, terms, schedule, occurrence) : null;
    // So does a delivery Thursday the schedule has since replaced, until
    // its cutoff (#640): a placed order's date never moves by itself.
    const replaced = method === "delivery" && keptDate && date === keptDate
      && isDeliveryDay(date, terms) && !isDeliveryDay(date, terms, schedule)
      && now.getTime() <= cutoffFor(date, terms).getTime();
    const day = method === "scheduled"
      ? (dates.find((d) => d.occurrence === occurrence)
        || (holding && { date: holding.date }) || grace)
      : dates.find((d) => d.date === date) || (replaced && { date });
    // A date sent with an occurrence must be the occurrence's own.
    const mismatch = method === "scheduled" && day && date
      && date !== day.date && posted === "scheduled";
    // A pickup time the schedule no longer has is as stale as a closed
    // date: 409 with the fresh list, so the page can offer the rest.
    const gone = method === "onfarm" && day && out.onfarm.window
      && !day.windows.some((w) => w.id === out.onfarm.window);

    if (gone) {
      const status = Object.keys(errors).length ? 422 : 409;

      return {
        ok: false,
        status,
        errors: {
          ...errors,
          "onfarm.window": "That pick-up time is no longer available.",
        },
        dates,
      };
    }
    if (!day || mismatch) {
      const status = Object.keys(errors).length ? 422 : 409;

      return {
        ok: false,
        status,
        errors: {
          ...errors,
          ...method === "scheduled"
            ? { "fulfilment.occurrence": "That pickup is no longer " +
              "available." }
            : { "fulfilment.date": "That date is no longer available." },
        },
        dates,
      };
    }
    out.date = day.date;

    // The window's own times go on the record, so everything after
    // (Square, the emails, the CLI) reads them without the schedule.
    const w = method === "onfarm"
      && day.windows.find((x) => x.id === out.onfarm.window);

    if (w) out.onfarm = { window: w.id, from: w.from, to: w.to };
  }

  if (Object.keys(errors).length) return { ok: false, status: 422, errors };

  return {
    ok: true,
    order: {
      customer: out.customer,
      fulfilment: {
        method,
        date: out.date || null,
        ...occurrence && { occurrence },
        onfarm: out.onfarm || null,
        delivery: out.delivery || null,
      },
      lines: [...lines.map(({ sku, qty, item }) => ({
        sku,
        label: item.lineName,
        name: item.squareName,
        unitPrice: item.price,
        qty,
        lineTotal: qty * item.price,
        squareVariationId: item.squareVariationId || null,
      })), ...toBuyer(gifts.cards, email)],
      totals,
      code: totals.discountCode,
      notes: text(p.notes, 2000),
      source: text(p.source, 100),
      flags: {
        zipUnlisted: !!(out.delivery && out.delivery.zipStatus === "unlisted"),
        minimumWaived: !!out.minimumWaived,
        totalMismatch: Number(p.claimedTotal) !== totals.total,
      },
    },
  };
};
