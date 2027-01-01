// The world of the phase 3 criteria tests for #1044, the email change and
// the farm's rename on the job base (docs/resumable-jobs.md, "Email
// change and the farm's rename"): Pat's account at OLD with farm credit,
// gift card money, an order paid in part from it, help messages, links,
// a limit and a cart, and the customer's change, the farm's command and
// the jobs run around it. Used by test/job-rename.test.mjs,
// test/job-rename-2.test.mjs to test/job-rename-6.test.mjs.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { handle as account } from "../netlify/functions/account.mjs";
import { handle as auth } from "../netlify/functions/auth.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { renameCustomer } from "../netlify/functions/lib/admin.mjs";
import {
  createSession, sessionFrom, sessionKey,
} from "../netlify/functions/lib/auth.mjs";
import { putAuth } from "../netlify/functions/lib/auth-records.mjs";
import {
  GIFT_CARD, creditBalance, creditKey, getLedger, grantCredit,
  grantGiftCard, markTold, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import { refOf } from "../netlify/functions/lib/group-log.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  customerKey, deleteByEmail, getCustomer, getOrder, ordersFor, saveCustomer,
  saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { TODAY, TZ, at } from "./giftcard-world.mjs";
import { cliEnv } from "./job-cardsend-kit.mjs";
import {
  CARD as BY_CARD, ENV as SHOP, order,
} from "./job-checkout-kit.mjs";
import { mailbox, snapshot } from "./job-kit.mjs";
import { counted, cutWrite, heldClock } from "./job-steps.mjs";
import { movedBeforeBase } from "./ledger-move.mjs";

export const OLD = "pat.moving@example.com";
export const NEW = "pat.moved@example.com";
export const OTHER = "sam.other@example.com";
export const ORDER = "NFF-2610-A";
const CARD = "GC-4M7Q-2K9D";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
// Tuesday 6 October 2026, 10:00 AM at the farm: no 7 AM sweep runs.
export const NOW = at(TODAY, 10);
export const later = (ms, from = NOW) => new Date(from.getTime() + ms);

// The repo's Square fake, Resend unconfigured: nothing leaves.
export const ENV = cliEnv;
// What Pat holds once the order's $5 is spent: $10 of farm credit and
// the $25 card.
export const HELD = { credit: 1_000, giftCard: 2_500 };
const NONE = { credit: 0, giftCard: 0 };

export const pathOf = (from = OLD) => `job/rename/${addressHash(from)}`;
export const keyOf = (from = OLD) => addressHash(from);
export const recordOf = (stores, from = OLD) =>
  stores.jobs.data.get(pathOf(from)) || null;

// The rename job, found by its name among the jobs the jobs run
// resumes.
export const renameJob = async () => {
  const { JOBS } = await import("../netlify/functions/lib/jobs.mjs");
  const job = JOBS.find((j) => j.name === "rename");

  assert.ok(job, "lib/jobs.mjs JOBS holds the rename job");

  return job;
};

export const balances = async (stores, email) => ({
  credit: await creditBalance(stores, email, NOW),
  giftCard: await creditBalance(stores, email, NOW, GIFT_CARD),
});

// Pat at OLD. `empty`: no ledger at all.
// -> the world { t, stores, box, session, time, empty }
export const world = async (t, { empty = false } = {}) => {
  const time = heldClock(t, NOW);
  const stores = testStores();

  time(NOW);
  await saveCustomer(stores, {
    email: OLD, name: "Pat Example", firstName: "Pat", lastName: "Example",
    avatar: "chick",
  });

  const session = await createSession(stores, OLD, { now: NOW });

  if (!empty) {
    await grantCredit(stores, OLD, {
      amount: 1_500, from: { group: "vff", round: "2026-09-27", kind: "host" },
      now: NOW, timeZone: TZ,
    });
    // Told already, so no jobs run emails the account about it.
    await markTold(stores, OLD, "vff/2026-09-27/host", NOW);
    await grantGiftCard(stores, OLD, { amount: 2_500, card: CARD, now: NOW });
    await spendCredit(stores, OLD, { orderId: ORDER, amount: 500, now: NOW });
  }
  await saveOrder(stores, {
    id: ORDER, status: "fulfilled", submittedAt: NOW.toISOString(),
    customer: { name: "Pat Example", email: OLD, phone: "" },
    lines: [], totals: { total: 700 },
    ...(empty ? {} : { creditFrom: OLD }),
  }, NOW);
  await putAuth(stores, "unsub/u1", { email: OLD });
  await putAuth(stores, "news/n1", { email: OLD });
  await stores.customers.set(`support/${addressHash(OLD)}/m1`, {
    email: OLD, message: "A question",
  });
  await stores.auth.set(`change-rate/${OLD}`, { times: [NOW.getTime()] });
  await stores.customers.set(`cart/${addressHash(OLD)}`, {
    payload: null, savedAt: 1,
  });

  return { t, stores, box: mailbox(), session, time, empty };
};

export const post = (path, body, cookie) => new Request(`https://x${path}`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json", "sec-fetch-site": "same-origin",
    ...(cookie ? { Cookie: `nff_session=${cookie}` } : {}),
  },
  body: JSON.stringify(body),
});

