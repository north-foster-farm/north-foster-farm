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

import {
  addressHash, listAddressed, listLatest,
} from "./address-key.mjs";
import { normalizeEmail } from "./auth.mjs";
import { authRecordsFor } from "./auth-records.mjs";
import { CLOSED_MS } from "./credit.mjs";
import { DELETION } from "./deletion-job.mjs";
import { withoutPeople } from "./giftcard-scrub.mjs";
import { namingKeys } from "./group-log.mjs";
import { runJob } from "./job-base.mjs";
import { maskEmail } from "./mask.mjs";
import * as newsApi from "./news.mjs";
import { endPass, passEnded } from "./passes.mjs";
import {
  OPEN, allOrders, deleteByEmail, getCustomer, listCheckouts, ordersFor,
  paymentsOf, updateOrder,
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
export const emailedPasses = async (stores) => {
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
export const blocker = async (stores, email, orders) => {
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

// An order still being paid for holds some of the balance (#1029):
// the account stays until it settles. Draft wording.
export const ORDER_PENDING = "An order of yours is still being paid " +
  "for, so your account is still here. Please try again later.";

// James's final message (2026-12-15, #1044), exactly as written: the
// answer to a deletion the job holds unfinished, by a park or a
// failure. The jobs then finish it, or the farm hears from its park.
export const FINAL = "There was a problem deleting your account. The NFF " +
  "team has been notified, and your request will be handled as soon as " +
  "possible. You'll receive one final email from us confirming that your " +
  "account has been deleted. If you have questions in the meantime, get " +
  "in touch.";

// James's line for a second request while the deletion runs or waits.
export const ALREADY = "Your account is already being deleted.";

// The Square customer profiles this customer's own orders recorded.
export const squareProfiles = (orders) => [...new Set(orders
  .map((o) => o.square && o.square.customerId)
  .filter(Boolean))];

// One of the account's orders as its deletion leaves it: scrubbed, or,
// scrubbed by a run that stopped before its index went, the index.
export const scrubForDeletion = (stores, order, email, now, gone) =>
  (isScrubbed(order) ? deleteByEmail(stores, email, order.id)
    : scrub(stores, order, "details.deleted", now, gone));

// The rate limits an address may hold.
export const rateKeys = (email) => [`rate/${email}`, `rate/news/${email}`,
  `rate/join/${email}`, `change-rate/${email}`, `rate/giftcard/${email}`];

// What the deletion of `email` would take: the counts the report gives
// and the wait that holds it, read only.
// The sign-in index is read once (#508): by the job's `auth` step when
// applied, which counts them.
export const planOf = async (stores, email, apply) => {
  const customer = await getCustomer(stores, email);
  const orders = await ordersFor(stores, email);
  const auth = apply ? []
    : (await authRecordsFor(stores, email)).map(({ key }) => key);

  for (const key of apply ? [] : rateKeys(email)) {
    if (await stores.auth.get(key)) auth.push(key);
  }

  let contactMessages = 0;

  for (const { key } of await stores.customers.list("messages/")) {
    const m = await stores.customers.get(key);

    if (m && normalizeEmail(m.email) === email) contactMessages += 1;
  }

  return {
    wait: await blocker(stores, email, orders),
    report: {
      ok: true, customer: !!customer, orders: orders.map((o) => o.id),
      supportMessages: (await listAddressed(stores.customers, "support",
        email)).length,
      contactMessages, authRecords: auth.length,
      passes: (await emailedPasses(stores))
        .filter((p) => normalizeEmail(p.email) === email).length,
      groupLogs: (await namingKeys(stores, email)).length,
      squareProfiles: squareProfiles(orders).length,
    },
  };
};

// The deletion's record for `email` as stored, ended or not.
const recordFor = (stores, email) => stores.jobs
  .get(`job/${DELETION.name}/${addressHash(email)}`).catch(() => null);

// A refusal's answer: today's words for a wait, or the hold's.
const refusal = (reason) => (reason === "order"
  ? { ok: false, wait: "order", message: ORDER_PENDING }
  : { ok: false, wait: reason, message: WAIT[reason] || ORDER_PENDING });

// What a run that did not finish answers: James's line when the
// deletion was under way before this request, his final message when
// this request began it.
const unfinished = (result, before) => ({
  ok: false, wait: before ? "already" : result.status,
  message: before ? ALREADY : FINAL,
});

// The job's result as forgetCustomer's answer.
const answerOf = (result, { before, report, apply }) => {
  if (result.status === "refused") return refusal(result.reason);
  if (result.status !== "done") return unfinished(result, before);

  const { state } = result;

  if (state.outcome === "drop") return refusal(state.wait);
  if (before) return unfinished(result, before);

  return {
    ...report, apply, authRecords: state.authRecords ?? 0,
    giftCard: { cards: state.cards || [], amount: state.amount || 0,
      credit: state.credit || 0 },
    resend: state.resend ?? null,
  };
};

// The followed deletion's record as a run's result: done, ended as it
// ended, or still live.
const resultOf = (record) => {
  const end = record?.end;

  if (!end) return { status: "live" };

  return end.status === "done" ? { status: "done", state: record.state }
    : { status: end.status, reason: end.reason };
};

// Where a followed deletion stands when the request ends, in the farm's
// words (criterion 29), or null once it has ended: parked, running
// under another run's claim, or live with no run on it.
const standingOf = (record, now) => {
  if (!record || record.end) return null;
  if (record.parked) {
    return `That deletion is parked (${record.parked.reason}). Its alert ` +
      "says what to do, and bin/nff jobs stuck lists it.";
  }

  const { claim } = record;

  if (claim && !claim.ended && Date.parse(claim.until) > now.getTime()) {
    return `That deletion is running elsewhere until ${claim.until}. Try ` +
      "again after that.";
  }

  return "That deletion stopped partway. The next jobs run finishes it.";
};

// A deletion that followed a rename away (criterion 29) answers as the
// deletion it followed: done when that finished in this request, with
// the report of the address it followed to as planned before it ran,
// otherwise James's final message. `followed` is the new address,
// masked, and `standing` that deletion's state, for the farm's command.
const followedAnswer = async (stores, result, { report, apply, now }) => {
  const key = result.state?.follows;
  const there = key ? await stores.jobs
    .get(`job/${DELETION.name}/${key}`).catch(() => null) : null;
  const answer = answerOf(resultOf(there), { before: false,
    report: result.detail?.plan ?? report, apply });
  const to = result.detail?.to;
  const standing = standingOf(there, now);

  return to ? { ...answer, followed: to.join("@"),
    ...(standing ? { standing } : {}) } : answer;
};

// Everything under the site's stores that names the address, and the
// Resend contact, deleted by the deletion job (lib/deletion-job.mjs).
// With `apply` false nothing is written and the report says what would
// go. `by` is who acted: the CLI's user, or the customer; `runner`
// "cli" from the farm's command, `resume` its --resume, past a park.
// An address in a live rename or merge, from or into, is never refused:
// the job's `land` step finishes that move first (phase 6, criterion
// 23). -> the report, or { ok: false, wait, message }.
export const forgetCustomer = async (stores, rawEmail, {
  apply = false, env = process.env, fetchImpl = globalThis.fetch,
  news = newsApi, now = new Date(), square = squareApi, by = "customer",
  mail, runner = "request", resume = false,
} = {}) => {
  const email = normalizeEmail(rawEmail);
  const held = await recordFor(stores, email);

  // A deletion whose last removal landed with its answer lost ended
  // `finished`: whatever stands at the address now is new (criterion
  // 25), so its rerun answers as done.
  if (held?.end?.reason === "finished") {
    return { ok: true, apply, already: true };
  }

  const before = Boolean(held && !held.end);
  const { wait, report } = await planOf(stores, email, apply);

  if (wait && !before) return { ok: false, wait, message: WAIT[wait] };
  if (!apply) {
    try {
      report.resend = await news.removeContact(email, {
        env, fetchImpl, apply,
      });
    } catch (error) {
      report.resend = `not reached: ${error.message}`;
    }

    return { ...report, apply };
  }

  const result = await runJob(stores, DELETION, {
    email, by: by === "customer" ? "customer" : "farm",
  }, {
    runner, resume, env, mail, by, now: () => now,
    drivers: { square, news, fetchImpl },
  });

  if (result.status === "ended" && result.reason === "moved" && !before) {
    return followedAnswer(stores, result, { report, apply, now });
  }

  return answerOf(result, { before, report, apply });
};

// Each closed ledger with no deletion record under way, from before
// the base, closed over CLOSED_MS ago: taken on and finished by the
// deletion job (its `adopt`). -> the addresses finished, masked.
export const finishDeletions = async (stores, {
  env, mail, now = new Date(), by = "jobs", fetchImpl, square,
} = {}) => {
  const done = [];
  const due = (await listLatest(stores.customers, "credit"))
    .map(({ value }) => value)
    .filter((l) => l && l.closing
      && now.getTime() - Date.parse(l.closing) >= CLOSED_MS);

  for (const { email } of due) {
    const record = await recordFor(stores, email);

    if (record && !record.end) continue;

    const result = await runJob(stores, DELETION, { email, by: "farm" }, {
      runner: "jobs", by, env, mail, now: () => now,
      drivers: { ...(square ? { square } : {}),
        ...(fetchImpl ? { fetchImpl } : {}) },
    });

    if (result.status === "done" && result.state.outcome !== "drop") {
      done.push(maskEmail(email));
    }
  }

  return done;
};
