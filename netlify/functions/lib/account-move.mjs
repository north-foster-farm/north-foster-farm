// What the jobs that move an account from one address to another share
// (docs/resumable-jobs.md, "Email change and the farm's rename", and
// "Merge" after it): the refusal read ahead for a Venmo payment under
// way, the ledger's three steps, the orders re-addressed, the help
// messages, links and cart moved, an outside service as a step whose
// error is its outcome, and a move landed by its own job for a
// deletion. Each step takes its job's two addresses from `ends(input)`,
// `{ from, to }`, and finds its own work done when it runs again.

import {
  addressHash, endAddressed, listAddressed,
} from "./address-key.mjs";
import { normalizeEmail } from "./auth.mjs";
import {
  authRecordsFor, deleteAuth, deleteStaleIndex, putAuth,
} from "./auth-records.mjs";
import {
  LedgerMoving, copyLedger, dropMovedLedger, finishMove, freezeLedger,
  getLedger,
} from "./credit.mjs";
import { refOf } from "./group-log.mjs";
import { Park, readJob, recallJob, runJob } from "./job-base.mjs";
import { maskEmail } from "./mask.mjs";
import { endUnstarted, liveMoves } from "./move-party.mjs";
import {
  amendOrder, byEmailKey, cartKey, deleteByEmail, dropDangling, getCartOf,
  getOrder, indexedIds, listCheckouts, ordersFor, supportKey,
} from "./records.mjs";

// Neither a rename nor a merge goes ahead while a Venmo payment from
// the address is under way: its order would land on an address that
// is gone.
export const refuseVenmo = async (stores, email) => {
  if ((await listCheckouts(stores)).some(
    (c) => normalizeEmail(c.order && c.order.customer
      && c.order.customer.email) === email
  )) {
    throw new Error(`A Venmo payment from ${email} is under way. Try ` +
      "again once it has finished or lapsed (a day at most). Nothing " +
      "changed.");
  }
};

// An order's change when its customer's address moves from `from` to
// `to`: the customer's email when it was `from`, and the address whose
// credit the order spent when that was `from`, so a later refund puts
// the credit back on the ledger where it now is (QA on gift cards,
// step 1). Null when the order names neither.
const readdressed = (from, to) => (order) => {
  const mine = normalizeEmail(order.customer && order.customer.email)
    === from;
  const spent = !!order.creditFrom
    && normalizeEmail(order.creditFrom) === from;

  if (!mine && !spent) return null;

  return {
    ...(mine ? { customer: { ...order.customer, email: to } } : {}),
    ...(spent ? { creditFrom: to } : {}),
  };
};

// The orders whose credit a moved ledger's spends name, from the
// grants the move marked on `into`'s ledger: an order signed in as
// `from` and typed under another address too, since orders.mjs takes
// creditFrom from the session, never the form. Marked, so a rerun
// after the ledger moved still finds them.
const spentOn = async (stores, from, into) => {
  const ref = refOf(from);
  const { entries } = await getLedger(stores, into);

  return entries.filter((e) => e.mergedFrom === ref)
    .flatMap((e) => (e.spent || []).map((x) => x.orderId));
};

// Whether `order` names `email` as its customer.
const names = (order, email) => Boolean(order) && normalizeEmail(
  order.customer && order.customer.email) === email;

// Every order that names `from`, as its customer or as whose credit it
// spent, re-addressed to `to`, its index under `from` gone. Each is
// changed once, whatever is run twice, and indexed under `to` on
// every run: a run cut between the change and its index finds the
// order changed already, which writes nothing.
export const readdressOrders = async (stores, from, to, {
  orders, event, now,
}) => {
  // The raw index too: a rerun's order may name `to` already, which
  // ordersFor leaves out, and still want its entry under `to`.
  const ids = new Set([
    ...orders.map((o) => o.id), ...await indexedIds(stores, from),
    ...await spentOn(stores, from, to),
  ]);

  for (const id of ids) {
    await amendOrder(stores, id, readdressed(from, to), event, now);

    const order = await getOrder(stores, id);

    if (names(order, to)) {
      await stores.orders.set(byEmailKey(to, id), {
        id, at: order.submittedAt,
      });
      // A stale run's index write can land after a takeover, or a
      // deletion that followed it, scrubbed the order: read again, and
      // an order that no longer names `to` keeps no entry under it.
      if (!names(await getOrder(stores, id), to)) {
        await deleteByEmail(stores, to, id);
      }
    }
    await deleteByEmail(stores, from, id);
  }
  // The index proves nothing alone (Account deletion, criterion 30): an
  // entry under `to` whose order no longer names it goes.
  await dropDangling(stores, to);
};

