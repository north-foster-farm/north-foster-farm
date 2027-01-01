// Criteria tests for the merge on the job base (docs/resumable-jobs.md,
// "Merge", phase 4), rounds 3 and 4: the party lock of criterion 27,
// which the rename takes as the merge does, criterion 32 (a merge past
// the start of `freeze` is never dropped), 33 (one whose source record
// vanishes finishes) and 34 (the farm's three answers by its own
// clock). Criteria 1 to 29 are test/job-merge.test.mjs to -7.
//
// Written from the document by an agent that does not build it. The
// world is test/job-merge-kit.mjs. Seams beyond the document's words
// and those files':
// - Two starts at once are the farm's two commands, `customers merge`
//   and `customers rename` (lib/admin.mjs `mergeCustomer` and
//   `renameCustomer`), launched together so both read ahead before
//   either writes, each on stores whose every write waits its turn.
//   A schedule grants one write at a time, to the move it names while
//   that move is still in its `start`, and a move is past its `start`
//   once its record is written with a `state`. The writes left go
//   first move first.
// - The farm's clock is a move's `now` and `clock`, the first move's
//   ahead of or behind the second's.
// - A lock is the jobs store's `move-party/<hash>`; it names its holder
//   by the holder's path, in a field the document leaves to the build.
// - A move past its `start` and gone is one whose run died once that
//   record was written: the write lands, its answer is lost and every
//   later write dies (the kit's `lostAt`).
// - The source removed outside the merge is its customer record
//   deleted from the store while the merge is cut short.
// - A notice reaches the farm as an alert does (`Site alert: <kind>`),
//   and `jobs drop` prints through its `out`.
// - `customers show` and `customers set` are given the command's clock
//   as `now` and `clock`, as the moves are.
// - The merge's `customer.merged` record is the orders store's
//   `merge-log/<hash>/<createdAt>`, as in -5.
// - Resend and Square are configured and unreachable where a test
//   reads their outcome, the network faked for the whole test.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { jobsCommand } from "../bin/jobs.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  removeCustomer, renameCustomer, setCustomer, showCustomer,
} from "../netlify/functions/lib/admin.mjs";
import { creditKey, getLedger } from "../netlify/functions/lib/credit.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { removeImported } from "../netlify/functions/lib/news.mjs";
import { addPerk } from "../netlify/functions/lib/perks.mjs";
import {
  customerKey, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { faultyStore, interleaved, snapshot } from "./job-kit.mjs";
import {
  BALANCE, BY, DEAD, ENV, FROM, GIFT_CARD, GROUP, INTO, LATER, PATH, SOON,
  STEPS, WINDOWS, balanceOf, cutShort, endedAt, endsRecordOf, jobOf, lapse,
  listen, lostAt, merge, merged, world,
} from "./job-merge-kit.mjs";
import { realCommands } from "./job-rename-kit.mjs";
import { cutAt } from "./job-steps.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "sam.other@example.com";
const NEWA = "pat.new@example.com";
const NEXT = "pat.next@example.com";
const KEY = addressHash(FROM);
const WRITES = ["set", "create", "swap", "delete"];
const LABEL = { [FROM]: "A", [INTO]: "B", [OTHER]: "C", [NEWA]: "D",
  [NEXT]: "E" };

// The matrix's words (criterion 27) for the farm.
const running = (email) => `${email} is part of a merge that is still `
  + "running. Finish it first: bin/nff jobs stuck lists it. Nothing "
  + "changed.";
const moving = (email) => `The credit of ${email} is moving to another `
  + "address. Finish that move first. Nothing changed.";
const RENAME_BUSY = "This rename is busy in another run. Nothing changed. "
  + "Run it again in a minute.";
const taken = (email) => `${email} already has an account. Nothing `
  + "changed.";
// The first of criterion 34's three answers, under a live claim.
const busy = (until) => `Running elsewhere until ${until}. Try again after`
  + " that.";
// A move refused at a merge's source while the merge is live: the busy
// words with the merge's own lease (criterion 34).
const busyAtSource = async (w) => busy((await jobOf(w))?.claim?.until);

const unreached = async () => {
  throw new TypeError("fetch failed");
};

// --- The moves --------------------------------------------------------

const mergeOf = (from, into) => ({
  name: `merge ${LABEL[from]} into ${LABEL[into]}`,
  path: `job/merge/${addressHash(from)}`, parties: [from, into],
  run: (w, stores, now = LATER) => merge(w, { stores, now, from, into }),
});
const renameOf = (from, to) => ({
  name: `rename ${LABEL[from]} to ${LABEL[to]}`,
  path: `job/rename/${addressHash(from)}`, parties: [from, to],
  run: (w, stores, now = LATER) => renameCustomer(stores, from, to, {
    apply: true, by: BY, env: ENV, now, clock: () => now,
    fetchImpl: unreached, mail: w.box.mail }),
});

// Two moves sharing an address, each with the words it is refused in
// when the other holds it: the matrix's cell, the other's role in its
// row and the refused move's in its column.
const PAIRS = [
  { x: mergeOf(FROM, INTO), y: mergeOf(OTHER, INTO),
    xLoses: running(INTO), yLoses: running(INTO) },
  { x: mergeOf(FROM, INTO), y: mergeOf(INTO, OTHER),
    xLoses: moving(INTO), yLoses: running(INTO) },
  { x: mergeOf(FROM, INTO), y: renameOf(FROM, NEWA),
    xLoses: RENAME_BUSY, yLoses: busyAtSource },
  { x: mergeOf(FROM, INTO), y: renameOf(INTO, NEWA),
    xLoses: moving(INTO), yLoses: running(INTO) },
  { x: renameOf(FROM, NEWA), y: renameOf(OTHER, NEWA),
    xLoses: taken(NEWA), yLoses: taken(NEWA) },
];

const withOther = async () => {
  const w = await world();

  await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });

  return w;
};

// --- The locks --------------------------------------------------------

