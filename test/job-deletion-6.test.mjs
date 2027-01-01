// Criteria tests for the deletion's part of the party lock and of
// `land` (docs/resumable-jobs.md, 2026-12-16): the merge's criteria 27
// and 31, Account deletion's step 1 and its criterion 22.
// - The lock of an address is `move-party/<hash>` in the jobs store,
//   holding the `path` and `createdAt` of the record that took it. A
//   holder is live while that record stands with no end mark.
// - Pat's deletion is the farm's `customers forget` (lib/forget.mjs);
//   the moves are the farm's `customers rename` and `customers merge`
//   (lib/admin.mjs), all with Square and Resend answering from their
//   recordings (test/job-deletion-moves.mjs).
// - "Nothing destroyed" is read from the stores and Square: no
//   customer deleted at Square, no card made, the ledger not closed,
//   and no step of the deletion's own begun.

import assert from "node:assert/strict";
import { test } from "node:test";

import { grantCommand } from "../bin/credit-grant.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  mergeCustomer, renameCustomer, setCustomer,
} from "../netlify/functions/lib/admin.mjs";
import { closingWords } from "../netlify/functions/lib/closed-address.mjs";
import {
  GIFT_CARD, creditBalance, getLedger,
} from "../netlify/functions/lib/credit.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { cardBalance, issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { setGroupHost } from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import {
  getCustomer, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { NO_SECRET, farm, jobsCli } from "./job-cardsend-kit.mjs";
import {
  BEA, HOUR, MINUTE, NOW, PAT, ROBIN, ask, askedThenRotated, asCustomer,
  closedNow, cutAt, codesTo, cutAfterEnd, cutWrite, faultyStoreOf, jobsAt,
  keyOf, later, moneyKept, paidAround, parkedOnTries, patOrder, pathOf,
  numberedWrites, recordOf, reissued, world,
} from "./job-deletion-kit.mjs";
import {
  AMOUNT, MOVES, MOVE_ENV, SAM, SAM_AMOUNT, deleteAt, inMoveWindows,
  nettedWorlds,
} from "./job-deletion-moves.mjs";
import { faultyStore, interleaved, snapshot } from "./job-kit.mjs";
import { cutAt as cutMoveAt } from "./job-steps.mjs";

const DAY_MS = 24 * HOUR;
const LOCKS = "move-party/";
const lockKey = (email) => `${LOCKS}${addressHash(email)}`;
const lockAt = (w, email = PAT.email) =>
  w.stores.jobs.data.get(lockKey(email)) ?? null;
const locksLeft = (w) => [...w.stores.jobs.data.keys()]
  .filter((key) => key.startsWith(LOCKS));
// The locks that name the record at `path`.
const locksOf = (w, path) => [...w.stores.jobs.data]
  .filter(([key, value]) => key.startsWith(LOCKS) && value?.path === path)
  .map(([key]) => key);

// The farm's deletion of `email` at `when`.
const forget = (w, email, when, stores = w.stores) => {
  w.time(when);

  return forgetCustomer(stores, email, {
    apply: true, by: "farmhand", runner: "cli", env: MOVE_ENV, now: when,
    mail: w.box.mail, fetchImpl: w.net.fetchImpl,
  });
};

// The move of `kind` asked at `when`.
const moveAt = (w, kind, when, stores = w.stores) => {
  w.time(when);

  return kind === "rename"
    ? renameCustomer(stores, PAT.email, ROBIN.email, {
      apply: true, by: "farmhand", runner: "cli", env: MOVE_ENV, now: when,
      mail: w.box.mail, fetchImpl: w.net.fetchImpl,
    })
    : mergeCustomer(stores, SAM.email, PAT.email, {
      apply: true, by: "farmhand", env: MOVE_ENV, now: when,
      mail: w.box.mail, fetchImpl: w.net.fetchImpl,
    });
};

// The jobs at `when`.
const jobsRun = (w, when) => {
  w.time(when);

  return runJobs(w.stores, {
    now: when, realNow: when, env: MOVE_ENV, mail: w.box.mail,
    fetchImpl: w.net.fetchImpl,
  });
};

