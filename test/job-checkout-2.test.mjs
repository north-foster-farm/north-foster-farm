// Criteria tests for checkout on the job base, phase 5 of #1044
// (docs/resumable-jobs.md, "Checkout", "Phase 5's criteria"), 18 to 36,
// one test each, named for it; 1 to 17 are test/job-checkout.test.mjs.
// Written from the design before any of it was built, by an agent that
// does not build it.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import {
  GIFT_CARD, grantGiftCard, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { orderId } from "../netlify/functions/lib/order-id.mjs";
import { reserveOrderId } from "../netlify/functions/lib/records.mjs";
import { everyWriteCut } from "./job-kit.mjs";
import { TODAY } from "./job-checkout-cases.mjs";
import {
  DAY, DROPPED, LEE, MINUTE, NOW, PAGE_GRACE, PAT, SECOND, VENMO,
  answerOf, approvedPaypal, capturesOf, chargesOf, cookieOf, down, farm,
  hashOf, heldOn, jobOf, keyOf, keysOf, lapse, leftOn, lostRecord,
  moneyHolds,
  order, PATH, pausedAt, recordOf, reservedOf, send, sweep, world,
} from "./job-checkout-kit.mjs";

const SLOW = { timeout: 600_000 };
const HOUR = 60 * MINUTE;
const UNREACHABLE = JSON.parse(TODAY.unreachable.text).message;
const IN_FLIGHT = JSON.parse(TODAY.inFlight.text).message;
const LATE = "job.checkout.refused-late";

// Pat's order of one chicken, $10 of it gift card money.
const partial = (key, over = {}) => order(key, {
  claimedTotal: 2_000, use: { giftCard: true }, ...over,
});

const alerts = (w, kind) => w.box.sent
  .filter((m) => String(m.subject || "").includes(kind)).length;
const mailTo = (w, email) => w.box.sent
  .filter((m) => JSON.stringify(m.to ?? "").includes(email)).length;

// `store` with the first write `when(method, key, value)` picks failing,
// as a cut there: nothing written.
const cutAt = (store, when) => pausedAt(store, when, async () => {
  throw new Error("cut");
});

// The write that marks the submission's `pay` step started.
const payStarts = (key) => (method, path, value) => path === PATH(key)
  && Boolean(value?.steps?.pay?.startedAt);

// A checkout cut before any payment: the holds spent, the record kept.
const cutBeforePay = async (w, key, payload) => {
  await send(w, payload, { stores: { ...w.stores,
    jobs: cutAt(w.stores.jobs, payStarts(key)) } }).catch(() => null);
  assert.ok(await jobOf(w, key), "the record kept");
};

// A card checkout whose payment Square took and whose order's record was
// never written, its record kept.
const lostAfterPay = async (w, key, payload = order(key)) => {
  await send(w, payload, { stores: { ...w.stores, orders: lostRecord(w) } })
    .catch(() => null);
  assert.equal(await chargesOf(key), 1, "Square took the payment");
  assert.equal(await recordOf(w, key), null, "no order recorded");
};

// A checkout past `pay` and a day old, parked `refused-late` by the
// sweep: Square holding its payment (`held`) or none.
const parkedLate = async (key, { held = false, giftCard = 0 } = {}) => {
  const w = await world({ giftCard });
  const payload = giftCard ? partial(key) : order(key);

  if (held) await lostAfterPay(w, key, payload);
  else await send(w, payload, { square: down(w) });
  await sweep(w, DAY + HOUR);

  const record = await jobOf(w, key);

  assert.equal(record?.parked?.reason, "refused-late", "parked late");
  assert.equal(alerts(w, LATE), 1, "the farm told once");

  return { w, key, payload, record };
};

// The customers store with every write to Pat's ledger failing.
const ledgerDown = (w) => {
  const ledger = `credit/${hashOf(PAT)}`;
  const store = { ...w.stores.customers };

  for (const method of ["set", "create", "swap", "delete"]) {
    store[method] = async (key, ...rest) => {
      if (key === ledger) throw new Error("the ledger is down");

      return w.stores.customers[method](key, ...rest);
    };
  }

  return { ...w.stores, customers: store };
};