const lockKey = (email) => `move-party/${addressHash(email)}`;
const lockOf = (w, email) => w.stores.jobs.data.get(lockKey(email)) ?? null;
const holds = (lock, path) => JSON.stringify(lock ?? null).includes(path);
// The keys of every lock that names `path`.
const locksOf = (w, path) => [...w.stores.jobs.data]
  .filter(([key, lock]) => key.startsWith("move-party/")
    && holds(lock, path))
  .map(([key]) => key);
// Every store but the jobs', as text.
const pastJobs = (w) => snapshot(Object.fromEntries(Object.entries(w.stores)
  .filter(([name]) => name !== "jobs")));
const liveAt = async (w, path) => {
  const record = await w.stores.jobs.get(path);

  return Boolean(record && !record.end);
};

// --- Two starts at once ----------------------------------------------

// `store` with each write held until its mover's turn, and the mover
// marked past its `start` once its record is written with a state.
const gated = (store, mover) => ({
  ...store,
  ...Object.fromEntries(WRITES.map((method) => [method,
    async (key, value, ...rest) => {
      if (!mover.free) await new Promise((go) => { mover.waiting = go; });

      const answer = await store[method](key, value, ...rest);

      mover.started ||= key === mover.path && Boolean(value?.state);

      return answer;
    }])),
});
const gatedStores = (stores, mover) => Object.fromEntries(Object.entries(
  stores).map(([name, store]) => [name,
  typeof store?.get === "function" ? gated(store, mover) : store]));

const tick = () => new Promise((go) => { setImmediate(go); });
const ready = (m) => m.done || Boolean(m.waiting);
const quiet = async (movers) => {
  for (let i = 0; i < 10_000 && !movers.every(ready); i += 1) await tick();
};
const canGo = (m) => !m.done && !m.started && Boolean(m.waiting);
const grant = (m) => {
  const go = m.waiting;

  m.waiting = null;
  go();
};

// One write granted: to `movers[pick]` when it can go, else the other.
// -> whether one went
const turn = async (movers, pick) => {
  await quiet(movers);

  const next = [movers[pick], movers[1 - pick]].find(canGo);

  if (next) grant(next);

  return Boolean(next);
};

// Both moves launched, the first `skew` ms ahead, and their writes
// granted by `picks` until both are past their `start` or refused.
// -> the two movers, each with `said` (null or the words it threw) once
// done
const race = async (w, { x, y }, { skew, picks }) => {
  const at = [new Date(LATER.getTime() + skew), LATER];
  const movers = [x, y].map((move, i) => {
    const m = { move, path: move.path, waiting: null, done: false,
      started: false, free: false };

    m.ran = move.run(w, gatedStores(w.stores, m), at[i])
      .then(() => null, (error) => error.message)
      .then((said) => Object.assign(m, { said, done: true }));

    return m;
  });

  for (const pick of picks) {
    if (!await turn(movers, pick)) break;
  }

  let going = true;

  while (going) going = await turn(movers, 0);

  return movers;
};

const release = async (movers) => {
  for (const m of movers) {
    m.free = true;
    if (m.waiting) grant(m);
  }
  await Promise.all(movers.map((m) => m.ran));
};

// Every order of four writes from each move, then the first move's
// whole `start` before the second's, and the second's before the first.
const SCHEDULES = [
  [],
  Array.from({ length: 24 }, () => 1),
  ...Array.from({ length: 256 }, (_, n) => [...n.toString(2)
    .padStart(8, "0")].map(Number))
    .filter((picks) => picks.filter(Boolean).length === 4),
];
const SKEWS = [50, -50];

// The race's outcome held to criterion 27. -> the winner's index
const heldTo27 = async (w, pair, movers, { before, label }) => {
  const won = movers.filter((m) => m.started);

  assert.equal(won.length, 1, `${label}: exactly one move passed its start`);

  const [winner] = won;
  const lost = movers.find((m) => m !== winner);
  const given = lost === movers[0] ? pair.xLoses : pair.yLoses;
  const words = typeof given === "function" ? await given(w) : given;

  assert.deepEqual([lost.done, lost.said], [true, words],
    `${label}: the other refused at its start in the matrix's words`);
  assert.equal(await liveAt(w, lost.path), false,
    `${label}: the refused move's record is not live`);
  assert.equal(pastJobs(w), before, `${label}: nothing written`);
  for (const email of winner.move.parties) {
    assert.ok(holds(lockOf(w, email), winner.path),
      `${label}: ${LABEL[email]} locked by ${winner.move.name}`);
  }
  assert.deepEqual(locksOf(w, lost.path), [],
    `${label}: the refused move holds no lock, both taken or neither`);

  return movers.indexOf(winner);
};

// One schedule of `pair` run on a fresh world. -> the winner's index
const raced = async (pair, { skew, picks }) => {
  const w = await withOther();
  const before = pastJobs(w);
  const movers = await race(w, pair, { skew, picks });
  const label = `${pair.x.name} / ${pair.y.name}, skew ${skew} ms, `
    + `schedule ${picks.join("") || "first-first"}`;

  try {
    return await heldTo27(w, pair, movers, { before, label });
  } finally {
    await release(movers);
  }
};

// --- A move past its start, and gone ---------------------------------

// `move` run until its record is written with a state, the run gone
// there. -> the words it was refused in, or null
const startOnly = (w, move) => move.run(w, lostAt(w.stores,
  (_method, key, value) => key === move.path && Boolean(value?.state)))
  .then(() => null, (error) => (/answer lost|the run is gone/
    .test(error.message) ? null : error.message));

// A move after `end` holds the address as a lock: started, its lock
// names it.
const takesOver = async (w, move) => {
  assert.equal(await startOnly(w, move), null, `${move.name} starts`);
  assert.ok(await liveAt(w, move.path), `${move.name} past its start`);
  for (const email of move.parties) {
    assert.ok(holds(lockOf(w, email), move.path),
      `${LABEL[email]} locked by ${move.name}`);
  }
};

