// A signed-in customer's cart follows them across devices (#149). The
// order draft is kept in the browser as ever; a copy is kept on the
// account too, and whichever was saved last wins. A cleared cart (an
// order placed) is kept as a copy with no payload, so an older cart on
// another device is cleared too rather than coming back. Shared by
// the browser (session/cart-sync.js) and the account API.

import { isGiftLine } from "./gift-lines.mjs";

const MAX_LINES = 200;

const text = (value, max = 200) =>
  typeof value === "string" ? value.slice(0, max) : "";

const obj = (value) => (value && typeof value === "object" ? value : {});

const linesOf = (list) => (Array.isArray(list) ? list : [])
  .map((l) => ({
    sku: text(obj(l).sku, 40),
    qty: Math.min(99, Math.max(0, Math.floor(Number(obj(l).qty) || 0))),
  }))
  .filter((l) => l.sku && l.qty > 0)
  .slice(0, MAX_LINES);

// -> the part of a draft's payload worth carrying to another device:
// the customer's details, the cart, the way and the code, a pass and a
// buying group's code (each asked about again when the draft is
// restored), and a scheduled pickup's occurrence (#521). A payment
// attempt's keys and the claimed total stay with the device.
export const cartOf = (payload) => {
  const p = obj(payload);
  const c = obj(p.customer);
  const f = obj(p.fulfilment);
  const given = obj(f.delivery);
  // A draft ticked for the group's place (#471) holds the place, not
  // the customer's address; with the option parked (#626) it carries
  // as an ordinary delivery with no address.
  const d = given.toGroup === true ? { notes: given.notes } : given;
  const lines = linesOf(p.lines);

  return {
    formVersion: text(p.formVersion, 20),
    customer: {
      firstName: text(c.firstName, 60),
      lastName: text(c.lastName, 60),
      email: text(c.email, 254),
      phone: text(c.phone, 40),
      contact: text(c.contact, 20),
      marketing: c.marketing === true,
    },
    lines,
    fulfilment: {
      method: text(f.method, 20),
      date: text(f.date, 10),
      occurrence: text(f.occurrence, 30),
      onfarm: { window: text(obj(f.onfarm).window, 20) },
      delivery: {
        address1: text(d.address1),
        address2: text(d.address2),
        town: text(d.town, 100),
        zip: text(d.zip, 10),
        cooler: text(d.cooler, 300),
        notes: text(d.notes, 1000),
        // Kept in the shape, never ticked (#626).
        toGroup: false,
      },
    },
    code: text(p.code, 40),
    pass: text(p.pass, 40),
    groupCode: text(p.groupCode, 40),
  };
};

const SKU = /^[\w-]{1,40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const OCCURRENCE = /^[\w-]{1,30}$/;
const WINDOW = /^[\w:.-]{1,20}$/;
const WAYS = ["onfarm", "scheduled", "delivery"];

const match = (value, pattern) => (typeof value === "string"
  && pattern.test(value) ? value : "");

// What the sign-in page carries to a link that may open in another
// browser (#521): the cart lines and the delivery choice (the way, the
// day or the scheduled pickup and the on-farm window), and nothing
// that names the customer or where they live. `draft` is
// { payload, savedAt }, as the browser keeps it. The page sends this
// and the auth API takes it again, so a field not named here never
// reaches the link's record.
// -> { payload, savedAt }, or null with no line to carry.
export const carryOf = (draft) => {
  const r = obj(draft);
  const p = obj(r.payload);
  const f = obj(p.fulfilment);
  const savedAt = Number(r.savedAt);
  // Bounded before anything is read from it: a request may send more.
  const lines = linesOf(Array.isArray(p.lines) && p.lines.slice(0, MAX_LINES))
    .filter((l) => SKU.test(l.sku));

  if (!lines.length || !Number.isFinite(savedAt) || savedAt <= 0) {
    return null;
  }

  const method = WAYS.includes(f.method) ? f.method : "";
  const fulfilment = { method };
  const date = match(f.date, DAY);
  const occurrence = match(f.occurrence, OCCURRENCE);
  const window = match(obj(f.onfarm).window, WINDOW);

  if (date) fulfilment.date = date;
  if (occurrence) fulfilment.occurrence = occurrence;
  if (window) fulfilment.onfarm = { window };

  return { payload: { lines, fulfilment }, savedAt };
};

// A draft's payload once its customer signs out: their details and
// their delivery address and notes go; the cart, the way and the day
// stay. Nothing of theirs then reaches the next account signed in at
// this browser, which the cart would otherwise be carried into.
export const signedOut = (payload) => {
  const p = obj(payload);
  const f = obj(p.fulfilment);

  return { ...p, customer: {}, fulfilment: { ...f, delivery: {} } };
};

// Whether this browser's draft holds someone else's details and must
// be scrubbed as at sign-out (signedOut). `owner` is the draft's tag
// (undefined for a guest's draft); `account` is the tag of the account
// signed in now, or null when no one is, or undefined when not yet
// known. A session that ended without a sign-out, or a different
// account signed in, leaves a draft tagged for someone not here.
export const stray = (owner, account) => Boolean(owner)
  && account !== undefined && owner !== account;

// Which copy wins. `local` is the browser's draft ({ payload, savedAt }
// or null); `remote` is the account's ({ payload | null, savedAt } or
// null when it has never had one). -> "remote" to take the account's
// copy, "local" to send this one up, or null when they agree.
// The account's copy as this device takes it, with the gift cards
// this device holds (#1029, step 4). A copy carries no card line
// (cartOf keeps lines with a SKU alone), so no device ever gets one
// half-formed, and taking the account's copy never takes a card away
// from the browser that holds it. -> the copy to adopt
export const withLocalCards = (remote, local) => {
  const held = (local && local.payload && local.payload.lines) || [];
  const cards = held.filter(isGiftLine);

  if (!cards.length || !remote) return remote;

  const payload = remote.payload || {};

  return {
    ...remote,
    payload: { ...payload, lines: [...(payload.lines || []), ...cards] },
  };
};

export const settle = (local, remote) => {
  const mine = local && local.payload ? Number(local.savedAt) || 0 : 0;
  const theirs = remote ? Number(remote.savedAt) || 0 : 0;

  // Signing in carries a guest's cart into an account that has none.
  if (!remote) return local && local.payload ? "local" : null;
  if (theirs > mine) return "remote";
  if (mine > theirs) return "local";

  return null;
};