// A checkout cut before `pay` whose holds could not be given back at any
// try, parked at `tries`, beside Pat's earlier order, recorded, each
// with $10 of gift card money.
const parkedAtTries = async () => {
  const w = await world({ giftCard: 1_000 });
  const paid = await send(w, partial(keyOf(60)));
  const key = keyOf(61);

  assert.equal(paid.status, 200, paid.text);
  await grantGiftCard(w.stores, PAT, { amount: 1_000, card: "GC-CCCC-DDDD",
    now: NOW });
  await cutBeforePay(w, key, partial(key));

  const stores = ledgerDown(w);

  for (let n = 1; n <= 120; n += 1) {
    await sweep(w, n * (PAGE_GRACE + MINUTE), { stores });
    if ((await jobOf(w, key))?.parked) break;
  }

  const record = await jobOf(w, key);

  assert.equal(record?.parked?.reason, "tries", "parked at `tries`");

  return { w, key, record, paidId: paid.data.orderId,
    id: await reservedOf(w, key) };
};

// The orders store, its every written key noted in `w.wrote`.
const noted = (w) => pausedAt(w.stores.orders, (method, key) => {
  w.wrote.push(key);

  return false;
}, async () => {});

// A legacy lock (lib/attempts.mjs before phase 5), in its shape.
const LEGACY = (from, at, busy) => ({
  token: "legacy-token", at: at.toISOString(), busy, from,
});
const legacy = (w, key, from, { age = 20 * SECOND, busy = true } = {}) =>
  w.stores.orders.set(`attempt/${key}`, LEGACY(from,
    new Date(Date.now() - age), busy));

// A gift card hold made before the base: spent with no record's tag.
const untaggedHold = async (w, key, amount) => {
  const id = await reserveOrderId(w.stores, key,
    (n) => orderId(key, NOW, n), NOW);

  await spendCredit(w.stores, PAT, { orderId: id, amount, now: NOW,
    kind: GIFT_CARD });

  return id;
};