const farm = (w) => ({ stores: w.stores, out: () => {}, by: BY,
  env: ENV, mail: w.box.mail, now: LATER, clock: () => LATER,
  confirm: async () => true });

// The merge cut once its record holds a state, before any step is done.
const cutAtStart = (w) => mergeOf(FROM, INTO).run(w, lostAt(w.stores,
  (_m, key, value) => key === PATH && Boolean(value?.state)))
  .catch(() => null);

// The source frozen by another move after `start` read it clear.
const parkedRefused = async (w) => {
  const customers = interleaved(w.stores.customers,
    (_method, key) => key === creditKey(FROM), async () => {
      await w.stores.customers.set(creditKey(FROM), {
        ...await getLedger(w.stores, FROM), movingTo: OTHER,
        movingSince: LATER.toISOString(),
      });
    });

  await merge(w, { stores: { ...w.stores, customers } }).catch(() => null);
};

// A step that fails on every run until the base's tries park it.
const parkedTries = async (w) => {
  for (let i = 0; i < 8 && (await jobOf(w))?.parked?.reason !== "tries";
    i++) {
    await lapse(w, DEAD);
    await merge(w, { stores: cutAt(w.stores, PATH, "copy", "throw") })
      .catch(() => null);
  }
};

// Resend and Square configured, each unreachable, so a step's outcome
// shows whether it had the source's whole address to try.
const LIVE_ENV = { ...ENV, SQUARE_ENV: "sandbox",
  SQUARE_ACCESS_TOKEN: "token", SQUARE_LOCATION_ID: "LOCATION_ID_1",
  RESEND_API_KEY: "key", RESEND_AUDIENCE_ID: "audience",
  SITE_CONTEXT: "production" };
const offline = (t) => t.mock.method(globalThis, "fetch", unreached);

// Whether a write marks `step` done on the merge's record.
const doneMark = (step) => (_m, key, value) => key === PATH
  && Boolean(value?.steps?.[step]?.doneAt);

// The merge cut after `prev` by a lost answer, its source's record
// removed outside it, and its claim lapsed.
const sourceMissingAfter = async (w, prev) => {
  await merge(w, { env: LIVE_ENV, stores: lostAt(w.stores, doneMark(prev)) })
    .catch(() => null);
  assert.ok((await jobOf(w))?.steps?.[prev]?.doneAt,
    `set up: ${prev} done`);
  await w.stores.customers.delete(customerKey(FROM));
  await lapse(w, DEAD);
};

// The merge's ends, each from a fresh world.
const MERGE_ENDS = {
  done: async (w) => {
    await merge(w);
  },
  finished: async (w) => {
    await merge(w, { stores: lostAt(w.stores, endsRecordOf(FROM)) })
      .catch(() => null);
    await lapse(w, DEAD);
    await runJobs(w.stores, { now: LATER, realNow: LATER, env: ENV,
      mail: w.box.mail });
  },
  unstarted: async (w) => {
    await cutAtStart(w);
    await w.stores.customers.delete(customerKey(FROM));
    await lapse(w, DEAD);
    await runJobs(w.stores, { now: LATER, realNow: LATER, env: ENV,
      mail: w.box.mail });
  },
  dropped: async (w) => {
    await cutAtStart(w);
    await lapse(w, DEAD);
    await jobsCommand("drop", ["merge", KEY], farm(w));
  },
};
// The ends whose own step frees the lock: the last step, and `release`
// when the farm drops it.
const FREED_BY_THE_END = new Set(["done", "dropped"]);

// The merge's parks, each from a fresh world.
const MERGE_PARKS = {
  "move-refused": parkedRefused,
  tries: parkedTries,
};

// --- A holder short of its first step, and a taker ahead -------------

// The taker's clock, far past the holder's lease.
const AHEAD = new Date(LATER.getTime() + 10 * 60_000);

// `stores` with `act()` awaited once, just before the first jobs write
// `pick(method, key, value)` picks, and that write then made.
const pausedAt = (stores, pick, act) => {
  let acted = false;
  const write = (method) => async (key, value, ...rest) => {
    if (!acted && pick(method, key, value)) {
      acted = true;
      await act();
    }

    return stores.jobs[method](key, value, ...rest);
  };

  return { ...stores, jobs: { ...stores.jobs,
    ...Object.fromEntries(WRITES.map((method) => [method, write(method)])) } };
};

// Where the merge is held while the taker runs: before its `start` is
// saved, its locks taken, and once saved, before any step's mark.
const HOLDER_PAUSES = {
  "inside its `start`, its locks taken": (_m, key, value) => key === PATH
    && Boolean(value?.state),
  "past its `start`, before `freeze` began": (_m, key, value) =>
    key === PATH && Object.values(value?.steps ?? {})
      .some((step) => step?.startedAt || step?.doneAt),
};

// The takers: a merge into the target, a merge of the source elsewhere
// (the holder's own record), and renames of the source and the target.
const TAKERS = [mergeOf(OTHER, INTO), mergeOf(FROM, OTHER),
  renameOf(FROM, NEWA), renameOf(INTO, NEXT)];
// The records the holder and `taker` write, once each.
const pathsOf = (taker) => [...new Set([PATH, taker.path])];

// Each pause, met by each taker, with balances to freeze and with none,
// so no ledger swap can stop a second move.
const HOLE_CASES = Object.entries(HOLDER_PAUSES).flatMap(([where, pick]) =>
  TAKERS.flatMap((taker) =>
    [BALANCE, 0].map((balances) => ({ pick, taker, balances,
      name: `${where}, ${taker.name}, $${balances / 100} each` }))));

