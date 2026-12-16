// The checkout cases whose answers stay byte for byte what they were
// before phase 5 (docs/resumable-jobs.md, "Checkout"): each sets up its
// world, posts the order and hands back the world, the submission's key
// and the answer. test/job-checkout-today.json holds each answer as
// today's code gave it, and test/job-checkout-today.test.mjs holds every
// case to it.

import {
  GIFT_CARD, closeLedger, getLedger, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { interleaved } from "./job-kit.mjs";
import {
  CASH_APP, COVERED, DECLINED, DELIVERY, LEE, NOW, PAT, PICKUP,
  VENMO, WALLET, captureOf, hashOf, keyOf, lostRecord, order,
  refusedPayment, send, unreachablePayment, world,
} from "./job-checkout-kit.mjs";
import pins from "./job-checkout-today.json" with { type: "json" };

export const TODAY = pins;

const GIFT = { use: { giftCard: true } };
const LEDGER = `credit/${hashOf(PAT)}`;

// A world, an order posted in it, and what came back.
const posted = async (n, over = {}, setup = {}, options = () => ({})) => {
  const w = await world(setup);
  const key = keyOf(n);
  const answer = await send(w, order(key, over), options(w));

  return { w, key, answer };
};

// The customers store with `act` run once, just before the first write
// to Pat's ledger: something happening to the balance between the
// page's price and the spend.
const atSpend = (w, act) => ({
  stores: { ...w.stores,
    customers: interleaved(w.stores.customers, (method, key) =>
      key === LEDGER, act) },
});

const covered = (n, act) => async () => {
  const w = await world({ giftCard: 3_000 });
  const key = keyOf(n);
  const answer = await send(w, order(key, {
    claimedTotal: 0, payment: COVERED, ...GIFT,
  }), atSpend(w, () => act(w)));

  return { w, key, answer };
};

// A payment Square took for attempt 1 whose record was never written,
// and the page's attempt 2, `over` its order.
const lostThenAgain = (n, over) => async () => {
  const w = await world();
  const key = keyOf(n);

  await send(w, order(key), { stores: { ...w.stores, orders: lostRecord(w) } })
    .catch(() => null);

  return { w, key, answer: await send(w, order(key, { attempt: 2, ...over })) };
};

// A slow first request, held inside Square until let go, and a second
// of the same submission with no time to wait.
const inFlight = async () => {
  const w = await world();
  const key = keyOf(12);
  let open;
  let reached;
  const opened = new Promise((resolve) => { open = resolve; });
  const inside = new Promise((resolve) => { reached = resolve; });
  const slow = { ...w.square, createPayment: async (...args) => {
    reached();
    await opened;

    return w.square.createPayment(...args);
  } };
  const first = send(w, order(key), { square: slow });

  await inside;

  const answer = await send(w, order(key), { deadline: Date.now() + 5_000 });

  open();
  await first;

  return { w, key, answer };
};

export const CASES = {
  card: () => posted(1),
  wallet: () => posted(2, { payment: WALLET }),
  cashapp: () => posted(3, { payment: CASH_APP }),
  covered: () => posted(4, { payment: COVERED, claimedTotal: 0, ...GIFT },
    { giftCard: 3_000 }),
  family: () => posted(5, { payment: COVERED, claimedTotal: 0,
    fulfilment: DELIVERY }, { family: true }),
  venmoCreate: () => posted(6, { payment: VENMO }),
  venmoCapture: async () => {
    const { w, key, answer } = await posted(7, { payment: VENMO });

    return { w, key, created: answer, answer: await send(w, order(key,
      { payment: captureOf(answer.data.paypalOrderId) })) };
  },
  declined: () => posted(8, { payment: DECLINED }),
  changedTotal: () => posted(9, { claimedTotal: 2_900 }),
  balanceChanged: async () => {
    const w = await world({ giftCard: 3_000 });
    const key = keyOf(10);

    await spendCredit(w.stores, PAT, { orderId: "OTHER", amount: 1_000,
      now: NOW, kind: GIFT_CARD });

    return { w, key, answer: await send(w, order(key, {
      claimedTotal: 0, payment: COVERED, ...GIFT })) };
  },
  closedDate: () => posted(11, { fulfilment: { ...PICKUP,
    date: "2026-10-05" } }),
  inFlight,
  alreadyPaid: async () => {
    const { w, key, answer: first } = await posted(13);

    return { w, key, first, answer: await send(w, order(key)) };
  },
  unreachable: () => posted(14, {}, {}, (w) => ({
    square: { ...w.square, createPayment: unreachablePayment } })),
  notRetryable: () => posted(15, {}, {}, (w) => ({
    square: { ...w.square, createPayment: refusedPayment } })),
  unknownPaypal: () => posted(16, {
    payment: captureOf("FAKE-PP-3000-unknown") }),
  choose: () => posted(17, { payment: COVERED }),
  missingPaypal: () => posted(18, {
    payment: { method: "venmo", stage: "capture" } }),
  venmoStage: () => posted(19, {
    payment: { method: "venmo", stage: "later" } }),
  noCard: () => posted(20, { payment: { method: "card" } }),
  closing: covered(21, (w) => closeLedger(w.stores, PAT, { now: NOW })),
  moving: covered(22, async (w) => {
    const held = await getLedger(w.stores, PAT);

    await w.stores.customers.set(LEDGER, { ...held,
      movingTo: hashOf(LEE), movingSince: NOW.toISOString() });
  }),
  short: covered(23, (w) => spendCredit(w.stores, PAT, {
    orderId: "OTHER", amount: 1_000, now: NOW, kind: GIFT_CARD })),
  found: lostThenAgain(24, {}),
  foundOther: lostThenAgain(25, { qty: 2, claimedTotal: 5_500 }),
  sameAgain: lostThenAgain(26, { attempt: 1 }),
  passRefused: async () => {
    const w = await world();
    const key = keyOf(27);

    return { w, key, answer: await send(w, order(key, {
      fulfilment: DELIVERY, pass: "ZZZZ-ZZZZ" })) };
  },
};

