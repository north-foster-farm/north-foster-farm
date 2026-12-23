// Criteria tests for the merge's window, phase 4 of #1044
// (docs/resumable-jobs.md, "Merge", criteria 15 to 24 and "A merge's
// window"), one test per criterion, named with its number (24's reward
// is test/job-merge-3.test.mjs). Written from
// the design before any of it was built, by an agent that does not
// build it. The world is test/job-merge-kit.mjs, and criteria 1 to 14
// are test/job-merge.test.mjs.
//
// Seams assumed beyond the section's words and the kit's:
//
// - the window is a merge cut short at a step: the write that marks
//   that step done refused, or landed with its answer lost and the run
//   gone after it (a lost answer the run lives through is no window),
//   and the farm's rerun, once the claim has lapsed, ends it;
// - the customer's acts are the endpoints (POST /api/auth/request and
//   /api/auth/verify, GET /api/me, POST /api/orders, POST
//   /api/account/email) and the functions the account page's endpoints
//   call (lib/account.mjs sendSupport and saveCart), and the farm's
//   are its commands (`giftcards claim`, `credit grant` and the
//   `customers` commands, as lib/admin.mjs runs them);
// - in criterion 17, a gift card claim or a credit grant refused with
//   today's moving words (criterion 24) is run again at the target's
//   address once the job ends;
// - `migrateStrandedCredit` answers `moving: [{ id }]` beside `changes`
//   and `unresolved`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { giftcardsCommand } from "../bin/giftcards.mjs";
import { grantCommand } from "../bin/credit-grant.mjs";
import { handle as account } from "../netlify/functions/account.mjs";
import { handle as auth } from "../netlify/functions/auth.mjs";
import { handle as giftCards } from "../netlify/functions/gift-cards.mjs";
import { handle as news } from "../netlify/functions/news.mjs";
import { handle as orders } from "../netlify/functions/orders.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { saveCart, sendSupport } from "../netlify/functions/lib/account.mjs";
import {
  forgetCustomer, removeCustomer, renameCustomer, setCustomer, setNames,
} from "../netlify/functions/lib/admin.mjs";
import {
  createSession, requestLink, sessionKey,
} from "../netlify/functions/lib/auth.mjs";
import {
  LedgerClosing, LedgerMoving, creditKey, getLedger,
} from "../netlify/functions/lib/credit.mjs";
import * as fakePaypal from "../netlify/functions/lib/fake-paypal.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import * as migrate from "../netlify/functions/lib/migrate.mjs";
import {
  cartKey, getCartOf, getCustomer, getOrder, ordersFor, saveCustomer,
  supportPrefix,
} from "../netlify/functions/lib/records.mjs";
import { interleaved, snapshot } from "./job-kit.mjs";
import {
  BALANCE, BY, CREDIT, DEAD, ENV, FROM, GIFT_CARD, GROUP, INTO, LATER, NOW,
  PATH, PRICE, SKU, SOON, STEPS, WINDOWS, balanceOf, cutShort, ended, finish,
  endedAt, endsRecordOf, jobOf, lapse, listen, live, lostAt, merge, parsed,
  place, rename, sessionOf, world,
} from "./job-merge-kit.mjs";
import { realCommands } from "./job-rename-kit.mjs";
import { cutAt } from "./job-steps.mjs";
import { MORNING } from "./schedule-fixture.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "pat.other@example.com";
const NEW = "pat.new@example.com";
const GIFT_ENV = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };
const PICKUP = {
  method: "onfarm", date: "2026-10-07", onfarm: { window: MORNING },
};
const RENAME_PATH = `job/rename/${addressHash(FROM)}`;

// Today's answer to a link request (auth.mjs), to a followed link past
// its time (lib/auth.mjs `expired`), and its words for an address
// taken: the customer's (lib/email-change.mjs TAKEN) and the farm's
// (admin.renameCustomer).
const ASKED = [200, { ok: true }];
const EXPIRED = [200, { ok: false, reason: "expired" }];
// A followed link no longer stored, which the sign-in page words as
// "That sign-in link was already used or isn't valid. Ask for a new one
// below." (assets/scripts/login/main.js ERRORS.unknown), as it words
// `expired` "That sign-in link expired. Ask for a new one below."
const UNKNOWN = [200, { ok: false, reason: "unknown" }];
// Today's words for a ledger mid-move: a merge into it
// (lib/credit.mjs `blocked`), a change to it (lib/credit.mjs, a
// change to a ledger with `movingTo`), and a card added to it by the
// customer (gift-cards.mjs MOVING) and by the farm (bin/giftcards.mjs
// NOT_ADDED.moving).
const MERGE_MOVING = `The credit of ${FROM} is moving to another ` +
  "address. Finish that move first. Nothing changed.";
const grantMoving = (email) => `The credit of ${email} is moving to ` +
  "another address. Nothing changed. Try again in a moment.";
const CARD_MOVING = "We're moving your credit to your new email " +
  "address, so we couldn't add the card just now. Try again in a minute.";
const farmCardMoving = (number) => "That account's balance is moving to " +
  `a new email address, so gift card ${number} wasn't added. Run this ` +
  "again in a minute.";