// The document's interleaving (criterion 27, "What the lock promises
// about time"): H, the farm's merge of FROM into INTO, and T, its merge
// of OTHER into INTO with a clock past H's lease, both launched so each
// reads ahead before either writes. Then H's record, T's record, H's
// `start` up to both its locks and stalled before it saves, and T's
// `start` through to its save. -> the two movers, still held
const stalledHolder = async (w) => {
  const moves = [mergeOf(FROM, INTO), mergeOf(OTHER, INTO)];
  const at = [LATER, AHEAD];
  const movers = moves.map((move, i) => {
    const m = { move, path: move.path, waiting: null, done: false,
      started: false, free: false };

    m.ran = move.run(w, gatedStores(w.stores, m), at[i])
      .then(() => null, (error) => error.message)
      .then((said) => Object.assign(m, { said, done: true }));

    return m;
  });
  const [h, taker] = movers;
  const until = async (m, met) => {
    await quiet(movers);
    while (!met() && !m.done && m.waiting) {
      grant(m);
      await quiet(movers);
    }
  };

  await until(h, () => w.stores.jobs.data.has(PATH));
  await until(taker, () => w.stores.jobs.data.has(taker.path));
  assert.deepEqual([PATH, taker.path].map((p) => w.stores.jobs.data.has(p)),
    [true, true], "set up: both records written");
  const locked = () => [FROM, INTO].every((email) =>
    holds(lockOf(w, email), PATH));

  await until(h, locked);
  assert.deepEqual([locked(), h.started, h.done], [true, false, false],
    "set up: H stalled inside its `start`, both locks taken");
  await until(taker, () => taker.started);

  return movers;
};

// Where each balance stands: at an address with an account or not, and
// the ledgers still marked by a move.
const PEOPLE = [FROM, INTO, OTHER, NEWA, NEXT];
const oneAccount = (balances) => ({ held: [balances, balances],
  stranded: [0, 0], marked: [] });
// How many accounts hold the source's perk, and its group.
const holdersOf = async (w) => {
  const records = PEOPLE.map((email) =>
    w.stores.customers.data.get(customerKey(email))).filter(Boolean);

  return [
    records.filter((r) => (r.perks ?? []).some((p) =>
      p.type === "free-delivery")).length,
    records.filter((r) => r.memberGroup?.id === GROUP).length,
  ];
};
const whereMoneyIs = async (w) => {
  const at = { held: [0, 0], stranded: [0, 0], marked: [] };

  for (const email of PEOPLE) {
    const pile = w.stores.customers.data.has(customerKey(email)) ? at.held
      : at.stranded;
    const ledger = await getLedger(w.stores, email);

    pile[0] += await balanceOf(w, email);
    pile[1] += await balanceOf(w, email, GIFT_CARD);
    if (ledger.movingTo || ledger.movingFrom || ledger.closing) {
      at.marked.push(LABEL[email]);
    }
  }

  return at;
};

// --- The farm's words at a closed source -----------------------------

const said = (run) => Promise.resolve().then(run)
  .then(() => null, (error) => error.message);

// Every farm command that meets a merge's closed source.
const COMMANDS = {
  "customers show": (w) => showCustomer(w.stores, FROM),
  "customers set": (w) => setCustomer(w.stores, FROM, { name: "Pat X" }),
  "customers delete": (w) => removeCustomer(w.stores, FROM, { by: BY }),
  "perks add": (w) => addPerk(w.stores, FROM, "free-delivery",
    { by: "cli", now: LATER }),
  "audience remove": (w) => removeImported(w.stores, FROM,
    { by: BY, now: LATER }),
};

const STOPPED = "This merge stopped partway and waits for the next jobs "
  + `run. Nothing changed. To finish it now, run bin/nff jobs resume merge ${
    KEY}.`;
const parkedWords = (reason) => `This merge is parked (${reason}). Nothing `
  + `changed. Run bin/nff jobs stuck, then bin/nff jobs resume merge ${KEY}.`;

// The farm's commands of criterion 34 at the merge's source, each on
// the command's own clock `at`.
const CLOCKED = {
  "customers show": (w, at) => showCustomer(w.stores, FROM,
    { now: at, clock: () => at }),
  "customers set": (w, at) => setCustomer(w.stores, FROM, { name: "Pat X" },
    { now: at, clock: () => at }),
  "customers rename from it": (w, at) => renameCustomer(w.stores, FROM,
    NEWA, { apply: true, by: BY, env: ENV, now: at, clock: () => at,
      fetchImpl: unreached, mail: w.box.mail }),
};

// The merge's states a farm command meets, each with the command's
// clock and the words it wants (criterion 34).
const untilOf = (record) => Date.parse(record?.claim?.until);
const CLOCK_STATES = [
  { name: "a live lease, the command's clock inside it",
    reach: async (w) => {
      await cutShort(w, { step: "copy", mode: "lose" });
      assert.ok(untilOf(await jobOf(w)) > SOON.getTime(),
        "set up: the lease outlasts the command's clock");
    },
    at: () => SOON, words: busyAtSource },
  { name: "the same lease, lapsed by the command's clock alone",
    reach: (w) => cutShort(w, { step: "copy", mode: "lose" }),
    at: (record) => new Date(untilOf(record) + 60_000),
    words: () => STOPPED },
  { name: "stopped by a throw",
    reach: (w) => cutShort(w, { step: "copy", mode: "throw" }),
    at: () => SOON, words: () => STOPPED },
  { name: "parked `move-refused`", reach: (w) => parkedRefused(w),
    at: () => SOON, words: () => parkedWords("move-refused") },
];

// --- Criteria 32 and 33 ---------------------------------------------

const UNDROPPABLE = "This merge has started moving one account into"
  + " another, and dropping it would leave it half done. Nothing changed."
  + ` Run bin/nff jobs resume merge ${KEY} to finish it.`;
const NO_LONGER_HELD = "not reached: the source address is no longer held";
const MISSING = "job.merge.source-missing";
const MISSING_WORDS = ["The account at this merge's source was gone before"
  + " the merge finished. The credit, orders and groups moved to the"
  + " target. Not carried: ", "Nothing more to run."];

