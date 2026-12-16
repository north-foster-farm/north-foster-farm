// Retention and deletion (#189; James, 2026-10-16). Order records are
// kept for good, for reporting; the person on them is not:
//
// - A customer deletes their details from the account page, or the
//   farm does it for them (`bin/nff customers forget`). Their orders
//   stay, re-pointed to the deleted household; everything else that
//   names them goes. Final: the same email signing in again starts a
//   new, empty account, and nothing re-links the old orders.
// - Seven years after an order is placed, the jobs give it the same
//   scrub, whether or not the account is still open.
// - Deleting details also deletes the Square customer profile(s) the
//   customer's own orders name (D-189, 2026-10-17): never one found by
//   name or email, and Square keeps the payments. It happens first, so
//   if Square cannot be reached nothing else is deleted and the
//   customer can try again.
// - A help or contact message is deleted seven years after it was
//   sent, or at once when its sender deletes their details.
// - A minimum pass (lib/passes.mjs) tied to an email loses the email
//   once it can no longer be used (used up, revoked or expired; #301).
//   Deleting details revokes the customer's open passes and scrubs
//   the email off every pass of theirs.
// - Deleting details reissues the account's gift card balance as a new
//   card emailed to the address (lib/giftcard-reissue.mjs), takes the
//   address off every gift card that names it, and deletes the ledger:
//   store credit ends with the account (#1029). A gift card's buyer
//   and recipient are scrubbed on the orders' seven years. A deletion
//   that stopped after its new cards were made is finished by the
//   jobs, whole (finishDeletions). The closed ledger is what drives
//   them, so it is the last record the deletion removes.
//
// A scrubbed order keeps its date, lines, prices, totals, payments,
// how it was fulfilled, the pickup window or the scheduled pickup's
// occurrence (and the moves between occurrences in its history), and
// the town, state and ZIP. None of that is personal, and the farm's
// records need it. It loses the name, email, phone, street address, the
// notes and anything else the customer wrote.

import { listAddressed, listLatest } from "./address-key.mjs";
import { normalizeEmail } from "./auth.mjs";
import { refuseClosed } from "./closed-address.mjs";
import {
  authRecordsFor, deleteAuth, deleteStaleIndex,
} from "./auth-records.mjs";
import {
  CLOSED_MS, HoldPending, deleteLedger, markClosed,
} from "./credit.mjs";
import {
  checkCodeSecret, dropDeletion, reissueBalance,
} from "./giftcard-reissue.mjs";
import {
  goneCards, scrubFor, withoutPeople,
} from "./giftcard-scrub.mjs";
import { namingKeys, scrubbed } from "./group-log.mjs";
import { log } from "./log.mjs";
import { maskEmail, maskIn } from "./mask.mjs";
import * as newsApi from "./news.mjs";
import { endPass, passEnded } from "./passes.mjs";
import {
  OPEN, allOrders, deleteByEmail, deleteCustomer, getCustomer, getOrder,
  listCheckouts, ordersFor, paymentsOf, updateOrder,
} from "./records.mjs";
import * as squareApi from "./square.mjs";

export const SCRUB_AFTER_YEARS = 7;

// The Null Object every forgotten order points to: the fields a
// customer has, empty, so whatever reads an order needs no special
// case.
export const DELETED_HOUSEHOLD = Object.freeze({
  household: "deleted",
  deleted: true,
  firstName: "",
  lastName: "",
  name: "Deleted customer",
  email: "",
  phone: "",
  contact: "",
});

export const isScrubbed = (order) =>
  !!(order && order.customer && order.customer.deleted);

const KEPT_DELIVERY = ["town", "state", "zip", "zipStatus"];

const pick = (obj, keys) => Object.fromEntries(
  keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]])
);

// A payment keeps its amount, method and processor ids; the Venmo
// payer and the receipt link (a page that names the buyer) go.
const scrubPayment = (payment) => {
  const rest = { ...payment };

  delete rest.payer;
  delete rest.receiptUrl;

  return rest;
};

