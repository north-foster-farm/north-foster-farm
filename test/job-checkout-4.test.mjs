// Criteria tests for part two of round 2 of phase 5 of #1044 (checkout
// on the job base, pull request #1078): criteria 37 to 41 of
// docs/resumable-jobs.md, "Checkout", base properties 33 and 34, and
// guards for the mutants QA's review left alive, each named for the
// criterion it belongs to. Written from the doc before the build, by an
// agent that does not build it.

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { giveBackTagged } from "../netlify/functions/lib/balance-spend.mjs";
import {
  CREDIT, GIFT_CARD, getLedger, spendCredit, taggedAs,
} from "../netlify/functions/lib/credit.mjs";
import { recordedWhere } from "../netlify/functions/lib/fake.mjs";
import { orderId } from "../netlify/functions/lib/order-id.mjs";
import { reserveOrderId } from "../netlify/functions/lib/records.mjs";
import * as realSquare from "../netlify/functions/lib/square.mjs";
import { attemptKey } from "../netlify/functions/lib/checkout.mjs";
import { faultyStore, watched } from "./job-kit.mjs";
import { TODAY } from "./job-checkout-cases.mjs";
import {
  DAY, DECLINED, MINUTE, NOW, PAGE_GRACE, PAT, SECOND, VENMO, answerOf,
  alertsOf, approvedPaypal, captureOf, capturesOf, chargesOf, cutStores,
  down, farm, heldOn, jobOf, keyOf, lapse, leftOn, lostRecord, moneyHolds,
  order, PATH, recordOf, reservedOf, send, sweep, world,
} from "./job-checkout-kit.mjs";
import { capture as captureLines } from "./merge-rerun-setup.mjs";
import * as toy from "./job-toy.mjs";

const SLOW = { timeout: 600_000 };
const HOUR = 60 * MINUTE;
const LATE = "job.checkout.refused-late";
const SOMETHING = JSON.parse(TODAY.notRetryable.text).message;
const UNREACHABLE = JSON.parse(TODAY.unreachable.text).message;
const MOVED = JSON.parse(TODAY.balanceChanged.text).errors.total;
// A fault of our own code, not of Square, PayPal or a store.
const OURS = "Cannot read properties of undefined (reading 'id')";

// PayPal's read of an order it has captured, which the Venmo parts
// need (test/job-checkout-3.test.mjs). Todo until it is recorded.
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

// A whole-dollar amount as the farm's order notice writes money
// (lib/templates.mjs, `farmOrderPlaced`, through `dollars`, pinned by
// test/orders.test.mjs, "New order ...: $55"): $20, $45.
const amountIn = (cents) => new RegExp(`\\$${cents / 100}(?![\\d.])`);
// The same amount as bare cents, which the farm could read as dollars.
const centsIn = (cents) => new RegExp(`\\b${cents}\\b`);

// Pat's order of one chicken, $10 of it gift card money: $20 to pay.
const partial = (key, over = {}) => order(key, {
  claimedTotal: 2_000, use: { giftCard: true }, ...over,
});

// The orders store with every write of an order's record failing.
const lost = (w) => ({ ...w.stores, orders: lostRecord(w) });

// Square's search, as our own driver makes it, refused before it leaves
// the machine: no look possible.
const SQUARE_SANDBOX = {
  SQUARE_ENV: "sandbox", SQUARE_ACCESS_TOKEN: "test-only-token",
  SQUARE_LOCATION_ID: "LOCATION_ID_1",
};
const blind = (square) => ({
  ...square,
  findPaid: (placed, options = {}) => realSquare.findPaid(placed, {
    ...options, env: SQUARE_SANDBOX, fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  }),
});

// The world's Square with `method` failing in our own code: `before`
// the call reaches the fake, or `after` it answered, its answer unread.
// `keys` holds the idempotency key of each payment asked for.
const faulty = (w, method, when) => {
  const keys = [];
  const seen = { n: 0 };
  const square = { ...w.square };

  square[method] = async (...args) => {
    seen.n += 1;
    if (method === "createPayment") keys.push(args[0].key);
    if (seen.n === 1 && when === "before") throw new TypeError(OURS);

    const answer = await w.square[method](...args);

    if (seen.n === 1 && when === "after") throw new TypeError(OURS);

    return answer;
  };

  return { square, keys };
};

// The world's Square with each payment's key kept in `keys`.
const keyed = (square, keys) => ({
  ...square,
  createPayment: (args, ...rest) => {
    keys.push(args.key);

    return square.createPayment(args, ...rest);
  },
});

// The money of a recorded order exact: one charge, the gift card spent
// once, nothing left.
const paidOnce = async (w, key, what) => {
  const id = await reservedOf(w, key);

  assert.ok(await recordOf(w, key), `${what}: recorded`);
  assert.equal(await chargesOf(key), 1, `${what}: charged once`);
  assert.equal(await heldOn(w, PAT, id), 1_000, `${what}: spent once`);
  assert.equal(await leftOn(w, PAT), 0, `${what}: nothing left`);
  await moneyHolds(w, key, what);
};