export const answerOf = async (res) => ({
  status: res.status, body: await res.json().catch(() => null),
  cookie: res.headers.get("set-cookie"),
});

export const addressed = (m, email) => [m.to].flat()
  .some((a) => String(a).toLowerCase().includes(email));
export const mailTo = (w, email) => w.box.sent
  .filter((m) => addressed(m, email));
// How many different emails went to `email`: a retry under the same
// idempotency key is the same email.
export const lettersTo = (w, email) => new Set(mailTo(w, email)
  .map((m) => m.idempotencyKey || m.subject)).size;

// POST /api/account/email from Pat's session. -> { status, body }
export const askChange = (w, { to = NEW, when = NOW, mail = w.box.mail,
  stores = w.stores, env = ENV } = {}) => {
  w.time(when);

  return account(post("/api/account/email", { email: to }, w.session.id),
    { stores, env, now: when, mail }).then(answerOf);
};

// The token of the last link mailed to `to`.
export const tokenTo = (w, to = NEW) => {
  const [link] = mailTo(w, to).at(-1).text.match(/https:\S+/);

  return new URL(link).searchParams.get("token");
};

// POST /api/auth/verify with the last link to NEW, from `session`'s
// browser when given. -> { status, body, cookie }
export const follow = (w, { when = NOW, mail = w.box.mail,
  stores = w.stores, env = ENV, token = tokenTo(w), session = null } = {}) => {
  w.time(when);

  return auth(post("/api/auth/verify", { token }, session?.id),
    { stores, env, now: when, mail }).then(answerOf);
};

// POST /api/auth/request: a sign-in or sign-up link asked for `email`.
// -> { status, body }
export const askLink = (w, email, when = NOW) => {
  w.time(when);

  return auth(post("/api/auth/request", { email }),
    { stores: w.stores, env: ENV, now: when, mail: w.box.mail })
    .then(answerOf);
};

// The session id a verify answer's cookie names, or null.
export const cookieId = (answer) =>
  (String(answer.cookie).match(/nff_session=([^;,]+)/) || [])[1] || null;

// A value a job ended (base property 38, 2026-12-16): read as absent.
export const isTombstone = (value) => value?.tombstone === true;

// The record under `key` in `store` a tombstone of exactly the form base
// property 38 gives, `{ tombstone: true, at, by }`, `at` an ISO time and
// `by` the job's name, and nothing more.
export const tombstoneAt = (store, key, by, where) => {
  const value = store.data.get(key);

  assert.deepEqual(Object.keys(value ?? {}).sort(), ["at", "by", "tombstone"],
    `${where}: a tombstone, nothing more`);
  assert.deepEqual([value.tombstone, value.by], [true, by],
    `${where}: ended by the ${by}`);
  assert.equal(Number.isNaN(Date.parse(value.at)) ? null
    : new Date(value.at).toISOString(), value.at, `${where}: at an ISO time`);
};

// Where the move stands (criterion 30): "moving" from `freeze` until
// `drop-ledger`, "before" with the old ledger standing unfrozen, and
// "after" once it is gone or ended.
export const bandOf = (w) => {
  const old = w.stores.customers.data.get(creditKey(OLD));
  const fresh = w.stores.customers.data.get(creditKey(NEW));

  if (old?.movingTo || fresh?.movingFrom) return "moving";

  return old && !isTombstone(old) ? "before" : "after";
};

// Whether OLD is closed (criterion 23): a live rename record keyed on
// it, and the new record standing.
export const closedNow = async (w) => {
  const record = recordOf(w.stores);

  return Boolean(record && !record.end && await getCustomer(w.stores, NEW));
};

// The customer's change: the link asked for and followed.
export const change = async (w, options = {}) => {
  const asked = await askChange(w, options);

  assert.equal(asked.status, 200, "the link is sent");

  return follow(w, options);
};