// The jobs over a day, until no record of `paths` is live.
const settle = async (w, paths) => {
  for (const hours of [1, 2, 3, 5, 8, 13, 21]) {
    if (paths.every((p) => !w.stores.jobs.data.get(p)
      || w.stores.jobs.data.get(p).end)) {
      return;
    }
    await jobsRun(w, later(hours * HOUR + MINUTE));
  }
};

// The jobs store watched for a live holder's lock taken over: before
// each write to a lock, its holder; after, a holder with another path
// or `createdAt` while the first stood live. -> [where it happened]
const watchLocks = (w) => {
  const jobs = w.stores.jobs;
  const taken = [];
  const live = (holder) => {
    const record = holder && jobs.data.get(holder.path);

    return Boolean(record && !record.end
      && record.createdAt === holder.createdAt);
  };
  const write = (method) => async (key, ...rest) => {
    if (!String(key).startsWith(LOCKS)) return jobs[method](key, ...rest);

    const was = jobs.data.get(key) ?? null;
    const held = live(was);
    const answer = await jobs[method](key, ...rest);
    const now = jobs.data.get(key) ?? null;

    if (held && now && (now.path !== was.path
      || now.createdAt !== was.createdAt)) {
      taken.push(`${was.path} by ${now.path}`);
    }

    return answer;
  };

  w.stores.jobs = {
    ...jobs, ...Object.fromEntries(["set", "create", "swap", "delete"]
      .map((method) => [method, write(method)])),
  };

  return taken;
};

// Every dollar of the worlds' gift card money, wherever it stands: on
// the deletion's new cards or on a ledger.
const moneyNow = async (w) => {
  const cards = (await reissued(w.stores))
    .reduce((sum, card) => sum + cardBalance(card), 0);
  const held = await Promise.all([PAT.email, ROBIN.email, SAM.email]
    .map((email) => creditBalance(w.stores, email, later(30 * HOUR),
      GIFT_CARD)));

  return cards + held.reduce((sum, amount) => sum + amount, 0);
};

// How many writes to the jobs store a clean run of `run(w, stores)`
// makes.
const jobsWritesOf = async (make, run) => {
  const w = await make();
  let n = 0;
  const stores = { ...w.stores, jobs: faultyStore(w.stores.jobs, () => {
    n += 1;

    return null;
  }) };

  await run(w, stores).catch(() => null);

  return n;
};

test("27 (the merge's), the party lock: a deletion and a move racing " +
  "for one address hold it one at a time, whatever their clocks, and " +
  "leave no lock behind.", async (t) => {
  for (const kind of ["rename", "merge"]) {
    const deletion = pathOf();
    const runs = {
      deletion: (w, stores, when) => forget(w, PAT.email, when, stores),
      move: (w, stores, when) => moveAt(w, kind, when, stores),
    };

    for (const [first, second] of [["move", "deletion"],
      ["deletion", "move"]]) {
      await t.test(`a ${kind}, the ${second} asked inside the ${first}`,
        async (s) => {
          quiet(s);

          const make = nettedWorlds(s);
          const writes = await jobsWritesOf(() => make(s, kind),
            (w, stores) => runs[first](w, stores, NOW));

          assert.ok(writes > 0, "the first run writes");
          for (let at = 1; at <= writes; at += 1) {
            for (const skew of [-5 * MINUTE, 5 * MINUTE]) {
              const where = `at its jobs write ${at}, clock ${skew / MINUTE}m`;
              const w = await make(s, kind);
              const taken = watchLocks(w);
              const stores = { ...w.stores, jobs: interleaved(w.stores.jobs,
                (method, key, n) => n === at, async () => {
                  await runs[second](w, w.stores, later(skew))
                    .catch(() => null);
                  w.time(NOW);
                }) };

              await runs[first](w, stores, NOW).catch(() => null);
              await settle(w, [deletion, MOVES[kind].path]);
              assert.deepEqual(taken, [],
                `${where}: no live holder's lock taken over`);
              assert.ok(!recordOf(w.stores) || recordOf(w.stores).end,
                `${where}: the deletion ended`);
              assert.deepEqual(locksLeft(w), [], `${where}: no lock left`);
              assert.equal(await moneyNow(w), AMOUNT
                + (kind === "merge" ? SAM_AMOUNT : 0),
              `${where}: every dollar once`);
            }
          }
        });
    }
  }
});

