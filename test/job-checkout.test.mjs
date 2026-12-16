// Criteria tests for checkout on the job base, phase 5 of #1044
// (docs/resumable-jobs.md, "Checkout", "Phase 5's criteria"), 1 to 17,
// one test each, named for it; 18 to 36 are test/job-checkout-2.test.mjs.
// Written from the design before any of it was built, by an agent that
// does not build it. Answers compare with today's, captured in
// test/job-checkout-today.json; the world is test/job-checkout-kit.mjs.

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { beforeEach, describe, it } from "node:test";

import { GIFT_CARD, spendCredit } from "../netlify/functions/lib/credit.mjs";
import { getCheckout } from "../netlify/functions/lib/records.mjs";
import { everyWriteCut } from "./job-kit.mjs";
import { CASES, TODAY } from "./job-checkout-cases.mjs";
import {
  CARD, COVERED, DECLINED, LEE, NOW, PAT, STOCK, VENMO, answerOf,
  captureOf, chargesOf, cookieOf, cutStores, down, hashOf, heldOn, jobOf, keyOf,
  keysOf, lapse, leftOn, lostRecord, moneyHolds, order, passOf, passOrder,
  PATH, pausedAt, recordOf, refusedPayment, reservedOf, send, stockOf,
  world,
} from "./job-checkout-kit.mjs";

const SLOW = { timeout: 300_000 };
const UNREACHABLE = JSON.parse(TODAY.unreachable.text).message;
const GIFT = { use: { giftCard: true } };

// Pat's order of one chicken, $10 of it gift card money.
const partial = (key, over = {}) => order(key, {
  claimedTotal: 2_000, ...GIFT, ...over,
});

const ordersIn = (w) => keysOf(w.stores.orders)
  .filter((key) => key.startsWith("order/"));
const checkoutJobs = (w) => keysOf(w.stores.jobs)
  .filter((key) => key.startsWith("job/checkout/"));

// The end mark of the submission's record.
const endOf = async (w, key) => (await jobOf(w, key))?.end ?? null;

