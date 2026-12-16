// The world of the merge job's criteria tests (docs/resumable-jobs.md,
// "Merge", phase 4): a source account holding everything a merge
// moves (a perk, a buying group and the host of it, store credit and
// gift card money, help messages, links, a cart and orders paid
// through POST /api/orders against the recorded fake Square), a target
// account with a little of its own, the merge as the farm runs it, and
// what a test reads back.
//
// Seams assumed beyond the design's words, each named where it is used:
//
// - `customers merge --apply` still calls `mergeCustomer(stores, from,
//   into, { apply: true, ... })`, which now runs the job, and its dry
//   run stays as it is (the section: "The dry run stays outside the
//   job, as today");
// - the job's record is `job/merge/<addressHash(from)>`, as The record
//   has it for a job keyed on `addressHash(from)`;
// - a merge's claim and record times run on its `clock`, here held at
//   the test's `now`, so a lease, a consent event and a session all
//   share one clock, and a test ages a record by moving its claim's
//   `until` and its `updatedAt` back (`lapse`);
// - a merge takes `mail`, as the rename does, for its park's alert.

import assert from "node:assert/strict";

import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle } from "../netlify/functions/orders.mjs";
import {
  cancelOrder, mergeCustomer, refundOrder, renameCustomer,
} from "../netlify/functions/lib/admin.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { putAuth } from "../netlify/functions/lib/auth-records.mjs";
import {
  createSession, sessionFrom,
} from "../netlify/functions/lib/auth.mjs";
import {
  CREDIT, GIFT_CARD, creditBalance, getLedger, grantCredit, grantGiftCard,
  heldBy,
} from "../netlify/functions/lib/credit.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { auditLog } from "../netlify/functions/lib/group-log.mjs";
import {
  getGroupRecord, joinGroup, setGroupCode, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import { addPerk } from "../netlify/functions/lib/perks.mjs";
import {
  cartKey, customerKey, getCustomer, getOrder, ordersFor, saveCustomer,
  settledRefunds, supportKey,
} from "../netlify/functions/lib/records.mjs";
import * as squareApi from "../netlify/functions/lib/square.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { mailbox } from "./job-kit.mjs";
import { cutAt } from "./job-steps.mjs";
import { MORNING, SCHEDULE } from "./schedule-fixture.mjs";

export const TZ = "America/New_York";
// Tuesday 6 October 2026, 9:00 AM: every order is paid then.
export const NOW = instant("2026-10-06", 9, 0, TZ);
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
// An hour on, when the merge runs and every refund is asked for.
export const LATER = new Date(NOW.getTime() + HOUR);
// The account that goes, and the one kept.
export const FROM = "pat+old@example.com";
export const INTO = "pat@example.com";
export const BY = "farmhand";
export const GROUP = "vff";
export const GIFT_CODE = "GC-AAAA-BBBB";
export const SKU = "NFF-CHK-WHL-35-39";
export const ENV = {
  FARM_NOTIFICATIONS_EMAIL: "farm@example.com",
  DEV_NOTIFICATIONS_EMAIL: "dev@example.com",
  URL: "https://x",
  PICKUP_SCHEDULE: SCHEDULE,
  SQUARE_ENV: "fake",
  PAYPAL_ENV: "fake",
  SITE_CONTEXT: "dev",
};
// Each balance the source holds, in cents.
export const BALANCE = 1_000;
export const PRICE = 3_000;

const PICKUP = {
  method: "onfarm", date: "2026-10-07", onfarm: { window: MORNING },
};

// Square, at lib/square.mjs's surface (the fake under SQUARE_ENV fake),
// every refund asked of it noted in `w.asked`: { key, amount }, and
// `w.paying()` run once, if set, as the next payment is taken.
const spied = (w) => ({
  ...squareApi,
  createPayment: async (...args) => {
    const paying = w.paying;

    w.paying = null;
    if (paying) await paying();

    return squareApi.createPayment(...args);
  },
  refundPayment: (args, options) => {
    w.asked.push({ key: args.key, amount: args.amount });

    return squareApi.refundPayment(args, options);
  },
});

// A fresh world: the source FROM, a member and the host of GROUP, with
// a perk, `balances` cents each of store credit and gift card money
// ($10 unless a test says otherwise), a help
// message, a session, a sign-in link, an unsubscribe and a farm-news
// link and a cart; the target INTO with a record and nothing else.
export const world = async ({ balances = BALANCE } = {}) => {
  fakeSquare.forgetFake();

  const stores = testStores();
  const w = { stores, box: mailbox(), asked: [], ids: [], paying: null };

  w.square = spied(w);
  await setCount(stores, SKU, 20);
  await setGroupCode(stores, GROUP, { code: "GYM-2026", now: NOW });
  await saveCustomer(stores, { email: FROM, name: "Pat Old" });
  await saveCustomer(stores, { email: INTO, name: "Pat" });
  await joinGroup(stores, FROM, GROUP, { now: NOW });
  await setGroupHost(stores, GROUP, FROM, { now: NOW });
  await addPerk(stores, FROM, "free-delivery", { by: "cli", now: NOW });
  if (balances) {
    await grantCredit(stores, FROM, { amount: balances, now: NOW,
      from: { group: GROUP, round: "2026-09-27", kind: "host" } });
    await grantGiftCard(stores, FROM, { amount: balances, card: GIFT_CODE,
      now: NOW });
  }
  await stores.customers.set(supportKey(FROM, "m1"), { message: "Hi" });
  await stores.customers.set(cartKey(FROM), { payload: { lines: [] },
    savedAt: 1 });
  await putAuth(stores, "token/t1", { email: FROM, expires: 1 });
  await putAuth(stores, "unsub/u1", { email: FROM });
  await putAuth(stores, "news/n1", { email: FROM });

  const session = await createSession(stores, FROM, { now: NOW });

  w.cookie = `nff_session=${session.id}`;

  return w;
};

let submissions = 0;

// One order of a chicken for pickup, placed by FROM signed in: by card
// beside the balances `use` names, each paying $10 of it, or by the
// balances alone when `card` is false. The form names `email`, FROM
// unless a test says otherwise. -> its id.
export const place = async (w, { credit = false, gift = false,
  card = true, email = FROM, key = null } = {}) => {
  submissions += 1;

  const balances = (credit ? BALANCE : 0) + (gift ? BALANCE : 0);
  const res = await handle(new Request("http://x/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie: w.cookie },
    body: JSON.stringify({
      idempotencyKey: key || `00000000-0000-4000-9200-${
        String(submissions).padStart(12, "0")}`,
      attempt: 1,
      customer: {
        firstName: "Pat", lastName: "Example", email,
        phone: "401-555-0100", contact: "call",
      },
      lines: [{ sku: SKU, qty: 1 }],
      fulfilment: PICKUP,
      claimedTotal: card ? PRICE - balances : 0,
      payment: card ? { method: "card", sourceId: "cnon:card-nonce-ok" }
        : { method: "credit" },
      ...(balances ? { use: { credit, giftCard: gift } } : {}),
    }),
  }), {
    stores: w.stores, square: w.square, now: NOW, env: ENV,
    mail: w.box.mail, sleep: async () => {},
  });
  const text = await res.text();

  assert.equal(res.status, 200, text);

  const id = JSON.parse(text).orderId;

  w.ids.push(id);

  return id;
};

