// The world of the phase 6 criteria tests for #1044, account deletion
// on the job base (docs/resumable-jobs.md, "Account deletion and its
// gift cards"): Pat's account with gift card money, the account page's
// request, the farm's `customers forget --apply`, the jobs run, and the
// mail, Square and clock around them, and the window the deletion
// closes the address for. Used by test/job-deletion.test.mjs to
// test/job-deletion-3.test.mjs.

import assert from "node:assert/strict";

import { handle } from "../netlify/functions/account.mjs";
import { handle as auth } from "../netlify/functions/auth.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import {
  cardBalance, findByCode, getCard, issueCard, redeemCard, reportCards,
} from "../netlify/functions/lib/giftcards.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { saveCustomer, saveOrder } from "../netlify/functions/lib/records.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import * as recordedSquare from "../netlify/functions/lib/fake-square.mjs";
import { ROTATED, cliEnv } from "./job-cardsend-kit.mjs";
import { faultyStore, mailbox, snapshot } from "./job-kit.mjs";
import {
  addressed, answerOf, cookieId, isTombstone, post, realCommands,
  sessionAt, tombstoneAt,
} from "./job-rename-kit.mjs";
import {
  byValue, cutAt as cutStepAt, eachStore, stepsDone as stepsDoneAt,
  takenOverAt as takenOverStepAt,
} from "./job-steps.mjs";
import {
  SKU, TODAY, at, body, env as shopEnv, item,
} from "./giftcard-world.mjs";
import { reply } from "./recorded.mjs";

export const PAT = { name: "Pat Example", email: "pat.deleting@example.com" };
export const BEA = { name: "Bea Buyer", email: "bea.giver@example.com" };
export const ROBIN = {
  name: "Robin Recipient", email: "robin.gets@example.com",
};

// James's final message (2026-12-15, #1044), never edited.
export const FINAL = "There was a problem deleting your account. The NFF " +
  "team has been notified, and your request will be handled as soon as " +
  "possible. You'll receive one final email from us confirming that your " +
  "account has been deleted. If you have questions in the meantime, get " +
  "in touch.";
export const ALREADY = "Your account is already being deleted.";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
// Tuesday 6 October 2026, 10:00 AM at the farm: no 7 AM sweep runs.
export const NOW = at(TODAY, 10);
export const later = (ms, from = NOW) => new Date(from.getTime() + ms);

// Square reached through fetch, as in production, so a test can make it
// unreachable. Its one answer is the recorded DELETE /v2/customers.
export const SANDBOX = {
  ...cliEnv, SQUARE_ENV: "sandbox", SQUARE_ACCESS_TOKEN: "test-token",
  SQUARE_LOCATION_ID: "LOCATION_ID_1",
};
export const PROFILE = "CUSTOMER_ID_1";

export const pathOf = (email = PAT.email) =>
  `job/deletion/${addressHash(email)}`;
export const keyOf = (email = PAT.email) => addressHash(email);
export const recordOf = (stores, email = PAT.email) =>
  stores.jobs.data.get(pathOf(email)) || null;

// The deletion job, found by its name among the jobs the jobs run
// resumes.
export const deletionJob = async () => {
  const { JOBS } = await import("../netlify/functions/lib/jobs.mjs");
  const job = JOBS.find((j) => j.name === "deletion");

  assert.ok(job, "lib/jobs.mjs JOBS holds the deletion job");

  return job;
};

// The real clock held, and moved only when told, so a lease and a
// business time agree: one per test, set back to NOW by each world.
// With no test, the clock is left alone. -> move(when)
const CLOCKS = new WeakMap();
const holdClock = (t) => {
  if (!t) return () => {};
  if (!CLOCKS.has(t)) {
    t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
    CLOCKS.set(t, (next) => t.mock.timers.setTime(next.getTime()));
  }

  return CLOCKS.get(t);
};

