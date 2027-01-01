// Criteria tests for the merge on the job base (docs/resumable-jobs.md,
// "Merge", phase 4), round 5: criterion 35 (a run whose lease lapsed
// writes nothing once the job or the farm moved on), 36 (a mark whose
// job is over heals or is told, and `bin/nff jobs heal`), 32's drop
// (ended by swap, then read again, and refused when a read fails) and
// 33's notice, the claim read before each outside call (35), and 37
// (the `cards` step). Criteria 1 to 34 are test/job-merge.test.mjs to
// -10.
//
// Written from the document by an agent that does not build it. The
// world is test/job-merge-kit.mjs. Seams beyond the document's words
// and those files':
// - An outside write is one to any store but the jobs store, whose
//   records (the job's own and its party locks) the job owns.
// - A stalled run is the farm's merge held before one write; while it
//   waits, its lease is lapsed and another actor runs, and then it
//   wakes and makes that write. The world without it is the same
//   sequence with the stalled run gone at that write instead.
// - A ledger's marks are its `movingTo`, `movingFrom` and `closing`,
//   with `movingBy` and `movingRun` beside them. A target's
//   `movingFrom` holds the source's hash and a source's `movingTo` the
//   target's address, as the build writes them today.
// - A job over by an end mark is its record with
//   `end: { status: "ended", reason: "dropped", at }`, as `jobs drop`
//   writes it.
// - The readers of 36 are lib/credit.mjs `creditBalance` (a balance)
//   and `spendCredit` (a spend), lib/giftcard-claims.mjs `claimCard`
//   (a claim) and lib/jobs.mjs `runJobs` (the jobs run).
// - An alert or notice is what the farm's developer is mailed
//   (`Site alert: <kind>`). `jobs heal` is `jobsCommand("heal", [job,
//   key])`, as `jobs resume` is.
// - An outside call is a request to Resend or Square through the
//   merge's `fetchImpl`, or a message through its `mail`. Resend is
//   test/resend-fixture.mjs, Square answers from its recordings, and
//   the mail is the kit's mailbox.
// - A run whose claim was taken is its record rewritten with another
//   claim `run` and the next `n`. The repeat of a notice is mailed past
//   the alert's hourly mute, so both runs' messages are sent.
// - A gift card is a `giftcard/<number>` record in the orders store
//   (lib/giftcard-records.mjs). What a run's `cards` step moved is the
//   `cards` and `passes` counts on that run's `customer.merged` line,
//   as `perks` counts the perks it moved. A pass works for an order
//   when lib/passes.mjs `passProblem` finds no problem with it for
//   that order's address, as the order page asks.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import { grantCommand } from "../bin/credit-grant.mjs";
import { giftcardsCommand } from "../bin/giftcards.mjs";
import { jobsCommand } from "../bin/jobs.mjs";
import { saveCart } from "../netlify/functions/lib/account.mjs";
import {
  listCustomers, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import {
  addressHash, listLatest,
} from "../netlify/functions/lib/address-key.mjs";
import { ensureCustomer } from "../netlify/functions/lib/auth.mjs";
import {
  creditBalance, creditKey, getLedger, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { claimCard } from "../netlify/functions/lib/giftcard-claims.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { defineJob, runJob } from "../netlify/functions/lib/job-base.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { ensureMemberId } from "../netlify/functions/lib/member-id.mjs";
import { MERGE } from "../netlify/functions/lib/merge-job.mjs";
import {
  optIn, unsubscribe, unsubscribeLinks,
} from "../netlify/functions/lib/news.mjs";
import {
  getPass, issuePass, passProblem,
} from "../netlify/functions/lib/passes.mjs";
import {
  cartKey, customerKey, getCartOf, getCustomer, getOrder, memberIdKey,
  saveCustomer, touchCustomer,
} from "../netlify/functions/lib/records.mjs";
import * as squareApi from "../netlify/functions/lib/square.mjs";
import { interleaved, readStall, snapshot } from "./job-kit.mjs";
import {
  BALANCE, BY, DEAD, ENV, FROM, GIFT_CARD, HOUR, INTO, LATER, MINUTE, NOW,
  PATH, SKU, SOON, STEPS, absentAt, cutShort, endedAt, finish, jobOf, lapse,
  listen, lostAt, merge, parsed, place, tombstoned, world,
} from "./job-merge-kit.mjs";
import { realCommands } from "./job-rename-kit.mjs";
import { reply } from "./recorded.mjs";
import { resendFake } from "./resend-fixture.mjs";

const SLOW = { timeout: 600_000 };
const KEY = addressHash(FROM);
const OTHER = "sam.other@example.com";
const WRITES = ["set", "create", "swap", "delete"];
const GIFT_ENV = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };

const unreached = async () => {
  throw new TypeError("fetch failed");
};
const offline = (t) => t.mock.method(globalThis, "fetch", unreached);

// The farm's `jobs` command, what it prints kept in `lines`.
const farm = (w, lines = [], env = ENV) => ({ stores: w.stores,
  out: (line) => { lines.push(String(line)); }, by: BY, env,
  mail: w.box.mail, now: SOON, clock: () => SOON,
  confirm: async () => true });

const mailedOf = (w, kind) => w.box.sent.filter((m) => [m.to].flat()
  .map(String).includes(ENV.DEV_NOTIFICATIONS_EMAIL)
  && String(m.subject) === `Site alert: ${kind}`)
  .map((m) => `${m.subject}\n${m.text || ""}\n${m.html || ""}`);
const commandsIn = (text) => [...text.matchAll(
  /bin\/nff (jobs [a-z-]+)/g)].map((m) => m[1]);
const holdsAddress = (text) => [FROM, INTO].some((email) =>
  text.toLowerCase().includes(email));

// A ledger's money and marks.
const ledgerOf = async (w, email) => {
  const ledger = await getLedger(w.stores, email);

  return { entries: ledger.entries, marks: [ledger.movingTo ?? null,
    ledger.movingFrom ?? null, ledger.closing ?? null] };
};
const UNMARKED = [null, null, null];

// Every store but the jobs', as text, with each run's random id and
// each log line's count and random suffix put by.
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const SEQUENCE = /-\d{8}-[0-9a-f]{8}/g;
// The world's setup times read the wall clock, and its sessions are
// random: put by, and the addresses' hashes kept.
const WALL = /("at":)\d{13}/g;
const HASHES = new Set([FROM, INTO, OTHER].map(addressHash));
// Each record is put by on its own and then sorted, since a gift
// card's random code names a record.
const scrubbed = (text) => text.replace(UUID, "<run>")
  .replace(SEQUENCE, "-<line>").replace(WALL, "$1<ms>")
  .replace(/[0-9a-f]{64}/g, (hex) => (HASHES.has(hex) ? hex : "<id>"));
const outside = (w) => JSON.stringify(Object.entries(w.stores)
  .filter(([name, store]) => name !== "jobs" && store?.data instanceof Map)
  .map(([name, store]) => [name, [...store.data]
    .map((entry) => scrubbed(JSON.stringify(entry))).sort()]));

// --- A stalled run ---------------------------------------------------

// The stores of `w` with the first write `pick(store, method, key)`
// picks held until `wake()` or `kill()`. Once killed, every write
// refuses, as a run gone does. With `holdNext` set, the next write
// after a wake is held in turn. -> the controller
const stalling = (w, pick) => {
  const c = { gone: false, armed: true, holdNext: false, waiting: null,
    onWait: null };
  const gone = (method, key) => new Error(`${method} ${key}: the run is gone`);
  const wait = () => new Promise((go) => {
    c.waiting = go;
    c.onWait?.();
  });
  const held = (name, method, key) => {
    if (c.armed && pick(name, method, key)) {
      c.armed = false;

      return true;
    }
    if (!c.armed && c.holdNext) {
      c.holdNext = false;

      return true;
    }

    return false;
  };
  const wrap = (name, store) => ({ ...store,
    ...Object.fromEntries(WRITES.map((method) => [method,
      async (key, ...rest) => {
        if (c.gone) throw gone(method, key);
        if (held(name, method, key)) await wait();
        if (c.gone) throw gone(method, key);

        return store[method](key, ...rest);
      }])) });

  c.stores = Object.fromEntries(Object.entries(w.stores).map(([name, s]) =>
    [name, typeof s?.get === "function" ? wrap(name, s) : s]));
  c.reached = () => new Promise((done) => {
    if (c.waiting) done();
    else c.onWait = done;
  });
  c.wake = () => {
    const go = c.waiting;

    c.waiting = null;
    c.onWait = null;
    go?.();
  };
  c.kill = () => {
    c.gone = true;
    c.wake();
  };

  return c;
};

// The `n`-th outside write, counted from 1.
const nthOutside = (n) => {
  let seen = 0;

  return (name) => name !== "jobs" && (seen += 1) === n;
};

// How many outside writes an uncut merge makes in a fresh world.
const outsideWrites = async () => {
  const w = await world();
  let seen = 0;
  const counting = Object.fromEntries(Object.entries(w.stores).map(
    ([name, s]) => [name, typeof s?.get !== "function" || name === "jobs" ? s
      : { ...s, ...Object.fromEntries(WRITES.map((method) => [method,
        (...args) => {
          seen += 1;

          return s[method](...args);
        }])) }]));

  await merge(w, { stores: counting });

  return seen;
};

// The step a record stands at: the first not done.
const standing = (record) => STEPS.find((step) =>
  !record?.steps?.[step]?.doneAt) ?? STEPS.at(-1);
const doneMark = (step) => (_m, key, value) => key === PATH
  && Boolean(value?.steps?.[step]?.doneAt);

// The actors that move on while the run is stalled, each on the world's
// own stores once its lease has lapsed.
const ACTORS = {
  // The farm's rerun takes over and goes on through the next step, then
  // its run is gone.
  "another run took over and went on": async (w) => {
    const at = STEPS.indexOf(standing(await jobOf(w)));
    const next = STEPS[Math.min(at + 1, STEPS.length - 1)];

    await merge(w, { now: SOON, stores: lostAt(w.stores, doneMark(next)) })
      .catch(() => null);
  },
  "another run finished": async (w) => {
    await merge(w, { now: SOON });
    assert.equal((await jobOf(w))?.end?.status, "done",
      "set up: the other run finished");
  },
};

// The world `make` gives after the merge stalls at its `n`-th outside
// write (the `n`-th that `nth(n)` picks) while `actor` runs, then
// wakes (`wake`) or is gone there. -> the world
const stalledWorld = async (n, actor, { wake, make = world,
  nth = nthOutside }) => {
  const w = await make();
  const c = stalling(w, nth(n));
  const ran = merge(w, { stores: c.stores }).catch(() => null);

  await c.reached();
  await lapse(w, DEAD);
  await actor(w);
  if (wake) c.wake();
  else c.kill();
  await ran;

  return w;
};

// --- Orphaned marks --------------------------------------------------

const ENDED = (record) => ({ ...record,
  end: { status: "ended", reason: "dropped", at: LATER.toISOString() } });

// The ways a mark's job is over (criterion 36), each applied to the
// merge's record at PATH, the mark's `movingRun` its `createdAt`.
const OVER = {
  "its record ended": async (w) => {
    const record = await jobOf(w);

    if (!record.end) await w.stores.jobs.set(PATH, ENDED(record));

    return record.createdAt;
  },
  "its record gone": async (w) => {
    const { createdAt } = await jobOf(w);

    await w.stores.jobs.delete(PATH);

    return createdAt;
  },
  "its record live under another `createdAt`": async (w) => {
    const record = await jobOf(w);
    const rest = { ...record };

    delete rest.end;
    await w.stores.jobs.set(PATH, { ...rest,
      createdAt: "2026-10-06T15:30:00.000Z" });
    await lapse(w, DEAD);

    return record.createdAt;
  },
};

// A target marked `movingFrom` the source after the merge finished, as
// security's `m12` left it.
const targetOrphan = async (w, over) => {
  await merge(w);

  const run = await OVER[over](w);
  const ledger = await getLedger(w.stores, INTO);

  await w.stores.customers.set(creditKey(INTO), { ...ledger,
    movingFrom: KEY, movingBy: "merge", movingRun: run,
    movingSince: LATER.toISOString() });
};

// A source frozen toward the target by a merge that moved nothing, its
// job over.
const sourceOrphan = async (w, over) => {
  await merge(w, { stores: lostAt(w.stores, (_m, key, value) =>
    key === PATH && Boolean(value?.state)) }).catch(() => null);

  const run = await OVER[over](w);
  const ledger = await getLedger(w.stores, FROM);

  await w.stores.customers.set(creditKey(FROM), { ...ledger,
    movingTo: INTO, movingBy: "merge", movingRun: run,
    movingSince: LATER.toISOString() });
};

// A $20 card the farm issued, unclaimed. -> its number
const CARD = 2_000;
const cardFor = async (w, email) => (await issueCard(w.stores, {
  amount: CARD, buyer: { name: "Bea Buyer", email: OTHER },
  recipient: { name: "Pat Example", email },
  message: "For you", deliverOn: null, origin: "farm", now: NOW,
})).card.number;

// The readers of a ledger, each at `email`, after which the mark should
// be healed.
const READERS = {
  "a balance": (w, email) => creditBalance(w.stores, email, SOON),
  "a spend": (w, email) => spendCredit(w.stores, email,
    { orderId: "heal-test", amount: 100, now: SOON }),
  "a claim": async (w, email) => claimCard(w.stores, await cardFor(w, email),
    { email, now: SOON }),
  "the jobs run": (w) => runJobs(w.stores, { now: SOON, realNow: SOON,
    env: GIFT_ENV, mail: w.box.mail }),
};

const healedLines = (lines, mark) => parsed(lines).filter((line) =>
  line.event === "credit.mark_healed" && line.key === KEY
  && line.job === "merge" && line.mark === mark);

// --- Criterion 35 ----------------------------------------------------

describe("35. A run whose lease lapsed writes nothing once the job moved"
  + " on", SLOW, () => {
  it("35. Stalled at each outside write of the merge while another run"
    + " took over and went on, or finished, the run wakes and makes that"
    + " write: nothing of it lands, and the world is the world without"
    + " it", async (t) => {
    listen(t);

    const count = await outsideWrites();

    assert.ok(count > 10, `set up: the merge writes outside (${count})`);
    for (const [name, actor] of Object.entries(ACTORS)) {
      for (let n = 1; n <= count; n += 1) {
        await t.test(`${name}, stalled at outside write ${n}`, async () => {
          const without = outside(await stalledWorld(n, actor,
            { wake: false }));
          const woken = outside(await stalledWorld(n, actor, { wake: true }));

          assert.equal(woken, without, "the world without the stale run");
        });
      }
    }
  });

  it("35 and 36. Stalled at `freeze`'s first ledger write while the farm"
    + " dropped the merge, the run wakes and makes that write: once each"
    + " ledger is read, both hold what they held before the merge, no"
    + " mark left", async (t) => {
    listen(t);

    const w = await world();
    const before = [await ledgerOf(w, FROM), await ledgerOf(w, INTO)];
    const c = stalling(w, nthOutside(1));
    const ran = merge(w, { stores: c.stores }).catch(() => null);

    await c.reached();
    await lapse(w, DEAD);
    await jobsCommand("drop", ["merge", KEY], farm(w));
    assert.ok((await jobOf(w))?.end, "set up: dropped");
    c.wake();
    await ran;
    for (const email of [FROM, INTO]) {
      await creditBalance(w.stores, email, SOON);
    }
    assert.deepEqual([await ledgerOf(w, FROM), await ledgerOf(w, INTO)],
      before);
    assert.deepEqual(await Promise.all([FROM, INTO].map((email) =>
      creditBalance(w.stores, email, SOON))), [BALANCE, 0],
    "the balances shown");
  });
});

// --- Criterion 32's drop ---------------------------------------------

describe("32. The drop ends the record by swap, then reads again", SLOW,
  () => {
    it("32. A write a stale run lands between the drop's check and its"
      + " end is a mark whose job is over: the drop heals it at once, and"
      + " both ledgers hold what they held", async (t) => {
      const lines = listen(t);
      const w = await world();
      const before = [await ledgerOf(w, FROM), await ledgerOf(w, INTO)];
      const c = stalling(w, nthOutside(1));
      const ran = merge(w, { stores: c.stores }).catch(() => null);

      await c.reached();
      await lapse(w, DEAD);

      // The stalled write lands just before the drop's swap of the
      // record, and the run holds at its next write.
      const jobs = interleaved(w.stores.jobs, (method, key) =>
        method === "swap" && key === PATH, async () => {
        c.holdNext = true;
        c.wake();
        await c.reached();
      });

      const printed = [];

      await jobsCommand("drop", ["merge", KEY],
        { ...farm(w, printed), stores: { ...w.stores, jobs } });
      c.kill();
      await ran;
      assert.ok((await jobOf(w))?.end, "dropped");
      assert.deepEqual([await ledgerOf(w, FROM), await ledgerOf(w, INTO)],
        before, "healed by the drop, before any reader");

      const said = printed.join("\n");

      for (const words of ["A run of this merge that had stopped wrote to"
        + ` ${maskEmail(FROM)} as it was dropped. That change is taken`
        + " back: ", "Nothing else changed."]) {
        assert.ok(said.includes(words), `prints "${words}"`);
      }
      assert.equal(healedLines(lines, "movingTo")
        .filter((line) => line.by === "drop").length, 1,
      "the heal logged once, `by: \"drop\"`");
    });

    it("32. A read of the store that fails refuses the drop with nothing"
      + " written", async (t) => {
      listen(t);

      const w = await world();

      await merge(w, { stores: lostAt(w.stores, (_m, key, value) =>
        key === PATH && Boolean(value?.steps?.freeze?.startedAt)) })
        .catch(() => null);
      await lapse(w, DEAD);

      const before = snapshot(w.stores);
      const customers = { ...w.stores.customers, get: async (key, ...rest) => {
        if (/^credit/.test(key)) throw new Error(`get ${key}: unreachable`);

        return w.stores.customers.get(key, ...rest);
      } };

      await jobsCommand("drop", ["merge", KEY],
        { ...farm(w), stores: { ...w.stores, customers } }).catch(() => null);
      assert.equal((await jobOf(w))?.end ?? null, null, "not dropped");
      assert.equal(snapshot(w.stores), before, "nothing written");
    });
  });

// --- Criterion 36 ----------------------------------------------------

describe("36. A mark whose job is over heals or is told", SLOW, () => {
  it("36. A target's `movingFrom` whose job is over is cleared by every"
    + " reader of its ledger, logged `credit.mark_healed`", async (t) => {
    const lines = listen(t);

    for (const over of Object.keys(OVER)) {
      for (const [reader, read] of Object.entries(READERS)) {
        await t.test(`${over}, ${reader}`, async () => {
          const w = await world();

          await targetOrphan(w, over);
          lines.splice(0);
          await read(w, INTO);
          assert.equal((await ledgerOf(w, INTO)).marks[1], null,
            "`movingFrom` cleared");
          assert.equal(healedLines(lines, "movingFrom").length, 1,
            "the heal logged once");
        });
      }
    }
  });

  it("36. A balance read at the target whose mark's job is over shows its"
    + " whole balance", async (t) => {
    listen(t);

    const w = await world();

    await targetOrphan(w, "its record ended");
    assert.deepEqual([await creditBalance(w.stores, INTO, SOON),
      await creditBalance(w.stores, INTO, SOON, GIFT_CARD)],
    [BALANCE, BALANCE]);
  });

  it("36. A source's `movingTo` whose job is over, its entries copied"
    + " nowhere, is thawed by every reader of its ledger", async (t) => {
    const lines = listen(t);

    for (const over of Object.keys(OVER)) {
      for (const [reader, read] of Object.entries(READERS)) {
        await t.test(`${over}, ${reader}`, async () => {
          const w = await world();

          await sourceOrphan(w, over);
          lines.splice(0);
          await read(w, FROM);
          assert.equal((await ledgerOf(w, FROM)).marks[0], null,
            "`movingTo` thawed");
          assert.equal(healedLines(lines, "movingTo").length, 1,
            "the heal logged once");
        });
      }
    }
  });

  it("36. A source frozen after its credit was copied, its job over, is"
    + " not healed alone: the jobs run tells the farm with"
    + " `credit.moving_stuck` from the key alone, and `jobs heal` from"
    + " that key finishes the move", async (t) => {
    const lines = listen(t);

    for (const over of ["its record ended", "its record gone"]) {
      await t.test(over, async () => {
        const w = await world();

        await cutShort(w, { step: "copy", mode: "lose" });
        await OVER[over](w);
        lines.splice(0);
        assert.deepEqual([await creditBalance(w.stores, FROM, SOON),
          await creditBalance(w.stores, INTO, SOON)], [0, 0],
        "both balances $0, nothing healed by a read");
        await runJobs(w.stores, { now: SOON, realNow: SOON, env: ENV,
          mail: w.box.mail });

        const alerts = mailedOf(w, "credit.moving_stuck");

        assert.equal(alerts.length, 1, "told once");

        const [text] = alerts;

        for (const words of [`A move into ${maskEmail(INTO)} stopped after`
          + " its credit was copied. Nothing is lost, but both balances"
          + " show $0.", "bin/nff jobs heal", KEY]) {
          assert.ok(text.includes(words), `says "${words}"`);
        }
        assert.equal(holdsAddress(text), false, "no whole address");
        for (const command of commandsIn(text)) {
          assert.ok(realCommands().has(command), `bin/nff ${command} in the`
            + " CLI");
        }
        await jobsCommand("heal", ["merge", KEY], farm(w));
        assert.deepEqual([absentAt(w, creditKey(FROM)),
          (await ledgerOf(w, INTO)).marks,
          await creditBalance(w.stores, INTO, SOON),
          await creditBalance(w.stores, INTO, SOON, GIFT_CARD)],
        [true, UNMARKED, BALANCE, BALANCE],
        "the source deleted, the target unmarked with both balances");
        assert.ok(parsed(lines).some((line) => line.event === "credit.healed"),
          "logged `credit.healed`");
      });
    }
  });
});

// --- Criterion 33's notice ---------------------------------------------

describe("33. The `source-missing` notice asks nothing of the farm in"
  + " Resend or Square", SLOW, () => {
  it("33. With an order at the source, the notice lists its Square"
    + " customer id and asks for nothing by hand", async (t) => {
    listen(t);
    offline(t);

    const w = await world();
    const id = await place(w);
    const customerId = (await getOrder(w.stores, id))?.square?.customerId;

    assert.ok(customerId, "set up: the order names its Square customer");
    await cutShort(w, { step: "drop-ledger", mode: "lose" });
    await w.stores.customers.delete(customerKey(FROM));
    await lapse(w, DEAD);
    await jobsCommand("resume", ["merge", KEY], farm(w));

    const [notice] = mailedOf(w, "job.merge.source-missing");

    assert.ok(notice, "a notice");
    assert.ok(notice.includes(customerId), "lists the Square customer id");
    assert.equal(/by hand/i.test(notice), false, "asks nothing by hand");
  });
});

// --- Outside calls -----------------------------------------------------

// Resend and Square configured, as test/job-merge-8.test.mjs has them.
const LIVE_ENV = { ...ENV, SQUARE_ENV: "sandbox",
  SQUARE_ACCESS_TOKEN: "token", SQUARE_LOCATION_ID: "LOCATION_ID_1",
  RESEND_API_KEY: "key", RESEND_AUDIENCE_ID: "audience",
  SITE_CONTEXT: "production" };

// Square's customers API holding one customer at FROM, each answer a
// recording (test/fixtures/square/): found until it is deleted, then
// none, and a second delete answered as gone.
const squareFake = () => {
  const gone = new Set();

  return (path) => {
    if (path === "/v2/customers/search") {
      return reply("square", gone.size ? "customers-search-none"
        : "customers-search-found");
    }

    const id = path.split("/").at(-1);
    const name = gone.has(id) ? "customer-delete-gone" : "customer-delete";

    gone.add(id);

    return reply("square", name);
  };
};

// Resend's audience holding FROM's contact and Square as above, every
// request kept in `calls` as { by, method, path, body }, `by` the name
// a run's `via(by)` was given. `hold(by, n)`, when set, is awaited as
// that run's `n`-th request comes, before the service has it, and
// `after(by, n)` once its answer is made, before the run has it.
const services = () => {
  const resend = resendFake([{ email: FROM, unsubscribed: false }]);
  const square = squareFake();
  const s = { calls: [], hold: null, after: null };

  s.via = (by) => {
    let made = 0;

    return async (url, init = {}) => {
      made += 1;

      const n = made;

      await s.hold?.(by, n);

      const { pathname } = new URL(url);

      s.calls.push({ by, method: init.method || "GET", path: pathname,
        body: init.body ? JSON.parse(init.body) : null });

      const answer = pathname.startsWith("/v2/") ? square(pathname)
        : await resend.fetchImpl(url, init);

      await s.after?.(by, n);

      return answer;
    };
  };

  return s;
};

// The step an outside call comes from: the one started and not done.
const running = (record) => STEPS.find((step) =>
  record?.steps?.[step]?.startedAt && !record.steps[step].doneAt) ?? null;

// The requests of an uncut merge, in order, each with its step.
const outsideCalls = async () => {
  const w = await world();
  const s = services();
  const steps = [];

  s.after = async () => {
    steps.push(running(await jobOf(w)));
  };
  await merge(w, { env: LIVE_ENV, fetchImpl: s.via("run") });

  return s.calls.map((call, i) => ({ ...call, step: steps[i] }));
};

// The ways a run's claim stops being its own, each written to the
// record at PATH.
const STALE = {
  "its record ended": async (w) => {
    await w.stores.jobs.set(PATH, ENDED(await jobOf(w)));
  },
  "its claim taken": async (w) => {
    const record = await jobOf(w);

    await w.stores.jobs.set(PATH, { ...record, claim: { ...record.claim,
      run: randomUUID(), n: record.claim.n + 1 } });
  },
};

// `store` with `act` run once, as soon as the first write that
// `pick(key, value)` picks has landed.
const afterWrite = (store, pick, act) => {
  let armed = true;
  const write = (method) => async (key, ...rest) => {
    const answer = await store[method](key, ...rest);

    if (armed && pick(key, rest[0])) {
      armed = false;
      await act();
    }

    return answer;
  };

  return { ...store,
    ...Object.fromEntries(WRITES.map((method) => [method, write(method)])) };
};
const started = (step) => (key, value) => key === PATH
  && Boolean(value?.steps?.[step]?.startedAt);
const begun = (key, value) => key === PATH && Boolean(value?.state);

// The merge made stale by `stale` just before its `i`-th request of
// `calls`: once its step's start is written when that request is the
// step's first, else as the request before it is answered. -> the
// requests heard from that point
const staleAt = async (calls, i, stale) => {
  const w = await world();
  const s = services();
  const { step } = calls[i];
  const first = i === 0 || calls[i - 1].step !== step;
  let heard = null;
  const act = async () => {
    heard = s.calls.length;
    await stale(w);
  };
  const jobs = first ? afterWrite(w.stores.jobs, started(step), act)
    : w.stores.jobs;

  s.after = async (_by, n) => {
    if (!first && n === i) await act();
  };
  await merge(w, { env: LIVE_ENV, fetchImpl: s.via("run"),
    stores: { ...w.stores, jobs } }).catch(() => null);
  assert.equal(heard, i, "set up: stale before that request");

  return s.calls.slice(i);
};

// The merge's `i`-th request held as it leaves, while its lease lapses
// and another run finishes the merge, then let go. -> { w, s }
const repeatedAt = async (i) => {
  const w = await world();
  const s = services();
  let go = null;
  const reached = new Promise((arrived) => {
    s.hold = async (by, n) => {
      if (by !== "stale" || n !== i + 1) return;
      arrived();
      await new Promise((resume) => {
        go = resume;
      });
    };
  });
  const ran = merge(w, { env: LIVE_ENV, fetchImpl: s.via("stale") })
    .catch(() => null);

  await reached;
  await lapse(w, DEAD);
  await merge(w, { env: LIVE_ENV, now: SOON, fetchImpl: s.via("taker") });
  go();
  await ran;

  return { w, s };
};
const sameRequest = (a, b) => JSON.stringify([a.method, a.path, a.body])
  === JSON.stringify([b.method, b.path, b.body]);

const NOTICE = "job.merge.source-missing";
// Past the alert's hourly mute.
const UNMUTED = new Date(LATER.getTime() + 2 * HOUR);

// The two moments the merge mails its `source-missing` notice, each a
// world brought there and the run, on `stores` where `act(w)` runs
// once the run's last write before the notice has landed.
const MAILS = {
  "`freeze`, the source gone before it": {
    make: world,
    run: (w, act) => merge(w, { stores: { ...w.stores,
      jobs: afterWrite(w.stores.jobs, begun, async () => {
        await w.stores.customers.delete(customerKey(FROM));
        await act(w);
      }) } }),
  },
  "`log`, the source gone after `square`": {
    make: async () => {
      const w = await world();

      await merge(w, { stores: lostAt(w.stores, doneMark("square")) })
        .catch(() => null);
      await w.stores.customers.delete(customerKey(FROM));
      await lapse(w, DEAD);

      return w;
    },
    run: (w, act) => jobsCommand("resume", ["merge", KEY], { ...farm(w),
      stores: { ...w.stores, orders: afterWrite(w.stores.orders,
        (key) => key.startsWith("merge-log/"), () => act(w)) } }),
  },
};

// The farm's mail, its first message held as it is sent until
// `wake()`, every message kept in `sent`.
const holdingMail = (w) => {
  const m = { sent: [], first: true, go: null };

  m.reached = new Promise((arrived) => {
    m.arrived = arrived;
  });
  m.mail = async (message) => {
    m.sent.push(message);
    if (m.first) {
      m.first = false;
      m.arrived();
      await new Promise((resume) => {
        m.go = resume;
      });
    }

    return w.box.mail(message);
  };
  m.wake = () => m.go?.();

  return m;
};

describe("35. A step reads its record just before each outside call",
  SLOW, () => {
    it("35. A run whose record ended, or whose claim was taken, before"
      + " its read sends nothing: at each request of `resend` and"
      + " `square`, the services hear nothing from it", async (t) => {
      listen(t);

      const calls = await outsideCalls();

      assert.deepEqual([...new Set(calls.map((call) => call.step))],
        ["resend", "square"], "set up: both steps call out");
      for (const [way, stale] of Object.entries(STALE)) {
        for (const [i, call] of calls.entries()) {
          await t.test(`${way}, before ${call.step}'s ${call.method}`
            + ` ${call.path}`, async () => {
            assert.deepEqual(await staleAt(calls, i, stale), [],
              "nothing heard");
          });
        }
      }
    });

    it("35. A run whose record ended, or whose claim was taken, before"
      + " its read mails no notice", async (t) => {
      listen(t);

      for (const [way, stale] of Object.entries(STALE)) {
        for (const [moment, { make, run }] of Object.entries(MAILS)) {
          await t.test(`${way}, at ${moment}`, async () => {
            const w = await make();
            let acted = false;

            await run(w, async () => {
              acted = true;
              await stale(w);
            }).catch(() => null);
            assert.ok(acted, "set up: made stale");
            assert.deepEqual(mailedOf(w, NOTICE), [], "no notice");
          });
        }
      }
    });

    it("35. A request repeated by a run that lost its claim after its"
      + " read is the request the run that took over made: Resend's by"
      + " address, Square's by customer id", async (t) => {
      listen(t);

      const calls = await outsideCalls();

      for (const [i, call] of calls.entries()) {
        await t.test(`${call.step}'s ${call.method} ${call.path}`,
          async () => {
            const { w, s } = await repeatedAt(i);
            const late = s.calls.filter((made) => made.by === "stale")[i];

            assert.equal((await jobOf(w))?.end?.status, "done",
              "set up: the taker finished");
            assert.ok(late, "set up: the held request was sent");
            assert.ok(s.calls.some((made) => made.by === "taker"
              && sameRequest(made, late)), "the taker's own request");
          });
      }
    });

    it("35. A notice mailed by a run that lost its claim after its read"
      + " and again by the run that took over carries the same"
      + " `Idempotency-Key`", async (t) => {
      listen(t);

      const w = await world();
      const held = holdingMail(w);
      const ran = merge(w, { mail: held.mail, stores: { ...w.stores,
        jobs: afterWrite(w.stores.jobs, begun,
          () => w.stores.customers.delete(customerKey(FROM))) } })
        .catch(() => null);

      await held.reached;
      await lapse(w, DEAD);
      await runJobs(w.stores, { now: UNMUTED, realNow: UNMUTED, env: ENV,
        mail: held.mail });
      held.wake();
      await ran;

      const keys = held.sent.filter((message) =>
        String(message.subject) === `Site alert: ${NOTICE}`)
        .map((message) => message.idempotencyKey);

      assert.equal(keys.length, 2, "set up: mailed by both runs");
      assert.equal(typeof keys[0], "string", "the key sent");
      assert.ok(keys[0].length > 0, "the key sent");
      assert.equal(keys[1], keys[0], "the same key");
    });
  });

// --- Criterion 37 ------------------------------------------------------

// A $20 card the farm issued, bought by `buyer` for `recipient`.
// -> its number
const soldCard = async (w, buyer, recipient) => (await issueCard(w.stores,
  { amount: CARD, buyer: { name: "Buyer", email: buyer },
    recipient: { name: "Recipient", email: recipient },
    message: "For you", deliverOn: null, origin: "farm", now: NOW })).card
  .number;

// The passes of the cards world: a standing pass and a single one tied
// to FROM, and one tied to OTHER. Each code is drawn from one letter,
// so two worlds hold the same codes.
const PASSES = [{ email: FROM, standing: true, days: null },
  { email: FROM }, { email: OTHER }];
const MOVED_PASSES = 2;

// The world with four cards (FROM's for OTHER, FROM's for FROM, OTHER's
// for FROM that FROM claimed, and OTHER's for FROM unclaimed) and the
// passes above.
const cardsWorld = async () => {
  const w = await world();
  const numbers = [];

  for (const [buyer, recipient] of [[FROM, OTHER], [FROM, FROM],
    [OTHER, FROM], [OTHER, FROM]]) {
    numbers.push(await soldCard(w, buyer, recipient));
  }
  await claimCard(w.stores, numbers[2], { email: FROM, now: NOW });
  for (const [i, pass] of PASSES.entries()) {
    await issuePass(w.stores, { ...pass, now: NOW, pick: () => i });
  }

  return w;
};

// Each card's buyer, recipient and claimer, by number, and each pass's
// address, by code.
const heldOf = async (w) => {
  const cards = {};
  const passes = {};

  for (const { key } of await w.stores.orders.list("giftcard/")) {
    const card = await w.stores.orders.get(key);

    cards[card.number] = [card.buyer?.email ?? null,
      card.recipient?.email ?? null, card.claimed?.email ?? null];
  }
  for (const { key } of await w.stores.orders.list("pass/")) {
    const pass = await w.stores.orders.get(key);

    passes[pass.code] = pass.email;
  }

  return { cards, passes };
};

// What `held` becomes by the merge: each card's buyer and claimer
// moved, its recipient as typed, and each pass tied to the source
// moved.
const to = (email) => (email === FROM ? INTO : email);
const movedOf = (held) => ({
  cards: Object.fromEntries(Object.entries(held.cards).map(
    ([number, [buyer, recipient, claimer]]) => [number,
      [to(buyer), recipient, to(claimer)]])),
  passes: Object.fromEntries(Object.entries(held.passes).map(
    ([code, email]) => [code, to(email)])),
});
const MOVED_CARDS = 3;
const MOVED = MOVED_CARDS + MOVED_PASSES;

// The `n`-th write of a card or pass, counted from 1, as a pick of
// `stalling` (store, method, key) or of `lostAt` (method, key).
const MOVABLE = /^(giftcard|pass)\//;
const nthMoved = (n) => {
  let seen = 0;

  return (...args) => args.some((arg) => MOVABLE.test(String(arg)))
    && (seen += 1) === n;
};

// How many card and pass writes an uncut merge makes in the cards
// world.
const movedWrites = async () => {
  const w = await cardsWorld();
  let seen = 0;
  const counting = { ...w.stores.orders, ...Object.fromEntries(WRITES.map(
    (method) => [method, (key, ...rest) => {
      if (MOVABLE.test(key)) seen += 1;

      return w.stores.orders[method](key, ...rest);
    }])) };

  await merge(w, { stores: { ...w.stores, orders: counting } });

  return seen;
};

// `stores` with the write `hit(method, key)` picks refused, and every
// write after it: a run that died just before it.
const refusedAt = (stores, hit) => {
  let dead = false;
  const wrap = (store) => ({ ...store,
    ...Object.fromEntries(WRITES.map((method) => [method,
      async (key, ...rest) => {
        dead ||= hit(method, key);
        if (dead) throw new Error(`${method} ${key}: the run is gone`);

        return store[method](key, ...rest);
      }])) });

  return Object.fromEntries(Object.entries(stores).map(([name, store]) =>
    [name, typeof store?.get === "function" ? wrap(store) : store]));
};

// The `customer.merged` lines' `cards` and `passes` counts.
const movedCounts = (lines) => parsed(lines)
  .filter((line) => line.event === "customer.merged")
  .map((line) => [line.cards, line.passes]);

describe("37. The merge's `cards` step", SLOW, () => {
  it("37. After a finished merge no card names the source as its buyer"
    + " or claimer, and each recipient's address stands as typed",
  async (t) => {
    listen(t);

    const w = await cardsWorld();
    const { cards } = await heldOf(w);

    assert.equal(Object.keys(cards).length, 4, "set up: four cards");
    await merge(w);
    assert.equal((await jobOf(w))?.end?.status, "done", "set up: done");
    assert.deepEqual((await heldOf(w)).cards, movedOf({ cards, passes: {} })
      .cards);
  });

  it("37. After a finished merge each pass tied to the source is the"
    + " target's, and lifts the minimum on the target's orders",
  async (t) => {
    listen(t);

    const w = await cardsWorld();
    const { passes } = await heldOf(w);

    assert.equal(Object.keys(passes).length, PASSES.length,
      "set up: the passes");
    await merge(w);
    assert.equal((await jobOf(w))?.end?.status, "done", "set up: done");
    assert.deepEqual((await heldOf(w)).passes, movedOf({ cards: {}, passes })
      .passes);
    const tied = Object.keys(passes).filter((code) => passes[code] === FROM);

    assert.equal(tied.length, MOVED_PASSES, "set up: tied to the source");
    for (const code of tied) {
      assert.equal(passProblem(await getPass(w.stores, code),
        { email: INTO, holder: "order-at-target", now: SOON }), null,
      `${code} lifts the target's order`);
    }
  });

  it("37. Each cut of `cards` reruns clean", async (t) => {
    listen(t);

    const writes = await movedWrites();

    assert.equal(writes, MOVED, "set up: one write per card or pass moved");

    const cuts = {
      "cut at `cards` (throw)": (w) => cutShort(w,
        { step: "cards", mode: "throw" }),
      "cut at `cards` (lose)": (w) => cutShort(w,
        { step: "cards", mode: "lose" }),
    };

    for (let n = 1; n <= writes; n += 1) {
      cuts[`gone before move ${n}`] = (w) => merge(w,
        { stores: refusedAt(w.stores, nthMoved(n)) }).catch(() => null);
      cuts[`move ${n} landed, its answer lost`] = (w) => merge(w,
        { stores: lostAt(w.stores, nthMoved(n)) }).catch(() => null);
    }
    for (const [name, cut] of Object.entries(cuts)) {
      await t.test(name, async () => {
        const w = await cardsWorld();
        const before = await heldOf(w);

        await cut(w);
        await finish(w);
        assert.equal((await jobOf(w))?.end?.status, "done", "finished");
        assert.deepEqual(await heldOf(w), movedOf(before));
      });
    }
  });

  it("35 and 37. Stalled at each card or pass write while another run"
    + " took over and went on, or finished, the run wakes and makes that"
    + " write: the world is the world without it", async (t) => {
    listen(t);

    const writes = await movedWrites();

    assert.equal(writes, MOVED, "set up: one write per card or pass moved");
    for (const [name, actor] of Object.entries(ACTORS)) {
      for (let n = 1; n <= writes; n += 1) {
        await t.test(`${name}, stalled at move ${n}`, async () => {
          const options = { make: cardsWorld, nth: nthMoved };
          const without = outside(await stalledWorld(n, actor,
            { ...options, wake: false }));
          const woken = outside(await stalledWorld(n, actor,
            { ...options, wake: true }));

          assert.equal(woken, without, "the world without the stale run");
        });
      }
    }
  });

  it("37. The `customer.merged` line counts the cards and passes its run"
    + " moved", async (t) => {
    const lines = listen(t);
    const rerun = (cut) => async (w) => {
      await cut(w);
      await finish(w);
    };
    const total = ([cards, passes]) => cards + passes;

    await t.test("an uncut merge", async () => {
      const w = await cardsWorld();

      lines.splice(0);
      await merge(w);
      assert.deepEqual(movedCounts(lines), [[MOVED_CARDS, MOVED_PASSES]]);
    });
    await t.test("a rerun after `cards` was done", async () => {
      const w = await cardsWorld();

      lines.splice(0);
      await rerun((x) => cutShort(x, { step: "cards", mode: "lose" }))(w);
      assert.deepEqual(movedCounts(lines), [[0, 0]]);
    });
    await t.test("a rerun after the first move landed", async () => {
      const w = await cardsWorld();

      lines.splice(0);
      await rerun((x) => merge(x, { stores: lostAt(x.stores, nthMoved(1)) })
        .catch(() => null))(w);
      assert.deepEqual(movedCounts(lines).map(total), [MOVED - 1]);
    });
  });

  it("33 and 37. `cards` runs without the source record", async (t) => {
    listen(t);

    const w = await cardsWorld();
    const before = await heldOf(w);

    await merge(w, { stores: lostAt(w.stores, doneMark("orders")) })
      .catch(() => null);
    assert.ok((await jobOf(w))?.steps?.orders?.doneAt, "set up: orders done");
    await w.stores.customers.delete(customerKey(FROM));
    await lapse(w, DEAD);
    await jobsCommand("resume", ["merge", KEY], farm(w));
    assert.equal((await jobOf(w))?.end?.status, "done", "finished");
    assert.deepEqual(await heldOf(w), movedOf(before));
  });
});

// --- An earlier freeze adopted (base 38, 2026-12-16 ruling) ------------

// The target's two balances and the source's, as a reader shows them.
const balancesOf = async (w) => Promise.all([[INTO, undefined],
  [INTO, GIFT_CARD], [FROM, undefined], [FROM, GIFT_CARD]].map(
  ([email, kind]) => creditBalance(w.stores, email, SOON, kind)));
const WHOLE = [BALANCE, BALANCE, 0, 0];
const FOR_GOOD = ["its record ended", "its record gone"];

describe("38. A `freeze` adopts an earlier freeze toward the same target"
  + " only when that job is over and nothing was copied", SLOW, () => {
  it("38. The source frozen toward the target by a merge that is over,"
    + " nothing copied: the merge asked again finishes whole",
  async (t) => {
    listen(t);

    for (const over of FOR_GOOD) {
      await t.test(over, async () => {
        const w = await world();

        await sourceOrphan(w, over);
        assert.equal((await ledgerOf(w, FROM)).marks[0], INTO,
          "set up: frozen toward the target");
        await merge(w, { now: SOON });
        assert.equal((await jobOf(w))?.end?.status, "done", "done");
        assert.deepEqual(await balancesOf(w), WHOLE);
      });
    }
  });

  it("38. While the earlier merge's record is live, the merge asked again"
    + " is refused and nothing changes", async (t) => {
    listen(t);

    const w = await world();
    const c = stalling(w, nthOutside(2));
    const ran = merge(w, { stores: c.stores }).catch(() => null);

    await c.reached();

    const { createdAt } = await jobOf(w);
    const before = snapshot(w.stores);

    assert.equal((await ledgerOf(w, FROM)).marks[0], INTO,
      "set up: frozen toward the target");
    assert.equal((await merge(w))?.status, "busy", "refused as busy");
    assert.equal(snapshot(w.stores), before, "nothing changed");
    assert.equal((await getLedger(w.stores, FROM)).movingRun, createdAt,
      "the freeze still the earlier record's");
    c.kill();
    await ran;
  });

  it("38 and 36. With copies at the target from a merge that is over, the"
    + " merge asked again adopts nothing: the farm is told, `jobs heal`"
    + " finishes the move, and the money is not doubled", async (t) => {
    listen(t);

    for (const over of FOR_GOOD) {
      await t.test(over, async () => {
        const w = await world();

        await cutShort(w, { step: "copy", mode: "lose" });

        const run = await OVER[over](w);

        await merge(w, { now: SOON }).catch(() => null);
        assert.equal((await getLedger(w.stores, FROM)).movingRun, run,
          "not adopted");
        await runJobs(w.stores, { now: SOON, realNow: SOON, env: ENV,
          mail: w.box.mail });
        assert.equal(mailedOf(w, "credit.moving_stuck").length, 1,
          "told once");
        await jobsCommand("heal", ["merge", KEY], farm(w));
        assert.deepEqual(await balancesOf(w), WHOLE);
        assert.ok(absentAt(w, creditKey(FROM)), "the source ledger gone");
      });
    }
  });

  it("38. Two claims never share a `run`: the rerun's claim, by the same"
    + " caller, is a new one", async (t) => {
    listen(t);

    const w = await world();

    await cutShort(w, { step: "copy", mode: "lose" });

    const first = (await jobOf(w))?.claim?.run;

    assert.ok(first, "set up: the cut run's claim");
    await lapse(w, DEAD);
    await merge(w, { now: SOON, stores: lostAt(w.stores, doneMark("orders")) })
      .catch(() => null);
    assert.ok((await jobOf(w))?.steps?.orders?.doneAt,
      "set up: the rerun went on");
    assert.notEqual((await jobOf(w))?.claim?.run, first);
  });
});

// --- Round 6: the fence's order and tombstones (base 38) ---------------

// A time `min` minutes after the merge's.
const after = (min) => new Date(LATER.getTime() + min * MINUTE);

// Whether a read of `key` that found `found` is one of the merge's reads
// of its own record while it runs: begun and not ended. A fence's read
// is one of them.
const runRead = (method, key, found) => {
  const record = method === "getTagged" ? found?.value : found;

  return key === PATH && Boolean(record?.state) && !record.end;
};

// The `n`-th such read, counted from 1, as a pick of `readStall`.
const nthOwnRead = (n) => {
  let seen = 0;

  return (name, method, key, found) => name === "jobs"
    && runRead(method, key, found) && (seen += 1) === n;
};

// How many such reads an uncut merge makes in the world `make` gives.
const ownReads = async (make = world) => {
  const w = await make();
  let seen = 0;
  const counted = (method) => async (key, ...rest) => {
    const found = await w.stores.jobs[method](key, ...rest);

    if (runRead(method, key, found)) seen += 1;

    return found;
  };
  const jobs = { ...w.stores.jobs, get: counted("get"),
    getTagged: counted("getTagged") };

  await merge(w, { stores: { ...w.stores, jobs } });

  return seen;
};

// The world `make` gives after the merge is held just after its `n`-th
// read of its own record while `actor` runs, its lease lapsed, and then
// wakes (`wake`) or is gone there. -> the world
const heldWorld = async (n, actor, { wake, make = world }) => {
  const w = await make();
  const c = readStall(w.stores, nthOwnRead(n));
  const ran = merge(w, { stores: c.stores }).catch(() => null);

  await c.reached();
  await lapse(w, DEAD);
  await actor(w);
  if (wake) c.wake();
  else c.kill();
  await ran;

  return w;
};

// Both on Farm News, with the source's unsubscribe link at hand.
const newsWorld = async () => {
  const w = await world();

  await optIn(w.stores, FROM, { source: "site" }, NOW);
  await optIn(w.stores, INTO, { source: "site" }, NOW);

  const { post } = await unsubscribeLinks(w.stores, FROM, { now: NOW });

  w.token = new URL(post).searchParams.get("token");

  return w;
};

// While the run is held: the source opts out, another run finishes the
// merge, and the target changes its name.
const RENAMED = "Pat Renamed";
const optedOutAndRenamed = async (w) => {
  await unsubscribe(w.stores, w.token, { now: after(5) });
  await merge(w, { now: after(10) }).catch(() => null);
  await saveCustomer(w.stores, { ...await getCustomer(w.stores, INTO),
    name: RENAMED });
};

describe("38. A fenced write reads, then fences, then swaps on its first"
  + " read's etag", SLOW, () => {
  it("35 and 38. Held just after each read of its record, the fence's"
    + " among them, while another run took over and went on, or finished,"
    + " the run wakes: the world is the world without it", async (t) => {
    listen(t);

    const reads = await ownReads();

    assert.ok(reads > 10, `set up: the merge reads its record (${reads})`);
    for (const [name, actor] of Object.entries(ACTORS)) {
      for (let n = 1; n <= reads; n += 1) {
        await t.test(`${name}, held after read ${n}`, async () => {
          const without = outside(await heldWorld(n, actor, { wake: false }));
          const woken = outside(await heldWorld(n, actor, { wake: true }));

          assert.equal(woken, without, "the world without the stale run");
        });
      }
    }
  });

  it("25 and 38. Held just after each read of its record while the source"
    + " opted out, another run finished and the target changed its name:"
    + " the target stays opted out with its new name", async (t) => {
    listen(t);

    const reads = await ownReads(newsWorld);

    for (let n = 1; n <= reads; n += 1) {
      await t.test(`held after read ${n}`, async () => {
        const w = await heldWorld(n, optedOutAndRenamed,
          { wake: true, make: newsWorld });
        const target = await getCustomer(w.stores, INTO);

        assert.deepEqual([target?.marketing, target?.name], [false, RENAMED]);
      });
    }
  });
});

// A $5 grant, as test/job-merge-7.test.mjs has the farm's.
const GRANT = 500;
const quiet = () => {};

// A new account's cart at the freed source address.
const NEW_CART = { payload: { lines: [{ sku: SKU, qty: 3 }] },
  savedAt: after(11).getTime() };

// The ways a new account is made at the freed source address, each
// with what shows it stands. The world holds a card for FROM (`w.card`).
const CREATORS = {
  "a saved cart": {
    make: (w) => saveCart(w.stores, { email: FROM }, NEW_CART,
      { now: after(11) }),
    stands: async (w) => JSON.stringify((await getCartOf(w.stores, FROM))
      ?.payload?.lines) === JSON.stringify(NEW_CART.payload.lines),
  },
  "a sign-in": {
    make: (w) => ensureCustomer(w.stores, FROM, after(11)),
    stands: async (w) => (await getCustomer(w.stores, FROM))?.email === FROM,
  },
  "a checkout": {
    make: (w) => touchCustomer(w.stores, { name: "New Person", email: FROM,
      phone: "", marketing: false }, after(11)),
    stands: async (w) => (await getCustomer(w.stores, FROM))?.email === FROM,
  },
  "a farm grant": {
    make: (w) => grantCommand([FROM], { stores: w.stores, out: quiet,
      flags: { amount: String(GRANT / 100), "reason-text": "A thank-you",
        "new-address": true } }),
    stands: async (w) => await creditBalance(w.stores, FROM, after(12))
      === GRANT,
  },
  "a claim": {
    make: (w) => giftcardsCommand("claim", [w.card], { stores: w.stores,
      flags: { to: FROM, "new-address": true }, out: quiet, env: GIFT_ENV,
      mail: w.box.mail, now: after(11) }),
    stands: async (w) => await creditBalance(w.stores, FROM, after(12),
      GIFT_CARD) === CARD,
  },
};

// The world with a $20 card for FROM, unclaimed.
const freedWorld = async () => {
  const w = await world();

  w.card = await cardFor(w, FROM);

  return w;
};

// While the run is held: another run finishes the merge, and a new
// account is made at the source by `make`.
const finishedThenMade = (make) => async (w) => {
  await merge(w, { now: after(10) }).catch(() => null);
  await make(w);
};

describe("38. A job ends a record another writer can make again by a"
  + " tombstone", SLOW, () => {
  it("38. After a merge the source's record, ledger and member code's"
    + " index are each `{ tombstone: true, at, by }` and nothing more",
  async (t) => {
    listen(t);

    const w = await world();
    const minted = await ensureMemberId(w.stores, FROM,
      { by: { role: "farm" }, now: NOW });

    assert.ok(minted?.memberId, "set up: the source has a member code");
    await merge(w);
    assert.deepEqual([customerKey(FROM), creditKey(FROM),
      memberIdKey(minted.memberId)].map((key) => endedAt(w, key)),
    [true, true, true]);
  });

  it("38. After a merge the source's cart is a tombstone", async (t) => {
    listen(t);

    const w = await world();

    assert.ok(await w.stores.customers.get(cartKey(FROM)), "set up: a cart");
    await merge(w);
    assert.ok(endedAt(w, cartKey(FROM)), "the cart a tombstone");
  });

  it("38. A customer and a balance read at the source say no account, and"
    + " the lists of customers and ledgers leave the tombstones out",
  async (t) => {
    listen(t);

    const w = await world();

    await merge(w);
    assert.equal(await getCustomer(w.stores, FROM), null, "no customer");
    assert.equal(await getCartOf(w.stores, FROM), null, "no cart");
    assert.deepEqual([(await getLedger(w.stores, FROM)).entries,
      await creditBalance(w.stores, FROM, SOON),
      await creditBalance(w.stores, FROM, SOON, GIFT_CARD)], [[], 0, 0],
    "no balance");

    const customers = await listCustomers(w.stores);
    const ledgers = await listLatest(w.stores.customers, "credit");

    assert.deepEqual(customers.map((c) => c.email), [INTO],
      "the customers listed");
    assert.deepEqual(ledgers.map(({ key }) => key), [creditKey(INTO)],
      "the ledgers listed");
    assert.equal([...customers, ...ledgers.map(({ value }) => value)]
      .some((value) => tombstoned(value)), false, "no tombstone listed");
  });

  it("38. A new account made at the freed address works over the"
    + " tombstone", async (t) => {
    listen(t);

    for (const [name, { make, stands }] of Object.entries(CREATORS)) {
      await t.test(name, async () => {
        const w = await freedWorld();

        await merge(w);
        assert.ok(endedAt(w, customerKey(FROM)), "set up: a tombstone");
        await make(w);
        assert.ok(await stands(w), "the new account stands");
      });
    }
  });

  it("35 and 38. A new account made at the freed address survives every"
    + " stalled run of the merge, held after a read of its record or at an"
    + " outside write", async (t) => {
    listen(t);

    const reads = await ownReads(freedWorld);
    const writes = await outsideWrites();

    for (const [name, { make, stands }] of Object.entries(CREATORS)) {
      const actor = finishedThenMade(make);

      for (let n = 1; n <= reads; n += 1) {
        await t.test(`${name}, held after read ${n}`, async () => {
          const w = await heldWorld(n, actor,
            { wake: true, make: freedWorld });

          assert.ok(await stands(w), "the new account stands");
        });
      }
      for (let n = 1; n <= writes; n += 1) {
        await t.test(`${name}, stalled at outside write ${n}`, async () => {
          const w = await stalledWorld(n, actor,
            { wake: true, make: freedWorld });

          assert.ok(await stands(w), "the new account stands");
        });
      }
    }
  });

  it("38. A second merge or a rename into the freed address works",
    async (t) => {
      listen(t);

      await t.test("a rename into it", async () => {
        const w = await world();

        await merge(w);
        await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });
        await renameCustomer(w.stores, OTHER, FROM, { apply: true, by: BY,
          env: ENV, now: SOON, clock: () => SOON, fetchImpl: unreached,
          mail: w.box.mail });
        assert.deepEqual([(await getCustomer(w.stores, FROM))?.name,
          await getCustomer(w.stores, OTHER)], ["Sam Other", null]);
      });
      await t.test("a merge into it, once someone signed up there",
        async () => {
          const w = await world();

          await merge(w);
          await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });
          await ensureCustomer(w.stores, FROM, SOON);
          await merge(w, { from: OTHER, into: FROM, now: SOON });
          assert.deepEqual([(await getCustomer(w.stores, FROM))?.email,
            await getCustomer(w.stores, OTHER)], [FROM, null]);
          assert.equal((await w.stores.jobs.get(
            `job/merge/${addressHash(OTHER)}`))?.end?.status, "done");
        });
    });
});

