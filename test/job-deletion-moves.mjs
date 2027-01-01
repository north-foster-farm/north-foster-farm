// A deletion meeting a live move (Account deletion, criteria 5 and 29):
// a rename of Pat's account to Robin's address, or a merge of Sam's
// account into Pat's, cut short, then the deletion of one of the
// addresses and the jobs run until it ends. Square and Resend answer
// from their recordings (test/fixtures/square/, test/fixtures/resend/),
// every Square request kept.

import assert from "node:assert/strict";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  mergeCustomer, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import { grantGiftCard } from "../netlify/functions/lib/credit.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { setGroupHost } from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import {
  getCustomer, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import {
  HOUR, MINUTE, NOW, PAT, ROBIN, SANDBOX, codesTo, cutWrite,
  deletionLettersTo, later, moneyKept, patOrder, recordOf, world,
} from "./job-deletion-kit.mjs";
import { reply } from "./recorded.mjs";
import { resendFake } from "./resend-fixture.mjs";

export const SAM = { name: "Sam Merging", email: "sam.merging@example.com" };
export const AMOUNT = 30_000;
export const SAM_AMOUNT = 10_000;
// The Square customers Pat's and Sam's orders name.
export const PAT_PROFILE = "CUSTOMER_ID_1";
export const SAM_PROFILE = "CUSTOMER_ID_2";
// Square's sandbox and a Resend audience, so both are asked: Resend
// only in production's context (lib/resend-guard.mjs).
export const MOVE_ENV = {
  ...SANDBOX, SITE_CONTEXT: "production", RESEND_API_KEY: "k",
  RESEND_AUDIENCE_ID: "aud",
};

// Square and Resend behind one fetch. Square answers a customer's
// delete and an email search (none found, so a move deletes or renames
// no Square customer of its own); anything else is unreachable.
// -> { square: the Square requests, "METHOD path", resend, fetchImpl }
export const network = (seeds) => {
  const resend = resendFake(seeds);
  const square = [];
  const fetchImpl = async (url, init = {}) => {
    const { hostname, pathname } = new URL(String(url));
    const method = init.method || "GET";

    if (hostname === "api.resend.com") return resend.fetchImpl(url, init);
    square.push(`${method} ${pathname}`);
    if (method === "DELETE" && pathname.startsWith("/v2/customers/")) {
      return reply("square", "customer-delete");
    }
    if (method === "POST" && pathname === "/v2/customers/search") {
      return reply("square", "customers-search-none");
    }
    throw new TypeError("fetch failed");
  };

  return { square, resend, fetchImpl };
};

// How many times Square was asked to delete customer `id`.
export const deletesOf = (w, id) => w.net.square
  .filter((asked) => asked === `DELETE /v2/customers/${id}`).length;

// Pat's account with `amount` of gift card money, an order naming
// PAT_PROFILE and a Farm News contact; for a merge, Sam's too, with
// `samAmount`, an order naming SAM_PROFILE, and vff hosted by Sam; for
// a rename, vff hosted by Pat.
export const moveWorld = async (t, kind, {
  amount = AMOUNT, samAmount = SAM_AMOUNT,
} = {}) => {
  const w = await world(t, {
    amount, orders: [patOrder("NFF-2610-PATA", { profile: PAT_PROFILE })],
  });
  const seeds = [{ email: PAT.email }];

  if (kind === "merge") {
    const order = patOrder("NFF-2610-SAMA", { profile: SAM_PROFILE });

    await saveCustomer(w.stores, {
      email: SAM.email, firstName: "Sam", lastName: "Merging", name: SAM.name,
    });
    if (samAmount) {
      await grantGiftCard(w.stores, SAM.email, {
        amount: samAmount, card: "2026-951", now: NOW,
      });
    }
    await saveOrder(w.stores, { ...order, customer: { firstName: "Sam",
      lastName: "Merging", name: SAM.name, email: SAM.email } }, NOW);
    seeds.push({ email: SAM.email });
  }
  await setGroupHost(w.stores, "vff", kind === "merge" ? SAM.email
    : PAT.email, { now: NOW });
  w.net = network(seeds);

  return w;
};

// Each move: its record, the address it moves from, its run, and
// whether a cut short run that saved its `start` has begun to move the
// account, so that `land` lands it. A rename has once its new record
// stands: before that its `recall` ends it `unstarted` (the rename's
// criterion 22). A merge has once its `start` saved.
export const MOVES = {
  rename: {
    path: `job/rename/${addressHash(PAT.email)}`, from: PAT.email,
    begun: async (w) => Boolean(await getCustomer(w.stores, ROBIN.email)),
    run: (w, stores) => renameCustomer(stores, PAT.email, ROBIN.email, {
      apply: true, by: "farmhand", runner: "cli", env: MOVE_ENV, now: NOW,
      mail: w.box.mail, fetchImpl: w.net.fetchImpl,
    }),
  },
  merge: {
    path: `job/merge/${addressHash(SAM.email)}`, from: SAM.email,
    begun: async () => true,
    run: (w, stores) => mergeCustomer(stores, SAM.email, PAT.email, {
      apply: true, by: "farmhand", env: MOVE_ENV, now: NOW, mail: w.box.mail,
      fetchImpl: w.net.fetchImpl,
    }),
  },
};