const same = (a, b) => !!a && JSON.stringify(a) === JSON.stringify(b);
const idOf = (key) => key.split("/").pop();

// Help messages moved under another address; one whose id the address
// already holds keeps its own under the id with "~merged". One the
// address already holds unchanged, under either id, is not written
// again, so a rerun after a failed delete makes no copy. The address's
// own are found under every form of its key (#758); a moved one goes
// under the hashed key, naming the address it now sits under, as a
// rename files it.
export const moveSupport = async (stores, support, email) => {
  const keys = new Map((await listAddressed(stores.customers, "support",
    email)).map(({ key }) => [idOf(key), key]));
  const heldAs = (id) => (keys.has(id) ? stores.customers.get(keys.get(id))
    : null);

  for (const { key } of support) {
    const id = idOf(key);
    const stored = await stores.customers.get(key);
    const message = stored && stored.email ? { ...stored, email } : stored;

    if (!same(await heldAs(id), message)
      && !same(await heldAs(`${id}~merged`), message)) {
      await stores.customers.set(supportKey(email,
        keys.has(id) ? `${id}~merged` : id), message);
    }
    await stores.customers.delete(key);
  }
};

// An address's sessions end and its sign-in links are voided; its
// unsubscribe and farm-news links name the new address.
export const moveAuth = async (stores, auth, email, { spent = [] } = {}) => {
  for (const { key, value } of auth) {
    if (/^(session|token)\//.test(key)) {
      await deleteAuth(stores, key, value);
    } else {
      const moved = spent.some((prefix) => key.startsWith(prefix))
        ? { spent: true } : {};

      await putAuth(stores, key, { ...value, email, ...moved },
        { before: value });
    }
  }
};

// The ledger's three steps, its freeze named for the job (`movingBy`).
// A freeze another move or a deletion refuses here, after the job's
// `start` read it clear, parks the job: the farm finishes that one
// first.
export const ledgerSteps = (movingBy, ends) => [
  {
    name: "freeze",
    run: async ({ stores, input, now, record }) => {
      const { from, to } = ends(input);

      try {
        await freezeLedger(stores, from, to,
          { movingBy, movingRun: record.createdAt, now });
      } catch (error) {
        if (error instanceof LedgerMoving) throw new Park("move-refused");
        throw error;
      }

      return {};
    },
  },
  {
    name: "copy",
    run: async ({ stores, input, now, by, record }) => {
      const { from, to } = ends(input);

      return { out: { moved: await copyLedger(stores, from, to, {
        by, now, movingRun: record.createdAt,
      }) } };
    },
  },
  {
    name: "drop-ledger",
    run: async ({ stores, input, record, now }) => {
      const { from, to } = ends(input);

      await dropMovedLedger(stores, from, to,
        { movingRun: record.createdAt, by: record.name, now });

      return {};
    },
  },
];

// The orders that name the old address, re-addressed (`event` on each).
export const ordersStep = (ends, event) => ({
  name: "orders",
  run: async ({ stores, input, now }) => {
    const { from, to } = ends(input);

    await readdressOrders(stores, from, to, {
      orders: await ordersFor(stores, from), event, now,
    });

    return {};
  },
});

export const supportStep = (ends) => ({
  name: "support",
  run: async ({ stores, input }) => {
    const { from, to } = ends(input);

    await moveSupport(stores, await listAddressed(stores.customers,
      "support", from), to);

    return {};
  },
});

// What an address's sign-in records come to, for a move's report.
export const authCounts = (auth) => {
  const count = (prefix) => auth.filter((a) => a.key.startsWith(prefix))
    .length;

  return {
    sessionsEnded: count("session/"),
    signInLinksVoided: count("token/"),
    linksRepointed: count("unsub/") + count("news/"),
  };
};

