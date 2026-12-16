// Criteria tests for the rename, from QA's fifth look at round 5: four
// gaps where a mutant survived (docs/resumable-jobs.md, "Email change
// and the farm's rename", criteria 30, 32, 34 and 37, as of
// 2026-12-16). The seams are test/job-rename.test.mjs's, and beyond
// them:
// - A parked rename is one parked `tries`: the farm's rename with the
//   orders store refusing every write, run by the jobs until it parks.
// - A ledger's marks are lib/credit.mjs's: `movingTo` the address it
//   is frozen toward, `movingFrom` the hash (lib/address-key.mjs
//   `addressHash`) of the source moving into it.
// - A record's rename tag is `renamedBy` (the job record's
//   `createdAt`) and `renamedJob` (its key), as `record` writes them.
//
// Staged outside the suite (.ignored/author/) until the coordinator
// moves it to test/.
//
// Written from the document by an agent that does not build the job.
// What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { handle as giftCards } from "../netlify/functions/gift-cards.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { mergeCustomer } from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { RENAME_BUSY } from "../netlify/functions/lib/closed-address.mjs";
import {
  CREDIT, GIFT_CARD, creditKey, getLedger, grantGiftCard, heldBalance,
} from "../netlify/functions/lib/credit.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { CAPS, issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import {
  customerKey, getCustomer,
} from "../netlify/functions/lib/records.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { SKU, STOCK } from "./job-checkout-kit.mjs";
import { faultyStore, snapshot } from "./job-kit.mjs";
import {
  ENV, HELD, MINUTE, NEW, NOW, OLD, OTHER, THIRD, accountAt, asFarm, balances,
  inEachWindow, isTombstone, jobsAt, later, pathOf, recordOf, world,
} from "./job-rename-kit.mjs";
import { cutAt, takenOverAt } from "./job-steps.mjs";

const NONE = { credit: 0, giftCard: 0 };
// An address with no account.
const FOURTH = "pat.fourth@example.com";

// The jobs run on `stores` at `when`.
const jobsOn = (w, stores, when) => {
  w.time(when);

  return runJobs(stores, { now: when, realNow: when, env: ENV,
    mail: w.box.mail });
};

// The jobs run until the rename ends.
const finish = async (w) => {
  for (const minutes of [15, 40, 90, 180]) {
    if (recordOf(w.stores)?.end) break;
    await jobsAt(w, later(minutes * MINUTE));
  }
};

// --- 1. Criterion 37: a parked move is a party ---------------------

const takenWords = (email) => `${email} already has an account. ` +
  "Nothing changed.";
const runningWords = (email) => `${email} is part of a rename that is ` +
  "still running. Finish it first: bin/nff jobs stuck lists it. Nothing " +
  "changed.";
const movingWords = (email) => `The credit of ${email} is moving to ` +
  "another address. Finish that move first. Nothing changed.";

// Resend and Square, never reached here.
const offline = new Proxy({}, {
  get: () => async () => {
    throw new Error("offline");
  },
});

// Pat's rename parked `tries`, and Pat Third's account beside it.
const parked = async (t) => {
  const w = await world(t);
  const broken = {
    ...w.stores, orders: faultyStore(w.stores.orders, () => "throw"),
  };

  await accountAt(w, THIRD, "Pat Third");
  await asFarm(w, { stores: broken });
  for (let n = 1; n <= 8 && !recordOf(w.stores)?.parked; n += 1) {
    await jobsOn(w, broken, later(n * 15 * MINUTE));
  }
  assert.ok(recordOf(w.stores)?.parked, "the rename parked");

  return w;
};

// Each second move the matrix refuses, by its cell, with its words.
const SECOND = {
  "rename from OLD (the same job)": {
    run: (w, when) => asFarm(w, { from: OLD, to: THIRD, when }),
    words: RENAME_BUSY,
  },
  "rename from NEW (running)": {
    run: (w, when) => asFarm(w, { from: NEW, to: FOURTH, when }),
    words: runningWords(NEW),
  },
  "rename into OLD (taken)": {
    run: (w, when) => asFarm(w, { from: THIRD, to: OLD, when }),
    words: takenWords(OLD),
  },
  "rename into NEW (taken)": {
    run: (w, when) => asFarm(w, { from: THIRD, to: NEW, when }),
    words: takenWords(NEW),
  },
  "merge from OLD (busy)": {
    run: (w, when) => merged(w, OLD, THIRD, when),
    words: RENAME_BUSY,
  },
  "merge into OLD (moving)": {
    run: (w, when) => merged(w, THIRD, OLD, when),
    words: movingWords(OLD),
  },
  "merge from NEW (running)": {
    run: (w, when) => merged(w, NEW, THIRD, when),
    words: runningWords(NEW),
  },
  "merge into NEW (running)": {
    run: (w, when) => merged(w, THIRD, NEW, when),
    words: runningWords(NEW),
  },
};