const unreached = async () => {
  throw new TypeError("fetch failed");
};

// The farm's `customers merge FROM INTO --apply` on the stores given
// (the world's own unless a test cuts them). Resend is not configured
// and Square is the fake, unless `env` and `fetchImpl` say otherwise.
export const merge = (w, { stores = w.stores, env = ENV, now = LATER,
  fetchImpl = unreached, apply = true, from = FROM, into = INTO,
  mail = w.box.mail } = {}) =>
  mergeCustomer(stores, from, into, { apply, by: BY, env, fetchImpl, now,
    mail, square: squareApi, clock: () => now });

// The farm's rename of FROM to `to`, on the stores given.
export const rename = (w, to, { stores = w.stores } = {}) => renameCustomer(
  stores, FROM, to, { apply: true, by: BY, env: ENV, now: LATER,
    fetchImpl: unreached, clock: () => LATER });

// A refund of all that is left of an order, as the farm asks.
export const refund = (w, id) => refundOrder(w.stores, id, {
  now: LATER, env: ENV, square: w.square,
});

// The farm's cancel of an order, its refund all that is left.
export const cancel = (w, id) => cancelOrder(w.stores, id, {
  now: LATER, env: ENV, square: w.square, mail: w.box.mail,
  reason: "sold-out",
});