// Pat's account: a customer record, a session and, with `amount`, that
// much gift card money from a card added to it. `orders` are saved as
// Pat's. -> the world { t, stores, box, session, source, amount, time }
export const world = async (t, { amount = 0, orders = [] } = {}) => {
  const time = holdClock(t);

  time(NOW);
  const stores = testStores();

  await saveCustomer(stores, {
    email: PAT.email, firstName: "Pat", lastName: "Example", name: PAT.name,
  });

  const session = await createSession(stores, PAT.email, { now: NOW });
  let source = null;

  if (amount) {
    const { card, code } = await issueCard(stores, { amount, now: NOW });

    await redeemCard(stores, { code, email: PAT.email, now: NOW });
    source = card.number;
  }
  for (const order of orders) await saveOrder(stores, order, NOW);

  return { t, stores, box: mailbox(), session, source, amount, time };
};

// An order of Pat's, fulfilled unless `status` says, and with a Square
// profile when `profile`.
export const patOrder = (id, { status = "fulfilled", profile = null,
  returns = undefined } = {}) => ({
  id, status, submittedAt: NOW.toISOString(),
  customer: { firstName: "Pat", lastName: "Example", name: PAT.name,
    email: PAT.email },
  lines: [{ sku: "EGG", label: "Eggs", qty: 1, unitPrice: 700,
    lineTotal: 700 }],
  totals: { subtotal: 700, total: 700 },
  ...(profile ? { square: { squareOrderId: `SQ-${id}`,
    customerId: profile } } : {}),
  ...(returns ? { returns } : {}),
});

// POST /api/account/delete, as the account page sends it.
// -> { status, message }
export const ask = async (w, {
  env = cliEnv, mail = w.box.mail, when = NOW, stores = w.stores,
} = {}) => {
  w.time(when);

  const res = await handle(new Request("https://x/api/account/delete", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "sec-fetch-site": "same-origin",
      cookie: `nff_session=${w.session.id}`,
    },
    body: JSON.stringify({ email: PAT.email }),
  }), { stores, env, now: when, mail });
  const data = await res.json().catch(() => ({}));

  return { status: res.status, message: data.message };
};

// The customer's deletion called as the account page calls it, with
// the answer the page reads. -> forgetCustomer's answer
export const asCustomer = (w, {
  env = cliEnv, mail = w.box.mail, when = NOW, stores = w.stores,
} = {}) => {
  w.time(when);

  return forgetCustomer(stores, PAT.email, {
    apply: true, env, now: when, mail,
  });
};

// `bin/nff customers forget <email> --apply`, `--resume` when asked.
export const asFarm = (w, {
  env = cliEnv, mail = w.box.mail, when = NOW, resume = false,
  stores = w.stores,
} = {}) => {
  w.time(when);

  return forgetCustomer(stores, PAT.email, {
    apply: true, env, now: when, mail, by: "farmhand", runner: "cli",
    ...(resume ? { resume: true } : {}),
  });
};

// The jobs run at `when`.
export const jobsAt = (w, when, { env = cliEnv, mail = w.box.mail } = {}) => {
  w.time(when);

  return runJobs(w.stores, {
    now: when, realNow: when, env, mail, square: recordedSquare,
  });
};


// The emails to `email`, and how many different emails they are: a
// retry under the same idempotency key is the same email.
export const mailTo = (w, email = PAT.email) => w.box.sent
  .filter((m) => addressed(m, email));
export const lettersTo = (w, email = PAT.email) => new Set(mailTo(w, email)
  .map((m) => m.idempotencyKey || m.subject)).size;

// The deletion's own emails to `email`, by kind: its codes on new cards
// (`giftcard-<n>-reissued-`) or the kept account's (`giftcard-<n>-kept-`).
// An order's confirmation or a credit notice is not one. -> how many
// different ones
export const deletionLettersTo = (w, email = PAT.email) => new Set(
  mailTo(w, email).map((m) => String(m.idempotencyKey))
    .filter((key) => /^giftcard-[^-]+-[^-]+-(?:reissued|kept)-/.test(key)),
).size;

// A mail that fails every email to `email`, sending nothing, while
// `failing()`.
export const refusing = (w, email = PAT.email, failing = () => true) =>
  async (m) => {
    if (addressed(m, email) && failing()) {
      throw new Error("Resend answered 500.");
    }

    return w.box.mail(m);
  };