// `bin/nff customers rename OLD NEW --apply`, `--resume` when asked.
// -> { value } or { error }
export const asFarm = (w, { when = NOW, env = ENV, resume = false,
  stores = w.stores, from = OLD, to = NEW, mail = w.box.mail,
  services = {} } = {}) => {
  w.time(when);

  return renameCustomer(stores, from, to, {
    apply: true, by: "farmhand", runner: "cli", env, now: when, mail,
    ...services,
    ...(resume ? { resume: true } : {}),
  }).then((value) => ({ value }), (error) => ({ error }));
};

// `w`'s stores with the old record's end landed and its answer lost,
// its delete or its swap to a tombstone, and every write after it, in
// any store, refused: a rename cut between ending the old record and
// clearing the new record's tag (criterion 28).
export const endLost = (w) => {
  let ended = false;
  const wrap = (store) => Object.fromEntries(["set", "create", "swap",
    "delete"].map((method) => [method, async (key, value, ...rest) => {
    if (ended) throw new Error(`${method} ${key}: refused`);

    const answer = await store[method](key, value, ...rest);

    if (key === customerKey(OLD) && (method === "delete"
      || (isTombstone(value) && answer !== false))) {
      ended = true;
      throw new Error(`${method} ${key}: answer lost`);
    }

    return answer;
  }]));

  return Object.fromEntries(Object.entries(w.stores).map(([name, store]) => [
    name, store?.data instanceof Map ? { ...store, ...wrap(store) } : store,
  ]));
};

// The jobs run at `when`.
export const jobsAt = (w, when, { env = ENV, mail = w.box.mail } = {}) => {
  w.time(when);

  return runJobs(w.stores, { now: when, realNow: when, env, mail });
};

// The text holds no full address of these.
export const holdsNone = (text, emails, what) => {
  const lower = String(text).toLowerCase();

  for (const email of emails) {
    assert.ok(!lower.includes(email),
      `${what} holds no full address (${maskEmail(email)})`);
  }
};

// The rename as an uncut one leaves it: one record at NEW and none at
// OLD, every grant once at NEW, the order once at NEW, the messages,
// links, limit and cart at NEW, the old session ended, `notices` emails
// to OLD (at most one when not given), and nothing stored naming OLD.
export const moved = async (w, where, { notices = null } = {}) => {
  const { stores } = w;
  const record = await getCustomer(stores, NEW);
  const ledger = await getLedger(stores, NEW);

  assert.equal(await getCustomer(stores, OLD), null, `${where}: none at OLD`);
  assert.equal(record?.avatar, "chick", `${where}: the record at NEW`);
  assert.equal(record.renamedFrom, undefined, `${where}: unmarked`);
  assert.deepEqual(await balances(stores, NEW), w.empty ? NONE : HELD,
    `${where}: the balance at NEW`);
  assert.deepEqual(await balances(stores, OLD), NONE,
    `${where}: none left at OLD`);
  // A tombstone replaces only a ledger that stood (base property 38):
  // none in an empty account, nor where a rename before the base moved
  // the ledger away (`ledgerGone`).
  if (w.empty || w.ledgerGone) {
    assert.equal(stores.customers.data.get(creditKey(OLD)), undefined,
      `${where}: no ledger at OLD, none written`);
  } else {
    tombstoneAt(stores.customers, creditKey(OLD), "rename",
      `${where}: the ledger at OLD`);
  }
  tombstoneAt(stores.customers, customerKey(OLD), "rename",
    `${where}: the record at OLD`);
  // The cart at OLD ends as a tombstone too, never a delete and never an
  // empty cart (base property 38, rename step 10, 2026-12-16).
  tombstoneAt(stores.customers, `cart/${addressHash(OLD)}`, "rename",
    `${where}: the cart at OLD`);
  assert.equal(ledger.entries.length, w.empty ? 0 : 2,
    `${where}: every grant once`);
  assert.deepEqual((await ordersFor(stores, NEW)).map((o) => o.id), [ORDER],
    `${where}: the order once at NEW`);
  assert.deepEqual(await ordersFor(stores, OLD), [], `${where}: none at OLD`);

  const order = await getOrder(stores, ORDER);

  assert.equal(order.customer.email, NEW, `${where}: the order re-addressed`);
  if (!w.empty) {
    assert.equal(order.creditFrom, NEW, `${where}: its creditFrom with it`);
  }
  assert.ok(await stores.customers.get(`support/${addressHash(NEW)}/m1`),
    `${where}: the help message`);
  assert.equal((await stores.auth.get("unsub/u1"))?.email, NEW,
    `${where}: the links`);
  assert.ok(await stores.auth.get(`change-rate/${NEW}`), `${where}: limit`);
  assert.ok(await stores.customers.get(`cart/${addressHash(NEW)}`),
    `${where}: the cart`);
  assert.equal(await stores.auth.get(sessionKey(w.session.id)), null,
    `${where}: the old session ended`);
  if (notices === null) {
    assert.ok(lettersTo(w, OLD) <= 1, `${where}: at most one notice`);
  } else {
    assert.equal(lettersTo(w, OLD), notices, `${where}: ${notices} notice`);
  }

  const { customers, auth: links, orders } = stores;

  holdsNone(snapshot({ customers, links, orders }), [OLD],
    `${where}: the stores`);
};

