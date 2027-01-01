// Criteria tests for the merge, round 2 of #1081 (Move the merge onto
// the job base), from security's first look: criterion 27 (one move
// at a time per address, its matrix where a merge is the live move or
// the new one, security's two probes and the race), and criterion 21
// as changed on 2026-12-16 (every command a merge alert gives takes
// the key alone). One test per criterion, named with its number.
// Written from docs/resumable-jobs.md, "Merge", by an agent that does
// not build it. The world is test/job-merge-kit.mjs.
//
// Seams assumed beyond the section's words and the kit's:
//
// - the farm's second move is `renameCustomer` or `mergeCustomer` as
//   `customers rename` and `customers merge --apply` run them, and its
//   words are what it throws;
// - a move that won ends `{ status: "done" }`, as the base marks it;
// - "the jobs finish" is the jobs run, `runJobs`, on the test's clock,
//   once every claim has lapsed;
// - a deletion is not a job in this tree, so the matrix's `delete`
//   column and `deleting` row are todo;
// - a move's `start` decides whether another move is live by reading
//   that move's record. In the race, the second move meets the first
//   in sequence, not in a race, when the second's last read of the
//   first's record before it writes its own found the first's end
//   mark. Then criterion 27 has nothing against it: the second answers
//   as it would alone on the world as it stood at that read, a merge
//   or rename whose parties stand winning too, one whose source is
//   gone refused.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { grantCommand } from "../bin/credit-grant.mjs";
import { handle as giftCards } from "../netlify/functions/gift-cards.mjs";
import { handle as orders } from "../netlify/functions/orders.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { renameCustomer } from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import {
  creditKey, getLedger, grantCredit, worth,
} from "../netlify/functions/lib/credit.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import {
  getCustomer, getOrder, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { RENAME } from "../netlify/functions/lib/rename-job.mjs";
import { interleaved, snapshot } from "./job-kit.mjs";
import {
  BALANCE, BY, CREDIT, DEAD, ENV, FROM, GIFT_CARD, INTO, LATER, NOW, PATH,
  PRICE, SKU, SOON, WINDOWS, balanceOf, cutShort, jobOf, lapse, listen, live,
  lostAt, merge, place, rename, tombstoned, world,
} from "./job-merge-kit.mjs";
import { beforeWrite, counted, cutAt } from "./job-steps.mjs";
import { MORNING } from "./schedule-fixture.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "pat.other@example.com";
const NEW = "pat.new@example.com";
const ADDRESSES = [FROM, INTO, OTHER, NEW];
const GIFT_ENV = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };
const unreached = async () => {
  throw new TypeError("fetch failed");
};
const renamePath = (from) => `job/rename/${addressHash(from)}`;
const mergePath = (from) => `job/merge/${addressHash(from)}`;

// The matrix's words (criterion 27), and the busy words of a job
// running (bin/jobs.mjs).
const RUNNING = (address, kind) => `${address} is part of a ${kind} that` +
  " is still running. Finish it first: bin/nff jobs stuck lists it." +
  " Nothing changed.";
const TAKEN = (address) => `${address} already has an account. Nothing ` +
  "changed.";
const MOVING = (address) => `The credit of ${address} is moving to ` +
  "another address. Finish that move first. Nothing changed.";
const BUSY = /^Running elsewhere until \S+\. Try again after that\.$/;
// The words a farm command gets at the merge's closed source in the
// window `win` (the merge's "Where it lives"): a run cut by a lost
// answer still holds its claim, so the busy words with its time, and
// one cut by a throw let its claim go, so the stopped words, no time.
const STOPPED = "This merge stopped partway and waits for the next jobs " +
  "run. Nothing changed. To finish it now, run bin/nff jobs resume " +
  `merge ${addressHash(FROM)}.`;
const heldWords = (said, win, message) => {
  if (win.mode === "lose") assert.match(String(said), BUSY, message);
  else assert.equal(said, STOPPED, message);
};
// The rename's busy words for a farm command naming its old address
// (the rename's criterion 27).
const RENAME_BUSY = "This rename is busy in another run. Nothing changed." +
  " Run it again in a minute.";

// What a run gave: null, or the words it threw.
const thrown = (run) => Promise.resolve().then(run)
  .then(() => null, (error) => error.message);

