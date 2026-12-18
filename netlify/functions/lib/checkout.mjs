// Taking the money. An order is created and paid in one visit: until
// the payment succeeds it is a draft on the customer's page, not a
// record. This file turns a validated order and a payment source into
// a paid record, by either road:
//
//   Square   the SDK tokenised a card or a wallet on the page; the
//            Square order is made, the payment is taken against it,
//            and the record is written. One request.
//   Venmo    PayPal's button. The first request validates the order,
//            keeps it as a checkout and creates the PayPal order the
//            button will pay; the customer approves it in the Venmo
//            app; the second request captures the money, records it
//            on a Square order as an external tender, and writes the
//            record. A webhook can do the second half if the browser
//            never came back.
//
// Every processor call carries an idempotency key from the
// submission's key and attempt (`attemptKey`), so a retried request
// finds what the first one made. A new attempt, after a decline, is
// a new set of keys.

import { currentAddress } from "./closed-address.mjs";
import { resolveLedger } from "./credit.mjs";
import { createHash } from "node:crypto";

import { retry } from "./http.mjs";
import { alert, mark, readMark } from "./health.mjs";
import { now as clock } from "./clock.mjs";
import { log } from "./log.mjs";
import { sendMail } from "./mail.mjs";
import { welcome } from "./news.mjs";
import {
  balancePayments, coveredBy, holdForCapture, settleBalances,
} from "./balance-spend.mjs";
import {
  cardLines, countOrderCards, issueOrderCards, sendOrderCards,
} from "./giftcard-cart.mjs";
import { joinGroup } from "./groups.mjs";
import * as paypalApi from "./paypal.mjs";
import { usePass } from "./passes.mjs";
import { announcePaid } from "./payments.mjs";
import { pickupSchedule } from "./pickups.mjs";
import {
  amendOrder, belongsTo, checkoutsFor, deleteCheckout, getCheckout,
  getCustomer, getOrder, markCheckout, moneyPatch, noteMadeCustomer,
  paymentsOf, saveCheckout, saveOrder, touchCustomer,
} from "./records.mjs";
import * as squareApi from "./square.mjs";
import { adjust } from "./stock.mjs";

// Square wants an idempotency key of 45 characters at most, and ours
// carry a suffix per step, so the submission key and the attempt are
// folded into 32 hex characters first.
export const attemptKey = (key, attempt) =>
  createHash("sha256").update(`${key}:${attempt}`).digest("hex").slice(0, 32);

// The payment methods the page can send, and how each is recorded.
export const METHODS = {
  card: { via: "square" },
  applepay: { via: "square" },
  googlepay: { via: "square" },
  cashapp: { via: "square" },
  venmo: { via: "venmo" },
  // A buying group member's credit covering the whole order (#471):
  // no money moves. The order handler lets it pay nothing else.
  credit: { via: "credit" },
};

const SQUARE_KEYS = ["squareOrderId", "customerId"];

const squareRecord = (created) =>
  Object.fromEntries(SQUARE_KEYS.map((k) => [k, created[k] || null]));

// A record found under this submission's id must be this
// submission's. One that is not is another customer's order: it is
// never answered with, and the farm hears at once (#253). Reserving
// the id first (reserveOrderId) means this should never fire.
// -> the record. throws OrderCollisionError.
export const ownRecord = async (stores, record, key, {
  stage, payment, mail = sendMail, env = process.env, now = clock(),
} = {}) => {
  if (belongsTo(record, key)) return record;

  const detail = {
    id: record && record.id, stage,
    squarePaymentId: (payment && payment.squarePaymentId) || null,
    paypalCaptureId: (payment && payment.paypalCaptureId) || null,
  };

  log.error({ event: "order.id_collision", ...detail });
  await alert(stores, "order.id_collision", detail, { env, mail, now });

  throw new OrderCollisionError(detail);
};

