// POST /api/orders: validate, recompute every figure, revalidate the
// date, then take the payment and record the order (lib/checkout.mjs).
// Nothing is recorded until the money is in.
//
// The body is the order plus `payment`:
//   { method: "card" | "applepay" | "googlepay" | "cashapp",
//     sourceId, verificationToken? }           one request, paid
//   { method: "venmo", stage: "create" }       -> { paypalOrderId }
//   { method: "venmo", stage: "capture", paypalOrderId }   paid
// and `attempt`, counted up by the page after a decline so the next
// try gets fresh idempotency keys.
//
// Responses the client acts on:
//   200 paid (or, for Venmo's first stage, the PayPal order)
//   402 declined: { declined, code, message }, try another way
//   409 stale date, with a fresh list
//   422 validation errors, or a total that no longer matches
//   503 transient failure, safe to retry     502 permanent
//   429 too many tries from one address      204 dropped (honeypot)

import catalog from "../../data/catalog.json" with { type: "json" };
import terms from "./lib/terms.mjs";
import discountCodes from "../../data/discount-codes.json" with {
  type: "json",
};
import { indexCatalog } from "../../assets/scripts/order/lib/catalog.mjs";
import { perkEffects } from "../../assets/scripts/order/lib/perks.mjs";
import { lockOn } from "../../assets/scripts/order/lib/totals.mjs";
import { validateOrder } from "../../assets/scripts/order/lib/validate.mjs";
import { today } from "../../assets/scripts/order/lib/zoned.mjs";
import { saveCart } from "./lib/account.mjs";
import { sameSite, sessionFrom } from "./lib/auth.mjs";
import { currentAddress, deletingAt } from "./lib/closed-address.mjs";
import { METHODS, announceNew, ownRecord } from "./lib/checkout.mjs";
import {
  collided, keptJob, placeByJob, settlesFirst, stageOf,
} from "./lib/checkout-job.mjs";
import { now as clock, real } from "./lib/clock.mjs";
import {
  CLOSING, MOVING, NO_SESSION, PLENTY, answerPayment, available, balanceMoved,
  endVenmoCheckout, readUse, wantsBalance,
} from "./lib/balance-spend.mjs";
import { heldOf } from "./lib/giftcard-cart.mjs";
import { CAPS as GIFT_CAPS } from "./lib/giftcard-records.mjs";
import { json, ORDER_BUDGET_MS, readJson } from "./lib/http.mjs";
import { alert } from "./lib/health.mjs";
import { log } from "./lib/log.mjs";
import { withLog } from "./lib/with-log.mjs";
import { sendMail } from "./lib/mail.mjs";
import { gate } from "./lib/maintenance.mjs";
import {
  INVALID_CODE, NOT_MEMBER, buyingGroupOf, findGroupByCode, groupCodeOf,
  hostsGroup, memberTerms, roundFor, roundGroupOf,
} from "./lib/groups.mjs";
import {
  PASS_MESSAGES, getPass, passCodeOf, passProblem, waivesFee,
} from "./lib/passes.mjs";
import { PAYMENTS_OFF, paymentsOff } from "./lib/payments.mjs";
import { perkTypes } from "./lib/perks.mjs";
import { ID_LENGTH, orderId } from "./lib/order-id.mjs";
import { pickupSchedule } from "./lib/pickups.mjs";
import {
  orderForSubmission, paymentsOf, reserveOrderId, submissionKey,
} from "./lib/records.mjs";
import { receiptLink } from "./lib/square.mjs";
import { checkLines } from "./lib/stock.mjs";
import { scopeOf } from "./lib/stock-pins.mjs";
import { limitExempt } from "./lib/limit-exempt.mjs";
import { stores as defaultStores } from "./lib/store.mjs";

const index = indexCatalog(catalog);

const KEY = /^[A-Za-z0-9-]{16,64}$/;
const MAX_ATTEMPT = 50;
// What an attempt that waited for another keeps of its budget for its
// own calls to the processors.
const PAY_BUDGET_MS = 5_000;