// The farm's busy words for a job running (bin/jobs.mjs).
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
const TAKEN = "That email address already exists. For additional " +
  "support, [contact us].";
const FARM_TAKEN = `${FROM} already has an account. Nothing changed.`;
// The farm's words for a claim that met a moving ledger
// (bin/giftcards.mjs NOT_ADDED.moving).
const CLAIM_MOVING = new RegExp("^That account's balance is moving to a " +
  "new email address, so gift card \\S+ wasn't added\\. Run this again " +
  "in a minute\\.$");
const movingLine = (id) =>
  `MOVING  ${id}: its account is being moved. Left as it is.`;

const unreached = async () => {
  throw new TypeError("fetch failed");
};

// The jobs run, on the test's clock: a real one would sweep the
// sessions this world made at its own.
const jobsRun = (w) => runJobs(w.stores, {
  now: LATER, realNow: LATER, env: ENV, mail: w.box.mail,
});

// A request to `handler` at `path`, from the site's own pages.
// -> { status, body, cookie }
const ask = async (w, handler, path, { body = {}, cookie = null,
  method = "POST", now = SOON, env = ENV } = {}) => {
  const res = await handler(new Request(`https://x${path}`, {
    method,
    headers: {
      "Content-Type": "application/json", "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
  }), {
    stores: w.stores, env, now, mail: w.box.mail, fetchImpl: unreached,
  });

  return {
    status: res.status, body: await res.json().catch(() => null),
    cookie: res.headers.get("set-cookie"),
  };
};

const mailTo = (w, email) => w.box.sent
  .filter((m) => [m.to].flat().some((a) => String(a).includes(email)));
const tokenIn = (m) => new URL(m.text.match(/https:\S+/)[0])
  .searchParams.get("token");
const cookieIn = (header) => {
  const found = /nff_session=([^;,\s]+)/.exec(header || "");

  return found ? `nff_session=${found[1]}` : null;
};

// A sign-in link for FROM, as the form asks for one. -> whether a link
// went
const linkGoes = async (w) => {
  const sent = mailTo(w, FROM).length;
  const asked = await ask(w, auth, "/api/auth/request", {
    body: { email: FROM },
  });

  assert.deepEqual([asked.status, asked.body], ASKED,
    "today's answer to a link request");

  return mailTo(w, FROM).length > sent;
};

// A link to FROM asked for before the merge. -> its token
const earlierLink = async (w) => {
  const { url } = await requestLink(w.stores, { email: FROM },
    { now: LATER, env: ENV, mail: w.box.mail });

  return new URL(url).searchParams.get("token");
};

// The link `token` followed. -> { status, body, cookie }
const follow = (w, token) => ask(w, auth, "/api/auth/verify", {
  body: { token },
});

// GET /api/me with `cookie`. -> its body
const me = async (w, cookie) => (await ask(w, auth, "/api/me", {
  method: "GET", cookie,
})).body;

// A sign-up at FROM: a link asked for and followed. -> its cookie
const signUp = async (w) => {
  assert.equal(await linkGoes(w), true, "the link goes");

  const followed = await follow(w, tokenIn(mailTo(w, FROM).at(-1)));

  assert.equal(followed.body?.ok, true, JSON.stringify(followed.body));

  return cookieIn(followed.cookie);
};

// The sessions and links of `email`, by key.
const authOf = (w, email) => [...w.stores.auth.data]
  .filter(([key, value]) => /^(?:session|token)\//.test(key)
    && value?.email === email)
  .map(([key]) => key).sort();

const supportAt = (w, email) => [...w.stores.customers.data.keys()]
  .filter((k) => k.startsWith(supportPrefix(email))).sort();

// The customers, links and orders as they stand.
const stored = (w) => {
  const { customers, auth: links, orders: placed } = w.stores;

  return snapshot({ customers, links, placed });
};

// What INTO holds, for "untouched".
const intoNow = async (w) => JSON.stringify({
  record: await getCustomer(w.stores, INTO),
  credit: await balanceOf(w, INTO), gift: await balanceOf(w, INTO, GIFT_CARD),
  orders: (await ordersFor(w.stores, INTO)).map((o) => o.id).sort(),
  support: supportAt(w, INTO), cart: await w.stores.customers.get(
    cartKey(INTO)),
});

let keys = 0;
const keyOf = () => {
  keys += 1;

  return `00000000-0000-4000-9300-${String(keys).padStart(12, "0")}`;
};

// An order as the page posts it, its form naming FROM.
const typed = (key, over = {}) => ({
  idempotencyKey: key, attempt: 1,
  customer: {
    firstName: "Pat", lastName: "Example", email: FROM,
    phone: "401-555-0100", contact: "call",
  },
  lines: [{ sku: SKU, qty: 1 }], fulfilment: PICKUP, claimedTotal: PRICE,
  payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
  ...over,
});

// POST /api/orders with no session. -> its answer's body
const checkout = async (w, payload) => {
  const res = await orders(new Request("http://x/api/orders", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }), {
    stores: w.stores, square: w.square, paypal: fakePaypal, now: NOW,
    env: GIFT_ENV, mail: w.box.mail, sleep: async () => {},
  });
  const text = await res.text();

  assert.equal(res.status, 200, text);

  return JSON.parse(text);
};

