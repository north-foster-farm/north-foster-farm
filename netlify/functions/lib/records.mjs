// Order and customer records, and the small indexes that make them
// findable: a customer's orders by email, and the open orders the
// scheduled jobs walk. Every write goes through here so the indexes
// cannot drift from the documents.
//
// Order statuses:
//   paid        born paid: the record exists once the money is taken
//   unpaid      made by the farm (`bin/nff orders create`, #181) for a
//               customer who pays later, on the account page or in
//               person; the money is on `payments`, never the status,
//               so `dueOn` says what is still owed
//   fulfilled   delivered or picked up (set by the jobs or the CLI)
//   cancelled   by the customer or the farm; `refund` says what went
//               back
//
// Records from before the checkout moved onto the page may still say
// `submitted` (invoice out, unpaid) or `abandoned`; nothing makes
// those any more and the jobs flag any `submitted` one they find.
//
// "Open" means the job runner still has something to do: a paid or
// unpaid order waits for its delivery reminder and fulfillment.
//
// Beside the orders sit the checkouts: a Venmo payment is approved
// in the Venmo app and captured afterwards, so the validated order
// waits under `checkout/<key>` between the two, and a PayPal webhook
// can finish it if the browser never came back.

import { createHash } from "node:crypto";

import {
  HASHED_SESSION, deleteAuth, inBatches, pruneIndex,
} from "./auth-records.mjs";
import {
  addressHash, deleteAddressed, dropOldForms, isTombstone, listAddressed,
  listLatest, readAddressed, tombstoneOf,
} from "./address-key.mjs";
import { closedBy } from "./closed-address.mjs";
import { now as clock } from "./clock.mjs";

export const OPEN = ["paid", "unpaid"];

// A question the farm put to the customer: `missed`, a delivery we
// couldn't leave, held until `until` for them to choose (#193); or,
// on older records, `window`, a booked pickup time the farm gave up.
// While one is open the clocks on the order pause; the customer
// rescheduling, switching or cancelling answers it.
export const questionOpen = (order) =>
  !!(order.question && !order.question.answeredAt);

export const answerQuestion = (order, answer, by, now) => (questionOpen(order)
  ? { ...order.question, answeredAt: now.toISOString(), answer, by }
  : order.question || null);

const emailKey = (email) => String(email || "").trim().toLowerCase();

export const orderKey = (id) => `order/${id}`;
export const openKey = (id) => `open/${id}`;
// A customer's orders are indexed under the hash of their address
// (lib/address-key.mjs, #758); an index entry from before the switch
// may sit under the address itself, so a delete takes every form.
export const byEmailKey = (email, id) => `by-email/${addressHash(email)}/${id}`;
export const deleteByEmail = (stores, email, id) =>
  deleteAddressed(stores.orders, "by-email", email, `/${id}`);
export const byPaymentKey = (paymentId) => `by-payment/${paymentId}`;

const stamp = (order, event, now, extra = {}) => ({
  ...order,
  history: [
    ...(order.history || []), { at: now.toISOString(), event, ...extra },
  ],
});

// The indexes of a stored order: its customer's list, the payments
// the webhooks name it by, and whether it is open.
const indexOrder = async (stores, record) => {
  // An order whose customer's details were deleted (lib/forget.mjs)
  // has no email, and no index.
  if (record.customer.email) {
    await stores.orders.set(byEmailKey(record.customer.email, record.id), {
      id: record.id, at: record.submittedAt,
    });
  }
  // A Square payment and a PayPal capture each name the order, for
  // the webhooks that speak of a refund.
  for (const paymentId of paymentIds(record)) {
    await stores.orders.set(byPaymentKey(paymentId), { id: record.id });
  }
  if (OPEN.includes(record.status)) {
    await stores.orders.set(openKey(record.id), { id: record.id });
  } else {
    await stores.orders.delete(openKey(record.id));
  }
};

// Writes the order and its indexes. Idempotent: writing the same order
// twice leaves one record.
export const saveOrder = async (stores, order, now = clock()) => {
  const record = order.history ? order : stamp(order, order.status, now);

  await stores.orders.set(orderKey(record.id), record);
  await indexOrder(stores, record);

  return record;
};

export const getOrder = (stores, id) => stores.orders.get(orderKey(id));

// Whether a record was made by this submission. Every record from the
// page carries its submission key; one without a key belongs to no
// submission.
export const belongsTo = (order, key) =>
  !!(order && key && order.meta && order.meta.idempotencyKey === key);

// --- Order ids -------------------------------------------------------
//
// An id is reserved before any processor is called (#253). `id/<id>`
// holds the submission key that drew it, written create-only, and
// `submission/<key>` points back at it, so a retry, even one in the
// next month, finds the same id. A draw another submission holds is
// passed over for the next. Reservations are never deleted, so an id
// is never given out twice, even after its order is.

export const idKey = (id) => `id/${id}`;
export const submissionKey = (key) => `submission/${key}`;
export const MAX_DRAWS = 8;

// The record this submission made, if it made one. -> it, or null.
export const orderForSubmission = async (stores, key) => {
  const pointer = await stores.orders.get(submissionKey(key));

  return pointer && pointer.id ? getOrder(stores, pointer.id) : null;
};

