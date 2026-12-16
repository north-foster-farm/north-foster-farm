// Checkout on the shared base of resumable jobs (docs/resumable-jobs.md,
// "Checkout", phase 5 of #1044). One record per submission,
// `job/checkout/<key>`, from the order id's reservation to the
// customer's answer: `holder` (the order already recorded, the
// account the balances are held for), `ready` (the pass, the cards,
// the order kept in `placing/<key>`, the balances spent), then `pay`,
// or Venmo's `venmo` at its first stage. A run cut short is settled
// by the next request or by the jobs' sweep, and every answer is the
// one the code before the base gave, byte for byte. lib/checkout.mjs
// takes the payments, and functions/orders.mjs checks the order
// before any of this.

import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import { fieldError } from "../../../assets/scripts/utils/field-errors.mjs";
import { addressHash } from "./address-key.mjs";
import {
  CLOSING, MOVING, changedMessage, giveBackTagged, holdsAny, releaseHolds,
  spendBalances,
} from "./balance-spend.mjs";
import {
  CheckoutError, OrderCollisionError, PAGE_GRACE, alertLapsed, announceNew,
  finishVenmo, nothingDue, payWithCredit, payWithSquare, recordFound,
  startVenmo,
} from "./checkout.mjs";
import {
  LedgerClosing, LedgerMoving, STRANDED_MS, untagCredit,
} from "./credit.mjs";
import { now as businessNow, real } from "./clock.mjs";
import { numberCards } from "./giftcard-cart.mjs";
import { alert, count } from "./health.mjs";
import { json } from "./http.mjs";
import {
  ClaimLost, End, Park, Refuse, Yield, defineJob, readJob, resumeJob,
  runJob,
} from "./job-base.mjs";
import { log } from "./log.mjs";
import { maskEmail, maskText } from "./mask.mjs";
import { PASS_MESSAGES, holdPass, releasePass } from "./passes.mjs";
import * as paypalApi from "./paypal.mjs";
import { CAPTURE_MS } from "./paypal.mjs";
import { PayPalError } from "./paypal-shapes.mjs";
import {
  CHECKOUT_TTL, getCheckout, getOrder, orderForSubmission, submissionKey,
} from "./records.mjs";
import * as squareApi from "./square.mjs";
import { PAYMENT_MS } from "./square.mjs";
import { SquareError } from "./square-shapes.mjs";
import { deployContext } from "./store.mjs";

const { DECLINE_MESSAGES: PAYPAL_DECLINES } = paypalApi;
const { DECLINE_MESSAGES: SQUARE_DECLINES } = squareApi;

// The answer to a request that arrives while another run of the
// submission holds its record: the page's retry finds the outcome.
export const IN_FLIGHT = "We're still taking your payment. Please " +
  "wait a moment.";

// The words for a processor that cannot be reached, also given to a
// request that meets a record parked for the farm.
const UNREACHABLE = "We couldn't reach our payment system. Please try " +
  "again in a moment. A retry never charges you twice.";

// Another submission's record turned up (#253), and the farm has been
// alerted. Not retryable, and no order id: the one at hand is someone
// else's.
export const collided = () => json(502, {
  retryable: false,
  message: "Something went wrong taking your payment.",
});

// How often a waiting request asks again, by the real clock's timer so
// the run it waits on goes on meanwhile.
const WAIT_STEP_MS = 100;

// A lock from before the base (lib/attempts.mjs) that a request still
// waits for: busy, and younger than a request lives.
const LEGACY_LEASE_MS = 12_000;

const legacyKey = (key) => `attempt/${key}`;

// The order a run is placing, with its attempt and method, until it is
// recorded (or swept after CHECKOUT_TTL): what `pay` and the sweep's
// `recall` read, since the record holds no address.
const placingKey = (key) => `placing/${key}`;

// The placing copy holds the customer's details, so it goes the moment
// its job ends, for any reason, before the end is written (round 2 of
// #1078, R2-5).
const dropPlacing = (ctx) => ctx.stores.orders.delete(
  placingKey(ctx.record.key));

// A step's run, or its `before`, whose End takes the placing copy with
// it.
const ending = (run) => async (ctx) => {
  try {
    return await run(ctx);
  } catch (error) {
    if (error instanceof End) await dropPlacing(ctx);
    throw error;
  }
};

// The stage a request's payment names: Venmo's two, or `pay` for every
// other method, and for a Venmo stage the page never sends, which
// `ready` refuses.
export const stageOf = (method, payment) => (method === "venmo"
  && ["create", "capture"].includes(String(payment.stage || ""))
  ? String(payment.stage) : "pay");

// The outside services a run reaches, each defaulting to the real one.
const driversOf = (ctx) => ({
  square: ctx.drivers.square || squareApi,
  paypal: ctx.drivers.paypal || paypalApi,
  fetchImpl: ctx.drivers.fetchImpl || globalThis.fetch,
});

// The lease a payment request needs left when it leaves: its cap, at
// which lib/square.mjs or lib/paypal.mjs aborts it, and 2 s for clocks
// (The fence for a takeover).
const FENCE_MS = Math.max(PAYMENT_MS, CAPTURE_MS) + 2_000;