// A mail that takes each email to `email` and then fails, as a timeout
// does.
export const taking = (w, email = PAT.email) => async (m) => {
  if (!addressed(m, email)) return w.box.mail(m);
  w.box.sent.push(m);
  throw new Error("timed out");
};

export const textOf = (m) =>
  `${m.subject || ""}\n${m.text || ""}\n${m.html || ""}`;

// The passes' alphabet (lib/passes.mjs), as an email shows a code.
const CHAR = "[ABCDEFGHJKMNPQRSTUVWXYZ23456789]";
const SHOWN = new RegExp(`(?<![A-Z0-9])${CHAR}{4}-${CHAR}{4}-${CHAR}{4}-${
  CHAR}{4}(?![A-Z0-9])`, "g");

export const codesIn = (m) => [...new Set(textOf(m).match(SHOWN) || [])];
export const codesTo = (w, email = PAT.email) => [...new Set(mailTo(w, email)
  .flatMap(codesIn))];

// The farm's alerts of `kind` (Site alert: <kind>) from mail `from` on.
export const alertsOf = (w, kind, from = 0) => w.box.sent.slice(from)
  .filter((m) => addressed(m, cliEnv.DEV_NOTIFICATIONS_EMAIL)
    && String(m.subject) === `Site alert: ${kind}`);

// The cards a deletion made, each as stored.
export const reissued = async (stores) => Promise.all((await reportCards(
  stores)).cards.filter((row) => row.origin === "reissue")
  .map((row) => getCard(stores, row.number)));

// The money check: the gift card money is on the cards the deletion
// made, once (never lost, never doubled), each code emailed opens one
// of them, and every one of them was emailed.
export const moneyKept = async (w, where, { codes = codesTo(w) } = {}) => {
  const cards = await reissued(w.stores);
  const opened = await Promise.all(codes.map((c) => findByCode(w.stores, c)));
  const numbers = new Set(cards.map((c) => c.number));

  assert.equal(cards.reduce((sum, c) => sum + cardBalance(c), 0), w.amount,
    `${where}: the money on the new cards, once`);
  assert.ok(opened.every((c) => c && numbers.has(c.number)),
    `${where}: each code emailed opens a new card`);
  assert.equal(new Set(opened.map((c) => c.number)).size, cards.length,
    `${where}: every new card's code was emailed, one code each`);
};

// The text holds no full address of these and none of these codes.
export const holdsNone = (text, { emails = [], codes = [] }, what) => {
  const lower = String(text).toLowerCase();
  const bare = String(text).replace(/[\s\u200b-]/g, "");

  for (const email of emails) {
    assert.ok(!lower.includes(email.toLowerCase()),
      `${what} holds no full address (${maskEmail(email)})`);
  }
  for (const code of codes) {
    assert.ok(!bare.includes(code.replace(/-/g, "")), `${what} holds no code`);
  }
};

// Everything stored, as one text.
export const stored = (stores) => snapshot(stores);

// Whether Pat's account is gone: its customer record and its ledger
// ended as tombstones by `by` (the deletion, or the move that took the
// account away), and no record anywhere naming the address. The
// deletion's `close` makes a closed ledger where none stood, which ends
// as a tombstone too, but a move writes none where none stood (base
// property 38).
export const gone = (w, where, { by = "deletion" } = {}) => {
  holdsNone(stored(w.stores), { emails: [PAT.email] },
    `${where}: the stores`);
  tombstoneAt(w.stores.customers, `customer/${keyOf()}`, by,
    `${where}: the record`);
  if (w.amount || by === "deletion") {
    tombstoneAt(w.stores.customers, `credit/${keyOf()}`, by,
      `${where}: the ledger`);
  } else {
    assert.equal(w.stores.customers.data.get(`credit/${keyOf()}`), undefined,
      `${where}: no ledger, none written`);
  }
};