// The farm's `jobs` command, what it prints kept in `lines`.
const farmSays = (w, lines, env = ENV) => ({ ...farm(w), env,
  out: (line) => { lines.push(String(line)); } });

// Where the money stands once a merge has ended: both balances at the
// target, its ledger marked by no move, and no ledger at the source.
const SETTLED = { at: [BALANCE, BALANCE], marks: [null, null, null],
  source: true };
const settled = async (w) => {
  const ledger = await getLedger(w.stores, INTO);

  return {
    at: [await balanceOf(w, INTO), await balanceOf(w, INTO, GIFT_CARD)],
    marks: [ledger.movingTo ?? null, ledger.movingFrom ?? null,
      ledger.closing ?? null],
    source: endedAt(w, creditKey(FROM)),
  };
};

// The merge's `customer.merged` records.
const logsOf = (w) => [...w.stores.orders.data.entries()]
  .filter(([key]) => key.startsWith(`merge-log/${KEY}/`))
  .map(([, value]) => value);

// Whether a write is `freeze`'s to a ledger or a `credit-moved/` mark:
// the merge's first outside write (criterion 32).
const ledgerWrite = (_m, key) => /^credit(-moved)?\//.test(key);
// The merge cut at `freeze`'s first ledger write, refused with nothing
// stored or landed with its answer lost.
const firstLedgerWrite = (mode) => (w) => {
  const stores = mode === "lose" ? lostAt(w.stores, ledgerWrite) : {
    ...w.stores, customers: faultyStore(w.stores.customers,
      (method, key) => (ledgerWrite(method, key) ? "throw" : null)) };

  return merge(w, { stores }).catch(() => null);
};

// The merge's cuts short of criterion 32's line, nothing written outside
// its record and locks: once its `start` is saved, at `freeze`'s start
// mark, and at `freeze`'s first ledger write refused.
const BEFORE_LINE = [
  { name: "cut once its `start` is saved", cut: cutAtStart },
  { name: "cut at `freeze`'s start mark (lose)",
    cut: (w) => merge(w, { stores: lostAt(w.stores, (_m, key, value) =>
      key === PATH && Boolean(value?.steps?.freeze?.startedAt)) })
      .catch(() => null) },
  { name: "cut at `freeze`'s first ledger write (throw)",
    cut: firstLedgerWrite("throw") },
];

// Every merge cut past the line: `freeze`'s first ledger write landed
// with its answer lost, and each step's done mark by a throw and by a
// lost answer.
const PAST_FREEZE = [
  { name: "cut at `freeze`'s first ledger write (lose)",
    cut: firstLedgerWrite("lose") },
  ...WINDOWS.map((win) => ({ name: win.name, cut: (w) => cutShort(w, win) })),
];

// The steps after which the source's record can vanish with its
// `customer.merged` line still to write, and the two ways on.
const BEFORE_LOG = STEPS.slice(0, STEPS.indexOf("log"));
const FINISHERS = {
  "the farm's rerun": (w) => merge(w, { env: LIVE_ENV }),
  "`jobs resume`": (w) => jobsCommand("resume", ["merge", KEY],
    farmSays(w, [], LIVE_ENV)),
};
// Whether `recall` holds the source's whole address once its record is
// gone after `prev`: from its frozen ledger, until `drop-ledger`.
const heldAfter = (prev) => STEPS.indexOf(prev) < STEPS.indexOf("drop-ledger");

// --- The alert -------------------------------------------------------

const guideOf = (text) => {
  const from = text.indexOf("What to do");

  return from < 0 ? text : text.slice(from, text.indexOf("Open the", from));
};
const commandsIn = (text) => [...text.matchAll(
  /bin\/nff (jobs [a-z-]+(?: merge (?:&lt;key&gt;|<key>|[\w-]{20,}))?)/g)]
  .map((m) => m[1].replace(/&lt;key&gt;|<key>/, KEY));
const mailedOf = (w, kind) => w.box.sent.filter((m) => [m.to].flat()
  .map(String).includes(ENV.DEV_NOTIFICATIONS_EMAIL)
  && String(m.subject) === `Site alert: ${kind}`);
const storedOf = (w, kind) => [...w.stores.jobs.data]
  .filter(([key, value]) => key.startsWith("health/")
    && JSON.stringify(value).includes(kind))
  .map(([, value]) => JSON.stringify(value));
const textOf = (m) => `${m.subject}\n${m.text || ""}\n${m.html || ""}`;