// Where `pay` stands, kept in memory for its failure (Any other failure
// in `pay`): `before` its payment request left, `out` while it is out
// or its answer unread, `answered` with the payment in hand (`paid`),
// and `earlier` for a run that met `pay` begun by another.
const standing = (ctx) => ({ at: ctx.again ? "earlier" : "before",
  paid: null });

// A payment request leaves only right after the claim is renewed, and
// with more lease left than the request can take: else nothing is
// sent and the run stops, as one that lost its claim does. A request
// that stops so is answered as for an unreachable processor, and never
// runs again: the run that took the record over settles it, and the
// page's retry meets what that run left.
const leaseLeft = (ctx) => ctx.renew().catch((error) => {
  if (error instanceof ClaimLost) return 0;
  throw error;
});

const sendFrom = async (ctx, stand, fenced) => {
  if (fenced && await leaseLeft(ctx) <= FENCE_MS) {
    await answer(ctx, json(503, { retryable: true, orderId: ctx.input.id,
      message: UNREACHABLE }));
    throw new ClaimLost();
  }
  stand.at = "out";
};

// The options lib/checkout.mjs takes, for this run, with the marks of
// where its payment stands when `stand` is given. The tag is the
// record's `createdAt`, which every balance hold it makes carries.
const optionsOf = (ctx, stand = null) => ({
  env: ctx.env || process.env, mail: ctx.mail, now: ctx.now,
  sleep: ctx.input.sleep, deadline: ctx.input.deadline, ...driversOf(ctx),
  tag: ctx.record.createdAt,
  ...(stand ? {
    sending: (fenced) => sendFrom(ctx, stand, fenced),
    answered: (paid) => {
      stand.at = "answered";
      stand.paid = paid;
    },
  } : {}),
});

// The answer handed to the waiting request, the raw Response; a run of
// the jobs has nobody to answer.
const answer = async (ctx, response) => {
  if (ctx.input.answer) ctx.input.answer(await response);
};

// Every hold this record made, back, unless the order is recorded.
const giveBack = (ctx) => (ctx.state?.orderId
  ? giveBackTagged(ctx.stores, ctx.state.holder, {
    id: ctx.state.orderId, tag: ctx.record.createdAt, now: ctx.now,
  }) : 0);

// A kept record met by a later run at a step not yet done: what it
// holds goes back, and it ends, for a request `superseded`, which
// then runs afresh, and for the jobs `unpaid`.
const settle = async (ctx) => {
  await giveBack(ctx);
  throw new End(ctx.runner === "request" ? "superseded" : "unpaid");
};

const settleKept = async (ctx) => {
  if (ctx.resumed) await settle(ctx);
};

// A lock from before the base that names whose ledger held balances
// for the order: those go back when the account is not this request's,
// then the lock goes.
const dropLegacy = async ({ stores, input, state, now }) => {
  const lock = await stores.orders.get(legacyKey(input.key));
  const from = lock && lock.from ? lock.from : null;

  if (from && from !== input.mine) {
    await releaseHolds(stores, from, { id: state.orderId, now });
  }
  await stores.orders.delete(legacyKey(input.key));
  log.info({ event: "order.attempt_adopted", id: state.orderId });
};

// The order already recorded under the id ends the job with its record
// as the answer. Then whose ledger the balances are held on, hashed.
const HOLDER = {
  name: "holder",
  run: ending(async (ctx) => {
    const { stores, input, state } = ctx;
    const recorded = await getOrder(stores, state.orderId);

    if (recorded) {
      if (input.own) await answer(ctx, input.own(recorded));
      await untag(ctx, recorded);
      throw new End("already");
    }
    await settleKept(ctx);
    if (state.legacy) await dropLegacy(ctx);

    return { out: {
      holder: input.mine ? addressHash(input.mine) : null, legacy: false,
    } };
  }),
};

// The refusal a step answers: the words for the page, then the end.
const refuse = async (ctx, reason, response) => {
  await answer(ctx, response);
  throw new Refuse(reason);
};

// The balances come off the ledger before any money moves (security
// review, 6425904452), tagged with the record's `createdAt`. Venmo's
// first stage takes no money, so its spend waits for the capture.
const spend = async (ctx, order) => {
  const { stores, input, state, now } = ctx;

  if (!order.creditFrom || input.stage === "create") return;
  try {
    await spendBalances(stores, order, {
      id: state.orderId, now, tag: ctx.record.createdAt,
    });
  } catch (error) {
    if (error instanceof LedgerClosing) {
      await refuse(ctx, "closing", json(422, { errors: { payment: CLOSING } }));
    }
    if (error instanceof LedgerMoving) {
      await refuse(ctx, "moving", json(422, { errors: { payment: MOVING } }));
    }
    log.warn({
      event: "credit.short", id: state.orderId,
      credit: order.totals.credit || 0, giftCard: order.totals.giftCard || 0,
      error: String(error && error.message),
    });

    const totals = await input.prepared.refresh(order);

    await input.prepared.endCapture();
    await refuse(ctx, "changed", json(422, {
      errors: { total: changedMessage() }, totals,
    }));
  }
};