// `bin/nff customers merge <from> <into> --apply`. -> { error } or {}
const merged = (w, from, into, when) => {
  w.time(when);

  return mergeCustomer(w.stores, from, into, {
    apply: true, by: "farmhand", now: when, square: offline, news: offline,
  }).then(() => ({}), (error) => ({ error }));
};

test("37, parked. A rename parked is a party to a live move: every " +
  "second move the matrix refuses is refused in its cell's words, with " +
  "nothing written.", async (t) => {
  quiet(t);

  for (const [cell, { run, words }] of Object.entries(SECOND)) {
    await t.test(cell, async (s) => {
      const w = await parked(s);
      // The base's own record of a refused rename from NEW or THIRD,
      // ended, is the one write a refusal makes (as criterion 37's test
      // reads it). The parked rename's record is held with the rest.
      const own = [NEW, THIRD].map((email) => pathOf(email));
      const others = () => snapshot({ ...w.stores, jobs: { data: new Map(
        [...w.stores.jobs.data].filter(([key]) => !own.includes(key))) } });
      const before = others();
      const { error } = await run(w, later(3 * 60 * MINUTE));

      assert.equal(error?.message, words, "refused in the cell's words");
      assert.equal(others(), before, "nothing written");
      for (const email of [NEW, THIRD]) {
        const record = recordOf(w.stores, email);

        assert.ok(!record || record.end, `no live move from ${email}`);
      }
    });
  }
});

// --- 2. Criterion 30: the cap counts the move it belongs to --------

const OVER_CAP = `An account can hold up to $${CAPS.accountMax} from ` +
  "gift cards, and this card would go past that. The card keeps its " +
  "value. Add it once you've used enough of your credit to make room.";

// POST /api/gift-cards/redeem from `session`. -> { status, body }
const redeem = async (w, session, when, code) => {
  w.time(when);

  const res = await giftCards(new Request(
    "https://x/api/gift-cards/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", "sec-fetch-site": "same-origin",
        cookie: `nff_session=${session.id}`,
      },
      body: JSON.stringify({ code }),
    }), {
    stores: w.stores, env: ENV, now: when, ip: "10.0.0.9", mail: w.box.mail,
  });

  return { status: res.status, body: await res.json().catch(() => null) };
};

// $400 of gift card money at OLD, a $200 card for NEW, and the farm's
// rename cut once `record` has run. -> the card's code
const capWorld = async (t) => {
  const w = await world(t, { empty: true });

  await grantGiftCard(w.stores, OLD, {
    amount: 40_000, card: "GC-7H3K-9P2W", now: NOW,
  });
  fakeSquare.forgetFake();
  await setCount(w.stores, SKU, STOCK);

  const { code } = await issueCard(w.stores, {
    amount: 20_000, buyer: { name: "Sam Other", email: OTHER },
    recipient: { name: "Pat Example", email: NEW }, message: "",
    deliverOn: null, origin: "farm", now: NOW,
  });

  await asFarm(w, { stores: cutAt(w.stores, pathOf(), "record", "throw") });
  assert.ok(recordOf(w.stores) && !recordOf(w.stores).end, "live");

  return { w, code };
};

test("30, whose window. A claim at the new address counts the old " +
  "ledger in its cap only for the move whose `record` step tagged the " +
  "new record: tagged by this job, the $200 card is over the cap with " +
  "$400 at the old address; tagged by another run of the key (an " +
  "earlier job's `createdAt`, so this job's `record` has not run), the " +
  "new address counts its own and the card lands.", async (t) => {
  quiet(t);
  assert.equal(CAPS.accountMax, 500, "today's cap is $500");

  await t.test("tagged by this job: both ledgers counted", async (s) => {
    const { w, code } = await capWorld(s);
    const when = later(MINUTE);
    const answer = await redeem(w,
      await createSession(w.stores, NEW, { now: when }), when, code);

    assert.deepEqual([answer.status, answer.body],
      [422, { errors: { code: OVER_CAP } }], "today's cap words");
  });

  await t.test("tagged by an earlier job of the key: its own counted",
    async (s) => {
      const { w, code } = await capWorld(s);
      const key = customerKey(NEW);
      const tagged = w.stores.customers.data.get(key);

      assert.equal(tagged?.renamedBy, recordOf(w.stores).createdAt,
        "the record tagged by this job");
      w.stores.customers.data.set(key, {
        ...tagged, renamedBy: later(-60 * MINUTE).toISOString(),
      });

      const when = later(MINUTE);
      const answer = await redeem(w,
        await createSession(w.stores, NEW, { now: when }), when, code);

      assert.equal(answer.body?.status, "added", "the card lands");
    });
});

// --- 3. Criteria 32 and 34: `resendLeftAt` carried alone -----------

