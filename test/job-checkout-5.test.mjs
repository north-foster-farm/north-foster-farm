// Criteria tests for round 3 of phase 5 of #1044 (checkout on the job
// base, pull request #1078): a payment the job finds but cannot record,
// criteria R3-1 to R3-5, and the `unrecorded` park of docs/
// resumable-jobs.md, "Checkout", criteria 42 to 45, one test each, named
// for it. Written from the criteria before the fix, by an agent that
// does not build it. The guards after them, named for the criterion and
// the mutant or finding each holds, are from the third looks of QA and
// security at a4ccbd04e, and QA's fourth at 53682c60c.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { CHECKOUT } from "../netlify/functions/lib/checkout-job.mjs";
import { jobsCommand } from "../bin/jobs.mjs";
import {
  getLedger, grantGiftCard,
} from "../netlify/functions/lib/credit.mjs";
import { recordedWhere } from "../netlify/functions/lib/fake.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { resumeJob } from "../netlify/functions/lib/job-base.mjs";
import { guideFor } from "../netlify/functions/lib/job-guide.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { TODAY } from "./job-checkout-cases.mjs";
import { faultyStore } from "./job-kit.mjs";
import {
  DAY, ENV, MINUTE, NOW, PAGE_GRACE, PAT, VENMO, captureOf, capturesOf,
  chargesOf, cookieOf, cutStores, down, farm, heldOn, jobOf, keyOf, keysOf,
  lapse, leftOn, lostRecord, moneyHolds, order, recordOf, reservedOf, send,
  sweep, world,
} from "./job-checkout-kit.mjs";

const SLOW = { timeout: 1_200_000 };
const HOUR = 60 * MINUTE;
const UNRECORDED = "job.checkout.unrecorded";
const SOMETHING = JSON.parse(TODAY.notRetryable.text).message;
const MOVED = JSON.parse(TODAY.balanceChanged.text).errors.total;
// $20 as the farm's order notice writes money (lib/templates.mjs,
// `farmOrderPlaced`, through `dollars`, pinned by test/orders.test.mjs,
// "New order ...: $55"), and the order's figures as bare cents (its
// subtotal, total and balance part), which the farm could read as dollars.
const TWENTY = /\$20(?![\d.])/;
const CENTS = /\b(?:3000|2000|1000)\b/;
// An address long enough that masking it twice shows, and its standard
// mask: the first three and last three characters of each part.
const LONG = "pat.longer@example.com";
const LONG_MASKED = "pat****ger@exa*****com";
const TWICE = /pat\*+@\*+com/;
// The drop's words for a checkout parked `unrecorded` (criterion 44),
// and today's for every other.
const HOLDS = (payment, amount) => "This checkout holds the customer's " +
  `payment ${payment} of ${amount}. Dropping it leaves that payment ` +
  "taken with no order until you refund it in Square or PayPal, and the " +
  "held store credit and gift card money go back to the account on the " +
  "next jobs run.";
const DROPPED = (key, payment, amount) => `Dropped the checkout job ${
  key}. The payment ${payment} of ${amount} stays taken until you ` +
  "refund it in Square or PayPal. The held balance goes back to the " +
  "account on the next jobs run.";
const UNDONE = "Nothing it did was undone.";

// PayPal's read of an order it has captured, which a Venmo look needs
// (test/job-checkout-3.test.mjs). Todo until it is recorded.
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

// Pat's order of one chicken, $10 of it gift card money: $20 to pay,
// at `attempt`.
const partial = (key, attempt = 1, over = {}) => order(key, {
  claimedTotal: 2_000, use: { giftCard: true }, attempt, ...over,
});

// The stores with every write of an order's record failing.
const lost = (w) => ({ ...w.stores, orders: lostRecord(w) });

// The farm's resume of the job (`jobs resume checkout <key>` hands the
// record to resumeJob), with the world's Square and PayPal: the CLI's
// own fake Square finds no payment (fake-square.mjs findPaid).
const resumed = async (w, key, stores = w.stores, ms = PAGE_GRACE + HOUR) => {
  await lapse(w, key, ms);

  const record = await jobOf(w, key);

  return resumeJob(stores, CHECKOUT, record, {
    clock: () => new Date(Date.now() + ms), now: () => at(ms),
    by: "farmhand", env: ENV, mail: w.box.mail,
    drivers: { square: w.square, paypal: w.paypal },
  }).catch((error) => ({ error }));
};

// The looks that find an earlier attempt's payment, each on `stores`.
const LOOKS = {
  "a later attempt": async (w, key, stores) => {
    await lapse(w, key);

    return send(w, partial(key, 2), { stores }).catch(() => null);
  },
  "the same attempt's retry": async (w, key, stores) => {
    await lapse(w, key);

    return send(w, partial(key), { stores }).catch(() => null);
  },
  "the sweep": (w, key, stores) => sweep(w, PAGE_GRACE + MINUTE,
    { now: at(PAGE_GRACE + MINUTE), stores }).catch(() => null),
  "`jobs resume`": (w, key, stores) => resumed(w, key, stores),
};