// `stores` with the write that ends `key` landed and its answer lost,
// its delete or its swap to a tombstone, and every write after it, in
// any store, refused: a run cut just after that end.
export const cutAfterEnd = (stores, key) => {
  let ended = false;
  const wrap = (store) => Object.fromEntries(["set", "create", "swap",
    "delete"].map((method) => [method, async (at, value, ...rest) => {
    if (ended) throw new Error(`${method} ${at}: refused`);

    const answer = await store[method](at, value, ...rest);

    if (at === key && (method === "delete"
      || (isTombstone(value) && answer !== false))) {
      ended = true;
      throw new Error(`${method} ${at}: answer lost`);
    }

    return answer;
  }]));

  return Object.fromEntries(Object.entries(stores).map(([name, store]) => [
    name, store?.data instanceof Map ? { ...store, ...wrap(store) } : store,
  ]));
};

// `stores` with the write that marks `step` done cut by `mode`
// ("throw" or "lose"), once.
export const cutAt = (stores, step, mode) =>
  cutStepAt(stores, pathOf(), step, mode);

// `stores` with `act()` awaited just before the write that marks `step`
// done, and that write then made: another run taking over meanwhile.
export const takenOverAt = (stores, step, act) =>
  takenOverStepAt(stores, pathOf(), step, act);

// `stores` with every write to its store `name` that `pick(method, key,
// value)` chooses refused.
export const faultyStoreOf = (stores, name, pick) => ({
  ...stores,
  [name]: byValue(stores[name], (store, when) => faultyStore(store,
    (method, key) => (when(method, key) ? "throw" : null)), pick),
});

// The steps a run marked done, in order, read off a watched jobs store.
export const stepsDone = (writes) => stepsDoneAt(writes, pathOf());

// Square behind fetch: unreachable while `down()`, and otherwise the
// recorded answer to DELETE /v2/customers/<id> (test/fixtures/square/
// customer-delete.json). Anything else it is asked is unreachable.
// -> the requests, "METHOD path"
export const squareBehind = (t, down) => {
  const asked = [];

  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    const method = init.method || "GET";

    asked.push(`${method} ${pathname}`);
    if (!down() && method === "DELETE"
      && pathname.startsWith("/v2/customers/")) {
      return reply("square", "customer-delete");
    }
    throw new TypeError("fetch failed");
  });

  return asked;
};

// `stores` with the `n`th write across all of them cut by `mode`
// ("throw" or "lose"), once. With `n` null, every write counted in
// `count.n`.
export const cutWrite = (stores, n, mode, count = { n: 0 }) => {
  let seen = 0;

  return eachStore(stores, (store) => faultyStore(store, () => {
    seen += 1;
    count.n = seen;

    return seen === n ? mode : null;
  }));
};

// Every way to cut Pat's deletion with gift card money, asked from the
// account page: at each of its writes, refused or with its answer lost.
export const cuts = async (amount) => {
  const w = await world(null, { amount });
  const count = { n: 0 };

  await asCustomer(w, { stores: cutWrite(w.stores, null, null, count) });

  return Array.from({ length: count.n }, (_, i) => i + 1)
    .flatMap((n) => [{ n, mode: "throw" }, { n, mode: "lose" }]);
};

// Whether the address is closed (criterion 22): a live deletion record
// keyed on it whose `start` has passed (its answer saved as the
// record's `state`), `land` running included, or parked `no-secret` by
// `start`.
export const closedNow = (w) => {
  const record = recordOf(w.stores);

  return Boolean(record && !record.end
    && (record.parked?.reason === "no-secret"
      || (record.state ?? null) !== null));
};

// The window's worlds: for each cut of Pat's deletion that leaves the
// address closed, `run(w, where, extra)`, `extra` what `setup(w)` gave
// before the deletion. Asserts some cut does.
export const inEachWindow = async (t, { amount = 30_000, setup = () => null,
  run }) => {
  let windows = 0;

  for (const { n, mode } of await cuts(amount)) {
    const w = await world(t, { amount });
    const extra = await setup(w);

    await asCustomer(w, { stores: cutWrite(w.stores, n, mode) })
      .catch(() => null);
    if (closedNow(w)) {
      windows += 1;
      await run(w, `cut at write ${n} (${mode})`, extra);
    }
  }
  assert.ok(windows > 0, "some cut leaves the address closed");
};