// The record, written once the money is in. A second write of the
// same order (a retried request whose payment Square deduplicated)
// finds the first and leaves it.
export const completeOrder = async (stores, order, { square, payment }, {
  mail = sendMail,
  env = process.env,
  now = clock(),
} = {}) => {
  const existing = await getOrder(stores, order.id);

  if (existing) {
    return ownRecord(stores, existing, order.meta && order.meta.idempotencyKey,
      { stage: "recording", payment, mail, env, now });
  }

  const at = now.toISOString();
  // An address closed since the order was priced is recorded as the
  // one it moves to (lib/closed-address.mjs): a move whose `orders`
  // step ran already never sees this order (#1044, the merge's 17).
  // So is one a move finished meanwhile: the ledger that holds the
  // order's spend now (resolveLedger) names where its account went.
  const held = order.creditFrom ? await resolveLedger(stores, order) : null;
  const creditFrom = order.creditFrom
    && (held || await currentAddress(stores, order.creditFrom));
  const typed = await currentAddress(stores, order.customer.email);
  const email = held && typed === order.creditFrom ? held : typed;
  const saved = await saveOrder(stores, {
    ...order,
    customer: { ...order.customer, email },
    ...(creditFrom ? { creditFrom } : {}),
    status: "paid",
    paidAt: at,
    square,
    // The money first, then the gift card money and the store credit
    // (#471, #1029), so a refund comes out of the store credit first,
    // then the gift card money (James, 6405215783 and 2026-12-15).
    payments: [
      ...(order.totals.total > 0
        ? [{ at, amount: order.totals.total, ...payment }] : []),
      ...balancePayments(order, at),
    ],
    refunds: [],
  }, now);

  // The money is in and the record is written. Whatever fails from
  // here is the farm's to finish (the alert says what), never a
  // failure card for a customer who has just paid.
  try {
    // The cards it bought (#1029, step 4), each under the number its
    // line holds. Should this fail, announceNew makes them.
    await issueOrderCards(stores, saved);
    // Each card that goes today counted now, so the answer knows which
    // are held (lib/giftcard-held.mjs).
    await countOrderCards(stores, saved, { env, mail, now });
    await touchCustomer(stores, order.customer, now, {
      orderId: order.id,
    });
    // The balances the order spent came off the ledger before any
    // money moved (orders.mjs). One finished elsewhere spends them
    // here, once (lib/balance-spend.mjs).
    await settleBalances(stores, order, { env, mail, now });
    // An order placed with a buying group's code makes its customer a
    // member (#471): the next order needs no code when signed in. The
    // group's host is one already, by the group's record (#772): an
    // order tagged `byHost` when placed joins no one, whoever hosts
    // by the time it is paid. Nor does one that typed an address a
    // rename closes (`typed`): the order keeps its group, and the
    // account at the new address joins nothing (#1044 criterion 35).
    if (order.group && order.group.key && !order.group.byHost
      && !order.customer.typed) {
      await joinGroup(stores, order.customer.email, order.group.key, {
        now,
        via: order.group.viaCode
          ? (order.group.viaLink ? "link" : "code")
          : "account",
      });
    }

    await adjust(stores, order.lines, -1);
    if (order.pass) {
      const used = await usePass(stores, order.pass, order.id, now);

      // A single-use pass another order has already used up: the
      // farm hears of it rather than one code quietly covering two
      // orders (security review, #182).
      if (used && used.usedBy && used.usedBy !== order.id) {
        const detail = {
          id: order.id, code: used.code, usedBy: used.usedBy,
        };

        log.error({ event: "pass.used_twice", ...detail });
        await alert(stores, "pass.used_twice", detail, { env, mail, now });
      }
    }
    await mark(stores, "order", { id: order.id }, now);
    await mark(stores, "paid", {
      id: order.id, via: payment && payment.via,
    }, now);

    log.info({
      event: "order.paid", id: saved.id, persistent: stores.persistent,
    });

    // No email goes from here: the request ends as soon as the record
    // is written. announceNew sends them, after the answer or from the
    // jobs, whichever comes first.
    return saved;
  } catch (error) {
    const detail = { id: saved.id, error: String(error && error.message) };

    log.error({ event: "order.after_paid_failed", ...detail });
    await alert(stores, "order.after_paid_failed", detail, {
      env, mail, now,
    });

    return saved;
  }
};