// `draw(n)` is the nth candidate id for this submission, the same on
// every retry. -> the id, held by this submission alone.
//
// The read after each create is the verdict, not the create's own
// answer: Blobs reports a failed conditional write that was not a 412
// as written. A key that reads back empty means the store failed, and
// that throws (the page retries) rather than pass the id over, which
// would leave one submission holding two.
export const reserveOrderId = async (stores, key, draw, now = clock()) => {
  const known = await stores.orders.get(submissionKey(key));

  if (known && known.id) return known.id;

  for (let n = 0; n < MAX_DRAWS; n++) {
    const id = draw(n);

    await stores.orders.create(idKey(id), { key, at: now.toISOString() });

    const holder = await stores.orders.get(idKey(id));

    if (!holder) throw new Error(`The reservation of ${id} did not stick.`);
    if (holder.key !== key) continue;

    // A record older than reservations is never written over either.
    const record = await getOrder(stores, id);

    if (record && !belongsTo(record, key)) continue;

    await stores.orders.create(submissionKey(key), { id });

    const pointer = await stores.orders.get(submissionKey(key));

    if (!pointer || !pointer.id) {
      throw new Error(`The pointer to ${id} did not stick.`);
    }

    // A twin request of this submission got there first with another
    // of its own ids (only across a month's turn): the pointer wins,
    // and the id drawn here stays reserved, unused.
    return pointer.id;
  }

  throw new Error(`No free order id in ${MAX_DRAWS} draws.`);
};

// The money on an order: every payment and every refund, oldest first.
// A record from before an order could be changed after paying
// (2026-09-25) holds one `payment` and at most one `refund` instead;
// these read both shapes. A payment carries its `amount` (cents); the
// old single one paid the whole total.
export const paymentsOf = (order) => {
  if (!order) return [];
  if (Array.isArray(order.payments)) return order.payments;

  return order.payment
    ? [{ amount: order.totals.total, ...order.payment }]
    : [];
};

export const refundsOf = (order) => {
  if (!order) return [];
  if (Array.isArray(order.refunds)) return order.refunds;

  return order.refund ? [order.refund] : [];
};

const sum = (items) => items.reduce((s, x) => s + (x.amount || 0), 0);

// A refund Square reports FAILED or REJECTED, or PayPal FAILED or
// CANCELLED, stays on the record, for the history, but returned
// nothing (#215).
export const FAILED_REFUND = ["FAILED", "REJECTED", "CANCELLED"];
export const settledRefunds = (order) => refundsOf(order)
  .filter((r) => !FAILED_REFUND.includes(r.status));

export const paidTotal = (order) => sum(paymentsOf(order));
export const refundedTotal = (order) => sum(settledRefunds(order));

// The account's balances among them (#1029), store credit and gift
// card money alike: what the customer reads as credit (2026-12-15).
const onCredit = (x) => x.via === "credit" || x.via === "giftcard";

export const creditPaid = (order) => sum(paymentsOf(order).filter(onCredit));
export const creditRefunded = (order) =>
  sum(settledRefunds(order).filter(onCredit));

// What went back in `refunds`: to the account as credit, and as money
// to a card or Venmo. -> { credit, money }
export const wentBack = (refunds) => ({
  credit: sum(refunds.filter(onCredit)),
  money: sum(refunds.filter((r) => !onCredit(r))),
});

// What the customer still owes on the order: the total less what has
// been paid (#181), a record from the invoice era included, so money
// recorded on one counts once. A refund never makes an order owe
// (lib/packing.mjs says why).
export const dueOn = (order) =>
  Math.max(0, order.totals.total - paidTotal(order));

// Money the farm took outside the site (#181): cash, a check, or Venmo
// with no PayPal capture behind it. Square holds a note of it, not the
// money, so a refund of it is the farm's to hand back, and the site
// never promises one.
export const paidByHand = (payment) => !!payment
  && (payment.via === "cash" || payment.via === "check"
    || payment.via === "external"
    || (payment.via === "venmo" && !payment.paypalCaptureId));

// The delivery fee an attempted delivery keeps: "the delivery fee is
// not refundable once we attempt the delivery" (James, F1). The farm
// marks the attempt (`bin/nff orders attempted`), which records the
// fee as it stood, or 0 when waived (C1, C2), so a later switch to
// pickup cannot take it off.
export const keptFee = (order) =>
  (order && order.attempted && order.attempted.fee) || 0;

// What a payment is known by at its processor: the Square payment, or
// for Venmo the PayPal capture; store credit (#471) and gift card money
// (#1029) have no processor and are each known as themselves, so a
// refund out of one is its own.
const BALANCES = ["credit", "giftcard"];

export const paymentRef = (payment) =>
  (payment && (payment.paypalCaptureId || payment.squarePaymentId
    || (BALANCES.includes(payment.via) ? payment.via : null))) || null;

// Whether a refund can go back out of a payment: a balance, money the
// farm took by hand, a Venmo capture or a Square payment.
const refundable = (p) => onCredit(p) || paidByHand(p)
  || (p.via === "venmo" && !!p.paypalCaptureId) || !!p.squarePaymentId;

// What a payment still holds: its amount less the refunds out of it. A
// refund from before refunds named their payment came out of the first.
const holdsOf = (order) => {
  const payments = paymentsOf(order);
  const refunds = settledRefunds(order);
  const outOf = (r) => r.payment || paymentRef(payments[0]);

  return (p) => p.amount - sum(refunds
    .filter((r) => outOf(r) === paymentRef(p)));
};

