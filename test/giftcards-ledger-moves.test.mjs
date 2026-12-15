// Criteria tests for gift cards, step 1's fix round: moving a ledger
// to a new address (an email change, the farm's rename, a customer
// merge) and the `kind` the ledger's functions take. They follow the
// twelve in giftcards-ledger.test.mjs, numbered on from them. The
// criteria come word for word from the QA and security reviews of
// docs/gift-cards.md, "Build order", step 1, and issue #1029 (Gift
// cards and one account balance beside farm credit).
//
// The name keeps this file out of `npm test`, which runs *.test.mjs,
// until the fix is built: the implementer renames it to
// giftcards-ledger-moves.test.mjs then. Written before the fix, by a
// different agent. What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import {
  mergeCustomer, refundOrder, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import {
  finishEmailChange,
} from "../netlify/functions/lib/email-change.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  getCustomer, getOrder, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";

const TZ = "America/New_York";
const ny = (iso, h = 9, m = 0) => instant(iso, h, m, TZ);
const OLD = "pat@example.com";
const NEW = "pat.new@example.com";
const CARD = "GC-4M7Q-2K9D";
const HOST = { group: "vff", round: "2026-11-08", kind: "host" };
const SHARE = { group: "vff", round: "2026-11-22", kind: "share" };
const NOW = ny("2026-11-25");
// The repo's own Square fake, Resend unconfigured, mail to the log:
// nothing leaves the machine.
const ENV = { SQUARE_ENV: "fake", SITE_CONTEXT: "dev", MAIL_DRIVER: "log" };

// A customer at OLD with $15 of farm credit and a $25 gift card.
const GRANTED = 4_000;
const seed = async (stores) => {
  await saveCustomer(stores, { email: OLD, name: "Pat" });
  await credit.grantCredit(stores, OLD, {
    amount: 1_500, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
  });
  await credit.grantGiftCard(stores, OLD, {
    amount: 2_500, card: CARD, now: ny("2026-11-10"),
  });
};

// Both balances an address holds now, summed.
const holds = async (stores, email) =>
  await credit.creditBalance(stores, email, NOW)
  + await credit.creditBalance(stores, email, NOW, "giftcard");

const balances = async (stores, email) => ({
  credit: await credit.creditBalance(stores, email, NOW),
  giftCard: await credit.creditBalance(stores, email, NOW, "giftcard"),
});

const ids = async (stores, email) => (await credit.getLedger(stores, email))
  .entries.map((e) => e.id).sort();

// What one write did, or 0 when it was refused.
const outcome = async (write) => {
  try {
    return await write();
  } catch {
    return 0;
  }
};

// Runs `during` once, just before the first write of `key`'s ledger:
// for a move into it, after the move has read the old ledger and
// before it ends.
const beforeFirstWrite = (stores, key, during) => {
  const store = stores.customers;
  const state = { fired: false };

  for (const method of ["set", "create", "swap"]) {
    const real = store[method].bind(store);

    store[method] = async (at, ...rest) => {
      if (at === key && !state.fired) {
        state.fired = true;
        await during();
      }

      return real(at, ...rest);
    };
  }
};

// The two ways a ledger moves under its owner: the ledger's own move,
// and the customer's email change, whose old session is still live.
const MOVERS = [
  ["mergeLedger", (stores) => credit.mergeLedger(stores, OLD, NEW)],
  ["the email change", async (stores) => assert.deepEqual(
    await finishEmailChange(stores, { email: NEW, changeFrom: OLD },
      { now: NOW, env: ENV }),
    { ok: true, email: NEW })],
];

// Each write that may land on the old address mid-move. `before` sets
// it up, `during` makes it and says what it did, and `check` holds
// the money to account: what the new address holds, plus what the
// order still holds, is what was granted.
const ORDER = "NFF-2611-RACE";
const WRITES = [
  {
    name: "a spend",
    before: async () => {},
    during: (stores) => outcome(async () => {
      await credit.spendCredit(stores, OLD, {
        orderId: ORDER, amount: 400, now: NOW,
      });

      return 400;
    }),
    check: async (stores, taken, what) => {
      const ledger = await credit.getLedger(stores, NEW);

      assert.equal(credit.heldBy(ledger, ORDER), taken, what);
      assert.equal(await holds(stores, NEW) + taken, GRANTED, what);
    },
  },
  {
    name: "a restore",
    before: (stores) => credit.spendCredit(stores, OLD, {
      orderId: ORDER, amount: 600, now: ny("2026-11-24"),
    }),
    during: (stores) => outcome(async () => (await credit.restoreCredit(
      stores, OLD, { orderId: ORDER, amount: 600, refundId: "r-1",
        now: NOW })).restored),
    check: async (stores, back, what) => {
      const ledger = await credit.getLedger(stores, NEW);

      assert.equal(credit.heldBy(ledger, ORDER), 600 - back, what);
      assert.equal(await holds(stores, NEW) + 600 - back, GRANTED, what);
    },
  },
  {
    name: "a grant",
    before: async () => {},
    during: (stores) => outcome(async () => {
      await credit.grantCredit(stores, OLD, {
        amount: 700, from: SHARE, now: NOW, timeZone: TZ,
      });

      return 700;
    }),
    check: async (stores, added, what) => {
      assert.equal(await holds(stores, NEW), GRANTED + added, what);
    },
  },
];