test("34, `resendLeftAt` alone. A withdrawal the old record holds only " +
  "as `resendLeftAt`, landed there in the window, is on the new record " +
  "when the job ends.", async (t) => {
  quiet(t);

  let landed = 0;

  await inEachWindow(t, () => null, async (w, where) => {
    const old = w.stores.customers.data.get(customerKey(OLD));

    // Only a window where the old record still stands takes the write.
    if (!old || isTombstone(old)) return;
    landed += 1;

    const left = later(MINUTE).toISOString();

    w.stores.customers.data.set(customerKey(OLD), {
      ...old, resendLeftAt: left,
    });
    await finish(w);
    assert.equal((await getCustomer(w.stores, NEW))?.resendLeftAt, left,
      `${where}: carried to the new record`);
  });
  assert.ok(landed > 0, "some window keeps the old record");
});

// --- 4. Criterion 37 at the ledger: one move into a target ---------

// The ledger at `email` with `marks` added, written as it stands.
const markLedger = async (w, email, marks) => {
  w.stores.customers.data.set(creditKey(email), {
    ...await getLedger(w.stores, email), ...marks,
  });
};

// `stores` with `act()` run once, just after the first write that
// freezes OLD's ledger toward NEW has landed.
const afterFreeze = (w, act) => {
  const { customers } = w.stores;
  let done = false;
  const wrap = (method) => async (key, value, ...rest) => {
    const result = await customers[method](key, value, ...rest);

    if (!done && key === creditKey(OLD) && value?.movingTo === NEW) {
      done = true;
      await act();
    }

    return result;
  };

  return { ...w.stores, customers: { ...customers, set: wrap("set"),
    create: wrap("create"), swap: wrap("swap") } };
};

// What the ledger at `email` holds, mid-move or not.
const heldAt = async (w, email) => ({
  credit: await heldBalance(w.stores, email, CREDIT),
  giftCard: await heldBalance(w.stores, email, GIFT_CARD),
});

// Refused at the ledger: parked `move-refused`, nothing copied to NEW,
// and OLD's ledger whole and not frozen toward NEW.
const refusedAtLedger = async (w) => {
  const record = recordOf(w.stores);
  const old = await getLedger(w.stores, OLD);
  const fresh = await getLedger(w.stores, NEW);

  assert.equal(record?.parked?.reason, "move-refused", "parks move-refused");
  assert.deepEqual(await heldAt(w, OLD), HELD, "OLD's ledger whole");
  assert.equal(old.movingTo ?? null, null, "OLD's ledger not frozen");
  assert.deepEqual(await heldAt(w, NEW), NONE, "nothing copied to NEW");
  assert.equal(fresh.entries.length, 0, "NEW's ledger holds no entry");
};

test("37, at the ledger. Of two moves into one target only one marks " +
  "it: a rename whose target or source a move from another address " +
  "holds parks `move-refused` with nothing copied, and its source's " +
  "freeze is taken back, the ledger whole.", async (t) => {
  quiet(t);

  const another = { movingFrom: addressHash(THIRD) };

  await t.test("NEW receiving another move before the freeze",
    async (s) => {
      const w = await world(s);

      await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
        () => markLedger(w, NEW, another)) });
      await jobsAt(w, later(15 * MINUTE));
      await refusedAtLedger(w);
    });

  await t.test("OLD receiving another move before the freeze",
    async (s) => {
      const w = await world(s);

      await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
        () => markLedger(w, OLD, another)) });
      await jobsAt(w, later(15 * MINUTE));
      await refusedAtLedger(w);
      assert.equal((await getLedger(w.stores, OLD)).movingFrom,
        another.movingFrom, "the other move's mark kept");
    });

  await t.test("NEW marked by another move between the freeze and its " +
    "own mark: the freeze taken back", async (s) => {
    const w = await world(s);

    await asFarm(w, { stores: afterFreeze(w,
      () => markLedger(w, NEW, another)) });
    await jobsAt(w, later(15 * MINUTE));
    await refusedAtLedger(w);
  });

  await t.test("once the other move ends, the rename finishes whole",
    async (s) => {
      const w = await world(s);

      await asFarm(w, { stores: afterFreeze(w,
        () => markLedger(w, NEW, another)) });
      await jobsAt(w, later(15 * MINUTE));

      const unmarked = { ...await getLedger(w.stores, NEW) };

      delete unmarked.movingFrom;
      w.stores.customers.data.set(creditKey(NEW), unmarked);
      w.time(later(30 * MINUTE));
      await asFarm(w, { resume: true, when: later(30 * MINUTE) });
      await finish(w);
      assert.deepEqual(await balances(w.stores, NEW), HELD, "whole at NEW");
      assert.deepEqual(await balances(w.stores, OLD), NONE, "none at OLD");
    });
});
