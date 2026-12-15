// The implementer's own tests for gift cards, step 1, beside the
// criteria in giftcards-ledger.test.mjs: the parts those do not reach.
// A ledger read with a gift card entry on it (`expiresAt: null`), the
// ledger's move on a rename when the new address holds one already,
// each point a crash can cut a move short, a frozen ledger refusing
// every write, `creditFrom` following a move, and the move's log line.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  mergeCustomer, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  getCustomer, getOrder, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const TZ = "America/New_York";
const ny = (iso, h = 9) => instant(iso, h, 0, TZ);
const PAT = "pat@example.com";
const NEW = "pat.new@example.com";
const CARD = "GC-4M7Q-2K9D";
const HOST = { group: "vff", round: "2026-11-08", kind: "host" };
// The repo's own Square fake, and Resend unconfigured: nothing leaves.
const ENV = { SQUARE_ENV: "fake", SITE_CONTEXT: "dev", MAIL_DRIVER: "log" };
const NOW = ny("2026-11-25");

const seed = async (stores, email = PAT) => {
  await credit.grantCredit(stores, email, {
    amount: 1_000, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
  });
  await credit.grantGiftCard(stores, email, {
    amount: 2_500, card: CARD, now: ny("2026-11-10"),
  });
};

const both = async (stores, email) => ({
  credit: await credit.creditBalance(stores, email, NOW),
  giftCard: await credit.creditBalance(stores, email, NOW,
    credit.GIFT_CARD),
});

// The console lines the call writes.
const logged = async (t, fn) => {
  const lines = [];

  t.mock.method(console, "info", (...args) => {
    lines.push(args.map(String).join(" "));
  });

  const result = await fn();

  console.info.mock.restore();

  return { lines, result };
};

describe("a ledger holding gift card money", () => {
  it("spends store credit by default past a gift card entry", async () => {
    const stores = testStores();

    await credit.grantGiftCard(stores, PAT, {
      amount: 2_500, card: CARD, now: ny("2026-11-08"),
    });
    await credit.grantCredit(stores, PAT, {
      amount: 1_000, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
    });
    await credit.spendCredit(stores, PAT, {
      orderId: "NFF-2611-AAAA", amount: 400, now: NOW,
    });

    assert.deepEqual(await both(stores, PAT), { credit: 600, giftCard: 2_500 });
  });

  it("sorts no expiry after every expiry", () => {
    const entries = [
      { expiresAt: null }, { expiresAt: "2027-01-01T04:59:00.000Z" },
      { expiresAt: null }, { expiresAt: "2026-01-01T04:59:00.000Z" },
    ];

    assert.deepEqual([...entries].sort(credit.bySoonest)
      .map((e) => e.expiresAt), [
      "2026-01-01T04:59:00.000Z", "2027-01-01T04:59:00.000Z", null, null,
    ]);
  });

  it("lists only store credit with something left as expiring",
    async () => {
      const stores = testStores();

      await seed(stores);
      await credit.grantCredit(stores, PAT, {
        amount: 300, from: { ...HOST, round: "2026-11-15" },
        now: ny("2026-11-16"), timeZone: TZ,
      });
      await credit.spendCredit(stores, PAT, {
        orderId: "NFF-2611-AAAA", amount: 1_100, now: NOW,
      });

      assert.deepEqual(credit.creditExpiries(
        await credit.getLedger(stores, PAT), NOW), [
        { amount: 200, expiresAt: "2027-01-01T04:59:00.000Z" },
      ]);
    });

  it("treats store credit with no expiry on it as expired", () => {
    assert.equal(credit.live({ from: HOST, expiresAt: null }, NOW), false);
    assert.equal(credit.live({ from: HOST }, NOW), false);
  });

  it("refuses gift card money through grantCredit", async () => {
    await assert.rejects(credit.grantCredit(testStores(), PAT, {
      amount: 2_500, from: { kind: "giftcard", card: CARD }, now: NOW,
      timeZone: TZ,
    }), /grantGiftCard/);
  });

  it("restores each kind under one refund id", async () => {
    const stores = testStores();
    const ORDER = "NFF-2611-BOTH";

    await seed(stores);
    for (const [kind, amount] of [["credit", 600], ["giftcard", 1_500]]) {
      await credit.spendCredit(stores, PAT, {
        orderId: ORDER, amount, now: NOW, kind,
      });
    }
    for (const kind of ["giftcard", "credit"]) {
      await credit.restoreCredit(stores, PAT, {
        orderId: ORDER, amount: 5_000, refundId: "r-1", now: NOW, kind,
      });
    }

    assert.deepEqual(await both(stores, PAT),
      { credit: 1_000, giftCard: 2_500 });
  });

  it("sweeps a stranded order holding both kinds as one", async () => {
    const stores = testStores();
    const ORDER = "NFF-2611-LOST";

    await seed(stores);
    for (const [kind, amount] of [["credit", 600], ["giftcard", 1_500]]) {
      await credit.spendCredit(stores, PAT, {
        orderId: ORDER, amount, now: ny("2026-11-23"), kind,
      });
    }

    assert.deepEqual(await credit.sweepStrandedCredit(stores, { now: NOW }),
      [{ email: PAT, orderId: ORDER, restored: 2_100 }]);
    assert.deepEqual(await both(stores, PAT),
      { credit: 1_000, giftCard: 2_500 });
  });
});