// A gift card hold made before the base: spent with no record's tag.
const untaggedHold = async (w, key, amount) => {
  const id = await reserveOrderId(w.stores, key,
    (n) => orderId(key, NOW, n), NOW);

  await spendCredit(w.stores, PAT, { orderId: id, amount, now: NOW,
    kind: GIFT_CARD });

  return id;
};

// Two records' `createdAt`, as the tags their holds carry.
const OLD = "2026-10-01T12:00:00.000Z";
const NEW = "2026-10-01T12:00:30.000Z";

// The jobs store with the claim's renewal just before the payment
// request taking `ms`: the write to the record that follows the one
// marking `pay` started.
const slowRenewal = (w, key, ms) => {
  const jobs = w.stores.jobs;
  const seen = { started: false, slowed: false };
  const write = (method) => async (k, value, ...rest) => {
    const out = await jobs[method](k, value, ...rest);
    const ours = k === PATH(key);

    if (ours && seen.started && !seen.slowed) {
      seen.slowed = true;
      await new Promise((done) => {
        setTimeout(done, ms);
      });
    }
    seen.started ||= ours && Boolean(value?.steps?.pay?.startedAt);

    return out;
  };

  return { seen, stores: { ...w.stores, jobs: { ...jobs,
    ...Object.fromEntries(["set", "create", "swap"].map((method) =>
      [method, write(method)])) } } };
};

// The farm's site alerts, as text.
const alertTexts = (w) => w.box.sent
  .filter((m) => String(m.subject || "").startsWith("Site alert"))
  .map((m) => `${m.subject}\n${m.text || ""}\n${m.html || ""}`);

// Every site alert holds no full address.
// An address long enough that masking it twice shows, and its standard
// mask: the first three and last three characters of each part.
const LONG = "pat.longer@example.com";
const LONG_MASKED = "pat****ger@exa*****com";

const noAddress = (w, what) => {
  for (const text of alertTexts(w)) {
    assert.ok(!text.toLowerCase().includes(LONG), `${what}: an address`);
    assert.ok(!text.includes(encodeURIComponent(LONG)),
      `${what}: encoded`);
  }
};

// The park alert of checkout whose subject names `kind`, or any.
const parkAlert = (w, kind = "job.checkout.") => alertTexts(w)
  .find((text) => text.split("\n")[0].includes(kind)) ?? "";

// What criterion 41 asks of a park's alert.
const namesFacts = (text, { id, total, balance, payment }, what) => {
  assert.ok(text, `${what}: an alert`);
  assert.ok(text.includes(id), `${what}: the order id`);
  assert.match(text, amountIn(total), `${what}: the total`);
  assert.match(text, amountIn(balance), `${what}: the balance part`);
  assert.doesNotMatch(text, centsIn(total), `${what}: the total in cents`);
  assert.doesNotMatch(text, centsIn(balance),
    `${what}: the balance part in cents`);
  if (payment) assert.ok(text.includes(payment), `${what}: the payment`);
  assert.ok(text.includes(LONG_MASKED), `${what}: the account, masked once`);
  assert.doesNotMatch(text, /pat\*+@\*+com/, `${what}: masked twice`);
};

// The payment the fake Square holds for our order id.
const squarePaymentOf = async (w, id) => {
  const fake = await import("../netlify/functions/lib/fake-square.mjs");
  const ours = [...w.made].filter(([, made]) => made === id);

  for (const [squareOrderId] of ours) {
    const tender = ((await fake.getOrder(squareOrderId)).tenders || [])[0];

    if (tender) return tender.payment_id;
  }

  return null;
};

// A Venmo payment PayPal captured and no order recorded: the first cut
// of the capture request that leaves one.
const stranded = async (key) => {
  for (let cut = 1; cut < 60; cut += 1) {
    const w = await world({ giftCard: 1_000 });
    const made = await send(w, partial(key, { payment: VENMO }));
    const paypalOrderId = made.data.paypalOrderId;
    const once = cutStores(w.stores, cut);

    await send(w, partial(key, { payment: captureOf(paypalOrderId) }),
      { stores: once.stores }).catch(() => null);
    if (capturesOf(w, paypalOrderId) && !(await recordOf(w, key))) {
      return { w, key, paypalOrderId };
    }
    if (!once.hit()) break;
  }
  throw new Error("No cut of the capture request strands a capture");
};

// A request held at a gate inside the world's Square `method`, its
// first call: `before` the fake is reached, or `after` it answered.
const stalled = (w, method, when) => {
  const gate = toy.gate();
  const seen = { n: 0 };
  const square = { ...w.square };

  square[method] = async (...args) => {
    seen.n += 1;
    if (seen.n === 1 && when === "before") await gate.wait();

    const answer = await w.square[method](...args);

    if (seen.n === 1 && when === "after") await gate.wait();

    return answer;
  };

  return { gate, square };
};