// The windows of a cut move, each a test of its live record (step 1 of
// the deletion): "started", its `start` saved (its answer kept as the
// record's `state`) and begun, so that `land` lands it and it can take
// the account away; "unstarted", no `start` saved, so that it holds no
// place.
const WINDOWS = {
  started: async (w, move, record) => (record.state ?? null) !== null
    && await move.begun(w),
  unstarted: async (w, move, record) => (record.state ?? null) === null,
};

// Every request of the world's own Square and Resend, the land step's
// moves' included, through `w.net.fetchImpl` as it stands. -> wire(w),
// which points the requests at `w` and answers it
export const netted = (s) => {
  const now = { w: null };

  s.mock.method(globalThis, "fetch", (...args) => now.w.net.fetchImpl(
    ...args));

  return (w) => {
    now.w = w;

    return w;
  };
};

// Every request to the world's own Square and Resend, never out.
// -> a maker of `moveWorld`'s worlds that points the requests at each
export const nettedWorlds = (s) => {
  const net = { fetch: null };

  s.mock.method(globalThis, "fetch", (...args) => net.fetch(...args));

  return async (...args) => {
    const w = await moveWorld(...args);

    net.fetch = w.net.fetchImpl;

    return w;
  };
};

// For each cut of the `kind` move, at every write and by "throw" and
// "lose", that leaves it live in `window` (a name, or a function of the
// world, the move and its record): `run(w, where)`, each world from
// `make` (moveWorld by default). Asserts some cut does, in `what`'s
// words when given.
export const inMoveWindows = async (t, kind, run, {
  window = "started", make = moveWorld, what = null, ...options
} = {}) => {
  const inWindow = typeof window === "function" ? window : WINDOWS[window];
  const move = MOVES[kind];
  const counting = await make(t, kind, options);
  const count = { n: 0 };
  let windows = 0;

  await move.run(counting, cutWrite(counting.stores, null, null, count))
    .catch(() => null);
  for (let n = 1; n <= count.n; n += 1) {
    for (const mode of ["throw", "lose"]) {
      const w = await make(t, kind, options);

      w.time(NOW);
      await move.run(w, cutWrite(w.stores, n, mode)).catch(() => null);

      const record = w.stores.jobs.data.get(move.path);

      if (!record || record.end
        || !(await inWindow(w, move, record))) {
        continue;
      }
      windows += 1;
      await run(w, `${kind} cut at write ${n} (${mode})`);
    }
  }
  assert.ok(windows > 0,
    what ?? `some cut leaves the ${kind} live, ${window}`);
};

// The jobs, hours on, until the deletion of `email` ends, if it has
// not. -> whether it ended
export const untilEnded = async (w, email, { env = MOVE_ENV } = {}) => {
  let ended = Boolean(recordOf(w.stores, email)?.end);

  for (const hours of [1, 2, 3, 5, 8]) {
    if (ended) break;

    const at = later(hours * HOUR + MINUTE);

    w.time(at);
    await runJobs(w.stores, {
      now: at, realNow: at, env, mail: w.box.mail,
      fetchImpl: w.net.fetchImpl,
    });
    ended = Boolean(recordOf(w.stores, email)?.end);
  }

  return ended;
};

// Who asks for a deletion: the farm's `customers forget`, or the
// customer's request as the account page makes it. Each with the
// terms' `by` its record holds.
export const ASKERS = {
  farm: { options: { by: "farmhand", runner: "cli" }, by: "farm" },
  customer: { options: {}, by: "customer" },
};

// The deletion of `email` asked by `who` a minute on, on `stores`.
// -> its answer, or { error }
export const askDeletion = (w, email, {
  env = MOVE_ENV, who = "farm", stores = w.stores,
} = {}) => {
  const when = later(MINUTE);

  w.time(when);

  return forgetCustomer(stores, email, {
    apply: true, ...ASKERS[who].options, env, now: when, mail: w.box.mail,
    fetchImpl: w.net.fetchImpl,
  }).catch((error) => ({ error }));
};

// The deletion of `email` asked by `who` (the farm by default) a
// minute on, then the jobs until it ends. -> { answer, ended }
export const deleteAt = async (w, email, { env = MOVE_ENV, who } = {}) => {
  const answer = await askDeletion(w, email, { env, who });

  return { answer, ended: await untilEnded(w, email, { env }) };
};

// The deletion of `from` followed a rename to `to` (Account deletion,
// criterion 29): it ended `moved`, sending nothing, and the deletion
// of `to`, its terms' `by` the same, ended done with the account
// there deleted, the one final email sent there and its gift card
// money (`amount`) on the new cards.
export const followedTo = async (w, where, { from, to, by, amount }) => {
  const first = w.stores.jobs.data.get(`job/deletion/${addressHash(from)}`);
  const next = w.stores.jobs.data.get(`job/deletion/${addressHash(to)}`);

  assert.deepEqual([first?.end?.status, first?.end?.reason],
    ["ended", "moved"], `${where}: the deletion named ended \`moved\``);
  assert.equal(next?.terms?.by, by,
    `${where}: the new address's deletion, by the same \`by\``);
  assert.equal(next?.end?.status, "done",
    `${where}: the new address's deletion done`);
  assert.equal(await getCustomer(w.stores, to), null,
    `${where}: no account at the new address`);
  assert.equal(deletionLettersTo(w, from), 0,
    `${where}: no deletion email to the address named`);
  assert.equal(deletionLettersTo(w, to), 1,
    `${where}: one deletion email, to the new address`);
  w.amount = amount;
  await moneyKept(w, where, { codes: codesTo(w, to) });
};