test("13. A write to a ledger while it is being moved is never " +
  "discarded: a spend, a restore or a grant that lands on the old " +
  "address between the move's read and its end either shows in the new " +
  "address's ledger afterward or was refused with nothing taken.",
async () => {
  const cases = MOVERS.flatMap(([how, move]) =>
    WRITES.map((write) => ({ how, move, write })));

  for (const { how, move, write } of cases) {
    const stores = testStores();
    const what = `${write.name} during ${how}`;
    let did = null;

    await seed(stores);
    await write.before(stores);
    beforeFirstWrite(stores, credit.creditKey(NEW), async () => {
      did = await write.during(stores);
    });
    await move(stores);

    assert.notEqual(did, null, `${what} was made mid-move`);
    await write.check(stores, did, what);
  }
});

test("14. After a move the old address holds no ledger, and a spend " +
  "against it is refused.", async () => {
  for (const [how, move] of MOVERS) {
    const stores = testStores();

    await seed(stores);
    await move(stores);

    assert.deepEqual((await credit.getLedger(stores, OLD)).entries, [],
      `no ledger at the old address after ${how}`);
    for (const kind of ["credit", "giftcard"]) {
      await assert.rejects(async () => credit.spendCredit(stores, OLD, {
        orderId: "NFF-2611-LATE", amount: 100, now: NOW, kind,
      }), `a spend of ${kind} at the old address after ${how}`);
    }
    assert.deepEqual((await credit.getLedger(stores, OLD)).entries, []);
    assert.deepEqual(await balances(stores, NEW),
      { credit: 1_500, giftCard: 2_500 }, `nothing taken after ${how}`);
  }
});

// An order paid in full with farm credit, which also spent gift card
// money on the ledger, and its record naming OLD as checkout does.
const PAID = "NFF-2611-K3WM";
const paidOrder = async (stores) => {
  const at = ny("2026-11-24");

  await credit.spendCredit(stores, OLD, {
    orderId: PAID, amount: 1_500, now: at,
  });
  await credit.spendCredit(stores, OLD, {
    orderId: PAID, amount: 1_000, now: at, kind: "giftcard",
  });
  await saveOrder(stores, {
    id: PAID, status: "paid", submittedAt: at.toISOString(),
    customer: { email: OLD, name: "Pat" },
    creditFrom: OLD,
    lines: [],
    totals: { total: 1_500 },
    payments: [{ amount: 1_500, via: "credit" }],
    refunds: [],
  }, at);
};

test("15. A refund made after a customer's email change, after the " +
  "farm's rename and after a customer merge restores to the ledger at " +
  "the customer's current address, in the kind the order spent.",
async () => {
  const paths = [
    ["the email change", async (stores) => assert.deepEqual(
      await finishEmailChange(stores, { email: NEW, changeFrom: OLD },
        { now: NOW, env: ENV }),
      { ok: true, email: NEW })],
    ["the rename", (stores) => renameCustomer(stores, OLD, NEW, {
      apply: true, env: ENV, now: NOW,
    })],
    ["the merge", async (stores) => {
      await saveCustomer(stores, { email: NEW, name: "Pat" });
      await mergeCustomer(stores, OLD, NEW, {
        apply: true, env: ENV, now: NOW,
      });
    }],
  ];

  for (const [how, move] of paths) {
    const stores = testStores();

    await seed(stores);
    await paidOrder(stores);
    await move(stores);

    // Farm credit, by the real refund path.
    await refundOrder(stores, PAID, { now: NOW, env: ENV });
    assert.deepEqual(await balances(stores, NEW),
      { credit: 1_500, giftCard: 1_500 }, `credit back after ${how}`);

    // Checkout cannot spend gift card money until step 2, so no refund
    // path puts it back yet: restoreCredit, given the address the
    // refund path takes from the order, as it would be.
    const order = await getOrder(stores, PAID);
    const { restored } = await credit.restoreCredit(stores,
      order.creditFrom || order.customer.email, {
        orderId: PAID, amount: 1_000, refundId: `refund-${PAID}-gift`,
        now: NOW, kind: "giftcard",
      });

    assert.equal(restored, 1_000, `gift card money back after ${how}`);
    assert.deepEqual(await balances(stores, NEW),
      { credit: 1_500, giftCard: 2_500 }, `both back after ${how}`);
    assert.deepEqual((await credit.getLedger(stores, OLD)).entries, [],
      `nothing at the old address after ${how}`);
  }
});