// The ways another run takes a record over from a first run whose claim
// ran out: a request under a later attempt, the jobs run, and the
// farm's `jobs resume checkout <key>`.
const TAKEOVERS = {
  request: async (w, key) => {
    await lapse(w, key, 20 * SECOND);
    await send(w, partial(key, { attempt: 2 })).catch(() => null);
  },
  sweep: async (w) => {
    await sweep(w, PAGE_GRACE + MINUTE);
  },
  resume: async (w, key) => {
    await farm(w, "resume", ["checkout", key], PAGE_GRACE + MINUTE);
  },
};

describe("checkout on the job base, criteria 7 and 36 to 41", () => {
  beforeEach((t) => {
    for (const level of ["log", "info", "warn", "error"]) {
      t.mock.method(console, level, () => {});
    }
  });

  it("37. The site's own error in `pay` before the payment request left"
    + " answers 502 with today's words, gives the holds back, ends the"
    + " record `failed`, and the customer's next submission under a new"
    + " key is paid as today", async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(301);
    const { square } = faulty(w, "createOrder", "before");
    const failed = await send(w, partial(key), { square });
    const id = failed.data?.orderId ?? await reservedOf(w, key);

    assert.equal(failed.status, 502, failed.text);
    assert.equal(failed.data.message, SOMETHING);
    assert.equal(await chargesOf(key), 0, "nothing charged");
    assert.equal(await heldOn(w, PAT, id), 0, "the holds back");
    assert.equal(await leftOn(w, PAT), 1_000);
    assert.equal((await jobOf(w, key))?.end?.reason, "failed");

    const next = keyOf(302);
    const paid = await send(w, partial(next));

    assert.equal(paid.status, 200, paid.text);
    await paidOnce(w, next, "the new key");
  });

  it("38. The site's own error after Square or PayPal answered with a"
    + " payment answers 502 with today's words, keeps the holds and the"
    + " record, and the page's retry or the sweep records the order once;"
    + " a new key's submission meanwhile answers 422 for a balance that"
    + " moved, with fresh totals", SLOW, async (t) => {
    const cut = async (key) => {
      const w = await world({ giftCard: 1_000 });
      const failed = await send(w, partial(key), { stores: lost(w) })
        .catch((error) => ({ status: "crashed", text: String(error) }));
      const record = await jobOf(w, key);

      assert.equal(failed.status, 502, failed.text);
      assert.equal(failed.data.message, SOMETHING);
      assert.equal(await chargesOf(key), 1, "Square took the payment");
      assert.equal(await heldOn(w, PAT, failed.data.orderId), 1_000,
        "the holds kept");
      assert.ok(record && !record.end, "the record kept");

      const other = await send(w, partial(keyOf(399)));

      assert.equal(other.status, 422, other.text);
      assert.equal(other.data.errors.total, MOVED);
      assert.equal(other.data.totals.total, 3_000, "fresh totals");

      return w;
    };

    await t.test("Square, recorded by the retry", async () => {
      const key = keyOf(303);
      const w = await cut(key);

      await lapse(w, key);

      const retry = await send(w, partial(key));

      assert.equal(retry.status, 200, retry.text);
      await paidOnce(w, key, "the retry");
    });

    await t.test("Square, recorded by the sweep", async () => {
      const key = keyOf(304);
      const w = await cut(key);

      await sweep(w);
      await paidOnce(w, key, "the sweep");
    });

    await t.test("Venmo, recorded by the retry or the sweep",
      { todo: NEEDS_READ }, async () => {
        readRecorded();

        for (const by of ["retry", "sweep"]) {
          const s = await stranded(keyOf(305));

          if (by === "retry") {
            await lapse(s.w, s.key);
            await send(s.w, partial(s.key, {
              payment: captureOf(s.paypalOrderId) }));
          } else {
            await sweep(s.w);
          }
          assert.ok(await recordOf(s.w, s.key), by);
          assert.equal(capturesOf(s.w, s.paypalOrderId), 1, by);
          await moneyHolds(s.w, s.key, by);
        }
      });
  });

  it("39. The site's own error while the payment request was out, or its"
    + " answer unread, is followed by a look in the same run: found, 200"
    + " with today's body; none found or no look possible, 503 with the"
    + " words for an unreachable processor, the holds kept, and the retry"
    + " under the same keys charges once", SLOW, async (t) => {
    await t.test("the payment made, its answer unread: found", async () => {
      const key = keyOf(306);
      const clean = await world({ giftCard: 1_000 });
      const today = await send(clean, partial(key));
      const w = await world({ giftCard: 1_000 });
      const { square } = faulty(w, "createPayment", "after");
      const found = await send(w, partial(key), { square });

      assert.deepEqual(answerOf(found), answerOf(today), "today's body");
      await paidOnce(w, key, "found by the look");
    });

    const none = async (key, square) => {
      const w = await world({ giftCard: 1_000 });
      const out = faulty(w, "createPayment", "before");
      const keys = out.keys;
      const answer = await send(w, partial(key),
        { square: square ? square(out.square) : out.square });
      const record = await jobOf(w, key);

      assert.equal(answer.status, 503, answer.text);
      assert.equal(answer.data.message, UNREACHABLE);
      assert.equal(await heldOn(w, PAT, answer.data.orderId), 1_000,
        "the holds kept");
      assert.ok(record && !record.end, "the record kept");
      await lapse(w, key);

      const retry = await send(w, partial(key),
        { square: keyed(w.square, keys) });

      assert.equal(retry.status, 200, retry.text);
      assert.equal(new Set(keys).size, 1, "the same keys resent");
      assert.equal(keys[0], attemptKey(key, 1));
      await paidOnce(w, key, "the retry");
    };

    await t.test("no payment made: none found",
      () => none(keyOf(307)));
    await t.test("no payment made, no look possible",
      () => none(keyOf(308), blind));

    await t.test("Venmo: the capture made, its answer unread",
      { todo: NEEDS_READ }, () => readRecorded());
  });

  it("40. A takeover at a later attempt while the first run's payment"
    + " request is out, its run stalled inside the request or before it,"
    + " never charges twice: a first run without its claim sends nothing,"
    + " and the takeover's look records any payment the first request"
    + " made; the same holds for `jobs resume`", SLOW, async (t) => {
    const cases = {
      "stalled before the request": ["createOrder", "before"],
      "stalled inside the request, its answer unread":
        ["createPayment", "after"],
    };

    for (const [where, [method, when]] of Object.entries(cases)) {
      for (const [by, takeOver] of Object.entries(TAKEOVERS)) {
        await t.test(`${where}, taken over by ${by}`, async () => {
          const w = await world({ giftCard: 1_000 });
          const key = keyOf(310);
          const held = stalled(w, method, when);
          const first = send(w, partial(key), { square: held.square })
            .catch((error) => ({ status: "crashed", text: String(error) }));

          await held.gate.arrived;
          await takeOver(w, key);

          const paysBefore = await chargesOf(key);

          held.gate.free();
          await first;
          if (when === "before") {
            assert.equal(await chargesOf(key), paysBefore,
              "the first run, its claim lost, sent nothing");
          }
          await lapse(w, key, 20 * SECOND);
          await send(w, partial(key, { attempt: 2 })).catch(() => null);
          await sweep(w, 2 * PAGE_GRACE);
          await moneyHolds(w, key, `${where}, ${by}`);
          if (await recordOf(w, key)) await paidOnce(w, key, by);
        });
      }
    }
  });

  it("41. Every checkout park's alert names the order id, the order's"
    + " total and its balance part, the payment id when one is known, and"
    + " the account's address masked, and holds no full address",
  SLOW, async (t) => {
    await t.test("refused-late", async () => {
      const w = await world({ giftCard: 1_000, email: LONG });
      const key = keyOf(320);

      await send(w, partial(key, { email: LONG }), { square: down(w) });
      await sweep(w, DAY + HOUR, { now: at(DAY + HOUR) });
      assert.equal((await jobOf(w, key))?.parked?.reason, "refused-late");
      namesFacts(parkAlert(w, LATE), { id: await reservedOf(w, key),
        total: 2_000, balance: 1_000 }, "refused-late");
      noAddress(w, "refused-late");
    });

    await t.test("tries", async () => {
      const w = await world({ giftCard: 1_000, email: LONG });
      const key = keyOf(321);

      await send(w, partial(key, { email: LONG }), { square: down(w) });

      // Seam: the record's `tries`, one short of the job's 96.
      const record = await jobOf(w, key);

      await w.stores.jobs.set(PATH(key), { ...record, tries: 95 });

      const square = w.square;

      w.square = blind(square);
      await sweep(w).finally(() => {
        w.square = square;
      });
      assert.equal((await jobOf(w, key))?.parked?.reason, "tries");
      namesFacts(parkAlert(w, "job.checkout.tries"), {
        id: await reservedOf(w, key), total: 2_000, balance: 1_000,
      }, "tries");
      noAddress(w, "tries");
    });

    await t.test("a captured payment it cannot record (R2-3)", async () => {
      const w = await world({ giftCard: 1_000, email: LONG });
      const key = keyOf(322);

      await send(w, partial(key, { email: LONG }), { stores: lost(w) })
        .catch(() => null);
      await lapse(w, key);
      await send(w, partial(key, {
        attempt: 2, qty: 2, claimedTotal: 4_500, email: LONG }))
        .catch(() => null);
      await sweep(w);

      const id = await reservedOf(w, key);

      assert.ok((await jobOf(w, key))?.parked, "parked");
      namesFacts(parkAlert(w), { id, total: 4_500, balance: 1_000,
        payment: await squarePaymentOf(w, id) }, "R2-3");
      noAddress(w, "R2-3");
    });
  });

  it("5, M8. A checkout error gives the holds back: a Venmo capture of"
    + " another PayPal order answers 409 with today's words, the gift card"
    + " money spent and given back, the record ended `checkout`",
  async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(330);

    await send(w, partial(key, { payment: VENMO }));

    const answer = await send(w, partial(key, {
      payment: captureOf("FAKE-PP-2000-unknown") }));
    const id = await reservedOf(w, key);
    const lines = (await getLedger(w.stores, PAT)).entries
      .flatMap((e) => e.spent || []).filter((x) => x.orderId === id);

    assert.deepEqual(answerOf(answer), TODAY.unknownPaypal);
    assert.ok(lines.some((x) => x.amount > 0), "spent at the capture");
    assert.equal(await heldOn(w, PAT, id), 0, "given back");
    assert.equal(await leftOn(w, PAT), 1_000);
    assert.equal((await jobOf(w, key))?.end?.reason, "checkout");
  });

  it("31, M23. A late retry always runs `pay` again under the same keys:"
    + " the record is never superseded, and the payment it sends is the"
    + " first run's, while a kept record no park passed is superseded",
  SLOW, async (t) => {
    await t.test("a parked record the late retry passed", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(331);
      const keys = [];

      await send(w, partial(key), { square: keyed(down(w), keys) });
      await sweep(w, DAY + HOUR);
      assert.equal((await jobOf(w, key))?.parked?.reason, "refused-late");

      const jobs = watched(w.stores.jobs);
      const sent = keys.length;
      const retry = await send(w, partial(key), {
        square: keyed(w.square, keys), stores: { ...w.stores, jobs },
      });

      assert.equal(retry.status, 200, retry.text);
      assert.ok(sent > 0 && keys.length > sent, "both runs sent a payment");
      assert.deepEqual([...new Set(keys)], [attemptKey(key, 1)],
        "the same keys");
      assert.ok(!jobs.writes.some((x) => x.key === PATH(key)
        && x.value?.end?.reason === "superseded"), "never superseded");
      await paidOnce(w, key, "the late retry");
    });

    // "A kept record": `pay` started and nothing found, the request
    // ends it `superseded` and runs on a fresh record.
    await t.test("a kept record no park passed", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(340);

      await send(w, partial(key), { square: down(w) });
      await lapse(w, key);

      const first = (await jobOf(w, key))?.createdAt;
      const jobs = watched(w.stores.jobs);
      const retry = await send(w, partial(key), {
        stores: { ...w.stores, jobs },
      });

      assert.equal(retry.status, 200, retry.text);
      assert.ok(jobs.writes.some((x) => x.key === PATH(key)
        && x.value?.end?.reason === "superseded"), "superseded");
      assert.ok(first, "the kept record");
      assert.notEqual((await jobOf(w, key))?.createdAt, first,
        "paid on a fresh record");
      await paidOnce(w, key, "the retry");
    });
  });

  it("29, M24 to M28. The holds' tags: a give-back restores only the lines"
    + " its record tagged, and a recorded order's lines carry no tag",
  SLOW, async (t) => {
    await t.test("a dead run's give-back leaves the lines of the run that"
      + " took over", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(332);
      const held = stalled(w, "createPayment", "before");
      const dead = send(w, partial(key, { payment: DECLINED }),
        { square: held.square }).catch(() => null);

      await held.gate.arrived;
      await lapse(w, key, 20 * SECOND);

      const next = await send(w, partial(key, { attempt: 2 }));

      assert.equal(next.status, 200, next.text);
      held.gate.free();
      await dead;
      await paidOnce(w, key, "the run that took over");
    });

    const untagged = async (w, key, what) => {
      const id = await reservedOf(w, key);
      const lines = (await getLedger(w.stores, PAT)).entries
        .flatMap((e) => e.spent || []).filter((x) => x.orderId === id);

      assert.ok(await recordOf(w, key), `${what}: recorded`);
      assert.ok(lines.length > 0, `${what}: its lines`);
      assert.ok(lines.every((x) => !("tag" in x)), `${what}: no tag left`);
    };

    await t.test("recorded by the request, Square and Venmo", async () => {
      const w = await world({ giftCard: 1_000 });

      await send(w, partial(keyOf(333)));
      await untagged(w, keyOf(333), "card");

      const v = await world({ giftCard: 1_000 });
      const made = await send(v, partial(keyOf(334), { payment: VENMO }));

      await send(v, partial(keyOf(334), {
        payment: captureOf(made.data.paypalOrderId) }));
      await untagged(v, keyOf(334), "Venmo");
    });

    await t.test("recorded by the retry and by the sweep", async () => {
      for (const by of ["retry", "sweep"]) {
        const w = await world({ giftCard: 1_000 });
        const key = keyOf(335);

        await send(w, partial(key), { stores: lost(w) }).catch(() => null);
        await lapse(w, key);
        await (by === "retry" ? send(w, partial(key)) : sweep(w));
        await untagged(w, key, by);
      }
    });

    await t.test("recorded by the retry after any cut of the request",
      async () => {
        for (let cut = 1, hit = true; hit; cut += 1) {
          const w = await world({ giftCard: 1_000 });
          const key = keyOf(341);
          const once = cutStores(w.stores, cut);

          await send(w, partial(key), { stores: once.stores })
            .catch(() => null);
          hit = once.hit();
          await lapse(w, key);
          await send(w, partial(key)).catch(() => null);
          await untagged(w, key, `cut ${cut}, then the retry`);
        }
      });

    await t.test("an untagged hold the order takes whole is tagged by"
      + " `ready`, so its record's ending gives it back", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(342);
      const id = await untaggedHold(w, key, 1_000);
      const failed = await send(w, partial(key), { square: down(w) });

      assert.equal(failed.status, 503, failed.text);
      assert.equal(await heldOn(w, PAT, id), 1_000, "held at its amount");
      await sweep(w);
      assert.equal(await heldOn(w, PAT, id), 0, "tagged: given back");
    });

    await t.test("a recorded order's holds never go back, its lines"
      + " tagged or not", async () => {
      const w = await world({ giftCard: 1_000 });
      const key = keyOf(343);

      await send(w, partial(key));

      const id = await reservedOf(w, key);

      // Seam: the recorded order's lines tagged as its record's, as a run
      // cut before it dropped the tags leaves them.
      await spendCredit(w.stores, PAT, { orderId: id, amount: 1_000,
        now: NOW, kind: GIFT_CARD, tag: OLD });
      assert.ok(taggedAs(await getLedger(w.stores, PAT), id, GIFT_CARD, OLD),
        "tagged");
      assert.equal(await giveBackTagged(w.stores, addressHash(PAT),
        { id, tag: OLD, now: NOW }), 0, "nothing given back");
      await paidOnce(w, key, "after the give-back");
    });

    await t.test("a give-back that read the ledger before the next record"
      + " tagged it takes nothing of that record's", async () => {
      const w = await world({ giftCard: 1_000 });
      const id = await untaggedHold(w, keyOf(344), 1_000);
      const key = `credit/${addressHash(PAT)}`;

      await spendCredit(w.stores, PAT, { orderId: id, amount: 1_000,
        now: NOW, kind: GIFT_CARD, tag: OLD });

      const stale = structuredClone(await w.stores.customers.get(key));

      // The next record's `ready` tags the hold as its own.
      await spendCredit(w.stores, PAT, { orderId: id, amount: 1_000,
        now: NOW, kind: GIFT_CARD, tag: NEW });

      const customers = { ...w.stores.customers, get: async (k, ...rest) =>
        (k === key ? stale : w.stores.customers.get(k, ...rest)) };
      const back = await giveBackTagged({ ...w.stores, customers },
        addressHash(PAT), { id, tag: OLD, now: NOW });

      assert.equal(back, 0, "nothing given back");
      assert.equal(await heldOn(w, PAT, id), 1_000, "the hold kept");
      assert.ok(taggedAs(await getLedger(w.stores, PAT), id, GIFT_CARD, NEW),
        "the next record's tag kept");
    });

    await t.test("a kind with no line of the order is not tagged",
      async () => {
        const w = await world({ giftCard: 1_000 });
        const id = await untaggedHold(w, keyOf(345), 1_000);

        await spendCredit(w.stores, PAT, { orderId: id, amount: 1_000,
          now: NOW, kind: GIFT_CARD, tag: OLD });

        const ledger = await getLedger(w.stores, PAT);

        assert.equal(taggedAs(ledger, id, GIFT_CARD, OLD), true, "gift card");
        assert.equal(taggedAs(ledger, id, CREDIT, OLD), false, "store credit");
      });
  });

  it("9, M13. `holder` ends the job on a recorded order: a submission"
    + " whose order is recorded just after the check before the claim"
    + " answers 200 with its record, charges nothing and ends the job"
    + " `already`", async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(336);
    const first = await send(w, partial(key));
    const id = first.data.orderId;

    // The job's record gone, as when a record goes, and the order's
    // record read as missing until the claim is written: it landed
    // between the check and the claim.
    await w.stores.jobs.delete(PATH(key));

    const claimed = { yet: false };
    const jobs = { ...w.stores.jobs };
    const orders = { ...w.stores.orders, get: async (k, ...rest) =>
      (!claimed.yet && k === `order/${id}` ? null
        : w.stores.orders.get(k, ...rest)) };

    for (const method of ["set", "create", "swap"]) {
      jobs[method] = async (k, ...rest) => {
        if (k === PATH(key)) claimed.yet = true;

        return w.stores.jobs[method](k, ...rest);
      };
    }

    const again = await send(w, partial(key, { attempt: 2 }),
      { stores: { ...w.stores, jobs, orders } });

    assert.equal(again.status, 200, again.text);
    assert.equal(again.text, first.text, "answered from its record");
    await paidOnce(w, key, "found by holder");
    assert.equal((await jobOf(w, key))?.end?.reason, "already",
      "ended by `holder`");
  });

  it("20, M15. PayPal's read of an approved order is not a capture: a"
    + " capture request that never reached PayPal is found unpaid by the"
    + " sweep's look, which captures nothing and records nothing",
  SLOW, async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(337);
    const made = await send(w, partial(key, { payment: VENMO }));
    const paypalOrderId = made.data.paypalOrderId;
    const unsent = { ...w.paypal, captureOrder: async () => {
      throw new TypeError("fetch failed");
    } };
    const answer = await send(w, partial(key, {
      payment: captureOf(paypalOrderId) }), { paypal: unsent });

    assert.equal(answer.status, 503, answer.text);
    await sweep(w, PAGE_GRACE + MINUTE, { paypal: approvedPaypal(w) });
    assert.equal(capturesOf(w, paypalOrderId), 0, "the look captured");
    assert.equal(await recordOf(w, key), null, "recorded unpaid");
    assert.equal((await jobOf(w, key))?.end?.reason, "unpaid");
    assert.equal(await leftOn(w, PAT), 1_000, "the holds given back");
  });

  it("20, M15. PayPal's read of a completed order is a capture: one"
    + " stranded unrecorded is recorded by the sweep, captured once",
  { ...SLOW, todo: NEEDS_READ }, async () => {
    readRecorded();

    const s = await stranded(keyOf(346));

    await sweep(s.w, PAGE_GRACE + MINUTE);
    assert.ok(await recordOf(s.w, s.key), "recorded");
    assert.equal(capturesOf(s.w, s.paypalOrderId), 1, "captured once");
    await moneyHolds(s.w, s.key, "the stranded capture");
  });

  it("23, M16. A PayPal read that fails is not \"nothing paid\": a capture"
    + " stranded while PayPal cannot be reached keeps its record and its"
    + " holds", SLOW, async () => {
    const s = await stranded(keyOf(338));
    const paypal = { ...s.w.paypal, getOrder: async () => {
      const real = await import("../netlify/functions/lib/paypal.mjs");

      return real.getOrder("ORDER", { env: { PAYPAL_ENV: "sandbox",
        PAYPAL_CLIENT_ID: "test-only-id",
        PAYPAL_CLIENT_SECRET: "test-only-secret" }, fetchImpl: async () => {
        throw new TypeError("fetch failed");
      } });
    } };
    const id = await reservedOf(s.w, s.key);

    await sweep(s.w, PAGE_GRACE + MINUTE, { paypal });
    await sweep(s.w, DAY + HOUR, { paypal });

    const record = await jobOf(s.w, s.key);

    assert.equal(await recordOf(s.w, s.key), null, "recorded unread");
    assert.ok(record && !record.end, `ended ${record?.end?.reason}`);
    assert.equal(await heldOn(s.w, PAT, id), 1_000, "the holds kept");
  });

  it("38, N9. An order's record whose write landed and whose answer was"
    + " lost stands: the retry answers 200 with it, the sweep ends the job"
    + " `done`, and neither parks it nor tells the farm it is unrecorded",
  SLOW, async (t) => {
    const BY = {
      "the retry": async (w, key, stores) => {
        const answer = await send(w, partial(key), { stores });

        assert.equal(answer.status, 200, answer.text);
      },
      "the sweep": (w, key, stores) => sweep(w, PAGE_GRACE + MINUTE,
        { now: at(PAGE_GRACE + MINUTE), stores }),
    };

    for (const [by, look] of Object.entries(BY)) {
      await t.test(by, async () => {
        const w = await world({ giftCard: 1_000 });
        const key = keyOf(by === "the retry" ? 347 : 348);
        const answerLost = { ...w.stores, orders: faultyStore(w.stores.orders,
          (method, k) => (k.startsWith("order/") ? "lose" : null)) };

        await send(w, partial(key), { stores: lost(w) }).catch(() => null);
        await lapse(w, key);
        await look(w, key, answerLost);
        assert.equal((await jobOf(w, key))?.end?.status, "done", by);
        assert.equal(alertsOf(w, "job.checkout.unrecorded").length, 0,
          `${by}: the farm told it is unrecorded`);
        await paidOnce(w, key, by);
      });
    }
  });

  it("40, N2. A first run whose renewal before the payment request leaves"
    + " it less than the request's cap and 2 s of lease sends nothing: it"
    + " answers 503 with the words for an unreachable processor, keeps the"
    + " holds, and the page's retry charges once", SLOW, async () => {
    const w = await world({ giftCard: 1_000 });
    const key = keyOf(349);
    // A renewal that takes 5 s leaves 7 s of the request's 12 s lease,
    // under the cap of 6 s and 2 s.
    const slow = slowRenewal(w, key, 5 * SECOND);
    const answer = await send(w, partial(key), { stores: slow.stores });
    const id = await reservedOf(w, key);

    assert.ok(slow.seen.slowed, "the renewal before the payment request");
    assert.equal(answer.status, 503, answer.text);
    assert.equal(answer.data?.message, UNREACHABLE);
    assert.equal(await chargesOf(key), 0, "nothing sent");
    assert.equal(await heldOn(w, PAT, id), 1_000, "the holds kept");
    assert.equal((await jobOf(w, key))?.end ?? null, null, "not ended");
    await lapse(w, key);

    const retry = await send(w, partial(key));

    assert.equal(retry.status, 200, retry.text);
    await paidOnce(w, key, "the page's retry");
  });
});