// What today's checkout refuses after the spend, before any money
// moves; `release` gives the balances back.
const checkMethod = async (ctx, order) => {
  const { method, payment } = ctx.input;
  const covered = nothingDue(order);

  if (covered || method === "credit") {
    if (!covered) {
      await refuse(ctx, "choose", json(422, {
        errors: { payment: "Choose how to pay." },
      }));
    }

    return;
  }
  if (method === "venmo") {
    const stage = String(payment.stage || "");

    if (stage === "capture" && !payment.paypalOrderId) {
      await refuse(ctx, "no-paypal-order", json(422, {
        errors: { payment: "Missing the PayPal order." },
      }));
    }
    if (stage !== "create" && stage !== "capture") {
      await refuse(ctx, "venmo-stage", json(422, { errors: {
        payment: "The Venmo payment didn't come through. Start it again.",
      } }));
    }

    return;
  }
  if (!String(payment.sourceId || "")) {
    await refuse(ctx, "no-card", json(422, {
      errors: { payment: "Enter your card details." },
    }));
  }
};

// The order kept for `pay` and the sweep, logged without its contents.
const keepPlacing = async (ctx, order) => {
  const { stores, input } = ctx;
  const paypalOrderId = input.payment.paypalOrderId
    ? String(input.payment.paypalOrderId) : null;

  await stores.orders.set(placingKey(input.key), {
    at: ctx.clock().toISOString(), attempt: input.attempt,
    method: input.method, order, ...(paypalOrderId ? { paypalOrderId } : {}),
  });
  log.info({ event: "order.placing", id: order.id, attempt: input.attempt });
};

// The request's order prepared, as `ready` does it.
const prepare = async (ctx) => {
  const { stores, input, state, now } = ctx;
  const { pass, waived, lines, draft } = input.prepared;
  const priorHold = input.mine
    ? await holdsAny(stores, input.mine, state.orderId) : 0;

  // Held by a swap (#301): another submission that took the pass in
  // the meantime wins, and this one is refused like any spent code.
  if (waived && !pass.standing
    && !(await holdPass(stores, pass, input.key, now))) {
    await refuse(ctx, "pass-held", json(422, {
      errors: { pass: PASS_MESSAGES.held },
    }));
  }

  // Each gift card line takes its number now (#1029, step 4), so
  // Square's line can name it: the same number on every attempt.
  const order = await draft(await numberCards(stores, lines, {
    key: input.key, now,
  }), priorHold);

  await keepPlacing(ctx, order);
  await spend(ctx, order);
  await checkMethod(ctx, order);
};

// Today's work between the lock and the money, in today's order: the
// pass held, the cards numbered, the order kept, the balances spent,
// the method checked. A run with no request (the jobs') has no order
// to place, and a rescue's order is its Venmo checkout's.
const READY = {
  name: "ready",
  run: ending(async (ctx) => {
    await settleKept(ctx);
    if (ctx.input.rescue) return {};
    if (!ctx.input.prepared) throw new End("unpaid");
    await prepare(ctx);

    return {};
  }),
};

// The order this run pays for: the one `ready` kept, or a Venmo
// checkout's (a rescue, or a capture whose placing is gone).
const placedOf = async (ctx) => {
  const { stores, input } = ctx;
  const placed = await stores.orders.get(placingKey(input.key));

  if (placed) return placed;

  const paypalOrderId = input.payment?.paypalOrderId || null;
  const checkout = await getCheckout(stores, input.key, paypalOrderId);

  if (!checkout) {
    throw new Error(`No order is placing for submission ${input.key}.`);
  }

  return { order: checkout.order, attempt: checkout.attempt || 1,
    method: "venmo", paypalOrderId: checkout.paypalOrderId };
};

// A request, or a rescue of an approved Venmo payment: a run that may
// pay. The jobs' sweep and the farm's resume only look.
const mayPay = (input) => Boolean(input.prepared || input.early
  || input.rescue);

// The request asks what the record was made for (its terms).
const sameTerms = (ctx) => ctx.record.terms.attempt === ctx.input.attempt
  && ctx.record.terms.stage === ctx.input.stage;

// A record a late retry passed goes on paying under the same keys, as
// today's retry of that attempt would.
const retriesLate = (ctx) => Boolean(ctx.record.latePassed)
  && mayPay(ctx.input) && sameTerms(ctx);

// A payment Square or PayPal holds for the order, `paid` { id, amount },
// that this run cannot record: the holds stay for it, the record is
// kept, and the farm is told with the order, the payment and its amount
// (round 2 of #1078, R2-3).
const unrecorded = (order, paid) => new Park("unrecorded", {
  id: order.id, payment: (paid && paid.id) || null,
  amount: paid && Number.isFinite(paid.amount) ? dollars(paid.amount)
    : null,
});

// A found payment's record made by `record()`, or, when that fails and
// no record stands, the park for the farm. A payment found that cannot
// match the order parks at once, answered with today's words. Any
// other failure is the page's to retry, and parks a run of the jobs or
// the farm's. A request that passed the park answers criterion 38's
// 502 and parks it again (criterion 43).
const recordOr = async (ctx, order, paid, record) => {
  try {
    return await record();
  } catch (error) {
    const saved = await getOrder(ctx.stores, order.id).catch(() => null);

    if (saved) return saved;
    if (error instanceof CheckoutError) {
      await answer(ctx, json(409, { errors: { payment: error.message },
        code: error.code }));
    } else if (ctx.runner === "request") {
      if (!ctx.passed) throw error;
      await answer(ctx, failedAnswer(ctx, error, order, false));
    }
    throw unrecorded(order, paid);
  }
};