test("27 (the merge's), the deletion's own lock: taken for its address, " +
  "held through every park, let go at every end, no `move-party/` " +
  "record left.", async (t) => {
  const held = (w, where) => assert.equal(lockAt(w)?.path, pathOf(),
    `${where}: the deletion holds its address`);
  const free = (w, where) => assert.deepEqual(locksLeft(w), [],
    `${where}: no lock left`);

  await t.test("parked `no-secret` at `start`: held", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await ask(w, { env: NO_SECRET });
    assert.equal(recordOf(w.stores)?.parked?.reason, "no-secret");
    held(w, "no-secret");
  });

  await t.test("parked `secret-changed`: held", async (s) => {
    quiet(s);

    const w = await askedThenRotated(s, AMOUNT);

    assert.equal(recordOf(w.stores)?.parked?.reason, "secret-changed");
    held(w, "secret-changed");
  });

  await t.test("parked `tries`: held", async (s) => {
    quiet(s);

    const w = await parkedOnTries(s, AMOUNT);

    assert.equal(recordOf(w.stores)?.parked?.reason, "tries");
    held(w, "tries");
  });

  await t.test("done: let go", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    assert.equal((await asCustomer(w)).ok, true, "deleted");
    assert.equal(recordOf(w.stores)?.end?.status, "done");
    free(w, "done");
  });

  await t.test("refused at `start` by a wait: no lock", async (s) => {
    quiet(s);

    const w = await world(s, {
      amount: AMOUNT, orders: [patOrder("NFF-2610-OPEN", { status: "paid" })],
    });

    assert.equal((await ask(w)).status, 409, "refused");
    free(w, "refused");
  });

  await t.test("the drop branch: let go", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });
    const paid = await paidAround(w, () => asCustomer(w,
      { stores: cutAt(w.stores, "cards", "throw") }));

    assert.equal(paid.status, 200, "the order recorded");
    await jobsAt(w, later(HOUR + MINUTE));
    assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");
    assert.ok(recordOf(w.stores)?.end, "ended");
    free(w, "the drop branch");
  });

  await t.test("ended `finished` (criterion 25): let go", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });
    // The ledger ends by a swap to a tombstone (criterion 30): that
    // swap lands, its answer lost, and the run is cut there.
    await asCustomer(w, {
      stores: cutAfterEnd(w.stores, `credit/${keyOf()}`),
    }).catch(() => null);
    await jobsAt(w, later(HOUR + MINUTE));
    assert.deepEqual([recordOf(w.stores)?.end?.status,
      recordOf(w.stores)?.end?.reason], ["ended", "finished"]);
    free(w, "finished");
  });

  await t.test("dropped by the farm while parked: let go", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await ask(w, { env: NO_SECRET });
    await jobsCli(w, "drop", ["deletion", keyOf()], { when: later(HOUR) });
    assert.ok(!recordOf(w.stores) || recordOf(w.stores).end, "dropped");
    free(w, "dropped");
  });

  await t.test("resumed past a `no-secret` park and ended by a wait: let " +
    "go", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await ask(w, { env: NO_SECRET });
    await saveOrder(w.stores, patOrder("NFF-2610-OPEN", { status: "paid" }),
      later(30 * MINUTE));
    await jobsCli(w, "resume", ["deletion", keyOf()], { when: later(HOUR) });
    assert.ok(recordOf(w.stores)?.end, "ended");
    assert.ok(await getCustomer(w.stores, PAT.email), "the account kept");
    free(w, "ended by a wait");
  });

  await t.test("a lock a finished job left: taken over, then let go",
    async (s) => {
      quiet(s);

      const w = await world(s, { amount: AMOUNT });

      // A lock whose record is gone: the stale holder of criterion 27.
      await w.stores.jobs.set(lockKey(PAT.email), {
        path: `job/rename/${keyOf()}`, createdAt: later(-DAY_MS)
          .toISOString(), job: "rename", role: "from",
      });
      assert.equal((await asCustomer(w)).ok, true, "deleted");
      free(w, "after a stale lock");
    });
});