// The emails of a freshly paid order, kept out of the request that took
// the payment so the answer is as short as it can be (#268). They are
// sent after the answer where the platform allows, and by the jobs for
// every paid order that has none yet, so a lost send is retried. Each
// goes once however often this runs: the order notes what was sent.
// Never throws. -> the record.
//
// The confirmation and the farm's notice (announcePaid), then, for an
// order box ticked on this order (T7), the farm news welcome (T6).
export const announceNew = async (stores, order, {
  mail = sendMail,
  env = process.env,
  now = clock(),
  runner = "request",
  clock: leases = () => new Date(),
} = {}) => {
  try {
    await ensureCards(stores, order.id, { env, mail, now });

    let current = await announcePaid(stores, order.id, { mail, env, now })
      || await getOrder(stores, order.id) || order;

    // A card by email whose send day is today goes now (#1029, step 4).
    await sendOrderCards(stores, current, {
      env, mail, now, runner, clock: leases,
    });

    const customer = await getCustomer(stores, current.customer.email);

    if (!(current.emails && current.emails.welcome)
      && joinedBy(customer, current)
      && await welcome(stores, customer, { env, mail, now })) {
      current = await amendOrder(stores, current.id, (f) => ({
        emails: {
          ...(f.emails || {}),
          welcome: { at: now.toISOString() },
        },
      }), "mail.welcome", now);
    }

    return current;
  } catch (error) {
    log.error({
      event: "order.announce_failed", id: order.id,
      error: String(error && error.message),
    });

    return order;
  }
};

// The cards a paid order bought, made and counted if completeOrder
// could not.
const ensureCards = async (stores, id, options) => {
  const saved = await getOrder(stores, id);

  if (!saved || !cardLines(saved).length) return;
  await issueOrderCards(stores, saved);
  await countOrderCards(stores, saved, options);
};

// A caller's marks of where its payment stands (lib/checkout-job.mjs):
// `sending(fenced)` just before a payment request leaves, which may
// refuse it, and `answered(paid)` once the answer names the payment,
// { id, amount }. A caller that gives none is not told.
const sending = (options, fenced = true) => (options.sending
  ? options.sending(fenced) : undefined);
const answered = (options, paid) => options.answered?.(paid);

// The customer joined farm news by ticking the box on this order: the
// opt-in was written at the moment the order was paid.
const joinedBy = (customer, order) => !!customer
  && customer.marketing === true && customer.marketingSource === "order"
  && customer.marketingAt === order.paidAt;

// A card or a wallet, tokenised by the SDK. -> the paid record.
// throws SquareError { declined, code } or { retryable }.
export const payWithSquare = async (stores, order, {
  key, attempt = 1, method, sourceId, verificationToken,
}, {
  square = squareApi,
  sleep,
  ...options
} = {}) => {
  const k = attemptKey(key, attempt);
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl;
  const { deadline } = options;
  const until = deadline || 0;

  // A later attempt has fresh keys, so Square would not know that an
  // earlier one took the money. It is asked first, and a payment it
  // finds is money moved, as one this attempt took would be.
  if (attempt > 1) {
    const found = await retry(() => square.findPaid(order, {
      env, fetchImpl, deadline, now: options.now,
    }), { sleep, until });

    if (found) {
      answered(options, { id: found.squarePaymentId, amount: found.amount });

      return recordFound(stores, order, found, method, options);
    }
  }

  const created = await retry(
    () => square.createOrder(order, k, { env, fetchImpl, deadline }),
    { sleep, until }
  );
  let paid;

  // Noted before the charge, so a failure of any kind leaves it for
  // the jobs to weigh (#236). Best effort: it never stands between the
  // customer and paying.
  if (created.customerMade) {
    try {
      await noteMadeCustomer(stores, {
        customerId: created.customerId, email: order.customer.email,
        orderId: order.id,
      }, options.now || new Date());
    } catch (error) {
      log.warn({
        event: "square.customer_note_failed", id: order.id,
        error: String(error && error.message),
      });
    }
  }

  try {
    paid = await retry(async () => {
      await sending(options);

      return square.createPayment({
        order,
        squareOrderId: created.squareOrderId,
        customerId: created.customerId,
        key: k,
        source: { sourceId, verificationToken },
      }, { env, fetchImpl, deadline });
    }, { sleep, until });
    answered(options, { id: paid.squarePaymentId,
      amount: order.totals.total });
  } catch (error) {
    // A declined card leaves an open order behind in Square; close it
    // so the dashboard does not show an order nobody paid for.
    if (error && error.declined) {
      try {
        await square.cancelOrder(created.squareOrderId, {
          env, fetchImpl, deadline,
        });
      } catch (cancelError) {
        log.warn({
          event: "square.cancel_failed", id: order.id,
          squareOrderId: created.squareOrderId,
          error: String(cancelError && cancelError.message),
        });
      }
    }
    throw error;
  }

  return completeOrder(stores, order, {
    square: squareRecord(created),
    payment: {
      via: "square",
      method: METHODS[method] ? method : "card",
      squarePaymentId: paid.squarePaymentId,
      receiptUrl: paid.receiptUrl,
      brand: paid.brand,
      last4: paid.last4,
      wallet: paid.wallet,
    },
  }, options);
};