// Whether PayPal shows the Venmo payment captured: then it is recorded
// as finishVenmo records a capture already made. -> the record, or null.
const lookVenmo = async (ctx, placed) => {
  const options = optionsOf(ctx);
  const paypalOrderId = placed.paypalOrderId;
  let seen;

  if (!paypalOrderId) return null;
  try {
    seen = await options.paypal.getOrder(paypalOrderId, {
      env: options.env, fetchImpl: options.fetchImpl, now: options.now,
      deadline: options.deadline,
    });
  } catch (error) {
    // PayPal forgets an order nobody approved: nothing was paid.
    if (error && error.status === 404) return null;
    throw error;
  }
  if (seen.status !== "COMPLETED") return null;

  const capture = seen.capture || {};

  return recordOr(ctx, placed.order, {
    id: capture.paypalCaptureId, amount: capture.amount,
  }, () => finishVenmo(ctx.stores, placed.order, {
    key: ctx.input.key, attempt: placed.attempt, paypalOrderId,
    captured: true,
  }, options));
};

// What Square or PayPal hold for the order, before anything is sent
// again: a payment found is recorded, and nothing is charged. A
// covered order moved no money, so there is nothing to find. A payment
// found for a request under other terms is the request's to record
// against its own order, on this record, which never ends meanwhile
// (R3-3): a request not yet checked yields to its full run, and the
// full run is answered `{ elsewhere }` (`payElsewhere`). A run that
// passed an `unrecorded` park records it against the order the park
// kept, the one paid for (criterion 43). -> the record, `{ elsewhere:
// paid }`, or null.
const look = async (ctx, placed) => {
  if (placed.method === "venmo") return lookVenmo(ctx, placed);
  if (nothingDue(placed.order) || placed.method === "credit") return null;

  const options = optionsOf(ctx);
  const found = await options.square.findPaid(placed.order, {
    env: options.env, fetchImpl: options.fetchImpl,
    deadline: options.deadline, now: options.now,
  });

  if (!found) return null;
  const paid = { id: found.squarePaymentId, amount: found.amount };

  if (!sameTerms(ctx) && !ctx.passed) {
    if (!ctx.input.prepared) throw new Yield();

    return { elsewhere: paid };
  }

  return recordOr(ctx, placed.order, paid, () => recordFound(ctx.stores,
    placed.order, found, placed.method, options));
};

// A full request under other terms, a payment found for the record's
// order: the request's order is prepared in its place, as `ready`
// does, and paid under the request's keys, whose look finds the
// payment against it (payWithSquare). The payment is in, so what
// `prepare` refuses parks `unrecorded`, the holds kept. -> the
// order now placing.
const payElsewhere = async (ctx, paid) => {
  try {
    await prepare(ctx);
  } catch (error) {
    if (error instanceof Refuse) {
      throw unrecorded({ id: ctx.state.orderId }, paid);
    }
    throw error;
  }

  return placedOf(ctx);
};

// The payment, as today's request takes it, under the request's keys,
// its stand marked on `stand`.
const charge = (ctx, placed, stand) => {
  const { stores, input } = ctx;
  const options = optionsOf(ctx, stand);
  const { order } = placed;
  const { key, attempt, payment = {} } = input;

  if (nothingDue(order) || placed.method === "credit") {
    return payWithCredit(stores, order, { key, attempt }, options);
  }
  if (placed.method === "venmo") {
    return finishVenmo(stores, order, {
      key, attempt, paypalOrderId: String(payment.paypalOrderId
        || placed.paypalOrderId),
      restart: payment.restart === true,
      captured: input.rescue ? input.rescue.captured === true : false,
    }, { ...options, rescue: Boolean(input.rescue) });
  }

  return payWithSquare(stores, order, {
    key, attempt, method: placed.method, sourceId: String(payment.sourceId),
    verificationToken: payment.verificationToken
      ? String(payment.verificationToken) : undefined,
  }, options);
};

// A recorded order's holds without their tags: spent, they carry none
// (The tags are dropped once the order is recorded).
const untag = async (ctx, saved) => {
  if (saved.creditFrom) {
    await untagCredit(ctx.stores, saved.creditFrom, saved.id);
  }
};

// A paid order recorded by a run of the jobs gets today's late
// confirmation, and the farm hears of a pickup time dropped since.
const lateNotice = async (ctx, saved) => {
  const options = optionsOf(ctx);

  await announceNew(ctx.stores, saved, {
    env: options.env, mail: ctx.mail, now: ctx.now, runner: "jobs",
    clock: ctx.clock,
  });
  await alertLapsed(ctx.stores, saved, options);
};

// The order recorded: its placing goes, best effort (the jobs sweep a
// leftover), and the answer is today's for a paid order.
// Then its holds' tags go, so its ledger lines keep today's shape. A
// failure there is the job's to try again once the customer has the
// answer: the next run finds the order recorded, and `already` clears
// what a cut left (`untag`).
const finished = async (ctx, saved) => {
  const { stores, input } = ctx;

  await stores.orders.delete(placingKey(input.key)).catch((error) =>
    log.warn({ event: "order.placing_left", id: saved.id,
      error: String(error && error.message) }));
  if (input.paid) await answer(ctx, input.paid(saved));
  else if (!input.rescue) await lateNotice(ctx, saved);
  await untag(ctx, saved).catch((error) => {
    log.warn({ event: "credit.tag_left", id: saved.id,
      error: maskText(error && error.message) });
    throw Object.assign(new Error("The recorded order's holds keep " +
      "their tags."), { tagsLeft: true });
  });

  return {};
};