// The links moved, read from the old address's index once, with their
// counts kept for the report. Those under a prefix in `spent` move
// marked spent: a rename's Farm News confirm link (`news/`) was sent
// to the closed address and subscribes no one (#1044 criterion 34).
export const authStep = (ends, { spent = [] } = {}) => ({
  name: "auth",
  run: async ({ stores, input }) => {
    const { from, to } = ends(input);
    // An index key a cut run left behind, its record already moved or
    // gone, goes too, so a rerun leaves what an uncut run does.
    const left = [];
    const auth = await authRecordsFor(stores, from,
      { stale: (key) => left.push(key) });

    await moveAuth(stores, auth, to, { spent });
    await deleteStaleIndex(stores, left);

    return { out: authCounts(auth) };
  },
});

// Whether a record was made by `until` (an ISO time), by the time it
// carries: a session's or link's `createdAt`, a help message's `at`,
// an order's `submittedAt`. One with none is from before the times
// were kept, so older still.
const madeBy = (until) => (value) => {
  const at = value && (value.createdAt || value.at || value.submittedAt);

  return !at || String(at) <= until;
};

// The sessions and links made for `from` by `until` moved to `to`, as
// live as they were: made after the `auth` step, a session opens the
// account at its new address (criterion 23). One made later is a new
// sign-up's and stays. -> how many moved
export const moveLateAuth = async (stores, from, to, until) => {
  const late = (await authRecordsFor(stores, from))
    .filter(({ value }) => madeBy(until)(value));

  for (const { key, value } of late) {
    await putAuth(stores, key, { ...value, email: to }, { before: value });
  }

  return late.length;
};

// The old address's cart at the new one, unless the new has its own.
export const cartOnce = async (stores, from, to, { by, now }) => {
  const cart = await getCartOf(stores, from);

  if (cart && !await getCartOf(stores, to)) {
    await stores.customers.set(cartKey(to), cart);
  }
  // Then the old cart ends, before the record it belongs to, so a lost
  // answer after the record's end leaves no cart behind (#1044
  // criterion 31): a rerun finds no record and does not come back. It
  // ends as a tombstone by a swap, never a delete, so a stale run never
  // takes a cart a new account saved there since (base property 38).
  if (cart) await endAddressed(stores.customers, "cart", from, { by, now });
};

// The old address's cart copied to the new one, when `wanted` says so.
export const cartStep = (ends, wanted = async () => true) => ({
  name: "cart",
  run: async (ctx) => {
    const { from, to } = ends(ctx.input);
    const cart = await getCartOf(ctx.stores, from);

    if (cart && await wanted(ctx)) {
      await ctx.stores.customers.set(cartKey(to), cart);
    }

    return {};
  },
});

// An outside service as a step: its answer, or its error as
// "not reached: ...", is the step's outcome, and the job goes on. Both
// go back to the caller (`hand`). The state keeps only "not reached"
// and the step named in `missed`: an error's words may hold an
// address, which a job's record never does.
export const outsideStep = (name, call) => ({
  name,
  outside: true,
  run: async (ctx) => {
    try {
      return { hand: { [name]: await call(ctx) } };
    } catch (error) {
      return {
        out: { [name]: "not reached",
          missed: [...(ctx.state.missed || []), name] },
        hand: { [name]: `not reached: ${error && error.message}` },
      };
    }
  },
});

// What a live move is run on with where its `recall` has none to
// give because the source's record is gone: the deletion's own address
// as the source and the target's record's, once the move wrote it.
// -> the input, or null
const fallbackOf = async (stores, record, email, hash) => {
  if (record.key !== hash || !record.steps?.record?.doneAt) return null;

  const [side, target] = Object.entries(record.subject)
    .find(([name]) => name !== "from") || [];
  const there = target
    ? await stores.customers.get(`customer/${target}`) : null;

  return there?.email ? { from: email, [side]: there.email,
    ...record.terms } : null;
};

// One live move run on through its own job as the jobs run would: its
// input recalled and its steps run, or ended as its `recall` answers,
// which lets go of its locks. One whose `recall` has no input runs on
// the deletion's address where it can. -> the run's result
const landOne = async (stores, job, record, { address, hash, opts }) => {
  const result = await recallJob(stores, job, record, opts);

  if (result.status !== "none") return result;

  const input = await fallbackOf(stores, record, address, hash);

  return input ? runJob(stores, job, input, opts) : result;
};

const LANDED = ["done", "ended", "refused", "gone"];