// The one rule for what a refund sends back, and where, so the refund
// and every email about it agree (2026-12-15). `left` is everything
// paid and not yet back, less a fee a missed delivery kept. A refund of
// `cents`, `left` unless given, comes out of the newest payment first,
// each up to what it still holds: store credit and gift card money go
// back on the account as `credit`, the rest as `money`. -> { left,
// parts: [{ index, payment, take }], credit, money }
export const refundPlan = (order, cents) => {
  const payments = paymentsOf(order);
  const holds = holdsOf(order);
  const left = paidTotal(order) - refundedTotal(order) - keptFee(order);
  const parts = [];
  let owed = Math.max(0, cents === undefined ? left : cents);

  for (let index = payments.length - 1; index >= 0 && owed > 0;
    index -= 1) {
    const payment = payments[index];
    const take = refundable(payment) ? Math.min(owed, holds(payment)) : 0;

    if (take > 0) {
      parts.push({ index, payment, take });
      owed -= take;
    }
  }

  const back = wentBack(parts.map((x) => ({ ...x.payment, amount: x.take })));

  return { left, parts, ...back };
};

// The fields that hold money, in the list shape, for an amendOrder
// patch: an old record is rewritten the new way the first time its
// money changes, so no record holds both shapes.
export const moneyPatch = (order, { payments, refunds } = {}) => ({
  payments: payments || paymentsOf(order),
  refunds: refunds || refundsOf(order),
  payment: undefined,
  refund: undefined,
});

const paymentIds = (order) => paymentsOf(order)
  .flatMap((p) => [p.squarePaymentId, p.paypalCaptureId])
  .filter(Boolean);

export const orderByPayment = async (stores, paymentId) => {
  const ref = await stores.orders.get(byPaymentKey(paymentId));

  return ref ? getOrder(stores, ref.id) : null;
};

// Reads the record, lets `change` make the next one from it, and writes
// that only if nobody wrote the record in between (the store's etag),
// reading again and trying once more if somebody did. The record is
// one blob, so a plain read, change and write loses whoever wrote
// between the read and the write: an email's note could put a cancelled
// order back to paid. `change` may run more than once and answers its
// argument itself for no change. -> the record, or null if unknown.
const WRITE_TRIES = 8;

export const updateOrder = async (stores, id, change) => {
  for (let tries = 0; tries < WRITE_TRIES; tries += 1) {
    const found = await stores.orders.getTagged(orderKey(id));

    if (!found) return null;

    const next = change(found.value);

    if (next === found.value) return next;
    if (await stores.orders.swap(orderKey(id), next, found.etag)) {
      // Whether the order is open is read again, not taken from `next`:
      // a slower writer's index would otherwise put an order a faster
      // one cancelled back on the open list.
      await indexOrder(stores, await stores.orders.get(orderKey(id)) || next);

      return next;
    }
  }

  throw new Error(`Order ${id} is being changed too fast to save.`);
};

// The record moved to a new status with a history line, or the record
// itself when the move is refused or already made.
const toStatus = (order, status, now, extra) => {
  if (order.status === status) return order;
  // A cancel or a handover is never undone by a late write that still
  // thinks the order is paid, and only a paid order is handed over: the
  // jobs' close of an order a customer just cancelled leaves it so.
  if (status === "paid" && ["cancelled", "fulfilled"].includes(order.status)) {
    return order;
  }
  // Handed over from paid, or from unpaid: the farm delivers first and
  // records the money after (#181).
  if (status === "fulfilled" && !["paid", "unpaid"].includes(order.status)) {
    return order;
  }
  if (status === "cancelled" && order.status === "fulfilled") return order;

  const at = now.toISOString();
  const patch = { status };

  if (status === "paid") patch.paidAt = at;
  if (status === "cancelled") patch.cancelledAt = at;
  if (status === "abandoned") patch.abandonedAt = at;
  if (status === "fulfilled") patch.fulfilledAt = at;

  return stamp({ ...order, ...patch }, status, now, extra);
};

// Moves an order to a new status with a history line, keeping the
// open index in step. Returns the updated record, or null if unknown.
export const setStatus = async (
  stores, id, status, now = clock(), extra
) => updateOrder(stores, id, (order) => toStatus(order, status, now, extra));

// Like setStatus, saying whether this write made the move (`moved`), so
// that of two writers who both see the new status, only the one that
// wrote it does what follows: restocks, closes Square, sends notices.
// `when`, if given, is asked of the record as the write finds it, and
// the move is made only if it answers true. `before` is the status
// the move was made from. -> { order, moved, before }.
export const moveStatus = async (stores, id, status, now = clock(), {
  extra, when,
} = {}) => {
  let moved = false;
  let before = null;
  const order = await updateOrder(stores, id, (found) => {
    const next = when && !when(found)
      ? found : toStatus(found, status, now, extra);

    moved = next !== found;
    before = found.status;

    return next;
  });

  return { order, moved: !!order && moved, before };
};