// Square holds a payment for this order id that no record answers for:
// an earlier attempt took the money and its answer was lost. The order
// is recorded from it and not charged again. A payment that is not
// what this order now asks (another amount, because the cart changed
// between tries; or money that came through Venmo) is left for the
// farm, and still not charged again. -> the paid record.
// throws CheckoutError { code: "payment.unreconciled" }.
export const recordFound = async (stores, order, found, method, options) => {
  const env = options.env || process.env;
  const now = options.now || clock();
  const mail = options.mail || sendMail;
  const detail = {
    id: order.id, squarePaymentId: found.squarePaymentId,
    squareOrderId: found.squareOrderId, paid: found.amount,
    total: order.totals.total,
  };

  if (found.external || found.amount !== order.totals.total) {
    // One alert per cause, the kind and the payment it names, however
    // many runs meet it (criterion 43): a jobs run passing the park
    // finds the same payment again.
    const told = `told/payment.unreconciled/${
      found.squarePaymentId || order.id}`;

    log.error({ event: "payment.unreconciled", ...detail });
    if (!await readMark(stores, told)) {
      await alert(stores, "payment.unreconciled", {
        ...detail,
        why: found.external
          ? "Square holds a payment for this order that came through Venmo"
          : "Square holds a payment for this order id for another amount " +
            "than the order now totals",
      }, { env, mail, now });
      await mark(stores, told, {}, now);
    }

    throw new CheckoutError("We found a payment for this order already, " +
      "and we will work it out with you by email. Please do not pay " +
      "again.", { code: "payment.unreconciled", found: {
      id: found.squarePaymentId, amount: found.amount,
    } });
  }

  log.warn({ event: "payment.reconciled", ...detail });

  return completeOrder(stores, order, {
    square: squareRecord(found),
    payment: {
      via: "square",
      method: METHODS[method] ? method : "card",
      squarePaymentId: found.squarePaymentId,
      receiptUrl: found.receiptUrl,
      brand: found.brand,
      last4: found.last4,
      wallet: found.wallet,
    },
  }, options);
};

// The first half of a Venmo payment: the PayPal order the button will
// pay, and the validated order kept until the money arrives. A later
// attempt first asks PayPal about the attempts before it: one the
// customer paid, whose answer was lost, is recorded instead of paid
// for again.
// -> { paypalOrderId }, or { paid } with the record of that payment.
export const startVenmo = async (stores, order, { key, attempt = 1 }, {
  paypal = paypalApi,
  sleep,
  ...options
} = {}) => {
  const k = attemptKey(key, attempt);
  const env = options.env || process.env;
  const now = options.now || clock();
  const fetchImpl = options.fetchImpl;
  const { deadline } = options;

  if (attempt > 1) {
    for (const prior of await checkoutsFor(stores, key)) {
      if (prior.edit || !prior.paypalOrderId) continue;

      let seen;

      try {
        seen = await retry(() => paypal.getOrder(prior.paypalOrderId, {
          env, fetchImpl, now, deadline,
        }), { sleep, until: deadline || 0 });
      } catch (error) {
        // PayPal forgets an order nobody approved: nothing was paid.
        if (error && error.status === 404) continue;
        throw error;
      }

      if (seen.status === "COMPLETED") {
        log.warn({
          event: "payment.reconciled", id: prior.order.id,
          paypalOrderId: prior.paypalOrderId,
        });

        // The order that was paid is the one recorded. If the cart
        // changed since, the customer is answered with what they paid
        // for, and the farm hears that it is not what the page now
        // holds.
        if (prior.order.totals.total !== order.totals.total
          || JSON.stringify(prior.order.lines)
            !== JSON.stringify(order.lines)) {
          await alert(stores, "payment.unreconciled", {
            id: prior.order.id, paypalOrderId: prior.paypalOrderId,
            paid: prior.order.totals.total, total: order.totals.total,
            why: "The customer changed the cart after paying with Venmo; " +
              "the order recorded is the one that was paid for",
          }, { env, mail: options.mail || sendMail, now });
        }

        return {
          paid: await finishVenmo(stores, prior.order, {
            key, attempt: prior.attempt, paypalOrderId: prior.paypalOrderId,
            captured: true,
          }, { paypal, sleep, ...options }),
        };
      }
    }
  }

  const { paypalOrderId } = await retry(
    () => paypal.createOrder(order, k, { env, fetchImpl, now, deadline }),
    { sleep, until: deadline || 0 }
  );

  await saveCheckout(stores, {
    key, attempt, at: now.toISOString(), order, paypalOrderId,
  });

  return { paypalOrderId };
};