// The order without its person. Pure; idempotent.
export const scrubOrder = (order, now = new Date()) => {
  const f = order.fulfilment || {};
  const next = {
    ...order,
    customer: { ...DELETED_HOUSEHOLD },
    fulfilment: {
      ...f,
      delivery: f.delivery ? pick(f.delivery, KEPT_DELIVERY) : null,
      // An older pickup record kept a phone for the day.
      onfarm: f.onfarm ? { ...f.onfarm, phone: undefined } : f.onfarm,
    },
    notes: "",
    returns: (order.returns || []).map((r) => ({ ...r, reason: "" })),
    scrubbedAt: order.scrubbedAt || now.toISOString(),
  };

  if (Array.isArray(order.payments)) {
    next.payments = paymentsOf(order).map(scrubPayment);
  } else if (order.payment) {
    next.payment = scrubPayment(order.payment);
  }
  if (!order.returns) delete next.returns;

  return next;
};

// Writes the scrubbed order and drops its by-email index, so nothing
// leads from an address back to it. A gift card line whose card has
// gone (`gone`) names nobody either. One still to go keeps what its
// send needs, and its send clears it (lib/giftcard-scrub.mjs).
const scrub = async (stores, order, event, now, gone = new Set()) => {
  const email = order.customer && order.customer.email;
  const next = withoutPeople(scrubOrder(order, now), gone);

  await updateOrder(stores, order.id, (fresh) => ({
    ...withoutPeople(scrubOrder(fresh, now), gone),
    history: [...(fresh.history || []), { at: now.toISOString(), event }],
  }));
  if (email) await deleteByEmail(stores, email, order.id);

  return next;
};

const yearsBefore = (now, years) => {
  const d = new Date(now);

  d.setUTCFullYear(d.getUTCFullYear() - years);

  return d;
};

// Every order placed more than SCRUB_AFTER_YEARS ago and not yet
// scrubbed. -> the ids scrubbed.
export const scrubOldOrders = async (stores, now = new Date()) => {
  const cutoff = yearsBefore(now, SCRUB_AFTER_YEARS).toISOString();
  const done = [];

  for (const order of await allOrders(stores)) {
    if (isScrubbed(order) || !order.submittedAt) continue;
    if (order.submittedAt >= cutoff) continue;

    await scrub(stores, order, "details.expired", now);
    done.push(order.id);
  }

  return done;
};

// Every help and contact message sent more than SCRUB_AFTER_YEARS ago:
// the account page's support notes and the contact form's messages. A
// record with no date is kept. -> the keys deleted, sorted.
export const deleteOldMessages = async (stores, now = new Date()) => {
  const cutoff = yearsBefore(now, SCRUB_AFTER_YEARS).toISOString();
  const keys = [];

  for (const prefix of ["messages/", "support/"]) {
    for (const { key } of await stores.customers.list(prefix)) {
      const message = await stores.customers.get(key);

      if (message && message.at && message.at < cutoff) keys.push(key);
    }
  }
  for (const key of keys) await stores.customers.delete(key);

  return keys.sort();
};

// Every pass in the orders store, with the email it is tied to.
const emailedPasses = async (stores) => {
  const passes = [];

  for (const { key } of await stores.orders.list("pass/")) {
    const pass = await stores.orders.get(key);

    if (pass && pass.email) passes.push(pass);
  }

  return passes;
};

// Every pass tied to an email that can no longer be used loses the
// email (#301): nothing else on a pass names a person. The write is a
// swap (endPass), so a hold or a use in between is kept. -> the codes
// scrubbed, sorted.
export const scrubPasses = async (stores, now = new Date()) => {
  const codes = [];

  for (const pass of await emailedPasses(stores)) {
    if (!passEnded(pass, now)) continue;
    if (await endPass(stores, pass.code, { now })) codes.push(pass.code);
  }

  return codes.sort();
};

// Why a deletion must wait, or null. The farm still needs to reach
// the customer about an order being delivered or picked up, a return,
// or a Venmo payment under way.
const blocker = async (stores, email, orders) => {
  if (orders.some((o) => OPEN.includes(o.status))) return "open";
  if (orders.some((o) => (o.returns || [])
    .some((r) => r.status === "requested"))) return "return";
  if ((await listCheckouts(stores)).some((c) => normalizeEmail(
    c.order && c.order.customer && c.order.customer.email) === email)) {
    return "checkout";
  }

  return null;
};

export const WAIT = {
  // James, D-189 part 1 (2026-10-17).
  open: "You have an order in progress. You can delete your details " +
    "once it's delivered or picked up, or after you cancel it.",
  return: "We're still working on a return for you. You can delete " +
    "your details once it's settled.",
  checkout: "A Venmo payment is under way. Try again in a day.",
};