// A guest's checkout, POST /api/orders with no session, held to
// criterion 17's last sentence: neither its answer (the order the page
// confirms) nor any email it sends a customer, the receipt included,
// names the target, by recipient or in its text, and a paid one's
// receipt goes to the address typed. -> its answer's body
const guestAt = async (w, payload, what, { paid = true } = {}) => {
  const from = w.box.sent.length;
  const answer = await checkout(w, payload);
  const farm = [ENV.FARM_NOTIFICATIONS_EMAIL, ENV.DEV_NOTIFICATIONS_EMAIL];
  const theirs = w.box.sent.slice(from).filter((m) => ![m.to].flat()
    .some((to) => farm.includes(String(to))));

  assert.ok(!JSON.stringify(answer).includes(INTO),
    `${what}: its answer names the target`);
  for (const m of theirs) {
    assert.ok(![m.to].flat().some((to) => String(to).includes(INTO)),
      `${what}: an email to the target`);
    assert.ok(!`${m.subject}\n${m.text ?? ""}\n${m.html ?? ""}`
      .includes(INTO), `${what}: an email naming the target`);
  }
  if (paid) {
    assert.ok(theirs.some((m) => [m.to].flat().map(String)
      .includes(FROM)), `${what}: the receipt, to the address typed`);
  }

  return answer;
};

// A farm command naming `to`: tried at FROM in the window, and when it
// meets a moving ledger before `drop-ledger` is done, with today's
// words (criterion 24), tried again at INTO once
// the job ends (`late`).
const farmAt = async (late, act, win) => {
  const early = STEPS.indexOf(win.step) < STEPS.indexOf("drop-ledger");

  try {
    await act(FROM);
  } catch (error) {
    const moving = (error instanceof LedgerMoving
      && !(error instanceof LedgerClosing))
      || CLAIM_MOVING.test(error.message);

    if (!moving || !early) throw error;
    late.push(act);
  }
};

// The source as another move cut short after its freeze leaves it.
const frozenToward = async (w, email) => {
  const ledger = await getLedger(w.stores, email);

  await w.stores.customers.set(creditKey(email), {
    ...ledger, movingTo: OTHER, movingSince: LATER.toISOString(),
  });
};

// A merge parked `move-refused`: the source's ledger frozen by another
// move after `start` read it clear.
const parked = async (w) => {
  const customers = interleaved(w.stores.customers,
    (method, key) => key === creditKey(FROM), () => frozenToward(w, FROM));

  await merge(w, { stores: { ...w.stores, customers } }).catch(() => null);
  assert.equal((await jobOf(w))?.parked?.reason, "move-refused",
    "set up: parked");
};

// Whether `text` shows `email` masked: a run of its length with some
// characters starred and every other one the address's own.
const maskedIn = (text, email) => [...text.matchAll(/\S*\*\S*/g)]
  .map(([run]) => run)
  .some((run) => run.length === email.length
    && [...run].every((c, i) => c === "*" || c === email[i]));

// The guide of an alert: its "What to do".
const guideOf = (text) => {
  const from = text.indexOf("What to do");

  return from < 0 ? text : text.slice(from, text.indexOf("Open the", from));
};

// A group's join link for FROM asked for before the merge. -> its token
const joinLink = async (w) => {
  const { url } = await requestLink(w.stores, { email: FROM }, {
    now: LATER, env: ENV, mail: w.box.mail,
    join: { name: "VFF", record: {
      group: GROUP, tokenHash: "0".repeat(64), via: "qr",
      firstName: "Pat", lastName: "Old", news: false,
    } },
  });

  return new URL(url).searchParams.get("token");
};

// Every store but the jobs', for "nothing written".
const untouched = (w) => snapshot(Object.fromEntries(
  Object.entries(w.stores).filter(([name]) => name !== "jobs")));

// The farm's `customers` commands, each naming FROM.
const FARM_COMMANDS = {
  "customers set": (w) => setCustomer(w.stores, FROM,
    { phone: "401-555-0199" }, { now: LATER }),
  "customers set first= last=": (w) => setNames(w.stores, FROM,
    { first: "Sam", last: "Other" },
    { by: BY, env: ENV, fetchImpl: unreached, now: LATER }),
  "customers delete": (w) => removeCustomer(w.stores, FROM,
    { by: BY, now: LATER }),
};
// The farm's `customers forget` naming FROM, with the secret a deletion
// needs to put gift card money on new cards (else it parks `no-secret`).
const FORGET_ENV = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };
const DELETION = `job/deletion/${addressHash(FROM)}`;
const FORGET = (w) => forgetCustomer(w.stores, FROM, {
  apply: true, by: BY, env: FORGET_ENV, fetchImpl: unreached, now: LATER,
  mail: w.box.mail,
});

// What a run gave: null, or the words it threw.
const thrown = (run) => run.then(() => null, (error) => error.message);