describe("27. One move at a time per address, by the party lock", SLOW,
  () => {
    it("27. Two starts at once on a shared address, in every order of"
      + " their writes and with the farm's clock ahead or behind: exactly"
      + " one move holds each address, the other is refused at its start"
      + " in the matrix's words with nothing written, and holds neither"
      + " lock", async (t) => {
      listen(t);

      for (const pair of PAIRS) {
        for (const skew of SKEWS) {
          await t.test(`${pair.x.name} / ${pair.y.name}, skew ${skew} ms`,
            async () => {
              const won = [];

              for (const picks of SCHEDULES) {
                won.push(await raced(pair, { skew, picks }));
              }
              assert.deepEqual(won.slice(0, 2), [0, 1],
                "the move whose whole start comes first holds the address");
            });
        }
      }
    });

    it("27. The lock is freed at every end of the merge: its last step"
      + " and `release` delete it, and a later move takes over one an"
      + " ended merge left", async (t) => {
      listen(t);

      for (const [end, reach] of Object.entries(MERGE_ENDS)) {
        await t.test(end, async () => {
          const w = await world();

          await reach(w);
          assert.equal(await liveAt(w, PATH), false, "set up: ended");
          if (FREED_BY_THE_END.has(end)) {
            assert.deepEqual([lockOf(w, FROM), lockOf(w, INTO)],
              [null, null], "both locks deleted");
          }
          await takesOver(w, renameOf(INTO, NEXT));
        });
      }
    });

    it("27. The lock is held through every park of the merge: a move"
      + " naming either address is refused at its start in the matrix's"
      + " words with nothing written", async (t) => {
      listen(t);

      for (const [reason, park] of Object.entries(MERGE_PARKS)) {
        await t.test(reason, async () => {
          const w = await world();

          await park(w);
          assert.equal((await jobOf(w))?.parked?.reason, reason,
            "set up: parked");
          for (const email of [FROM, INTO]) {
            assert.ok(holds(lockOf(w, email), PATH),
              `${LABEL[email]} locked by the merge`);
          }

          const before = pastJobs(w);
          const next = renameOf(INTO, NEXT);

          assert.equal(await startOnly(w, next), running(INTO));
          assert.equal(pastJobs(w), before, "nothing written");
          assert.deepEqual(locksOf(w, next.path), [], "no lock taken");
        });
      }
    });

    it("27. The rename takes the lock as the merge does: freed when it is"
      + " done or dropped, and held through its `move-refused` park",
    async (t) => {
      listen(t);

      const move = renameOf(FROM, NEWA);

      await t.test("done", async () => {
        const w = await world();

        await move.run(w, w.stores);
        assert.equal(await liveAt(w, move.path), false, "set up: ended");
        assert.deepEqual([lockOf(w, FROM), lockOf(w, NEWA)], [null, null],
          "both locks deleted");
        await takesOver(w, mergeOf(NEWA, INTO));
      });

      await t.test("dropped", async () => {
        const w = await world();

        await startOnly(w, move);
        assert.ok(holds(lockOf(w, FROM), move.path), "set up: locked");
        await lapse(w, DEAD, move.path);
        await jobsCommand("drop", ["rename", KEY], farm(w));
        assert.equal(await liveAt(w, move.path), false, "set up: dropped");
        assert.deepEqual([lockOf(w, FROM), lockOf(w, NEWA)], [null, null],
          "both locks deleted");
        await takesOver(w, mergeOf(FROM, INTO));
      });

      await t.test("move-refused", async () => {
        const w = await world();
        const customers = interleaved(w.stores.customers,
          (_method, key) => key === creditKey(FROM), async () => {
            await w.stores.customers.set(creditKey(FROM), {
              ...await getLedger(w.stores, FROM), movingTo: OTHER,
              movingSince: LATER.toISOString(),
            });
          });

        await move.run(w, { ...w.stores, customers }).catch(() => null);
        assert.equal((await w.stores.jobs.get(move.path))?.parked?.reason,
          "move-refused", "set up: parked");

        const before = pastJobs(w);
        const next = mergeOf(FROM, INTO);

        assert.equal(await startOnly(w, next), RENAME_BUSY);
        assert.equal(pastJobs(w), before, "nothing written");
        assert.ok(holds(lockOf(w, FROM), move.path), "held by the rename");
        assert.deepEqual(locksOf(w, next.path), [], "no lock taken");
      });
    });

    it("27. A holder inside its `start`, or past it with no step begun,"
      + " met by a taker whose clock has lapsed its lease: exactly one move"
      + " runs, the other ended or refused, every dollar at one account,"
      + " no ledger left marked, the perk and the group at one account",
    async (t) => {
      listen(t);

      for (const { name, pick, taker, balances } of HOLE_CASES) {
        await t.test(name, async () => {
          const w = await world({ balances });

          await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });

          const seen = { locked: false };
          const stores = pausedAt(w.stores, pick, async () => {
            seen.locked = [FROM, INTO].every((email) =>
              holds(lockOf(w, email), PATH));
            seen.taker = await taker.run(w, w.stores, AHEAD)
              .then(() => null, (error) => error.message);
          });

          await merge(w, { stores }).catch(() => null);
          assert.ok(seen.locked, "set up: the holder held both locks");

          const ends = await Promise.all(pathsOf(taker).map(async (path) =>
            (await w.stores.jobs.get(path))?.end?.status ?? null));

          assert.equal(ends.filter((status) => status === "done").length, 1,
            `exactly one move ran (${ends}, taker: ${seen.taker})`);
          for (const path of pathsOf(taker)) {
            assert.equal(await liveAt(w, path), false, `${path} not live`);
          }
          assert.deepEqual(await whereMoneyIs(w), oneAccount(balances));
          assert.deepEqual(await holdersOf(w), [1, 1],
            "one account holds the perk, and one the group");
        });
      }
    });

    it("27. Two farm merges into one target, both read ahead, the first"
      + " holding both locks and stalled in its `start` while the second's"
      + " clock has lapsed its lease: exactly one move runs, the other"
      + " ended or refused, every dollar at one account, no ledger left"
      + " marked", async (t) => {
      listen(t);

      for (const balances of [0, BALANCE]) {
        await t.test(`$${balances / 100} each`, async () => {
          const w = await world({ balances });

          await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });

          const movers = await stalledHolder(w);

          await release(movers);

          const ends = await Promise.all(movers.map(async (m) =>
            (await w.stores.jobs.get(m.path))?.end?.status ?? null));

          assert.equal(ends.filter((status) => status === "done").length, 1,
            `exactly one move ran (${ends}; ${movers.map((m) => m.said)})`);
          for (const m of movers) {
            assert.equal(await liveAt(w, m.path), false, `${m.path} not live`);
          }
          assert.deepEqual(await whereMoneyIs(w), oneAccount(balances));
        });
      }
    });
  });

