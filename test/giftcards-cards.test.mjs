// Criteria tests for gift cards, step 3 (docs/gift-cards.md, "Build
// order", step 3, and #1029, Gift cards and one account balance beside
// farm credit): the card records, their codes, redeeming them, the farm's
// CLI, deletion and retention. One test per criterion, named for it.
// Criteria 14 and 15, the pages, are e2e/giftcards-cards.spec.mjs.
//
// The seam, what the tests rely on beyond the design's words:
// - lib/giftcards.mjs exports the functions the design names, with
//   the arguments it gives them.
// - netlify/functions/gift-cards.mjs exports `handle(req, { stores,
//   env, now, ip })`, as invite.mjs and account.mjs do, beside its
//   default export. The session is the nff_session cookie
//   createSession makes, and the client address is `ip`.
// - bin/giftcards.mjs exports `giftcardsCommand(action, rest, {
//   stores, flags, out, confirm, env, mail, now })`, as bin/invite.mjs
//   and bin/members.mjs are driven, flags as bin/nff parses them
//   (strings, and `true` for a bare flag such as --no-send).
// - mail is sent through a `mail` option where the CLI and
//   forgetCustomer take one, as runJobs and quietAccounts do, so the
//   tests read what was sent and the log driver never prints it.
// - a code is normalized for its hash by dropping spaces and hyphens
//   and upper-casing it, the passes' alphabet being capitals and
//   digits, and an email shows it as XXXX-XXXX-XXXX-XXXX.
// - the over-cap message names the cap as "$500".
// - a blank card (printed for a market) has `soldAt` empty, and
//   `giftcards print` writes its sheet to the path --out gives. The
//   caps in data/gift-cards.json are $1 to $500 a card.
// - retention's age is taken as the seven years lib/forget.mjs scrubs
//   orders at: a card sold eight years ago is past any age the design
//   could mean, and one sold this month is inside it.
// - the CLI runs against the Square fake (lib/fake-square.mjs), and a
//   dry run against no Square at all, so any call it made would throw.
//   The fake lists the Square orders it has made in this process as
//   `fakeOrders()`, ids only, so a test can count them, and every
//   idempotency key it was sent, as Square would get it (with the
//   suffix lib/square.mjs puts on each call's key), as `fakeKeys()`.
// - a report row names its card's `origin`, and how it was paid as the
//   card's own `payment` ({ via, method }), beside the fields of
//   criterion 11.
// - `giftcards void` refusing a card whose grant is owed says so with
//   the words "claim" and "again".
// Log lines are read off the console, as lib/log.mjs writes them.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { sampleOrder } from "../bin/fixtures/request.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { handle as placeOrder } from "../netlify/functions/orders.mjs";
import { sendSupport } from "../netlify/functions/lib/account.mjs";
import { COOKIE, createSession } from "../netlify/functions/lib/auth.mjs";
import { MOVING } from "../netlify/functions/lib/balance-spend.mjs";
import {
  creditBalance, grantCredit, grantGiftCard, kindOf,
  restoreCredit, spendCredit,
} from "../netlify/functions/lib/credit.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { joinGroup, setGroupCode } from "../netlify/functions/lib/groups.mjs";
import {
  allOrders, getCustomer, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import * as square from "../netlify/functions/lib/square.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import {
  SHAPE_PATHS, touchesShape,
} from "../bin/check-record-shape.mjs";
import { resendFake } from "./resend-fixture.mjs";
import { landedMove, ledgersLeft } from "./ledger-move.mjs";

// Loaded in each test, so each fails on its own while they are missing.
const lib = () => import("../netlify/functions/lib/giftcards.mjs");
const endpoint = () => import("../netlify/functions/gift-cards.mjs");
const cli = () => import("../bin/giftcards.mjs");

const NOW = new Date("2026-12-12T15:00:00Z");
const HOUR = 60 * 60_000;
// The server's secret for a deleted account's card codes is set, as
// GIFT_CARD_CODE_SECRET or MAINTENANCE_SECRET is in every context.
const ENV = { URL: "https://x", GIFT_CARD_CODE_SECRET: "test-only-secret" };
const FAKE_ENV = { ...ENV, SITE_CONTEXT: "dev", SQUARE_ENV: "fake" };
const ZONE = "America/New_York";

// The passes' alphabet (lib/passes.mjs, ALPHABET).
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CHAR = `[${ALPHABET}]`;
const SHOWN = new RegExp(`(?<![A-Z0-9])${CHAR}{4}-${CHAR}{4}-${CHAR}{4}-${
  CHAR}{4}(?![A-Z0-9])`, "g");

const INVALID = {
  errors: {
    code: "That code isn't valid. Check it against the card and try again.",
  },
};
const TOO_MANY = {
  errors: {
    code: "You've tried too many gift card codes. Wait an hour, then try "
      + "again.",
  },
};

const BUYER = { name: "Bea Buyer", email: "bea.buyer@example.com" };
const RECIPIENT = {
  name: "Robin Recipient", email: "robin.recipient@example.com",
};
const MESSAGE = "Happy holidays from the farm";
const PAT = "pat.account@example.com";
const SAM = "sam.account@example.com";

const REDEEM = "/api/gift-cards/redeem";
const BALANCE = "/api/gift-cards/balance";

const normal = (code) => String(code).replace(/[\s-]/g, "").toUpperCase();
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// Unknown codes from the alphabet, one per `n`.
const unknownCode = (n) => `ZZZZ-YYYY-XXXX-WW${ALPHABET[n]}${ALPHABET[n + 1]}`;

const giftBalance = (stores, email, now = NOW) =>
  creditBalance(stores, email, now, "giftcard");

const issue = async (stores, over = {}) => (await lib()).issueCard(stores, {
  amount: 5000, buyer: BUYER, recipient: RECIPIENT, message: MESSAGE,
  deliverOn: null, origin: "farm", now: NOW, ...over,
});

const balanceOfCard = async (stores, number) => {
  const { cardBalance, getCard } = await lib();

  return cardBalance(await getCard(stores, number));
};

const LEVELS = ["log", "info", "warn", "error"];

// The console lines written from here to the test's end, raw.
const capture = (t) => {
  const lines = [];

  for (const level of LEVELS) {
    t.mock.method(console, level, (...args) => {
      lines.push(args.map(String).join(" "));
    });
  }

  return lines;
};

const parsed = (lines) => lines.map((l) => {
  try {
    return JSON.parse(l);
  } catch {
    return { raw: l };
  }
});

const quiet = (t) => {
  capture(t);
};

const mailbox = () => {
  const sent = [];

  return {
    sent,
    mail: async (m) => {
      sent.push(m);

      return { id: `m${sent.length}`, driver: "test" };
    },
  };
};

const addressed = (message, email) => [].concat(message.to).join(" ")
  .toLowerCase().includes(email);

const codesIn = (message) => [...new Set(
  `${message.text || ""} ${message.html || ""}`.match(SHOWN) || []
)];

const request = (path, body, session) => new Request(`https://x${path}`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json", "sec-fetch-site": "same-origin",
    ...(session ? { cookie: `${COOKIE}=${session.id}` } : {}),
  },
  body: JSON.stringify(body),
});

const call = async (stores, path, body, {
  session = null, ip = "203.0.113.10", now = NOW,
} = {}) => {
  const { handle } = await endpoint();
  const res = await handle(request(path, body, session), {
    stores, env: ENV, now, ip,
  });

  return { status: res.status, body: await res.json() };
};

// The CLI's command, as bin/nff calls it. -> what it printed.
const run = async (stores, args, {
  flags = {}, now = NOW, mail = async () => ({ id: "m", driver: "test" }),
  env = FAKE_ENV,
} = {}) => {
  const { giftcardsCommand } = await cli();
  const said = [];
  const [action, ...rest] = args;

  await giftcardsCommand(action, rest, {
    stores, flags, out: (line) => said.push(line), confirm: async () => true,
    env, mail, now,
  });

  return said;
};

// Every record in every store, its key with it.
const everyRecord = (stores) => Object.entries(stores)
  .filter(([, s]) => s && s.data instanceof Map)
  .flatMap(([name, s]) => [...s.data].map(([key, value]) => ({
    where: `${name}:${key}`, text: `${key} ${JSON.stringify(value)}`,
  })));

// Whether `text` holds `code` in any case, with or without its hyphens.
const holdsCode = (text, code) => normal(text).includes(normal(code));

// The ledger's next write (a create, a swap or a set of a credit/ key)
// throws, once, as a store that fails partway would.
const failLedgerOnce = (stores) => {
  const state = { armed: true };

  for (const method of ["set", "create", "swap"]) {
    const real = stores.customers[method].bind(stores.customers);

    stores.customers[method] = async (key, ...rest) => {
      if (state.armed && String(key).startsWith("credit/")) {
        state.armed = false;
        throw new Error("blobs down");
      }

      return real(key, ...rest);
    };
  }

  return state;
};

// A redeem by Pat whose grant failed after the claim was written.
const failedRedeem = async () => {
  const { getCard, redeemCard } = await lib();
  const stores = testStores();
  const { card, code } = await issue(stores);
  const armed = failLedgerOnce(stores);

  await redeemCard(stores, { code, email: PAT, now: NOW })
    .catch(() => null);

  const claimed = (await getCard(stores, card.number)).claimed;

  assert.equal(armed.armed, false, "the grant was tried and failed");
  assert.equal(claimed && claimed.email, PAT, "the claim was written");
  assert.ok(!claimed.grantedAt, "the grant is not marked landed");
  assert.equal(await giftBalance(stores, PAT), 0, "nothing arrived yet");

  return { stores, code, card };
};

const dollars = (cents) => new RegExp(`\\$${cents / 100}(?:\\.00)?(?![0-9])`);

const NEW = "new.address@example.com";
// The deletion's answer to a second request (docs/resumable-jobs.md,
// Account deletion, criterion 8).
const ALREADY = "Your account is already being deleted.";
const NEWS = { removeContact: async () => "removed" };

// Wrong codes from the alphabet, a different one for each `n` under 961.
const missCode = (n) => `ZZZZ-YYYY-XX${ALPHABET[n % 31]}${
  ALPHABET[Math.floor(n / 31) % 31]}-WWWW`;

const forget = (stores, email, mail = mailbox().mail) =>
  forgetCustomer(stores, email, {
    apply: true, env: ENV, news: NEWS, now: NOW, mail, by: "tester",
  });

const jobs = (stores, { mail = async () => ({}), now = NOW } = {}) =>
  runJobs(stores, { env: ENV, mail, now, realNow: now });

const settled = (promise) => promise.then((value) => ({ value }),
  (error) => ({ error }));

// A moment for `promise`, which may finish, be refused or wait.
const aMoment = (promise) => Promise.race([promise, new Promise(
  (resolve) => {
    setTimeout(resolve, 50, { waiting: true });
  })]);

const WRITES = ["set", "create", "swap"];
const memories = (stores) => Object.values(stores)
  .filter((s) => s && s.data instanceof Map);

// The first write (a set, a create or a swap) to `store` that
// `when(key, value)` picks out runs `before` ahead of it and `after`
// once it has landed, once.
const onWrite = (store, when, { before = null, after = null }) => {
  const state = { fired: false };

  for (const method of WRITES) {
    const real = store[method].bind(store);

    store[method] = async (key, value, ...rest) => {
      if (state.fired || !when(String(key), value)) {
        return real(key, value, ...rest);
      }
      state.fired = true;
      if (before) await before();

      const done = await real(key, value, ...rest);

      if (after) await after();

      return done;
    };
  }

  return state;
};

// Counts each write to every store, and each email, from the first
// write `from(key, value)` picks out (from the start when there is no
// `from`). The `failAt`-th throws, once, as a store or a mail service
// that fails partway would. -> { count, mail }
const steps = (stores, { failAt = Infinity, from = null } = {}) => {
  const state = { count: 0, started: !from };
  const step = () => {
    if (!state.started) return;
    state.count += 1;
    if (state.count === failAt) throw new Error("down partway");
  };

  for (const store of memories(stores)) {
    for (const method of [...WRITES, "delete"]) {
      const real = store[method].bind(store);

      store[method] = async (key, ...rest) => {
        step();
        if (!state.started && from(String(key), rest[0])) state.started = true;

        return real(key, ...rest);
      };
    }
  }
  state.mail = async () => {
    step();

    return { id: "m", driver: "test" };
  };

  return state;
};

const allCards = async (stores) => {
  const { getCard, reportCards } = await lib();

  return Promise.all((await reportCards(stores)).cards
    .map((row) => getCard(stores, row.number)));
};

const reissuedCards = async (stores) => (await allCards(stores))
  .filter((c) => c.origin === "reissue");

// The gift card money there is: what each active card holds, and each
// of `emails`' gift card balances.
const giftMoney = async (stores, emails) => {
  const { cardBalance } = await lib();
  const held = (await allCards(stores)).filter((c) => c.status === "active")
    .reduce((sum, c) => sum + cardBalance(c), 0);
  const ledgers = await Promise.all(emails.map((e) => giftBalance(stores, e)));

  return ledgers.reduce((sum, n) => sum + n, held);
};