// The deletion's criterion 29 at a source a live merge has closed: its
// `land` step finishes the merge through the merge's own job first,
// once the cut run's claim has lapsed. The account now lives inside the
// target, so the deletion parks `merged-away` for the farm, nothing
// sent and nothing deleted, still holding its lock, and its one alert
// names both addresses masked. The target keeps the merged account
// whole.
const landedThenForgotten = async (w, where) => {
  await lapse(w, DEAD);

  const mailed = w.box.sent.length;

  await FORGET(w).catch(() => null);
  assert.equal((await jobOf(w))?.end?.status, "done",
    `${where}: the merge landed through its own job`);
  assert.equal((await getCustomer(w.stores, INTO))?.email, INTO,
    `${where}: the target's account stands`);
  assert.deepEqual([await balanceOf(w, INTO, CREDIT),
    await balanceOf(w, INTO, GIFT_CARD)], [BALANCE, BALANCE],
  `${where}: the target holds the source's credit and gift card money`);

  const deletion = await w.stores.jobs.get(DELETION);

  assert.deepEqual([deletion?.end ?? null, deletion?.parked?.reason],
    [null, "merged-away"], `${where}: the deletion parked \`merged-away\``);
  assert.ok(JSON.stringify(w.stores.jobs.data.get(
    `move-party/${addressHash(FROM)}`) ?? null).includes(DELETION),
  `${where}: the deletion still holds its lock`);

  const sent = w.box.sent.slice(mailed);
  const alerts = sent.filter((m) =>
    String(m.subject) === "Site alert: job.deletion.merged-away");

  assert.equal(alerts.length, 1, `${where}: one alert`);
  for (const email of [FROM, INTO]) {
    assert.ok(`${alerts[0]?.text}${alerts[0]?.html}`.includes(
      maskEmail(email)), `${where}: the alert names ${maskEmail(email)}`);
  }
  assert.deepEqual(sent.filter((m) => [m.to].flat().map(String)
    .some((to) => [FROM, INTO].includes(to))), [],
  `${where}: nothing sent to the customer`);
};

// Each way of coming to exist at, or moving into, the closed source,
// held to criterion 18 in the window `where`.
const WAYS = {
  "a sign-in link asked for it": async (w, { where }) => {
    const made = authOf(w, FROM);

    assert.equal(await linkGoes(w), false, `${where}: nothing sent`);
    assert.ok(authOf(w, FROM).every((key) => made.includes(key)),
      `${where}: no link made`);
  },
  "another customer's email change into it": async (w, { other, where }) => {
    const sent = mailTo(w, FROM).length;
    const asked = await ask(w, account, "/api/account/email", {
      body: { email: FROM }, cookie: `nff_session=${other.id}`,
    });

    assert.deepEqual([asked.status, asked.body],
      [422, { errors: { email: TAKEN } }], where);
    assert.equal(mailTo(w, FROM).length, sent, `${where}: no link sent`);
  },
  "the farm's `customers rename` into it": async (w, { where }) => {
    const words = await thrown(renameCustomer(w.stores, OTHER, FROM, {
      apply: true, by: BY, runner: "cli", env: ENV, now: LATER,
      mail: w.box.mail, fetchImpl: unreached,
    }));

    assert.equal(words, FARM_TAKEN, where);
    assert.equal((await getCustomer(w.stores, OTHER))?.email, OTHER,
      `${where}: the other account where it was`);
  },
  "the farm's `customers merge` into it": async (w, { where }) => {
    const before = untouched(w);

    assert.equal(await thrown(merge(w, { from: OTHER, into: FROM })),
      MERGE_MOVING, where);
    assert.equal(untouched(w), before, `${where}: nothing changed`);
  },
  "the farm's other `customers` commands naming it": async (w,
    { where, win }) => {
    for (const [name, run] of Object.entries(FARM_COMMANDS)) {
      const before = untouched(w);

      heldWords(await thrown(run(w)), win, `${where}: ${name}`);
      assert.equal(untouched(w), before, `${where}: ${name} changed nothing`);
    }
  },
  "the farm's `customers forget` naming it": (w, { where }) =>
    landedThenForgotten(w, where),
  "a Farm News signup with it": async (w, { where }) => {
    const before = untouched(w);
    const sent = mailTo(w, FROM).length;
    const asked = await ask(w, news, "/api/news/subscribe", {
      body: { email: FROM },
    });

    assert.deepEqual([asked.status, asked.body], ASKED, where);
    assert.equal(mailTo(w, FROM).length, sent, `${where}: nothing sent`);
    assert.equal(untouched(w), before, `${where}: nothing written`);
  },
};

// The four acts of criterion 24 on a world, each run giving null when
// it was taken, or what refused it, beside the words it is refused with
// while the ledgers move.
const balanceActs = async (w, card) => {
  const issued = async () => issueCard(w.stores, {
    amount: card, buyer: { name: "Bea Buyer", email: OTHER },
    recipient: { name: "Pat Example", email: FROM },
    message: "For you", deliverOn: null, origin: "farm", now: NOW,
  });
  const atSource = await issued();
  const atTarget = await issued();
  const session = await createSession(w.stores, INTO, { now: NOW });
  const grant = (to) => thrown(grantCommand([to], {
    stores: w.stores, out: () => {},
    flags: { amount: "5", "reason-text": "A thank-you" },
  }));

  return {
    "the farm's claim at the source": {
      run: () => thrown(giftcardsCommand("claim", [atSource.card.number], {
        stores: w.stores, flags: { to: FROM }, out: () => {},
        env: GIFT_ENV, mail: w.box.mail, now: NOW,
      })),
      moving: farmCardMoving(atSource.card.number),
    },
    "the customer's claim at the target": {
      run: async () => {
        const asked = await ask(w, giftCards, "/api/gift-cards/redeem", {
          body: { code: atTarget.code }, cookie: `nff_session=${session.id}`,
          env: GIFT_ENV,
        });

        return asked.status === 200 ? null
          : `${asked.status} ${asked.body?.errors?.code}`;
      },
      moving: `409 ${CARD_MOVING}`,
    },
    "the farm's grant at the source": {
      run: () => grant(FROM), moving: grantMoving(FROM),
    },
    "the farm's grant at the target": {
      run: () => grant(INTO), moving: grantMoving(INTO),
    },
  };
};