export const SQUARE_DOWN = "We couldn't reach our payment system to " +
  "delete your payment profile, so nothing was deleted. Please try " +
  "again in a few minutes.";

// Gift card money that could not go on its new card (#1029): the
// account stays, and a second try finishes it. Draft wording, the
// customer's one name for it "credit" (2026-12-15: "your gift card
// balance").
export const GIFT_CARD_DOWN = "We couldn't put the credit that came " +
  "from gift cards on a new gift card just now, so your account is " +
  "still here. Please try again in a few minutes.";

// An order still being paid for holds some of the balance (#1029):
// the account stays until it settles. Draft wording.
export const ORDER_PENDING = "An order of yours is still being paid " +
  "for, so your account is still here. Please try again later.";

// The Square customer profiles this customer's own orders recorded.
const squareProfiles = (orders) => [...new Set(orders
  .map((o) => o.square && o.square.customerId)
  .filter(Boolean))];

// Everything under the site's stores that names the address, and the
// Resend contact. With `apply` false nothing is written and the report
// says what would go. The log line names the address masked
// (mask.mjs, #496) and who acted: `by`, the CLI's user, or the
// customer. -> { ok, ... } or { ok: false, wait }.
export const forgetCustomer = async (stores, rawEmail, {
  apply = false, env = process.env, fetchImpl = globalThis.fetch,
  news = newsApi, now = new Date(), square = squareApi, by = "customer",
  mail,
} = {}) => {
  const email = normalizeEmail(rawEmail);

  await refuseClosed(stores, email, { now });

  const customer = await getCustomer(stores, email);
  const orders = await ordersFor(stores, email);
  const wait = await blocker(stores, email, orders);

  if (wait) return { ok: false, wait, message: WAIT[wait] };

  const profiles = squareProfiles(orders);
  // Its sessions and links, from its index alone (#508), with an
  // email-change link to or from the address: each carries it.
  // An index key a stopped deletion left after its record went goes
  // too (`staleIndex`).
  const staleIndex = [];
  const auth = (await authRecordsFor(stores, email, {
    stale: (key) => staleIndex.push(key),
  })).map(({ key }) => key);

  for (const key of [
    `rate/${email}`, `rate/news/${email}`, `rate/join/${email}`,
    `change-rate/${email}`, `rate/giftcard/${email}`,
  ]) {
    if (await stores.auth.get(key)) auth.push(key);
  }

  const support = (await listAddressed(stores.customers, "support", email))
    .map(({ key }) => key);
  const messages = [];

  for (const { key } of await stores.customers.list("messages/")) {
    const m = await stores.customers.get(key);

    if (m && normalizeEmail(m.email) === email) messages.push(key);
  }

  // The customer's minimum passes (#301): each loses the email, and
  // one still open is revoked, since no one is left to use it.
  const passes = (await emailedPasses(stores))
    .filter((p) => normalizeEmail(p.email) === email);
  // A buying group's join and audit logs (#495) keep each act and its
  // date, and lose the address.
  const groupLogs = await namingKeys(stores, email);

  const report = {
    ok: true, apply,
    customer: !!customer,
    orders: orders.map((o) => o.id),
    supportMessages: support.length,
    contactMessages: messages.length,
    authRecords: auth.length,
    passes: passes.length,
    groupLogs: groupLogs.length,
    squareProfiles: profiles.length,
  };
  const resend = async () => {
    try {
      report.resend = await news.removeContact(email, {
        env, fetchImpl, apply,
      });
    } catch (error) {
      report.resend = `not reached: ${error.message}`;
      if (apply) {
        await stores.customers.set(newsApi.forgottenKey(email), {
          at: now.toISOString(),
        });
      }
    }
  };

  if (!apply) {
    await resend();

    return report;
  }

  // A deletion that must make gift cards needs their codes' secret:
  // without it, nothing is deleted.
  try {
    await checkCodeSecret(stores, email, { env });
  } catch (error) {
    log.error({
      event: "customer.forget_giftcard_failed", error: error.message,
    });

    return { ok: false, wait: "giftcard", message: GIFT_CARD_DOWN };
  }

  // First: if Square cannot be reached, nothing else is deleted.
  try {
    for (const id of profiles) {
      await square.deleteCustomer(id, { env, fetchImpl });
    }
  } catch (error) {
    log.error({
      event: "customer.forget_square_failed", error: error.message,
    });

    return { ok: false, wait: "square", message: SQUARE_DOWN };
  }

  // Then the gift card balance, on a new card emailed to the address
  // (#1029): if it cannot go, nothing more is deleted.
  try {
    report.giftCard = await reissueBalance(stores, email, {
      env, mail, now, by,
    });
  } catch (error) {
    log.error({
      event: "customer.forget_giftcard_failed",
      error: maskIn(error.message, email),
    });

    return error instanceof HoldPending
      ? { ok: false, wait: "order", message: ORDER_PENDING }
      : { ok: false, wait: "giftcard", message: GIFT_CARD_DOWN };
  }

  for (const order of orders) {
    const fresh = await getOrder(stores, order.id);

    if (fresh && !isScrubbed(fresh)) {
      await scrub(stores, fresh, "details.deleted", now,
        await goneCards(stores, fresh));
    } else {
      // Scrubbed by a run that stopped before its index went.
      await deleteByEmail(stores, email, order.id);
    }
  }
  for (const key of support) await stores.customers.delete(key);
  for (const key of messages) await stores.customers.delete(key);
  for (const key of auth) await deleteAuth(stores, key);
  await deleteStaleIndex(stores, staleIndex);
  for (const pass of passes) {
    await endPass(stores, pass.code, { revoke: true, now });
  }
  for (const key of groupLogs) {
    const record = await stores.orders.get(key);

    if (record) await stores.orders.set(key, scrubbed(record, email));
  }
  // The cards naming the address lose it. Last, the ledger goes, store
  // credit and all (#1029), the address marked closed first so a grant
  // still in flight cannot make it a new one: until then the closed
  // ledger brings the jobs back to whatever step failed.
  await scrubFor(stores, email,
    { now, orders: new Set(orders.map((o) => o.id)) });
  await resend();
  if (customer) await deleteCustomer(stores, email);
  await markClosed(stores, email, now);
  await deleteLedger(stores, email);

  log.info({
    event: "customer.forgotten", outcome: "forgotten", by,
    record: maskEmail(email), orders: report.orders.length,
    resend: maskIn(report.resend, email),
  });

  return report;
};