// Every log line, parsed where it is JSON.
const capture = (t) => {
  const lines = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      const text = args.map(String).join(" ");

      try {
        lines.push(JSON.parse(text));
      } catch {
        lines.push({ text });
      }
    });
  }

  return lines;
};

// The next read of the customers store throws, once, after the move
// has written the new address's ledger and deleted the old one's.
const failReadAfterMove = (stores) => {
  const store = stores.customers;
  const state = { written: false, deleted: false, failed: false };
  const into = credit.creditKey(NEW);
  const from = credit.creditKey(OLD);

  for (const method of ["set", "create", "swap"]) {
    const real = store[method].bind(store);

    store[method] = async (key, ...rest) => {
      const done = await real(key, ...rest);

      state.written = state.written || key === into;

      return done;
    };
  }

  const remove = store.delete.bind(store);

  store.delete = async (key) => {
    await remove(key);
    state.deleted = state.deleted || (state.written && key === from);
  };
  for (const method of ["get", "getTagged"]) {
    const real = store[method].bind(store);

    store[method] = async (key) => {
      if (state.deleted && !state.failed) {
        state.failed = true;
        throw new Error("The store is unreachable.");
      }

      return real(key);
    };
  }

  return state;
};

test("16. A ledger move writes its log line even when a read after the " +
  "move fails, and a rerun of a finished move moves nothing and loses " +
  "nothing.", async (t) => {
  const lines = capture(t);
  const stores = testStores();

  await seed(stores);

  const state = failReadAfterMove(stores);

  await renameCustomer(stores, OLD, NEW, {
    apply: true, by: "tester", env: ENV, now: NOW,
  }).catch(() => null);

  assert.ok(state.failed, "a read after the move failed");

  const movedAt = await ids(stores, NEW);
  const held = await balances(stores, NEW);

  assert.deepEqual(movedAt, [`giftcard/${CARD}`, "vff/2026-11-08/host"]);
  assert.deepEqual(held, { credit: 1_500, giftCard: 2_500 });

  // The farm runs the rename again when it stopped short, and the
  // ledger's move again in any case.
  if (await getCustomer(stores, OLD)) {
    await renameCustomer(stores, OLD, NEW, {
      apply: true, by: "tester", env: ENV, now: NOW,
    });
  }
  assert.equal(await credit.mergeLedger(stores, OLD, NEW), 0);

  assert.deepEqual(await ids(stores, NEW), movedAt);
  assert.deepEqual(await balances(stores, NEW), held);
  assert.deepEqual((await credit.getLedger(stores, OLD)).entries, []);

  const logged = lines.filter((l) => /credit/.test(l.event || "")
    && /mov/.test(l.event || ""));

  assert.equal(logged.length, 1, "one log line for the one move");
  assert.equal(logged[0].record, maskEmail(OLD));
  assert.ok("before" in logged[0] && "after" in logged[0],
    "the line holds the values before and after");
});

test("17. Every ledger function that takes a `kind` throws on a value " +
  "that is neither `\"credit\"` nor `\"giftcard\"`.", async () => {
  const stores = testStores();

  await seed(stores);

  const ledger = await credit.getLedger(stores, OLD);
  const spend = (kind) => credit.spendCredit(stores, OLD, {
    orderId: "NFF-2611-KIND", amount: 0, now: NOW, kind,
  });
  const restore = (kind) => credit.restoreCredit(stores, OLD, {
    orderId: "NFF-2611-KIND", amount: 0, refundId: "r-kind", now: NOW, kind,
  });
  const calls = [
    ["balanceOf", (kind) => credit.balanceOf(ledger, NOW, kind)],
    ["creditBalance",
      (kind) => credit.creditBalance(stores, OLD, NOW, kind)],
    ["heldBy", (kind) => credit.heldBy(ledger, "NFF-2611-KIND", kind)],
    ["spendCredit", spend],
    ["restoreCredit", restore],
  ];

  // Each call is sound with a kind it knows: only the kind can fail it.
  for (const [name, call] of calls) {
    await call("credit");
    await call("giftcard");
    for (const kind of ["gift", "", null, 0, {}, "__proto__", "Credit"]) {
      await assert.rejects(async () => call(kind),
        `${name} refuses ${JSON.stringify(kind)}`);
    }
  }
});
