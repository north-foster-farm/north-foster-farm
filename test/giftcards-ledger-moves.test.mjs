// Criteria tests for gift cards, step 1's fix rounds: moving a ledger
// to a new address (an email change, the farm's rename, a customer
// merge), refunds after a move, a move cut short, the freeze a move
// puts on its source, and the `kind` the ledger's functions take.
// They follow the twelve in giftcards-ledger.test.mjs, numbered on
// from them. The criteria come word for word from the QA and security
// reviews of docs/gift-cards.md, "Build order", step 1, and issue
// #1029 (Gift cards and one account balance beside farm credit).
//
// Written before each fix, by a different agent: 13 to 17 as
// giftcards-ledger-moves.criteria.mjs, renamed when the first fix was
// built, and 18 to 23 here, failing until the second is. What each
// test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as authHandle } from "../netlify/functions/auth.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { jobsCommand } from "../bin/jobs.mjs";
import { landMove } from "../netlify/functions/lib/account-move.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  mergeCustomer, refundOrder, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import * as credit from "../netlify/functions/lib/credit.mjs";
import {
  finishEmailChange,
} from "../netlify/functions/lib/email-change.mjs";
import { joinGroup, setGroupCode } from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { MERGE } from "../netlify/functions/lib/merge-job.mjs";
import {
  getCustomer, getOrder, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { RENAME } from "../netlify/functions/lib/rename-job.mjs";
import * as squareApi from "../netlify/functions/lib/square.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { SCHEDULE } from "./schedule-fixture.mjs";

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

// `from` frozen toward `into` as a move from before the base froze
// it: `movingTo` and `movingSince` alone, no job named. Left as it is
// when already frozen.
const legacyFreeze = async (stores, from, into, { now = NOW } = {}) => {
  const ledger = await credit.getLedger(stores, from);

  if (ledger.movingTo) return;
  await stores.customers.set(credit.creditKey(from), { ...ledger,
    movingTo: into, movingSince: now.toISOString() });
};

// A deletion of the target landing a frozen `from`, as
// lib/giftcard-reissue.mjs `landMoves` does (docs/resumable-jobs.md,
// the merge's criterion 38).
const landed = async (stores, from, { now = NOW } = {}) => landMove(stores,
  await credit.getLedger(stores, from), [RENAME, MERGE],
  { now, by: "deletion", env: ENV, mail: async () => ({ id: "m" }) });

// The ledger's own move as it stands since mergeLedger went (the
// merge's criterion 38): a freeze from before the base, landed.
// (2026-12-16: this was mergeLedger, which is removed.)
const legacyMove = async (stores, from, into, { now = NOW } = {}) => {
  await legacyFreeze(stores, from, into, { now });
  await landed(stores, from, { now });
};

// The farm's merge of `from` into `into`, an account made at `into`
// first when it has none.
const farmMerge = async (stores, from, into) => {
  if (!await getCustomer(stores, into)) {
    await saveCustomer(stores, { email: into, name: "Pat" });
  }

  return mergeCustomer(stores, from, into, {
    apply: true, env: ENV, now: NOW,
  });
};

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

// Runs `during` once, just before the first delete of `key`: for a
// move out of it, after the move has written the new ledger and
// before the old one goes.
const beforeFirstDelete = (stores, key, during) => {
  const store = stores.customers;
  const state = { fired: false };

  for (const method of ["delete", "swap"]) {
    const real = store[method].bind(store);

    store[method] = async (at, ...rest) => {
      if (at === key && !state.fired
        && (method === "delete" || rest[0]?.tombstone === true)) {
        state.fired = true;
        await during();
      }

      return real(at, ...rest);
    };
  }
};

// Where in the move each write lands.
const WINDOWS = [
  ["before the new ledger's write",
    (stores, during) => beforeFirstWrite(stores, credit.creditKey(NEW),
      during)],
  ["between the new ledger's write and the old one's delete",
    (stores, during) => beforeFirstDelete(stores, credit.creditKey(OLD),
      during)],
];

// The ways a ledger moves under its owner: the ledger's own move, a
// freeze from before the base landed or the farm's merge, and the
// customer's email change, whose old session is still live.
// (2026-12-16: the ledger's own move was mergeLedger, which is
// removed.)
const MOVERS = [
  ["a freeze from before the base, landed",
    (stores) => legacyMove(stores, OLD, NEW)],
  ["the merge", (stores) => farmMerge(stores, OLD, NEW)],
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
  const cases = MOVERS.flatMap(([how, move]) => WRITES.flatMap((write) =>
    WINDOWS.map(([when, inject]) => ({ how, move, write, when, inject }))));

  for (const { how, move, write, when, inject } of cases) {
    const stores = testStores();
    const what = `${write.name} during ${how}, ${when}`;
    let did = null;

    await seed(stores);
    await write.before(stores);
    inject(stores, async () => {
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
  const swap = store.swap.bind(store);

  store.delete = async (key) => {
    await remove(key);
    state.deleted = state.deleted || (state.written && key === from);
  };
  store.swap = async (key, value, ...rest) => {
    const done = await swap(key, value, ...rest);

    state.deleted = state.deleted || (state.written && key === from
      && value?.tombstone === true && done);

    return done;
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

  // The farm runs the rename again when it stopped short, and heals
  // the ledger's move in any case (2026-12-16: this ran mergeLedger,
  // which is removed).
  if (await getCustomer(stores, OLD)) {
    await renameCustomer(stores, OLD, NEW, {
      apply: true, by: "tester", env: ENV, now: NOW,
    });
  }
  await jobsCommand("heal", ["rename", addressHash(OLD)], {
    stores, out: () => {}, by: "tester", env: ENV, now: NOW,
    clock: () => NOW, mail: async () => ({ id: "m" }),
    confirm: async () => true,
  });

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

// A promise's outcome, never a rejection: { value } or { error }.
const settle = (promise) => promise.then((value) => ({ value }),
  (error) => ({ error }));

// The next turns of the event loop, for a step that never comes.
const turns = async (n) => {
  for (let i = 0; i < n; i += 1) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
};

// Holds the first write of `key` in the customers store until it is
// opened: a move held there has frozen its source and not yet written
// its target. -> { reached, open }, `reached` settling as it arrives.
const holdWrite = (stores, key) => {
  const store = stores.customers;
  const state = { held: false };
  const gate = {};

  gate.reached = new Promise((resolve) => {
    gate.arrive = resolve;
  });
  gate.opened = new Promise((resolve) => {
    gate.open = resolve;
  });
  for (const method of ["set", "create", "swap"]) {
    const real = store[method].bind(store);

    store[method] = async (at, ...rest) => {
      if (at === key && !state.held) {
        state.held = true;
        gate.arrive();
        await gate.opened;
      }

      return real(at, ...rest);
    };
  }

  return gate;
};

// A move started and held where `gate` holds it, or finished first.
// -> { done }, the move's outcome once the gate is opened.
const heldMove = async (gate, move) => {
  const done = settle(move);

  await Promise.race([gate.reached, done, turns(200)]);

  return { done };
};

// The store refuses the first write `match` picks: a store error.
const STORE_WRITES = ["set", "create", "swap"];
const failOnce = (store, methods, match) => {
  const state = { seen: 0, failed: false };

  for (const method of methods) {
    const real = store[method].bind(store);

    store[method] = async (key, ...rest) => {
      if (!state.failed && match(key, state, ...rest)) {
        state.failed = true;
        throw new Error("The store is unreachable.");
      }

      return real(key, ...rest);
    };
  }

  return state;
};

// The three ways a customer leaves an address.
const CUSTOMER_MOVES = [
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

// A member signed in as OLD, placing a $55 order on 2 November for the
// 22 November pickup through the real order path and the repo's
// Square fake, with `typed` on the form.
const PLACED = ny("2026-11-02");
const TYPED = "sam@example.com";
const ORDER_ENV = {
  ...ENV, URL: "https://x", PICKUP_SCHEDULE: SCHEDULE,
  FARM_NOTIFICATIONS_EMAIL: "farm@x.com", DEV_NOTIFICATIONS_EMAIL: "dev@x.com",
};
const member = async (stores, amount) => {
  await setGroupCode(stores, "vff", { code: "GYM-2026", now: PLACED });
  await saveCustomer(stores, { email: OLD, name: "Pat" });
  await joinGroup(stores, OLD, "vff", { now: PLACED });
  await credit.grantCredit(stores, OLD, {
    amount, from: { group: "vff", round: "2026-10-25", kind: "host" },
    now: ny("2026-10-26"), timeZone: TZ,
  });
};
// The Square fake remembers every order a key made, so each placing
// takes a submission key of its own.
const placed = { count: 0 };
const place = async (stores, { typed, claimedTotal, payment }) => {
  const session = await createSession(stores, OLD, { now: PLACED });

  placed.count += 1;
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      cookie: `nff_session=${session.id}`,
    },
    body: JSON.stringify({
      idempotencyKey: `0f7c1e3a-9c9b-4b3a-8e9d-${
        String(placed.count).padStart(12, "0")}`,
      customer: {
        firstName: "Sam", lastName: "Example", email: typed,
        phone: "401-555-0100", contact: "call",
      },
      lines: [{ sku: "NFF-CHK-WHL-35-39", qty: 2 }],
      fulfilment: { method: "scheduled", occurrence: "36TS-261122" },
      // Nothing applies by itself since step 2 (#1029): the order
      // asks for the store credit.
      claimedTotal, payment, use: { credit: true },
    }),
  }), { stores, now: PLACED, env: ORDER_ENV, sleep: async () => {} });
  const data = await res.json();

  assert.equal(res.status, 200, JSON.stringify(data));

  return data.orderId;
};

test("18. A refund restores to the customer's current address when the " +
  "order's `creditFrom` named an address the customer has since left, " +
  "whatever email was typed on the order: after an email change, after " +
  "the farm's rename and after a customer merge.", async () => {
  for (const [how, move] of CUSTOMER_MOVES) {
    const stores = testStores();

    await member(stores, 10_000);

    // $55 of credit pays it all.
    const id = await place(stores, {
      typed: TYPED, claimedTotal: 0, payment: { method: "credit" },
    });

    assert.equal((await getOrder(stores, id)).customer.email, TYPED);
    await move(stores);
    await refundOrder(stores, id, { now: NOW, env: ENV });

    assert.equal(await credit.creditBalance(stores, NEW, NOW), 10_000,
      `the credit is back at the new address after ${how}`);
    assert.equal(credit.heldBy(await credit.getLedger(stores, NEW), id), 0,
      `the order holds nothing after ${how}`);
    assert.deepEqual((await credit.getLedger(stores, OLD)).entries, [],
      `nothing at the old address after ${how}`);
  }
});

test("19. A refund never records a balance payment as returned when less " +
  "was restored than the payment took: it fails, and nothing is " +
  "recorded as refunded.", async () => {
  const shortfalls = [
    // As the stranded-hold sweep gives back a hold with no refund id.
    ["the ledger holds less against the order", (stores, id) =>
      credit.restoreCredit(stores, OLD, { orderId: id, amount: 500,
        now: NOW })],
    ["the ledger the order names is gone",
      (stores) => credit.deleteLedger(stores, OLD)],
  ];

  for (const [how, shorten] of shortfalls) {
    const stores = testStores();
    const asked = [];
    // The repo's Square fake, each refund asked of it noted.
    const square = {
      ...squareApi,
      refundPayment: async (...args) => {
        asked.push(args[0]);

        return squareApi.refundPayment(...args);
      },
    };

    await member(stores, 2_000);

    // $20 of credit and $35 by card: the credit is the newest payment,
    // so a refund of the whole order returns it first.
    const id = await place(stores, {
      typed: OLD, claimedTotal: 3_500,
      payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
    });

    await shorten(stores, id);
    await assert.rejects(refundOrder(stores, id, {
      now: NOW, env: ENV, square,
    }), `the refund fails when ${how}`);

    const order = await getOrder(stores, id);

    assert.deepEqual(order.refunds || [], [],
      `nothing recorded as refunded when ${how}`);
    assert.deepEqual(asked, [], `Square was asked for nothing when ${how}`);
  }
});

// Two orders on OLD paid with $5 of credit each, written as the order
// path writes them.
const ORDERS = ["NFF-2611-ONE1", "NFF-2611-TWO2"];
const twoOrders = async (stores) => {
  for (const [i, id] of ORDERS.entries()) {
    const at = ny("2026-11-24", 9 + i);

    await credit.spendCredit(stores, OLD, {
      orderId: id, amount: 500, now: at,
    });
    await saveOrder(stores, {
      id, status: "paid", submittedAt: at.toISOString(),
      customer: { email: OLD, name: "Pat" }, creditFrom: OLD, lines: [],
      totals: { total: 500 }, payments: [{ amount: 500, via: "credit" }],
      refunds: [],
    }, at);
  }
};

test("20. A rename cut short at any write can be run again and finishes, " +
  "and afterward no order names the old address in `creditFrom`.",
async () => {
  const cuts = [
    ["an order's write mid-loop", (stores) => failOnce(stores.orders,
      STORE_WRITES, (key, state) => key.startsWith("order/")
        && (state.seen += 1) === 2)],
    ["the new customer record's write", (stores) => failOnce(
      stores.customers, STORE_WRITES,
      (key) => key === `customer/${addressHash(NEW)}`)],
    ["the old record's delete", (stores) => failOnce(stores.customers,
      ["swap"], (key, _state, value) => key === `customer/${addressHash(OLD)}`
        && value?.tombstone === true)],
  ];
  const rename = (stores) => renameCustomer(stores, OLD, NEW, {
    apply: true, env: ENV, now: NOW,
  });

  for (const [where, cut] of cuts) {
    const stores = testStores();

    await seed(stores);
    await twoOrders(stores);

    const state = cut(stores);

    await rename(stores).catch(() => null);
    assert.ok(state.failed, `the rename was cut short at ${where}`);
    await rename(stores);

    assert.equal(await getCustomer(stores, OLD), null, where);
    assert.equal((await getCustomer(stores, NEW)).email, NEW, where);
    for (const id of ORDERS) {
      const order = await getOrder(stores, id);

      assert.equal(order.creditFrom, NEW, `${id} after ${where}`);
      assert.equal(order.customer.email, NEW, `${id} after ${where}`);
    }
    assert.deepEqual(await balances(stores, NEW),
      { credit: 500, giftCard: 2_500 }, where);
  }
});

// A second customer's ledger, at NEW: $10 of farm credit and a $10
// gift card.
const OTHER_CARD = "GC-8T3V-6H1P";
const THIRD = "pat.third@example.com";
const seedNew = async (stores) => {
  await credit.grantCredit(stores, NEW, {
    amount: 1_000, from: SHARE, now: ny("2026-11-23"), timeZone: TZ,
  });
  await credit.grantGiftCard(stores, NEW, {
    amount: 1_000, card: OTHER_CARD, now: ny("2026-11-23"),
  });
};

// Whether a ledger takes a write: a $1 grant, which a frozen one
// refuses. -> 100 when it took it, 0 when not.
const takes = async (stores, email) => outcome(async () => {
  await credit.grantCredit(stores, email, {
    amount: 100, from: { group: "probe", round: email, kind: "host" },
    now: NOW, timeZone: TZ,
  });

  return 100;
});

// (2026-12-16, phase 3 of #1044: a failed write to the new address
// left the old ledger thawed and usable. It now stays frozen and the
// rerun resumes it, as docs/resumable-jobs.md, "Email change and the
// farm's rename", has it.)
test("21. A move whose write to the new address fails leaves the old " +
  "ledger frozen, the failure raised, and the rerun copies and deletes " +
  "it. Two moves in opposite directions never leave both ledgers " +
  "frozen.", async () => {
  const usable = async (stores, what) => {
    assert.deepEqual(await balances(stores, OLD),
      { credit: 1_500, giftCard: 2_500 }, `whole after ${what}`);
    await credit.spendCredit(stores, OLD, {
      orderId: "NFF-2611-USED", amount: 100, now: NOW,
    });
    assert.deepEqual(await balances(stores, OLD),
      { credit: 1_400, giftCard: 2_500 }, `spent from after ${what}`);
  };

  // A store error on the new address's ledger.
  const broken = testStores();

  await seed(broken);
  failOnce(broken.customers, STORE_WRITES,
    (key) => key === credit.creditKey(NEW));
  await assert.rejects(legacyMove(broken, OLD, NEW),
    "the store error is raised");
  assert.equal((await credit.getLedger(broken, OLD)).movingTo, NEW,
    "the old ledger stays frozen");
  assert.equal(await outcome(() => credit.spendCredit(broken, OLD, {
    orderId: "NFF-2611-USED", amount: 100, now: NOW,
  })), 0, "and takes no spend");
  await legacyMove(broken, OLD, NEW);
  assert.deepEqual(await balances(broken, NEW),
    { credit: 1_500, giftCard: 2_500 }, "the rerun copies it");
  assert.deepEqual((await credit.getLedger(broken, OLD)).entries, [],
    "and deletes it");

  // A new address whose own ledger is frozen, mid-move to a third.
  const frozen = testStores();

  await seed(frozen);
  await seedNew(frozen);

  await legacyFreeze(frozen, NEW, THIRD);
  await assert.rejects(farmMerge(frozen, OLD, NEW),
    "the move into a frozen ledger is refused");
  await usable(frozen, "a frozen target");
  await landed(frozen, NEW);
  assert.equal(await holds(frozen, NEW) + await holds(frozen, THIRD),
    2_000, "the onward move lost nothing");

  // OLD to NEW and NEW to OLD, each holding its source frozen before
  // either writes its target.
  const crossed = testStores();

  await seed(crossed);
  await seedNew(crossed);

  await saveCustomer(crossed, { email: NEW, name: "Pat" });

  const intoNew = holdWrite(crossed, credit.creditKey(NEW));
  const there = await heldMove(intoNew, farmMerge(crossed, OLD, NEW));
  const intoOld = holdWrite(crossed, credit.creditKey(OLD));
  const back = await heldMove(intoOld, farmMerge(crossed, NEW, OLD));

  // Both gates open before either move is awaited: a merge refused
  // before its write to OLD leaves that gate for the other's end.
  intoNew.open();
  intoOld.open();

  const first = await there.done;
  const second = await back.done;
  const probes = await takes(crossed, OLD) + await takes(crossed, NEW);

  assert.ok(probes > 0, "one ledger at least takes writes");

  // The farm reruns what failed, and every dollar is there.
  for (const [result, from, to] of [[first, OLD, NEW], [second, NEW, OLD]]) {
    if (result.error) await outcome(() => farmMerge(crossed, from, to));
  }
  assert.equal(await holds(crossed, OLD) + await holds(crossed, NEW),
    GRANTED + 2_000 + probes, "nothing lost");
});

test("22. A frozen ledger reports no balance and no expiries through " +
  "`/api/me`, and does not keep the stranded-hold sweep from the " +
  "ledgers after it.", async () => {
  // OLD, mid-move to NEW, held after its freeze.
  const stores = testStores();

  await seed(stores);

  const session = await createSession(stores, OLD, { now: NOW });

  await legacyFreeze(stores, OLD, NEW);

  await assert.rejects(credit.spendCredit(stores, OLD, {
    orderId: "NFF-2611-HELD", amount: 100, now: NOW,
  }), "the ledger is frozen mid-move");

  const me = await (await authHandle(new Request("http://x/api/me", {
    headers: { cookie: `nff_session=${session.id}` },
  }), { stores, env: { URL: "https://x" }, now: NOW })).json();

  assert.equal(me.credit, undefined, "no credit");
  assert.equal(me.giftCard, undefined, "no gift card money");
  assert.equal(me.creditExpires, undefined, "no expiries");

  // Two ledgers with a day-old hold whose order never appeared. The
  // first in listing order freezes for a move as the sweep reaches it.
  const swept = testStores();
  // The store lists keys in code-unit order.
  const [first, later] = credit.creditKey(OLD) < credit.creditKey(THIRD)
    ? [OLD, THIRD] : [THIRD, OLD];
  const hold = { [first]: "NFF-2611-FRST", [later]: "NFF-2611-LATR" };

  for (const email of [first, later]) {
    await credit.grantCredit(swept, email, {
      amount: 1_000, from: HOST, now: ny("2026-11-09"), timeZone: TZ,
    });
    await credit.spendCredit(swept, email, {
      orderId: hold[email], amount: 300, now: ny("2026-11-24", 8),
    });
  }

  const read = swept.orders.get.bind(swept.orders);
  const state = { moving: null };

  swept.orders.get = async (key) => {
    if (!state.moving && key.endsWith(hold[first])) {
      state.moving = true;
      await legacyFreeze(swept, first, NEW);
    }

    return read(key);
  };
  await credit.sweepStrandedCredit(swept, { now: NOW }).catch(() => null);

  assert.ok(state.moving, "the first ledger froze mid-sweep");
  assert.equal(await credit.creditBalance(swept, later, NOW), 1_000,
    "the later ledger's hold went back");
  assert.equal(credit.heldBy(await credit.getLedger(swept, later),
    hold[later]), 0);
});

test("23. A ledger frozen for more than an hour raises one alert in the " +
  "jobs' run, with its address masked, and none while it stays frozen " +
  "after that.", async (t) => {
  const lines = capture(t);
  const stores = testStores();
  const froze = ny("2026-11-25", 9);
  const later = (minutes) => new Date(froze.getTime() + minutes * 60_000);
  const sent = [];
  const run = (at) => runJobs(stores, {
    now: at, realNow: at, env: { DEV_NOTIFICATIONS_EMAIL: "dev@x.com" },
    mail: async (message) => {
      sent.push(message);

      return { id: `m${sent.length}` };
    },
  });
  // Every raise, muted or mailed, names the ledger's masked address.
  const raised = () => lines.filter((l) => l.event === "alert"
    && JSON.stringify(l).includes(maskEmail(OLD)));

  await seed(stores);

  // A move from before the base that froze OLD and never went on: the
  // process died.
  await legacyFreeze(stores, OLD, NEW, { now: froze });

  await run(later(59));
  assert.equal(raised().length, 0, "nothing at 59 minutes");
  await run(later(61));
  assert.equal(raised().length, 1, "one alert at 61 minutes");
  await run(later(76));
  await run(later(180));
  assert.equal(raised().length, 1, "none after, while still frozen");

  const alerts = JSON.stringify([
    ...lines.filter((l) => l.event === "alert"),
    ...sent.filter((m) => /alert/i.test(m.subject || "")),
  ]);

  assert.ok(alerts.includes(maskEmail(OLD)), "the alert names it masked");
  assert.ok(!alerts.includes(OLD), "and never in full");
});