// Any patch that is not a status change, with a history line. `patch`
// may be a function of the record as it is when the write lands, for a
// change to something another writer may also change: the emails sent,
// the flags, the payments and refunds. A function that answers null
// changes nothing and writes nothing.
export const amendOrder = async (
  stores, id, patch, event, now = clock()
) => updateOrder(stores, id, (order) => {
  const changes = typeof patch === "function" ? patch(order) : patch;

  return changes === null ? order : stamp({ ...order, ...changes }, event, now);
});

// The address's index entries, every form of its key. -> [[key, id]]
const entriesFor = async (stores, email) =>
  (await listAddressed(stores.orders, "by-email", email))
    .map(({ key }) => [key, key.split("/").pop()]);

// Each order id the address's index lists, whatever the order now
// names: for a move, which checks each order itself. -> [id]
export const indexedIds = async (stores, email) =>
  [...new Set((await entriesFor(stores, email)).map(([, id]) => id))];

// The orders the address's index lists, kept only where the order
// still stands for the address: the index proves nothing alone, since
// a stale move's entry can land after a deletion scrubbed its order
// (docs/resumable-jobs.md, Account deletion, criterion 30). A scrubbed
// order, or one naming another address, is left out. One naming none
// is kept, as an order written before orders carried the address.
// Each order is read to list it, so the check costs no read.
// -> { orders, newest first, and dangling, the keys of the entries
// left }
const indexedFor = async (stores, email) => {
  const address = emailKey(email);
  const entries = await entriesFor(stores, email);
  const ids = [...new Set(entries.map(([, id]) => id))];
  const found = new Map((await Promise.all(
    ids.map((id) => stores.orders.get(`order/${id}`))
  )).map((order, i) => [ids[i], order]));
  const names = (order) => Boolean(order) && !order.customer?.deleted
    && (!order.customer?.email
      || emailKey(order.customer.email) === address);

  return {
    orders: ids.map((id) => found.get(id)).filter(names)
      .sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1)),
    dangling: entries.filter(([, id]) => !names(found.get(id)))
      .map(([key]) => key),
  };
};

// A customer's orders, newest first.
export const ordersFor = async (stores, email) =>
  (await indexedFor(stores, email)).orders;

// Each entry of the address's index whose order no longer names it,
// deleted: for a job that lists the index, past its fence. -> how many
export const dropDangling = async (stores, email) => {
  const { dangling } = await indexedFor(stores, email);

  for (const key of dangling) await stores.orders.delete(key);

  return dangling.length;
};

export const openOrders = async (stores) => {
  const keys = await stores.orders.list("open/");
  const orders = await Promise.all(
    keys.map(({ key }) => stores.orders.get(`order/${key.split("/").pop()}`))
  );

  return orders.filter(Boolean);
};

// Every order, newest first. For the CLI; not for a request path.
export const allOrders = async (stores) => {
  const keys = await stores.orders.list("order/");
  const orders = await Promise.all(
    keys.map(({ key }) => stores.orders.get(key))
  );

  return orders
    .filter(Boolean)
    .sort((a, b) => (a.submittedAt < b.submittedAt ? 1 : -1));
};

export const deleteOrder = async (stores, id) => {
  const order = await getOrder(stores, id);

  if (!order) return false;

  await stores.orders.delete(orderKey(id));
  await stores.orders.delete(openKey(id));
  if (order.customer.email) {
    await deleteByEmail(stores, order.customer.email, id);
  }
  for (const paymentId of paymentIds(order)) {
    await stores.orders.delete(byPaymentKey(paymentId));
  }

  return true;
};

// --- Checkouts -------------------------------------------------------
//
// A validated order waiting for its Venmo payment to be captured,
// keyed by the submission key. `paypalOrderId` is indexed so a
// PAYMENT.CAPTURE.COMPLETED webhook can find it. Deleted once the
// order is recorded; swept by the jobs after CHECKOUT_TTL.
//
// `checkout/<key>` is the latest attempt. A new attempt does not
// overwrite the one before: that one is moved to `checkout/<key>~<n>`
// (n its attempt), still indexed by its PayPal order, so a payment
// captured for it is found by the jobs, the webhook and the
// reconciliation before a new attempt is paid (#268). An archived
// checkout is an ordinary checkout under another key to the sweep.

export const CHECKOUT_TTL = 24 * 60 * 60_000;

export const checkoutKey = (key) => `checkout/${key}`;
export const byPayPalKey = (paypalOrderId) => `by-paypal/${paypalOrderId}`;
export const archivedKey = (key, attempt) => `${key}~${attempt || 1}`;

// The key a stored checkout lives under: its own, or its archive's.
const holderOf = (checkout) => (checkout.archived
  ? archivedKey(checkout.key, checkout.attempt) : checkout.key);

const indexCheckout = async (stores, checkout) => {
  if (!checkout.paypalOrderId) return;

  await stores.orders.set(byPayPalKey(checkout.paypalOrderId), {
    key: checkout.key, holder: holderOf(checkout),
  });
};

export const saveCheckout = async (stores, checkout) => {
  const current = await stores.orders.get(checkoutKey(checkout.key));

  // Another attempt, or another payment: the one before is kept.
  if (current && current.paypalOrderId !== checkout.paypalOrderId) {
    const kept = { ...current, archived: true };

    await stores.orders.set(checkoutKey(holderOf(kept)), kept);
    await indexCheckout(stores, kept);
  }

  await stores.orders.set(checkoutKey(checkout.key), checkout);
  await indexCheckout(stores, checkout);

  return checkout;
};