// Square took attempt 1's payment and its order's record was lost, Pat
// signed in at `email`.
const paidUnrecorded = async (key, email = PAT) => {
  const w = await world({ giftCard: 1_000, email });

  await send(w, partial(key, 1, { email }), { stores: lost(w) })
    .catch(() => null);
  assert.equal(await chargesOf(key), 1, "Square took the payment");
  assert.equal(await recordOf(w, key), null, "no order recorded");

  return w;
};

// The facts that hold whenever a payment exists, recorded or not yet:
// never two charges, never the holds back, never an ended job with no
// order.
const moneyMoved = async (w, key, what) => {
  const id = await reservedOf(w, key);
  const record = await jobOf(w, key);
  const recorded = await recordOf(w, key);

  assert.equal(await chargesOf(key), 1, `${what}: one charge`);
  assert.equal(await heldOn(w, PAT, id), 1_000, `${what}: the holds kept`);
  assert.equal(await leftOn(w, PAT), 0, `${what}: nothing given back`);
  if (!recorded) {
    assert.ok(record && !record.end,
      `${what}: the job ended ${record?.end?.reason} with no order`);
  }
};

// The payment the fake Square holds for our order id.
const squarePaymentOf = async (w, id) => {
  const ours = [...w.made].filter(([, made]) => made === id);

  for (const [squareOrderId] of ours) {
    const tender = ((await fakeSquare.getOrder(squareOrderId)).tenders
      || [])[0];

    if (tender) return tender.payment_id;
  }

  return null;
};

// The farm's `unrecorded` alert, as text.
const unrecordedAlert = (w) => w.box.sent
  .filter((m) => String(m.subject || "").includes(UNRECORDED))
  .map((m) => `${m.subject}\n${m.text || ""}\n${m.html || ""}`);

// A paid, unrecorded order whose found payment cannot be recorded by
// the customer's later attempt nor by a day of the jobs: parked
// `unrecorded`. -> { w, key, id, answer }
const parkedUnrecorded = async (key) => {
  const w = await paidUnrecorded(key);
  const answer = await LOOKS["a later attempt"](w, key, lost(w));

  for (const ms of [PAGE_GRACE + MINUTE, DAY + HOUR]) {
    await sweep(w, ms, { now: at(ms), stores: lost(w) }).catch(() => null);
  }

  return { w, key, id: await reservedOf(w, key), answer };
};

// A paid, unrecorded order the jobs found and could not record: parked
// `unrecorded` by the sweep alone, no later attempt. -> { w, key, id }
const parkedBySweep = async (key, email = PAT) => {
  const w = await paidUnrecorded(key, email);

  await sweep(w, PAGE_GRACE + MINUTE,
    { now: at(PAGE_GRACE + MINUTE), stores: lost(w) }).catch(() => null);

  return { w, key, id: await reservedOf(w, key) };
};

// The order recorded exactly once, its money exact.
const recordedOnce = async (w, key, what) => {
  const id = await reservedOf(w, key);

  assert.ok(await recordOf(w, key), `${what}: recorded`);
  assert.equal(await chargesOf(key), 1, `${what}: one charge`);
  assert.equal(await heldOn(w, PAT, id), 1_000, `${what}: spent once`);
  assert.equal(await leftOn(w, PAT), 0, `${what}: nothing left`);
  await moneyHolds(w, key, what);
};

// One of R3-3's endings: the order recorded once, or the job parked
// `unrecorded` with its alert and the holds kept.
const endedWell = async (w, key, what) => {
  if (await recordOf(w, key)) return recordedOnce(w, key, what);

  const id = await reservedOf(w, key);

  assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded",
    `${what}: neither recorded nor parked \`unrecorded\``);
  assert.ok(unrecordedAlert(w).join("\n").includes(id), `${what}: alert`);
  await moneyMoved(w, key, what);

  return null;
};

// Attempt `n` of a paid, unrecorded order, its writes cut at `cut` by
// `mode`, after `before` attempts whose order writes were all lost.
const cutAttempt = async (key, { before, cut, mode }) => {
  const w = await paidUnrecorded(key);

  for (let attempt = 2; attempt <= before; attempt += 1) {
    await lapse(w, key);
    await send(w, partial(key, attempt), { stores: lost(w) })
      .catch(() => null);
  }
  await lapse(w, key);

  const once = cutStores(w.stores, cut, mode);

  await send(w, partial(key, before + 1), { stores: once.stores })
    .catch(() => null);

  return { w, hit: once.hit() };
};