// The farm's moves, on the stores given.
const farmRename = (w, from, to, stores = w.stores) => renameCustomer(stores,
  from, to, { apply: true, by: BY, env: ENV, now: LATER, mail: w.box.mail,
    fetchImpl: unreached, clock: () => LATER });
const farmMerge = (w, from, into, stores = w.stores) => merge(w,
  { stores, from, into });

// The jobs run, on the test's clock, once every claim has lapsed and
// every record is past the sweep's hold (a rename's `recallAfter`, 10
// minutes): twice, so a job one run frees is the next run's.
const AGED = 30 * 60_000;
const jobsFinish = async (w) => {
  for (let i = 0; i < 2; i++) {
    for (const key of [...w.stores.jobs.data.keys()]) {
      if (key.startsWith("job/")) await lapse(w, AGED, key);
    }
    await runJobs(w.stores, { now: LATER, realNow: LATER, env: ENV,
      mail: w.box.mail }).catch(() => null);
  }
};

// Each address's balances of each kind. -> { [kind]: total }
const totals = async (w) => {
  const sum = {};

  for (const kind of [CREDIT, GIFT_CARD]) {
    sum[kind] = 0;
    for (const a of ADDRESSES) sum[kind] += await balanceOf(w, a, kind);
  }

  return sum;
};

// The probes' end state: every move's job ended (unless `parkedOk`
// lets a loser stay parked `move-refused`), every dollar held by an
// address with an account and none by one without, no ledger frozen,
// and no order naming a freed address.
const settledWell = async (w, total, where, { parkedOk = false } = {}) => {
  for (const [key, record] of w.stores.jobs.data) {
    if (!key.startsWith("job/")) continue;

    const parked = record?.parked?.reason === "move-refused" && !record.end;

    assert.ok(record?.end || (parkedOk && parked),
      `${where}: ${key} ended (${JSON.stringify(record?.parked ?? null)})`);
  }
  for (const kind of [CREDIT, GIFT_CARD]) {
    let held = 0;
    let stranded = 0;

    for (const a of ADDRESSES) {
      const balance = await balanceOf(w, a, kind);

      if (await getCustomer(w.stores, a)) held += balance;
      else stranded += balance;
    }
    assert.deepEqual([held, stranded], [total[kind], 0],
      `${where}: every ${kind} dollar at one address with an account`);
  }
  for (const a of ADDRESSES) {
    const ledger = await getLedger(w.stores, a);

    assert.deepEqual([ledger.movingTo ?? null, ledger.movingFrom ?? null,
      ledger.closing ?? null], [null, null, null],
    `${where}: ${a}'s ledger not frozen`);
  }
  for (const id of w.ids) {
    const order = await getOrder(w.stores, id);

    assert.ok(await getCustomer(w.stores, order.customer.email),
      `${where}: order ${id} names an address with an account`);
  }
};

// A world with OTHER's account beside the two, and an order paid at
// the source.
const busyWorld = async () => {
  const w = await world();

  await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });
  await place(w);

  return w;
};

// The live moves of the matrix's rows, each cut at `copy`, after its
// freeze.
const LIVE = {
  "merge from": { address: FROM, kind: "merge", path: PATH,
    run: (w) => cutShort(w, { step: "copy", mode: "throw" }) },
  "merge into": { address: INTO, kind: "merge", path: PATH,
    run: (w) => cutShort(w, { step: "copy", mode: "throw" }) },
  "rename from": { address: FROM, kind: "rename", path: renamePath(FROM),
    run: (w) => rename(w, NEW, { stores: cutAt(w.stores, renamePath(FROM),
      "copy", "throw") }).catch(() => null) },
  "rename to": { address: NEW, kind: "rename", path: renamePath(FROM),
    run: (w) => rename(w, NEW, { stores: cutAt(w.stores, renamePath(FROM),
      "copy", "throw") }).catch(() => null) },
};

// The new move of a column, naming `x`, the live move's address.
const NEW_MOVE = {
  "rename from": (w, x) => farmRename(w, x, "pat.fresh@example.com"),
  "rename to": (w, x) => farmRename(w, OTHER, x),
  "merge from": (w, x) => farmMerge(w, x, x === INTO ? OTHER : INTO),
  "merge into": (w, x) => farmMerge(w, OTHER, x),
};