// A stored checkout with `fields` set, where it lives now: the latest,
// or an earlier attempt's archive. `checkout` may be stale: a new
// attempt that started since it was read has moved it to its archive
// and taken the latest slot. So the write is a swap on the key read,
// made only while that key still holds this PayPal order, and when it
// no longer does, the checkout is looked for where its PayPal order's
// index points. -> the checkout as saved, or null when it is gone or
// keeps changing (the jobs' backstop covers it then).
export const markCheckout = async (stores, checkout, fields) => {
  const { paypalOrderId } = checkout;
  let holder = holderOf(checkout);

  for (let tries = 0; tries < WRITE_TRIES; tries += 1) {
    const found = await stores.orders.getTagged(checkoutKey(holder));
    const stored = found && found.value;

    if (stored && stored.paypalOrderId === paypalOrderId
      && holderOf(stored) === holder) {
      const marked = { ...stored, ...fields };

      if (await stores.orders.swap(checkoutKey(holder), marked, found.etag)) {
        return marked;
      }
      continue;
    }

    // Moved: its PayPal order's index says where to, if anywhere.
    const ref = await stores.orders.get(byPayPalKey(paypalOrderId));
    const moved = ref && ref.key === checkout.key
      ? ref.holder || ref.key : null;

    if (!moved || moved === holder) return null;
    holder = moved;
  }

  return null;
};

// The latest checkout of a submission, or the one that made this
// PayPal order when `paypalOrderId` names an earlier attempt's.
export const getCheckout = async (stores, key, paypalOrderId = null) => {
  const latest = await stores.orders.get(checkoutKey(key));

  if (!paypalOrderId || !latest || latest.paypalOrderId === paypalOrderId) {
    return latest;
  }

  return (await checkoutByPayPal(stores, paypalOrderId, key)) || latest;
};

// Every attempt of a submission that is still kept, latest first.
export const checkoutsFor = async (stores, key) => {
  const found = [];
  const latest = await stores.orders.get(checkoutKey(key));

  if (latest) found.push(latest);

  for (const { key: k } of await stores.orders.list(
    checkoutKey(`${key}~`)
  )) {
    const checkout = await stores.orders.get(k);

    if (checkout) found.push(checkout);
  }

  return found.sort((x, y) => (y.attempt || 1) - (x.attempt || 1));
};

// `key` limits the answer to one submission's checkouts.
export const checkoutByPayPal = async (stores, paypalOrderId, key = null) => {
  const ref = await stores.orders.get(byPayPalKey(paypalOrderId));

  if (!ref || (key && ref.key !== key)) return null;

  return stores.orders.get(checkoutKey(ref.holder || ref.key));
};

// The latest checkout of the submission, or with `paypalOrderId` the
// one that made that payment. -> whether one was there.
export const deleteCheckout = async (stores, key, paypalOrderId = null) => {
  const checkout = await getCheckout(stores, key, paypalOrderId);

  if (!checkout) return false;

  await stores.orders.delete(checkoutKey(holderOf(checkout)));
  if (checkout.paypalOrderId) {
    await stores.orders.delete(byPayPalKey(checkout.paypalOrderId));
  }

  return true;
};

export const listCheckouts = async (stores) => {
  const found = [];

  for (const { key } of await stores.orders.list("checkout/")) {
    const checkout = await stores.orders.get(key);

    if (checkout) found.push(checkout);
  }

  return found;
};

// Every checkout older than the TTL is dropped, except one in `keep`
// (order ids): its rescue failed this run, and it may hold a payment
// PayPal approved, so it waits for the next run. -> how many.
export const sweepCheckouts = async (stores, now = clock(), {
  keep = new Set(),
} = {}) => {
  const cutoff = now.getTime() - CHECKOUT_TTL;
  let swept = 0;

  for (const { key } of await stores.orders.list("checkout/")) {
    const checkout = await stores.orders.get(key);

    const held = checkout && checkout.order && keep.has(checkout.order.id);

    if (!held && (!checkout || Date.parse(checkout.at) < cutoff)) {
      await deleteCheckout(stores, key.slice("checkout/".length));
      swept += 1;
    }
  }

  return swept;
};

// Sign-in links, sessions (lib/auth.mjs) and unconfirmed farm-news
// sign-ups (lib/news.mjs) past their own `expires` are dead: a link is
// refused and a session ends when next read. Only a session read after
// it expires was ever deleted, so they piled up, and a sign-up never
// confirmed kept its name and email. Nothing else in the auth store is
// touched, and nothing still live (#189). -> how many.
//
// Sessions are stored under a hash of the id (lib/auth.mjs). One under
// any other key was written before that, under its raw id, and is a
// live id to anyone who can read Blobs: it is deleted whatever its
// expiry, and its customer signs in again by link.
//
// Each record goes with its index keys (lib/auth-records.mjs, #508),
// and an index key a write cut short left behind goes too, once it is
// 10 minutes old (pruneIndex). Those are not counted: the count is of
// records. The jobs run this every 15 minutes, so it reads in parallel
// batches rather than one key at a time.
export const AUTH_SWEPT = ["token/", "session/", "news/"];