// The second half: capture the approved payment, record it on a
// Square order as an external tender, write the record. `validated` is
// the order as validated now; it must be the one the checkout kept.
// A Square failure after the capture never loses the order: the
// record is written without its Square copy and the farm is told,
// and the jobs try the Square copy again.
// -> the paid record.
// throws PayPalError { declined, code } or { retryable }; a
// CheckoutError when the checkout and the order disagree.
// `restart` marks the capture that follows the page's one restart of
// the Venmo sheet after INSTRUMENT_DECLINED (#721). PayPal may answer
// a repeated request id with its first answer, the decline, so that
// capture, and any after the first decline (the checkout is marked
// `restarted`), goes under a request id of its own. Square's keys and
// the record are as for any other capture.
export const finishVenmo = async (stores, validated, {
  key, attempt = 1, paypalOrderId, restart = false, captured = false,
}, {
  paypal = paypalApi,
  square = squareApi,
  mail = sendMail,
  sleep,
  ...options
} = {}) => {
  const env = options.env || process.env;
  const now = options.now || clock();
  const fetchImpl = options.fetchImpl;
  // Finished already, by this request's lost first try or by the
  // jobs: the checkout is gone, and the record is the answer.
  const existing = await getOrder(stores, validated.id);

  if (paymentsOf(existing).some((x) => x.paypalOrderId === paypalOrderId)) {
    return ownRecord(stores, existing, key, {
      stage: "venmo", mail, env, now,
    });
  }

  // The latest attempt's, or the earlier one that made this payment.
  const checkout = await getCheckout(stores, key, paypalOrderId);

  if (!checkout || checkout.paypalOrderId !== paypalOrderId) {
    throw new CheckoutError("That payment doesn't match this order. " +
      "Start again.", { code: "checkout.unknown" });
  }
  if (checkout.order.totals.total !== validated.totals.total) {
    throw new CheckoutError("The order changed after the Venmo payment " +
      "started. Start the payment again.", { code: "checkout.changed" });
  }
  // The id is the one PayPal was given when the payment started, which
  // the first request reserved.
  const order = { ...validated, id: checkout.order.id };
  // The balances come off before PayPal captures anything, so a
  // balance spent elsewhere since the checkout began ends it with
  // nothing captured (#1029, step 2). A capture PayPal already made
  // is recorded whatever the ledger holds.
  const refused = captured ? null
    : await holdForCapture(stores, order, {
      key, paypalOrderId, now, tag: options.tag,
    });

  if (refused) throw new CheckoutError(refused, { code: "balance.changed" });

  const k = attemptKey(key, checkout.attempt || attempt);
  const { deadline } = options;
  const captureUnder = (captureKey) => retry(async () => {
    await sending(options);

    return paypal.captureOrder(paypalOrderId, captureKey, {
      env, fetchImpl, now, deadline,
    });
  }, { sleep, until: deadline || 0 });
  // After the first capture's INSTRUMENT_DECLINED the checkout is
  // marked, so every later capture, the page's after its restart or
  // the jobs' when the tab closed first, goes under the restart's id.
  const restarted = restart || checkout.restarted === true;
  let capture;

  try {
    capture = await captureUnder(restarted ? `${k}-restart` : k);
  } catch (error) {
    if (restarted || !(error && error.declined
      && error.code === "INSTRUMENT_DECLINED")) throw error;

    try {
      // Gone, or moved and moving: the jobs' backstop below covers it.
      if (!(await markCheckout(stores, checkout, { restarted: true }))) {
        log.warn({
          event: "checkout.mark_skipped", id: order.id, paypalOrderId,
        });
      }
    } catch (markError) {
      log.warn({
        event: "checkout.mark_failed", id: order.id, paypalOrderId,
        error: String(markError && markError.message),
      });
    }
    if (!options.rescue) throw error;

    // The jobs' backstop, for a checkout the mark never reached: the
    // buyer may have approved again in the restarted sheet. PayPal
    // captures an order once, so a second try cannot charge twice.
    log.warn({ event: "venmo.rescue_restart", id: order.id, paypalOrderId });
    capture = await captureUnder(`${k}-restart`);
  }

  answered(options, { id: capture.paypalCaptureId,
    amount: capture.amount });
  if (capture.amount !== null && capture.amount !== order.totals.total) {
    // Money moved, and not the right amount. Keep the order (the
    // farm sorts it out) but say so loudly.
    log.error({
      event: "venmo.amount_mismatch", id: order.id, paypalOrderId,
      captured: capture.amount, total: order.totals.total,
    });
    await alert(stores, "venmo.amount_mismatch", {
      id: order.id, paypalOrderId, captured: capture.amount,
      total: order.totals.total,
    }, { env, mail, now });
  }

  // What PayPal says moved is what the record and Square's copy carry,
  // so a mismatch is visible in every refund that follows.
  const amount = capture.amount === null ? order.totals.total : capture.amount;
  const squareCopy = await recordOnSquare(stores, order, k, capture, {
    square, env, fetchImpl, mail, now, sleep, amount, deadline,
  });
  const saved = await completeOrder(stores, order, {
    square: squareCopy.square,
    payment: {
      via: "venmo",
      method: "venmo",
      amount,
      squarePaymentId: squareCopy.squarePaymentId,
      receiptUrl: null,
      paypalOrderId,
      paypalCaptureId: capture.paypalCaptureId,
      payer: capture.payer,
    },
  }, { mail, env, now });

  await deleteCheckout(stores, key, paypalOrderId);

  return saved;
};