// Per-instance, best effort. Enough to blunt a runaway script.
const RATE = { windowMs: 10 * 60_000, max: 12 };
const hits = new Map();

const rateLimited = (ip, now) => {
  if (!ip) return false;

  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE.windowMs);

  recent.push(now);
  hits.set(ip, recent);

  return recent.length > RATE.max;
};

// An order's id, drawn in lib/order-id.mjs since #968 so the libraries
// need not import this function. Re-exported for the tests and older
// importers.
export { ID_LENGTH, orderId };

// What the page shows once the order is paid: the payment just taken,
// the money when there is any (balance-spend.mjs answerPayment). Only
// ever this submission's own record (checked by `own` first). Each
// card line held by its inbox's count (`held`, its numbers) is marked
// so, for the page to say the farm sends it. `typed`, when given, is
// the address the customer typed for a closed one (lib/closed-
// address.mjs), which the page names in place of the new one.
const paidResponse = (order, held = new Set(), typed = null) => {
  const p = answerPayment(paymentsOf(order));

  return json(200, {
    orderId: order.id,
    status: order.status,
    totals: order.totals,
    fulfilment: order.fulfilment,
    lines: order.lines.map((l) => (held.has(l.card) ? { ...l, held: true }
      : l)),
    customer: {
      firstName: order.customer.firstName || "",
      name: order.customer.name,
      email: typed ?? order.customer.email,
    },
    payment: {
      via: p.via,
      method: p.method,
      brand: p.brand || null,
      last4: p.last4 || null,
      wallet: p.wallet || null,
      receiptUrl: receiptLink(p.receiptUrl),
    },
  });
};

// A signed-in customer's paid cart is cleared on the account too
// (#149, #521), as the page clears it there a moment after. A tab
// closed in that moment left the paid cart on the account, and the
// next sign-in brought it back, under any ?add= on top. Saved at the
// real time, as a device's copy is, so a clock moved ahead (staging)
// never outdates the carts saved after. A failure never fails a paid
// order: the page still clears it.
const clearCart = async (stores, session, now) => {
  if (!session) return;

  try {
    await saveCart(stores, { email: session.email }, {
      payload: null, savedAt: real(now).getTime(),
    }, { now });
  } catch (error) {
    log.warn({
      event: "order.cart-clear-failed", error: String(error.message),
    });
  }
};

// Today's answer for an order the site cannot take just now.
const NEUTRAL = () => json(503, {
  retryable: true,
  message: "We couldn't reach our payment system. Nothing was " +
    "charged. Please try again in a moment.",
});

// An order naming a closed address is recorded for the new one as its
// customer (lib/closed-address.mjs). Its card lines keep what the buyer
// typed, and each card goes to its recipient's current address
// (lib/giftcard-cart.mjs). Its Farm News box subscribes no one, since
// whoever typed the closed address has not proved the new inbox (#1044
// criterion 34). -> the address typed, for the answer
const readdress = async (stores, payload) => {
  const typed = payload.customer && typeof payload.customer.email
    === "string" ? payload.customer.email : null;

  if (typed !== null) {
    payload.customer.email = await currentAddress(stores, typed);
    if (payload.customer.email !== typed) payload.customer.marketing = false;
  }

  return typed;
};

// The order's customer, with the address typed (`typed`) when it was a
// closed one recorded for the new address: every email about the order
// goes to it and names only it (lib/payments.mjs sendForOrder). -> the
// fields to spread, or none
const typedOf = (customer, typed) => (typed !== null
  && String(typed).trim().toLowerCase() !== customer.email
  ? { customer: { ...customer, typed } } : {});