describe("32. A merge whose `freeze` has written a ledger cannot be dropped",
  SLOW, () => {
    it("32. At every cut past `freeze`'s first ledger write, with the"
      + " source's record"
      + " or without it, `jobs drop` prints the words and writes nothing,"
      + " and `jobs resume` then finishes the merge: the money at the"
      + " target, no ledger left marked, no lock left", async (t) => {
      listen(t);
      offline(t);

      for (const { name, cut } of PAST_FREEZE) {
        for (const gone of [false, true]) {
          await t.test(`${name}${gone ? ", the source's record gone" : ""}`,
            async () => {
              const w = await world();

              await cut(w);
              if (gone) await w.stores.customers.delete(customerKey(FROM));
              await lapse(w, DEAD);

              const lines = [];
              const before = snapshot(w.stores);

              await jobsCommand("drop", ["merge", KEY], farmSays(w, lines))
                .catch(() => null);
              assert.ok(lines.join("\n").includes(UNDROPPABLE),
                `the words printed (${lines.join(" | ")})`);
              assert.equal(snapshot(w.stores), before, "nothing written");

              await jobsCommand("resume", ["merge", KEY], farmSays(w, []));
              assert.equal((await jobOf(w))?.end?.status, "done",
                "finished by the resume");
              assert.deepEqual(await settled(w), SETTLED);
              assert.deepEqual(locksOf(w, PATH), [], "no lock left");
            });
        }
      }
    });

    it("32. Short of `freeze`'s first ledger write a drop is clean: no"
      + " ledger or customer record touched, both addresses usable, and the"
      + " lock it leaves taken over by the next `start`", async (t) => {
      listen(t);

      for (const { name, cut } of BEFORE_LINE) {
        await t.test(name, async () => {
          const w = await world();
          const records = snapshot({ customers: w.stores.customers });
          const lines = [];

          await cut(w);
          await lapse(w, DEAD);
          await jobsCommand("drop", ["merge", KEY], farmSays(w, lines));
          assert.equal(lines.join("\n").includes(UNDROPPABLE), false,
            "not refused");
          assert.equal(await liveAt(w, PATH), false, "ended");
          assert.equal(snapshot({ customers: w.stores.customers }), records,
            "no ledger or customer record touched");
          for (const email of [FROM, INTO]) {
            assert.equal(await said(() => showCustomer(w.stores, email,
              { now: SOON, clock: () => SOON })), null,
            `${LABEL[email]} open to the farm`);
          }
          await takesOver(w, renameOf(INTO, NEXT));
        });
      }
    });

    it("32. Short of `freeze`'s first ledger write, `jobs resume` instead"
      + " finishes the merge: the money at the target, no ledger left"
      + " marked, no lock left", async (t) => {
      listen(t);

      for (const { name, cut } of BEFORE_LINE) {
        await t.test(name, async () => {
          const w = await world();

          await cut(w);
          await lapse(w, DEAD);
          await jobsCommand("resume", ["merge", KEY], farmSays(w, []));
          assert.equal((await jobOf(w))?.end?.status, "done",
            "finished by the resume");
          assert.deepEqual(await settled(w), SETTLED);
          assert.deepEqual(locksOf(w, PATH), [], "no lock left");
        });
      }
    });
  });

describe("33. A merge whose source record vanishes after `start` finishes",
  SLOW, () => {
    it("33. Its record gone after any step before `log`, the merge"
      + " finishes by the farm's rerun or `jobs resume`: never parked, the"
      + " money, groups and perks at the target, no ledger left marked, no"
      + " lock left, one `source-missing` notice and a line marked"
      + " `sourceMissing`", async (t) => {
      listen(t);
      offline(t);

      for (const prev of BEFORE_LOG) {
        for (const [how, finish] of Object.entries(FINISHERS)) {
          await t.test(`gone after \`${prev}\`, ${how}`, async () => {
            const w = await withOther();

            await sourceMissingAfter(w, prev);
            await finish(w);

            const record = await jobOf(w);
            const now = await merged(w);

            assert.equal(record?.end?.status, "done", "finished");
            assert.deepEqual(await settled(w), SETTLED);
            assert.deepEqual([now.group, now.host,
              now.perks.includes("free-delivery")], [GROUP, INTO, true],
            "the group, the host and the perk at the target");
            assert.deepEqual(locksOf(w, PATH), [], "no lock left");
            assert.equal(mailedOf(w, "job.merge.source-gone").length, 0,
              "no `source-gone` park");
            assert.equal(mailedOf(w, MISSING).length, 1, "one notice");

            const logs = logsOf(w);

            assert.equal(logs.length, 1, "one `customer.merged` record");
            assert.deepEqual([logs[0]?.sourceMissing,
              Array.isArray(logs[0]?.notCarried)], [true, true],
            "marked `sourceMissing`, with `notCarried`");
          });
        }
      }
    });

    it("33. Its record gone before `drop-ledger`, `jobs resume` runs"
      + " `resend` and `square` with the address its frozen ledger holds",
    async (t) => {
      listen(t);
      offline(t);

      for (const prev of BEFORE_LOG.filter(heldAfter)) {
        await t.test(`gone after \`${prev}\``, async () => {
          const w = await world();

          await sourceMissingAfter(w, prev);
          await FINISHERS["`jobs resume`"](w);

          const [line] = logsOf(w);
          const outcomes = [line?.resend, line?.square];

          assert.equal((await jobOf(w))?.end?.status, "done", "finished");
          assert.equal(outcomes.includes(NO_LONGER_HELD), false,
            `tried with the frozen ledger's address (${outcomes})`);
        });
      }
    });

    it("33. Its record gone from `drop-ledger` on, with no order under the"
      + " source, `jobs resume` gives `resend` and `square` `not reached`"
      + " for want of the address, and names both in `notCarried`",
    async (t) => {
      listen(t);
      offline(t);

      const unheld = STEPS.slice(STEPS.indexOf("drop-ledger"),
        STEPS.indexOf("resend"));

      for (const prev of unheld) {
        await t.test(`gone after \`${prev}\``, async () => {
          const w = await world();

          await sourceMissingAfter(w, prev);
          await FINISHERS["`jobs resume`"](w);

          const [line] = logsOf(w);

          assert.equal((await jobOf(w))?.end?.status, "done", "finished");
          assert.deepEqual([line?.resend, line?.square],
            [NO_LONGER_HELD, NO_LONGER_HELD]);
          assert.deepEqual(["resend", "square"].map((step) =>
            line?.notCarried?.includes(step)), [true, true],
          `named in \`notCarried\` (${line?.notCarried})`);
        });
      }
    });

    it("33. The `source-missing` notice names the key and both addresses"
      + " masked, in its words, and holds no whole address", async (t) => {
      const lines = listen(t);

      offline(t);

      const w = await world();

      await sourceMissingAfter(w, "orders");
      await FINISHERS["`jobs resume`"](w);

      const [notice] = mailedOf(w, MISSING);

      assert.ok(notice, "a notice");

      const text = textOf(notice);
      const known = realCommands();

      assert.ok(text.includes(KEY), "names the job's key");
      for (const email of [FROM, INTO]) {
        assert.ok(text.includes(maskEmail(email)),
          `names ${LABEL[email]} masked`);
      }
      for (const words of MISSING_WORDS) {
        assert.ok(text.includes(words), `says "${words}"`);
      }
      for (const row of [text, ...storedOf(w, MISSING),
        ...lines.filter((line) => line.includes(MISSING))]) {
        for (const email of [FROM, INTO]) {
          assert.equal(row.toLowerCase().includes(email), false,
            `no full ${LABEL[email]}`);
        }
        for (const command of commandsIn(row)) {
          assert.ok(known.has(command.split(" ").slice(0, 2).join(" ")),
            `bin/nff ${command} is in the CLI`);
        }
      }
    });

    it("33 and 28. Once it finishes, the source holds nothing: the merge"
      + " asked again answers `already`, and into another target \"No such"
      + " customer.\", nothing changed", async (t) => {
      listen(t);
      offline(t);

      for (const prev of ["perks", "copy", "orders"]) {
        await t.test(`gone after \`${prev}\``, async () => {
          const w = await withOther();

          await sourceMissingAfter(w, prev);
          await FINISHERS["`jobs resume`"](w);
          assert.equal((await jobOf(w))?.end?.status, "done",
            "set up: finished");

          const before = snapshot(w.stores);

          assert.equal((await merge(w))?.already, true, "`already`");
          assert.equal(await said(() => merge(w, { into: OTHER })),
            "No such customer.");
          assert.equal(snapshot(w.stores), before, "nothing changed");
        });
      }
    });
  });