// A failure a processor, or our own module for it, called final: no
// money moved for good. A store's error says nothing either way, so
// it stays a transient failure the look settles.
const processorError = (error) => error instanceof SquareError
  || error instanceof PayPalError || error.retryable === false;

// The page's words for a failure the processor or our own code gave,
// and the farm's alert, as today's request answers one.
const failedAnswer = async (ctx, error, order,
  retryable = !!(error && error.retryable)) => {
  const env = optionsOf(ctx).env;
  const method = ctx.input.method;

  log.error({
    event: "order.failed", retryable, error: String(error && error.message),
    detail: error && error.detail, order,
  });
  await alert(ctx.stores, "order.create_failed", {
    id: order.id, retryable, method: order.fulfilment.method,
    payment: method, total: order.totals.total,
    error: String(error && error.message),
    detail: error && error.detail ? JSON.stringify(error.detail).slice(0, 500)
      : null,
  }, { env, mail: ctx.mail, now: ctx.now });

  // Outside production the answer carries the processor's own error,
  // so a sandbox failure can be read from the response.
  const sandbox = env.SQUARE_ENV !== "production"
    && deployContext(env) !== "production";

  return json(retryable ? 503 : 502, {
    retryable,
    orderId: order.id,
    message: retryable ? UNREACHABLE
      : "Something went wrong taking your payment.",
    detail: sandbox
      ? { error: String(error.message), processor: error.detail }
      : undefined,
  });
};

// A decline certainly took no money, so the pass goes back on offer
// now (QA, #182) and the balances go back.
const declined = async (ctx, error, order) => {
  const code = (error && error.code) || null;
  const { input } = ctx;
  const pass = input.prepared ? input.prepared.pass : null;

  log.info({
    event: "payment.declined", id: order.id, method: input.method, code,
    attempt: input.attempt,
    ...(input.payment && input.payment.restart === true
      ? { restart: true } : {}),
  });
  await count(ctx.stores, "declined", ctx.now);
  if (order.pass && pass && !pass.standing) {
    await releasePass(ctx.stores, order.pass, input.key).catch((e) =>
      log.warn({ event: "pass.release_failed", id: order.id,
        error: String(e.message) }));
  }
  await giveBack(ctx);
  await answer(ctx, json(402, {
    declined: true,
    code,
    message: SQUARE_DECLINES[code] || PAYPAL_DECLINES[code]
      || "The payment didn't go through. Try another way to pay.",
  }));
  throw new End("declined");
};

// The site's own failure in `pay`, by where it stood (Any other failure
// in `pay`, criteria 37 to 39). Before the request left no money moved:
// the holds go back and the record ends `failed`. With the payment in
// hand, taken or found (criterion 42), the money moved: the holds and
// the record stay for the page's retry or the sweep, which record it,
// and a run of the jobs or the farm parks `unrecorded`. While the
// request was out the
// run looks at once: a payment found is recorded, and with none found,
// or no look, the holds and record stay for the same keys' retry. A
// run that met `pay` begun by another keeps them, as a retryable
// failure does.
const ownFailure = async (ctx, error, placed, stand) => {
  const { order } = placed;

  if (stand.at === "before") {
    await giveBack(ctx);
    await answer(ctx, failedAnswer(ctx, error, order, false));
    throw new End("failed");
  }
  if (stand.at === "out") {
    const found = await look(ctx, placed).catch((e) => {
      if (e instanceof Park || e instanceof End) throw e;

      return null;
    });

    if (found) return finished(ctx, found);
    await answer(ctx, failedAnswer(ctx, error, order, true));
    throw error;
  }
  if (stand.at === "answered" && ctx.runner !== "request") {
    throw unrecorded(order, stand.paid);
  }
  await answer(ctx, failedAnswer(ctx, error, order,
    stand.at === "earlier" && !!error.retryable));
  throw error;
};

// How a payment's failure ends the run, as today's request answered
// it. What certainly took no money gives the balances back; a
// processor's retryable failure, or any failure of our own after the
// money may have moved, keeps them and the record for the next run.
const failed = async (ctx, error, placed, stand = standing(ctx)) => {
  const { order } = placed;

  if (error instanceof End || error instanceof Refuse
    || error instanceof Park || error instanceof ClaimLost
    || error instanceof Yield || error?.tagsLeft) throw error;
  if (error && error.declined) await declined(ctx, error, order);
  // Money moved that cannot be recorded against this order: today's
  // words, and the farm's park, with the holds kept.
  if (error instanceof CheckoutError && error.found) {
    await answer(ctx, json(409, { errors: { payment: error.message },
      code: error.code }));
    throw unrecorded(order, error.found);
  }
  if (error instanceof CheckoutError) {
    await giveBack(ctx);
    await answer(ctx, json(409, { errors: { payment: error.message },
      code: (error && error.code) || null }));
    throw new End("checkout");
  }
  if (error instanceof OrderCollisionError) {
    await answer(ctx, collided());
    throw new End("collided");
  }
  // Square refused the address our own rule passed (#678), before the
  // charge: the customer's to correct.
  if (error && error.emailRefused) {
    log.info({ event: "order.email_refused", id: order.id,
      attempt: ctx.input.attempt });
    await giveBack(ctx);
    await answer(ctx, json(422, { errors: {
      "customer.email": fieldError("email", order.customer.email),
    } }));
    throw new End("email");
  }

  if (!processorError(error)) return ownFailure(ctx, error, placed, stand);

  const response = failedAnswer(ctx, error, order);

  if (!error.retryable) {
    await giveBack(ctx);
    await answer(ctx, response);
    throw new End("failed");
  }
  await answer(ctx, response);
  throw error;
};