// The cells where a merge is the live move or the new one, but the
// deletion's, each with the words its new move is refused with.
// A rename from a live merge's source, cut by a throw, gets the merge's
// stopped words (criterion 34), not the matrix's "running".
const CELLS = [
  ["merge from", "rename from", STOPPED],
  ["merge from", "rename to", TAKEN(FROM)],
  ["merge from", "merge into", MOVING(FROM)],
  ["merge into", "rename from", RUNNING(INTO, "merge")],
  ["merge into", "rename to", TAKEN(INTO)],
  ["merge into", "merge from", RUNNING(INTO, "merge")],
  ["merge into", "merge into", RUNNING(INTO, "merge")],
  ["rename from", "merge from", RENAME_BUSY],
  ["rename from", "merge into", MOVING(FROM)],
  ["rename to", "merge from", RUNNING(NEW, "rename")],
  ["rename to", "merge into", RUNNING(NEW, "rename")],
];
const NOT_HERE = "a deletion is not a job in this tree: its `land` and" +
  " `close` steps (Account deletion, step 2) are a later phase";
const DELETION_CELLS = ["merge from \\ delete", "merge into \\ delete",
  "deleting \\ merge from", "deleting \\ merge into"];

// The rename's steps, each cut by a throw and by a lost answer, but
// the last, as the merge's are.
const RENAME_STEPS = RENAME.steps.map((s) => s.name);
const RENAME_CUTS = RENAME_STEPS.slice(0, -1).flatMap((step) =>
  ["throw", "lose"].map((mode) => ({ step, mode,
    name: `rename cut at \`${step}\` (${mode})` })));
const renameCut = (w, { step, mode }) => rename(w, NEW, {
  stores: mode === "throw" ? cutAt(w.stores, renamePath(FROM), step, "throw")
    : lostAt(w.stores, (method, key, value) => key === renamePath(FROM)
      && Boolean(value?.steps?.[step]?.doneAt)),
}).catch(() => null);

// Whether `email` has a customer record in the world as it stands: a
// tombstone is none (base property 38).
const standing = (w, email) => {
  const value = w.stores.customers.data.get(`customer/${addressHash(email)}`);

  return value !== undefined && !tombstoned(value);
};

// Two moves sharing an address, for the race: each move's name, its
// record's path, its run, and whether it would win alone on the world
// as it stands (a merge's two accounts, a rename's old one and no new).
const PAIRS = {
  "merge A into B, merge C into B": [
    ["merge A into B", PATH, (w, s) => farmMerge(w, FROM, INTO, s),
      (w) => standing(w, FROM) && standing(w, INTO)],
    ["merge C into B", mergePath(OTHER), (w, s) => farmMerge(w, OTHER, INTO,
      s), (w) => standing(w, OTHER) && standing(w, INTO)],
  ],
  "merge A into B, merge B into C": [
    ["merge A into B", PATH, (w, s) => farmMerge(w, FROM, INTO, s),
      (w) => standing(w, FROM) && standing(w, INTO)],
    ["merge B into C", mergePath(INTO), (w, s) => farmMerge(w, INTO, OTHER,
      s), (w) => standing(w, INTO) && standing(w, OTHER)],
  ],
  "merge A into B, rename A to D": [
    ["merge A into B", PATH, (w, s) => farmMerge(w, FROM, INTO, s),
      (w) => standing(w, FROM) && standing(w, INTO)],
    ["rename A to D", renamePath(FROM), (w, s) => farmRename(w, FROM, NEW,
      s), (w) => standing(w, FROM) && !standing(w, NEW)],
  ],
};

// `stores` with `seen` set at each read of the record at `path` until
// the first write to the record at `own`: whether it had ended then,
// and whether `wins(w)` held. -> { stores, box }
const watchedFor = (w, { path, own, wins }) => {
  const box = { seen: null, wrote: false };
  const { jobs } = w.stores;
  const note = (key) => {
    if (box.wrote || key !== path) return;
    box.seen = { ended: Boolean(jobs.data.get(path)?.end), wins: wins(w) };
  };
  const reading = (method) => (key, ...rest) => {
    note(key);

    return jobs[method](key, ...rest);
  };

  return {
    box,
    stores: { ...w.stores, jobs: { ...jobs, get: reading("get"),
      getTagged: reading("getTagged"), ...Object.fromEntries(["set",
        "create", "swap"].map((method) => [method, (key, ...rest) => {
        box.wrote ||= key === own;

        return jobs[method](key, ...rest);
      }])) } },
  };
};