// The Square order and the external tender for money that came
// through Venmo. -> { square, squarePaymentId }, both null when
// Square could not be reached; then the farm is alerted and
// `squareSync` in the jobs tries again.
export const recordOnSquare = async (stores, order, k, capture, {
  square = squareApi, env = process.env, fetchImpl, mail = sendMail,
  now = clock(), sleep, amount = order.totals.total, deadline,
} = {}) => {
  const until = deadline || 0;

  try {
    const created = await retry(
      () => square.createOrder(order, k, { env, fetchImpl, deadline }),
      { sleep, until }
    );
    const paid = await retry(() => square.createPayment({
      order,
      squareOrderId: created.squareOrderId,
      customerId: created.customerId,
      key: k,
      amount,
      source: {
        external: { source: "Venmo", sourceId: capture.paypalCaptureId },
      },
    }, { env, fetchImpl, deadline }), { sleep, until });

    return {
      square: squareRecord(created), squarePaymentId: paid.squarePaymentId,
    };
  } catch (error) {
    log.error({
      event: "square.record_failed", id: order.id,
      error: String(error && error.message), detail: error && error.detail,
    });
    await alert(stores, "square.record_failed", {
      id: order.id, error: String(error && error.message),
    }, { env, mail, now });

    return { square: null, squarePaymentId: null };
  }
};

// Whether an order has nothing to charge: the account's balances cover
// it whole (#471, #1029), or it is a family order (#514), whose
// discount is the whole of its items and which has no fee.
export const nothingDue = (order) => order.totals.total === 0
  && (!!coveredBy(order) || order.totals.discountPerk === "family");