// A run that passed an `unrecorded` park and found no payment for its
// order: the park stands, its holds kept, until the farm records the
// payment or drops the job after a refund (criterion 45). A request
// answers criterion 38's 502.
// The park keeps the payment it named: a pass that finds nothing
// knows no more of it than the park did, and `jobs drop` reads it.
const notFound = async (ctx, placed) => {
  const named = ctx.passedPark?.detail || {};

  await answer(ctx, failedAnswer(ctx, new Error("The payment an " +
    "unrecorded park names was not found."), placed.order, false));
  throw new Park("unrecorded", { id: placed.order.id,
    payment: named.payment ?? null, amount: named.amount ?? null });
};

// The money step. A run that meets it started before, or one with no
// payment to make (the sweep, the farm's resume), first looks, and
// what it finds is recorded with nothing charged. Found nothing, a
// request runs afresh and the jobs end the checkout unpaid, the holds
// given back, unless a late retry carries it on.
const pay = async (ctx) => {
  const recorded = ctx.again ? await getOrder(ctx.stores, ctx.state.orderId)
    : null;

  if (recorded) {
    if (ctx.input.own) await answer(ctx, ctx.input.own(recorded));
    await untag(ctx, recorded);
    throw new End("already");
  }

  let placed = await placedOf(ctx);
  const stand = standing(ctx);

  try {
    if (ctx.again || !mayPay(ctx.input)) {
      const found = await look(ctx, placed);

      if (found?.elsewhere) placed = await payElsewhere(ctx, found.elsewhere);
      else if (found) return await finished(ctx, found);
      else if (ctx.passedFrom === "unrecorded") await notFound(ctx, placed);
      else if (!retriesLate(ctx)) await settle(ctx);
    }

    return await finished(ctx, await charge(ctx, placed, stand));
  } catch (error) {
    return failed(ctx, error, placed, stand);
  }
};

const PAY = {
  name: "pay", money: true, before: ending(settleKept), run: ending(pay),
};

// Venmo's first stage: the PayPal order the button will pay, or the
// record of an earlier attempt PayPal shows paid, whose capture is
// money moved (criterion 42). Nothing is spent.
const VENMO = {
  name: "venmo",
  outside: true,
  before: ending(settleKept),
  run: ending(async (ctx) => {
    const { stores, input } = ctx;
    const placed = await placedOf(ctx);
    const stand = standing(ctx);

    try {
      const started = await startVenmo(stores, placed.order, {
        key: input.key, attempt: input.attempt,
      }, optionsOf(ctx, stand));

      if (started.paid) return await finished(ctx, started.paid);
      await stores.orders.delete(placingKey(input.key));
      await answer(ctx, json(200, {
        orderId: placed.order.id, paypalOrderId: started.paypalOrderId,
      }));

      return {};
    } catch (error) {
      return failed(ctx, error, placed, stand);
    }
  }),
};

const planOf = (input) => ({
  attempt: input.attempt, stage: input.stage, via: input.method || null,
  orderId: input.id,
});

// The input rebuilt for the sweep and the farm's resume, with no
// payment and no session: the submission's reserved id, its terms.
const recall = async (stores, record) => {
  const reserved = await stores.orders.get(submissionKey(record.key));
  const id = (record.state && record.state.orderId)
    || (reserved && reserved.id) || null;

  if (!id) return null;

  const placed = await stores.orders.get(placingKey(record.key));

  return {
    key: record.key, id, attempt: record.terms.attempt,
    stage: record.terms.stage, mine: null,
    method: (record.state && record.state.via) || (placed && placed.method)
      || null,
    payment: placed && placed.paypalOrderId
      ? { paypalOrderId: placed.paypalOrderId } : null,
  };
};

// A lock from before the base, taken on: whose ledger it named, hashed,
// for `holder` to put right, and the plan `start` would make.
const adopt = async (ctx) => {
  const lock = await ctx.stores.orders.get(legacyKey(ctx.input.key));

  if (!lock) return null;

  return { out: {
    ...planOf(ctx.input), legacy: true,
    holder: lock.from ? addressHash(lock.from) : null,
  } };
};

// What every park's alert names (property 34, criterion 41): the order
// id, its total and the part paid from the account, in dollars as the
// farm's order notice writes them, the payment when a record of the
// order names one (an `unrecorded` park's own detail names the one its
// run found, and its amount), and the account's address masked.
// Read from the placing copy, or a Venmo checkout's order.
const facts = async (stores, record) => {
  const placed = await stores.orders.get(placingKey(record.key))
    || await getCheckout(stores, record.key);
  const order = (placed && placed.order) || {};
  const id = record.state?.orderId ?? order.id ?? null;
  const paid = (id && (await getOrder(stores, id))?.payment) || {};
  const totals = order.totals || {};
  const account = order.creditFrom || order.customer?.email || null;

  return {
    order: id,
    total: Number.isFinite(totals.total) ? dollars(totals.total) : null,
    balance: dollars((totals.credit || 0) + (totals.giftCard || 0)),
    payment: paid.squarePaymentId || paid.paypalCaptureId || null,
    account: account ? maskEmail(account) : null,
  };
};