describe("checkout on the job base, criteria 18 to 36", () => {
  beforeEach((t) => {
    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, () => {});
    }
  });

  it("18. A card checkout cut after Square took the payment, with no"
    + " retry, is recorded by the sweep once `PAGE_GRACE` has passed, its"
    + " confirmation sent by the jobs, and `pickup.lapsed` raised when its"
    + " time was dropped", async () => {
    for (const dropped of [false, true]) {
      const w = await world();
      const key = keyOf(62);

      await lostAfterPay(w, key);

      const before = mailTo(w, PAT);

      await sweep(w, PAGE_GRACE + MINUTE, { env: dropped ? DROPPED : {} });
      assert.ok(await recordOf(w, key), "recorded by the sweep");
      assert.equal(await chargesOf(key), 1, "charged once");
      assert.equal(mailTo(w, PAT) - before, 1, "its confirmation sent");
      assert.equal(alerts(w, "pickup.lapsed"), dropped ? 1 : 0,
        dropped ? "the dropped time raised" : "no lapse");
      assert.equal((await jobOf(w, key))?.end?.status, "done");
    }
  });

  it("19. A checkout cut before any payment, with no retry, has its holds"
    + " given back by the sweep and its record ended `unpaid`, with no"
    + " order", async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(63);

    await cutBeforePay(w, key, partial(key));

    const id = await reservedOf(w, key);

    assert.equal(await heldOn(w, PAT, id), 1_000, "the holds spent");
    await sweep(w);
    assert.equal(await heldOn(w, PAT, id), 0, "the holds given back");
    assert.equal((await jobOf(w, key))?.end?.reason, "unpaid");
    assert.equal(await recordOf(w, key), null, "no order");
    assert.equal(await chargesOf(key), 0);
  });

  it("20. A Venmo capture cut after PayPal captured is recorded by the"
    + " sweep, and an approved checkout the customer never returned to is"
    + " captured and recorded through the job", async (t) => {
    await t.test("cut after the capture", { todo: "PayPal's answer to"
      + " reading an order it has captured (GET /v2/checkout/orders/{id},"
      + " status COMPLETED) is not recorded, so the sweep's look cannot be"
      + " answered" }, () => {});

    await t.test("approved and never returned to", async () => {
      const w = await world();
      const key = keyOf(64);
      const made = await send(w, order(key, { payment: VENMO }));

      const paypal = approvedPaypal(w);
      // Past PayPal's own last change to the order, which the rescue
      // reads on the business clock.
      const { updatedAt } = await paypal.getOrder(made.data.paypalOrderId);
      const now = new Date(Date.parse(updatedAt) + PAGE_GRACE + MINUTE);

      assert.equal(made.status, 200, made.text);
      await sweep(w, PAGE_GRACE + MINUTE, { paypal, now });
      assert.equal(capturesOf(w, made.data.paypalOrderId), 1, "captured");
      assert.ok(await recordOf(w, key), "recorded");

      const record = await jobOf(w, key);

      assert.deepEqual(record?.terms, { attempt: 1, stage: "capture" },
        "through the job");
      assert.equal(record?.end?.status, "done");
    });
  });

  it("21. The sweep leaves a record alone until its last write is"
    + " `PAGE_GRACE` old", async () => {
    const w = await world();
    const key = keyOf(65);

    await lostAfterPay(w, key);

    const kept = await jobOf(w, key);

    assert.ok(kept, "the record kept");
    await sweep(w, PAGE_GRACE - MINUTE);
    assert.deepEqual(await jobOf(w, key), kept, "left alone");
    assert.equal(await recordOf(w, key), null);
    await sweep(w, PAGE_GRACE + MINUTE);
    assert.ok(await recordOf(w, key), "recorded once it is old enough");
  });

  // A card checkout with gift card money cut once at every write, then
  // settled by the page's retry or, with none, by the sweep; `check`
  // holds each settled world to one of the money criteria.
  const settled = async (check) => {
    for (const by of ["retry", "sweep"]) {
      await everyWriteCut(() => world({ giftCard: 1_000 }),
        (w, stores) => send(w, partial(keyOf(66)), { stores }),
        async (w, { cut, mode }) => {
          const key = keyOf(66);

          if (cut !== null && by === "retry") {
            await lapse(w, key);
            await send(w, partial(key));
          } else if (cut !== null) {
            await sweep(w);
          }
          await check(w, key, `cut ${cut} (${mode}), then the ${by}`);
        });
    }
  };

  it("22. Never charged twice: in every cut test the fake processors hold"
    + " at most one completed payment per order id and one capture per"
    + " PayPal order", SLOW, async () => {
    await settled(async (w, key, what) => {
      assert.ok(await chargesOf(key) <= 1, `${what}: charged twice`);
      for (const paypalOrderId of new Set(w.captures)) {
        assert.ok(capturesOf(w, paypalOrderId) <= 1, what);
      }
    });
  });

  it("23. Never a paid order unrecorded: in every cut test, once the retry"
    + " or the sweep has run, each payment the fakes hold has its record",
  SLOW, async () => {
    await settled(async (w, key, what) => {
      if (await chargesOf(key)) {
        assert.ok(await recordOf(w, key), `${what}: paid, unrecorded`);
      }
    });
  });

  it("24. Never a balance spent without an order: in every cut test, once"
    + " the answer, the retry or the sweep has settled it, an order id"
    + " with no record holds nothing on any ledger", SLOW, async () => {
    await settled(async (w, key, what) => {
      const id = await reservedOf(w, key);

      if (id && !(await recordOf(w, key))) {
        assert.equal(await heldOn(w, PAT, id), 0, `${what}: spent, no order`);
      }
    });
  });

  it("25. A record past `pay` and a day old is not abandoned: it parks"
    + " `refused-late` with its holds kept, and the farm is told once",
  async () => {
    const { w, key } = await parkedLate(keyOf(67), { giftCard: 1_000 });
    const id = await reservedOf(w, key);

    assert.equal(await heldOn(w, PAT, id), 1_000, "its holds kept");
    await sweep(w, DAY + 2 * HOUR);
    assert.equal((await jobOf(w, key))?.end ?? null, null, "not ended");
    assert.equal(await heldOn(w, PAT, id), 1_000);
    assert.equal(alerts(w, LATE), 1, "told once");
  });

  it("26. A record parked at `tries` before `pay` has its holds given back"
    + " a day after `createdAt`, and none of a recorded order's", SLOW,
  async () => {
    const { w, id, paidId } = await parkedAtTries();

    assert.equal(await heldOn(w, PAT, id), 1_000, "still held, parked");
    await sweep(w, DAY + HOUR);
    assert.equal(await heldOn(w, PAT, id), 0, "given back a day on");
    assert.equal(await heldOn(w, PAT, paidId), 1_000,
      "the recorded order's kept");
  });

  it("27. A request under a later attempt meeting a record parked"
    + " `refused-late`, and any request meeting one parked at `tries`,"
    + " answers 503 with the words for an unreachable processor and"
    + " changes nothing", SLOW, async () => {
    const late = await parkedLate(keyOf(68), { giftCard: 1_000 });
    const lateKeys = keysOf(late.w.stores.orders);
    const later = await send(late.w, partial(late.key, { attempt: 2 }));

    assert.equal(later.status, 503, later.text);
    assert.equal(later.data.message, UNREACHABLE);
    assert.deepEqual(await jobOf(late.w, late.key), late.record);
    assert.deepEqual(keysOf(late.w.stores.orders), lateKeys);
    assert.equal(await chargesOf(late.key), 0);

    const tries = await parkedAtTries();
    const triesKeys = keysOf(tries.w.stores.orders);

    for (const attempt of [1, 2]) {
      const met = await send(tries.w, partial(tries.key, { attempt }));

      assert.equal(met.status, 503, `attempt ${attempt}: ${met.text}`);
      assert.equal(met.data.message, UNREACHABLE);
      assert.deepEqual(await jobOf(tries.w, tries.key), tries.record);
      assert.deepEqual(keysOf(tries.w.stores.orders), triesKeys);
    }
  });

  it("28. A busy `attempt/<key>` under 12 s old is waited for. One older,"
    + " or not busy, is adopted: `state.holder` is the hash of its `from`,"
    + " `holder` deletes it, and the order is placed as any retry is",
  async (t) => {
    await t.test("busy and fresh: waited for", async () => {
      const w = await world();
      const key = keyOf(69);

      await legacy(w, key, PAT, { age: SECOND });
      setTimeout(() => w.stores.orders.delete(`attempt/${key}`), 300);

      const started = Date.now();
      const served = await send(w, order(key));

      assert.ok(Date.now() - started >= 250, "it waited");
      assert.equal(served.status, 200, served.text);
      assert.equal(await chargesOf(key), 1);
    });

    for (const [what, options] of [
      ["busy and older", { age: 20 * SECOND, busy: true }],
      ["fresh and not busy", { age: SECOND, busy: false }],
    ]) {
      await t.test(`${what}: adopted`, async () => {
        const w = await world();
        const key = keyOf(70);
        const holders = [];
        const jobs = pausedAt(w.stores.jobs, (method, path, value) => {
          if (path === PATH(key)) holders.push(value?.state?.holder);

          return false;
        }, async () => {});

        await legacy(w, key, LEE, options);

        const served = await send(w, order(key),
          { stores: { ...w.stores, jobs } });

        assert.equal(served.status, 200, served.text);
        assert.ok(holders.includes(hashOf(LEE)), "the hash of its `from`");
        assert.equal(await w.stores.orders.get(`attempt/${key}`), null,
          "deleted");
        assert.ok(await recordOf(w, key), "placed");
        assert.equal(await chargesOf(key), 1);
      });
    }
  });

  it("29. A hold made before the base, with no `createdAt` tag, is given"
    + " back to another account's retry by `holder`, levelled and tagged"
    + " by the next record's `ready`, and otherwise given back by"
    + " `sweepStrandedCredit` a day on", async (t) => {
    await t.test("another account's retry", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(71);
      const id = await untaggedHold(w, key, 1_000);

      await legacy(w, key, PAT, { busy: false });

      const retry = await send(w, order(key, { attempt: 2 }),
        { cookie: await cookieOf(w.stores, LEE) });

      assert.equal(retry.status, 200, retry.text);
      assert.equal(await heldOn(w, PAT, id), 0, "Pat's hold given back");
    });

    await t.test("levelled and tagged by `ready`", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(72);
      const id = await untaggedHold(w, key, 500);
      const failed = await send(w, partial(key), { square: down(w) });

      assert.equal(failed.status, 503, failed.text);
      assert.equal(await heldOn(w, PAT, id), 1_000, "levelled");
      // Tagged with the record's `createdAt`, the sweep's ending gives
      // it back as the record's own.
      await sweep(w);
      assert.equal(await heldOn(w, PAT, id), 0, "tagged: given back");
    });

    await t.test("no retry: `sweepStrandedCredit` a day on", async () => {
      const w = await world({ giftCard: 1_000 });
      const id = await untaggedHold(w, keyOf(73), 1_000);

      await sweep(w, DAY + HOUR, { now: new Date(NOW.getTime() + DAY + HOUR) });
      assert.equal(await heldOn(w, PAT, id), 0);
    });
  });

  it("30. No code writes an `attempt/` record, and `sweepAttempts` deletes"
    + " only those left from before phase 5", async () => {
    const runs = [
      [{}, order(keyOf(74))],
      [{ giftCard: 3_000 }, order(keyOf(75), { payment: { method: "credit" },
        claimedTotal: 0, use: { giftCard: true } })],
      [{}, order(keyOf(76), { payment: VENMO })],
    ];

    for (const [setup, payload] of runs) {
      const w = { ...await world(setup), wrote: [] };

      await send(w, payload, { stores: { ...w.stores, orders: noted(w) } });
      await send(w, order(keyOf(77)), { square: down(w),
        stores: { ...w.stores, orders: noted(w) } });
      assert.deepEqual(w.wrote.filter((key) => key.startsWith("attempt/")),
        [], "no `attempt/` record written");
    }

    const w = await world();
    const old = keyOf(78);

    await w.stores.orders.set(`attempt/${old}`, LEGACY(PAT,
      new Date(NOW.getTime() - 2 * DAY), false));
    await send(w, order(keyOf(79)), { square: down(w) });

    const others = keysOf(w.stores.orders)
      .filter((key) => !key.startsWith("attempt/"));

    await sweep(w, PAGE_GRACE - MINUTE);
    assert.equal(await w.stores.orders.get(`attempt/${old}`), null,
      "the leftover deleted");
    assert.deepEqual(keysOf(w.stores.orders), others, "nothing else");
  });

  it("31. The customer's retry of the same attempt and stage of a checkout"
    + " parked `refused-late` passes the park and runs `pay` again under"
    + " the same keys: a payment Square or PayPal holds is recorded and"
    + " answered 200 with today's body, and with none it answers as a"
    + " fresh run of that attempt does, charging once", async (t) => {
    await t.test("a payment Square holds", async () => {
      const { w, key, payload } = await parkedLate(keyOf(26),
        { held: true });
      const retry = await send(w, payload);

      assert.deepEqual(answerOf(retry), TODAY.sameAgain);
      assert.equal(await chargesOf(key), 1, "charged once");
      assert.ok(await recordOf(w, key));
    });

    await t.test("a payment PayPal holds", { todo: "PayPal's answer to"
      + " reading an order it has captured (GET /v2/checkout/orders/{id},"
      + " status COMPLETED) is not recorded" }, () => {});

    await t.test("none", async () => {
      const { w, key, payload } = await parkedLate(keyOf(1));
      const retry = await send(w, payload);

      assert.deepEqual(answerOf(retry), TODAY.card);
      assert.equal(await chargesOf(key), 1, "charged once");
    });
  });

  it("32. After that retry the record holds no `parked`, `tries` 0, its"
    + " `errors` and `latePassed`. The farm's `job.checkout.refused-late`"
    + " alert was raised once and is not raised again, and once the run"
    + " ends, `jobs stuck` no longer lists the record", async () => {
    const { w, key, payload, record } = await parkedLate(keyOf(80),
      { giftCard: 1_000 });
    const { lines: before } = await farm(w, "stuck", [], DAY + 2 * HOUR);

    assert.ok(before.join("\n").includes(key), "listed while parked");

    const retry = await send(w, payload);
    const after = await jobOf(w, key);

    assert.equal(retry.status, 200, retry.text);
    assert.equal(after.parked ?? null, null, "no `parked`");
    assert.equal(after.tries, 0);
    assert.ok(after.errors?.length, "errors kept");
    assert.deepEqual(after.errors.slice(0, record.errors.length),
      record.errors);
    assert.ok(after.latePassed, "`latePassed`");
    assert.equal(alerts(w, LATE), 1, "raised once");

    const { lines } = await farm(w, "stuck", [], DAY + 2 * HOUR);

    assert.ok(!lines.join("\n").includes(key), lines.join("\n"));
  });

  it("33. The retry cut at every write, then retried again, ends as an"
    + " uncut retry does: one charge, one record, the balances spent"
    + " once. A retry taken over stops at its next write and charges"
    + " nothing", SLOW, async (t) => {
    await t.test("cut at every write", () => everyWriteCut(
      async () => (await parkedLate(keyOf(81), { giftCard: 1_000 })).w,
      (w, stores) => send(w, partial(keyOf(81)), { stores }),
      async (w, { cut, mode, first }) => {
        const key = keyOf(81);
        const what = `cut ${cut} (${mode})`;
        let last = first;

        if (cut !== null) {
          await lapse(w, key);
          last = await send(w, partial(key));
        }
        assert.equal(last.status, 200, `${what}: ${last.text}`);
        await moneyHolds(w, key, what);
        assert.equal(await chargesOf(key), 1, what);
        assert.ok(await recordOf(w, key), what);
        assert.equal(await heldOn(w, PAT, await reservedOf(w, key)), 1_000,
          `${what}: spent once`);
      }));

    await t.test("taken over", async () => {
      const { w, key, payload } = await parkedLate(keyOf(82),
        { giftCard: 1_000 });
      let took = null;
      let charged = 0;
      const counted = { ...w.square, createPayment: async (...args) => {
        charged += 1;

        return w.square.createPayment(...args);
      } };
      const jobs = pausedAt(w.stores.jobs, (method, path, value) =>
        path === PATH(key) && Boolean(value?.latePassed), async () => {
        await lapse(w, key);
        took = await send(w, payload);
      });

      await send(w, payload, { square: counted,
        stores: { ...w.stores, jobs } }).catch(() => null);
      assert.ok(took, "taken over");
      assert.equal(took.status, 200, took.text);
      assert.equal(charged, 0, "the stale retry charged nothing");
      assert.equal(await chargesOf(key), 1);
    });
  });

  it("34. A retry that passed the park and then failed transiently is"
    + " retried by the next request or finished by the sweep through"
    + " `recall`, and the sweep never parks it `refused-late` again",
  async (t) => {
    await t.test("retried by the next request", async () => {
      const { w, key, payload } = await parkedLate(keyOf(83),
        { giftCard: 1_000 });
      const failed = await send(w, payload, { square: down(w) });

      assert.equal(failed.status, 503, failed.text);
      assert.ok((await jobOf(w, key)).latePassed, "it passed the park");
      await lapse(w, key);

      const again = await send(w, payload);

      assert.equal(again.status, 200, again.text);
      assert.equal(await chargesOf(key), 1);
      assert.equal(alerts(w, LATE), 1, "told once");
    });

    await t.test("finished by the sweep", async () => {
      const { w, key, payload } = await parkedLate(keyOf(84),
        { giftCard: 1_000 });

      await send(w, payload, { stores: { ...w.stores,
        orders: lostRecord(w) } }).catch(() => null);
      assert.equal(await chargesOf(key), 1, "Square took the payment");
      await sweep(w, DAY + 2 * HOUR);
      assert.ok(await recordOf(w, key), "finished through `recall`");
      assert.notEqual((await jobOf(w, key))?.parked?.reason, "refused-late",
        "not parked again");
      assert.equal(alerts(w, LATE), 1, "told once");
      assert.equal(await chargesOf(key), 1);
    });
  });

  it("35. Two sessions retrying the same parked attempt at once: one"
    + " passes the park and runs, the other waits and is answered 200 from"
    + " the record, or 503 with `IN_FLIGHT`, and the processor holds one"
    + " payment", async () => {
    const { w, key, payload } = await parkedLate(keyOf(85),
      { giftCard: 1_000 });
    let open;
    let reached;
    const opened = new Promise((resolve) => { open = resolve; });
    const inside = new Promise((resolve) => { reached = resolve; });
    const slow = { ...w.square, createPayment: async (...args) => {
      reached();
      await opened;

      return w.square.createPayment(...args);
    } };
    const first = send(w, payload, { square: slow });

    await inside;
    setTimeout(open, 300);

    const second = await send(w, payload,
      { cookie: await cookieOf(w.stores, PAT) });
    const ran = await first;

    assert.equal(ran.status, 200, ran.text);
    if (second.status === 200) {
      assert.equal(second.text, ran.text, "answered from the record");
    } else {
      assert.equal(second.status, 503, second.text);
      assert.equal(second.data.message, IN_FLIGHT);
    }
    assert.equal(await chargesOf(key), 1, "one payment");
  });

  it("36. The sweep changes nothing on a record parked `refused-late`, and"
    + " `jobs resume checkout <key>` passes it for the farm as it does any"
    + " park", async () => {
    const { w, key, record } = await parkedLate(keyOf(86),
      { giftCard: 1_000 });
    const id = await reservedOf(w, key);

    // Both clocks a day on: the stranded-credit sweep gives the holds
    // back (R2-4), and the record stays as it was.
    await sweep(w, DAY + 2 * HOUR,
      { now: new Date(NOW.getTime() + DAY + 2 * HOUR) });
    assert.deepEqual(await jobOf(w, key), record, "the sweep changed nothing");
    assert.equal(await heldOn(w, PAT, id), 0, "the holds back at a day");
    assert.equal(await leftOn(w, PAT), 1_000);

    const { result } = await farm(w, "resume", ["checkout", key],
      DAY + 3 * HOUR);
    const after = await jobOf(w, key);

    assert.ok(!result?.error, String(result?.error));
    assert.equal(after?.parked ?? null, null, "the park passed");
    assert.ok(after?.end, "and run to its end");
  });
});