describe("the merge's window, criteria 15 to 24", () => {
  it("15. The source is closed from the moment `freeze` starts until the"
    + " job ends: open before, with both accounts whole, open again once"
    + " it ends refused or done, and closed while it is parked", SLOW,
  async (t) => {
    listen(t);

    await t.test("before `freeze` starts", async () => {
      const w = await world();
      const before = snapshot({ customers: w.stores.customers });
      const seen = {};
      const jobs = interleaved(w.stores.jobs, (method, key) => key === PATH,
        async () => {
          seen.whole = snapshot({ customers: w.stores.customers }) === before;
          seen.open = await linkGoes(w);
        });

      await merge(w, { stores: { ...w.stores, jobs } });
      assert.deepEqual(seen, { whole: true, open: true });
    });

    for (const win of WINDOWS) {
      await t.test(win.name, async () => {
        const w = await world();

        await cutShort(w, win);

        const record = await jobOf(w);

        assert.ok(live(record), "a live merge record");
        assert.equal(await linkGoes(w), false, "closed");
        await finish(w);
        assert.ok(ended(await jobOf(w)), "the job ended");
        assert.equal(await linkGoes(w), true, "open again");
      });
    }

    await t.test("done uncut", async () => {
      const w = await world();

      await merge(w);
      assert.equal(await linkGoes(w), true, "open");
    });

    await t.test("refused", async () => {
      const w = await world();

      await frozenToward(w, INTO);
      await assert.rejects(merge(w));
      assert.ok(ended(await jobOf(w)), "no live record");
      assert.equal(await linkGoes(w), true, "open");
    });

    await t.test("parked", async () => {
      const w = await world();

      await parked(w);
      assert.equal(await linkGoes(w), false, "closed");
    });
  });

  it("16. While the source is closed nothing new is made there: a link"
    + " request gets today's answer and sends nothing, a session is signed"
    + " out, none becomes the target's, and the target's own sessions are"
    + " untouched (an earlier link is criterion 23's)", SLOW,
  async (t) => {
    listen(t);

    for (const win of WINDOWS) {
      await t.test(win.name, async () => {
        const w = await world();
        const target = await createSession(w.stores, INTO, { now: NOW });
        const theirs = `nff_session=${target.id}`;

        await cutShort(w, win);

        const made = authOf(w, FROM);
        const record = Boolean(await getCustomer(w.stores, FROM));

        assert.equal(await linkGoes(w), false, "no link sent");
        assert.equal((await me(w, w.cookie))?.signedIn, false,
          "the source's session signed out");
        assert.ok(authOf(w, FROM).every((key) => made.includes(key)),
          "no session or link made at the source");
        assert.equal(Boolean(await getCustomer(w.stores, FROM)), record,
          "no account made at the source");
        assert.equal((await sessionOf(w, theirs))?.email, INTO,
          "the target's session, in the window");

        await finish(w);
        assert.ok(ended(await jobOf(w)), "the job ended");
        assert.equal(await sessionOf(w, w.cookie), null,
          "the source's session ended, never moved");
        assert.equal((await sessionOf(w, theirs))?.email, INTO,
          "the target's session, after");
        assert.deepEqual(authOf(w, INTO).filter((k) => k.startsWith(
          "session/")), [sessionKey(target.id)], "the target's own alone");
      });
    }
  });

  it("17. Every lookup that names a closed source resolves to the target:"
    + " orders recorded in the window, a gift card claim, a help message"
    + " and a farm command land there, no value is left at the source, and"
    + " a guest's answer and emails name only the address it typed",
  SLOW, async (t) => {
    listen(t);

    const GRANT = 500;
    const CARD = 5_000;

    for (const win of WINDOWS) {
      await t.test(win.name, async () => {
        const w = await world();
        const { card } = await issueCard(w.stores, {
          amount: CARD, buyer: { name: "Bea Buyer", email: OTHER },
          recipient: { name: "Pat Example", email: FROM },
          message: "For you", deliverOn: null, origin: "farm", now: NOW,
        });
        const late = [];

        // Begun signed in at the source, its card taken as the merge is
        // cut short: recorded in the window.
        w.paying = () => cutShort(w, win);

        const paid = await place(w, { credit: true });

        assert.ok(live(await jobOf(w)), "set up: in the window");

        const guest = await guestAt(w, typed(keyOf()), "a card order");
        const venmoKey = keyOf();
        const made = await guestAt(w, typed(venmoKey, {
          payment: { method: "venmo", stage: "create" },
        }), "a Venmo order begun", { paid: false });
        const venmo = await guestAt(w, typed(venmoKey, {
          payment: {
            method: "venmo", stage: "capture",
            paypalOrderId: made.paypalOrderId,
          },
        }), "a Venmo order paid");
        const bought = await guestAt(w, typed(keyOf(), {
          lines: [{ giftCard: {
            amount: 25, by: "email", to: "Robin Example",
            email: "robin@example.com",
          } }],
          fulfilment: undefined, claimedTotal: 2_500,
        }), "a gift card bought");

        await farmAt(late, (to) => giftcardsCommand("claim", [card.number], {
          stores: w.stores, flags: { to }, out: () => {}, env: GIFT_ENV,
          mail: w.box.mail, now: NOW,
        }), win);
        await farmAt(late, (to) => grantCommand([to], {
          stores: w.stores, out: () => {},
          flags: { amount: "5", "reason-text": "A thank-you" },
        }), win);
        await sendSupport(w.stores, { email: FROM, name: "Pat Old" },
          { message: "Is my order ready?" },
          { now: NOW, env: ENV, mail: w.box.mail });
        await saveCart(w.stores, { email: FROM, name: "Pat Old" },
          { payload: { lines: [] }, savedAt: 2 }, { now: NOW });

        await finish(w);
        assert.ok(ended(await jobOf(w)), "the job ended");
        for (const act of late) await act(INTO);

        const ids = [paid, guest.orderId, venmo.orderId, bought.orderId];

        for (const id of ids) {
          assert.equal((await getOrder(w.stores, id))?.customer?.email, INTO,
            `${id} at the target`);
        }
        assert.equal((await getOrder(w.stores, paid)).creditFrom, INTO,
          "spent from the target's ledger");
        assert.deepEqual(await ordersFor(w.stores, FROM), [],
          "no order at the source");
        assert.deepEqual([await balanceOf(w, FROM, CREDIT),
          await balanceOf(w, INTO, CREDIT)], [0, GRANT], "credit, to the cent");
        assert.deepEqual([await balanceOf(w, FROM, GIFT_CARD),
          await balanceOf(w, INTO, GIFT_CARD)], [0, BALANCE + CARD],
        "gift card money, to the cent");
        assert.deepEqual((await getLedger(w.stores, FROM)).entries, [],
          "no ledger lines at the source");
        assert.equal(supportAt(w, INTO).length, 2, "both help messages");
        assert.deepEqual(supportAt(w, FROM), [], "none at the source");
        assert.ok(await w.stores.customers.get(cartKey(INTO)), "a cart");
        assert.ok(endedAt(w, cartKey(FROM)),
          "the source's cart ended by a tombstone");
        assert.equal(await getCustomer(w.stores, FROM), null,
          "no account at the source");
      });
    }
  });

  it("18. Each way an account could come to exist at a closed source,"
    + " or be moved into it, is answered in today's words: a link request"
    + " sends nothing, a change or rename into it is refused as taken, a"
    + " merge into it as a ledger mid-move, the farm's other `customers`"
    + " commands as busy, and a Farm News signup with nothing written",
  SLOW, async (t) => {
    listen(t);

    for (const [way, check] of Object.entries(WAYS)) {
      await t.test(way, async () => {
        for (const win of WINDOWS) {
          const w = await world();

          await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });

          const other = await createSession(w.stores, OTHER, { now: NOW });

          await cutShort(w, win);
          await check(w, { other, where: win.name, win });
        }
      });
    }
  });

  it("19. A merge whose source record's delete landed with its answer lost"
    + " is ended `finished` by the next jobs run with nothing more done,"
    + " and a record made at the source afterward is never touched",
  async (t) => {
    listen(t);

    const w = await world();
    const stores = lostAt(w.stores, endsRecordOf(FROM));

    await merge(w, { stores }).catch(() => null);
    assert.equal(await getCustomer(w.stores, FROM), null, "the delete landed");
    assert.ok(live(await jobOf(w)), "and its answer was lost");

    const before = stored(w);

    await lapse(w, DEAD);
    await jobsRun(w);
    assert.equal((await jobOf(w))?.end?.reason, "finished");
    assert.equal(stored(w), before, "nothing more done");

    // A stranger signs up at the source and writes for help.
    const cookie = await signUp(w);
    const stranger = await getCustomer(w.stores, FROM);

    await sendSupport(w.stores, stranger, { message: "New here, hello" },
      { now: NOW, env: ENV, mail: w.box.mail });

    const theirs = JSON.stringify({
      record: await getCustomer(w.stores, FROM), auth: authOf(w, FROM),
      support: supportAt(w, FROM),
    });
    const target = await intoNow(w);

    // The ended job's next jobs run. The farm's merge asked again here
    // is criterion 28's new merge, not this job (test/job-merge-5).
    await lapse(w, DEAD);
    await jobsRun(w);
    assert.equal(JSON.stringify({
      record: await getCustomer(w.stores, FROM), auth: authOf(w, FROM),
      support: supportAt(w, FROM),
    }), theirs, "the stranger's record, session and message untouched");
    assert.equal((await sessionOf(w, cookie))?.email, FROM,
      "the stranger's session their own");
    assert.equal(await intoNow(w), target, "nothing of theirs at the target");
  });

  it("20. Once the job ends the source is an ordinary free address: a"
    + " sign-up there makes a new, empty account, and no old link or"
    + " session opens either account", SLOW, async (t) => {
    listen(t);

    const ENDS = [{ step: null, name: "uncut" }, ...WINDOWS];

    for (const end of ENDS) {
      await t.test(end.name, async () => {
        const w = await world();
        const earlier = await earlierLink(w);

        if (end.step) {
          await cutShort(w, end);
          await finish(w);
        } else {
          await merge(w);
        }
        assert.ok(ended(await jobOf(w)), "the job ended");

        const target = await intoNow(w);
        const followed = await follow(w, earlier);

        assert.equal(followed.body?.ok, false, "the old link opens nothing");
        assert.equal(cookieIn(followed.cookie), null, "no session made");
        assert.equal((await me(w, w.cookie))?.signedIn, false,
          "the old session opens nothing");

        const cookie = await signUp(w);
        const shown = await me(w, cookie);
        const fresh = await getCustomer(w.stores, FROM);

        assert.equal((await sessionOf(w, cookie))?.email, FROM, "signed up");
        assert.equal(shown?.signedIn, true);
        assert.deepEqual([shown.member, shown.credit, shown.giftCard,
          shown.creditTotal], [undefined, undefined, undefined, undefined],
        "no group or money shown");
        assert.equal(fresh?.memberGroup ?? null, null, "no group");
        assert.deepEqual(fresh?.perks ?? [], [], "no perk");
        assert.deepEqual((await getLedger(w.stores, FROM)).entries, [],
          "no ledger lines");
        assert.deepEqual(await ordersFor(w.stores, FROM), [], "no order");
        assert.deepEqual(supportAt(w, FROM), [], "no help message");
        assert.equal(await getCartOf(w.stores, FROM), null, "no cart");
        assert.equal(await intoNow(w), target, "the target untouched");
      });
    }
  });

  it("21. `move-refused`'s alert names the key and both addresses masked,"
    + " and its guide says the source stays closed and gives only `bin/nff"
    + " jobs stuck` and `bin/nff jobs resume merge <key>`", async (t) => {
    listen(t);

    const w = await world();

    await parked(w);

    const alerts = w.box.sent.filter((m) => [m.to].flat()
      .includes(ENV.DEV_NOTIFICATIONS_EMAIL)
      && m.subject === "Site alert: job.merge.move-refused");

    assert.equal(alerts.length, 1, "one alert");

    const text = `${alerts[0].subject}\n${alerts[0].text || ""}\n${
      alerts[0].html || ""}`;
    const guide = guideOf(text);
    const known = realCommands();

    assert.ok(text.includes(addressHash(FROM)), "names the job's key");
    for (const email of [FROM, INTO]) {
      assert.ok(maskedIn(text, email), `names ${maskEmail(email)}`);
    }
    for (const email of [FROM, INTO, OTHER]) {
      for (const form of [email, encodeURIComponent(email)]) {
        assert.ok(!text.toLowerCase().includes(form), "no full address");
      }
    }
    assert.ok(guide.includes("The losing address stays closed to sign-in"
      + " until this merge ends."), "the source stays closed");
    assert.deepEqual([...new Set([...guide.matchAll(
      /bin\/nff ([a-z-]+ [a-z-]+)/g)].map((m) => m[1]))].sort(),
    ["jobs resume", "jobs stuck"], "the guide's commands");
    assert.match(guide, /bin\/nff jobs resume merge\b/);
    for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
      assert.ok(known.has(command), `bin/nff ${command} is in the CLI`);
    }
    for (const [money] of text.matchAll(/\$\S*/g)) {
      assert.match(money, /^\$\d+(?:\.\d{2})?[.,)]?$/, "money in dollars");
    }
    assert.doesNotMatch(text, /\bcents\b/i, "no cents");
  });

  it("22. `migrate stranded-credit` never amends an order whose account is"
    + " closed by a live rename or merge: its MOVING line on both runs, the"
    + " order in `moving`, and the move's own `orders` step settles it",
  async (t) => {
    const lines = listen(t);
    // New in this phase, so a missing one fails this test alone.
    const command = new URL("../bin/migrate.mjs", import.meta.url);
    const { migrateCommand } = await import(command.href);
    const MOVES = {
      "a merge": {
        path: PATH, to: INTO, by: "merge",
        run: (w, stores) => merge(w, { stores }),
        finish,
      },
      "a rename": {
        path: RENAME_PATH, to: NEW, by: "rename",
        run: (w, stores) => rename(w, NEW, { stores }),
        finish: async (w) => {
          await lapse(w, DEAD, RENAME_PATH);
          await rename(w, NEW).catch(() => null);
        },
      },
    };

    for (const [name, move] of Object.entries(MOVES)) {
      await t.test(name, async () => {
        const w = await world();
        const id = await place(w, { credit: true });

        await move.run(w, cutAt(w.stores, move.path, "drop-ledger", "throw"))
          .catch(() => null);
        assert.ok(live(await w.stores.jobs.get(move.path)), "set up: live");
        assert.equal((await getOrder(w.stores, id)).creditFrom, FROM,
          "set up: the order not yet moved");
        assert.ok(endedAt(w, creditKey(FROM), move.by),
          "set up: the source's ledger ended by a tombstone");

        const before = snapshot({ customers: w.stores.customers,
          orders: w.stores.orders });

        for (const apply of [false, true]) {
          const out = [];

          await migrateCommand("stranded-credit", [], {
            stores: w.stores, flags: apply ? { apply: true } : {}, by: BY,
            now: LATER, out: (value) => out.push(String(value)),
          });
          assert.ok(out.includes(movingLine(id)), JSON.stringify(out));

          const answer = await migrate.migrateStrandedCredit(w.stores,
            { apply, by: BY, now: LATER });

          assert.deepEqual([answer.moving, answer.changes, answer.unresolved],
            [[{ id }], [], []], `apply ${apply}`);
          assert.equal(snapshot({ customers: w.stores.customers,
            orders: w.stores.orders }), before, `apply ${apply}: unchanged`);
        }
        assert.equal(parsed(lines).filter((l) => l.event
          === "order.readdressed").length, 0, "never amended");

        await move.finish(w);

        const order = await getOrder(w.stores, id);

        assert.deepEqual([order.customer.email, order.creditFrom],
          [move.to, move.to], "settled by the move's `orders` step");

        const after = await migrate.migrateStrandedCredit(w.stores,
          { apply: false, by: BY, now: LATER });

        assert.deepEqual([after.moving, after.changes, after.unresolved],
          [[], [], []], "nothing left to amend");
      });
    }
  });

  it("23. An earlier sign-in or group join link to the source answers"
    + " today's expired link while it still exists, before `auth`, and"
    + " today's used-or-invalid link once `auth` has deleted it, and"
    + " neither signs anyone in", SLOW, async (t) => {
    listen(t);

    const AUTH = STEPS.indexOf("auth");

    for (const win of WINDOWS) {
      await t.test(win.name, async () => {
        const w = await world();
        const links = {
          "sign-in": await earlierLink(w), "group join": await joinLink(w),
        };

        await cutShort(w, win);

        const want = STEPS.indexOf(win.step) < AUTH ? EXPIRED : UNKNOWN;

        for (const [kind, token] of Object.entries(links)) {
          const followed = await follow(w, token);

          assert.deepEqual([followed.status, followed.body], want, kind);
          assert.equal(cookieIn(followed.cookie), null,
            `${kind}: no one signed in`);
        }
        await finish(w);
        assert.ok(ended(await jobOf(w)), "the job ended");
        for (const [kind, token] of Object.entries(links)) {
          const again = await follow(w, token);

          assert.equal(again.body?.ok, false, `${kind}, after`);
          assert.equal(cookieIn(again.cookie), null,
            `${kind}: no one signed in, after`);
        }
      });
    }
  });

  it("24. A gift card claim or a farm grant at the source or the target,"
    + " from `freeze` until `drop-ledger` is done, is refused with today's"
    + " moving words and nothing written, and the same tried again after"
    + " `drop-ledger` lands at the target", SLOW, async (t) => {
    listen(t);

    const GRANT = 500;
    const CARD = 2_000;
    const DROPPED = STEPS.indexOf("drop-ledger");
    const money = (w) => snapshot({ customers: w.stores.customers,
      orders: w.stores.orders });

    for (const win of WINDOWS) {
      await t.test(win.name, async () => {
        const w = await world();
        const acts = await balanceActs(w, CARD);

        await cutShort(w, win);
        if (STEPS.indexOf(win.step) < DROPPED) {
          const before = money(w);

          for (const [name, act] of Object.entries(acts)) {
            assert.equal(await act.run(), act.moving, name);
          }
          assert.equal(money(w), before, "nothing written");
          // The merge's `freeze` is "as in the rename", whose step marks
          // the new ledger "`movingFrom` the old address's hash".
          assert.equal((await getLedger(w.stores, INTO)).movingFrom,
            addressHash(FROM), "the target marked `movingFrom` its hash");

          // The merge on past `drop-ledger`, cut at `orders`: the
          // source still closed.
          await lapse(w, DEAD);
          await merge(w, { stores: cutAt(w.stores, PATH, "orders", "throw") })
            .catch(() => null);
          assert.ok(live(await jobOf(w)), "set up: still in the window");
        }
        for (const [name, act] of Object.entries(acts)) {
          assert.equal(await act.run(), null, `${name}: taken`);
        }
        await finish(w);
        assert.ok(ended(await jobOf(w)), "the job ended");
        assert.equal((await getLedger(w.stores, INTO)).movingFrom, undefined,
          "the mark cleared");
        assert.deepEqual([await balanceOf(w, FROM, CREDIT),
          await balanceOf(w, INTO, CREDIT)], [0, BALANCE + 2 * GRANT],
        "credit, at the target");
        assert.deepEqual([await balanceOf(w, FROM, GIFT_CARD),
          await balanceOf(w, INTO, GIFT_CARD)], [0, BALANCE + 2 * CARD],
        "gift card money, at the target");
      });
    }
  });
});