// A move of `kind` cut past its freeze (the freeze's done mark
// refused), so its lock is held and only landing ends it.
const frozenMove = async (make, s, kind) => {
  const w = await make(s, kind);

  w.time(NOW);
  await MOVES[kind].run(w, cutMoveAt(w.stores, MOVES[kind].path, "freeze",
    "throw")).catch(() => null);
  assert.ok(w.stores.jobs.data.get(MOVES[kind].path)
    && !w.stores.jobs.data.get(MOVES[kind].path).end, "the move live");

  return w;
};

// `stores` with the deletion of `email` stopped as `land` is done: the
// first write to its record that begins `square-profiles`, refused.
const afterLand = (stores, email) => faultyStoreOf(stores, "jobs",
  (method, key, value) => key === pathOf(email)
    && Boolean(value?.steps?.["square-profiles"]));

// Nothing of the deletion of `email` destroyed: no Square customer
// deleted, no card made, its ledger open, no step but `land` begun.
const nothingDestroyed = async (w, email, where) => {
  const steps = Object.entries(recordOf(w.stores, email)?.steps || {})
    .filter(([, m]) => m?.startedAt || m?.doneAt).map(([name]) => name);

  assert.deepEqual(w.net.square.filter((r) => r.startsWith("DELETE")), [],
    `${where}: no Square customer deleted`);
  assert.deepEqual(await reissued(w.stores), [], `${where}: no card made`);
  assert.equal((await getLedger(w.stores, email))?.closing, undefined,
    `${where}: the ledger open`);
  assert.deepEqual(steps, ["land"], `${where}: only \`land\` begun`);
};

// The address each move keeps the account at.
const into = { rename: ROBIN.email, merge: PAT.email };