// Every write of the attempt after `before` lost ones, cut in turn.
const everyCutOf = async (key, before, mode) => {
  for (let cut = 1, hit = true; hit; cut += 1) {
    const what = `attempt ${before + 1}, write ${cut} (${mode})`;
    const done = await cutAttempt(key, { before, cut, mode });

    hit = done.hit;
    await moneyMoved(done.w, key, what);
    await lapse(done.w, key);
    await send(done.w, partial(key, before + 1)).catch(() => null);
    for (const ms of [PAGE_GRACE + MINUTE, DAY + HOUR]) {
      await sweep(done.w, ms, { now: at(ms) });
    }
    await endedWell(done.w, key, `${what}, then a day of the jobs`);
  }
};

// A Venmo payment PayPal captured and no order recorded: the first cut
// of the capture request that leaves one. -> { w, key, paypalOrderId }
const stranded = async (key) => {
  for (let cut = 1; cut < 60; cut += 1) {
    const w = await world({ giftCard: 1_000 });
    const made = await send(w, partial(key, 1, { payment: VENMO }));
    const paypalOrderId = made.data.paypalOrderId;
    const once = cutStores(w.stores, cut);

    await send(w, partial(key, 1, { payment: captureOf(paypalOrderId) }),
      { stores: once.stores }).catch(() => null);
    if (capturesOf(w, paypalOrderId) && !(await recordOf(w, key))) {
      return { w, key, paypalOrderId };
    }
    if (!once.hit()) break;
  }
  throw new Error("No cut of the capture request strands a capture");
};

// The farm's `jobs drop checkout <key>`, `after` past the business
// clock. -> what it printed before it asked for the key, and after
const dropAsked = async (w, key, after) => {
  const lines = [];
  const seen = {};

  await jobsCommand("drop", ["checkout", key], {
    stores: w.stores, out: (line) => lines.push(String(line)),
    clock: () => new Date(Date.now() + after), now: NOW, by: "farmhand",
    env: ENV, mail: w.box.mail,
    confirm: async () => {
      seen.asked = lines.length;

      return true;
    },
  });

  const flat = (part) => part.join(" ").replace(/\s+/g, " ");

  return { before: flat(lines.slice(0, seen.asked)),
    after: flat(lines.slice(seen.asked)) };
};

// The farm's alerts, counted by kind.
const alertKinds = (w) => {
  const kinds = {};

  for (const m of w.box.sent) {
    const [, kind] = /^Site alert: (\S+)/.exec(String(m.subject)) || [];

    if (kind) kinds[kind] = (kinds[kind] || 0) + 1;
  }

  return kinds;
};

// Key-only retries of the parked $45 cart, and the farm's resume.
const everyPass = async (w, key, ms) => {
  await lapse(w, key, ms);
  for (const attempt of [2, 3]) {
    await send(w, partial(key, attempt, { qty: 2, claimedTotal: 4_500 }))
      .catch(() => null);
  }
  await resumed(w, key, w.stores, ms);
};

// Pat's ledger lines that still carry a hold's tag.
const tagsOf = async (w) => (await getLedger(w.stores, PAT)).entries
  .flatMap((e) => e.spent || []).filter((x) => "tag" in x).length;

// Square that takes the payment and loses its answer, and whose search
// cannot be reached.
const answerLost = (w) => ({ ...w.square,
  createPayment: async (...args) => {
    await w.square.createPayment(...args);
    throw new TypeError("fetch failed");
  },
  findPaid: async () => {
    throw new TypeError("fetch failed");
  } });

// `act()` run with Square's search finding nothing for any order: its
// recorded answer with no order in it.
const unseen = async (w, act) => {
  const made = [...w.made];

  w.made.clear();
  try {
    return await act();
  } finally {
    for (const [squareOrderId, id] of made) w.made.set(squareOrderId, id);
  }
};