describe("the base of resumable jobs, properties 33 and 34", () => {
  it("33. `ctx.renew()` writes the claim alone, renewing the lease from"
    + " the clock, answers the milliseconds left, and a run that lost its"
    + " claim stops there, so a money step that renews before its call"
    + " never calls after a takeover", toy.ONE, async () => {
    const w = await toy.world();
    const job = await toy.toyJob();
    const time = { t: toy.NOW.getTime() };
    const clock = () => new Date(time.t);
    const seen = {};

    w.hooks["before:charge"] = async (ctx) => {
      const before = structuredClone(toy.recordOf(w));

      time.t += 5 * SECOND;
      seen.left = await ctx.renew();
      seen.before = before;
      seen.after = structuredClone(toy.recordOf(w));
    };

    const done = await toy.run(w, job, { clock, now: toy.NOW });

    assert.equal(done.status, "done");
    assert.equal(seen.left, toy.LEASE.request, "the lease left");
    assert.equal(seen.after.claim.until,
      new Date(time.t + toy.LEASE.request).toISOString(), "from the clock");
    // Every write moves `updatedAt`: nothing else but the claim may.
    assert.deepEqual({ ...seen.after, claim: null, updatedAt: null },
      { ...seen.before, claim: null, updatedAt: null },
      "the claim alone written");

    // A run held before its call while another takes over.
    const v = await toy.world();
    const again = await toy.toyJob();
    const gate = toy.gate();
    const called = { a: false };

    v.hooks["before:charge"] = async (ctx) => {
      if (v.ran.charge !== 1) return;
      await gate.wait();
      await ctx.renew();
      called.a = true;
    };

    const dead = toy.run(v, again);

    await gate.arrived;

    const next = await toy.run(v, again,
      { now: toy.at(toy.LEASE.request + SECOND) });

    gate.free();
    assert.equal((await dead).status, "busy", "the dead run stops");
    assert.equal(called.a, false, "it never calls after the takeover");
    assert.equal(next.status, "done");
    assert.deepEqual(await v.stores.customers.get("toy/wallet"),
      { balance: 1_500, lines: [toy.KEY] }, "charged once");
  });

  it("34. A job's `facts(stores, record)` is read for every park's alert,"
    + " the sweep's `refused-late` included, and appears in the alert and"
    + " never in the record; an answer holding an address or a code, or"
    + " one that throws, is dropped and the alert notes why", toy.ONE,
  async (t) => {
    const FACT = "NFF-2612-FACTS1";
    const parkWith = async (facts) => {
      const { Park } = await toy.base();
      const w = await toy.world();
      const job = await toy.toyJob({ facts });

      w.hooks["before:notify"] = () => {
        throw new Park("unreachable");
      };
      await toy.run(w, job);

      return w;
    };
    const lines = captureLines(t);
    const shown = await parkWith(async () => ({ order: FACT, total: 2_000 }));
    const text = shown.box.sent.map(toy.textOf).join("\n");

    assert.ok(text.includes(FACT), "the facts in the alert");
    assert.match(text, /\b2000\b/);
    assert.ok(!JSON.stringify([...shown.stores.jobs.data.values()])
      .includes(FACT), "never in the record");

    // The sweep's `refused-late`.
    const w = await toy.world();
    const late = await toy.toyJob({ name: "toy-facts", lateRetry: true,
      abandon: { after: toy.DAY, run: async () => {} },
      facts: async () => ({ order: FACT }) });

    w.hooks["before:charge"] = toy.failing("the service is down");
    await toy.run(w, late);
    delete w.hooks["before:charge"];
    await toy.sweepOf(w, [late])(toy.at(2 * toy.DAY));
    assert.ok(w.box.sent.map(toy.textOf).join("\n").includes(FACT),
      "the sweep's park names the facts");

    const dropped = {
      address: async () => ({ account: toy.PAT }),
      code: async () => ({ card: toy.CODE }),
      throws: async () => {
        throw new Error("no facts");
      },
    };

    for (const [why, facts] of Object.entries(dropped)) {
      const from = lines.length;
      const parked = await parkWith(facts);
      const said = parked.box.sent.map(toy.textOf).join("\n");

      assert.equal(parked.box.sent.length, 1, `${why}: the alert goes`);
      toy.holdsNeither(said, `${why}: the alert`);
      assert.match(`${said}\n${lines.slice(from).join("\n")}`, /facts/i,
        `${why}: noted why`);
    }
  });
});