test("Account deletion, step 1: `land` lands every live move at the " +
  "address, ends one its `recall` ends, and is done only when no move " +
  "there is live and the deletion holds `move-party/<hash>`.",
async (t) => {
  await t.test("a move's lock met at `start`: the move landed, then the " +
    "lock the deletion's", async (s) => {
    quiet(s);

    for (const kind of ["rename", "merge"]) {
      const w = await frozenMove(nettedWorlds(s), s, kind);
      const named = into[kind];

      await forget(w, named, later(MINUTE), afterLand(w.stores, named))
        .catch(() => null);
      assert.ok(w.stores.jobs.data.get(MOVES[kind].path)?.end,
        `${kind}: landed`);
      assert.equal(lockAt(w, named)?.path, pathOf(named),
        `${kind}: the deletion's lock`);
      assert.deepEqual(locksOf(w, MOVES[kind].path), [],
        `${kind}: the move's locks gone`);
      await nothingDestroyed(w, named, kind);
    }
  });

  await t.test("a move asked while the deletion holds the lock: refused " +
    "`closing`, the lock still the deletion's", async (s) => {
    quiet(s);

    const make = nettedWorlds(s);

    for (const kind of ["rename", "merge"]) {
      const w = await make(s, kind, { amount: AMOUNT });

      await ask(w, { env: NO_SECRET });
      assert.equal(recordOf(w.stores)?.parked?.reason, "no-secret");

      const said = await moveAt(w, kind, later(MINUTE)).then(
        (value) => value?.error?.message ?? value?.message ?? null,
        (error) => error.message);

      assert.equal(said, closingWords(PAT.email), `${kind}: refused`);
      assert.equal(lockAt(w)?.path, pathOf(), `${kind}: the deletion's lock`);
      assert.deepEqual(locksOf(w, MOVES[kind].path), [],
        `${kind}: no lock of the move`);
    }
  });

  // A move whose `recall` answers `{ end: "finished" }`: its record live,
  // its `drop-record` started, the address it moves from with no
  // record and the one it moves to with one (the rename's and the
  // merge's `recall`).
  const CASES = [
    { kind: "rename", named: PAT.email, what: "the old address",
      follows: true },
    { kind: "rename", named: ROBIN.email, what: "the new address" },
    { kind: "merge", named: SAM.email, what: "the source" },
    { kind: "merge", named: PAT.email, what: "the target" },
  ];
  for (const c of CASES) {
    await t.test(`a ${c.kind} its \`recall\` ends, naming ${c.what}: ` +
      `ended, its lock gone, ${c.follows ? "the deletion followed to the " +
        "new address" : "the deletion's held, nothing destroyed"}`,
    async (s) => {
      quiet(s);

      const move = MOVES[c.kind];

      await inMoveWindows(s, c.kind, async (w, where) => {
        await forget(w, c.named, later(MINUTE), afterLand(w.stores,
          c.named)).catch(() => null);

        const end = w.stores.jobs.data.get(move.path)?.end;

        assert.deepEqual([end?.status, end?.reason], ["ended", "finished"],
          `${where}: ended as its recall says`);
        assert.deepEqual(locksOf(w, move.path), [],
          `${where}: its lock gone`);
        if (c.follows) {
          // The account taken away: the deletion follows it
          // (criterion 29).
          const first = recordOf(w.stores, c.named)?.end;

          assert.deepEqual([first?.status, first?.reason],
            ["ended", "moved"], `${where}: this deletion ended \`moved\``);
          assert.equal(recordOf(w.stores, ROBIN.email)?.terms?.by,
            "farm", `${where}: the new address's deletion, by the farm`);
        } else {
          assert.equal(lockAt(w, c.named)?.path, pathOf(c.named),
            `${where}: the deletion holds the address`);
          await nothingDestroyed(w, c.named, where);
        }
      }, {
        make: nettedWorlds(s),
        // Only a cut its `recall` ends is this case.
        window: async (w, _move, record) => Boolean(
          record.steps?.["drop-record"]?.startedAt
          && !(await getCustomer(w.stores, move.from))
          && await getCustomer(w.stores, into[c.kind])),
        what: `some cut leaves the ${c.kind} for its recall`,
      });
    });
  }

  // A dead move whose `start` never saved, at each cut that leaves it
  // so, and the deletion of each address it names. The address named,
  // the money there, and the other account and its money (none for a
  // rename's new address, where no account stands).
  const UNSTARTED = [
    { kind: "rename", named: PAT.email, amount: AMOUNT, other: ROBIN.email,
      otherAmount: null },
    { kind: "rename", named: ROBIN.email, amount: 0, other: PAT.email,
      otherAmount: AMOUNT },
    { kind: "merge", named: SAM.email, amount: SAM_AMOUNT, other: PAT.email,
      otherAmount: AMOUNT },
    { kind: "merge", named: PAT.email, amount: AMOUNT, other: SAM.email,
      otherAmount: SAM_AMOUNT },
  ];

  for (const c of UNSTARTED) {
    await t.test(`a ${c.kind} whose \`start\` never saved, naming ` +
      `${c.named === MOVES[c.kind].from ? "the address it moves from"
        : "the address it moves to"}: ended \`unstarted\`, never landed, ` +
      "its locks taken", (s) => {
      quiet(s);

      return inMoveWindows(s, c.kind, async (w, base) => {
        const where = `naming ${maskEmail(c.named)}, ${base}`;
        const path = MOVES[c.kind].path;
        const { ended } = await deleteAt(w, c.named);
        const end = w.stores.jobs.data.get(path)?.end;

        assert.deepEqual([end?.status, end?.reason], ["ended", "unstarted"],
          `${where}: the move ended \`unstarted\``);
        assert.deepEqual(locksOf(w, path), [], `${where}: its locks gone`);
        assert.ok(ended, `${where}: the deletion ended`);
        assert.equal(recordOf(w.stores, c.named)?.end?.status, "done",
          `${where}: done`);
        assert.equal(await getCustomer(w.stores, c.named), null,
          `${where}: no account at the address named`);
        w.amount = c.amount;
        await moneyKept(w, where, { codes: codesTo(w, c.named) });
        if (c.otherAmount === null) {
          assert.equal(await getCustomer(w.stores, c.other), null,
            `${where}: nothing moved to the other address`);
        } else {
          assert.ok(await getCustomer(w.stores, c.other),
            `${where}: the other account stands`);
          assert.equal(await creditBalance(w.stores, c.other,
            later(9 * HOUR), GIFT_CARD), c.otherAmount,
          `${where}: its own money, nothing moved`);
        }
      }, { window: "unstarted", make: nettedWorlds(s) });
    });
  }
});