// Pat, holding $50 from a card added to the account.
const holding = async () => {
  const { redeemCard } = await lib();
  const stores = testStores();
  const { code } = await issue(stores);

  await redeemCard(stores, { code, email: PAT, now: NOW });

  return stores;
};

const cardKeyOf = ({ card }) => `giftcard/${card.number}`;

const isReissue = (key, value) => key.startsWith("giftcard/") && !!value
  && value.origin === "reissue";

// Pat's account for criteria 34 and 37 to 41, made the same each time:
// a customer record, a session, a note to the farm, a past order, a
// buying group and $10 of its store credit, a Farm News contact (the
// recorded Resend fake) and $600 of gift card money from an email
// change's merge, more than one card holds, or with `merged` false
// only $300, which one card holds.
// Its server holds the secret its deletion's codes are made with.
const NEWS_ENV = {
  ...ENV, RESEND_AUDIENCE_ID: "aud", RESEND_API_KEY: "k",
  GIFT_CARD_CODE_SECRET: "test-only-secret",
};
const patsAccount = async ({ merged = true } = {}) => {
  const stores = testStores();
  const resend = resendFake([PAT]);
  const box = mailbox();
  // Through `resend.fetchImpl`, which a test may wrap.
  const fetchImpl = (...args) => resend.fetchImpl(...args);

  await saveCustomer(stores, {
    email: PAT, firstName: "Pat", lastName: "Example", name: "Pat Example",
  });
  await createSession(stores, PAT, { now: NOW });
  await sendSupport(stores, { email: PAT, name: "Pat Example" }, {
    subject: "Eggs", message: "A dozen, please.",
  }, { now: NOW, env: ENV, mail: box.mail });
  await saveOrder(stores, {
    ...sampleOrder({ kind: "pickup", email: PAT }), status: "fulfilled",
  }, NOW);
  await setGroupCode(stores, "vff", { code: "GYM-2026", now: NOW });
  await joinGroup(stores, PAT, "vff", { now: NOW });
  await grantCredit(stores, PAT, {
    amount: 1000, now: NOW, from: {
      group: "vff", round: "2026-10-25", kind: "host",
    },
  });
  await grantGiftCard(stores, PAT, {
    amount: 30000, card: "2026-902", now: NOW,
  });
  if (merged) {
    await grantGiftCard(stores, SAM, {
      amount: 30000, card: "2026-901", now: NOW,
    });
    await landedMove(stores, SAM, PAT, { by: "tester", now: NOW });
  }
  box.sent.length = 0;

  return {
    stores, resend, box,
    remove: (mail, now = NOW) => settled(forgetCustomer(stores, PAT, {
      apply: true, env: NEWS_ENV, now, mail, by: "tester", fetchImpl,
    })),
    // The jobs `hours` after the deletion, a minute past each.
    jobs: async (hours = [1, 2]) => {
      for (const hour of hours) {
        const at = new Date(NOW.getTime() + hour * HOUR + 60_000);

        await runJobs(stores, {
          env: NEWS_ENV, mail: box.mail, now: at, realNow: at, fetchImpl,
        });
      }
    },
  };
};

// The jobs at these hours: a third run, so a deletion the jobs finish
// at the first is past the sweep's hour for its end mark too, as
// one finished whole is.
const SWEPT = [1, 2, 3];

// A mail call that takes the email and then reports a failure, as a
// timeout does.
const took = ({ box }) => async (message) => {
  box.sent.push(message);
  throw new Error("timed out");
};
const down = async () => {
  throw new Error("mail down");
};

// An order of Pat's placed since, still open.
const openOrder = (stores, status = "paid") => saveOrder(stores, {
  ...sampleOrder({ kind: "pickup", email: PAT }), id: "NFF-2612-OPEN",
  status,
}, new Date(NOW.getTime() + 30 * 60_000));

// What is left of an account: each record's store and key, its random
// parts starred, and whether it still names Pat, then the Farm News
// contacts.
const NAMES_PAT = /pat\.account|Pat Example|Pat Fixture|401-555-0100/;
const leftOf = ({ stores, resend }) => ({
  records: everyRecord(stores).map(({ where, text }) => `${where
    .replace(/[0-9a-f]{64}/g, "*")
    .replace(/(support\/[^/]+\/).+/, "$1*")
    .replace(/-\d{8}-[0-9a-f]{8}$/, "-*")}${
    NAMES_PAT.test(text) ? " names Pat" : ""}`).sort(),
  contacts: resend.contacts.map((c) => c.email),
});

// The emails Pat was sent with gift card codes in them.
const giftEmails = ({ box }) => box.sent
  .filter((m) => addressed(m, PAT) && codesIn(m).length > 0);

// Those emails, their codes starred.
const toldPat = (account) => giftEmails(account).map((m) => ({
  subject: m.subject, text: String(m.text).replace(SHOWN, "CODE"),
}));

// The cards `message`'s codes find, by number.
const cardsIn = async ({ stores }, message) => {
  const { findByCode } = await lib();
  const found = await Promise.all(codesIn(message)
    .map((c) => findByCode(stores, c)));

  return found.map((c) => c && c.number).sort();
};

// The reissued cards still active, by number.
const liveReissued = async ({ stores }) => (await reissuedCards(stores))
  .filter((c) => c.status === "active").map((c) => c.number).sort();

// Calls `each(step)` before each step that changes the account's
// records: a write to a store or a delete from one, or a call asking
// Resend to remove a contact. If `each` throws, that step fails.
const CHANGES = ["set", "create", "swap", "delete"];
const watchSteps = ({ stores, resend }, each) => {
  const named = Object.entries(stores)
    .filter(([, store]) => store && store.data instanceof Map);

  for (const [name, store] of named) {
    for (const op of CHANGES) {
      const real = store[op].bind(store);

      store[op] = async (key, ...rest) => {
        each(`${op} ${name}:${key}`);

        return real(key, ...rest);
      };
    }
  }

  const { fetchImpl } = resend;

  resend.fetchImpl = async (url, init = {}) => {
    if (init.method === "DELETE") each(`Resend ${new URL(url).pathname}`);

    return fetchImpl(url, init);
  };
};

// The account's step number `at`, counted from 0, fails once.
const failStep = (account, at) => {
  let seen = -1;

  watchSteps(account, () => {
    seen += 1;
    if (seen === at) throw new Error("blobs down");
  });
};

// The gift card money the report counts.
const outstanding = async ({ stores }) =>
  (await (await lib()).reportCards(stores)).outstanding;

// Every string in `value`, however deep.
const stringsOf = (value) => {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];

  return Object.values(value).flatMap(stringsOf);
};

// Every string of 16 characters or more the stores hold, in a key or a
// record: anything long enough to carry a secret.
const heldStrings = (stores) => [...new Set(memories(stores)
  .flatMap((store) => [...store.data]
    .flatMap(([key, value]) => [key, ...stringsOf(value)])))]
  .filter((s) => s.length >= 16);

// The codes in what a call gave back.
const codesOf = (value) => {
  try {
    return (typeof value === "string" ? value : JSON.stringify(value) || "")
      .match(SHOWN) || [];
  } catch {
    return [];
  }
};

// Each code `held` gives through a function the code modules export,
// called with the labels of up to three cards, with no secret in its
// environment and with another one.
const OTHER_SECRET = { ...NEWS_ENV, GIFT_CARD_CODE_SECRET: "another-secret" };
const CODE_MODULES = ["giftcard-records.mjs", "giftcard-reissue.mjs"];
const tryDerive = async (held) => {
  const modules = await Promise.all(CODE_MODULES
    .map((name) => import(`../netlify/functions/lib/${name}`)));
  const calls = modules.flatMap((m) => Object.values(m))
    .filter((f) => typeof f === "function")
    .flatMap((f) => ["1", "2", "3"].flatMap((label) => [
      () => f(held, label), () => f(held, label, { env: OTHER_SECRET }),
    ]));
  const results = await Promise.allSettled(calls.map(async (c) => c()));

  return results.filter((r) => r.status === "fulfilled")
    .flatMap((r) => codesOf(r.value));
};

const DAY = 24 * HOUR;
const SALE = {
  amount: "50", buyer: BUYER.email, "buyer-name": BUYER.name,
  to: RECIPIENT.email, "to-name": RECIPIENT.name, "no-send": true,
};
const orderOf = (id) => square.getOrder(id, { env: FAKE_ENV });
const cardCount = async (stores) => (await (await lib()).reportCards(stores))
  .cards.length;
const blankCard = async (stores) => (await (await lib()).printCards(stores, {
  count: 1, now: NOW,
})).cards[0].number;

// The card's Square sale as the card records it: its customer when a
// buyer is named and none when not, one line for its value, and one
// payment that closes the order.
const inSquare = async (stores, number, { amount, buyer = true, what }) => {
  const ids = (await (await lib()).getCard(stores, number)).square || {};

  for (const id of ["orderId", "paymentId"]) {
    assert.ok(typeof ids[id] === "string" && ids[id], `${what}: ${id}`);
  }
  assert.equal(typeof ids.customerId === "string" && !!ids.customerId,
    buyer, `${what}: ${buyer ? "the buyer's" : "no"} Square customer`);

  const order = await orderOf(ids.orderId);

  assert.deepEqual(order.line_items.map((l) => [
    l.name, l.quantity, l.base_price_money.amount,
  ]), [[`Gift card No. ${number}`, "1", amount]], `${what}: one line`);
  assert.equal(order.total_money.amount, amount, what);
  assert.deepEqual((order.tenders || []).map((x) => x.payment_id),
    [ids.paymentId], `${what}: one payment`);
  assert.equal((await square.getPayment(ids.paymentId, {
    env: FAKE_ENV,
  })).status, "COMPLETED", `${what}: the payment closes it`);
};

// A sale rung at the register, in Square already: the sample order,
// $60, paid in cash unless `pay` is false.
const inRegister = async (key, { pay = true } = {}) => {
  const order = sampleOrder({ kind: "pickup", email: BUYER.email });
  const made = await square.createOrder(order, key, { env: FAKE_ENV });
  const total = (await orderOf(made.squareOrderId)).total_money.amount;
  const payment = pay ? await square.createPayment({
    order, squareOrderId: made.squareOrderId, customerId: made.customerId,
    key, source: { cash: true }, amount: total,
  }, { env: FAKE_ENV }) : null;

  return {
    id: made.squareOrderId, total, dollars: String(total / 100),
    paymentId: payment && payment.squarePaymentId,
    before: await orderOf(made.squareOrderId),
  };
};

// The sales by hand that are run again after a failure: the command,
// its setup, and the card and value it makes.
const HAND_SALES = {
  issue: {
    setup: async () => null, args: () => ["issue"],
    flags: { ...SALE, paid: "cash" }, number: () => null,
    amount: 5000, buyer: true,
  },
  activate: {
    setup: blankCard, args: (n) => ["activate", n],
    flags: { amount: "40", paid: "venmo" }, number: (n) => n,
    amount: 4000, buyer: false,
  },
};

// Each hand sale failing at each of its steps, then run again `later`,
// and `check(stores, sale, what)` after each rerun.
const afterFailures = async ({ later = NOW, check }) => {
  for (const [action, sale] of Object.entries(HAND_SALES)) {
    const measured = testStores();
    const first = await sale.setup(measured);
    const counted = steps(measured);

    await run(measured, sale.args(first), { flags: sale.flags });
    for (let at = 1; at <= counted.count; at += 1) {
      fakeSquare.forgetFake();

      const each = testStores();
      const made = await sale.setup(each);

      steps(each, { failAt: at });
      await settled(run(each, sale.args(made), { flags: sale.flags }));
      await run(each, sale.args(made), { flags: sale.flags, now: later });
      await check(each, { ...sale, number: sale.number(made) },
        `${action}, step ${at}`);
    }
  }
};

// One card and one Square sale for it. A sale with no number is the
// one card there is.
const oneSale = async (stores, sale, what) => {
  const [only] = await allCards(stores);

  assert.equal(await cardCount(stores), 1, `${what}: one card`);
  await inSquare(stores, sale.number || only.number, { ...sale, what });
  assert.equal(fakeSquare.fakeOrders().length, 1,
    `${what}: one Square order`);
};

// Checkout, as step 2's tests place an order (test/giftcards-checkout
// .test.mjs): two chickens for the group's pickup on November 22, $55,
// paid with $10 of store credit, $25 of gift card money and $20 on a
// card, through the Square fake. The fake's tokens: `fake:ok-...` pays,
// `fake:CARD_DECLINED` is the recorded decline.
const SHOP_NOW = instant("2026-11-02", 9, 0, ZONE);
const SHOP_ENV = {
  ...FAKE_ENV, FARM_NOTIFICATIONS_EMAIL: "farm@example.com",
  DEV_NOTIFICATIONS_EMAIL: "dev@example.com",
  PICKUP_SCHEDULE: process.env.PICKUP_SCHEDULE,
};
const PAYS = "fake:ok-checkout";
const DECLINES = "fake:CARD_DECLINED";