export const sweepAuth = async (stores, now = clock()) => {
  let swept = 0;

  for (const prefix of AUTH_SWEPT) {
    const keys = (await stores.auth.list(prefix)).map(({ key }) => key);
    const done = await inBatches(keys, async (key) => {
      if (prefix === "session/" && !HASHED_SESSION.test(key)) {
        await deleteAuth(stores, key);

        return 1;
      }

      const found = await stores.auth.get(key);

      if (found && Number.isFinite(found.expires)
        && found.expires < now.getTime()) {
        await deleteAuth(stores, key, found);

        return 1;
      }

      return 0;
    });

    swept += done.reduce((sum, n) => sum + n, 0);
  }
  await pruneIndex(stores);

  return swept;
};

// --- Square profiles a checkout made ---------------------------------
//
// Pressing Pay makes a Square customer profile when the email is new
// to the farm's directory, before the charge. Each one made is noted
// here, by its Square id, until the jobs decide whether the payment
// behind it ever succeeded (#236).

export const madeCustomerKey = (id) => `made-customer/${id}`;

export const noteMadeCustomer = (stores, { customerId, email, orderId }, now) =>
  stores.orders.set(madeCustomerKey(customerId), {
    customerId, email, orderId, at: now.toISOString(),
  });

export const listMadeCustomers = async (stores) => {
  const found = [];

  for (const { key } of await stores.orders.list("made-customer/")) {
    const made = await stores.orders.get(key);

    if (made) found.push(made);
  }

  return found;
};

export const dropMadeCustomer = (stores, id) =>
  stores.orders.delete(madeCustomerKey(id));

// Customers are keyed by the hash of their lowercased email
// (lib/address-key.mjs, #758), the email kept in the record. Creating
// from an order keeps what the order knows and never overwrites a
// chosen name, phone, avatar or address.
export const customerKey = (email) => `customer/${addressHash(email)}`;

// The cart a signed-in customer carries across devices (#149).
export const cartKey = (email) => `cart/${addressHash(email)}`;

// A cart read by address: under its hashed key, or a key from before
// the switch.
export const getCartOf = (stores, email) =>
  readAddressed(stores.customers, "cart", email);

// The account page's help messages (account.mjs), one per id under
// the hash of the customer's address (#758). One from before the
// switch is found by listAddressed (lib/address-key.mjs).
export const supportPrefix = (email) => `support/${addressHash(email)}/`;
export const supportKey = (email, id) => `${supportPrefix(email)}${id}`;

// Which account a browser's draft belongs to, without the email: the
// browser tags its draft with this and scrubs a draft tagged for
// another account (#149, session/cart-sync.js). /api/me and the cart
// endpoints send it.
export const cartOwner = (email) => createHash("sha256")
  .update(emailKey(email)).digest("hex").slice(0, 16);

// Which reminder emails a customer takes. On unless the record says
// otherwise, so a customer who never visited the settings tab, or a
// record from before the setting existed, keeps getting them; the
// "Turn off ... reminders" link in the email leads here. (`payment`
// was a second kind while orders could be unpaid; a record may still
// carry it, and nothing reads it.)
export const REMINDERS = ["delivery"];

export const reminderPrefs = (customer) => {
  const set = (customer && customer.reminders) || {};

  return Object.fromEntries(REMINDERS.map((k) => [k, set[k] !== false]));
};

// Hashed key first, then the old keys (lib/address-key.mjs, #758).
export const getCustomer = (stores, email) =>
  readAddressed(stores.customers, "customer", email);

// --- Consent to farm news, as a log (#273) -------------------------
//
// `marketing`, `marketingAt` and `marketingSource` are the current
// state, which the sync and the checkout read. `consent` is the
// history behind it: one event per opt-in or opt-out, appended, never
// rewritten, so a second opt-in keeps the first. Each event:
//
//   action      "in" or "out"
//   type        one of CONSENT_TYPES
//   detail      the form or page, the market, the order: plain words
//   at          when the person gave or withdrew consent (a market
//               sheet's date, which may be weeks before it is entered)
//   recordedAt  when it was written here; equals `marketingAt`, but
//               for a `removed` event, which leaves `marketingAt`
//               null, as the record stood before the import
//   capturedBy  who took an in-person consent (James or Jim), or null
//   evidence    a pointer to private proof (a scan's file name), never
//               the proof itself; or null
export const CONSENT_TYPES = [
  "website-form", // The footer or /news/ sign-up field
  "checkout", // The box on the order page
  "account-settings", // The box in account settings
  "reinvite-confirmation", // The old list's confirmation link
  "market-sheet", // A paper sign-up sheet at a market
  "in-person", // Asked us to add them, by word of mouth
  "resend", // Added by hand in Resend, or left there
  "unsubscribe-link", // The one-click link in a list email
  "inactivity", // Taken off after a year without interaction (#189)
  "removed", // A stale or duplicate import taken out (#496)
  "membership", // Reserved: joining the membership program
  "join-link", // A group's sign-up page, confirmed by its emailed link
];

// How `marketingSource` names the same things.
const SOURCE_TYPES = {
  signup: "website-form",
  site: "website-form",
  order: "checkout",
  account: "account-settings",
  confirm: "reinvite-confirmation",
  import: "market-sheet",
  resend: "resend",
  unsubscribe: "unsubscribe-link",
  inactive: "inactivity",
};

export const consentType = (source) => SOURCE_TYPES[source] || source
  || "unknown";