// The merge's record, and the record at `path` (the merge's unless a
// test names another job's) aged by `ms` of real time.
export const PATH = `job/merge/${addressHash(FROM)}`;
export const jobOf = (w) => w.stores.jobs.get(PATH);
export const lapse = async (w, ms = 20 * SECOND, path = PATH) => {
  const record = await w.stores.jobs.get(path);

  if (!record) return;

  const back = (iso) => (iso ? new Date(Date.parse(iso) - ms).toISOString()
    : iso);

  await w.stores.jobs.set(path, {
    ...record, updatedAt: back(record.updatedAt),
    claim: record.claim ? { ...record.claim, until: back(record.claim.until) }
      : record.claim,
  });
};

// The session a request carrying `cookie` finds, an hour on.
export const sessionOf = (w, cookie) => sessionFrom(w.stores,
  new Request("https://x/", { headers: { cookie } }),
  { now: new Date(LATER.getTime() + HOUR) });

// What an account holds of a balance, and what an order holds on it.
export const balanceOf = (w, email, kind = CREDIT) =>
  creditBalance(w.stores, email, LATER, kind);
export const heldOn = async (w, email, id, kind = CREDIT) =>
  heldBy(await getLedger(w.stores, email), id, kind);
export { CREDIT, GIFT_CARD };

// The order's refunds that went back, summed.
export const refundedIn = async (w, id) =>
  settledRefunds(await getOrder(w.stores, id))
    .reduce((s, r) => s + r.amount, 0);

// GROUP's audit lines of each action, counted.
export const auditCounts = async (w) => {
  const counts = {};

  for (const line of await auditLog(w.stores, GROUP)) {
    counts[line.action] = (counts[line.action] || 0) + 1;
  }

  return counts;
};

// Each order the world placed, as the addresses it names: its
// customer's and the ledger's it spent (`creditFrom`).
export const namedBy = async (w) => {
  const named = [];

  for (const id of w.ids) {
    const order = await getOrder(w.stores, id);

    named.push([order?.customer?.email ?? null, order?.creditFrom ?? null]);
  }

  return named;
};

// Whether a cart stands at `email`: a tombstone is none (base property
// 38).
const cartStands = async (w, email) => {
  const value = await w.stores.customers.get(cartKey(email));

  return Boolean(value) && !tombstoned(value);
};

// What a merge leaves, as a test compares two worlds: each account's
// record (but its times), balances, orders, help messages, links and
// cart, GROUP's host, and its audit lines counted.
export const merged = async (w) => {
  const into = await getCustomer(w.stores, INTO);
  const support = (await w.stores.customers.list("support/"))
    .map((k) => k.key.split("/").pop()).sort();

  return {
    from: await getCustomer(w.stores, FROM),
    perks: (into?.perks || []).map((p) => p.type),
    group: into?.memberGroup?.id ?? null,
    host: (await getGroupRecord(w.stores, GROUP))?.host ?? null,
    audit: await auditCounts(w),
    credit: [await balanceOf(w, FROM), await balanceOf(w, INTO)],
    gift: [await balanceOf(w, FROM, GIFT_CARD),
      await balanceOf(w, INTO, GIFT_CARD)],
    grants: (await getLedger(w.stores, INTO)).entries.length,
    orders: [(await ordersFor(w.stores, FROM)).length,
      (await ordersFor(w.stores, INTO)).length],
    support,
    links: [(await w.stores.auth.get("unsub/u1"))?.email ?? null,
      (await w.stores.auth.get("news/n1"))?.email ?? null,
      (await w.stores.auth.get("token/t1"))?.email ?? null],
    cart: [await cartStands(w, FROM), await cartStands(w, INTO)],
    named: await namedBy(w),
  };
};

// Every line logged while a test runs, its console quiet. -> the lines.
export const listen = (t) => {
  const lines = [];

  for (const level of ["log", "info", "warn", "error"]) {
    t.mock.method(console, level, (...args) => {
      lines.push(args.map(String).join(" "));
    });
  }

  return lines;
};