// Pat, signed in, a member of the group, holding $10 of store credit
// and $25 of gift card money. -> { stores, cookie }
const shopper = async () => {
  const stores = testStores();

  await setGroupCode(stores, "vff", { code: "GYM-2026", now: SHOP_NOW });

  const session = await createSession(stores, PAT, { now: SHOP_NOW });

  await joinGroup(stores, PAT, "vff", { now: SHOP_NOW });
  await grantCredit(stores, PAT, {
    amount: 1000, now: SHOP_NOW, timeZone: ZONE,
    from: { group: "vff", round: "2026-10-25", kind: "host" },
  });
  await grantGiftCard(stores, PAT, {
    amount: 2500, card: "2026-900", now: SHOP_NOW,
  });

  return { stores, cookie: `${COOKIE}=${session.id}` };
};

// -> { status, data }
const checkout = async (stores, cookie, { sourceId, through = square }) => {
  const res = await placeOrder(new Request("http://x/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie },
    body: JSON.stringify({
      idempotencyKey: "0f7c1e3a-9c9b-4b3a-8e9d-1a2b3c4d5e6f", attempt: 1,
      customer: {
        firstName: "Pat", lastName: "Example", email: PAT,
        phone: "401-555-0100", contact: "call",
      },
      lines: [{ sku: "NFF-CHK-WHL-35-39", qty: 2 }],
      fulfilment: { method: "scheduled", occurrence: "36TS-261122" },
      claimedTotal: 2000, payment: { method: "card", sourceId },
      use: { credit: true, giftCard: true },
    }),
  }), {
    stores, square: through, now: SHOP_NOW, env: SHOP_ENV,
    mail: async () => ({}), sleep: async () => {},
  });

  return { status: res.status, data: await res.json() };
};

const deleteShopper = (stores) => forgetCustomer(stores, PAT, {
  apply: true, env: FAKE_ENV, news: NEWS, now: SHOP_NOW,
  mail: mailbox().mail, by: "tester",
});

const paidOrders = async (stores) => (await allOrders(stores))
  .filter((o) => o && o.status === "paid").map((o) => o.id);

// A ledger whose gift card money is held for an order.
const holdsGift = (key, ledger) => key.startsWith("credit/") && !!ledger
  && (ledger.entries || []).some((e) => kindOf(e) === "giftcard"
    && (e.spent || []).some((s) => s.orderId && s.amount > 0));

// The deletion starts once the order holds its balances, before the
// payment. -> { through, done }, done resolving once it has finished.
const deleteAtHold = (stores) => {
  const state = {};

  onWrite(stores.customers, holdsGift, {
    after: async () => {
      state.deletion = settled(deleteShopper(stores));
      await aMoment(state.deletion);
    },
  });

  return { through: square, done: () => state.deletion };
};

// A deletion that, once it has closed the ledger, stays at that
// moment until `done` (or a moment has passed). `start` resolves once
// the ledger is closed; `done` lets the deletion finish and resolves
// with it.
const pausedDeletion = (stores) => {
  const state = {};
  const closed = new Promise((resolve) => {
    state.closed = resolve;
  });
  const answered = new Promise((resolve) => {
    state.answered = resolve;
  });

  onWrite(stores.customers, (key, value) => key.startsWith("credit/")
    && !!value && !!value.closing, {
    after: async () => {
      state.closed();
      await aMoment(answered);
    },
  });

  return {
    start: async () => {
      state.deletion = settled(deleteShopper(stores));
      await aMoment(closed);
    },
    done: () => {
      state.answered();

      return state.deletion;
    },
  };
};

// The deletion starts while Square takes the payment, so the decline's
// give-back meets a closed ledger.
const deleteDuringPayment = (stores) => {
  const paused = pausedDeletion(stores);

  return {
    through: {
      ...square,
      createPayment: async (...args) => {
        await paused.start();

        return square.createPayment(...args);
      },
    },
    done: paused.done,
  };
};