const consentEvent = (customer, {
  type, detail = "", at, capturedBy = null, evidence = null,
} = {}) => ({
  action: customer.marketing === true ? "in" : "out",
  type: type || consentType(customer.marketingSource),
  detail,
  at: at || customer.marketingAt,
  recordedAt: customer.marketingAt,
  capturedBy,
  evidence,
});

// The log, with a record from before it began given one event from
// its dated state. That event can only say what the record kept: an
// address that opted out before the log lost its opt-in.
export const consentLog = (customer) => {
  if (Array.isArray(customer.consent)) return customer.consent;
  if (!customer.marketingAt) return [];

  return [consentEvent(customer, { detail: "recorded before the log" })];
};

// The opt-in now in force, or null. The welcome names its source.
export const currentOptIn = (customer) => {
  if (!customer || customer.marketing !== true) return null;

  const log = consentLog(customer);

  return log.length && log[log.length - 1].action === "in"
    ? log[log.length - 1] : null;
};

// Fields every record carries, for the membership program and Spanish
// mail (#267). `memberGroup` is read since #471 and `memberId` since
// #131 (2026-11-12: this said nothing read them).
//
//   language        a BCP-47 tag; "en", and later "es"
//   memberId        the member's code (lib/member-id.mjs), NFM-XXXX-XXXX,
//                   unique, or null; indexed under member-id/<id>
//   memberIdStatus  "active" while it is in use; "retired" is reserved
//                   for a code replaced by a new one, which nothing
//                   does yet; null while there is none
//   memberIdSetAt   when the code was minted (written with it)
//   memberSince     when they joined, or null; joining is also a
//                   `membership` event in the consent log
//   memberGroup     { id, joinedAt, via }, the customer's buying group
//                   (lib/groups.mjs), or null
export const SCHEMA_DEFAULTS = {
  language: "en",
  memberId: null,
  memberIdStatus: null,
  memberSince: null,
  memberGroup: null,
};

// Every write fills the schema-only fields and keeps the log. A
// change to the consent state that came without an event gets one
// from `marketingSource`; `consent` gives the event its detail.
const customerRecord = async (stores, customer, { consent } = {}) => {
  // A record without a log is new, or from before the log: its log is
  // seeded from what is stored, not from the state being written.
  const stored = Array.isArray(customer.consent) ? null
    : await getCustomer(stores, customer.email);
  const log = Array.isArray(customer.consent) ? customer.consent
    : (stored ? consentLog(stored) : []);
  const last = log[log.length - 1];
  const changed = !!customer.marketingAt && !(last
    && last.recordedAt === customer.marketingAt
    && last.action === (customer.marketing === true ? "in" : "out"));
  return {
    ...SCHEMA_DEFAULTS,
    ...customer,
    email: emailKey(customer.email),
    consent: changed ? [...log, consentEvent(customer, consent)] : log,
  };
};

export const saveCustomer = async (stores, customer, { consent } = {}) => {
  const record = await customerRecord(stores, customer, { consent });

  await stores.customers.set(customerKey(record.email), record);
  await dropOldForms(stores.customers, "customer", record.email);
  await indexMemberId(stores, record);

  return record;
};

// A record's birth, hashed: its `createdAt` and first consent event,
// which every later write keeps, so a record made again at the same
// address has another. -> the hash, or null for a record with neither
export const birthOf = (record) => (record.createdAt
  || record.consent?.length ? createHash("sha256")
    .update(JSON.stringify([record.createdAt ?? null,
      record.consent?.[0] ?? null])).digest("hex").slice(0, 24) : null);

// The record's own key's write where no record stands: a `create`, or
// over a tombstone a job left there (base property 38) a swap on its
// etag. -> whether it landed
const createOver = async (stores, key, record) => {
  if (await stores.customers.create(key, record)) return true;

  const found = await stores.customers.getTagged(key);

  return Boolean(found && isTombstone(found.value)
    && await stores.customers.swap(key, record, found.etag));
};

// As saveCustomer, but only where no record stands at the address, so
// of two writes to one new address exactly one lands. A tombstone is no
// record. -> the record, or null when one stood and nothing was
// written.
export const createCustomer = async (stores, customer) => {
  const record = await customerRecord(stores, customer);

  if (!(await createOver(stores, customerKey(record.email), record))) {
    return null;
  }
  await dropOldForms(stores.customers, "customer", record.email);
  await indexMemberId(stores, record);

  return record;
};

// As saveCustomer, but only if the record still has the etag it was
// read with (`stores.customers.getTagged(customerKey(email))`), so of two
// racing changes exactly one lands (#131). -> the record, or null when
// another write came first and nothing was written.
export const swapCustomer = async (stores, customer, etag, {
  consent,
} = {}) => {
  const record = await customerRecord(stores, customer, { consent });
  const key = customerKey(record.email);

  if (!(await stores.customers.swap(key, record, etag))) return null;
  await dropOldForms(stores.customers, "customer", record.email);
  await indexMemberId(stores, record);

  return record;
};

// --- Member codes (#131) ----------------------------------------------
//
// `member-id/<id>` -> { email }: whose record holds the code, so the CLI
// finds a member by the code on their tag. lib/member-id.mjs claims the
// key, create-only, before the code goes on the record; every save of
// the record after that points it at the record's address, so an
// address change (`customers rename`) carries it, and deleting the
// record takes it away unless it already points elsewhere.
export const memberIdKey = (id) => `member-id/${id}`;