// An order with nothing to charge (nothingDue): the Square order is
// made as for any other, with the credit or the family discount as its
// discount, and paid as a zero order, so it does not sit in the
// dashboard unpaid; then the record, with the credit as its one tender,
// or for a family order none. No money moves. -> the record.
export const payWithCredit = async (stores, order, {
  key, attempt = 1,
}, {
  square = squareApi,
  sleep,
  ...options
} = {}) => {
  const k = attemptKey(key, attempt);
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl;
  const { deadline } = options;
  const until = deadline || 0;

  if (!nothingDue(order)) {
    throw new CheckoutError("This order is not covered by credit.", {
      code: "credit.short",
    });
  }

  const created = await retry(
    () => square.createOrder(order, k, { env, fetchImpl, deadline }),
    { sleep, until }
  );

  // A zero-pay Square refuses is a failure of the order, never
  // swallowed (fakes audit, 6426321360): nothing is recorded, the
  // page hears, and the open Square order is closed like a declined
  // card's.
  try {
    await retry(() => square.payZeroOrder(created.squareOrderId, k, {
      env, fetchImpl,
    }), { sleep, until });
  } catch (error) {
    log.error({
      event: "square.zero_pay_failed", id: order.id,
      squareOrderId: created.squareOrderId,
      error: String(error && error.message), detail: error && error.detail,
    });
    try {
      await square.cancelOrder(created.squareOrderId, {
        env, fetchImpl, deadline,
      });
    } catch (cancelError) {
      log.warn({
        event: "square.cancel_failed", id: order.id,
        squareOrderId: created.squareOrderId,
        error: String(cancelError && cancelError.message),
      });
    }
    throw error;
  }

  // No money moves, so nothing is fenced: the record's write is where
  // the order is paid.
  await sending(options, false);

  return completeOrder(stores, order, {
    square: squareRecord(created),
    payment: coveredBy(order) || { via: "family", method: "family" },
  }, options);
};

// For the jobs: a Venmo checkout the page never finished, because the
// tab closed after the customer approved. PayPal is asked about each
// one it has left alone for PAGE_GRACE, so a page still at work is
// never raced: an approved payment is captured and recorded, a
// captured one recorded, and the customer's confirmation goes out
// late. Anything else is left for the sweep. -> the record, or null.
export const PAGE_GRACE = 10 * 60_000;

// A rescue whose balance changed under the checkout ends it with
// nothing captured (holdForCapture): no record, and the checkout is
// gone, so no later run tries it. Any other failure is the jobs'.
const balanceChanged = (error) => {
  if (error && error.code === "balance.changed") return null;
  throw error;
};

// A new order's Venmo checkout finished by the jobs through its
// submission's checkout job (lib/checkout-job.mjs), runner `jobs`:
// while the page has a run under way, the next run tries again.
// Imported when called, since that file builds on this one.
// -> the record, or null.
const rescueVenmo = async (stores, checkout, { captured, now }, options) => {
  const { rescueByJob } = await import("./checkout-job.mjs");

  return rescueByJob(stores, checkout, { captured, now }, options)
    .catch(balanceChanged);
};