// The lines that parse, as objects.
export const parsed = (lines) => lines.flatMap((line) => {
  try {
    return [JSON.parse(line)];
  } catch {
    return [];
  }
});

// --- A merge cut short, shared by the window's tests -----------------

// A minute after the merge: when the customer acts in the window.
export const SOON = new Date(LATER.getTime() + MINUTE);
// Past the farm's 2 minute lease, which a run that died never gave up.
export const DEAD = 3 * MINUTE;

// The merge's steps, in order, and each cut by a throw and by a lost
// answer, the run gone after it, on the write that marks it done.
export const STEPS = ["freeze", "perks", "clear-perks", "group", "hosts",
  "copy", "drop-ledger", "orders", "cards", "support", "auth", "cart",
  "resend", "square", "log", "drop-record"];
// The write that marks the last step done may be the one that ends the
// job, so a cut there may open no window. Criterion 19 cuts
// `drop-record` at its delete instead.
export const WINDOWS = STEPS.slice(0, -1).flatMap((step) => ["throw", "lose"]
  .map((mode) => ({ step, mode, name: `cut at \`${step}\` (${mode})` })));

// The writes a dying store refuses.
const WRITES = ["set", "create", "swap", "delete"];

// `store` with the first write `state.hit(method, key, value)` picks
// landing and its answer lost, and every write after it, to any store
// `state` is shared with, refused: a run that died there.
const dying = (store, state) => ({
  ...store,
  ...Object.fromEntries(WRITES.map((method) => [method,
    async (key, value, ...rest) => {
      if (state.dead) throw new Error(`${method} ${key}: the run is gone`);

      const answer = await store[method](key, value, ...rest);

      if (state.hit(method, key, value)) {
        state.dead = true;
        throw new Error(`${method} ${key}: answer lost`);
      }

      return answer;
    }])),
});

// `stores` dying at the write `hit` picks.
export const lostAt = (stores, hit) => {
  const state = { dead: false, hit };

  return Object.fromEntries(Object.entries(stores).map(([name, store]) =>
    [name, typeof store?.get === "function" ? dying(store, state) : store]));
};

// Whether a write marks `step` done on the merge's record.
const marks = (step) => (method, key, value) => key === PATH
  && Boolean(value?.steps?.[step]?.doneAt);

// The farm's merge cut short at `step` by `mode`.
export const cutShort = (w, { step, mode, now = LATER }) => merge(w, {
  now,
  stores: mode === "throw" ? cutAt(w.stores, PATH, step, "throw")
    : lostAt(w.stores, marks(step)),
}).catch(() => null);

// The farm's rerun, once the cut run's claim has lapsed.
export const finish = async (w) => {
  await lapse(w, DEAD);
  await merge(w).catch(() => null);
};

export const live = (record) => Boolean(record && !record.end);
export const ended = (record) => !live(record);

// --- Tombstones (base property 38) ------------------------------------

// Whether `value` is a tombstone exactly as the base writes one:
// `{ tombstone: true, at, by }` and nothing else, `at` an ISO time and
// `by` the job's name (`by` given) or any name.
export const tombstoned = (value, by = null) => Boolean(value)
  && JSON.stringify(Object.keys(value).sort())
    === JSON.stringify(["at", "by", "tombstone"])
  && value.tombstone === true && typeof value.by === "string"
  && (by === null || value.by === by) && typeof value.at === "string"
  && new Date(Date.parse(value.at) || 0).toISOString() === value.at;

// Whether the customers store holds a tombstone the job `by` wrote at
// `key`, as a job ends a record, a ledger or a member code's index.
export const endedAt = (w, key, by = "merge") => tombstoned(
  w.stores.customers.data.get(key), by);

// Whether `key` holds no record, as every read takes it: nothing there,
// or a tombstone.
export const absentAt = (w, key) => {
  const value = w.stores.customers.data.get(key);

  return value === undefined || tombstoned(value);
};

// The write that ends the record at `email`: its swap to a tombstone,
// as a pick of `lostAt` (method, key, value).
export const endsRecordOf = (email) => (_method, key, value) =>
  key === customerKey(email) && tombstoned(value);