const ROOT = new URL("../", import.meta.url);

// The farm's real commands: each `group action` bin/nff switches on or
// names in its usage.
export const realCommands = () => {
  const text = readFileSync(new URL("bin/nff", ROOT), "utf8");

  return new Set([
    ...[...text.matchAll(/case "([a-z-]+ [a-z-]+)"/g)].map((m) => m[1]),
    ...[...text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)].map((m) => m[1]),
  ]);
};

// The farm's alerts of `kind` (Site alert: <kind>).
export const alertsOf = (w, kind) => w.box.sent
  .filter((m) => addressed(m, cliEnv.DEV_NOTIFICATIONS_EMAIL)
    && String(m.subject) === `Site alert: ${kind}`);

// Criterion 25, the whole alert: no row, field or line of an alert of
// `kind`, as mailed, as stored in the jobs store and as logged
// (`lines`, from logsOf), gives `customers rename`, and each
// `jobs resume|drop rename` it gives takes the key.
export const wholeAlert = (w, kind, lines = []) => {
  const mailed = alertsOf(w, kind);
  const stored = [...w.stores.jobs.data]
    .filter(([key, value]) => key.startsWith("health/")
      && JSON.stringify(value).includes(kind))
    .map(([, value]) => value);
  const logged = lines.filter((line) => line.includes(kind));
  const keyed =
    /jobs (?:resume|drop) rename (&lt;key&gt;|<key>|[^\s`"\\,)<.&]+)/g;

  assert.ok(mailed.length > 0, `${kind}: an alert`);
  for (const seen of [...mailed, ...stored, ...logged]) {
    const all = typeof seen === "string" ? seen : JSON.stringify(seen);

    assert.doesNotMatch(all, /customers rename/,
      `${kind}: no \`customers rename\` in any row, field or line`);
    for (const [, key] of all.matchAll(keyed)) {
      assert.ok([keyOf(OLD), "<key>", "&lt;key&gt;"].includes(key),
        `${kind}: ${key} is the job's key`);
    }
  }
};

export const textOf = (m) =>
  `${m.subject || ""}\n${m.text || ""}\n${m.html || ""}`;

// Resend and Square, each refusing: the rename's outside steps fail.
export const unreachable = {
  news: { moveContact: async () => {
    throw new Error("Resend 503");
  } },
  square: { renameCustomerEmail: async () => {
    throw new Error("Square 401");
  } },
};

export const THIRD = "pat.third@example.com";
export const SAM_HELD = { credit: 700, giftCard: 0 };

// The session `id` names, as a request carrying its cookie finds it at
// `when`: sessionFrom's answer, or null.
export const sessionAt = (stores, id, when = later(HOUR)) => sessionFrom(
  stores, new Request("https://x/", {
    headers: { cookie: `nff_session=${id}` },
  }), { now: when });

// Someone's account at `email`: a record, farm credit told, an order,
// a help message, a cart and a session. -> the session
export const accountAt = async (w, email, name = "Sam Other") => {
  const { stores } = w;
  const [firstName, lastName] = name.split(" ");
  const hash = addressHash(email);

  await saveCustomer(stores, {
    email, name, firstName, lastName, avatar: "hen",
  });
  await grantCredit(stores, email, {
    amount: SAM_HELD.credit, now: NOW, timeZone: TZ,
    from: { group: "vff", round: "2026-09-27", kind: "host" },
  });
  await markTold(stores, email, "vff/2026-09-27/host", NOW);
  await saveOrder(stores, {
    id: `NFF-2610-${hash.slice(0, 4)}`, status: "fulfilled",
    submittedAt: NOW.toISOString(), customer: { name, email, phone: "" },
    lines: [], totals: { total: 400 },
  }, NOW);
  await stores.customers.set(`support/${hash}/m9`, {
    email, message: "Their own question",
  });
  await stores.customers.set(`cart/${hash}`, {
    payload: { theirs: true }, savedAt: 9,
  });

  return createSession(stores, email, { now: NOW });
};