// What `jobs drop checkout <key>` says for a park holding a payment,
// before it asks and once dropped (criterion 44, drafts for James,
// 2026-12-16). Any other record keeps today's words. -> the words, or
// null.
const dropWords = (record) => {
  const held = record.parked?.reason === "unrecorded"
    ? record.parked.detail : null;

  if (!held || !held.payment || !held.amount) return null;

  const payment = `${held.payment} of ${held.amount}`;

  return {
    before: `This checkout holds the customer's payment ${payment}. ` +
      "Dropping it leaves that payment taken with no order until you " +
      "refund it in Square or PayPal, and the held store credit and gift " +
      "card money go back to the account on the next jobs run.",
    after: `Dropped the checkout job ${record.key}. The payment ${
      payment} stays taken until you refund it in Square or PayPal. The ` +
      "held balance goes back to the account on the next jobs run.",
  };
};

export const CHECKOUT = defineJob({
  name: "checkout",
  key: (input) => input.key,
  terms: (input) => ({ attempt: input.attempt, stage: input.stage }),
  // Any attempt or stage of the submission carries on its record, and
  // settles one that was kept.
  matches: () => true,
  adopt,
  start: async (ctx) => ({ out: planOf(ctx.input) }),
  steps: (state) => [HOLDER, READY, state.stage === "create" ? VENMO : PAY],
  recall,
  release: async (ctx) => {
    await giveBack(ctx);
    await dropPlacing(ctx);
  },
  abandon: { after: STRANDED_MS, run: async (ctx) => {
    await giveBack(ctx);
    await dropPlacing(ctx);
  } },
  parks: ["unrecorded"],
  facts,
  dropWords,
  tries: 96,
  lateRetry: true,
  recallAfter: PAGE_GRACE,
});

// Whether a lock from before the base is still held by a request.
const legacyBusy = async (stores, key) => {
  const lock = await stores.orders.get(legacyKey(key));

  return Boolean(lock && lock.busy === true
    && Date.now() - Date.parse(lock.at) < LEGACY_LEASE_MS);
};

const pause = () => new Promise((resolve) => {
  setTimeout(resolve, WAIT_STEP_MS);
});

// A run's own failure, before any step: the store could not be read.
const runFailed = (result) => {
  throw new Error(`Checkout could not run: ${result.error}`);
};

// One request of a submission, run on its job inside today's wait:
// while another run holds the record it asks again every 100 ms by
// the real timer until `until` (ms since the epoch), and a run that
// ended with nobody answered (a kept record settled) runs again at
// once. `input.own(record)` and `input.paid(record)` give today's
// answers for a recorded order. With `input.early` (a kept record's
// `pay` or park met before the request is checked, `settlesFirst`) a run
// that would start afresh is left to the caller, and so is a park when
// `input.recorded` (the order is). A park `unrecorded` is passed once,
// as the farm's resume passes it, to record the payment it names
// (criterion 43). -> the Response, or null for that.
export const placeByJob = async (stores, input, { until, opts }) => {
  let response = null;
  let resume = false;
  const run = { ...input, answer: (r) => {
    response = response || r;
  } };

  for (let tries = 0; ; tries += 1) {
    const prior = tries ? await orderForSubmission(stores, input.key) : null;

    if (prior) return input.own(prior);

    const result = await legacyBusy(stores, input.key) ? { status: "busy" }
      : await runJob(stores, CHECKOUT, run, { ...opts, resume });

    if (response) return response;
    if (input.early && (["done", "ended", "yielded"].includes(result.status)
      || (input.recorded && result.status === "parked"))) return null;
    if (result.status === "parked" && result.reason === "unrecorded"
      && !resume) {
      resume = true;
      continue;
    }
    if (result.status === "parked") {
      log.warn({ event: "order.parked", id: input.id, reason: result.reason });

      return json(503, { retryable: true, orderId: input.id,
        message: UNREACHABLE });
    }
    if (result.status === "failed") runFailed(result);
    if (Date.now() + WAIT_STEP_MS >= until) {
      log.info({ event: "order.in_flight", id: input.id,
        attempt: input.attempt });

      return json(503, { retryable: true, message: IN_FLIGHT });
    }
    if (result.status === "busy") await pause();
  }
};

// The order id of a submission whose job has not ended and has started
// its `pay` or is parked: money may have moved, or the farm has the
// record, so the request meets it before anything else, as a paid
// submission is answered whatever changed since. -> the id, or null.
export const settlesFirst = async (stores, key) => {
  const record = await readJob(stores, CHECKOUT.name, key);
  const first = record && (record.steps?.pay?.startedAt || record.parked);

  return first && record.state?.orderId ? record.state.orderId : null;
};

// The order id of a submission whose job is kept, not ended. -> the
// id, or null.
export const keptJob = async (stores, key) => {
  const record = await readJob(stores, CHECKOUT.name, key);

  return record && record.state?.orderId ? record.state.orderId : null;
};