// POST /api/auth/request: a sign-in or sign-up link asked for `email`.
export const askLink = (w, email = PAT.email, when = NOW) => {
  w.time(when);

  return auth(post("/api/auth/request", { email }),
    { stores: w.stores, env: cliEnv, now: when, mail: w.box.mail })
    .then(answerOf);
};

// POST /api/auth/verify with `token`. -> { status, body, cookie }
export const follow = (w, token, when = NOW) => {
  w.time(when);

  return auth(post("/api/auth/verify", { token }),
    { stores: w.stores, env: cliEnv, now: when, mail: w.box.mail })
    .then(answerOf);
};

// The token of the last link mailed to `email`.
export const tokenTo = (w, email = PAT.email) => {
  const [link] = mailTo(w, email).at(-1).text.match(/https:\S+/);

  return new URL(link).searchParams.get("token");
};

// POST /api/orders with `payload` at `when`, from `session`'s browser
// when given, on the recorded Square fake or `square`, and `paypal`
// for a Venmo payment. -> { status, data }
export const placeAt = async (w, payload, when, {
  session = null, square = recordedSquare, stores = w.stores,
  paypal = undefined,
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
    stores, now: when, env: shopEnv, mail: w.box.mail, square, paypal,
    sleep: async () => {},
  });

  return { status: res.status, data: await res.json().catch(() => null) };
};

// A $30 card checkout of Pat's, from Pat's session, begun before
// `act()` and paid once it has run: the payment held at Square until
// then, as a request in flight is. -> the checkout's answer
export const paidAround = async (w, act, { when = NOW } = {}) => {
  await setCount(w.stores, SKU, 20);

  let reached;
  let release;
  const arrived = new Promise((resolve) => {
    reached = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const square = {
    ...recordedSquare,
    createPayment: async (...args) => {
      reached();
      await gate;

      return recordedSquare.createPayment(...args);
    },
  };
  const pending = placeAt(w, body([item(SKU)], 3_000, {
    customer: { email: PAT.email },
  }), when, { session: w.session, square });

  await Promise.race([arrived, pending]);
  await act();
  release();

  return pending;
};

export {
  addressed, cookieId, isTombstone, realCommands, sessionAt, tombstoneAt,
};

// Pat's deletion of `amount`, asked from the account page with the
// codes email taken, then the jobs an hour on with the code secret
// changed. -> the world
export const askedThenRotated = async (t, amount) => {
  const w = await world(t, { amount });

  await asCustomer(w, { mail: taking(w) });
  await jobsAt(w, later(HOUR + MINUTE), { env: ROTATED });

  return w;
};

// Pat's deletion of `amount` whose scrubs of Pat's messages fail every
// try, asked from the account page, then the jobs hourly until it
// parks, with `options` for each jobs run. -> the world
export const parkedOnTries = async (t, amount, options = {}) => {
  const w = await world(t, { amount });
  const broken = faultyStoreOf(w.stores, "customers",
    (method, key) => key.startsWith("messages/"));

  await w.stores.customers.set("messages/m1", {
    email: PAT.email, message: "A question",
  });
  await asCustomer(w, { stores: broken }).catch(() => null);
  for (let n = 1; n <= 8 && !recordOf(w.stores)?.parked; n += 1) {
    w.time(later(n * HOUR));
    await runJobs(broken, { now: later(n * HOUR), realNow: later(n * HOUR),
      env: cliEnv, mail: w.box.mail, ...options });
  }

  return w;
};

// `stores` with each write numbered across all of them and shown to
// `seen(n, key, value)` before it is made.
export const numberedWrites = (stores, seen) => {
  let n = 0;

  return eachStore(stores, (store) => ({
    ...store,
    ...Object.fromEntries(["set", "create", "swap", "delete"].map((method) => [
      method, (key, value, ...rest) => {
        n += 1;
        seen(n, key, value);

        return store[method](key, value, ...rest);
      }])),
  }));
};