describe("Every alert of the merge guides the farm to a command that works",
  SLOW, () => {
    it("34. Each park's alert guide gives only commands of the CLI, and its"
      + " last is the command its parked words name", async (t) => {
      listen(t);

      const known = realCommands();

      for (const [reason, park] of Object.entries(MERGE_PARKS)) {
        await t.test(reason, async () => {
          const w = await world();

          await park(w);
          assert.equal((await jobOf(w))?.parked?.reason, reason,
            "set up: parked");

          const [alert] = mailedOf(w, `job.merge.${reason}`);

          assert.ok(alert, "an alert");

          const given = commandsIn(guideOf(textOf(alert)));

          assert.ok(given.length, "the guide gives a command");
          for (const command of given) {
            assert.ok(known.has(command.split(" ").slice(0, 2).join(" ")),
              `bin/nff ${command} is in the CLI`);
          }
          assert.equal(given.at(-1), commandsIn(parkedWords(reason)).at(-1),
            "the guide's last command is the parked words'");
        });
      }
    });
  });

describe("The farm's words at a merge's closed source print no past time",
  SLOW, () => {
    it("A merge whose lease lapsed, neither parked nor under a live claim,"
      + " answers every farm command that meets its source in the stopped"
      + " words with no time, nothing written", async (t) => {
      listen(t);

      for (const [name, run] of Object.entries(COMMANDS)) {
        await t.test(name, async () => {
          const w = await world();

          await cutShort(w, { step: "copy", mode: "lose" });
          await lapse(w, DEAD);

          const before = snapshot(w.stores);

          assert.equal(await said(() => run(w)), STOPPED);
          assert.equal(snapshot(w.stores), before, "nothing written");
        });
      }
    });

    it("A parked merge answers every farm command that meets its source in"
      + " the parked words with no time, nothing written", async (t) => {
      listen(t);

      for (const [name, run] of Object.entries(COMMANDS)) {
        await t.test(name, async () => {
          const w = await world();

          await parkedTries(w);
          assert.equal((await jobOf(w))?.parked?.reason, "tries",
            "set up: parked");

          const before = snapshot(w.stores);

          assert.equal(await said(() => run(w)), parkedWords("tries"));
          assert.equal(snapshot(w.stores), before, "nothing written");
        });
      }
    });

    it("34. `customers show`, `customers set` and `customers rename` from"
      + " the source give the answer for the merge's state read by the"
      + " command's own clock: busy with its time only inside a live lease,"
      + " stopped once that lease has lapsed by the command's clock, and"
      + " parked when parked, nothing written", async (t) => {
      listen(t);

      for (const state of CLOCK_STATES) {
        for (const [name, run] of Object.entries(CLOCKED)) {
          await t.test(`${state.name}: ${name}`, async () => {
            const w = await withOther();

            await state.reach(w);

            const record = await jobOf(w);
            const at = state.at(record);

            assert.ok(record && !record.end, "set up: the merge is live");

            const want = await state.words(w);
            const before = snapshot(w.stores);

            assert.equal(await said(() => run(w, at)), want);
            assert.equal(snapshot(w.stores), before, "nothing written");
          });
        }
      }
    });

    it("27's matrix. A rename into the merge's source answers \"taken\" in"
      + " every state of the merge, by any clock, nothing written",
    async (t) => {
      listen(t);

      for (const state of CLOCK_STATES) {
        await t.test(state.name, async () => {
          const w = await withOther();

          await state.reach(w);

          const at = state.at(await jobOf(w));
          const before = snapshot(w.stores);

          assert.equal(await said(() => renameCustomer(w.stores, OTHER, FROM,
            { apply: true, by: BY, env: ENV, now: at, clock: () => at,
              fetchImpl: unreached, mail: w.box.mail })), taken(FROM));
          assert.equal(snapshot(w.stores), before, "nothing written");
        });
      }
    });
  });