// A floor against vacuity: every cell, one per write the uncut first
// move makes (counted in the test), is a real race, the second move
// reading the first's record while it is live, but for a tail at the
// first's end, where the second's read comes after the first's last
// write. TAIL bounds that tail (the second's lag before its read, 1 to
// 5 cells in round 6), and RACED guards an empty loop. A build that
// turned cells into sequences would pass them with no race tested.
// (Round 6: this was a count per pair, which tracked the writes.)
const TAIL = 8;
const RACED = 10;

// What a cell was: a real race, a sequence, or neither (the second
// never read the first's record).
const kindOf = (seen) => {
  if (!seen) return "none";

  return seen.ended ? "sequence" : "race";
};

// The two moves' ends, as the case decides them: in a race, how many
// won, exactly one; in sequence, which won, the first and the second
// when it would win alone. -> [what was seen, what the case wants]
const wonAs = (seen, ends) => {
  const won = ends.map((status) => status === "done");

  return seen?.ended ? [won, [true, seen.wins]]
    : [won.filter(Boolean).length, 1];
};

// A ledger frozen by the ways criterion 27 lists, for the blocked acts:
// a job's freeze from it (`movingBy`) or into it, and a legacy freeze
// from before the job base (`movingTo` with no `movingBy`), which
// criterion 24 leaves to the landed behavior.
const MARKS = {
  movingTo: { movingTo: OTHER, movingBy: "merge",
    movingSince: LATER.toISOString() },
  movingFrom: { movingFrom: addressHash(OTHER) },
  legacy: { movingTo: OTHER, movingSince: LATER.toISOString() },
};