describe("a rename moves the ledger", () => {
  it("merges into a ledger the new address already holds", async () => {
    const stores = testStores();

    await saveCustomer(stores, { email: PAT, name: "Pat" });
    await seed(stores);
    // Granted to the new address before it had an account.
    await credit.grantCredit(stores, NEW, {
      amount: 500, from: { ...HOST, kind: "share" }, now: ny("2026-11-20"),
      timeZone: TZ,
    });

    const report = await renameCustomer(stores, PAT, NEW, {
      apply: true, env: ENV, now: NOW,
    });

    assert.equal(report.credit, 2);
    assert.deepEqual(await both(stores, NEW),
      { credit: 1_500, giftCard: 2_500 });
    assert.deepEqual((await credit.getLedger(stores, PAT)).entries, []);
  });


  it("logs the move masked, with both balances before and after",
    async (t) => {
      const stores = testStores();

      await saveCustomer(stores, { email: PAT, name: "Pat" });
      await seed(stores);

      const { lines } = await logged(t, () => renameCustomer(stores, PAT,
        NEW, { apply: true, by: "farmer", env: ENV, now: NOW }));
      const moved = lines.filter((l) => l.includes("credit.moved"));

      assert.equal(moved.length, 1, "one line per move");

      const line = JSON.parse(moved[0]);

      assert.equal(line.by, "farmer");
      assert.equal(line.record, maskEmail(PAT));
      assert.equal(line.target, maskEmail(NEW));
      assert.equal(line.grants, 2);
      assert.deepEqual(line.before, {
        record: { credit: 1_000, giftCard: 2_500 },
        target: { credit: 0, giftCard: 0 },
      });
      assert.deepEqual(line.after, {
        record: { credit: 0, giftCard: 0 },
        target: { credit: 1_000, giftCard: 2_500 },
      });
      assert.ok(!moved[0].includes(PAT) && !moved[0].includes(NEW),
        "no full address");
    });

  it("logs nothing when there is no ledger to move", async (t) => {
    const stores = testStores();

    await saveCustomer(stores, { email: PAT, name: "Pat" });

    const { lines, result } = await logged(t, () => renameCustomer(stores,
      PAT, NEW, { apply: true, env: ENV, now: NOW }));

    assert.equal(result.credit, 0);
    assert.ok(!lines.some((l) => l.includes("credit.moved")));
  });
});

// Makes the first call of `method` on `key` in the customers store
// throw, as a process that died there would leave things.
const crashOnce = (stores, method, key) => {
  const store = stores.customers;
  const real = store[method].bind(store);
  let crashed = false;

  store[method] = async (at, ...rest) => {
    if (!crashed && at === key) {
      crashed = true;
      throw new Error("store down");
    }

    return real(at, ...rest);
  };
};

// Makes the first call of `method` on `key` never answer: the process
// died there, and nothing after it runs, not even a clean-up.
const dieAt = (stores, method, key) => {
  const store = stores.customers;
  const real = store[method].bind(store);
  let died = false;

  store[method] = async (at, ...rest) => {
    if (!died && at === key) {
      died = true;
      await new Promise(() => {});
    }

    return real(at, ...rest);
  };
};