// The orders whose checkout is parked `unrecorded`: Square or PayPal
// hold a payment for each, so the stranded-credit sweep keeps their
// holds until the farm records the order or drops the job. -> the ids
export const heldForPayment = async (stores) => {
  const ids = new Set();

  for (const { key } of await stores.jobs.list(`job/${CHECKOUT.name}/`)) {
    const record = await stores.jobs.get(key);

    if (record && !record.end && record.parked?.reason === "unrecorded"
      && record.state?.orderId) ids.add(record.state.orderId);
  }

  return ids;
};

// The orders whose checkout, parked `unrecorded`, the farm dropped: the
// stranded-credit sweep gives their holds back at once, not a day on
// (criterion 45). A drop's end mark stands an hour before the sweep
// clears it, and the jobs run this before they clear any. -> the ids
// Each dropped checkout whose order was recorded loses its holds' tags,
// as its own run would have taken them off once the order was written:
// a run cut after that write and before the untag, then dropped by the
// farm, leaves no tag on the ledger (QA, round 5). Idempotent, so every
// jobs run while the end mark stands may do it.
export const untagDropped = async (stores) => {
  for (const { key } of await stores.jobs.list(`job/${CHECKOUT.name}/`)) {
    const record = await stores.jobs.get(key);
    const id = record?.end?.status === "dropped" && record.state?.orderId;
    const order = id ? await getOrder(stores, id) : null;

    if (order?.creditFrom) await untagCredit(stores, order.creditFrom, id);
  }
};

export const freedByDrop = async (stores) => {
  const ids = new Set();

  for (const { key } of await stores.jobs.list(`job/${CHECKOUT.name}/`)) {
    const record = await stores.jobs.get(key);

    if (record && record.end?.status === "dropped"
      && record.parked?.reason === "unrecorded" && record.state?.orderId) {
      ids.add(record.state.orderId);
    }
  }

  return ids;
};

// Each checkout parked `unrecorded` passed once by the jobs, as the
// farm's resume passes it: its payment recorded, or parked again with
// no second alert (criterion 43). A run that fails is the next one's.
export const passUnrecorded = async (stores, opts) => {
  for (const { key } of await stores.jobs.list(`job/${CHECKOUT.name}/`)) {
    const record = await stores.jobs.get(key);

    if (record && !record.end && record.parked?.reason === "unrecorded") {
      await resumeJob(stores, CHECKOUT, record, { ...opts, runner: "jobs" })
        .catch((error) => log.warn({ event: "order.unrecorded_failed",
          key: record.key, error: maskText(error && error.message) }));
    }
  }
};

// Only the drivers given, so a run's defaults stand for the rest.
const given = (drivers) => Object.fromEntries(Object.entries(drivers)
  .filter(([, driver]) => Boolean(driver)));

// A Venmo checkout the customer approved and never came back to,
// captured and recorded by the jobs through its submission's job
// (lib/checkout.mjs rescueCheckout). A kept record is settled first.
// -> the record, or null.
export const rescueByJob = async (stores, checkout, { captured, now }, {
  paypal, square, fetchImpl, env, mail, sleep, clock, by = "site",
} = {}) => {
  const id = checkout.order.id;
  const input = {
    key: checkout.key, id, attempt: checkout.attempt || 1, stage: "capture",
    method: "venmo", mine: checkout.order.creditFrom || null,
    payment: { paypalOrderId: checkout.paypalOrderId }, rescue: { captured },
    sleep,
  };
  const opts = {
    runner: "jobs", by, env, mail, now: () => now || businessNow(),
    ...(clock ? { clock } : {}),
    drivers: given({ square, paypal, fetchImpl }),
  };

  for (let i = 0; i < 2; i += 1) {
    const result = await runJob(stores, CHECKOUT, input, opts);

    if (result.status === "done") return getOrder(stores, id);
    if (result.status === "failed") throw new Error(result.error);
    if (result.status !== "ended" || result.reason === "already") {
      return result.reason === "already" ? getOrder(stores, id) : null;
    }
    if (!["superseded", "unpaid"].includes(result.reason)) return null;
  }

  return null;
};

// For the jobs: every lock from before the base older than
// `olderThan`, deleted (what one named went back with the stranded
// holds, lib/credit.mjs), and every `placing/` record older than
// CHECKOUT_TTL by the real clock whose job has ended: a parked or kept
// record's `pay` still needs its order. -> the keys deleted.
export const attemptsSwept = async (stores, {
  now, realNow = new Date(), olderThan,
}) => {
  const cutoff = real(now).getTime() - olderThan;
  const stale = realNow.getTime() - CHECKOUT_TTL;
  const gone = [];
  const old = (value, before) => !value || Date.parse(value.at) < before;
  const open = async (key) => key.startsWith("placing/")
    && Boolean(await readJob(stores, CHECKOUT.name,
      key.slice("placing/".length)));

  for (const [prefix, before] of [["attempt/", cutoff], ["placing/", stale]]) {
    for (const { key } of await stores.orders.list(prefix)) {
      if (old(await stores.orders.get(key), before) && !await open(key)) {
        await stores.orders.delete(key);
        gone.push(key);
      }
    }
  }

  return gone;
};