export const rescueCheckout = async (stores, checkout, {
  paypal = paypalApi,
  ...options
} = {}) => {
  const env = options.env || process.env;
  const now = options.now || clock();

  if (!checkout.paypalOrderId) return null;
  // Approved no earlier than it was made, so a young checkout's
  // payment is younger still: no need to ask.
  if (now.getTime() - Date.parse(checkout.at) < PAGE_GRACE) return null;

  let current;

  try {
    current = await paypal.getOrder(checkout.paypalOrderId, {
      env, fetchImpl: options.fetchImpl, now,
    });
  } catch (error) {
    // PayPal forgets an order nobody approved within hours: nothing
    // was paid, and the sweep drops the checkout.
    if (error && error.status === 404) return null;
    throw error;
  }

  const since = Date.parse(current.updatedAt || checkout.at);

  if (!["APPROVED", "COMPLETED"].includes(current.status)) return null;
  if (now.getTime() - since < PAGE_GRACE) return null;

  // A new attempt was paid another way, and this payment was never
  // captured: it is dropped by the sweep, and never captured now. One
  // PayPal did capture is a second payment for the order, and the farm
  // is told to refund it.
  const recorded = checkout.edit
    ? null : await getOrder(stores, checkout.order.id);

  if (recorded && !paymentsOf(recorded)
    .some((p) => p.paypalOrderId === checkout.paypalOrderId)) {
    if (current.status === "COMPLETED") {
      log.error({
        event: "payment.unreconciled", id: recorded.id,
        paypalOrderId: checkout.paypalOrderId, why: "second payment",
      });
      await alert(stores, "payment.unreconciled", {
        id: recorded.id, paypalOrderId: checkout.paypalOrderId,
        why: "PayPal captured a payment for an order that was already " +
          "recorded as paid another way",
      }, { env, mail: options.mail || sendMail, now });
    }

    return null;
  }

  // A change the customer approved but nobody captured, found after
  // the order locked, is not made: nothing is captured, so no money
  // moves, and the order stands as the packing slip printed it (#292).
  // A payment PayPal already completed is recorded whatever the hour.
  const { finishEdit, editOpen, ...rest } = options;

  if (checkout.edit && current.status === "APPROVED" && editOpen) {
    const order = await getOrder(stores, checkout.edit.id);

    if (order && !editOpen(order, now)) {
      log.warn({
        event: "venmo.edit_past_cutoff", id: order.id,
        paypalOrderId: checkout.paypalOrderId,
      });
      await deleteCheckout(stores, checkout.key, checkout.paypalOrderId);

      return null;
    }
  }

  // A change to a paid order (lib/edit.mjs) finishes as a change; the
  // jobs hand in its finish, since edit.mjs builds on this file.
  const saved = checkout.edit
    ? await finishEdit(stores, {
      id: checkout.edit.id, key: checkout.key, attempt: checkout.attempt,
      paypalOrderId: checkout.paypalOrderId,
    }, { paypal, ...rest })
    : await rescueVenmo(stores, checkout, {
      captured: current.status === "COMPLETED", now,
    }, { paypal, rescue: true, ...rest });

  if (!saved) return null;

  log.warn({ event: "venmo.rescued", id: saved.id, status: current.status });
  await alertLapsed(stores, saved, { env, mail: options.mail, now });

  return saved;
};

// A paid order the jobs recorded after the customer left: the farm may
// have dropped the pickup time since (W11d). The money is in, so the
// order stands; the farm hears, to give the time up or keep it.
export const alertLapsed = async (stores, saved, { env, mail, now }) => {
  const f = saved.fulfilment || {};
  const lapsed = f.method === "onfarm" && !pickupSchedule(env).some((w) =>
    w.date === f.date && w.id === (f.onfarm || {}).window);

  if (lapsed) {
    await alert(stores, "pickup.lapsed", {
      id: saved.id, date: f.date, window: (f.onfarm || {}).window,
    }, { env, mail: mail || sendMail, now });
  }
};

// For the jobs: a Venmo order whose Square copy failed gets another
// try. -> the record, updated or not.
export const syncSquare = async (stores, order, {
  square = squareApi, env = process.env, fetchImpl, mail = sendMail,
  now = clock(), sleep,
} = {}) => {
  const payments = paymentsOf(order);
  const p = payments[0] || {};

  if (order.square || p.via !== "venmo" || !p.paypalCaptureId) return order;

  const key = order.meta && order.meta.idempotencyKey;

  if (!key) return order;

  const k = attemptKey(key, order.meta.attempt || 1);
  const copy = await recordOnSquare(stores, order, k, {
    paypalCaptureId: p.paypalCaptureId,
  }, { square, env, fetchImpl, mail, now, sleep });

  if (!copy.square) return order;

  return amendOrder(stores, order.id, (fresh) => ({
    square: copy.square,
    ...moneyPatch(fresh, {
      payments: paymentsOf(fresh).map((x, i) => (i === 0
        ? { ...x, squarePaymentId: copy.squarePaymentId }
        : x)),
    }),
  }), "square.recorded", now);
};

// A record that is not this submission's turned up where its own
// should be. Money may have moved; the farm has been alerted.
export class OrderCollisionError extends Error {
  constructor(detail = {}) {
    super(`Order ${detail.id} belongs to another submission.`);
    this.name = "OrderCollisionError";
    this.code = "order.id_collision";
    this.detail = detail;
  }
}

export class CheckoutError extends Error {
  constructor(message, { code = "checkout", found = null } = {}) {
    super(message);
    this.name = "CheckoutError";
    this.code = code;
    // The payment Square or PayPal holds, { id, amount }, when one
    // moved money that cannot be recorded.
    this.found = found;
  }
}