// The account at `email` as it stands now. -> `check(where)`, which
// asserts its record, balance, orders and session are still so.
export const standing = async (w, email, session) => {
  const read = async () => ({
    record: JSON.stringify(await getCustomer(w.stores, email)),
    balance: await balances(w.stores, email),
    orders: (await ordersFor(w.stores, email)).map((o) => o.id),
  });
  const was = await read();

  return async (where) => {
    assert.deepEqual(await read(), was, `${where}: whole at its address`);
    assert.equal((await sessionAt(w.stores, session.id))?.email, email,
      `${where}: its session its own`);
  };
};

// A rename cut short before the base: its new record marked
// `renamedFrom`, and no job record. `how`: "same", cut once the ledger
// and orders moved, the old record standing; "gone", cut once the old
// record went, before the mark was cleared.
export const markedBefore = async (w, how) => {
  const { stores } = w;
  const pat = await getCustomer(stores, OLD);

  if (how === "same") {
    const order = await getOrder(stores, ORDER);

    await movedBeforeBase(stores, OLD, NEW, { now: NOW });
    w.ledgerGone = true;
    await saveOrder(stores, {
      ...order, creditFrom: NEW, customer: { ...order.customer, email: NEW },
    }, NOW);
    await deleteByEmail(stores, OLD, ORDER);
  } else {
    assert.equal((await asFarm(w)).error, undefined, "moved");
    stores.jobs.data.delete(pathOf());
  }
  await saveCustomer(stores, {
    ...await getCustomer(stores, NEW) || { ...pat, email: NEW },
    renamedFrom: refOf(OLD),
  });
};

// Whether the rename's job ran its Resend or its Square step.
export const outsideRan = (w) => {
  const steps = recordOf(w.stores)?.steps || {};

  return Boolean(steps.resend?.doneAt || steps.square?.doneAt);
};

// How many writes the customer's change makes, unbroken.
const changeWrites = async () => {
  const w = await world(null);
  const { stores, count } = counted(w.stores);

  assert.equal((await askChange(w)).status, 200);
  await follow(w, { stores, session: w.session });

  return count.n;
};

// Every way to cut the change: at each of its writes, refused or with
// its answer lost.
export const cuts = async () => {
  const n = await changeWrites();

  return Array.from({ length: n }, (_, i) => i + 1)
    .flatMap((at) => [{ at, mode: "throw" }, { at, mode: "lose" }]);
};

// Pat's change, followed from Pat's session, cut by `cut`. -> the
// verify answer, a crash as status 500
export const cutChange = async (w, { at, mode }) => {
  assert.equal((await askChange(w)).status, 200, "the link goes");

  return follow(w, {
    stores: cutWrite(w.stores, at, mode), session: w.session,
  }).catch((error) => ({ status: 500, body: null, error }));
};

// The window's worlds (criterion 23): for each cut that leaves OLD
// closed, `run(w, where, answer, extra)`, `extra` what `setup(w)` gave
// before the change. Asserts some cut does.
export const inEachWindow = async (t, setup, run) => {
  let windows = 0;

  for (const cut of await cuts()) {
    const w = await world(t);
    const extra = await setup(w);
    const answer = await cutChange(w, cut);

    if (await closedNow(w)) {
      windows += 1;
      await run(w, `cut at write ${cut.at} (${cut.mode})`, answer, extra);
    }
  }
  assert.ok(windows > 0, "some cut leaves OLD closed");
};

// POST /api/orders with `payload` at `when`, from `session`'s browser
// when given, the fakes or `drivers` paying. -> { status, data }
export const placeAt = async (w, payload, when, {
  session = null, sleep = async () => {}, ...drivers
} = {}) => {
  w.time(when);

  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(session ? { cookie: `nff_session=${session.id}` } : {}),
    },
    body: JSON.stringify(payload),
  }), {
    stores: w.stores, now: when, mail: w.box.mail, sleep,
    // The shop's, and the secret a card's code is drawn under.
    env: { ...SHOP, GIFT_CARD_CODE_SECRET: cliEnv.GIFT_CARD_CODE_SECRET },
    ...drivers,
  });

  return { status: res.status, data: await res.json().catch(() => null) };
};

// One chicken, or `lines`, by card, naming `email`, `use` its balance,
// the page claiming `claimedTotal` ($30, or $20 with $10 of credit off,
// when not given).
export const orderAt = (w, email, when, {
  use = null, claimedTotal = use ? 2_000 : 3_000, lines = null, ...options
} = {}) => placeAt(w, order(randomUUID(), {
  email, payment: BY_CARD, claimedTotal, ...(lines ? { lines } : {}),
  ...(use ? { use } : {}),
}), when, options);