describe("checkout on the job base, round 3 criteria R3-1 to R3-5", () => {
  beforeEach((t) => {
    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, () => {});
    }
  });

  it("R3-1. A payment any look finds, on any attempt, counts as money"
    + " that has moved: from then on no failure gives the holds back or"
    + " ends the job `failed`", SLOW, async (t) => {
    for (const [by, look] of Object.entries(LOOKS)) {
      await t.test(by, async () => {
        const key = keyOf(401);
        const w = await paidUnrecorded(key);

        await look(w, key, lost(w));
        assert.notEqual((await jobOf(w, key))?.end?.reason, "failed",
          "ended failed");
        await moneyMoved(w, key, `found by ${by}, its record lost`);
      });
    }
  });

  it("R3-2. A found payment that cannot be recorded on any attempt keeps"
    + " the holds and parks the job `unrecorded`, its alert naming the"
    + " order, the payment, the amount and the masked account and saying"
    + " the customer has paid; a later retry, the sweep or `jobs resume`"
    + " records the order once", SLOW, async (t) => {
    await t.test("parked, the farm told", async () => {
      const { w, key, id } = await parkedUnrecorded(keyOf(402));
      const alerts = unrecordedAlert(w);
      const text = alerts.join("\n");

      assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded");
      await moneyMoved(w, key, "parked");
      assert.equal(alerts.length, 1, "the farm told once");
      assert.ok(text.includes(id), "the order id");
      assert.ok(text.includes(await squarePaymentOf(w, id)), "the payment");
      assert.match(text, TWENTY, "the amount");
      assert.doesNotMatch(text, CENTS,
        "an amount in bare cents");
      assert.ok(text.includes(maskEmail(PAT)), "the masked account");
      assert.ok(!text.toLowerCase().includes(PAT), "no full address");
      assert.match(text, /\bcustomer\b/i, "the customer");
      assert.match(text, /\bpaid\b/i, "has paid");
    });

    const later = {
      "the customer's retry": async (w, key) => {
        await lapse(w, key, DAY);
        // A day of the jobs swept the old session: a fresh sign-in.
        w.cookie = await cookieOf(w.stores, PAT);
        await send(w, partial(key, 2)).catch(() => null);
      },
      "the sweep": (w) => sweep(w, 2 * DAY + HOUR,
        { now: at(2 * DAY + HOUR) }),
      "`jobs resume`": (w, key) => resumed(w, key, w.stores, 2 * DAY),
    };

    for (const [by, finish] of Object.entries(later)) {
      await t.test(`recorded by ${by}`, async () => {
        const { w, key } = await parkedUnrecorded(keyOf(403));

        await finish(w, key);
        await recordedOnce(w, key, by);
      });
    }
  });

  it("R3-3. Attempt 1's order write lost, then every write of attempt 2"
    + " (and of attempt 3 after two lost) cut by throw and by lost"
    + " answer: one charge and one order, or parked with the holds kept,"
    + " never the holds back while a payment exists", SLOW, async (t) => {
    for (const before of [1, 2]) {
      await t.test(`attempt ${before + 1}`, async () => {
        for (const mode of ["throw", "lose"]) {
          await everyCutOf(keyOf(404), before, mode);
        }
      });
    }

    await t.test("attempt 2's order write landed and its answer lost",
      async () => {
        const key = keyOf(408);
        const w = await paidUnrecorded(key);
        const id = await reservedOf(w, key);
        const answerLost = { ...w.stores, orders: faultyStore(
          w.stores.orders, (method, k) => (k === `order/${id}` ? "lose"
            : null)) };

        await lapse(w, key);
        await send(w, partial(key, 2), { stores: answerLost })
          .catch(() => null);
        assert.ok(await recordOf(w, key), "the order's record landed");
        assert.notEqual((await jobOf(w, key))?.end?.reason, "failed",
          "the job ended `failed`");
        assert.equal(await heldOn(w, PAT, id), 1_000, "the balance spent");
        assert.equal(await leftOn(w, PAT), 0, "nothing given back");

        const other = await send(w, partial(keyOf(409)));

        assert.equal(other.status, 422, other.text);
        assert.equal(other.data.errors.total, MOVED);

        // The jobs first, then the customer's retry.
        const sent = w.box.sent.length;

        await sweep(w, PAGE_GRACE + MINUTE, { now: at(PAGE_GRACE + MINUTE) });

        const end = (await jobOf(w, key))?.end;

        // Done, or `already`, the ending for an order recorded before
        // the run (criterion 9): never `failed`.
        assert.ok(end?.status === "done" || end?.reason === "already",
          JSON.stringify(end));
        assert.deepEqual(w.box.sent.slice(sent).map((m) => String(m.subject))
          .filter((s) => s.startsWith("Site alert")), [],
        "the jobs raised no alert");
        await lapse(w, key);

        const retry = await send(w, partial(key, 2));

        assert.equal(retry.status, 200, retry.text);
        assert.equal(retry.data.orderId, id, "that order");
        assert.deepEqual(keysOf(w.stores.orders)
          .filter((k) => k.startsWith("order/")), [`order/${id}`],
        "one order");

        const lines = (await getLedger(w.stores, PAT)).entries
          .flatMap((e) => e.spent || []).filter((x) => x.orderId === id);

        assert.equal(lines.reduce((s, x) => s + x.amount, 0), 1_000,
          "spent once, to the cent");
        assert.ok(lines.every((x) => !("tag" in x)), "no tag left");
        await recordedOnce(w, key, "the lost answer");
      });
  });

  it("R3-4. The same for Venmo: a capture a later look finds counts as"
    + " moved money, cannot-record parks `unrecorded` with its alert, and"
    + " every cut ends recorded once or parked with the holds kept", {
    ...SLOW, todo: NEEDS_READ,
  }, async () => {
    readRecorded();

    const lostLooks = {
      retry: async (s, stores) => {
        await lapse(s.w, s.key);
        await send(s.w, partial(s.key, 1, {
          payment: captureOf(s.paypalOrderId) }), { stores })
          .catch(() => null);
      },
      sweep: (s, stores) => sweep(s.w, PAGE_GRACE + MINUTE,
        { now: at(PAGE_GRACE + MINUTE), stores }),
      resume: (s, stores) => resumed(s.w, s.key, stores),
    };

    for (const [by, look] of Object.entries(lostLooks)) {
      const s = await stranded(keyOf(405));
      const id = await reservedOf(s.w, s.key);

      await look(s, lost(s.w));
      await sweep(s.w, DAY + HOUR, { now: at(DAY + HOUR), stores: lost(s.w) });

      const record = await jobOf(s.w, s.key);

      assert.equal(record?.parked?.reason, "unrecorded", by);
      assert.equal(await heldOn(s.w, PAT, id), 1_000, `${by}: holds kept`);
      assert.ok(unrecordedAlert(s.w).join("\n").includes(id), by);
      await look(s, s.w.stores);
      assert.ok(await recordOf(s.w, s.key), `${by}: recorded`);
      assert.equal(capturesOf(s.w, s.paypalOrderId), 1, `${by}: once`);
      await moneyHolds(s.w, s.key, by);
    }
  });

  it("R3-5. The customer's request that finds the payment and cannot"
    + " record it answers 502 with today's words, as criterion 38 has it,"
    + " and a new key's submission meanwhile answers 422 for a balance"
    + " that moved, with fresh totals", SLOW, async () => {
    const key = keyOf(406);
    const w = await paidUnrecorded(key);
    const answer = await LOOKS["a later attempt"](w, key, lost(w));

    assert.equal(answer?.status, 502, answer?.text);
    assert.equal(answer.data.message, SOMETHING);
    await moneyMoved(w, key, "the request that found it");

    const other = await send(w, partial(keyOf(407)));

    assert.equal(other.status, 422, other.text);
    assert.equal(other.data.errors.total, MOVED);
    assert.equal(other.data.totals.total, 3_000, "fresh totals");
  });

  it("42. `unrecorded` is checkout's only park of its own: a found payment"
    + " whose record cannot be written, or one that does not match the"
    + " order, parks there, and nothing else does", SLOW, async (t) => {
    await t.test("its record cannot be written", async () => {
      for (const reach of [parkedBySweep, parkedUnrecorded]) {
        const { w, key } = await reach(keyOf(410));

        assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded",
          reach.name);
      }
    });

    await t.test("the payment does not match the order", async () => {
      const key = keyOf(411);
      const w = await paidUnrecorded(key);

      await lapse(w, key);
      await send(w, partial(key, 2, { qty: 2, claimedTotal: 4_500 }))
        .catch(() => null);
      await sweep(w, PAGE_GRACE + MINUTE, { now: at(PAGE_GRACE + MINUTE) });
      assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded");
      await moneyMoved(w, key, "$20 paid for a $45 order");
    });

    await t.test("no payment: the base's parks, never `unrecorded`",
      async () => {
        const w = await world({ giftCard: 1_000 });
        const key = keyOf(412);

        await send(w, partial(key), { square: down(w), stores: lost(w) });
        await sweep(w, DAY + HOUR, { now: at(DAY + HOUR), stores: lost(w) });
        assert.equal(await chargesOf(key), 0, "nothing charged");
        assert.notEqual((await jobOf(w, key))?.parked?.reason, "unrecorded");
        assert.equal(unrecordedAlert(w).length, 0, "no such alert");
      });

    await t.test("a payment recorded: no park", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(413);

      await send(w, partial(key));
      await sweep(w, DAY + HOUR, { now: at(DAY + HOUR) });
      assert.equal((await jobOf(w, key))?.parked ?? null, null);
      assert.equal(unrecordedAlert(w).length, 0, "no such alert");
    });
  });

  it("43. Every run of the key passes an `unrecorded` park and records the"
    + " order with the park's payment, charging nothing: 200 and `done`, or"
    + " 502 and parked again with no second alert; a new key meanwhile"
    + " gets 422", SLOW, async (t) => {
    const parked = async (n) => {
      const out = await parkedBySweep(keyOf(n));

      assert.equal((await jobOf(out.w, out.key))?.parked?.reason,
        "unrecorded", "parked");
      await lapse(out.w, out.key, 2 * DAY);

      return out;
    };
    const requests = {
      "the customer's retry, with a session": async (w, key, stores) => {
        w.cookie = await cookieOf(w.stores, PAT);

        return send(w, partial(key, 2), { stores });
      },
      "a later attempt, with a session": async (w, key, stores) => {
        w.cookie = await cookieOf(w.stores, PAT);

        return send(w, partial(key, 3), { stores });
      },
      "the key with no session": (w, key, stores) =>
        send(w, partial(key, 2), { cookie: null, stores }),
    };
    const runs = {
      "a jobs run": (w, key, stores) => sweep(w, 2 * DAY + HOUR,
        { now: at(2 * DAY + HOUR), stores }),
      "`jobs resume`": (w, key, stores) =>
        resumed(w, key, stores, 2 * DAY + HOUR),
    };

    for (const [by, ask] of Object.entries(requests)) {
      await t.test(`${by}: recorded`, async () => {
        const { w, key, id } = await parked(420);
        const answer = await ask(w, key, w.stores);

        assert.equal(answer.status, 200, answer.text);
        assert.equal(answer.data.orderId, id);
        assert.equal(answer.data.status, "paid");
        assert.equal((await jobOf(w, key))?.end?.status, "done");
        await recordedOnce(w, key, by);
      });
      await t.test(`${by}: failing again`, async () => {
        const { w, key } = await parked(421);
        const answer = await ask(w, key, lost(w));

        assert.equal(answer.status, 502, answer.text);
        assert.equal(answer.data.message, SOMETHING);
        await moneyMoved(w, key, by);
        assert.equal(unrecordedAlert(w).length, 1, "told once");
      });
    }

    for (const [by, run] of Object.entries(runs)) {
      await t.test(`${by}: recorded`, async () => {
        const { w, key } = await parked(422);

        await run(w, key, w.stores);
        assert.equal((await jobOf(w, key))?.end?.status, "done");
        await recordedOnce(w, key, by);
      });
      await t.test(`${by}: failing again`, async () => {
        const { w, key } = await parked(423);

        await run(w, key, lost(w));
        assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded");
        await moneyMoved(w, key, by);
        assert.equal(unrecordedAlert(w).length, 1, "told once");
      });
    }

    await t.test("one alert per cause, however many runs pass the park",
      async () => {
        const w = await world({ giftCard: 1_000 });
        const key = keyOf(426);
        // Security's q13: $20 paid, its record lost, then a $45 cart.
        const cart = (attempt) => partial(key, attempt,
          { qty: 2, claimedTotal: 4_500 });

        await send(w, partial(key), { stores: lost(w) }).catch(() => null);
        await lapse(w, key);

        const second = await send(w, cart(2));

        assert.equal(second.status, 409, second.text);
        assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded");
        for (let hour = 1; hour <= 26; hour += 1) {
          await sweep(w, hour * HOUR, { now: at(hour * HOUR) })
            .catch(() => null);
          if (hour % 6 === 0) await everyPass(w, key, hour * HOUR);
        }

        const kinds = alertKinds(w);

        assert.equal(kinds[UNRECORDED], 1, JSON.stringify(kinds));
        assert.equal(kinds["payment.unreconciled"], 1, JSON.stringify(kinds));
        for (const [kind, n] of Object.entries(kinds)) {
          assert.equal(n, 1, `${kind}: one per cause`);
        }
      });

    await t.test("a new key meanwhile", async () => {
      const { w } = await parked(424);

      w.cookie = await cookieOf(w.stores, PAT);

      const other = await send(w, partial(keyOf(425)));

      assert.equal(other.status, 422, other.text);
      assert.equal(other.data.errors.total, MOVED);
      assert.equal(other.data.totals.total, 3_000, "fresh totals");
    });
  });

  it("44. The `job.checkout.unrecorded` alert says the customer has paid,"
    + " names the order, the payment, its amount and the masked account,"
    + " and its guide's commands are `jobs stuck`, `jobs resume checkout"
    + " <key>` and, after a refund, `jobs drop checkout <key>`, which"
    + " names the payment it leaves taken", SLOW, async (t) => {
    await t.test("the alert", async () => {
      const { w, id } = await parkedBySweep(keyOf(430), LONG);
      const text = unrecordedAlert(w).join("\n");
      const guide = guideFor(UNRECORDED);
      const words = [guide?.means, guide?.action, ...guide?.steps ?? []]
        .join(" ");
      const commands = [...words.matchAll(
        /bin\/nff ([a-z-]+(?: [a-z-]+)*)/g)]
        .map((m) => m[1].replace(/ (?:checkout|<name>).*$/, ""));

      assert.ok(text.includes(id), "the order id");
      assert.ok(text.includes(await squarePaymentOf(w, id)), "the payment");
      assert.match(text, TWENTY, "the amount");
      assert.doesNotMatch(text, CENTS,
        "an amount in bare cents");
      assert.ok(text.includes(LONG_MASKED), "the account, masked once");
      assert.doesNotMatch(text, TWICE, "the account masked twice");
      assert.ok(!text.toLowerCase().includes(LONG), "no full address");
      assert.match(words, /customer has paid/i);
      assert.deepEqual([...new Set(commands)].sort(),
        ["jobs drop", "jobs resume", "jobs stuck"], words);
      for (const command of ["bin/nff jobs stuck",
        "bin/nff jobs resume checkout <key>",
        "bin/nff jobs drop checkout <key>"]) {
        assert.ok(words.includes(command), command);
      }
      assert.match(words, /refund[^]*jobs drop checkout/i,
        "a refund before the drop");
      assert.ok(text.includes("bin/nff jobs resume checkout"),
        "the alert carries the guide");
    });

    await t.test("`jobs drop`, the payment it leaves taken", async () => {
      const { w, key, id } = await parkedBySweep(keyOf(431));
      const payment = await squarePaymentOf(w, id);
      const said = await dropAsked(w, key, HOUR);

      assert.ok(payment, "set up: the payment");
      assert.ok(said.before.includes(HOLDS(payment, "$20")), said.before);
      assert.ok(said.after.includes(DROPPED(key, payment, "$20")),
        said.after);
      assert.ok(!said.after.includes(UNDONE), "not today's words");
      assert.ok((await jobOf(w, key))?.end, "dropped");
    });

    await t.test("`jobs drop`, a checkout with no payment: today's words",
      async () => {
        const w = await world({ giftCard: 1_000 });
        const key = keyOf(432);

        await send(w, partial(key), { square: down(w) });
        await lapse(w, key, 20 * MINUTE);

        const said = await dropAsked(w, key, 20 * MINUTE);

        assert.ok(said.after.includes(`Dropped the checkout job ${key}. ${
          UNDONE}`), said.after);
        assert.ok(!`${said.before} ${said.after}`.includes("payment"),
          "no payment named");
      });
  });

  it("45. While parked `unrecorded` the holds stay, for days, and"
    + " `sweepStrandedCredit` never gives them back; once the farm drops"
    + " the job, the next jobs run gives them back exactly once", SLOW,
  async () => {
    const { w, key, id } = await parkedBySweep(keyOf(440));

    for (const days of [2, 3, 5]) {
      const ms = days * DAY + HOUR;

      await sweep(w, ms, { now: at(ms), stores: lost(w) });
      assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded",
        `day ${days}`);
      assert.equal(await heldOn(w, PAT, id), 1_000, `held on day ${days}`);
      assert.equal(await leftOn(w, PAT), 0, `day ${days}`);
    }

    const { lines } = await farm(w, "drop", ["checkout", key], 6 * DAY);

    assert.ok((await jobOf(w, key))?.end, `dropped: ${lines}`);
    for (const days of [6, 7]) {
      const ms = days * DAY + HOUR;

      await sweep(w, ms, { now: at(ms) });
      assert.equal(await heldOn(w, PAT, id), 0, `back by day ${days}`);
      assert.equal(await leftOn(w, PAT), 1_000, `once, day ${days}`);
    }
  });

  it("45, QA's third look. Dropped an hour on, an `unrecorded` park's"
    + " holds go back with the very next jobs run, exactly once, and"
    + " another live checkout's hold on the ledger stays", SLOW, async () => {
    const { w, key, id } = await parkedBySweep(keyOf(441));
    const otherKey = keyOf(442);

    await grantGiftCard(w.stores, PAT, { amount: 1_000,
      card: "GC-CCCC-DDDD", now: NOW });
    // Signed in afresh: the jobs runs ended the session the world made.
    w.cookie = await cookieOf(w.stores, PAT);
    await send(w, partial(otherKey), { square: down(w) });

    const other = await reservedOf(w, otherKey);

    assert.equal(await heldOn(w, PAT, other), 1_000, "set up: its hold");

    const { result } = await farm(w, "drop", ["checkout", key], HOUR);

    assert.ok((await jobOf(w, key))?.end, `dropped: ${
      JSON.stringify(result)}`);
    for (const hours of [2, 3]) {
      // The other checkout still going: its record as its run's last
      // write at that hour leaves it.
      await lapse(w, otherKey, -(hours === 2 ? 2 : 1) * HOUR);
      await sweep(w, hours * HOUR, { now: at(hours * HOUR) });
      assert.equal(await heldOn(w, PAT, id), 0, `back by ${hours} h`);
      assert.equal(await leftOn(w, PAT), 1_000, `once, ${hours} h`);
      assert.equal(await heldOn(w, PAT, other), 1_000,
        `the other's hold, ${hours} h`);
    }
  });

  it("43 and 45, P14. A pass of an `unrecorded` park whose search finds"
    + " nothing keeps the park and the holds, and charges nothing", SLOW,
  async (t) => {
    const passes = {
      "a jobs run": (w) => sweep(w, 2 * DAY + HOUR,
        { now: at(2 * DAY + HOUR) }),
      "`jobs resume`": (w, key) => resumed(w, key, w.stores,
        2 * DAY + HOUR),
      "the customer's retry": (w, key) => send(w, partial(key, 2)),
    };

    for (const [by, pass] of Object.entries(passes)) {
      await t.test(by, async () => {
        const { w, key } = await parkedBySweep(keyOf(445));

        await lapse(w, key, 2 * DAY);
        await unseen(w, () => pass(w, key).catch(() => null));
        assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded",
          `${by}: still parked`);
        await moneyMoved(w, key, by);
      });
    }
  });

  it("35, P5. A later attempt that finds the earlier payment and is"
    + " refused as it prepares its own order keeps the holds and the job,"
    + " parked `unrecorded`", async () => {
    const key = keyOf(446);
    const w = await paidUnrecorded(key);

    await lapse(w, key);

    const answer = await send(w, partial(key, 2, {
      payment: { method: "card" } })).catch(() => null);

    assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded",
      answer?.text);
    await moneyMoved(w, key, "refused as it prepared");
  });

  it("42, P17. The customer's request that finds the payment and cannot"
    + " record it leaves the record unparked for the next run, which"
    + " parks it and tells the farm once", SLOW, async (t) => {
    for (const by of ["a later attempt", "the same attempt's retry"]) {
      await t.test(by, async () => {
        const key = keyOf(447);
        const w = await paidUnrecorded(key);
        const answer = await LOOKS[by](w, key, lost(w));

        assert.equal(answer?.status, 502, answer?.text);
        assert.equal((await jobOf(w, key))?.parked ?? null, null,
          "not parked by the request");
        assert.equal(unrecordedAlert(w).length, 0, "the farm not told yet");
        await sweep(w, PAGE_GRACE + MINUTE,
          { now: at(PAGE_GRACE + MINUTE), stores: lost(w) });
        assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded");
        assert.equal(unrecordedAlert(w).length, 1, "told once");
      });
    }
  });

  it("43, P7. A `refused-late` park the farm resumes, its payment found"
    + " and its record unwritable, parks `unrecorded` and tells the farm"
    + " once, and the passes after it stay silent", SLOW, async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(450);
    const real = w.square;

    await send(w, partial(key), { square: answerLost(w) }).catch(() => null);
    w.square = { ...real, findPaid: answerLost(w).findPaid };
    for (let hour = 1; hour <= 26; hour += 1) {
      await sweep(w, hour * HOUR, { now: at(hour * HOUR) })
        .catch(() => null);
    }
    w.square = real;
    assert.equal((await jobOf(w, key))?.parked?.reason, "refused-late",
      "set up: parked `refused-late`");
    assert.equal(await chargesOf(key), 1, "set up: the payment taken");
    await resumed(w, key, lost(w), 27 * HOUR);
    assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded",
      "parked `unrecorded`");
    assert.equal(unrecordedAlert(w).length, 1, "the farm told");
    for (const hours of [28, 30]) {
      await sweep(w, hours * HOUR, { now: at(hours * HOUR),
        stores: lost(w) }).catch(() => null);
    }
    await resumed(w, key, lost(w), 31 * HOUR);
    assert.equal((await jobOf(w, key))?.parked?.reason, "unrecorded");
    assert.equal(unrecordedAlert(w).length, 1, "told once");
  });

  it("45, P8. A checkout whose order is recorded and whose untag is cut,"
    + " then dropped by the farm, leaves no hold's tag on the ledger and"
    + " the balance spent exactly once", SLOW, async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(451);
    const seen = { recorded: false };
    const orders = faultyStore(w.stores.orders, () => null);
    const write = orders.set.bind(orders);

    orders.set = async (at, ...rest) => {
      const done = await write(at, ...rest);

      if (at.startsWith("order/")) seen.recorded = true;

      return done;
    };

    const customers = faultyStore(w.stores.customers, (method, at) =>
      (seen.recorded && method !== "get" && at.startsWith("credit/")
        ? "throw" : null));

    await send(w, partial(key), { stores: { ...w.stores, orders,
      customers } }).catch(() => null);
    assert.ok(await recordOf(w, key), "set up: recorded");
    assert.ok(await tagsOf(w) > 0, "set up: the untag cut");
    await farm(w, "drop", ["checkout", key], HOUR);
    for (const hours of [2, 3]) {
      await sweep(w, hours * HOUR, { now: at(hours * HOUR) })
        .catch(() => null);
    }
    assert.equal(await tagsOf(w), 0, "no tag left");
    await recordedOnce(w, key, "dropped");
  });

  it("43 and 44, a pass that finds nothing. It keeps the park's payment as"
    + " it was, and `jobs drop` still names the payment and its dollars",
  SLOW, async (t) => {
    const passes = {
      "a jobs run": (w) => sweep(w, 2 * DAY + HOUR,
        { now: at(2 * DAY + HOUR) }),
      "`jobs resume`": (w, key) => resumed(w, key, w.stores,
        2 * DAY + HOUR),
      "the customer's retry": (w, key) => send(w, partial(key, 2)),
    };

    for (const [by, pass] of Object.entries(passes)) {
      await t.test(by, async () => {
        const { w, key, id } = await parkedBySweep(keyOf(452));
        const payment = await squarePaymentOf(w, id);

        assert.ok(payment, "set up: the payment");
        await lapse(w, key, 2 * DAY);
        await unseen(w, () => pass(w, key).catch(() => null));

        const parked = (await jobOf(w, key))?.parked;

        assert.equal(parked?.reason, "unrecorded", `${by}: still parked`);
        assert.equal(parked?.detail?.payment, payment, `${by}: its payment`);
        assert.equal(parked?.detail?.amount, "$20", `${by}: its amount`);

        const said = await dropAsked(w, key, 3 * DAY);

        assert.ok(said.before.includes(HOLDS(payment, "$20")), said.before);
        assert.ok(said.after.includes(DROPPED(key, payment, "$20")),
          said.after);
      });
    }
  });
});
