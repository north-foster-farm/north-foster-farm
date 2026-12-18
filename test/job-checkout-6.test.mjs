// Criteria tests for the fence's reach (docs/resumable-jobs.md, "The
// base", property 38, from QA's fifth look at pull request #1081):
// checkout and the card send do not take the fence and run byte for
// byte as landed, and a checkout held in its payment past its lease
// still records its order however its takeover is cut.
//
// Written from the document by an agent that does not build it. Seams
// beyond the document's words and test/job-checkout-kit.mjs:
// - A flow's reads are its `get`, `getTagged` and `list` calls on every
//   store, and its writes its `set`, `create`, `swap` and `delete`
//   calls, the jobs store's included. "As landed" means as before the
//   fence: round 4's build, 1b471d6c6, the last with none, which holds
//   the rename's and the merge's address checks. Measured there by this
//   file's own counter: 58 and 32 for a card checkout, 66 and 34 for a
//   gift card checkout, 130 and 32 for a card send.
// - A card send's flow is the jobs run on the card's day
//   (test/job-cardsend-kit.mjs `jobsAt` at AT_EIGHT) after Lee's order.
// - The checkout held in its payment is QA's `qa-ctake` interleaving:
//   its first run waits inside Square's `createPayment` while its lease
//   runs out, the page's retry takes it over cut at one write, the
//   first run goes on, and the page's retry and the jobs settle it.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { testStores } from "../netlify/functions/lib/store.mjs";
import { AT_EIGHT, jobsAt, shop } from "./job-cardsend-kit.mjs";
import {
  DAY, MINUTE, cutStores, keyOf, lapse, order, recordOf, send, sweep, world,
} from "./job-checkout-kit.mjs";

const SLOW = { timeout: 600_000 };
const READS = ["get", "getTagged", "list"];
const WRITES = ["set", "create", "swap", "delete"];

// `stores` with each read and each write counted. -> the counter
const counted = (stores) => {
  const c = { reads: 0, writes: 0 };
  const wrap = (store) => ({ ...store,
    ...Object.fromEntries([...READS, ...WRITES].map((method) => [method,
      (...args) => {
        c[READS.includes(method) ? "reads" : "writes"] += 1;

        return store[method](...args);
      }])) });

  c.stores = Object.fromEntries(Object.entries(stores).map(([name, s]) =>
    [name, typeof s?.get === "function" ? wrap(s) : s]));

  return c;
};

// Each flow, run on counted stores. -> { reads, writes }
const FLOWS = {
  "a card checkout": [async () => {
    const w = await world();
    const c = counted(w.stores);
    const { status } = await send(w, order(keyOf(601)), { stores: c.stores });

    assert.equal(status, 200, "set up: paid");

    return c;
  }, { reads: 58, writes: 32 }],
  "a gift card checkout": [async () => {
    const w = await world({ giftCard: 1_000 });
    const c = counted(w.stores);
    const { status } = await send(w, order(keyOf(602), {
      claimedTotal: 2_000, use: { giftCard: true } }), { stores: c.stores });

    assert.equal(status, 200, "set up: paid");

    return c;
  }, { reads: 66, writes: 34 }],
  "a card send": [async () => {
    const w = await shop({ stores: testStores() });
    const c = counted(w.stores);

    await jobsAt({ ...w, stores: c.stores }, AT_EIGHT);

    return c;
  }, { reads: 130, writes: 32 }],
};

// A card checkout whose first run is held inside its payment while its
// lease runs out and the page's retry takes it over on `stores(w)`,
// then goes on, and the page's retry and the jobs settle it.
// -> { w, key, counted } with the takeover's writes counted
const heldInPayment = async (n, retryStores) => {
  const w = await world();
  const key = keyOf(700 + n);
  let open = null;
  let reached = null;
  const inside = new Promise((done) => {
    reached = done;
  });
  const gate = new Promise((done) => {
    open = done;
  });
  const slow = { ...w.square, createPayment: async (...args) => {
    reached();
    await gate;

    return w.square.createPayment(...args);
  } };
  const first = send(w, order(key), { square: slow }).catch(() => null);

  await inside;
  await lapse(w, key, 20_000);

  const retry = retryStores(w);

  await send(w, order(key, { attempt: 2 }), { stores: retry.stores })
    .catch(() => null);
  open();
  await first;
  await send(w, order(key)).catch(() => null);
  for (const after of [11 * MINUTE, DAY + 11 * MINUTE, 2 * DAY + 11 * MINUTE]) {
    await sweep(w, after).catch(() => null);
  }

  return { w, key, retry };
};

describe("38. Checkout and the card send do not take the fence", SLOW, () => {
  it("38. Their store reads and writes for one flow are the landed"
    + " build's", async (t) => {
    for (const [name, [flow, landed]] of Object.entries(FLOWS)) {
      await t.test(name, async () => {
        const { reads, writes } = await flow();

        assert.deepEqual({ reads, writes }, landed);
      });
    }
  });

  it("38. A checkout held in its payment past its lease still records its"
    + " order when the retry that took over is cut at any write",
  async (t) => {
    const { retry } = await heldInPayment(0, (w) => cutStores(w.stores, -1));
    const writes = retry.count();

    assert.ok(writes > 0, "set up: the takeover writes");
    for (let n = 1; n <= writes; n += 1) {
      await t.test(`the takeover cut at write ${n}`, async () => {
        const { w, key } = await heldInPayment(n,
          (x) => cutStores(x.stores, n, "throw"));

        assert.ok(await recordOf(w, key), "the order recorded");
      });
    }
  });
});