// --- Round 6: the cost of the fence (base 38) --------------------------

// A store set counting reads, writes outside the jobs store, and swaps
// that lost.
const metered = (stores) => {
  const m = { reads: 0, writes: 0, lost: 0 };
  const wrap = (name, store) => ({ ...store,
    ...Object.fromEntries(["get", "getTagged", "list"].map((method) =>
      [method, (...args) => {
        m.reads += 1;

        return store[method](...args);
      }])),
    ...Object.fromEntries(WRITES.map((method) => [method,
      async (...args) => {
        if (name !== "jobs") m.writes += 1;

        const done = await store[method](...args);

        if (method === "swap" && !done) m.lost += 1;

        return done;
      }])) });

  m.stores = Object.fromEntries(Object.entries(stores).map(([name, s]) =>
    [name, typeof s?.get === "function" ? wrap(name, s) : s]));

  return m;
};

// One uncut merge by `job`, Resend and Square configured. -> its counts,
// with `calls` its outside calls
const meter = async (job) => {
  const w = await world();
  const s = services();
  const m = metered(w.stores);
  const mail = async (message) => {
    m.calls += 1;

    return w.box.mail(message);
  };

  m.calls = 0;
  s.after = async () => {
    m.calls += 1;
  };
  await runJob(m.stores, job, { from: FROM, into: INTO }, { runner: "cli",
    env: LIVE_ENV, mail, now: () => LATER, clock: () => LATER, by: BY,
    drivers: { square: squareApi, fetchImpl: s.via("run") } });
  assert.equal((await jobOf(w))?.end?.status, "done", "set up: done");

  return m;
};

describe("38. The fence's cost has a ceiling", SLOW, () => {
  it("38. A merge's reads, fenced, are at most its reads with `fence:"
    + " false`, twice its writes outside the jobs store, its outside calls"
    + " and twice its lost swaps", async (t) => {
    listen(t);

    const fenced = await meter(MERGE);
    const bare = await meter(defineJob({ ...MERGE, fence: false }));

    assert.ok(fenced.reads <= bare.reads + 2 * fenced.writes + fenced.calls
      + 2 * fenced.lost, `${fenced.reads} reads fenced, ${bare.reads}`
      + ` without, ${fenced.writes} writes, ${fenced.calls} calls,`
      + ` ${fenced.lost} lost swaps`);
  });
});