// What refuses a stopped deletion, so the jobs drop it: an order,
// return or Venmo payment of WAIT's, or a hold for an order still being
// paid for ("order"), which the stranded-hold sweep may take a day to
// clear.
const REFUSALS = new Set([...Object.keys(WAIT), "order"]);

// One stopped deletion, run again for the jobs. -> whether it finished
const finishOne = async (stores, email, opts) => {
  const record = maskEmail(email);
  const result = await forgetCustomer(stores, email, { ...opts, apply: true });

  if (result.ok) {
    log.info({ event: "credit.closed_finished", by: opts.by, record });
  } else if (REFUSALS.has(result.wait)) {
    log.info({
      event: "credit.closed_refused", by: opts.by, record, wait: result.wait,
      dropped: await dropDeletion(stores, email, {
        ...opts, wait: result.wait,
      }),
    });
  } else {
    log.warn({ event: "credit.closed_failed", record, wait: result.wait });
  }

  return result.ok;
};

// Each deletion that closed its ledger over CLOSED_MS ago and stopped
// (#1029), finished by the jobs without its customer: the deletion run
// again whole (forgetCustomer), which finds the cards it made and
// sends their email once, so the account is left as an unbroken
// deletion leaves it. One that something now refuses, an order still
// open, is dropped (dropDeletion), once: the jobs try nothing more
// until the customer asks again. One failing stops none of the others.
// -> the addresses finished, masked.
export const finishDeletions = async (stores, {
  env, mail, now = new Date(), by = "jobs", fetchImpl, square,
} = {}) => {
  const done = [];
  const due = (await listLatest(stores.customers, "credit"))
    .map(({ value }) => value)
    .filter((l) => l && l.closing
      && now.getTime() - Date.parse(l.closing) >= CLOSED_MS);

  for (const { email } of due) {
    try {
      const opts = { env, mail, now, by, fetchImpl, square };

      if (await finishOne(stores, email, opts)) done.push(maskEmail(email));
    } catch (error) {
      log.warn({
        event: "credit.closed_failed", record: maskEmail(email),
        error: maskIn(String(error && error.message), email),
      });
    }
  }

  return done;
};
