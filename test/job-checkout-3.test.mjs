// Criteria tests for round 2 of phase 5 of #1044 (checkout on the job
// base, pull request #1078): a payment taken whose order was never
// recorded, criteria R2-1 to R2-5, one test each, named for it. Written
// from the criteria before the fix, by an agent that does not build it.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { jobsCommand } from "../bin/jobs.mjs";
import {
  CREDIT, GIFT_CARD, grantCredit, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { fakeId, recordedWhere } from "../netlify/functions/lib/fake.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { guideFor } from "../netlify/functions/lib/job-guide.mjs";
import * as realPaypal from "../netlify/functions/lib/paypal.mjs";
import { paymentsOf } from "../netlify/functions/lib/records.mjs";
import {
  CARD, DAY, DECLINED, ENV, MINUTE, NOW, PAGE_GRACE, PAT, SECOND, VENMO,
  alertsOf, approvedPaypal, captureOf, capturesOf, chargesOf, cutStores,
  down, farm, heldOn, jobOf, keyOf, keysOf, lapse, leftOn, lostRecord,
  order, PATH, recordOf, refusedPayment, reservedOf, send, sweep, world,
} from "./job-checkout-kit.mjs";

const SLOW = { timeout: 1_800_000 };
const HOUR = 60 * MINUTE;
const LATE = "job.checkout.refused-late";
// The jobs run over three days: past the page's grace, then each day.
const SWEEPS = [PAGE_GRACE + MINUTE, DAY + HOUR, 2 * DAY + HOUR,
  3 * DAY + HOUR];
// $20 as the farm's order notice writes money (lib/templates.mjs,
// `farmOrderPlaced`, through `dollars`, pinned by test/orders.test.mjs,
// "New order ...: $55"), and the order's figures as bare cents (its
// subtotal, total and balance part), which the farm could read as dollars.
const TWENTY = /\$20(?![\d.])/;
const CENTS = /\b(?:3000|2000|1000)\b/;
// The refusals `ready` makes after the spend, each by the payment.
const REFUSED = {
  "no-card": { method: "card" },
  choose: { method: "credit" },
  "no-paypal-order": { method: "venmo", stage: "capture" },
  "venmo-stage": { method: "venmo", stage: "later" },
};

// PayPal's read of an order it has captured (GET
// /v2/checkout/orders/{id}, 200, status COMPLETED), which the fake
// answers for an order it captured. Not recorded yet: a test that
// needs it is todo until it is, and runs as soon as it is.
const COMPLETED_READ = (() => {
  try {
    return recordedWhere("paypal", "order read completed",
      (r) => r.request.method === "GET" && r.status === 200
        && r.response?.status === "COMPLETED");
  } catch {
    return null;
  }
})();
const NEEDS_READ = COMPLETED_READ ? false : "PayPal's answer to reading"
  + " an order it has captured (GET /v2/checkout/orders/{id} on a sandbox"
  + " order after its capture, 200, status COMPLETED) is not recorded:"
  + " record it with bin/fixtures/record, and have the fake answer it for"
  + " an order it captured";
const readRecorded = () => assert.ok(COMPLETED_READ, NEEDS_READ);

// The business clock `ms` after NOW.
const at = (ms) => new Date(NOW.getTime() + ms);

// Pat's order of one chicken, $10 of it gift card money: $20 to pay.
const partial = (key, over = {}) => order(key, {
  claimedTotal: 2_000, use: { giftCard: true }, ...over,
});

// The capture request of a stranded submission `s`.
const capture = (s, over = {}) => partial(s.key, {
  payment: captureOf(s.paypalOrderId), ...over,
});

// The orders store with every write of an order's record failing.
const lost = (w) => ({ ...w.stores, orders: lostRecord(w) });

// PayPal that cannot be reached: our own driver, every call refused
// before it leaves the machine, as a network down.
const PAYPAL_SANDBOX = {
  PAYPAL_ENV: "sandbox", PAYPAL_CLIENT_ID: "test-only-id",
  PAYPAL_CLIENT_SECRET: "test-only-secret",
};
const unreachable = (w) => ({
  ...w.paypal,
  getOrder: (id, options = {}) => realPaypal.getOrder(id, {
    ...options, env: PAYPAL_SANDBOX, fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  }),
});
const READS = {
  unreachable, approved: approvedPaypal, fake: (w) => w.paypal,
};

// The farm's `jobs resume checkout <key>`, at the stranded submission's
// time, on `stores`. -> the lines it printed
const resumeBy = async (s, stores = s.w.stores) => {
  const lines = [];

  await lapse(s.w, s.key, s.ms + MINUTE);
  await jobsCommand("resume", ["checkout", s.key], {
    stores, out: (line) => lines.push(String(line)),
    clock: () => new Date(Date.now() + s.ms + PAGE_GRACE),
    now: at(s.ms), by: "farmhand", env: ENV, mail: s.w.box.mail,
    confirm: async () => true,
  }).catch(() => null);

  return lines;
};

// The follow-ups of a stranded submission `s`, each on `stores`: the
// customer's retry, the jobs run at its next time, the farm's resume.
const STEPS = {
  retry: async (s, stores) => {
    await lapse(s.w, s.key, s.ms + MINUTE);
    await send(s.w, capture(s), { stores }).catch(() => null);
  },
  sweep: async (s, stores) => {
    s.ms = SWEEPS[Math.min(s.day, SWEEPS.length - 1)];
    s.day += 1;
    await sweep(s.w, s.ms, { now: at(s.ms), stores }).catch(() => null);
  },
  resume: (s, stores) => resumeBy(s, stores),
};

// The rest of the three days' sweeps.
const sweepOut = async (s, stores = s.w.stores) => {
  while (s.day < SWEEPS.length) await STEPS.sweep(s, stores);
};

// The capture request of a Venmo submission with its `cut`th write cut
// by `mode`. -> { s, hit, stranded }, `stranded` when PayPal captured
// and no order is recorded.
const captureCut = async (key, cut, mode = "throw") => {
  const w = await world({ giftCard: 1_000 });
  const made = await send(w, partial(key, { payment: VENMO }));
  const s = { w, key, paypalOrderId: made.data.paypalOrderId, ms: 0,
    day: 0, cut };
  const once = cutStores(w.stores, cut, mode);

  await send(w, capture(s), { stores: once.stores }).catch(() => null);
  s.id = await reservedOf(w, key);
  s.captureId = fakeId("FAKE-CAPTURE", s.paypalOrderId);

  return { s, hit: once.hit(), stranded: capturesOf(w, s.paypalOrderId) > 0
    && !(await recordOf(w, key)) };
};

// A Venmo payment PayPal captured whose order was never recorded: the
// first cut of the capture request that leaves one. -> the submission
const stranded = async (key) => {
  for (let cut = 1; cut < 60; cut += 1) {
    const { s, hit, stranded: left } = await captureCut(key, cut);

    if (left) return s;
    if (!hit) break;
  }
  throw new Error("No cut of the capture request strands a capture");
};

// What a kept checkout needs to record its order: its Venmo checkout
// and its placing copy.
const neededBy = (w, key) => keysOf(w.stores.orders).filter((k) =>
  k === `placing/${key}` || k.startsWith(`checkout/${key}`));

// The farm's alerts that name every one of `terms`.
const naming = (w, terms) => w.box.sent.filter((m) => {
  const text = JSON.stringify(m);

  return String(m.subject || "").startsWith("Site alert")
    && terms.every((term) => (term instanceof RegExp ? term.test(text)
      : text.includes(term)));
});

// Recorded once with its payment, the balances spent once, or the job
// parked, not ended, with the farm alerted (R2-2).
const recordedOnce = async (s, recorded, what) => {
  assert.equal(paymentsOf(recorded)
    .filter((p) => p.paypalOrderId === s.paypalOrderId).length, 1,
  `${what}: the capture not recorded once`);
  assert.equal(keysOf(s.w.stores.orders)
    .filter((k) => k.startsWith("order/")).length, 1,
  `${what}: more than one order recorded`);
  assert.equal(await heldOn(s.w, PAT, s.id), 1_000,
    `${what}: the gift card money spent for the order`);
  assert.equal(await leftOn(s.w, PAT), 0, `${what}: the money left`);
};
const capturedHolds = async (s, what) => {
  const recorded = await recordOf(s.w, s.key);

  if (recorded) return recordedOnce(s, recorded, what);

  const record = await jobOf(s.w, s.key);

  assert.ok(record && !record.end, `${what}: the job ended ${
    record?.end?.reason} with the capture and no order`);
  assert.ok(record.parked, `${what}: neither recorded nor parked`);
  assert.ok(naming(s.w, [s.key]).length + naming(s.w, [s.id]).length > 0,
    `${what}: parked and the farm not alerted`);

  return null;
};

// A stranded submission's world settled by `mix`, its first follow-up
// with its `second`th write cut when one is given. -> whether that
// write was reached
const settled = async (s, mix, second, what) => {
  const once = second ? cutStores(s.w.stores, second) : null;

  for (const [i, step] of mix.entries()) {
    await STEPS[step](s, i === 0 && once ? once.stores : s.w.stores);
  }
  await sweepOut(s);
  await capturedHolds(s, what);

  return once ? once.hit() : false;
};

// Every second cut of a stranded first cut: each write of the first
// follow-up cut in turn, on a fresh world.
const doubled = async (first, mix, what) => {
  for (let second = 1, hit = true; hit; second += 1) {
    const again = await captureCut(first.key, first.cut);

    hit = await settled(again.s, mix, second,
      `${what}, then write ${second} of its first follow-up cut`);
  }
};

// Every cut of the capture request by `mode` that strands the capture,
// settled by `mix`: uncut, and with a throw each cut once more.
const eachCut = async (key, mix, mode) => {
  for (let cut = 1, hit = true; hit; cut += 1) {
    const first = await captureCut(key, cut, mode);
    const what = `${mix.join(", ")} after cut ${cut} (${mode})`;

    hit = first.hit;
    if (first.stranded) await settled(first.s, mix, null, what);
    if (first.stranded && mode === "throw") {
      await doubled(first.s, mix, what);
    }
  }
};

// Whether R2-3's facts hold for a run that met a captured payment it
// could not record: the holds kept, the job parked and not ended, and
// an alert naming the order, the payment and its amount.
const keptForFarm = async (w, key, { id, paymentId }, what) => {
  const record = await jobOf(w, key);

  assert.equal(await recordOf(w, key), null, `${what}: recorded`);
  assert.equal(await heldOn(w, PAT, id), 1_000,
    `${what}: the holds for the order given back`);
  assert.equal(record?.end ?? null, null,
    `${what}: the job ended ${record?.end?.reason}`);
  assert.ok(record?.parked, `${what}: the job not parked`);
  const named = naming(w, [id, paymentId, TWENTY]);

  assert.ok(named.length > 0,
    `${what}: no alert names the order, the payment and its amount`);
  assert.ok(named.every((m) => !CENTS.test(JSON.stringify(m))),
    `${what}: the amount in bare cents`);
};
const recordedOrKept = async (s, what) => {
  const recorded = await recordOf(s.w, s.key);

  if (recorded) return recordedOnce(s, recorded, what);

  return keptForFarm(s.w, s.key, { id: s.id, paymentId: s.captureId },
    what);
};

// The payment the fake Square holds for our order id.
const squarePaymentOf = async (w, id) => {
  const ours = [...w.made].filter(([, orderId]) => orderId === id);

  for (const [squareOrderId] of ours) {
    const tender = ((await fakeSquare.getOrder(squareOrderId)).tenders
      || [])[0];

    if (tender) return tender.payment_id;
  }

  return null;
};

// The job's record parked as the farm's tries would leave it.
const parkAs = async (w, key, reason) => {
  const record = await jobOf(w, key);

  await w.stores.jobs.set(PATH(key), {
    ...record,
    claim: record.claim
      ? { ...record.claim, until: new Date(Date.now() - MINUTE)
        .toISOString() } : record.claim,
    parked: { reason, step: "pay", at: record.updatedAt, detail: {} },
  });
};

// The sweeps of `plan`, each `[ms, read]`, with what the kept checkout
// needs checked after each while the job is not ended. -> how many
// sweeps met the job kept
const keptThrough = async (s, needed, plan) => {
  let kept = 0;

  for (const [ms, read] of plan) {
    await sweep(s.w, ms, { now: at(ms), paypal: READS[read](s.w) });

    const record = await jobOf(s.w, s.key);

    if (record?.end) return kept;
    kept += 1;
    assert.deepEqual(neededBy(s.w, s.key), needed,
      `${Math.round(ms / HOUR)} hours on, PayPal ${read}, the job ${
        record?.parked?.reason ?? "open"}`);
  }

  return kept;
};

// The stores with what stood at each end of the job's record logged:
// after every write to its record or its placing copy, in order, what
// it read back.
const watchEnds = (w, key) => {
  const log = [];
  const placing = `placing/${key}`;
  const after = (store, note) => ({
    ...store,
    ...Object.fromEntries(["set", "create", "swap", "delete"].map(
      (method) => [method, async (k, ...rest) => {
        const out = await store[method](k, ...rest);

        await note(k);

        return out;
      }])),
  });
  const noteEnd = async (k) => {
    const end = k === PATH(key) ? (await w.stores.jobs.get(k))?.end : null;

    if (!end) return;
    log.push({ end: end.reason ?? end.status,
      placing: Boolean(await w.stores.orders.get(placing)) });
  };
  const notePlacing = async (k) => {
    if (k === placing) {
      log.push({ placing: Boolean(await w.stores.orders.get(k)) });
    }
  };

  return { log, stores: { ...w.stores, jobs: after(w.stores.jobs, noteEnd),
    orders: after(w.stores.orders, notePlacing) } };
};

// Every end the log shows found the placing copy gone, or saw it go
// before anything wrote it again, and `reason` was among them.
const placingGone = (log, reason) => {
  assert.ok(log.some((e) => e.end === reason),
    `the job ended ${reason}: ${JSON.stringify(log)}`);
  log.forEach((entry, i) => {
    if (!entry.end || !entry.placing) return;

    const next = log.slice(i + 1).find((e) => !e.end);

    assert.equal(next?.placing, false,
      `the job ended ${entry.end} and its placing copy stayed`);
  });
};

// A card order recorded and its job not ended: the first cut of its
// request that leaves it so. -> the world
const recordedUnended = async (key) => {
  for (let cut = 1; cut < 60; cut += 1) {
    const w = await world({ giftCard: 1_000 });
    const once = cutStores(w.stores, cut);

    await send(w, partial(key), { stores: once.stores }).catch(() => null);
    if (await recordOf(w, key) && !(await jobOf(w, key))?.end) return w;
    if (!once.hit()) break;
  }
  throw new Error("No cut leaves an order recorded and its job open");
};

// Pat's order of one chicken with $5 of store credit and $10 of gift
// card money: $15 to pay.
const bothKinds = (key) => order(key, {
  claimedTotal: 1_500, use: { credit: true, giftCard: true },
});
const withBoth = async () => {
  const w = await world({ giftCard: 1_000 });

  await grantCredit(w.stores, PAT, {
    amount: 500, from: { group: "vff", round: "2026-10-01", kind: "host" },
    now: NOW,
  });

  return w;
};

// A card order with both kinds held, Square down at the payment, then a
// day of the jobs: parked `refused-late`, the holds back.
const parkedWithBoth = async (key) => {
  const w = await withBoth();
  const first = await send(w, bothKinds(key), { square: down(w) });
  const id = await reservedOf(w, key);

  assert.equal(first.status, 503, "Square down at the payment");
  assert.equal(await heldOn(w, PAT, id), 1_500, "both kinds held");
  await sweep(w, SWEEPS[1], { now: at(SWEEPS[1]) });
  assert.equal((await jobOf(w, key))?.parked?.reason, "refused-late",
    "parked refused-late");
  assert.equal(await heldOn(w, PAT, id), 0, "the holds back at a day");
  assert.equal(await leftOn(w, PAT), 1_500, "back on the account");

  return { w, id };
};

describe("checkout on the job base, round 2 criteria R2-1 to R2-5", () => {
  beforeEach((t) => {
    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, () => {});
    }
  });

  it("R2-1. While a checkout job is kept and not ended, open or parked,"
    + " nothing deletes the checkout it needs to record its order, however"
    + " many days pass; once the job ends, the usual sweep takes it",
  SLOW, async (t) => {
    const late = SWEEPS.slice(1);
    const plans = {
      "open, then parked refused-late, PayPal unreachable": {
        plan: SWEEPS.map((ms) => [ms, "unreachable"]),
      },
      "parked refused-late, then PayPal answering": {
        plan: [[SWEEPS[0], "unreachable"], [SWEEPS[1], "unreachable"],
          [SWEEPS[2], "approved"], [SWEEPS[3], "fake"]],
      },
      "parked tries": {
        park: "tries",
        plan: [[SWEEPS[0], "approved"], ...late.map((ms, i) =>
          [ms, i % 2 ? "approved" : "fake"])],
      },
    };

    for (const [name, { plan, park }] of Object.entries(plans)) {
      await t.test(name, async () => {
        const s = await stranded(keyOf(201));
        const needed = neededBy(s.w, s.key);

        assert.ok(needed.includes(`placing/${s.key}`), "its placing copy");
        assert.ok(needed.some((k) => k.startsWith("checkout/")),
          "its Venmo checkout");
        if (park) await parkAs(s.w, s.key, park);
        assert.ok(await keptThrough(s, needed, plan) > 0, "kept a while");

        const end = 5 * DAY;
        const { lines } = await farm(s.w, "drop", ["checkout", s.key], end);

        assert.ok((await jobOf(s.w, s.key))?.end, `dropped: ${lines}`);
        await sweep(s.w, end + DAY, { now: at(end + DAY) });
        assert.deepEqual(neededBy(s.w, s.key), [], "swept once ended");
      });
    }
  });

  it("R2-2. A payment PayPal reports captured is never left without a"
    + " recorded order or a parked job and an alert: the capture's order"
    + " write cut at every boundary, single and double, then retries, three"
    + " days of sweeps and the farm's resume in any mix", {
    ...SLOW, todo: NEEDS_READ,
  }, async () => {
    readRecorded();

    const mixes = [["retry"], ["sweep"], ["resume"],
      ["retry", "sweep", "resume"], ["sweep", "retry", "resume"],
      ["resume", "retry", "sweep"]];

    for (const mix of mixes) {
      for (const mode of ["throw", "lose"]) {
        await eachCut(keyOf(202), mix, mode);
      }
    }
  });

  it("R2-3. A run that finds a captured payment it cannot record keeps"
    + " the account's holds for the order, parks the job without ending it,"
    + " and alerts the farm with the order id, the payment's id and its"
    + " amount, for Venmo and for Square", SLOW, async (t) => {
    const venmo = { todo: NEEDS_READ };

    await t.test("Venmo: the record cannot be written", venmo, async () => {
      readRecorded();

      const s = await stranded(keyOf(203));
      const stores = lost(s.w);

      await STEPS.retry(s, stores);
      await STEPS.sweep(s, stores);
      await STEPS.resume(s, stores);
      await sweepOut(s, stores);
      await STEPS.retry(s, stores);
      await keptForFarm(s.w, s.key, { id: s.id, paymentId: s.captureId },
        "Venmo, the record never written");
    });

    await t.test("Venmo: the checkout is gone", venmo, async () => {
      readRecorded();

      const s = await stranded(keyOf(204));

      for (const k of neededBy(s.w, s.key)
        .filter((name) => name.startsWith("checkout/"))) {
        await s.w.stores.orders.delete(k);
      }
      await STEPS.sweep(s, s.w.stores);
      await STEPS.resume(s, s.w.stores);
      await STEPS.retry(s, s.w.stores);
      await sweepOut(s);
      await recordedOrKept(s, "Venmo, the checkout gone");
    });

    await t.test("Venmo: the amounts differ", venmo, async () => {
      readRecorded();

      const s = await stranded(keyOf(205));

      await lapse(s.w, s.key, MINUTE);
      await send(s.w, capture(s, { qty: 2, claimedTotal: 4_500 }))
        .catch(() => null);
      await sweepOut(s);
      await STEPS.resume(s, s.w.stores);
      await recordedOrKept(s, "Venmo, the cart changed after the capture");
    });

    await t.test("Square: the record cannot be written", async () => {
      const w = await world({ giftCard: 1_000 });
      const s = { w, key: keyOf(206), ms: 0, day: 0 };
      const again = async () => {
        await lapse(w, s.key, s.ms + MINUTE);
        await send(w, partial(s.key), { stores: lost(w) }).catch(() => null);
      };

      await send(w, partial(s.key), { stores: lost(w) }).catch(() => null);
      assert.equal(await chargesOf(s.key), 1, "Square took the payment");
      await again();
      await sweepOut(s, lost(w));
      await again();

      const id = await reservedOf(w, s.key);

      await keptForFarm(w, s.key, { id, paymentId:
        await squarePaymentOf(w, id) }, "Square, the record never written");
    });

    await t.test("Square: the amounts differ", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(207);

      await send(w, partial(key), { stores: lost(w) }).catch(() => null);
      assert.equal(await chargesOf(key), 1, "Square took the payment");
      await lapse(w, key);
      await send(w, partial(key, { attempt: 2, qty: 2, claimedTotal: 4_500 }));
      await sweep(w, SWEEPS[0], { now: at(SWEEPS[0]) });

      const id = await reservedOf(w, key);

      await keptForFarm(w, key, { id, paymentId: await squarePaymentOf(w,
        id) }, "Square, $20 paid for a $45 order");
    });
  });

  it("R2-4. The farm's guide for a refused-late park says what is true of"
    + " the holds: back to the account a day after the checkout began,"
    + " spent again if the order is recorded, credit.unspent if spent"
    + " meanwhile, and the money may have moved", async (t) => {
    await t.test("the guide's words", () => {
      const guide = guideFor(LATE);
      const words = `${guide?.means} ${guide?.action}`;

      for (const term of [/store credit/i, /gift card/i, /\ba day\b/i,
        /\baccount\b/i, /\bback\b/i, /spent again/i, /credit\.unspent/,
        /may have moved/i]) {
        assert.match(words, term);
      }
      assert.doesNotMatch(words, /nothing was given back/i);
    });

    await t.test("the holds back at a day, spent again when recorded",
      async () => {
        const key = keyOf(208);
        const { w, id } = await parkedWithBoth(key);
        const retry = await send(w, bothKinds(key));
        const recorded = await recordOf(w, key);

        assert.equal(retry.status, 200, retry.text);
        assert.equal(recorded?.totals?.total, 1_500, "charged $15");
        assert.equal(await chargesOf(key), 1, "charged once");
        assert.equal(await heldOn(w, PAT, id), 1_500, "both spent again");
        assert.equal(await leftOn(w, PAT), 0, "nothing left");
        assert.equal(alertsOf(w, "credit.unspent").length, 0);
      });

    await t.test("spent meanwhile, the farm alerted credit.unspent",
      async () => {
        const key = keyOf(209);
        const { w } = await parkedWithBoth(key);

        for (const [kind, amount] of [[GIFT_CARD, 1_000], [CREDIT, 500]]) {
          await spendCredit(w.stores, PAT, { orderId: "NFF-2610-ELSEWH",
            amount, now: NOW, kind });
        }

        const retry = await send(w, bothKinds(key));

        assert.equal(retry.status, 200, retry.text);
        assert.ok(await recordOf(w, key), "recorded");
        assert.equal(alertsOf(w, "credit.unspent").length, 1,
          "the farm alerted credit.unspent");
      });
  });

  it("R2-5. When a checkout job ends, for any reason, its placing copy is"
    + " gone at once; a retry after a decline still works and is charged"
    + " the right amount", SLOW, async (t) => {
    await t.test("paid", async () => {
      const w = await world({ giftCard: 1_000 });
      const seen = watchEnds(w, keyOf(210));

      await send(w, partial(keyOf(210)), { stores: seen.stores });
      placingGone(seen.log, "done");
    });

    await t.test("declined, then a retry charged $20", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(211);
      const seen = watchEnds(w, key);
      const first = await send(w, partial(key, { payment: DECLINED }),
        { stores: seen.stores });

      assert.equal(first.status, 402, first.text);

      const retry = await send(w, partial(key, { attempt: 2, payment: CARD }),
        { stores: seen.stores });
      const recorded = await recordOf(w, key);
      const id = await reservedOf(w, key);

      assert.equal(retry.status, 200, retry.text);
      assert.equal(await chargesOf(key), 1, "charged once");
      assert.deepEqual(paymentsOf(recorded).filter((p) => p.via === "square")
        .map((p) => p.amount), [2_000], "charged $20");
      assert.equal(recorded?.totals?.total, 2_000, "an order of $20");
      assert.equal(await heldOn(w, PAT, id), 1_000, "the gift card once");
      assert.equal(await leftOn(w, PAT), 0, "nothing left");
      placingGone(seen.log, "done");
      placingGone(seen.log, "declined");
    });

    await t.test("unpaid", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(212);
      const seen = watchEnds(w, key);

      await send(w, partial(key), { square: down(w), stores: seen.stores });
      await sweep(w, SWEEPS[0], { now: at(SWEEPS[0]), stores: seen.stores });
      placingGone(seen.log, "unpaid");
    });

    await t.test("superseded", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(213);
      const seen = watchEnds(w, key);

      await send(w, partial(key), { square: down(w), stores: seen.stores });
      await lapse(w, key, 20 * SECOND);
      await send(w, partial(key, { attempt: 2 }), { stores: seen.stores });
      placingGone(seen.log, "superseded");
    });

    await t.test("failed", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(214);
      const seen = watchEnds(w, key);

      await send(w, partial(key), { stores: seen.stores,
        square: { ...w.square, createPayment: refusedPayment } });
      placingGone(seen.log, "failed");
    });

    await t.test("already", async () => {
      const key = keyOf(215);
      const w = await recordedUnended(key);
      const seen = watchEnds(w, key);

      await lapse(w, key, MINUTE);
      await send(w, partial(key), { stores: seen.stores });
      placingGone(seen.log, "already");
    });

    await t.test("refused after the spend", async () => {
      for (const [reason, payment] of Object.entries(REFUSED)) {
        const w = await world({ giftCard: 1_000 });
        const key = keyOf(216);
        const seen = watchEnds(w, key);
        const answer = await send(w, partial(key, { payment }),
          { stores: seen.stores });

        assert.equal(answer.status, 422, `${reason}: ${answer.text}`);
        assert.equal(await heldOn(w, PAT, await reservedOf(w, key)), 0,
          `${reason}: the holds given back`);
        placingGone(seen.log, reason);
      }
    });

    await t.test("abandoned a day on", async () => {
      const key = keyOf(217);
      const found = { w: null };

      // The first cut of the request that leaves the placing copy
      // written and the job not ended.
      for (let cut = 1; !found.w; cut += 1) {
        const w = await world({ giftCard: 1_000 });
        const once = cutStores(w.stores, cut);

        await send(w, partial(key), { stores: once.stores })
          .catch(() => null);
        assert.ok(once.hit(), "no cut leaves the placing copy");
        found.w = await w.stores.orders.get(`placing/${key}`)
          && !(await jobOf(w, key))?.end ? w : null;
      }

      const seen = watchEnds(found.w, key);

      await sweep(found.w, DAY + HOUR,
        { now: at(DAY + HOUR), stores: seen.stores });
      placingGone(seen.log, "abandoned");
    });
  });
});