// Starts a rename that dies where `dieAt` says, and lets it get there.
const diedRename = async (stores) => {
  rename(stores).catch(() => null);
  for (let i = 0; i < 100; i += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

const rename = (stores) => renameCustomer(stores, PAT, NEW, {
  apply: true, env: ENV, now: NOW,
});

// The old ledger, frozen for its move to NEW.
const frozenAt = async (stores) => {
  const ledger = await credit.getLedger(stores, PAT);

  assert.equal(ledger.movingTo, NEW, "the old ledger is frozen");
  assert.equal(credit.balanceOf(ledger, NOW), 0, "it reads as empty");
  assert.equal(credit.balanceOf(ledger, NOW, credit.GIFT_CARD), 0);

  return ledger;
};

describe("a move cut short", () => {
  it("after the freeze: the rerun copies and deletes", async () => {
    const stores = testStores();

    await saveCustomer(stores, { email: PAT, name: "Pat" });
    await seed(stores);
    dieAt(stores, "create", credit.creditKey(NEW));

    await diedRename(stores);
    await frozenAt(stores);
    assert.deepEqual((await credit.getLedger(stores, NEW)).entries, []);

    await rename(stores);

    assert.deepEqual(await both(stores, NEW),
      { credit: 1_000, giftCard: 2_500 });
    assert.deepEqual((await credit.getLedger(stores, PAT)).entries, []);
  });

  it("after the copy, before the delete: the rerun only deletes",
    async (t) => {
      const stores = testStores();

      await saveCustomer(stores, { email: PAT, name: "Pat" });
      await seed(stores);
      crashOnce(stores, "delete", credit.creditKey(PAT));

      await assert.rejects(rename(stores), /store down/);
      await frozenAt(stores);
      assert.deepEqual(await both(stores, NEW),
        { credit: 1_000, giftCard: 2_500 }, "copied to the new first");

      const { lines } = await logged(t, () => rename(stores));

      assert.deepEqual(await both(stores, NEW),
        { credit: 1_000, giftCard: 2_500 }, "nothing moved twice");
      assert.deepEqual((await credit.getLedger(stores, PAT)).entries, []);
      assert.ok(!lines.some((l) => l.includes("credit.moved")),
        "the move was logged once, by the run that copied it");
    });

  it("refuses every write to a frozen ledger, with nothing changed",
    async () => {
      const stores = testStores();

      await saveCustomer(stores, { email: PAT, name: "Pat" });
      await seed(stores);
      await credit.spendCredit(stores, PAT, {
        orderId: "NFF-2611-HELD", amount: 300, now: NOW,
      });
      dieAt(stores, "create", credit.creditKey(NEW));
      await diedRename(stores);

      const frozen = await frozenAt(stores);
      const writes = {
        spend: () => credit.spendCredit(stores, PAT, {
          orderId: "NFF-2611-LATE", amount: 100, now: NOW,
        }),
        spendGift: () => credit.spendCredit(stores, PAT, {
          orderId: "NFF-2611-LATE", amount: 100, now: NOW, kind: "giftcard",
        }),
        restore: () => credit.restoreCredit(stores, PAT, {
          orderId: "NFF-2611-HELD", amount: 300, refundId: "r-1", now: NOW,
        }),
        grant: () => credit.grantCredit(stores, PAT, {
          amount: 700, from: { ...HOST, kind: "share" }, now: NOW,
          timeZone: TZ,
        }),
        gift: () => credit.grantGiftCard(stores, PAT, {
          amount: 1_000, card: "GC-8T3V-6H1P", now: NOW,
        }),
        void: () => credit.voidCredit(stores, PAT, { now: NOW }),
        elsewhere: () => credit.mergeLedger(stores, PAT,
          "pat.other@example.com"),
      };

      for (const [name, write] of Object.entries(writes)) {
        await assert.rejects(write(), credit.LedgerMoving, name);
        assert.deepEqual(await credit.getLedger(stores, PAT), frozen, name);
      }
      assert.deepEqual(await credit.sweepStrandedCredit(stores, {
        now: ny("2026-11-27"),
      }), [], "the sweep leaves a frozen ledger to its move");
    });
});

describe("a move that fails", () => {
  it("unfreezes the old ledger when the new one holds none of it, " +
    "logged", async (t) => {
    const stores = testStores();

    await seed(stores);
    crashOnce(stores, "create", credit.creditKey(NEW));

    const { lines } = await logged(t, () => credit.mergeLedger(stores, PAT,
      NEW).catch((error) => error));
    const thawed = lines.filter((l) => l.includes("credit.thawed"));

    assert.equal((await credit.getLedger(stores, PAT)).movingTo, undefined);
    assert.equal(thawed.length, 1);
    assert.equal(JSON.parse(thawed[0]).record, maskEmail(PAT));
    assert.deepEqual(await both(stores, PAT),
      { credit: 1_000, giftCard: 2_500 });
  });
});

describe("a whole restore", () => {
  it("refuses more than the order holds, and puts nothing back",
    async () => {
      const stores = testStores();

      await seed(stores);
      await credit.spendCredit(stores, PAT, {
        orderId: "NFF-2611-PART", amount: 300, now: NOW,
      });

      await assert.rejects(credit.restoreCredit(stores, PAT, {
        orderId: "NFF-2611-PART", amount: 500, refundId: "r1", now: NOW,
        whole: true,
      }), /holds less/);
      assert.equal(await credit.creditBalance(stores, PAT, NOW), 700);
    });
});

describe("a move left frozen", () => {
  it("counts as stuck with no start time on its freeze", async () => {
    const stores = testStores();

    await seed(stores);
    await stores.customers.set(credit.creditKey(PAT), {
      ...await credit.getLedger(stores, PAT), movingTo: NEW,
    });

    const stuck = await credit.stuckMoves(stores, { now: NOW });

    assert.deepEqual(stuck.map((l) => l.email), [PAT]);
  });

  it("is not stuck within the hour", async () => {
    const stores = testStores();

    await seed(stores);
    await stores.customers.set(credit.creditKey(PAT), {
      ...await credit.getLedger(stores, PAT), movingTo: NEW,
      movingSince: NOW.toISOString(),
    });

    assert.deepEqual(await credit.stuckMoves(stores, {
      now: new Date(NOW.getTime() + credit.STUCK_MS),
    }), []);
  });
});

describe("a rename run again", () => {
  it("leaves no mark on the record once it finishes", async () => {
    const stores = testStores();

    await saveCustomer(stores, { email: PAT, name: "Pat" });
    await seed(stores);
    crashOnce(stores, "delete", `customer/${addressHash(PAT)}`);
    await assert.rejects(rename(stores), /store down/);
    assert.ok((await getCustomer(stores, NEW)).renamedFrom, "marked");

    await rename(stores);

    assert.equal(await getCustomer(stores, PAT), null);
    assert.equal((await getCustomer(stores, NEW)).renamedFrom, undefined);
  });

  it("refuses an account the rename did not write", async () => {
    const stores = testStores();

    await saveCustomer(stores, { email: PAT, name: "Pat" });
    await saveCustomer(stores, { email: NEW, name: "Someone" });

    await assert.rejects(rename(stores), /already has an account/);
  });
});

describe("orders follow the ledger", () => {
  const ORDER = { status: "paid", lines: [], totals: { total: 0 } };
  const orderOf = (stores, id, creditFrom) => saveOrder(stores, {
    ...ORDER, id, submittedAt: NOW.toISOString(),
    customer: { email: PAT, name: "Pat" },
    ...(creditFrom ? { creditFrom } : {}),
  }, NOW);

  for (const [how, move] of [
    ["a rename", (stores) => rename(stores)],
    ["a merge", async (stores) => {
      await saveCustomer(stores, { email: NEW, name: "Pat" });
      await mergeCustomer(stores, PAT, NEW, {
        apply: true, env: ENV, now: NOW,
      });
    }],
  ]) {
    it(`moves creditFrom that named the old address, on ${how}`,
      async () => {
        const stores = testStores();

        await saveCustomer(stores, { email: PAT, name: "Pat" });
        await orderOf(stores, "NFF-2611-MINE", PAT);
        // Typed as PAT on the form, signed in as someone else.
        await orderOf(stores, "NFF-2611-THEIRS", "sam@example.com");
        await orderOf(stores, "NFF-2611-NONE");
        await move(stores);

        assert.equal((await getOrder(stores, "NFF-2611-MINE")).creditFrom,
          NEW);
        assert.equal((await getOrder(stores, "NFF-2611-THEIRS"))
          .creditFrom, "sam@example.com");
        assert.equal((await getOrder(stores, "NFF-2611-NONE")).creditFrom,
          undefined);
      });
  }
});

describe("a ledger kind", () => {
  it("is refused with its type named and its value left out", () => {
    const ledger = { email: PAT, entries: [] };

    assert.throws(() => credit.balanceOf(ledger, NOW, { secret: "s3" }),
      (error) => error instanceof TypeError
        && /object/.test(error.message) && !/s3/.test(error.message));
    assert.throws(() => credit.heldBy(ledger, "x", "gift-card"),
      (error) => /string/.test(error.message)
        && !/gift-card/.test(error.message));
  });
});