describe("checkout on the job base, criteria 1 to 17", () => {
  beforeEach((t) => {
    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, () => {});
    }
  });

  it("1. The existing order tests pass with no expectation changed", () => {
    // They run in the suite as they stand. What this test holds is that
    // none of them is skipped, and that the attempt lock's own tests,
    // which call lib/attempts.mjs, are retired (criteria 8, 11 and 28
    // take their place).
    const files = [...readdirSync(new URL(".", import.meta.url))
      .filter((name) => /^orders.*\.test\.mjs$/.test(name)),
    "giftcards-attempts-extra.test.mjs"];

    assert.ok(files.length > 1, "the order tests");

    for (const file of files) {
      const path = new URL(file, import.meta.url);

      assert.ok(existsSync(path), file);
      assert.doesNotMatch(readFileSync(path, "utf8"),
        /\b(?:it|describe|test)\.(?:skip|todo)\(|\{ skip: true \}/, file);
    }
    assert.doesNotMatch(readFileSync(new URL(
      "giftcards-attempts-extra.test.mjs", import.meta.url), "utf8"),
    /describe\("the attempt lock"|functions\/lib\/attempts\.mjs/);
  });

  it("2. A paid card, wallet, Cash App, covered, family and Venmo order"
    + " each answers 200 with today's body, leaves one record, the"
    + " balances spent once, the stock moved once and the pass used once,"
    + " and ends the job's record `done`", async () => {
    for (const name of ["card", "wallet", "cashapp", "covered", "family",
      "venmoCapture"]) {
      const { w, key, answer } = await CASES[name]();

      assert.deepEqual(answerOf(answer), TODAY[name], name);
      assert.equal(ordersIn(w).length, 1, `${name}: one record`);
      assert.equal(await stockOf(w), STOCK - 1, `${name}: stock once`);
      assert.equal((await endOf(w, key))?.status, "done", `${name}: done`);
      if (name === "covered") {
        assert.equal(await heldOn(w, PAT, await reservedOf(w, key)), 3_000);
        assert.equal(await leftOn(w, PAT), 0, "spent once");
      }
    }

    // A card order with gift card money and a pass.
    const w = await world({ giftCard: 1_000, pass: true });
    const key = keyOf(40);
    const paid = await send(w, passOrder(w, key));
    const id = paid.data?.orderId;

    assert.equal(paid.status, 200, paid.text);
    assert.equal(ordersIn(w).length, 1);
    assert.equal(await heldOn(w, PAT, id), 1_000, "spent once");
    assert.equal(await leftOn(w, PAT), 0);
    assert.equal(await stockOf(w), STOCK - 1);
    assert.equal((await passOf(w)).usedBy, id, "the pass used");
    assert.equal(await chargesOf(key), 1);
    assert.equal((await endOf(w, key))?.status, "done");
  });

  it("3. A declined payment answers 402 with today's words for its code,"
    + " leaves the balances whole and the pass on offer, and makes no"
    + " order", async () => {
    const { answer } = await CASES.declined();

    assert.deepEqual(answerOf(answer), TODAY.declined);

    const w = await world({ giftCard: 1_000, pass: true });
    const key = keyOf(41);
    const refused = await send(w, passOrder(w, key, { payment: DECLINED }));
    const pass = await passOf(w);

    assert.equal(refused.status, 402, refused.text);
    assert.equal(refused.text, TODAY.declined.text);
    assert.equal(await leftOn(w, PAT), 1_000, "the balances whole");
    assert.equal(await heldOn(w, PAT, await reservedOf(w, key)), 0);
    assert.equal(pass.usedBy ?? null, null, "the pass not used");
    assert.equal(pass.heldBy ?? null, null, "the pass on offer");
    assert.equal(await recordOf(w, key), null, "no order");
    assert.equal(ordersIn(w).length, 0);
    assert.equal(await chargesOf(key), 0);
  });

  it("4. A total or balance changed before the claim, a closed date and a"
    + " refused pass answer as today and make no job record", async () => {
    for (const name of ["changedTotal", "balanceChanged", "closedDate",
      "passRefused"]) {
      const { w, answer } = await CASES[name]();

      assert.deepEqual(answerOf(answer), TODAY[name], name);
      assert.deepEqual(checkoutJobs(w), [], `${name}: no job record`);
    }
  });

  it("5. A balance short, closing or moving at the spend answers 422 with"
    + " today's words and, when short, fresh totals, and leaves the"
    + " ledger whole and a Venmo checkout at capture ended", async () => {
    for (const name of ["short", "closing", "moving"]) {
      const { w, key, answer } = await CASES[name]();
      const id = await reservedOf(w, key);

      assert.deepEqual(answerOf(answer), TODAY[name], name);
      assert.equal(await heldOn(w, PAT, id), 0, `${name}: nothing held`);
      assert.equal(await recordOf(w, key), null, name);
    }
    assert.ok(JSON.parse(TODAY.short.text).totals, "fresh totals");

    // A Venmo checkout whose balance fell short before its capture.
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(43);
    const made = await send(w, partial(key, { payment: VENMO }));

    assert.equal(made.status, 200, made.text);
    await spendCredit(w.stores, PAT, { orderId: "OTHER", amount: 500,
      now: NOW, kind: GIFT_CARD });

    const capture = await send(w, partial(key, {
      payment: captureOf(made.data.paypalOrderId) }));

    assert.equal(capture.status, 422, capture.text);
    assert.equal(await getCheckout(w.stores, key), null, "the checkout ended");
    assert.equal(w.captures.length, 0, "nothing captured");
    assert.equal(await heldOn(w, PAT, made.data.orderId), 0);
  });

  it("6. \"Choose how to pay.\", \"Missing the PayPal order.\", \"The Venmo"
    + " payment didn't come through. Start it again.\" and \"Enter your"
    + " card details.\" each answer 422 and leave the ledger whole",
  async () => {
    const PAYMENTS = {
      choose: COVERED,
      missingPaypal: { method: "venmo", stage: "capture" },
      venmoStage: { method: "venmo", stage: "later" },
      noCard: { method: "card" },
    };
    let n = 44;

    for (const [name, payment] of Object.entries(PAYMENTS)) {
      const { answer } = await CASES[name]();

      assert.deepEqual(answerOf(answer), TODAY[name], name);

      const w = await world({ giftCard: 1_000 });
      const key = keyOf(n);
      const refused = await send(w, partial(key, { payment }));

      n += 1;
      assert.equal(refused.status, 422, `${name}: ${refused.text}`);
      assert.equal(refused.text, TODAY[name].text, name);
      assert.equal(await leftOn(w, PAT), 1_000, `${name}: ledger whole`);
      assert.equal(await heldOn(w, PAT, await reservedOf(w, key)), 0, name);
    }
  });

  it("7. A processor that cannot be reached answers 503 with today's"
    + " words, keeps the holds, raises `order.create_failed` once, and"
    + " keeps the record with one try. A processor's final error answers"
    + " 502 with the holds back and ends the record `failed`", async () => {
    const { answer } = await CASES.unreachable();

    assert.deepEqual(answerOf(answer), TODAY.unreachable);

    const w = await world({ giftCard: 1_000 });
    const key = keyOf(14);
    const failed = await send(w, partial(key), { square: down(w) });
    const record = await jobOf(w, key);

    assert.equal(failed.status, 503, failed.text);
    assert.equal(failed.data.message, UNREACHABLE);
    assert.equal(await heldOn(w, PAT, failed.data.orderId), 1_000,
      "the holds kept");
    assert.equal(w.box.sent.filter((m) => String(m.subject)
      .includes("order.create_failed")).length, 1, "alerted once");
    assert.ok(record, "the record kept");
    assert.equal(record.tries, 1, "one try");
    assert.equal(record.end ?? null, null, "not ended");

    const { answer: refused } = await CASES.notRetryable();

    assert.deepEqual(answerOf(refused), TODAY.notRetryable);

    const v = await world({ giftCard: 1_000 });
    const gone = await send(v, partial(keyOf(15)), {
      square: { ...v.square, createPayment: refusedPayment } });

    assert.equal(gone.status, 502, gone.text);
    assert.equal(await heldOn(v, PAT, gone.data.orderId), 0, "holds back");
    assert.equal(await leftOn(v, PAT), 1_000);
    assert.equal((await jobOf(v, keyOf(15)))?.end?.reason, "failed");
  });

  it("8. A request while another holds the claim waits, and is served once"
    + " the other ends within its budget, or answers 503 with `IN_FLIGHT`"
    + " and writes nothing", async () => {
    // No time to wait: answered at once, nothing written.
    const { answer } = await CASES.inFlight();

    assert.deepEqual(answerOf(answer), TODAY.inFlight);

    const held = async () => {
      const w = await world();
      const key = keyOf(48);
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

      return { w, key, first, open };
    };

    const busy = await held();
    const before = [keysOf(busy.w.stores.orders), keysOf(busy.w.stores.jobs),
      await jobOf(busy.w, busy.key)];
    const turnedAway = await send(busy.w, order(busy.key),
      { deadline: Date.now() + 5_000 });

    assert.deepEqual(answerOf(turnedAway), TODAY.inFlight);
    assert.deepEqual([keysOf(busy.w.stores.orders),
      keysOf(busy.w.stores.jobs), await jobOf(busy.w, busy.key)], before,
    "wrote nothing");
    busy.open();
    await busy.first;

    // Time to wait: served once the first ends.
    const waits = await held();

    setTimeout(waits.open, 300);

    const served = await send(waits.w, order(waits.key));
    const first = await waits.first;

    assert.equal(served.status, 200, served.text);
    assert.equal(served.text, first.text, "the same order");
    assert.equal(await chargesOf(waits.key), 1);
  });

  it("9. A submission already recorded answers 200 with its record and"
    + " charges nothing, whether it is found before the claim or by"
    + " `holder`", async () => {
    const { key, first, answer } = await CASES.alreadyPaid();

    assert.deepEqual(answerOf(answer), TODAY.alreadyPaid);
    assert.equal(answer.text, first.text);
    assert.equal(await chargesOf(key), 1, "charged once");

    // The order recorded and its record kept: every write to the jobs
    // store fails once the order's record is written.
    const w = await world();
    const k = keyOf(13);
    const cut = { on: false };
    const orders = pausedAt(w.stores.orders,
      (method, path) => path.startsWith("order/"), async () => {
        cut.on = true;
      });
    const jobs = { ...w.stores.jobs };

    for (const method of ["set", "create", "swap", "delete"]) {
      jobs[method] = async (...args) => {
        if (cut.on) throw new Error("the jobs store failed");

        return w.stores.jobs[method](...args);
      };
    }
    await send(w, order(k), { stores: { ...w.stores, orders, jobs } })
      .catch(() => null);
    assert.ok(await recordOf(w, k), "the order recorded");
    assert.equal((await endOf(w, k)), null, "its record kept, not ended");
    await lapse(w, k);

    const again = await send(w, order(k));

    assert.deepEqual(answerOf(again), TODAY.alreadyPaid, "found by holder");
    assert.equal(await chargesOf(k), 1, "charged once");
    assert.equal((await endOf(w, k))?.reason, "already");
  });

  it("10. Venmo's `create` answers 200 with the order id and PayPal order"
    + " id, spends nothing, and ends its record `done`. Its capture runs"
    + " on a fresh record", async () => {
    const { answer: create } = await CASES.venmoCreate();
    const { w, key, created, answer } = await CASES.venmoCapture();

    assert.deepEqual(answerOf(create), TODAY.venmoCreate);
    assert.deepEqual(Object.keys(created.data).sort(),
      ["orderId", "paypalOrderId"]);
    assert.deepEqual(answerOf(answer), TODAY.venmoCapture);

    const capture = await jobOf(w, key);

    assert.deepEqual(capture?.terms, { attempt: 1, stage: "capture" },
      "the capture's own record");
    assert.equal(capture?.end?.status, "done");

    const v = await world({ giftCard: 1_000 });
    const k = keyOf(49);
    const made = await send(v, partial(k, { payment: VENMO }));
    const record = await jobOf(v, k);

    assert.equal(made.status, 200, made.text);
    assert.equal(await leftOn(v, PAT), 1_000, "spends nothing");
    assert.equal(await heldOn(v, PAT, made.data.orderId), 0);
    assert.deepEqual(record?.terms, { attempt: 1, stage: "create" });
    assert.equal(record?.end?.status, "done");

    const paid = await send(v, partial(k, {
      payment: captureOf(made.data.paypalOrderId) }));
    const fresh = await jobOf(v, k);

    assert.equal(paid.status, 200, paid.text);
    assert.notEqual(fresh.createdAt, record.createdAt, "a fresh record");
    assert.equal(await heldOn(v, PAT, made.data.orderId), 1_000);
  });

  it("11. A request 20 s after a crashed attempt's last write is served"
    + " without waiting out its budget (A10)", async () => {
    const w = await world();
    const key = keyOf(50);
    const hung = { ...w.square, createPayment: () => new Promise(() => {}) };

    // The first run dies inside Square, its claim still held.
    send(w, order(key), { square: hung });
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.ok(await jobOf(w, key), "the crashed run's record");
    await lapse(w, key, 20_000);

    const started = Date.now();
    const served = await send(w, order(key));

    assert.equal(served.status, 200, served.text);
    assert.ok(Date.now() - started < 2_000, "served without waiting");
    assert.equal(await chargesOf(key), 1);
  });

  it("12. `state.holder` is `addressHash` of the account, written before"
    + " any balance is held, and no record or log line holds an address"
    + " (A9)", async (t) => {
    const lines = [];

    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, (...args) => {
        lines.push(args.map(String).join(" "));
      });
    }

    const w = await world({ giftCard: 1_000, pass: true });
    const key = keyOf(51);
    const seq = [];
    const logged = (name) => pausedAt(w.stores[name], (method, path,
      value) => {
      seq.push({ name, path, value: structuredClone(value) });

      return false;
    }, async () => {});
    const paid = await send(w, passOrder(w, key), { stores: { ...w.stores,
      jobs: logged("jobs"), customers: logged("customers") } });
    const ledger = `credit/${hashOf(PAT)}`;
    const holder = seq.findIndex((s) => s.name === "jobs"
      && s.path === PATH(key) && s.value?.state?.holder === hashOf(PAT));
    const spent = seq.findIndex((s) => s.name === "customers"
      && s.path === ledger);

    assert.equal(paid.status, 200, paid.text);
    assert.ok(holder >= 0, "state.holder is addressHash(PAT)");
    assert.ok(spent > holder, "written before any balance is held");

    const written = JSON.stringify(seq.filter((s) => s.name === "jobs"));

    for (const form of [PAT, encodeURIComponent(PAT)]) {
      assert.ok(!written.includes(form), `the record holds ${form}`);
      assert.ok(!lines.some((line) => line.includes(form)),
        `a log line holds ${form}`);
    }
    assert.ok(!written.includes("1 Main St"), "the record holds the street");
  });

  it("13. A retry under the key from another session, or none, gives the"
    + " first account's holds back and spends only its own (A8)",
  async () => {
    for (const who of ["another session", "no session"]) {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(52);
      const first = await send(w, partial(key), { square: down(w) });
      const id = first.data.orderId;

      assert.equal(await heldOn(w, PAT, id), 1_000, "the first holds");
      await lapse(w, key);

      const cookie = who === "no session" ? null : await cookieOf(w.stores,
        LEE);
      // The page tries again under a new attempt, so Square gets fresh
      // keys for another total.
      const retry = await send(w, order(key, {
        claimedTotal: 3_000, attempt: 2 }), { cookie });

      assert.equal(retry.status, 200, `${who}: ${retry.text}`);
      assert.equal(await heldOn(w, PAT, id), 0, `${who}: Pat's back`);
      assert.equal(await leftOn(w, PAT), 1_000, who);
      assert.equal((await recordOf(w, key)).totals.total, 3_000, who);
    }
  });

  it("14. A later attempt meeting a kept record whose payment Square holds"
    + " records it and answers 200, or 409 with today's words when the"
    + " amounts differ, and charges nothing", async () => {
    for (const name of ["found", "foundOther"]) {
      const { key, answer } = await CASES[name]();

      assert.deepEqual(answerOf(answer), TODAY[name], name);
      assert.equal(await chargesOf(key), 1, `${name}: charged once`);
    }

    // The kept record is the job's: attempt 1's, cut after Square took
    // the payment.
    const w = await world();
    const key = keyOf(24);

    await send(w, order(key), { stores: { ...w.stores,
      orders: lostRecord(w) } }).catch(() => null);
    assert.ok(await jobOf(w, key), "attempt 1's record kept");
    await lapse(w, key);

    const found = await send(w, order(key, { attempt: 2 }));

    assert.deepEqual(answerOf(found), TODAY.found);
    assert.equal(await chargesOf(key), 1);
  });

  // A card, a covered and a Venmo capture checkout, each cut once at
  // every write, then retried by the page.
  const retried = async (name, payload, { giftCard = 0, venmo = false }) =>
    everyWriteCut(async () => {
      const w = await world({ giftCard });

      if (venmo) {
        const made = await send(w, payload(VENMO));

        w.capture = payload(captureOf(made.data.paypalOrderId));
      }

      return w;
    }, (w, stores) => send(w, w.capture || payload(), { stores }),
    async (w, { cut, mode, first }) => {
      const want = TODAY[name];
      const what = `${name}, cut ${cut} (${mode})`;
      const key = (w.capture || payload()).idempotencyKey;

      if (cut === null) {
        assert.deepEqual(answerOf(first), want, what);

        return;
      }
      await lapse(w, key);

      const again = await send(w, w.capture || payload());

      assert.deepEqual(answerOf(again), want, what);
      await moneyHolds(w, key, what);
    });

  it("15. Cut once at every write of a card, a covered and a Venmo capture"
    + " checkout, the page's retry under the same key and attempt answers"
    + " as an uncut run does", SLOW, async (t) => {
    await t.test("a card", () => retried("card",
      (payment = CARD) => order(keyOf(1), { payment }), {}));
    await t.test("a covered order", () => retried("covered",
      (payment = COVERED) => order(keyOf(4), {
        payment, claimedTotal: 0, ...GIFT }), { giftCard: 3_000 }));
    await t.test("a Venmo capture", { todo: "PayPal's answer to reading an"
      + " order it has captured (GET /v2/checkout/orders/{id}, status"
      + " COMPLETED) is not recorded, so the fake cannot show the look a"
      + " capture already made" }, () => retried("venmoCapture",
      (payment = VENMO) => order(keyOf(7), { payment }), { venmo: true }));
  });

  it("16. Cut at one write, cut again on the retry at every later write,"
    + " then run a third time, each case ends as an uncut run does",
  SLOW, async () => {
    const key = keyOf(1);
    const probe = await world();
    const counting = cutStores(probe.stores, 0);

    await send(probe, order(key), { stores: counting.stores });

    const writes = counting.count();

    let checked = 0;

    assert.ok(writes > 0);
    for (let first = 1; first <= writes; first += 1) {
      for (let second = 1; ; second += 1) {
        const w = await world();
        const once = cutStores(w.stores, first);

        await send(w, order(key), { stores: once.stores }).catch(() => null);
        await lapse(w, key);

        const twice = cutStores(w.stores, second);

        const retry = await send(w, order(key), { stores: twice.stores })
          .catch((error) => ({ crashed: error }));
        const what = `cut at ${first}, then at ${second}`;

        if (!twice.hit()) {
          // The retry wrote less than this: it ended uncut.
          assert.deepEqual(answerOf(retry), TODAY.card, `${what}: uncut`);
          await moneyHolds(w, key, what);
          break;
        }
        checked += 1;
        await lapse(w, key);

        const third = await send(w, order(key));

        assert.deepEqual(answerOf(third), TODAY.card, what);
        await moneyHolds(w, key, what);
        assert.equal(ordersIn(w).length, 1, what);
      }
    }
    assert.ok(checked > 0, "no retry was cut");
  });

  it("17. A run that loses its claim to a takeover stops at its next write,"
    + " gives nothing back and charges nothing, and the run that took over"
    + " finishes it", async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(53);
    let charged = 0;
    let took = null;
    const counted = { ...w.square, createPayment: async (...args) => {
      charged += 1;

      return w.square.createPayment(...args);
    } };
    // Paused just before it marks `pay` started: another run takes the
    // claim over and finishes the checkout.
    const jobs = pausedAt(w.stores.jobs, (method, path, value) =>
      path === PATH(key) && value?.steps?.pay?.startedAt
        && !value.steps.pay.doneAt, async () => {
      await lapse(w, key);
      took = await send(w, partial(key));
    });
    const stale = await send(w, partial(key), {
      square: counted, stores: { ...w.stores, jobs },
    }).catch((error) => ({ crashed: error }));

    assert.ok(took, `no takeover: ${stale.text}`);
    assert.equal(took.status, 200, took.text);
    assert.equal(charged, 0, "the stale run charged nothing");
    assert.equal(await chargesOf(key), 1, "charged once");
    assert.ok(await recordOf(w, key), "recorded");
    assert.equal(await heldOn(w, PAT, took.data.orderId), 1_000,
      "nothing given back");
    assert.equal((await endOf(w, key))?.status, "done");
  });
});