describe("gift cards, step 3 (#1029)", () => {
  beforeEach(() => fakeSquare.forgetFake());

  it("1. issueCard gives the year's next number, writes the card and its "
    + "giftcard-code record, and returns the plain code once. Two cards "
    + "issued at the same moment get different numbers", async (t) => {
    quiet(t);

    const { findByCode, getCard } = await lib();
    const stores = testStores();
    const first = await issue(stores);

    assert.equal(typeof first.code, "string");
    assert.equal(first.card.number, "2026-001");

    const stored = await stores.orders.get("giftcard/2026-001");

    assert.ok(stored, "the card is at giftcard/2026-001");
    assert.equal(stored.number, "2026-001");
    assert.equal(stored.receipt, "GC-2026-001");
    assert.equal(stored.amount, 5000);
    assert.equal(stored.status, "active");
    assert.equal(stored.origin, "farm");
    assert.equal(stored.codeHash, sha256(normal(first.code)));
    assert.deepEqual(await getCard(stores, "2026-001"), stored);
    assert.deepEqual(await stores.orders.get(
      `giftcard-code/${sha256(normal(first.code))}`), { number: "2026-001" });
    assert.equal((await findByCode(stores, first.code)).number, "2026-001");

    const both = await Promise.all([issue(stores), issue(stores)]);

    assert.deepEqual(both.map((b) => b.card.number).sort(),
      ["2026-002", "2026-003"], "two at once get the next two numbers");
    assert.notEqual(both[0].code, both[1].code);

    const next = await issue(stores, {
      now: new Date("2027-01-02T15:00:00Z"),
    });

    assert.equal(next.card.number, "2027-0001",
      "each year counts from 0001");
  });

  it("2. A code has 16 characters from the passes' alphabet. The card "
    + "record and every log line hold no plain code", async (t) => {
    const lines = capture(t);
    const { findByCode } = await lib();
    const stores = testStores();
    const codes = [];

    for (let i = 0; i < 30; i += 1) codes.push((await issue(stores)).code);
    for (const code of codes) {
      const raw = normal(code);

      assert.equal(raw.length, 16, code);
      assert.ok([...raw].every((c) => ALPHABET.includes(c)), code);
    }

    // An issue and a resend through the CLI, each mailed, and a redeem
    // through the endpoint.
    const box = mailbox();
    const flags = {
      amount: "50", buyer: BUYER.email, "buyer-name": BUYER.name,
      to: RECIPIENT.email, "to-name": RECIPIENT.name, message: MESSAGE,
    };

    await run(stores, ["issue"], { flags, mail: box.mail });
    await run(stores, ["issue"], { flags, mail: box.mail });

    const [redeemed, resent] = box.sent.map((m) => codesIn(m)[0]);
    const session = await createSession(stores, PAT, { now: NOW });
    const kept = (await findByCode(stores, resent)).number;

    assert.equal((await call(stores, REDEEM, { code: redeemed }, {
      session,
    })).status, 200);
    await run(stores, ["resend", kept], { mail: box.mail });

    const fresh = codesIn(box.sent.at(-1))[0];

    assert.ok(fresh && fresh !== resent, "the resend mailed a new code");
    codes.push(redeemed, resent, fresh);

    for (const code of codes) {
      for (const record of everyRecord(stores)) {
        assert.equal(holdsCode(record.text, code), false,
          `${record.where} holds ${code}`);
      }
      for (const line of lines) {
        assert.equal(holdsCode(line, code), false, `a log line holds ${
          code}: ${line}`);
      }
    }
  });

  it("3. Redeeming a valid code with a session moves the card's whole "
    + "balance to that account's gift card balance, once. The same "
    + "account's second try answers as done and moves nothing",
  async (t) => {
    quiet(t);

    const stores = testStores();
    const { card, code } = await issue(stores, { amount: 6000 });
    const session = await createSession(stores, PAT, { now: NOW });
    const first = await call(stores, REDEEM, { code }, { session });

    assert.equal(first.status, 200);
    assert.deepEqual(first.body, {
      status: "added", number: card.number, amount: 6000, giftCard: 6000,
    });
    assert.equal(await giftBalance(stores, PAT), 6000);
    assert.equal(await creditBalance(stores, PAT, NOW, "credit"), 0,
      "gift card money, not store credit");
    assert.equal(await balanceOfCard(stores, card.number), 0);

    const again = await call(stores, REDEEM, { code }, { session });

    assert.equal(again.status, 200);
    assert.equal(again.body.status, "already");
    assert.equal(again.body.number, card.number);
    assert.equal(again.body.giftCard, 6000);
    assert.equal(await giftBalance(stores, PAT), 6000, "nothing moved");
  });

  it("4. A redeem whose grant fails after the claim is finished by a "
    + "retry and by the jobs, and the balance arrives once", async (t) => {
    quiet(t);

    const { finishClaims, redeemCard } = await lib();
    const jobs = { env: {}, mail: async () => ({}), now: NOW, realNow: NOW };

    // A retry of the redeem.
    const retried = await failedRedeem();

    await redeemCard(retried.stores, { code: retried.code, email: PAT,
      now: NOW });
    assert.equal(await giftBalance(retried.stores, PAT), 5000, "a retry");
    await redeemCard(retried.stores, { code: retried.code, email: PAT,
      now: NOW });
    await finishClaims(retried.stores, { now: NOW });
    assert.equal(await giftBalance(retried.stores, PAT), 5000, "once");

    // The jobs' step.
    const finished = await failedRedeem();

    await finishClaims(finished.stores, { now: NOW });
    assert.equal(await giftBalance(finished.stores, PAT), 5000,
      "finishClaims");
    await finishClaims(finished.stores, { now: NOW });
    await redeemCard(finished.stores, { code: finished.code, email: PAT,
      now: NOW });
    assert.equal(await giftBalance(finished.stores, PAT), 5000, "once");

    // The jobs' run, which takes that step.
    const ran = await failedRedeem();

    await runJobs(ran.stores, jobs);
    assert.equal(await giftBalance(ran.stores, PAT), 5000, "runJobs");
    await runJobs(ran.stores, jobs);
    assert.equal(await giftBalance(ran.stores, PAT), 5000, "once");
  });

  it("5. An unknown code, a void card, a pending card, an empty card and "
    + "a card another account claimed all get the same answer and move "
    + "nothing", async (t) => {
    quiet(t);

    const { redeemCard, spendCard, voidCard } = await lib();
    const pend = async (stores, number) => {
      const key = `giftcard/${number}`;

      await stores.orders.set(key, {
        ...(await stores.orders.get(key)), status: "pending",
      });
    };
    const cases = {
      unknown: async () => null,
      void: async (stores, { card }) => voidCard(stores, card.number, {
        reason: "lost in the mail", now: NOW,
      }),
      pending: async (stores, { card }) => pend(stores, card.number),
      empty: async (stores, { card }) => spendCard(stores, card.number, {
        amount: 5000, note: "at the market", by: "farm", now: NOW,
      }),
      claimed: async (stores, { code }) => redeemCard(stores, {
        code, email: SAM, now: NOW,
      }),
    };

    for (const [name, setup] of Object.entries(cases)) {
      const stores = testStores();
      const made = await issue(stores);
      await setup(stores, made);

      const code = name === "unknown" ? unknownCode(0) : made.code;
      const before = await balanceOfCard(stores, made.card.number);
      const session = await createSession(stores, PAT, { now: NOW });

      assert.deepEqual(await redeemCard(stores, {
        code, email: PAT, now: NOW,
      }), { status: "invalid" }, `${name}: the library's answer`);

      const answer = await call(stores, REDEEM, { code }, { session });

      assert.equal(answer.status, 422, name);
      assert.deepEqual(answer.body, INVALID, name);
      assert.equal(await giftBalance(stores, PAT), 0, `${name}: nothing`);
      assert.equal(await balanceOfCard(stores, made.card.number), before,
        `${name}: the card is as it was`);
      if (name === "claimed") {
        assert.equal(await giftBalance(stores, SAM), 5000, "Sam keeps it");
      }
    }
  });

  it("6. The sixth wrong code in an hour from one address or one account "
    + "is refused with the limit's message, and a right code is refused "
    + "too until the hour passes", async (t) => {
    quiet(t);

    const later = new Date(NOW.getTime() + HOUR + 60_000);

    // One address, across both endpoints, signed out and in.
    {
      const stores = testStores();
      const { card, code } = await issue(stores);
      const ip = "198.51.100.7";
      const sessions = [
        await createSession(stores, "ann@example.com", { now: NOW }),
        await createSession(stores, "ben@example.com", { now: NOW }),
      ];

      for (let i = 0; i < 5; i += 1) {
        const miss = i < 3
          ? await call(stores, BALANCE, { code: unknownCode(i) }, { ip })
          : await call(stores, REDEEM, { code: unknownCode(i) }, {
            ip, session: sessions[i - 3],
          });

        assert.equal(miss.status, 422, `miss ${i + 1}`);
        assert.deepEqual(miss.body, INVALID, `miss ${i + 1}`);
      }

      const sixth = await call(stores, BALANCE, { code: unknownCode(5) }, {
        ip,
      });

      assert.equal(sixth.status, 429);
      assert.deepEqual(sixth.body, TOO_MANY);

      const right = await call(stores, BALANCE, { code }, { ip });

      assert.equal(right.status, 429, "a right code from the address");
      assert.deepEqual(right.body, TOO_MANY);

      const signedIn = await call(stores, REDEEM, { code }, {
        ip, session: await createSession(stores, "cy@example.com", {
          now: NOW,
        }),
      });

      assert.equal(signedIn.status, 429, "a right redeem from the address");
      assert.deepEqual(signedIn.body, TOO_MANY);
      assert.equal(await balanceOfCard(stores, card.number), 5000);

      const after = await call(stores, BALANCE, { code }, {
        ip, now: later,
      });

      assert.equal(after.status, 200, "the hour has passed");
    }

    // One account, from a new address each try.
    {
      const stores = testStores();
      const { card, code } = await issue(stores);
      const session = await createSession(stores, PAT, { now: NOW });
      const ip = (n) => `192.0.2.${n + 1}`;

      for (let i = 0; i < 5; i += 1) {
        const miss = await call(stores, i < 2 ? BALANCE : REDEEM, {
          code: unknownCode(i),
        }, { ip: ip(i), session });

        assert.equal(miss.status, 422, `miss ${i + 1}`);
        assert.deepEqual(miss.body, INVALID, `miss ${i + 1}`);
      }

      const sixth = await call(stores, REDEEM, { code: unknownCode(5) }, {
        ip: ip(5), session,
      });

      assert.equal(sixth.status, 429);
      assert.deepEqual(sixth.body, TOO_MANY);

      const right = await call(stores, REDEEM, { code }, {
        ip: ip(6), session,
      });

      assert.equal(right.status, 429, "a right code from the account");
      assert.deepEqual(right.body, TOO_MANY);
      assert.equal(await giftBalance(stores, PAT), 0);
      assert.equal(await balanceOfCard(stores, card.number), 5000);

      const after = await call(stores, REDEEM, { code }, {
        ip: ip(7), session, now: later,
      });

      assert.equal(after.status, 200, "the hour has passed");
      assert.equal(after.body.status, "added");
    }
  });

  it("7. A redeem that would take the account past its cap is refused, "
    + "and the card keeps its balance", async (t) => {
    quiet(t);

    const { redeemCard } = await lib();
    const stores = testStores();
    const session = await createSession(stores, PAT, { now: NOW });

    for (const amount of [25000, 23000]) {
      const { code } = await issue(stores, { amount });

      assert.equal((await call(stores, REDEEM, { code }, {
        session,
      })).status, 200);
    }
    assert.equal(await giftBalance(stores, PAT), 48000);

    const { card, code } = await issue(stores, { amount: 2500 });
    const refused = await call(stores, REDEEM, { code }, { session });

    assert.equal(refused.status, 422);
    assert.deepEqual(Object.keys(refused.body), ["errors"]);
    assert.deepEqual(Object.keys(refused.body.errors), ["code"]);
    assert.match(refused.body.errors.code, /\$500(?![0-9])/,
      "the message names the cap in dollars");
    assert.equal((await redeemCard(stores, {
      code, email: PAT, now: NOW,
    })).status, "over_cap");
    assert.equal(await balanceOfCard(stores, card.number), 2500);
    assert.equal(await giftBalance(stores, PAT), 48000);
  });

  it("8. The balance endpoint answers a valid code with the number and "
    + "balance, and nothing that names the buyer or recipient",
  async (t) => {
    quiet(t);

    const { spendCard } = await lib();
    const stores = testStores();
    const { card, code } = await issue(stores);

    await spendCard(stores, card.number, {
      amount: 1500, note: "eggs", by: "farm", now: NOW,
    });

    const answer = await call(stores, BALANCE, { code });

    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body, { number: card.number, balance: 3500 });

    const text = JSON.stringify(answer.body).toLowerCase();

    for (const named of [BUYER.name, BUYER.email, RECIPIENT.name,
      RECIPIENT.email, MESSAGE]) {
      assert.equal(text.includes(named.toLowerCase()), false, named);
    }
  });

  it("9. giftcards redeem takes an amount off an unclaimed card and refuses "
    + "more than its balance. claim moves a card to an account. void stops "
    + "a card. resend mints a new code, sends it, and the old code stops "
    + "working. Each writes its log line with addresses masked",
  async (t) => {
    const lines = capture(t);
    const { findByCode, getCard, redeemCard } = await lib();
    const stores = testStores();
    const lineOf = (event) => {
      const found = parsed(lines).filter((l) => l.event === event);

      assert.equal(found.length, 1, `one ${event} line`);

      return JSON.stringify(found[0]);
    };
    const plain = [BUYER.email, RECIPIENT.email, SAM];

    // Redeem in person.
    const spent = await issue(stores);

    await run(stores, ["redeem", spent.card.number], {
      flags: { amount: "20", note: "at the market" },
    });
    assert.equal(await balanceOfCard(stores, spent.card.number), 3000);
    await run(stores, ["redeem", spent.card.number], {
      flags: { amount: "40" },
    }).catch(() => null);
    assert.equal(await balanceOfCard(stores, spent.card.number), 3000,
      "more than the balance is refused");

    // Claim for an account.
    const moved = await issue(stores, { amount: 4000 });

    await run(stores, ["claim", moved.card.number], { flags: { to: SAM } });
    assert.equal(await giftBalance(stores, SAM), 4000);
    assert.equal(await balanceOfCard(stores, moved.card.number), 0);

    // Void.
    const stopped = await issue(stores);

    await run(stores, ["void", stopped.card.number], {
      flags: { reason: "lost in the mail" },
    });
    assert.equal((await getCard(stores, stopped.card.number)).status, "void");
    assert.deepEqual(await redeemCard(stores, {
      code: stopped.code, email: PAT, now: NOW,
    }), { status: "invalid" });

    // Resend.
    const box = mailbox();
    const again = await issue(stores);

    await run(stores, ["resend", again.card.number], { mail: box.mail });

    const [message] = box.sent;

    assert.ok(message && addressed(message, RECIPIENT.email),
      "sent to the recipient");

    const [fresh] = codesIn(message);

    assert.ok(fresh && normal(fresh) !== normal(again.code), "a new code");
    assert.equal((await findByCode(stores, fresh)).number, again.card.number);
    assert.equal(await findByCode(stores, again.code), null,
      "the old code stops working");

    // The log lines: the card's number, and every address masked.
    const logged = {
      "giftcard.redeem": [spent.card.number, []],
      "giftcard.claim": [moved.card.number, [SAM]],
      "giftcard.void": [stopped.card.number, []],
      "giftcard.resend": [again.card.number, [RECIPIENT.email]],
    };

    for (const [event, [number, masked]] of Object.entries(logged)) {
      const line = lineOf(event);

      assert.ok(line.includes(number), `${event} names ${number}`);
      for (const email of masked) {
        assert.ok(line.includes(maskEmail(email)), `${event} masks ${email}`);
      }
      for (const email of plain) {
        assert.equal(line.toLowerCase().includes(email), false,
          `${event} holds ${email}`);
      }
    }
  });

  it("10. giftcards issue --number 2026-001 --sold 2026-12-12 --no-send "
    + "enters a card with that number and date, sends nothing, and the "
    + "next card issued in 2026 is 2026-002", async (t) => {
    quiet(t);

    const { getCard } = await lib();
    const stores = testStores();
    const box = mailbox();
    const now = new Date("2026-12-14T15:00:00Z");

    await run(stores, ["issue"], {
      now, mail: box.mail,
      flags: {
        amount: "50", buyer: BUYER.email, "buyer-name": BUYER.name,
        to: RECIPIENT.email, "to-name": RECIPIENT.name, message: MESSAGE,
        number: "2026-001", sold: "2026-12-12", "no-send": true,
      },
    });

    const card = await getCard(stores, "2026-001");

    assert.ok(card, "the card is entered as 2026-001");
    assert.equal(card.amount, 5000);
    assert.ok(String(card.soldAt).startsWith("2026-12-12"), card.soldAt);
    assert.deepEqual(box.sent, [], "nothing is sent");

    const next = await issue(stores, { now });

    assert.equal(next.card.number, "2026-002");
  });

  it("11. giftcards report lists each card with its sale date, value, "
    + "amount spent, amount claimed and balance, and totals what is "
    + "outstanding", async (t) => {
    quiet(t);

    const {
      claimCard, getCard, printCards, reportCards, spendCard, voidCard,
    } = await lib();
    const stores = testStores();
    const at = (day) => new Date(`${day}T15:00:00Z`);
    const a = await issue(stores, { amount: 5000, now: at("2026-03-02") });
    const b = await issue(stores, { amount: 4000, now: at("2026-05-10") });
    const c = await issue(stores, { amount: 2500, now: at("2026-07-04") });
    const d = await issue(stores, { amount: 10000, now: at("2026-11-27") });
    // A blank card, printed for a market and not yet activated.
    const [blank] = (await printCards(stores, {
      count: 1, now: at("2026-12-01"),
    })).cards;

    await issue(stores, { amount: 3000, now: at("2027-01-05") });
    await spendCard(stores, a.card.number, {
      amount: 2000, note: "eggs", by: "farm", now: at("2026-04-01"),
    });
    await claimCard(stores, b.card.number, { email: SAM,
      now: at("2026-06-01") });
    await voidCard(stores, c.card.number, { reason: "lost",
      now: at("2026-08-01") });

    const sold = async (x) => (await getCard(stores, x.card.number)).soldAt;
    const rows = [
      [a, 5000, 2000, 0, 0, 3000], [b, 4000, 0, 4000, 0, 0],
      [c, 2500, 0, 0, 2500, 0], [d, 10000, 0, 0, 0, 10000],
    ];
    const expected = [];

    for (const [x, amount, spent, claimed, voided, balance] of rows) {
      expected.push({
        number: x.card.number, soldAt: await sold(x), amount, spent,
        claimed, voided, balance,
      });
    }

    const stored = await getCard(stores, blank.number);
    const empty = {
      number: blank.number, soldAt: stored.soldAt, amount: 0, spent: 0,
      claimed: 0, voided: 0, balance: 0,
    };

    assert.ok(!stored.soldAt, "a blank card has no sale date");

    const report = await reportCards(stores, { year: 2026 });
    // The fields criterion 11 names, with the card's number.
    const named = ({ number, soldAt, amount, spent, claimed, balance }) =>
      ({ number, soldAt, amount, spent, claimed, balance });

    assert.deepEqual([...report.cards]
      .sort((p, q) => (p.number < q.number ? -1 : 1)).map(named),
    [...expected, empty].map(named));
    assert.equal(report.outstanding, 13000, "the blank card adds nothing");

    const said = await run(stores, ["report"], { flags: { year: "2026" } });

    assert.ok(said.some((l) => l.includes(blank.number)),
      `the blank card is listed: ${said.join("\n")}`);

    for (const row of expected) {
      const line = said.find((l) => l.includes(row.number));

      assert.ok(line, `a line for ${row.number}`);
      assert.ok(line.includes(String(row.soldAt).slice(0, 10)),
        `${row.number}'s sale date: ${line}`);
      for (const cents of [row.amount, row.spent, row.claimed,
        row.balance]) {
        assert.match(line, dollars(cents), `${row.number}: ${line}`);
      }
    }
    assert.equal(said.some((l) => l.includes("2027-0001")), false,
      "only 2026's cards");
    assert.ok(said.some((l) => dollars(13000).test(l)),
      `the outstanding total: ${said.join("\n")}`);
  });

  it("12. Deleting an account with a gift card balance issues a new card "
    + "for the balance, emails it to the address, and leaves no ledger. "
    + "Deleting one with only farm credit leaves no ledger", async (t) => {
    quiet(t);

    const { cardBalance, findByCode, getCard, redeemCard, reportCards }
      = await lib();
    const stores = testStores();
    const news = { removeContact: async () => "removed" };
    const box = mailbox();
    const from = { group: "vff", round: "2026-11-22", kind: "host" };
    const forget = (email) => forgetCustomer(stores, email, {
      apply: true, env: ENV, news, now: NOW, mail: box.mail, by: "tester",
    });

    // Pat: gift card money and store credit.
    const { code } = await issue(stores, { amount: 6000 });

    await redeemCard(stores, { code, email: PAT, now: NOW });
    await grantCredit(stores, PAT, {
      amount: 1500, from, now: NOW, timeZone: ZONE,
    });
    assert.equal(await giftBalance(stores, PAT), 6000);

    const r = await forget(PAT);

    assert.equal(r.ok, true);
    assert.deepEqual(await ledgersLeft(stores), [],
      "no ledger");

    const cards = await Promise.all((await reportCards(stores, {
      year: 2026,
    })).cards.map((row) => getCard(stores, row.number)));
    const reissued = cards.filter((c) => c.origin === "reissue");

    assert.equal(reissued.length, 1, "one new card");
    assert.equal(reissued[0].amount, 6000, "for the gift card balance");
    assert.equal(JSON.stringify(reissued[0]).toLowerCase().includes(PAT),
      false, "the new card keeps no buyer or recipient address");

    const told = box.sent.filter((m) => addressed(m, PAT));

    assert.equal(told.length, 1, "emailed to the address");

    const found = await Promise.all(codesIn(told[0])
      .map((c) => findByCode(stores, c)));
    const card = found.find((c) => c && c.number === reissued[0].number);

    assert.ok(card, "the email holds the new card's code");
    assert.equal(cardBalance(card), 6000);

    // Sam: store credit only.
    await grantCredit(stores, SAM, {
      amount: 2000, from, now: NOW, timeZone: ZONE,
    });
    assert.equal((await forget(SAM)).ok, true);
    assert.deepEqual(await ledgersLeft(stores), [],
      "no ledger");
  });

  it("13. Retention scrubs a card's buyer and recipient and keeps its "
    + "number, value, sale date and state", async (t) => {
    quiet(t);

    const { getCard, scrubCards } = await lib();
    const stores = testStores();
    const old = await issue(stores, {
      amount: 4000, now: new Date("2026-03-02T15:00:00Z"),
    });
    const recent = await issue(stores, {
      amount: 3000, now: new Date("2034-03-01T15:00:00Z"),
    });
    const before = await getCard(stores, old.card.number);

    await scrubCards(stores, { now: new Date("2034-03-10T15:00:00Z") });

    const after = await getCard(stores, old.card.number);
    const text = JSON.stringify(after).toLowerCase();

    for (const named of [BUYER.name, BUYER.email, RECIPIENT.name,
      RECIPIENT.email, MESSAGE]) {
      assert.equal(text.includes(named.toLowerCase()), false, named);
    }
    assert.equal(after.number, before.number);
    assert.equal(after.amount, 4000);
    assert.equal(after.soldAt, before.soldAt);
    assert.equal(after.state, before.state);
    assert.equal(after.state, "RI");

    const kept = await getCard(stores, recent.card.number);

    assert.equal(kept.buyer.email, BUYER.email, "a recent card is kept");
    assert.equal(kept.recipient.email, RECIPIENT.email);
  });

  it("16. lib/giftcards.mjs is on the record-shape check's list", () => {
    const path = "netlify/functions/lib/giftcards.mjs";

    assert.ok(SHAPE_PATHS.includes(path));
    assert.deepEqual(touchesShape([path]), [path]);
  });

  it("17. giftcards print --count N makes N blank cards, each with a "
    + "number and a code and no value, and one PDF sheet of them. A blank "
    + "card's code gets the answer an unknown code gets", async (t) => {
    const lines = capture(t);
    const { getCard, printCards, redeemCard } = await lib();
    const stores = testStores();
    const dir = mkdtempSync(join(tmpdir(), "giftcards-print-"));
    const out = join(dir, "sheet.pdf");

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    // One card sold first, so the sheet takes the next numbers.
    await issue(stores);
    await run(stores, ["print"], { flags: { count: "3", out } });

    for (const number of ["2026-002", "2026-003", "2026-004"]) {
      const card = await getCard(stores, number);

      assert.ok(card, `${number} is printed`);
      assert.equal(card.status, "blank", number);
      assert.equal(card.origin, "print", number);
      assert.equal(card.amount, 0, number);
      assert.ok(!card.soldAt, `${number} has no sale date`);
      assert.equal(typeof card.codeHash, "string", `${number} has a code`);
    }
    assert.equal(await getCard(stores, "2026-005"), null, "three, no more");
    assert.ok(existsSync(out), "the sheet is written where --out says");

    const sheet = readFileSync(out);

    assert.ok(sheet.length > 0, "the sheet is not empty");
    assert.equal(sheet.subarray(0, 4).toString("latin1"), "%PDF");

    // The library's sheet: the blank cards and their codes, in order.
    const printed = await printCards(stores, { count: 2, now: NOW });

    assert.deepEqual(printed.cards.map((c) => c.number),
      ["2026-005", "2026-006"]);
    assert.equal(printed.codes.length, 2);
    printed.codes.forEach((code, i) => {
      assert.equal(printed.cards[i].codeHash, sha256(normal(code)));
    });
    for (const code of printed.codes) {
      assert.deepEqual(await stores.orders.get(
        `giftcard-code/${sha256(normal(code))}`),
      { number: printed.cards[printed.codes.indexOf(code)].number });
    }

    // A blank card's code answers as an unknown one, on both endpoints.
    const [blank] = printed.codes;
    const session = await createSession(stores, PAT, { now: NOW });

    for (const path of [BALANCE, REDEEM]) {
      const known = await call(stores, path, { code: blank }, {
        session, ip: "203.0.113.21",
      });
      const unknown = await call(stores, path, { code: unknownCode(0) }, {
        session, ip: "203.0.113.22",
      });

      assert.deepEqual(known, unknown, path);
      assert.deepEqual(known, { status: 422, body: INVALID }, path);
    }
    assert.deepEqual(await redeemCard(stores, {
      code: blank, email: PAT, now: NOW,
    }), { status: "invalid" });
    assert.equal(await giftBalance(stores, PAT), 0);

    for (const code of printed.codes) {
      for (const record of everyRecord(stores)) {
        assert.equal(holdsCode(record.text, code), false,
          `${record.where} holds ${code}`);
      }
      for (const line of lines) {
        assert.equal(holdsCode(line, code), false, `a log line holds ${
          code}: ${line}`);
      }
    }
  });

  it("18. giftcards activate <number> --amount N --paid .. gives a blank "
    + "card its value and sale date and makes it active, once, logs it, "
    + "and refuses an amount outside the card's caps", async (t) => {
    const lines = capture(t);
    const { getCard, printCards, redeemCard, reportCards } = await lib();
    const stores = testStores();
    const { cards, codes } = await printCards(stores, { count: 8, now: NOW });
    const [first, ...rest] = cards.map((c) => c.number);
    const activate = (number, amount, paid) => run(stores, [
      "activate", number,
    ], { flags: { amount, paid } }).catch(() => null);
    const untouched = async (number, why) => {
      const card = await getCard(stores, number);

      assert.equal(card.status, "blank", why);
      assert.equal(card.amount, 0, why);
      assert.ok(!card.soldAt, why);
    };

    await activate(first, "40", "cash");

    const card = await getCard(stores, first);

    assert.equal(card.status, "active");
    assert.equal(card.amount, 4000);
    assert.ok(String(card.soldAt).startsWith("2026-12-12"), card.soldAt);

    // Once: a second activation is refused and changes nothing.
    await activate(first, "60", "cash");
    assert.deepEqual(await getCard(stores, first), card, "changes nothing");

    const logged = parsed(lines).filter((l) => l.event === "giftcard.activate");

    assert.equal(logged.length, 1, "one giftcard.activate line");
    assert.ok(JSON.stringify(logged[0]).includes(first), "names the card");
    assert.match(JSON.stringify(logged[0]), /(?<![0-9])4000(?![0-9])/,
      "names the amount in cents");

    // The caps, $1 to $500 in whole dollars, and the ways to pay.
    const [zero, negative, over, fraction, badPaid, ...others] = rest;

    await activate(zero, "0", "cash");
    await untouched(zero, "$0 is refused");
    await activate(negative, "-5", "cash");
    await untouched(negative, "a negative amount is refused");
    await activate(over, "501", "cash");
    await untouched(over, "$501 is refused");
    await activate(fraction, "12.50", "cash");
    await untouched(fraction, "a fraction is refused");
    await activate(badPaid, "20", "bitcoin");
    await untouched(badPaid, "an unknown --paid is refused");

    const ways = [["1", "venmo"], ["500", "check"]];

    for (const [i, [amount, paid]] of ways.entries()) {
      await activate(others[i], amount, paid);
      assert.equal((await getCard(stores, others[i])).status, "active",
        `--paid ${paid}`);
    }
    // A card payment is rung up in Square, so --paid card names that
    // sale (criterion 27): a $75 sale at the register, attached.
    const register = {
      id: "GC-REGISTER-75", customer: BUYER,
      lines: [{ name: "Gift card", qty: 1, unitPrice: 75 }],
      totals: { total: 7500, deliveryFee: 0 },
    };
    const rung = await square.createOrder(register, "giftcard-test-75", {
      env: FAKE_ENV,
    });

    await square.createPayment({
      order: register, squareOrderId: rung.squareOrderId,
      customerId: rung.customerId, key: "giftcard-test-75",
      source: { cash: true }, amount: 7500,
    }, { env: FAKE_ENV });
    await run(stores, ["activate", badPaid], { flags: {
      amount: "75", paid: "card", "square-order": rung.squareOrderId,
    } }).catch(() => null);
    assert.equal((await getCard(stores, badPaid)).status, "active",
      "--paid card");

    // The report counts what was activated as outstanding.
    const total = 4000 + 100 + 50000 + 7500;

    assert.equal((await reportCards(stores, { year: 2026 })).outstanding,
      total);

    const said = await run(stores, ["report"], { flags: { year: "2026" } });

    assert.ok(said.some((l) => dollars(total).test(l)),
      `the outstanding total: ${said.join("\n")}`);

    // The code now redeems for the amount.
    assert.deepEqual(await redeemCard(stores, {
      code: codes[0], email: PAT, now: NOW,
    }), { status: "added", number: first, amount: 4000 });
  });

  it("19. Deleting an account neither mints nor loses gift card money",
    async (t) => {
      quiet(t);

      const { redeemCard } = await lib();

      // What lands in the gap, once the new card is being written and
      // before the ledger is gone. `spends`: what a spend that went
      // through would rightly take.
      const landings = {
        "an email change's move": {
          emails: [PAT, NEW],
          land: (stores) => landedMove(stores, PAT, NEW, {
            by: "tester", now: NOW,
          }),
        },
        "a card added": {
          setup: async (stores) => (await issue(stores, { amount: 3000 }))
            .code,
          land: (stores, code) => redeemCard(stores, {
            code, email: PAT, now: NOW,
          }),
        },
        "a spend": {
          spends: 2000,
          land: (stores) => spendCredit(stores, PAT, {
            orderId: "NFF-2612-GAPS", amount: 2000, now: NOW,
            kind: "giftcard",
          }),
        },
      };

      for (const [what, landing] of Object.entries(landings)) {
        const stores = await holding();
        const extra = landing.setup ? await landing.setup(stores) : null;
        const emails = landing.emails || [PAT];
        const before = await giftMoney(stores, emails);
        const seen = {};

        onWrite(stores.orders, isReissue, {
          before: async () => {
            seen.held = await giftBalance(stores, PAT);
          },
          after: async () => {
            seen.landed = settled(landing.land(stores, extra));
            await aMoment(seen.landed);
          },
        });
        assert.equal((await forget(stores, PAT)).ok, true, what);
        assert.equal(seen.held, 0, `${what}: the ledger is out of use `
          + "before the new card is written");

        const landed = await seen.landed;
        const spent = landing.spends && !landed.error ? landing.spends : 0;

        await jobs(stores);
        assert.equal(await giftMoney(stores, emails) + spent, before, what);
      }

      // A deletion that fails at any step after the new card is
      // written, then is run again.
      const clean = await holding();
      const counted = steps(clean, { from: isReissue });

      await forget(clean, PAT, counted.mail);
      assert.ok(counted.count > 0, "steps follow the new card");
      for (let at = 1; at <= counted.count; at += 1) {
        const stores = await holding();
        const failing = steps(stores, { failAt: at, from: isReissue });

        await settled(forget(stores, PAT, failing.mail));
        assert.equal(await giftMoney(stores, [PAT]), 5000,
          `failed at step ${at} of ${counted.count}`);
        // A second request while the job holds it unfinished
        // (docs/resumable-jobs.md, Account deletion, criterion 8, James,
        // 2026-12-15).
        assert.equal((await forget(stores, PAT)).message, ALREADY,
          `run again after step ${at}`);
        await jobs(stores);
        assert.equal(await giftMoney(stores, [PAT]), 5000,
          `run again after step ${at}`);
      }
    });

  it("20. The wrong-code limit counts every miss", async (t) => {
    quiet(t);

    // Counts the lookups of a code.
    const lookups = (stores) => {
      const state = { count: 0 };
      const real = stores.orders.get.bind(stores.orders);

      stores.orders.get = async (key) => {
        if (String(key).startsWith("giftcard-code/")) state.count += 1;

        return real(key);
      };

      return state;
    };
    const burst = (stores, path, options) => Promise.all(Array.from(
      { length: 100 }, (_, i) => call(stores, path, { code: missCode(i) },
        options(i))));
    const bounded = (answers, looked, what) => {
      const refused = answers.filter((a) => a.status === 429
        && isDeepStrictEqual(a.body, TOO_MANY)).length;

      assert.ok(looked.count <= 5, `${what}: ${looked.count} lookups`);
      assert.ok(refused >= 95, `${what}: ${refused} refused`);
    };

    // From one address.
    {
      const stores = testStores();
      const looked = lookups(stores);

      bounded(await burst(stores, BALANCE, () => ({ ip: "198.51.100.9" })),
        looked, "one address");
    }

    // By one account, from a new address each.
    {
      const stores = testStores();
      const session = await createSession(stores, PAT, { now: NOW });
      const looked = lookups(stores);

      bounded(await burst(stores, REDEEM, (i) => ({
        session, ip: `198.18.${Math.floor(i / 200)}.${i % 200 + 1}`,
      })), looked, "one account");
    }

    // With no address: one bucket for all of them.
    {
      const stores = testStores();

      for (let i = 0; i < 5; i += 1) {
        assert.equal((await call(stores, BALANCE, { code: missCode(i) }, {
          ip: "",
        })).status, 422, `miss ${i + 1} with no address`);
      }

      const sixth = await call(stores, BALANCE, { code: missCode(5) }, {
        ip: "",
      });

      assert.deepEqual(sixth, { status: 429, body: TOO_MANY },
        "the sixth with no address");
    }
  });

  it("21. The $500 account cap holds when claims race", async (t) => {
    quiet(t);

    const { cardBalance, getCard, redeemCard } = await lib();
    const stores = testStores();
    const cards = [
      await issue(stores, { amount: 30000 }),
      await issue(stores, { amount: 30000 }),
    ];
    const answers = await Promise.all(cards.map(({ code }) => redeemCard(
      stores, { code, email: PAT, now: NOW })));

    assert.deepEqual(answers.map((a) => a.status).sort(),
      ["added", "over_cap"]);
    assert.ok(await giftBalance(stores, PAT) <= 50000,
      `Pat holds ${await giftBalance(stores, PAT)}`);

    const refused = cards[answers.findIndex((a) => a.status === "over_cap")];
    const kept = await getCard(stores, refused.card.number);

    assert.equal(cardBalance(kept), 30000, "the refused card keeps its value");
    assert.ok(!kept.claimed, "the refused card is not claimed");
    assert.equal((await redeemCard(stores, {
      code: refused.code, email: SAM, now: NOW,
    })).status, "added", "and is still claimable");
    assert.equal(await giftBalance(stores, SAM), 30000);
  });

  it("22. The print sheet is written for its owner only and never over a "
    + "file", async (t) => {
    quiet(t);

    const { reportCards } = await lib();
    const stores = testStores();
    const dir = mkdtempSync(join(tmpdir(), "giftcards-sheet-"));
    const made = async () => (await reportCards(stores)).cards.length;

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const out = join(dir, "sheet.pdf");

    await run(stores, ["print"], { flags: { count: "2", out } });
    assert.equal(statSync(out).mode & 0o777, 0o600, "mode 0600");
    assert.equal(await made(), 2);

    // An existing path.
    const kept = join(dir, "kept.pdf");

    writeFileSync(kept, "keep");
    await assert.rejects(run(stores, ["print"], {
      flags: { count: "2", out: kept },
    }));
    assert.equal(readFileSync(kept, "utf8"), "keep", "nothing printed");
    assert.equal(await made(), 2, "no card made");

    // A sheet that cannot be written.
    const nowhere = join(dir, "missing", "sheet.pdf");

    await assert.rejects(run(stores, ["print"], {
      flags: { count: "2", out: nowhere },
    }));
    assert.equal(existsSync(nowhere), false);
    assert.equal(await made(), 2, "no card made for a sheet not written");
  });

  it("23. One card added several times at once by one account is added "
    + "once", async (t) => {
    const lines = capture(t);
    const { redeemCard } = await lib();
    const stores = testStores();
    const { code } = await issue(stores);
    const answers = await Promise.all(Array.from({ length: 5 },
      () => redeemCard(stores, { code, email: PAT, now: NOW })));

    assert.deepEqual(answers.map((a) => a.status).sort(),
      ["added", "already", "already", "already", "already"]);
    assert.equal(parsed(lines).filter((l) => l.event === "giftcard.add")
      .length, 1, "one log line");
    assert.equal(await giftBalance(stores, PAT), 5000);
  });

  it("24. A claim follows its account", async (t) => {
    quiet(t);

    const { redeemCard } = await lib();
    // Pat, with $10 on the account, and a $50 card to add.
    const start = async () => {
      const stores = testStores();

      await grantGiftCard(stores, PAT, {
        amount: 1000, card: "2026-900", now: NOW,
      });

      return { stores, ...await issue(stores) };
    };
    const move = (stores) => landedMove(stores, PAT, SAM, {
      by: "tester", now: NOW,
    });
    const retry = (stores, code) => redeemCard(stores, {
      code, email: SAM, now: NOW,
    });
    const once = async (stores, what) => {
      assert.equal(await giftBalance(stores, SAM), 6000,
        `${what}: granted to the new address, once`);
      assert.equal(await giftBalance(stores, PAT), 0,
        `${what}: nothing at the old address`);
    };

    // The move lands after the claim is written, before its grant: then
    // the retry and the jobs, in either order.
    for (const retryFirst of [true, false]) {
      const what = retryFirst ? "retry, then the jobs" : "jobs, then retry";
      const { stores, card, code } = await start();

      onWrite(stores.orders, (key, value) => key === `giftcard/${card.number}`
        && !!value && !!value.claimed && !value.claimed.grantedAt, {
        after: () => move(stores),
      });
      await settled(redeemCard(stores, { code, email: PAT, now: NOW }));
      if (!retryFirst) await jobs(stores);
      assert.equal((await retry(stores, code)).status, "already",
        `${what}: the retry answers that the card is on the account`);
      await jobs(stores);
      await once(stores, what);
    }

    // The claim arrives while the move is under way.
    {
      const { stores, code } = await start();

      onWrite(stores.customers, (key, value) => key.startsWith("credit/")
        && !!value && !!value.movingTo, {
        after: () => settled(redeemCard(stores, {
          code, email: PAT, now: NOW,
        })),
      });
      await move(stores);
      await jobs(stores);
      assert.ok(["already", "added"].includes((await retry(stores, code))
        .status), "mid-move: the retry finds the card on the account");
      await jobs(stores);
      await once(stores, "mid-move");
    }
  });

  it("25. A grant owed is never dropped and never paid to an account that "
    + "is gone", async (t) => {
    quiet(t);

    const { cardBalance, getCard, redeemCard } = await lib();

    // A claim cut short, then the account deleted, then the jobs.
    {
      const { stores, card } = await failedRedeem();

      assert.equal((await forget(stores, PAT)).ok, true);
      assert.deepEqual((await reissuedCards(stores)).map(cardBalance), [5000],
        "the grant owed is finished, then reissued");
      assert.ok((await getCard(stores, card.number)).claimed.grantedAt,
        "the claim is finished");
      await jobs(stores);
      assert.deepEqual(await ledgersLeft(stores), [],
        "the jobs bring back no ledger for the address");
    }

    // A void while the grant is owed.
    {
      const { stores, card } = await failedRedeem();
      const before = await getCard(stores, card.number);

      await assert.rejects(run(stores, ["void", card.number], {
        flags: { reason: "lost" },
      }), (error) => /claim/i.test(error.message)
        && /again/i.test(error.message));
      assert.deepEqual(await getCard(stores, card.number), before,
        "the card is as it was");
      await jobs(stores);
      assert.equal(await giftBalance(stores, PAT), 5000, "the grant lands");
      await run(stores, ["void", card.number], { flags: { reason: "lost" } });
    }

    // A claim that lands while the account is being deleted.
    {
      const stores = await holding();
      const second = await issue(stores, { amount: 3000 });

      onWrite(stores.orders, isReissue, {
        after: () => aMoment(settled(redeemCard(stores, {
          code: second.code, email: PAT, now: NOW,
        }))),
      });
      assert.equal((await forget(stores, PAT)).ok, true);
      await jobs(stores);
      assert.deepEqual(await ledgersLeft(stores), [],
        "the jobs pay nothing to the address");
      assert.equal(await giftMoney(stores, []), 8000, "nothing dropped");
    }

    // A redeem whose claim is written as the account is deleted, and
    // whose grant comes after.
    {
      const stores = await holding();
      const second = await issue(stores, { amount: 3000 });

      onWrite(stores.orders, (key, value) => key === cardKeyOf(second)
        && !!value && !!value.claimed, { after: () => forget(stores, PAT) });
      await settled(redeemCard(stores, {
        code: second.code, email: PAT, now: NOW,
      }));
      await jobs(stores);
      assert.deepEqual(await ledgersLeft(stores), [],
        "a grant after the deletion makes no ledger for the address");
      assert.equal(await giftMoney(stores, []), 8000,
        "and drops nothing");
    }
  });

  it("26. Deletion reissues whatever gift card balance the account holds",
    async (t) => {
      quiet(t);

      const { cardBalance, findByCode, redeemCard } = await lib();

      // Cents, from a partial refund to the gift card payment.
      {
        const stores = testStores();
        const box = mailbox();
        const spend = { orderId: "NFF-2612-CENT", now: NOW, kind: "giftcard" };

        await grantGiftCard(stores, PAT, {
          amount: 5000, card: "2026-900", now: NOW,
        });
        await spendCredit(stores, PAT, { ...spend, amount: 3000 });
        await restoreCredit(stores, PAT, {
          ...spend, amount: 1234, refundId: "refund-cents",
        });
        assert.equal(await giftBalance(stores, PAT), 3234);
        assert.equal((await forget(stores, PAT, box.mail)).ok, true);
        assert.deepEqual((await reissuedCards(stores)).map(cardBalance),
          [3234], "a card for the exact amount");

        const [code] = codesIn(box.sent.find((m) => addressed(m, PAT)));
        const added = await redeemCard(stores, { code, email: SAM, now: NOW })
          .catch((error) => ({ status: error.message }));

        await jobs(stores);
        assert.equal(added.status, "added", "another account adds it");
        assert.equal(await giftBalance(stores, SAM), 3234);
      }

      // Over $500, from an email change's merge.
      {
        const stores = testStores();
        const box = mailbox();

        await grantGiftCard(stores, SAM, {
          amount: 30000, card: "2026-901", now: NOW,
        });
        await grantGiftCard(stores, PAT, {
          amount: 30000, card: "2026-902", now: NOW,
        });
        await landedMove(stores, SAM, PAT, { by: "tester", now: NOW });
        assert.equal(await giftBalance(stores, PAT), 60000);
        assert.equal((await forget(stores, PAT, box.mail)).ok, true,
          "the account can be deleted");

        const cards = await reissuedCards(stores);
        const told = box.sent.filter((m) => addressed(m, PAT));
        const listed = await Promise.all(told.flatMap(codesIn)
          .map((c) => findByCode(stores, c)));

        assert.equal(cards.length, 2, "as many cards as it takes");
        assert.ok(cards.every((c) => cardBalance(c) <= 50000),
          "none over $500");
        assert.equal(cards.reduce((sum, c) => sum + cardBalance(c), 0),
          60000);
        assert.equal(told.length, 1, "one email carries the new codes");
        assert.deepEqual(listed.filter(Boolean).map((c) => c.number).sort(),
          cards.map((c) => c.number).sort(), "the email lists each");
      }
    });

  it("27. A card sold by hand is in Square once", async (t) => {
    quiet(t);

    const { getCard } = await lib();

    for (const paid of ["cash", "venmo", "check"]) {
      const stores = testStores();

      await run(stores, ["issue"], { flags: { ...SALE, paid } });
      await inSquare(stores, "2026-001", {
        amount: 5000, what: `issue --paid ${paid}`,
      });

      const number = await blankCard(stores);

      await run(stores, ["activate", number], {
        flags: { amount: "40", paid, buyer: BUYER.email },
      });
      await inSquare(stores, number, {
        amount: 4000, what: `activate --paid ${paid}`,
      });
    }

    // No buyer named: a Square order with no customer.
    {
      const stores = testStores();

      await run(stores, ["issue"], {
        flags: { amount: "50", paid: "cash", "no-send": true },
      });
      await inSquare(stores, "2026-001", {
        amount: 5000, buyer: false, what: "issue with no buyer",
      });

      const number = await blankCard(stores);

      await run(stores, ["activate", number], {
        flags: { amount: "40", paid: "cash" },
      });
      await inSquare(stores, number, {
        amount: 4000, buyer: false, what: "activate with no buyer",
      });
    }

    // A sale already in Square, paid at the register, is read and
    // recorded, and paid by card the same from issue and activate.
    const stores = testStores();
    const sold = await inRegister("giftcard-test-register-1");

    await run(stores, ["issue"], { flags: {
      ...SALE, amount: sold.dollars, paid: "card", "square-order": sold.id,
    } });

    const issued = await getCard(stores, "2026-001");

    assert.equal(issued.square.orderId, sold.id);
    assert.equal(issued.payment.via, "square", "issue: paid through Square");
    assert.deepEqual(await orderOf(sold.id), sold.before,
      "nothing written to Square");

    const atMarket = await inRegister("giftcard-test-register-2");
    const number = await blankCard(stores);

    await run(stores, ["activate", number], { flags: {
      amount: atMarket.dollars, paid: "card", "square-order": atMarket.id,
    } });

    const activated = await getCard(stores, number);

    assert.equal(activated.square.orderId, atMarket.id);
    assert.equal(activated.payment.via, "square",
      "activate: paid through Square");
    assert.deepEqual(await orderOf(atMarket.id), atMarket.before,
      "nothing written to Square");

    // Refused, with no card made and the blank card left blank.
    const other = await inRegister("giftcard-test-register-3");
    const left = await blankCard(stores);
    const cards = await cardCount(stores);
    const refusals = [
      ["issue", { ...SALE, paid: "card", "square-order": other.id }],
      ["issue", { ...SALE, paid: "card", "square-order": "NO-SUCH-ORDER" }],
      ["issue", { ...SALE, paid: "card" }],
      ["issue", { ...SALE, paid: "bitcoin" }],
      ["activate", { amount: "50", paid: "card" }],
      ["activate", { amount: "50", paid: "card", "square-order": other.id }],
    ];

    for (const [action, flags] of refusals) {
      await assert.rejects(run(stores, action === "issue" ? [action]
        : [action, left], { flags }), `${action} ${JSON.stringify(flags)}`);
    }
    assert.equal(await cardCount(stores), cards, "no card made");
    assert.equal((await getCard(stores, left)).status, "blank");

    // Run again after a failure at any step: one order, one card.
    await afterFailures({ check: oneSale });
  });

  it("28. The report accounts for every card and all the money owed",
    async (t) => {
      quiet(t);

      const { printCards, redeemCard, reportCards, spendCard, voidCard }
        = await lib();
      const stores = testStores();
      const paid = (method, via = method) => ({ payment: { via, method } });
      const cash = await issue(stores, paid("cash"));
      const site = await issue(stores, {
        origin: "site", amount: 3000, ...paid("card", "square"),
      });
      const added = await issue(stores, { amount: 4000, ...paid("venmo") });
      const [blank] = (await printCards(stores, { count: 1, now: NOW }))
        .cards;
      const voided = await issue(stores, { amount: 2000, ...paid("check") });

      // $20 left on the site's card, $25 of the added card's $40 on
      // Pat's ledger, and store credit, which is not gift card money.
      await spendCard(stores, site.card.number, { amount: 1000, now: NOW });
      await redeemCard(stores, { code: added.code, email: PAT, now: NOW });
      await spendCredit(stores, PAT, {
        orderId: "NFF-2612-REPT", amount: 1500, now: NOW, kind: "giftcard",
      });
      await grantCredit(stores, PAT, {
        amount: 1200, now: NOW, timeZone: ZONE,
        from: { group: "vff", round: "2026-11-22", kind: "host" },
      });
      await voidCard(stores, voided.card.number, { reason: "lost", now: NOW });

      const want = {
        [cash.card.number]: ["farm", "cash"],
        [site.card.number]: ["site", "card"],
        [added.card.number]: ["farm", "venmo"],
        [blank.number]: ["print", null],
        [voided.card.number]: ["farm", "check"],
      };
      const report = await reportCards(stores);

      assert.deepEqual(report.cards.map((r) => [
        r.number, r.origin, r.payment ? r.payment.method : null,
      ]), Object.entries(want).map(([n, w]) => [n, ...w]));
      for (const row of report.cards) {
        assert.deepEqual(["origin", "payment", "square"].filter((key) =>
          !Object.hasOwn(JSON.parse(JSON.stringify(row)), key)), [],
        `${row.number}: origin, payment and square are ordinary fields`);
      }
      assert.equal(report.outstanding, 5000 + 2000 + 2500,
        "unadded cards' value and the gift card money on ledgers");

      const said = await run(stores, ["report"]);

      for (const [number, words] of Object.entries(want)) {
        const line = said.find((l) => l.startsWith(number)) || "";

        for (const word of words.filter(Boolean)) {
          assert.ok(line.includes(word), `${number} shows ${word}: ${line}`);
        }
      }
      assert.ok(said.some((l) => /outstanding/i.test(l)
        && dollars(9500).test(l)), said.join("\n"));
    });

  it("29. issue, print and activate take --dry-run, which says what would "
    + "happen and changes nothing", async (t) => {
    const lines = capture(t);
    const { printCards } = await lib();
    const stores = testStores();
    const box = mailbox();
    const dir = mkdtempSync(join(tmpdir(), "giftcards-dry-"));
    const out = join(dir, "sheet.pdf");
    const [blank] = (await printCards(stores, { count: 1, now: NOW })).cards;

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const runs = [
      ["issue", [], { amount: "50", buyer: BUYER.email, to: RECIPIENT.email,
        paid: "cash" }],
      ["print", [], { count: "3", out }],
      ["activate", [blank.number], { amount: "40", paid: "cash" }],
    ];

    for (const [action, rest, flags] of runs) {
      const records = JSON.stringify(everyRecord(stores));
      const logged = lines.length;
      const said = await run(stores, [action, ...rest], {
        flags: { ...flags, "dry-run": true }, env: ENV, mail: box.mail,
      });

      assert.ok(said.join(" ").trim(), `${action} says what would happen`);
      assert.ok(JSON.stringify(everyRecord(stores)) === records,
        `${action} changes no record`);
      assert.deepEqual(parsed(lines.slice(logged)).filter((l) => l.event),
        [], `${action} writes no log line`);
    }

    // A sale another card holds: the dry run refuses it, as the real
    // run does.
    const held = await inRegister("giftcard-dry-held");
    const sold = {
      amount: held.dollars, paid: "card", "square-order": held.id,
    };

    await run(stores, ["issue"], { flags: { ...SALE, ...sold } });

    const spare = await blankCard(stores);

    const tries = [[["issue"], SALE], [["activate", spare], {}]];

    for (const [args, flags] of tries) {
      const records = JSON.stringify(everyRecord(stores));
      const keys = fakeSquare.fakeKeys().length;

      await assert.rejects(run(stores, args, {
        flags: { ...flags, ...sold, "dry-run": true }, mail: box.mail,
      }), `${args[0]}: a held sale refused`);
      assert.ok(JSON.stringify(everyRecord(stores)) === records,
        `${args[0]}: a held sale changes no record`);
      assert.equal(fakeSquare.fakeKeys().length, keys,
        `${args[0]}: a held sale writes nothing to Square`);
    }
    assert.equal(existsSync(out), false, "no file");
    assert.deepEqual(box.sent, [], "no email");
  });

  it("30. An account's first card follows it too", async (t) => {
    quiet(t);

    const { redeemCard } = await lib();

    for (const held of [0, 1000]) {
      const what = held ? "a ledger before" : "no ledger before";
      const stores = testStores();

      if (held) {
        await grantGiftCard(stores, PAT, {
          amount: held, card: "2026-900", now: NOW,
        });
      }

      const { code } = await issue(stores);

      failLedgerOnce(stores);
      await settled(redeemCard(stores, { code, email: PAT, now: NOW }));
      assert.equal(await giftBalance(stores, PAT), held,
        `${what}: the grant was cut short`);
      await landedMove(stores, PAT, SAM, { by: "tester", now: NOW });
      await jobs(stores);
      await jobs(stores);
      assert.equal(await giftBalance(stores, SAM), held + 5000,
        `${what}: on the account's current address, once`);
      assert.equal(await giftBalance(stores, PAT), 0,
        `${what}: nothing at the old address`);
    }
  });

  it("31. One Square sale backs one card", async (t) => {
    quiet(t);

    const { voidCard } = await lib();
    const stores = testStores();
    const left = await blankCard(stores);
    // Issue and activate, each refused for `sale`, changing nothing.
    const refuses = async (sale, why) => {
      const tries = [
        [["issue"], { ...SALE, amount: sale.dollars }],
        [["activate", left], { amount: sale.dollars }],
      ];

      for (const [args, flags] of tries) {
        const before = JSON.stringify(everyRecord(stores));

        await assert.rejects(run(stores, args, { flags: {
          ...flags, paid: "card", "square-order": sale.id,
        } }), `${args[0]}: ${why}`);
        assert.ok(JSON.stringify(everyRecord(stores)) === before,
          `${args[0]}: ${why}: no card made and none changed`);
      }
    };
    const holder = async (sale) => (await allCards(stores))
      .find((c) => c.square && c.square.orderId === sale.id);

    // Held by an issued card, then by the same card voided.
    const issued = await inRegister("giftcard-held-issued");

    await run(stores, ["issue"], { flags: {
      ...SALE, amount: issued.dollars, paid: "card", "square-order": issued.id,
    } });
    await refuses(issued, "a sale an issued card holds");
    await voidCard(stores, (await holder(issued)).number, {
      reason: "lost", now: NOW,
    });
    await refuses(issued, "a sale a void card holds");

    // Held by an activated card.
    const activated = await inRegister("giftcard-held-activated");

    await run(stores, ["activate", await blankCard(stores)], { flags: {
      amount: activated.dollars, paid: "card", "square-order": activated.id,
    } });
    await refuses(activated, "a sale an activated card holds");

    // Not paid, refunded, cancelled.
    await refuses(await inRegister("giftcard-unpaid", { pay: false }),
      "a sale not paid in full");

    const refunded = await inRegister("giftcard-refunded");

    await square.refundPayment({
      squarePaymentId: refunded.paymentId, amount: refunded.total,
      key: "giftcard-refunded",
    }, { env: FAKE_ENV });
    await refuses(refunded, "a refunded sale");

    const cancelled = await inRegister("giftcard-cancelled");

    await square.cancelOrder(cancelled.id, { env: FAKE_ENV });
    await refuses(cancelled, "a cancelled sale");

    // A card written for its sale whose email failed: the same command
    // again finishes that card, the sale its own, with no second card
    // and no second Square write.
    const unsent = testStores();
    const kept = await inRegister("giftcard-unsent");
    const box = mailbox();
    const flags = {
      amount: kept.dollars, buyer: BUYER.email, "buyer-name": BUYER.name,
      to: RECIPIENT.email, "to-name": RECIPIENT.name, paid: "card",
      "square-order": kept.id,
    };
    const inSquareNow = async () => JSON.stringify([
      fakeSquare.fakeKeys(), fakeSquare.fakeOrders(), await orderOf(kept.id),
    ]);

    await settled(run(unsent, ["issue"], { flags, mail: async () => {
      throw new Error("mail down");
    } }));
    assert.equal(await cardCount(unsent), 1, "the card was written");

    const before = await inSquareNow();

    await run(unsent, ["issue"], { flags, mail: box.mail });
    assert.equal(await cardCount(unsent), 1, "run again: no second card");
    assert.ok(await inSquareNow() === before,
      "run again: no second Square write");
    assert.equal(box.sent.filter((m) => addressed(m, RECIPIENT.email))
      .flatMap(codesIn).length, 1, "run again: the card is sent");
  });

  it("32. A hand sale's Square keys fit and hold", async (t) => {
    quiet(t);

    const stores = testStores();

    await run(stores, ["issue"], { flags: { ...SALE, paid: "cash" } });
    await run(stores, ["activate", await blankCard(stores)], {
      flags: { amount: "40", paid: "venmo", buyer: BUYER.email },
    });
    assert.equal(typeof fakeSquare.fakeKeys, "function",
      "the fake lists the idempotency keys Square would get");

    const keys = fakeSquare.fakeKeys();

    assert.ok(keys.length > 0, "keys were sent");
    assert.deepEqual(keys.filter((key) => key.length > 45), [],
      "every key is at most 45 characters");

    // Run again the next day after a failure at any step.
    await afterFailures({ later: new Date(NOW.getTime() + DAY),
      check: oneSale });
  });

  it("33. A deletion rerun in a new year makes no second card", async (t) => {
    quiet(t);

    const { cardBalance, redeemCard } = await lib();
    const stores = testStores();
    // 11:30 PM on December 31 in the farm's zone, then 1:00 AM.
    const eve = new Date("2027-01-01T04:30:00Z");
    const after = new Date("2027-01-01T06:00:00Z");
    const deletion = (now, mail) => forgetCustomer(stores, PAT, {
      apply: true, env: ENV, news: NEWS, now, mail, by: "tester",
    });
    const { code } = await issue(stores);

    await redeemCard(stores, { code, email: PAT, now: eve });
    await settled(deletion(eve, async () => {
      throw new Error("mail down");
    }));
    // The first run failed, so the rerun is a second request while the
    // job holds it (Account deletion, criterion 8, James, 2026-12-15).
    assert.equal((await deletion(after, mailbox().mail)).message, ALREADY);

    const reissued = await reissuedCards(stores);

    assert.equal(reissued.length, 1, "one card for the balance");
    assert.equal(cardBalance(reissued[0]), 5000);
  });

  it("34. A deletion that stopped after its cards were made is finished "
    + "without the customer", async (t) => {
    quiet(t);
    // The real clock held at NOW: the job base stamps its records and
    // leases on it, and the jobs run as of NOW plus some hours.
    t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });

    const { redeemCard } = await lib();
    // The same account deleted without the failure, as it is left.
    const whole = await patsAccount();
    const stopped = await patsAccount();

    assert.ok(!(await whole.remove(whole.box.mail)).error, "deleted");
    await whole.jobs(SWEPT);
    assert.equal(await outstanding(stopped), 60000, "before");
    await stopped.remove(down);

    const made = (await reissuedCards(stopped.stores)).map((c) => c.number)
      .sort();

    assert.ok(made.length > 0, "the cards were made before the mail failed");
    assert.equal(await outstanding(stopped), 60000,
      "until the jobs, counted once");
    await stopped.jobs(SWEPT);
    assert.equal(toldPat(stopped).length, 1,
      "the jobs send the email again, once");
    assert.deepEqual(toldPat(stopped), toldPat(whole),
      "the email an unbroken deletion sends");
    assert.deepEqual(await cardsIn(stopped, giftEmails(stopped)[0]), made,
      "with every code");
    assert.deepEqual(leftOf(stopped), leftOf(whole),
      "the account is as a finished deletion leaves it");
    assert.equal(await outstanding(stopped), 60000, "after");
    assert.deepEqual((await reissuedCards(stopped.stores))
      .map((c) => c.number).sort(), made, "no second card");

    // The email went out but the call failed, then a code from it was
    // added to another account and an order placed. Once \`email\` has
    // started nothing drops the deletion: \`recheck\` runs only before
    // it, and one email goes, the deletion's or the kept account's,
    // never both (docs/resumable-jobs.md, Account deletion, step 9 and
    // criterion 9, James, 2026-12-15). The jobs send the same email
    // again under its key, and the account goes as a whole one does.
    const refused = await patsAccount();

    await refused.remove(took(refused));

    const [first] = giftEmails(refused);
    const [added] = codesIn(first);
    const cards = await cardsIn(refused, first);

    assert.equal((await redeemCard(refused.stores, {
      code: added, email: NEW, now: new Date(NOW.getTime() + 20 * 60_000),
    })).status, "added", "a code from the email added to another account");
    await openOrder(refused.stores);
    await refused.jobs();

    const again = giftEmails(refused).slice(1);
    const records = JSON.stringify(everyRecord({
      ...refused.stores, jobs: null,
    }));

    assert.equal(again.length, 1, "not dropped: the email sent again, once");
    assert.equal(again[0].idempotencyKey, first.idempotencyKey,
      "not dropped: under the same key, so one email");
    assert.deepEqual(await cardsIn(refused, again[0]), cards,
      "not dropped: with the cards already made");
    assert.equal(await giftMoney(refused.stores, [PAT, SAM, NEW]), 60000,
      "not dropped: every ledger and live card, no more than there was");
    assert.equal(await getCustomer(refused.stores, PAT), null,
      "not dropped: the account deleted");
    assert.equal(await outstanding(refused), 60000,
      "not dropped: counted once");

    // Nothing more is tried until Pat asks again.
    await refused.jobs([3, 4]);
    assert.equal(giftEmails(refused).length, 2, "run again: no email");
    assert.ok(JSON.stringify(everyRecord({ ...refused.stores, jobs: null }))
      === records, "run again: nothing changes");

    // A return found once the email has started ("mail down") no
    // longer refuses it (step 9, criterion 9, as above): one email,
    // and one card holds the money.
    const returning = await patsAccount({ merged: false });

    await returning.remove(down);
    await saveOrder(returning.stores, {
      ...sampleOrder({ kind: "pickup", email: PAT }), id: "NFF-2612-RTRN",
      status: "fulfilled", returns: [{ id: "r1", status: "requested" }],
    }, NOW);
    await returning.jobs();

    const [one] = giftEmails(returning);

    assert.equal(giftEmails(returning).length, 1, "a return: one email");
    assert.equal((await cardsIn(returning, one)).length, 1,
      "a return: one card");
    assert.doesNotMatch(one.text, /\bnew gift cards\b/,
      "a return: one card, named as one");
    assert.doesNotMatch(one.text, /card or cards/i,
      "a return: never the card or cards");
    assert.doesNotMatch(one.text, /an order is in progress/i,
      "a return: not an order in progress");
  });

  it("35. A checkout that meets an account being deleted is refused in "
    + "its own words", async (t) => {
    quiet(t);

    const { stores, cookie } = await shopper();
    const before = await giftMoney(stores, [PAT]);
    const paused = pausedDeletion(stores);
    const real = stores.customers.getTagged.bind(stores.customers);
    const state = { met: false };

    // The checkout has read the balances, and its spend is the first
    // to read the ledger for a write: the deletion closes it then.
    stores.customers.getTagged = async (key) => {
      if (!state.met && String(key).startsWith("credit/")) {
        state.met = true;
        await paused.start();
      }

      return real(key);
    };

    const answer = await checkout(stores, cookie, { sourceId: PAYS });

    assert.equal((await paused.done()).value.ok, true, "the deletion");
    assert.ok(state.met, "the spend met the closing ledger");
    assert.ok(answer.status >= 400 && answer.status < 500,
      `refused: ${answer.status}`);
    assert.notEqual(answer.data.errors && answer.data.errors.payment,
      MOVING, "not the moving balance's answer");
    assert.doesNotMatch(JSON.stringify(answer.data),
      /moving|new email address/i, "nothing about a move");
    assert.deepEqual(await paidOrders(stores), [], "nothing charged");
    await jobs(stores, { now: SHOP_NOW });
    assert.equal(await giftMoney(stores, [PAT]), before, "nothing spent");
  });

  it("36. A balance held for an order is never lost to a deletion",
    async (t) => {
      quiet(t);

      // The decline as the customer hears it with no deletion near.
      const plain = await shopper();
      const decline = await checkout(plain.stores, plain.cookie, {
        sourceId: DECLINES,
      });

      assert.equal(decline.status, 402, JSON.stringify(decline.data));

      const orders = {
        "the deletion starts while the hold exists": deleteAtHold,
        "the decline's give-back meets a closed ledger": deleteDuringPayment,
      };

      for (const [what, during] of Object.entries(orders)) {
        const { stores, cookie } = await shopper();
        const before = await giftMoney(stores, [PAT]);
        const deletion = during(stores);
        const answer = await checkout(stores, cookie, {
          sourceId: DECLINES, through: deletion.through,
        });

        await deletion.done();
        await jobs(stores, { now: SHOP_NOW });
        assert.deepEqual([answer.status, answer.data],
          [decline.status, decline.data],
          `${what}: the customer hears the decline`);
        assert.deepEqual(await paidOrders(stores), [], `${what}: not paid`);
        assert.equal(await giftMoney(stores, [PAT]), before,
          `${what}: the gift card money, to the cent`);
      }
    });

  it("37. A deletion's cards are the same cards on every retry",
    async (t) => {
      quiet(t);
      // The real clock held at NOW: the job base stamps its records and
      // leases on it, and the jobs run as of NOW plus some hours.
      t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });

      const { cardBalance, getCard } = await lib();
      const retries = [
        ["the jobs", (account) => account.jobs()],
        ["Pat asks again", (account) => account.remove(account.box.mail,
          new Date(NOW.getTime() + 20 * 60_000))],
      ];
      const cases = [["mail down", () => down], ["mail took it", took]]
        .flatMap(([how, mail]) => retries.map(([then, retry]) => ({
          what: `${how}, then ${then}`, mail, retry,
        })));

      for (const { what, mail, retry } of cases) {
        const account = await patsAccount();

        await account.remove(mail(account));
        await retry(account);
        await account.jobs();

        const sent = await Promise.all(giftEmails(account)
          .map((m) => cardsIn(account, m)));

        assert.ok(sent.length > 0, `${what}: the cards are sent`);
        assert.ok(sent.every((s) => isDeepStrictEqual(s, sent[0])),
          `${what}: every email the same codes`);
        assert.deepEqual(await liveReissued(account), sent[0],
          `${what}: one set of cards live, the one sent`);
      }

      // A later deletion, after one was dropped, makes new cards for
      // the balance held then and leaves the earlier ones.
      const account = await patsAccount();
      const box = mailbox();

      await account.remove(down);
      await openOrder(account.stores);
      await account.jobs();

      const earlier = await reissuedCards(account.stores);
      const numbers = earlier.map((c) => c.number);

      await openOrder(account.stores, "fulfilled");
      await grantGiftCard(account.stores, PAT, {
        amount: 4000, card: "2026-903", now: new Date(NOW.getTime() + DAY),
      });
      assert.ok(!(await account.remove(box.mail, new Date(NOW.getTime()
        + 2 * DAY))).error, "the later deletion");

      const fresh = (await reissuedCards(account.stores))
        .filter((c) => !numbers.includes(c.number));
      const [told] = giftEmails({ box });

      assert.deepEqual(fresh.map((c) => cardBalance(c)), [4000],
        "new cards for the balance held then");
      assert.deepEqual(await cardsIn(account, told),
        fresh.map((c) => c.number), "the new cards are the ones sent");
      assert.deepEqual(await Promise.all(numbers.map((n) => getCard(
        account.stores, n))), earlier, "the earlier cards untouched");
    });

  it("38. A deletion stopped at any step is finished by the jobs",
    async (t) => {
      quiet(t);
      // The real clock held at NOW: the job base stamps its records and
      // leases on it, and the jobs run as of NOW plus some hours.
      t.mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });

      // What the deletion changes, read from a clean one in order: each
      // store write and delete, and each call asking Resend to remove a
      // contact.
      const whole = await patsAccount();
      const steps = [];

      watchSteps(whole, (step) => steps.push(step));
      assert.ok(!(await whole.remove(whole.box.mail)).error, "deleted");

      const counted = [...steps];
      const exactly = ({ stores, resend }) => JSON.stringify([
        everyRecord(stores), resend.contacts,
      ]);

      await whole.jobs(SWEPT);
      for (const [at, step] of counted.entries()) {
        const stopped = await patsAccount();
        const before = exactly(stopped);

        failStep(stopped, at);

        const asked = await stopped.remove(stopped.box.mail);

        // A failure that changed nothing never began the deletion: the
        // customer is told, and there is nothing for the jobs to finish.
        if (exactly(stopped) === before) {
          assert.ok(asked.error || !asked.value.ok,
            `${step} failing: Pat is told it did not go`);
          continue;
        }
        assert.equal(await outstanding(stopped), 60000,
          `${step} failing: counted once, before the jobs`);
        await stopped.jobs(SWEPT);
        assert.equal(await outstanding(stopped), 60000,
          `${step} failing: counted once, after them`);
        assert.deepEqual(leftOf(stopped), leftOf(whole),
          `${step} failing: the account is as a clean deletion leaves it`);
      }
    });

  it("39. No email goes to a deleted account", async (t) => {
    quiet(t);

    // Deleted whole, or finished by the jobs after the mail failed or
    // took the email and failed. Only the deletion's own email, with
    // the gift card codes, goes to the address.
    const deletions = [
      ["deleted whole", (account) => account.box.mail],
      ["mail down", () => down], ["mail took it", took],
    ];

    for (const [what, mail] of deletions) {
      const account = await patsAccount();

      await account.remove(mail(account));
      // Each job, on every clock it keeps: hours on, a day, a week, a
      // month and a season.
      await account.jobs([1, 2, 6, 18, 25, 49, 8 * 24, 32 * 24, 91 * 24]);
      assert.deepEqual(account.box.sent.filter((m) => addressed(m, PAT)
        && codesIn(m).length === 0).map((m) => m.subject), [],
      `${what}: nothing else to the address`);
    }
  });

  it("40. Deleting an account never loses someone else's gift card",
    async (t) => {
      quiet(t);

      const { cardBalance, findByCode, getCard } = await lib();
      const account = await patsAccount();
      const pat = { name: "Pat Example", email: PAT };
      const later = { deliverOn: "2026-12-20" };
      const { card: bought } = await issue(account.stores, {
        ...later, buyer: pat, recipient: RECIPIENT,
      });
      const { card: coming } = await issue(account.stores, {
        ...later, buyer: BUYER, recipient: pat,
      });
      const names = async (number) => NAMES_PAT.test(JSON.stringify(
        await getCard(account.stores, number)));
      // The card a message's codes open, and what it holds.
      const opened = async (to) => Promise.all(account.box.sent
        .filter((m) => addressed(m, to)).flatMap(codesIn)
        .map(async (code) => {
          const card = await findByCode(account.stores, code);

          return card && [card.number, cardBalance(card)];
        }));

      assert.ok(!(await account.remove(account.box.mail)).error, "deleted");
      assert.equal(await names(bought.number), false,
        "the card Pat bought no longer names Pat");
      // Its day, after the hour cards go out.
      await account.jobs([8 * 24]);
      assert.deepEqual(await opened(RECIPIENT.email),
        [[bought.number, 5000]], "the card Pat bought reaches its recipient");
      assert.ok((await opened(PAT)).some((c) => c && c[0] === coming.number
        && c[1] === 5000), "the card on its way to Pat goes out");
      assert.equal(await names(coming.number), false,
        "the card sent to Pat no longer names Pat once it has gone");
    });

  it("41. A card's code cannot be worked out from what the store holds",
    async (t) => {
      quiet(t);

      const { cardBalance, findByCode } = await lib();
      const account = await patsAccount();

      // Stopped after its cards were made, their email out.
      await account.remove(took(account));

      const [first] = giftEmails(account);
      const derived = [];

      // Each long string held, through each function the code modules
      // export, with no secret and with another one.
      for (const held of heldStrings(account.stores)) {
        derived.push(...await tryDerive(held));
      }

      const opened = await Promise.all(derived
        .map((code) => findByCode(account.stores, code)));

      assert.ok(first && codesIn(first).length > 0, "the codes went out");
      assert.deepEqual(opened.filter((c) => c && cardBalance(c) > 0)
        .map((c) => c.number), [], "no live card's code from the store");

      // Asked again with the secret in place: the same codes.
      await account.remove(account.box.mail, new Date(NOW.getTime()
        + 20 * 60_000));

      const sets = giftEmails(account).map((m) => codesIn(m).sort());

      assert.equal(sets.length, 2, "the email again");
      assert.deepEqual(sets[1], sets[0], "with the same codes");
    });
});