test("22, while `land` runs a move: the address closed to every other " +
  "writer, in the deletion's words, and the move `land` runs never " +
  "refused.", async (t) => {
  quiet(t);

  const make = nettedWorlds(t);
  const rename = MOVES.rename;
  // The writes of Pat's deletion from `start`'s answer to `land`'s
  // done mark, with the rename frozen.
  const marks = [];
  const logged = await frozenMove(make, t, "rename");
  const stores = numberedWrites(logged.stores,
    (n, key, value) => marks.push({ n, key, value }));

  await forget(logged, PAT.email, later(MINUTE), stores).catch(() => null);

  const begun = marks.find((m) => m.key === pathOf()
    && (m.value?.state ?? null) !== null)?.n ?? 0;
  const landed = marks.find((m) => m.key === pathOf()
    && m.value?.steps?.land?.doneAt)?.n ?? 0;
  let windows = 0;

  assert.ok(begun > 0 && landed > begun, "`start` passes, then `land`");
  for (let at = begun + 1; at <= landed; at += 1) {
    const where = `deletion cut at write ${at}`;
    const w = await frozenMove(make, t, "rename");

    await saveCustomer(w.stores, { email: BEA.email, name: BEA.name });

    const { card } = await issueCard(w.stores, { amount: 2_000, now: NOW });

    await forget(w, PAT.email, later(MINUTE), cutWrite(w.stores, at,
      "throw")).catch(() => null);
    assert.ok(closedNow(w), `${where}: closed`);
    windows += 1;

    const when = later(2 * MINUTE);
    const { jobs, ...domain } = w.stores;
    const before = snapshot(domain);
    const closing = closingWords(PAT.email);
    const words = (promise) => promise.then(
      (value) => value?.error?.message ?? value?.message ?? null,
      (error) => error.message);
    const writers = {
      "credit grant": () => words(grantCommand([PAT.email], {
        stores: w.stores, out: () => {},
        flags: { amount: "5", "reason-text": "A thank you" },
      })),
      "customers set": () => words(setCustomer(w.stores, PAT.email,
        { phone: "401-555-0199" })),
      "groups set vff host=": () => words(setGroupHost(w.stores, "vff",
        PAT.email, { now: when })),
      "a merge into it": () => words(mergeCustomer(w.stores, BEA.email,
        PAT.email, { apply: true, by: "farmhand", env: MOVE_ENV, now: when,
          mail: w.box.mail, fetchImpl: w.net.fetchImpl })),
      "a rename from it": () => words(renameCustomer(w.stores, PAT.email,
        "third.address@example.com", { apply: true, by: "farmhand",
          runner: "cli", env: MOVE_ENV, now: when, mail: w.box.mail,
          fetchImpl: w.net.fetchImpl })),
      "giftcards claim": async () => {
        const said = await farm(w, "claim", [card.number], {
          flags: { to: PAT.email }, when, envOf: MOVE_ENV,
        });

        return said.text.includes(closing) ? closing : said.text;
      },
    };

    for (const [name, run] of Object.entries(writers)) {
      assert.equal(await run(), closing, `${where}: ${name}`);
    }
    assert.equal(snapshot(domain), before, `${where}: nothing changed`);
    assert.ok(jobs, "the jobs store holds the base's own records");

    let moveEnd = w.stores.jobs.data.get(rename.path)?.end ?? null;

    for (const hours of [1, 2, 3, 5]) {
      if (moveEnd) break;
      await jobsRun(w, later(hours * HOUR + MINUTE));
      moveEnd = w.stores.jobs.data.get(rename.path)?.end ?? null;
    }
    assert.ok(moveEnd, `${where}: the rename ended`);
    assert.notEqual(moveEnd.status, "refused",
      `${where}: the rename never refused`);
  }
  assert.ok(windows > 0, "some cut stops `land` while it runs");
});