const underWay = (address) => new LedgerMoving(`A move of the credit ` +
  `of ${maskEmail(address)} is under way. Nothing changed. Try again ` +
  "in a minute.");

const placed = (record) => !record.clearing;

// Whether a move's `start` saved: one that never did holds no place
// and is ended, not landed.
const begun = (record) => (record.state ?? null) !== null
  || Object.values(record.steps ?? {}).some((s) => s?.startedAt
    || s?.doneAt);

// Each rename or merge record still live that names `email`, from or
// into, as lib/move-party.mjs finds a move's parties (a record the
// sweep is clearing aside), run on through its own job before a
// deletion goes on, so the deletion never deletes an account a move is
// about to write again (#1044 phase 6, criterion 23: a deletion of an
// address in a live move is never refused, the move lands first).
// Each is run on to its end, or ended by its `recall`, as the jobs run
// would. One whose `start` never saved, dead, is ended `unstarted`
// rather than landed (criterion 23). One a run still holds inside its
// `start` is left to that run, whose `start` refuses it `closing` once
// this deletion's is saved.
// The caller runs this under its landing (lib/closed-address.mjs
// whileLanding), so the moves pass over the deletion. Throws while
// another run holds one, when one stops short, and while any move at
// the address is still live.
export const landLive = async (stores, email, jobs, {
  now, by, env, mail, drivers = {},
}) => {
  const address = normalizeEmail(email);
  const hash = addressHash(address);
  const opts = { runner: "jobs", by, env, mail, now: () => now, drivers };

  for (const record of (await liveMoves(stores, address)).filter(placed)) {
    const job = jobs.find(({ name }) => name === record.name);

    if (!job) continue;
    if (!begun(record) && !record.parked) {
      if (await endUnstarted(stores, record, { clock: opts.now, by })
        === false) throw underWay(address);
      continue;
    }
    if (!LANDED.includes(
      (await landOne(stores, job, record, { address, hash, opts })).status,
    )) throw underWay(address);
  }
  if ((await liveMoves(stores, address)).some(placed)) {
    throw underWay(address);
  }
};

// The moves a deletion's `start` saved (`{ job, key, createdAt }`),
// each still live run on through its own job as landLive runs one, for
// a rerun whose address no record holds now (#1044 phase 6, criterion
// 29). A record made again since is not the move saved, and is left.
// Throws while one stops short.
export const landSaved = async (stores, moves, jobs, {
  now, by, env, mail, drivers = {},
}) => {
  const opts = { runner: "jobs", by, env, mail, now: () => now, drivers };

  for (const move of moves) {
    const job = jobs.find(({ name }) => name === move.job);
    const record = job ? await readJob(stores, job.name, move.key)
      .catch(() => null) : null;

    if (!record || record.end || record.createdAt !== move.createdAt) {
      continue;
    }
    if (!LANDED.includes((await recallJob(stores, job, record, opts))
      .status)) {
      throw new LedgerMoving("A move of this deletion's account is under " +
        "way. Nothing changed. Try again in a minute.");
    }
  }
};

// A frozen ledger landed for a deletion (lib/giftcard-reissue.mjs
// landMoves), never copied or deleted outside the guarded paths (the
// merge's criterion 38). A live job (`movingBy`, its record standing
// with no end under `movingRun`) runs on from its record, so its
// freeze is never undone and nothing moves twice. A job that is over,
// or a freeze from before the base, is finished from the ledgers by
// lib/credit.mjs `finishMove`: healed where nothing was copied,
// otherwise the rest copied and the source ended as a tombstone of the
// deletion. Throws while another run holds the job, or when it stops
// short.
export const landMove = async (stores, ledger, jobs, {
  now, by, env, mail, drivers = {},
}) => {
  const finished = await finishMove(stores, ledger.email,
    { by, end: "deletion", now });

  if (finished.status === "changed") throw underWay(ledger.email);
  if (finished.status !== "live") return;

  const job = jobs.find((j) => j.name === ledger.movingBy);
  const record = job ? await readJob(stores, job.name,
    addressHash(ledger.email)).catch(() => null) : null;
  const input = record ? await job.recall(stores, record) : null;

  if (!input) throw underWay(ledger.email);

  const result = await runJob(stores, job, input, {
    runner: "jobs", by, env, mail, now: () => now, drivers,
  });

  if (result.status !== "done") throw underWay(ledger.email);
};