const indexMemberId = async (stores, record) => {
  if (!record.memberId) return;

  const held = await stores.customers.get(memberIdKey(record.memberId));

  if (!held || held.email !== record.email) {
    await stores.customers.set(memberIdKey(record.memberId), {
      email: record.email,
    });
  }
};

// The customer whose record holds this code, or null. A code whose
// index a job ended belongs to no one.
export const customerByMemberId = async (stores, id) => {
  const entry = id && await stores.customers.get(memberIdKey(id));
  const held = isTombstone(entry) ? null : entry;
  const customer = held && await getCustomer(stores, held.email);

  return customer && customer.memberId === id ? customer : null;
};

// `marketing` true on an order opts the customer in to farm news and
// dates it; false or absent never opts anyone out. `orderId` goes in
// the consent log's detail. An order that typed an address a rename
// closes (`typed`, orders.mjs) stamps only `lastOrderAt` on the
// account at the new address: it fills no name or phone and subscribes
// no one, and the order keeps what was typed (#1044 criteria 34 and
// 35).
export const touchCustomer = async (stores, {
  firstName, lastName, name, email: given, phone, marketing, typed,
}, now, { orderId } = {}) => {
  const closed = await closedBy(stores, given);
  const email = closed ? closed.to : given;
  const existing = await getCustomer(stores, email);
  const at = now.toISOString();
  const moved = Boolean(closed || typed);
  const optIn = marketing === true && !moved;
  const consent = { detail: orderId ? `order ${orderId}` : "an order" };

  if (existing && moved) {
    return saveCustomer(stores, { ...existing, lastOrderAt: at });
  }
  if (existing) {
    return saveCustomer(stores, {
      ...existing,
      name: existing.name || name,
      firstName: existing.firstName || firstName || "",
      lastName: existing.lastName || lastName || "",
      phone: existing.phone || phone || "",
      lastOrderAt: at,
      ...(optIn && existing.marketing !== true
        ? { marketing: true, marketingAt: at, marketingSource: "order" }
        : {}),
    }, { consent });
  }

  return saveCustomer(stores, {
    email,
    name,
    firstName: firstName || "",
    lastName: lastName || "",
    phone: phone || "",
    avatar: null,
    discountGroup: null,
    address: null,
    marketing: optIn,
    marketingAt: optIn ? at : null,
    ...(optIn ? { marketingSource: "order" } : {}),
    createdAt: at,
    lastOrderAt: at,
  }, { consent });
};

// In address order, as when the key was the address, and one record
// per address: a hashed record wins over an old twin (#758), which is
// deleted and logged as `by` (#794: the CLI passes who ran it).
export const allCustomers = async (stores, { by = "site" } = {}) => {
  const customers = (await listLatest(stores.customers, "customer", { by }))
    .map(({ value }) => value).filter(Boolean);
  // A rename's closed address is skipped, so no one is listed twice
  // (#1044 criterion 35).
  const closed = await Promise.all(customers
    .map((c) => closedBy(stores, c.email)));

  return customers.filter((c, i) => !closed[i]).sort((a, b) =>
    (String(a.email) < String(b.email) ? -1 : 1));
};

// A job's end of the customer record at `email` (docs/resumable-
// jobs.md, base property 38), never a delete. `found` is the record as
// the job read it, with its etag, before its fence (read here when not
// given), and `still(record)` the job's precondition on it. The record
// is swapped to a tombstone of the job `by` on that etag, then its
// member code's index, where it points here, the same way, then its
// old forms are deleted. Its cart is the caller's, before the end: a
// cart deleted after it could be a new account's. A record under an
// old key only gets
// its tombstone at the hashed key by `create`. A check that fails, or a
// swap another writer won, ends nothing. -> whether the record ended,
// true for one already ended or never there
export const endCustomer = async (stores, email, {
  by, now = new Date(), found, still = () => true,
} = {}) => {
  const key = customerKey(email);
  const read = found === undefined ? await stores.customers.getTagged(key)
    : found;

  if (isTombstone(read?.value)) return true;

  const record = read?.value ?? await getCustomer(stores, email);

  if (record && !still(record)) return false;
  if (record && !(read ? await stores.customers.swap(key,
    tombstoneOf(by, now), read.etag)
    : await stores.customers.create(key, tombstoneOf(by, now)))) {
    return false;
  }
  if (record?.memberId) {
    const index = memberIdKey(record.memberId);
    const held = await stores.customers.getTagged(index);

    if (held && !isTombstone(held.value)
      && held.value.email === emailKey(email)) {
      await stores.customers.swap(index, tombstoneOf(by, now), held.etag);
    }
  }
  await dropOldForms(stores.customers, "customer", email, { by });

  return true;
};

export const deleteCustomer = async (stores, email) => {
  const customer = await getCustomer(stores, email);
  const held = customer && customer.memberId
    && await stores.customers.get(memberIdKey(customer.memberId));

  if (held && held.email === emailKey(email)) {
    await stores.customers.delete(memberIdKey(customer.memberId));
  }
  await deleteAddressed(stores.customers, "customer", email);
  await deleteAddressed(stores.customers, "cart", email);
};