// Places one attempt of a submission.
const place = async (req, {
  stores = defaultStores(),
  mail = sendMail,
  env = process.env,
  now = clock(),
  ip = "",
  square,
  paypal,
  fetchImpl,
  sleep,
  newId = orderId,
  // The request ends here, well inside Netlify's 10 s: every call to
  // a processor shares it (lib/http.mjs).
  deadline = Date.now() + ORDER_BUDGET_MS,
  // Where the emails of a paid order are sent from, once the record is
  // written: the platform's waitUntil for the real function, so they go
  // after the answer; here they are awaited, which tests rely on.
  after = (work) => work,
} = {}) => {
  const payload = await readJson(req);

  if (!payload || typeof payload !== "object") {
    return json(400, { errors: { body: "Expected a JSON body." } });
  }
  if (payload.website) return new Response(null, { status: 204 });

  // A preview takes no payment, so it takes no order: say so, rather
  // than failing on the first missing key (a 502 and an alert).
  if (paymentsOff(env)) {
    return json(403, {
      paymentsOff: true, message: PAYMENTS_OFF, error: PAYMENTS_OFF,
    });
  }

  // Maintenance (#267) refuses a new order. Two things still go
  // through, because money has moved or is about to: a Venmo capture
  // the customer already approved, and the record of a submission
  // that was paid before the flip (checked below).
  const closed = await gate(stores, { req, env, now, area: "order" });
  const capturing = !!payload.payment && payload.payment.method === "venmo"
    && payload.payment.stage === "capture";

  // A customer can reach the limit through a run of declines, so it is
  // said plainly: a silent answer here read as a placed order.
  if (!closed && !limitExempt(req, env)
    && rateLimited(ip, real(now).getTime())) {
    return new Response(JSON.stringify({
      message: "There have been too many tries to place your order. " +
        "Wait a few minutes and try again.",
    }), {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(RATE.windowMs / 1000),
      },
    });
  }

  const key = String(payload.idempotencyKey || "");

  if (!KEY.test(key)) {
    return json(422, { errors: { idempotencyKey: "Missing submission key." } });
  }

  // The emails wait on the answer, not the other way round (#268); the
  // jobs send any that this does not.
  const announce = async (record) => {
    await clearCart(stores, session, now);
    await after(announceNew(stores, record, { mail, env, now }));

    return record;
  };

  // The address the customer typed, which the answer names: a closed
  // one's order is recorded for the new address, and the page shows
  // only what was typed.
  let typed = payload.customer && typeof payload.customer.email
    === "string" ? payload.customer.email : null;

  // Nothing goes back to the page but this submission's own record;
  // another's is refused and the farm alerted (#253).
  const own = async (record) => {
    try {
      const owned = await ownRecord(stores, record, key, {
        stage: "answer", env, mail, now,
      });

      const shown = typed !== null && await currentAddress(stores, typed)
        === owned.customer.email ? typed : null;

      return paidResponse(owned, await heldOf(stores, owned), shown);
    } catch (error) {
      if (error && error.name === "OrderCollisionError") return collided();
      throw error;
    }
  };

  // A submission already paid is answered with its record, whatever
  // changed since (the stock, the date, a new attempt's fresh keys):
  // it is never charged again.
  const prior = await orderForSubmission(stores, key);
  const attempt = Number.isInteger(payload.attempt)
    && payload.attempt >= 1 && payload.attempt <= MAX_ATTEMPT
    ? payload.attempt
    : 1;
  const payment = payload.payment && typeof payload.payment === "object"
    ? payload.payment
    : {};
  const method = String(payment.method || "");
  // Settled on the submission's job, a kept record's next step, before
  // the request is checked (`early`): its order may be recorded, or
  // its payment may have moved. -> the answer, or null.
  const onJob = (id, mine, paid, recorded = false) => placeByJob(stores, {
    key, id, attempt, stage: stageOf(method, payment), method, payment,
    mine, sleep, deadline, own, paid, early: true, recorded,
  }, { until: deadline - PAY_BUDGET_MS, opts: {
    now: () => now, env, mail, drivers: given({ square, paypal, fetchImpl }),
  } });

  if (prior) {
    const kept = await keptJob(stores, key);

    return (kept && await onJob(kept, null, own, true)) || own(prior);
  }
  if (closed && !capturing) return closed;

  if (!METHODS[method]) {
    return json(422, { errors: { payment: "Choose how to pay." } });
  }

  // A signed-in customer's discount group comes from their record,
  // never from the payload.
  const session = await sessionFrom(stores, req, { now });

  typed = await readdress(stores, payload);
  // An address its deletion closes takes no order, at any stage, and
  // the answer says nothing of an account (#1044 phase 6, criterion 23).
  if (await deletingAt(stores, payload.customer?.email)) return NEUTRAL();
  // Nothing applies by itself (#1029): a balance comes off only when
  // the request's `use` chose it, and only for a signed-in account.
  const use = readUse(payload.use);

  if (!use) {
    return json(422, {
      errors: { payment: "Choose whether to use your credit." },
    });
  }

  // A submission whose payment may have moved, or whose job is parked,
  // is met on its job first, as a paid one is above: its `pay` needs
  // no session, and a sign-in gone since must not strand the money.
  const started = await settlesFirst(stores, key);
  const settled = started && await onJob(started,
    session ? session.email : null,
    async (record) => own(await announce(record)));

  if (settled) return settled;
  if (wantsBalance(use) && !session) {
    return json(422, { errors: { payment: NO_SESSION } });
  }

  const group = session && session.customer
    ? session.customer.discountGroup || null
    : null;
  // So do their perks (#514), those in force today: an expired one
  // simply is not among them.
  const perks = session && session.customer
    ? perkTypes(session.customer, now) : [];
  const lifted = perkEffects(perks);
  // A buying group (#471): the code the page applied, checked again
  // here, or the signed-in customer's own membership. A code that no
  // longer works is answered first, like a refused pass, so the page
  // drops it and the order is priced and placed as anyone's.
  const groupCode = groupCodeOf(payload.groupCode);
  const buying = groupCode
    ? await findGroupByCode(stores, groupCode)
    : (session
      ? await buyingGroupOf(stores, session.customer, session.email)
      : null);

  if (groupCode && !buying) {
    return json(422, { errors: { groupCode: INVALID_CODE } });
  }

  // A group's round is its members' alone (#749): to anyone else,
  // one removed since the page loaded among them, it is refused
  // before anything is priced or charged, and the page takes Group
  // orders away.
  const fulfilment = payload.fulfilment || {};
  const round = fulfilment.method === "scheduled"
    ? roundGroupOf(fulfilment.occurrence) : null;

  if (round && (!buying || buying.key !== round)) {
    return json(409, {
      errors: { "fulfilment.method": NOT_MEMBER }, notMember: true,
    });
  }
  // Store credit (#471) and gift card money (#1029) spend only when
  // signed in, and only those the request's `use` chose: the account
  // is what says the balance is theirs. As much as the order needs
  // comes off, and the rest of the total is paid as usual. A retry's
  // reserved id counts what it already holds of the account's own
  // (lib/balance-spend.mjs). Credit is the account's (James, #495
  // decision 6): a member who left or was removed spends it on any
  // signed-in order, with or without a group, until it expires.
  const reserved = await stores.orders.get(submissionKey(key));
  const balances = session && wantsBalance(use)
    ? await available(stores, session.email, {
      reservedId: reserved && reserved.id, now,
    })
    : { credit: 0, giftCard: 0, moving: false };

  // A ledger frozen for its move to a new address spends nothing until
  // it lands: said so, with nothing charged (the copy deck, E).
  if (balances.moving) return json(422, { errors: { payment: MOVING } });
  // One closed with its account's deletion spends nothing (#1029).
  if (balances.closing) return json(422, { errors: { payment: CLOSING } });
  // A pass (#182) lifts the delivery minimum for this one order, and
  // the fee if it was issued so. It is checked against the order's
  // email, held for this submission (its key: the id is reserved
  // later, #253) while it is paid, and used up by the paid record. A
  // standing one is neither held nor used up.
  const passCode = passCodeOf(payload.pass);
  const pass = passCode ? await getPass(stores, passCode) : null;
  const problem = passCode
    ? passProblem(pass, {
      email: (payload.customer || {}).email, holder: key, now,
    })
    : null;

  // A code the page applied and the server refuses is answered first,
  // whatever else the order needs, as `errors.pass`: the page shows it
  // by the code box and drops the code. Answered later, a fee the page
  // took off came back as a changed total and Pay looped (QA, #182).
  // A pickup ignores a code; it lifts nothing there.
  if (problem && (payload.fulfilment || {}).method === "delivery") {
    return json(422, { errors: { pass: PASS_MESSAGES[problem] } });
  }

  // How the order is checked and priced, on the balances given.
  const checks = (held) => ({
    index, terms: memberTerms(terms, buying), now, group,
    codes: discountCodes.codes,
    // The lock holds through its last day, by the order's day in the
    // farm's zone, as the prices in force are chosen.
    lock: buying
      ? lockOn(buying.priceLock || null, today(now, terms.timeZone))
      : null,
    deliverTo: buying ? terms.model.location(buying.location) || null : null,
    credit: held.credit,
    giftCard: held.giftCard,
    use,
    giftCaps: GIFT_CAPS,
    schedule: pickupSchedule(env),
    waive: {
      minimum: !!passCode && !problem,
      fee: !!passCode && !problem && waivesFee(pass),
    },
    perks,
  });
  const result = validateOrder(payload, checks(balances));
  // The total with `held` balances, for the page that priced it.
  const priced = (held) => {
    const again = validateOrder(payload, checks(held));

    return again.ok ? again.order.totals.total : Infinity;
  };
  // The Venmo checkout this request would capture, ended.
  const endCapture = () => (method === "venmo"
    && payment.stage === "capture" && payment.paypalOrderId
    ? endVenmoCheckout(stores, {
      key, paypalOrderId: String(payment.paypalOrderId), id: null,
    })
    : null);

  if (!result.ok) {
    return json(result.status, {
      errors: result.errors,
      dates: result.dates || undefined,
    });
  }

  // The catalog said it was in stock at build time; the count says
  // whether it still is. Field errors, like the validator's, plus the
  // fresh availability so the page can bring the cart into line.
  const stock = await checkLines(stores, result.order.lines, {
    env, deadline, scope: scopeOf(req.headers, env),
  });

  if (!stock.ok) {
    return json(422, { errors: stock.errors, stock: stock.items });
  }

  // The customer authorised the figure on their screen. If ours
  // differs (a price changed under them, a group they did not know
  // of) they see the new total and decide again; nothing is charged.
  if (result.order.flags.totalMismatch) {
    // A balance spent elsewhere since the page priced the order is
    // said as the copy deck says it (E), for every checkout. At a Venmo
    // capture, the payment the customer approved on the old total is
    // never captured, by the page or by the jobs (security review of
    // step 2).
    const moved = balanceMoved({
      use, claimed: payload.claimedTotal, total: result.order.totals.total,
      plenty: () => priced(PLENTY),
    });

    if (moved) {
      await endCapture();

      return json(422, {
        errors: { total: moved }, totals: result.order.totals,
      });
    }
    // No id yet: one is reserved only for an order about to be paid.
    log.warn({
      event: "order.total_mismatch",
      claimed: payload.claimedTotal,
      computed: result.order.totals.total,
    });

    return json(422, {
      errors: {
        total: "The total changed while you were on this page. Check " +
          "it and pay again.",
      },
      totals: result.order.totals,
    });
  }

  // The id is this submission's before Square or PayPal hears of it, so
  // two customers can never share one (#253).
  let id;

  try {
    id = await reserveOrderId(stores, key, (n) => newId(key, now, n), now);
  } catch (error) {
    log.error({ event: "order.reserve_failed", error: String(error) });
    await alert(stores, "order.reserve_failed", {
      payment: method, error: String(error),
    }, { env, mail, now });

    return NEUTRAL();
  }

  // Every way is booked by paying: a window the schedule offers needs
  // no second yes from the farm (W11d).
  // The pass is used only for what the customer's perks (#514) do not
  // already lift, so a perk never spends a single-use pass.
  const waived = !!passCode && !problem
    && ((result.order.flags.minimumWaived && !lifted.minimum)
      || (!!result.order.totals.feeWaived && !lifted.fee));
  const mine = session ? session.email : null;
  // The order as it is recorded, its cards numbered, once the job has
  // checked what a first try under this key holds (`priorHold`).
  const draft = async (lines, priorHold) => ({
    id,
    submittedAt: now.toISOString(),
    ...result.order,
    ...typedOf(result.order.customer, typed),
    lines,
    pass: waived ? pass.code : null,
    passWaivesFee: waived && waivesFee(pass),
    // The group tag (#471): which group, the round the order falls in,
    // and whether the code or the account brought it. Null for every
    // other order, so nothing else changes.
    group: buying
      ? {
        key: buying.key,
        round: roundFor(buying, terms, result.order.fulfilment.date),
        viaCode: !!groupCode,
        // The code came by the group's link, not typed: the join log's
        // path (#495). Only ever true, so other tags are as they were.
        ...(groupCode && payload.groupLink === true ? { viaLink: true } : {}),
        // Placed by the group's host (#772): a member by the group's
        // record, so paying it joins no one, whoever hosts by then.
        ...(await hostsGroup(stores, result.order.customer.email,
          buying.key) ? { byHost: true } : {}),
      }
      : null,
    // Whose balances the order spends (security review, 6425904452):
    // the signed-in account's, never the email typed on the form.
    // Also when a first try under this key holds some, so the spend
    // brings that hold to what this order takes.
    ...((result.order.totals.credit > 0 || result.order.totals.giftCard > 0
      || priorHold > 0) && session ? { creditFrom: session.email } : {}),
    fulfilment: { ...result.order.fulfilment, state: "agreed" },
    meta: {
      formVersion: catalog.version,
      idempotencyKey: key,
      attempt,
    },
  });
  // Fresh totals for the page when the balance fell short at the spend.
  const refresh = async (order) => {
    const held = await available(stores, order.creditFrom, {
      reservedId: id, now,
    });
    const fresh = validateOrder(payload, checks(held));

    return fresh.ok ? fresh.order.totals : order.totals;
  };

  // From here to its answer the submission runs on its checkout job
  // (lib/checkout-job.mjs): one run at a time, another under way
  // waited for while enough of the budget is left for this one's own
  // calls, then by the page's retry. A run cut short is settled by
  // the next request or by the jobs.
  return placeByJob(stores, {
    key, id, attempt, stage: stageOf(method, payment), method, payment,
    mine, sleep, deadline,
    own,
    paid: async (record) => own(await announce(record)),
    prepared: {
      lines: result.order.lines, waived, pass, draft, refresh, endCapture,
    },
  }, {
    until: deadline - PAY_BUDGET_MS,
    opts: {
      now: () => now, env, mail, drivers: given({ square, paypal, fetchImpl }),
    },
  });
};

// Only the drivers the caller gave, so the job's defaults stand.
const given = (drivers) => Object.fromEntries(Object.entries(drivers)
  .filter(([, driver]) => Boolean(driver)));

// One attempt of a submission.
//
// Another site's page is refused first, before any store, lock,
// processor or email is touched: a signed-in order can spend credit,
// so it takes the same second lock as every other endpoint that reads
// a session (lib/auth.mjs, sameSite). Every stage goes through here,
// Venmo's two included, and the Venmo return is the page's own POST.
export const handle = async (req, options = {}) => {
  if (!sameSite(req)) return json(403, { error: "Cross-site request." });

  return place(req, options);
};

export default withLog("orders", async (req, context) =>
  handle(req, {
    ip: context && context.ip,
    // Sent after the answer where the platform can; where it cannot,
    // the jobs send them within the quarter hour.
    after: (work) => {
      if (context && typeof context.waitUntil === "function") {
        context.waitUntil(work);
      }
    },
  }));

export const config = {
  path: "/api/orders",
  method: "POST",
};