// The spend, claim and grant of criterion 27's last sentence at INTO,
// its ledger marked `mark`. -> each act's answer, and whether anything
// was written
const blockedActs = async (mark) => {
  const w = await world();

  await grantCredit(w.stores, INTO, { amount: BALANCE, now: NOW,
    from: { group: "vff", round: "2026-09-06", kind: "host" } });

  const issued = await issueCard(w.stores, {
    amount: 2_000, buyer: { name: "Bea Buyer", email: OTHER },
    recipient: { name: "Pat Example", email: INTO },
    message: "For you", deliverOn: null, origin: "farm", now: NOW,
  });
  const session = await createSession(w.stores, INTO, { now: NOW });
  const cookie = `nff_session=${session.id}`;

  await w.stores.customers.set(creditKey(INTO), {
    ...await getLedger(w.stores, INTO), ...MARKS[mark],
  });

  const ask = async (handler, path, body, env = ENV) => {
    const res = await handler(new Request(`https://x${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        "sec-fetch-site": "same-origin", cookie },
      body: JSON.stringify(body),
    }), { stores: w.stores, env, now: SOON, mail: w.box.mail,
      square: w.square, fetchImpl: unreached, sleep: async () => {} });

    return [res.status, await res.json().catch(() => null)];
  };
  const ledger = async () => JSON.stringify(await getLedger(w.stores,
    INTO));
  const before = await ledger();
  const answers = {
    spend: await ask(orders, "/api/orders", {
      idempotencyKey: `00000000-0000-4000-9500-00000000000${
        Object.keys(MARKS).indexOf(mark)}`,
      attempt: 1,
      customer: { firstName: "Pat", lastName: "Example", email: INTO,
        phone: "401-555-0100", contact: "call" },
      lines: [{ sku: SKU, qty: 1 }],
      fulfilment: { method: "onfarm", date: "2026-10-07",
        onfarm: { window: MORNING } },
      claimedTotal: PRICE - BALANCE,
      payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
      use: { credit: true, giftCard: false },
    }),
    claim: await ask(giftCards, "/api/gift-cards/redeem",
      { code: issued.code }, GIFT_ENV),
    grant: await thrown(() => grantCommand([INTO], {
      stores: w.stores, out: () => {},
      flags: { amount: "5", "reason-text": "A thank-you" },
    })),
  };

  return { w, answers, wrote: await ledger() !== before };
};

// --- Criterion 21's whole alert --------------------------------------

const KEY = addressHash(FROM);

// Every alert of `kind`, as mailed to the farm's developer, as stored
// in the jobs store and as logged (`lines`): no row, field or line
// gives `customers merge`, and each `jobs resume|drop merge` it gives
// takes the job's key.
const wholeAlert = (w, kind, lines) => {
  const mailed = w.box.sent.filter((m) => [m.to].flat().map(String)
    .includes(ENV.DEV_NOTIFICATIONS_EMAIL)
    && String(m.subject) === `Site alert: ${kind}`);
  const stored = [...w.stores.jobs.data]
    .filter(([key, value]) => key.startsWith("health/")
      && JSON.stringify(value).includes(kind))
    .map(([, value]) => value);
  const logged = lines.filter((line) => line.includes(kind));
  const keyed =
    /jobs (?:resume|drop) merge (&lt;key&gt;|<key>|[^\s`"\\,)<.&]+)/g;

  assert.ok(mailed.length > 0, `${kind}: an alert`);
  for (const seen of [...mailed, ...stored, ...logged]) {
    const all = typeof seen === "string" ? seen : JSON.stringify(seen);

    assert.doesNotMatch(all, /customers merge/,
      `${kind}: no \`customers merge\` in any row, field or line`);
    for (const [, key] of all.matchAll(keyed)) {
      assert.ok([KEY, "<key>", "&lt;key&gt;"].includes(key),
        `${kind}: ${key} is the job's key`);
    }
  }
};

// The source frozen by another move after `start` read it clear: the
// merge parks `move-refused`.
const parkedRefused = async (w) => {
  const customers = interleaved(w.stores.customers,
    (method, key) => key === creditKey(FROM), async () => {
      await w.stores.customers.set(creditKey(FROM), {
        ...await getLedger(w.stores, FROM), movingTo: OTHER,
        movingSince: LATER.toISOString(),
      });
    });

  await merge(w, { stores: { ...w.stores, customers } }).catch(() => null);
  assert.equal((await jobOf(w))?.parked?.reason, "move-refused",
    "set up: parked");
};

// A step that fails on every run until the base's tries park it.
const parkedTries = async (w) => {
  for (let i = 0; i < 8 && (await jobOf(w))?.parked?.reason !== "tries";
    i++) {
    await lapse(w, DEAD);
    await merge(w, { stores: cutAt(w.stores, PATH, "copy", "throw") })
      .catch(() => null);
  }
  assert.equal((await jobOf(w))?.parked?.reason, "tries", "set up: parked");
};

describe("the merge, round 2 of security's first look", () => {
  it("27. An address that is a party to a live move cannot become a party"
    + " to another: the matrix's words with nothing written, security's"
    + " two probes ending whole, the race won once, and `movingFrom`"
    + " blocking as `movingTo` does", SLOW, async (t) => {
    listen(t);

    for (const [role, col, words] of CELLS) {
      await t.test(`${role} \\ ${col}`, async () => {
        const w = await busyWorld();
        const row = LIVE[role];

        await row.run(w);
        assert.ok(live(await w.stores.jobs.get(row.path)),
          "set up: the live move");

        const before = snapshot(w.stores);

        assert.equal(await thrown(() => NEW_MOVE[col](w, row.address)),
          words);
        assert.equal(snapshot(w.stores), before, "nothing written");
      });
    }

    for (const mode of ["throw", "lose"]) {
      await t.test(`merge from \\ merge from, cut at \`copy\` (${mode})`,
        async () => {
          const w = await busyWorld();
          const win = { step: "copy", mode };

          await cutShort(w, win);

          const before = snapshot(w.stores);

          heldWords(await thrown(() => farmMerge(w, FROM, OTHER)), win,
            "another input answers in the job's words for the window");
          assert.equal(snapshot(w.stores), before, "nothing written");
          await lapse(w, DEAD);
          assert.equal(await thrown(() => farmMerge(w, FROM, INTO)), null,
            "the same input carries on");
          assert.equal((await jobOf(w))?.end?.status, "done", "and ends it");
        });
    }

    for (const cell of DELETION_CELLS) {
      await t.test(cell, { todo: NOT_HERE });
    }

    for (const win of WINDOWS) {
      await t.test(`m1: A into B ${win.name}, then B into C, then the jobs`
        + " finish", async () => {
        const w = await busyWorld();
        const total = await totals(w);

        await cutShort(w, win);
        await farmMerge(w, INTO, OTHER).catch(() => null);
        await jobsFinish(w);
        await settledWell(w, total, win.name);
      });
    }

    for (const win of RENAME_CUTS) {
      await t.test(`m2: OLD to NEW, ${win.name}, then NEW into OTHER, then`
        + " the jobs finish", async () => {
        const w = await busyWorld();
        const total = await totals(w);

        await renameCut(w, win);
        await farmMerge(w, NEW, OTHER).catch(() => null);
        await jobsFinish(w);
        await settledWell(w, total, win.name);
      });
    }

    for (const [pair, moves] of Object.entries(PAIRS)) {
      for (const [first, second] of [moves, [...moves].reverse()]) {
        await t.test(`the race: ${first[0]} begun, ${second[0]} started at`
          + " each of its writes", async () => {
          const probe = await busyWorld();
          const { stores, count } = counted(probe.stores);

          await first[2](probe, stores).catch(() => null);

          const kinds = [];

          for (let n = 1; n <= count.n; n++) {
            const w = await busyWorld();
            const total = await totals(w);
            const where = `${pair}, at write ${n} of ${count.n}`;
            const watched = watchedFor(w, { path: first[1], own: second[1],
              wins: second[3] });
            let racing = null;

            await first[2](w, beforeWrite(w.stores, n, () => {
              racing = second[2](w, watched.stores).catch(() => null);
            })).catch(() => null);
            await racing;
            await jobsFinish(w);

            const ends = [];

            for (const [, path] of [first, second]) {
              ends.push((await w.stores.jobs.get(path))?.end?.status ?? null);
            }

            const { seen } = watched.box;

            kinds.push(kindOf(seen));
            assert.deepEqual(...wonAs(seen, ends), `${where}, ${seen?.ended
              ? "in sequence" : "in a race"} (${JSON.stringify(ends)})`);
            await settledWell(w, total, where, { parkedOk: true });
          }

          const head = kinds.findIndex((kind) => kind !== "race");
          const races = head === -1 ? kinds.length : head;
          const ordered = `${first[0]} / ${second[0]}`;

          assert.equal(kinds[0], "race",
            "started at the first's earliest write, a race");
          assert.equal(kinds.slice(races).includes("race"), false,
            `${ordered}: the cells not raced are a tail (${kinds})`);
          assert.ok(races >= Math.max(kinds.length - TAIL, RACED),
            `${ordered}: ${races} races of ${kinds.length} writes`);
        });
      }
    }

    await t.test("a ledger marked `movingFrom` is blocked for a spend, claim"
      + " or grant exactly as one marked `movingTo` is", async () => {
      const to = await blockedActs("movingTo");
      const from = await blockedActs("movingFrom");

      assert.equal(to.wrote, false,
        "set up: `movingTo` leaves the ledger as it was");
      assert.equal(to.answers.grant === null, false,
        "set up: the grant is refused");
      assert.equal(to.answers.claim[0], 409,
        "set up: the claim is refused, as criterion 24 has a frozen ledger");
      assert.deepEqual(from.answers, to.answers);
      assert.equal(from.wrote, false, "the ledger as it was");
    });

    await t.test("24. a claim at a legacy freeze, `movingTo` with no"
      + " `movingBy`, keeps the landed behavior: granted at the address"
      + " the mark names", async () => {
      const legacy = await blockedActs("legacy");

      assert.deepEqual([legacy.answers.claim[0],
        legacy.answers.claim[1]?.status], [200, "added"],
      JSON.stringify(legacy.answers.claim));
      assert.equal(legacy.wrote, false, "the marked ledger as it was");
      assert.equal(worth((await getLedger(legacy.w.stores, OTHER)).entries,
        GIFT_CARD), 2_000, "the card's $20 at the address the mark names");
    });
  });

  it("21. Every alert of a merge gives commands that take the key alone: no"
    + " row, field or line of it, stored, mailed or logged, gives"
    + " `customers merge`", SLOW, async (t) => {
    const lines = listen(t);

    await t.test("move-refused", async () => {
      const w = await world();

      await parkedRefused(w);
      wholeAlert(w, "job.merge.move-refused", lines);
    });

    await t.test("tries", async () => {
      const w = await world();

      await parkedTries(w);
      wholeAlert(w, "job.merge.tries", lines);
    });
  });
});
