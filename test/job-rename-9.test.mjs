// Criteria tests for phase 3 of #1044, round 5: the email change and
// the farm's rename on the job base (docs/resumable-jobs.md, "Email
// change and the farm's rename"), for QA's fourth look at pull request
// #1079: criterion 30 on every reader that states a balance, 36 with a
// host the farm changed in the window, 34's "opted out wins" with the
// subscription the later write, a guest order's receipt (26), and the
// alerts' rows held to their guides (25).
// Criteria 2 to 37 are test/job-rename.test.mjs to -8, whose headers
// name the seams.
//
// Written from the document by an agent that does not build it. What
// each test expects is the contract. The seams, beyond the document's
// words and those files':
// - The readers of criterion 30 are every caller, at 7011e7979, of
//   lib/credit.mjs `creditBalance` or `balanceOf` that states a balance
//   to someone: GET /api/me (the account page and checkout), POST
//   /api/group (the order page's group credit), POST
//   /api/gift-cards/redeem (the balance after a claim), the card-added
//   email (lib/giftcard-emails.mjs `tellAdded`), and the farm's `groups
//   credit`, `credit grant` and `groups credit --void`. Left out: the
//   spend itself (lib/balance-spend.mjs, job-rename-6's 30), a card's
//   own balance, the deletion's reissue email and the staging-only
//   lib/e2e.mjs. The cap check of a claim (lib/giftcard-claims.mjs)
//   has its own test.
// - `credit grant` is bin/credit-grant.mjs `grantCommand`, `--void`
//   lib/membership.mjs `voidMemberCredit`, and the read `groups credit`
//   its case in bin/nff, run by test/groups-credit-run.mjs. A log line
//   is the JSON the console is given.
// - A claim's email goes in the band when the jobs run `freeze` and
//   `copy` just after the claim's grant lands.
// - A session's balance at OLD is Pat's own cookie from before the
//   change, however the site now reads it.
// - The farm's `groups set vff host=<email>` is its two writes, as
//   bin/nff makes them: lib/groups.mjs `setGroupHost` and one
//   `host.set` line of lib/group-log.mjs `audit`.
// - A write in flight on the old record (criterion 32) is made straight
//   to the store, past any check, with the consent event the record
//   writer adds. A write at NEW is lib/news.mjs `optIn` or `optOut`.
// - A guest order's receipt is its "orderConfirmed" email, keyed
//   `<order id>-orderConfirmed` (lib/payments.mjs).
// - An alert's rows are its text before "What this means", and its
//   guide the text from "What to do" to "Open the runbook".

import assert from "node:assert/strict";
import { test } from "node:test";

import { dollars } from "../assets/scripts/order/lib/totals.mjs";
import { grantCommand } from "../bin/credit-grant.mjs";
import { handle as auth } from "../netlify/functions/auth.mjs";
import { handle as giftCards } from "../netlify/functions/gift-cards.mjs";
import { handle as groupApi } from "../netlify/functions/group.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import {
  CREDIT as OF_CREDIT, GIFT_CARD, creditKey, getLedger, grantGiftCard, worth,
} from "../netlify/functions/lib/credit.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { CAPS, issueCard } from "../netlify/functions/lib/giftcards.mjs";
import {
  audit, auditLog, refOf,
} from "../netlify/functions/lib/group-log.mjs";
import {
  getGroupRecord, setGroupCode, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { voidMemberCredit } from "../netlify/functions/lib/membership.mjs";
import { optIn, optOut } from "../netlify/functions/lib/news.mjs";
import {
  customerKey, getCustomer, saveCustomer,
} from "../netlify/functions/lib/records.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import { logsOf, quiet } from "./giftcard-sales.mjs";
import { groupsCredit } from "./groups-credit-run.mjs";
import { SKU, STOCK } from "./job-checkout-kit.mjs";
import { faultyStore } from "./job-kit.mjs";
import {
  ENV, HOUR, MINUTE, NEW, NOW, OLD, OTHER, accountAt, alertsOf, asFarm,
  balances, bandOf, closedNow, inEachWindow, isTombstone, jobsAt, later,
  markedBefore, orderAt, pathOf, recordOf, tombstoneAt, world,
} from "./job-rename-kit.mjs";
import { cutAt, takenOverAt } from "./job-steps.mjs";
import { SCHEDULE } from "./schedule-fixture.mjs";

const DAY = 24 * HOUR;
const CARD_CENTS = 5_000;
const CODE = "GYM-2026";
// What Pat holds at OLD: $10 of farm credit and the $25 card.
const CREDIT = 1_000;
const GIFT = 2_500;

const NONE = { credit: 0, giftCard: 0 };
// Today's cap words (POST /api/gift-cards/redeem).
const OVER_CAP = `An account can hold up to $${CAPS.accountMax} from ` +
  "gift cards, and this card would go past that. The card keeps its " +
  "value. Add it once you've used enough of your credit to make room.";

// The jobs run on `stores` at `when`.
const jobsOn = (w, stores, when) => {
  w.time(when);

  return runJobs(stores, { now: when, realNow: when, env: ENV,
    mail: w.box.mail });
};

// The farm's rename cut once `record` has run, before `freeze`.
const beforeFreeze = (w) => asFarm(w, {
  stores: cutAt(w.stores, pathOf(), "record", "throw"),
});

// The jobs run on into the band: `freeze` and `copy` run, `copy` cut.
const intoBand = (w) => jobsOn(w,
  cutAt(w.stores, pathOf(), "copy", "throw"), later(15 * MINUTE));

// The jobs run twice, past the rename's hold: the job ends.
const finish = async (w) => {
  await jobsAt(w, later(15 * MINUTE));
  await jobsAt(w, later(40 * MINUTE));
};

const cookieOf = (session) => ({ cookie: `nff_session=${session.id}` });

const posted = (path, body, session) => new Request(`https://x${path}`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json", "sec-fetch-site": "same-origin",
    ...cookieOf(session),
  },
  body: JSON.stringify(body),
});

// In each window: what `read(w, session, when, extra)` shows from a
// session at NEW, and while the ledger moves from Pat's own cookie at
// OLD too, then at NEW once the jobs end. `shows` holds each band's
// figure and `done` the last.
const eachBand = async (t, { setup, read, shows, done }) => {
  const seen = new Set();

  await inEachWindow(t, setup, async (w, cut, _answer, extra) => {
    const band = bandOf(w);
    const where = `${cut}, ${band}`;
    const when = later(MINUTE);
    const atNew = await createSession(w.stores, NEW, { now: when });

    seen.add(band);
    assert.deepEqual(await read(w, atNew, when, extra), shows[band],
      `${where}: at NEW`);
    if (band === "moving") {
      assert.deepEqual(await read(w, w.session, when, extra), shows.moving,
        `${where}: at OLD, from Pat's own cookie`);
    }
    await finish(w);
    assert.deepEqual(await read(w, await createSession(w.stores, NEW,
      { now: later(HOUR) }), later(HOUR), extra), done,
    `${where}: at NEW once the jobs end`);
  });
  assert.ok(seen.has("moving") && seen.has("after"),
    `a window in the moving band and after it (${[...seen].join(", ")})`);
};

// GET /api/me: every balance the account page and checkout show.
const meShows = async (w, session, when) => {
  w.time(when);

  const res = await auth(new Request("https://x/api/me", {
    headers: cookieOf(session),
  }), { stores: w.stores, env: ENV, now: when, mail: w.box.mail });
  const body = await res.json();

  return {
    credit: body.member?.credit ?? body.credit ?? 0,
    giftCard: body.member?.giftCard ?? body.giftCard ?? 0,
    total: body.creditTotal ?? 0,
  };
};

// POST /api/group with the group's code: the credit the order page is
// told it can take off.
const groupShows = async (w, session, when) => {
  w.time(when);

  const res = await groupApi(posted("/api/group", { code: CODE }, session),
    { stores: w.stores, now: when, ip: "", env: {
      ...ENV, PICKUP_SCHEDULE: SCHEDULE,
    } });
  const body = await res.json().catch(() => null);

  return { status: res.status, credit: body?.credit };
};

// A $50 card Sam gave Pat at OLD, not yet claimed. -> { card, code }
const cardForPat = async (w) => {
  fakeSquare.forgetFake();
  await setCount(w.stores, SKU, STOCK);

  return issueCard(w.stores, {
    amount: CARD_CENTS, buyer: { name: "Sam Other", email: OTHER },
    recipient: { name: "Pat Example", email: OLD }, message: "",
    deliverOn: null, origin: "farm", now: NOW,
  });
};

// POST /api/gift-cards/redeem. -> { status, body }
const redeem = async (w, session, when, { code }) => {
  w.time(when);

  const res = await giftCards(posted("/api/gift-cards/redeem", { code },
    session), {
    stores: w.stores, env: ENV, now: when, ip: "10.0.0.9",
    mail: w.box.mail,
  });

  return { status: res.status, body: await res.json().catch(() => null) };
};

// The gift card money a claim's answer says the account now holds.
const redeemShows = async (w, session, when, extra) =>
  (await redeem(w, session, when, extra)).body?.giftCard ?? 0;

// `stores` with `act()` awaited once, just after the first write to the
// customer store's `key` lands.
const afterWrite = (stores, key, act) => {
  const { customers } = stores;
  let done = false;
  const wrap = (method) => async (k, ...rest) => {
    const result = await customers[method](k, ...rest);

    if (!done && k === key && (method === "set" || result)) {
      done = true;
      await act();
    }

    return result;
  };

  return { ...stores, customers: { ...customers, set: wrap("set"),
    swap: wrap("swap"), create: wrap("create") } };
};

// What each card-added email for `card` says the account holds, in
// cents.
const addedSays = (w, card) => w.box.sent.filter((m) => m.idempotencyKey
  === `giftcard-${card.number}-added`)
  .map((m) => String(m.text).match(/Your credit is now \$([\d,.]+)/))
  .map((found) => Math.round(Number(found?.[1].replace(/,/g, "")) * 100));

const cardAddedInBand = async (s) => {
  quiet(s);

  const w = await world(s);
  const extra = await cardForPat(w);

  await beforeFreeze(w);
  assert.equal(bandOf(w), "before", "the claim comes before `freeze`");

  const when = later(MINUTE);
  const atNew = await createSession(w.stores, NEW, { now: when });
  // Its email goes once the move is in the band.
  const held = afterWrite(w.stores, creditKey(NEW), () => intoBand(w));
  const claimed = await redeem({ ...w, stores: held }, atNew, when, extra);

  assert.equal(claimed.body?.status, "added", "the claim landed");
  assert.equal(bandOf(w), "moving", "its email went in the band");
  assert.deepEqual(addedSays(w, extra.card), [CARD_CENTS],
    "the email states what its claim left: the card's $50 at NEW");
};

// The farm's `credit grant <email> --amount 5`, and `groups credit
// <email> --void`. -> the error, or null
const GRANT = 500;
const grantAt = (w, email) => grantCommand([email], {
  stores: w.stores, out: () => {},
  flags: { amount: String(GRANT / 100), "reason-text": "A thank you" },
}).then(() => null, (error) => error);
const voidAt = (w, email, when) => voidMemberCredit(w.stores, email, {
  by: { role: "farm" }, now: when,
}).then(() => null, (error) => error);

const voidLines = async (w) => (await auditLog(w.stores, "vff"))
  .filter((line) => line.action === "credit.void");
const ledgersOf = (w) => JSON.stringify([OLD, NEW]
  .map((email) => w.stores.customers.data.get(creditKey(email)) ?? null));

const refusedMoving = (error, what) => {
  assert.match(String(error?.message), /^The credit of \S+ is moving\b/,
    `${what}: refused with LedgerMoving's words`);
  assert.match(String(error?.message), /Nothing changed\./,
    `${what}: nothing changed`);
};

const writesRefusedInBand = async (s) => {
  const logged = logsOf(s);
  let ran = 0;

  await inEachWindow(s, () => null, async (w, where) => {
    if (bandOf(w) !== "moving") return;
    ran += 1;

    const was = ledgersOf(w);
    const from = logged.length;

    for (const email of [OLD, NEW]) {
      refusedMoving(await grantAt(w, email), `${where}: a grant to ${email}`);
      refusedMoving(await voidAt(w, email, later(MINUTE)),
        `${where}: a void at ${email}`);
    }
    assert.equal(ledgersOf(w), was, `${where}: neither ledger written`);
    assert.deepEqual(logged.slice(from)
      .filter((line) => /credit\.(grant|void)/.test(line)), [],
    `${where}: no log line`);
    assert.deepEqual(await voidLines(w), [], `${where}: no audit line`);
  });
  assert.ok(ran > 0, "some window in the band");
};

// `bin/nff groups credit <email>` prints `ledger`'s true totals and
// `note`.
const printsTrue = async (w, { email, ledger, note }, where) => {
  const lines = await groupsCredit(w.stores, email, later(MINUTE));
  const what = `${where}: groups credit ${email}`;

  assert.ok(String(lines[0]).includes(`credit ${dollars(worth(ledger.entries,
    OF_CREDIT))}`), `${what}: the credit's true total (${lines[0]})`);
  assert.ok(String(lines[0]).includes(`gift card ${dollars(worth(
    ledger.entries, GIFT_CARD))}`),
  `${what}: the gift card money's true total (${lines[0]})`);
  assert.ok(lines.some((line) => line.trim() === note),
    `${what}: "${note}" (${lines.join(" | ")})`);
};

const readRunsInBand = async (s) => {
  quiet(s);

  const seen = { old: 0, fresh: 0 };

  await inEachWindow(s, () => null, async (w, where) => {
    const old = w.stores.customers.data.get(creditKey(OLD));
    const fresh = w.stores.customers.data.get(creditKey(NEW));

    if (old?.movingTo) {
      seen.old += 1;
      await printsTrue(w, { email: OLD, ledger: old,
        note: `moving to ${NEW}` }, where);
    }
    if (fresh?.movingFrom) {
      seen.fresh += 1;
      await printsTrue(w, { email: NEW, ledger: fresh,
        note: "moving here from another address" }, where);
    }
  });
  assert.ok(seen.old > 0 && seen.fresh > 0,
    `windows with each ledger marked (${seen.old}, ${seen.fresh})`);
};

const trueAmounts = async (s) => {
  const logged = logsOf(s);
  const w = await world(s);

  // A grant before `freeze` to the old address, granted at NEW.
  await beforeFreeze(w);
  w.time(later(MINUTE));
  assert.equal(await grantAt(w, OLD), null, "granted before `freeze`");

  const grant = logged.filter((line) => line.includes("\"credit.grant\""))
    .map((line) => JSON.parse(line));

  assert.deepEqual(grant.map((line) => [line.before, line.after]),
    [[{ balance: 0 }, { balance: GRANT }]],
    "the grant's line: NEW's own ledger before and after");

  // A void once the move is done: Pat's credit from vff, whole.
  const v = await world(s);

  assert.equal((await asFarm(v)).error, undefined, "renamed");
  await finish(v);
  assert.equal(await voidAt(v, NEW, later(HOUR)), null, "voided");
  assert.deepEqual((await voidLines(v)).map((line) => [line.before,
    line.after]), [[{ balance: CREDIT }, { balance: 0, voided: CREDIT }]],
  "the void's line: the true totals");
};

const ZERO = { credit: 0, giftCard: 0, total: 0 };
const WHOLE = { credit: CREDIT, giftCard: GIFT, total: CREDIT + GIFT };

test("30. Every reader that states a balance shows what a spend can use: " +
  "$0 at both addresses from `freeze` until `drop-ledger` is done, the " +
  "new address's own balance between `record` and `freeze`, and the new " +
  "ledger whole after.", async (t) => {
  await t.test("GET /api/me (auth.mjs, balanceOf): the account page and " +
    "checkout", (s) => {
    quiet(s);

    return eachBand(s, {
      setup: () => null, read: meShows,
      shows: { before: ZERO, moving: ZERO, after: WHOLE }, done: WHOLE,
    });
  });

  await t.test("POST /api/group (group.mjs, creditBalance): the credit " +
    "the order page takes off", (s) => {
    quiet(s);

    const none = { status: 200, credit: 0 };
    const whole = { status: 200, credit: CREDIT };

    return eachBand(s, {
      setup: (w) => setGroupCode(w.stores, "vff", { code: CODE, now: NOW }),
      read: groupShows,
      shows: { before: none, moving: none, after: whole }, done: whole,
    });
  });

  await t.test("POST /api/gift-cards/redeem (gift-cards.mjs, " +
    "creditBalance): the gift card money a claim's answer states", (s) => {
    quiet(s);

    return eachBand(s, {
      setup: cardForPat, read: redeemShows,
      shows: { before: CARD_CENTS, moving: 0, after: GIFT + CARD_CENTS },
      done: GIFT + CARD_CENTS,
    });
  });

  await t.test("the card-added email (giftcard-emails.mjs tellAdded): a " +
    "claim landed before `freeze`, its email in the band, states the " +
    "balance that claim left and never re-reads", cardAddedInBand);

  await t.test("bin/nff credit grant and groups credit --void, at either " +
    "address in the band: refused with LedgerMoving's words, nothing " +
    "written, no log or audit line", writesRefusedInBand);

  await t.test("bin/nff groups credit <email>, in the band: runs and " +
    "prints each ledger's true totals with its moving note",
  readRunsInBand);

  await t.test("the grant's log line and the void's audit line record " +
    "true amounts", trueAmounts);
});

test("30, the cap in the window. A claim between `record` and `freeze` " +
  "counts both ledgers of the move in its cap check: with $400 at the old " +
  "address, a $200 card at the new one is refused with today's cap words, " +
  "a $100 one lands, and the account ends at $500.", async (t) => {
  quiet(t);
  assert.equal(CAPS.accountMax, 500, "today's cap is $500");

  const w = await world(t, { empty: true });

  await grantGiftCard(w.stores, OLD, {
    amount: 40_000, card: "GC-7H3K-9P2W", now: NOW,
  });
  fakeSquare.forgetFake();
  await setCount(w.stores, SKU, STOCK);

  const cardOf = (amount) => issueCard(w.stores, {
    amount, buyer: { name: "Sam Other", email: OTHER },
    recipient: { name: "Pat Example", email: NEW }, message: "",
    deliverOn: null, origin: "farm", now: NOW,
  });
  const big = await cardOf(20_000);
  const small = await cardOf(10_000);

  await beforeFreeze(w);
  assert.equal(bandOf(w), "before", "between `record` and `freeze`");

  const when = later(MINUTE);
  const atNew = await createSession(w.stores, NEW, { now: when });
  const refused = await redeem(w, atNew, when, big);

  assert.deepEqual([refused.status, refused.body],
    [422, { errors: { code: OVER_CAP } }], "the $200 card: today's cap words");

  const landed = await redeem(w, atNew, later(2 * MINUTE), small);

  assert.equal(landed.body?.status, "added", "the $100 card lands");
  await finish(w);
  assert.deepEqual(await balances(w.stores, NEW),
    { credit: 0, giftCard: 50_000 }, "the account ends at $500");
  assert.deepEqual(await balances(w.stores, OLD), NONE, "nothing at OLD");
});

// `bin/nff groups set vff host=<email>`, as the command writes it.
const farmSetsHost = async (w, email, when) => {
  w.time(when);

  const stored = await getGroupRecord(w.stores, "vff") || {};
  const record = await setGroupHost(w.stores, "vff", email, { now: when });

  await audit(w.stores, {
    group: "vff", by: { role: "farm" }, action: "host.set",
    target: record.host, before: { host: stored.host || null },
    after: { host: record.host }, now: when,
  });
};

// The farm's rename cut once each step before `hosts` has run. Only a
// refused write leaves the window open: a lost answer is read back as
// made, the run finishes, and there is no moment for the farm.
const BEFORE_HOSTS = ["record", "freeze", "copy", "drop-ledger", "orders",
  "cards"].map((step) => ({ step, mode: "throw" }));

// The group's `host.set` lines, oldest first.
const hostLines = async (w) => (await auditLog(w.stores, "vff"))
  .filter((line) => line.action === "host.set")
  .sort((a, b) => String(a.at).localeCompare(String(b.at)));

test("36. A host the farm sets after `record` and before `hosts` stands " +
  "when the jobs finish, and every `host.set` line names the host it " +
  "replaced and the one it set.", async (t) => {
  for (const { step, mode } of BEFORE_HOSTS) {
    await t.test(`cut at \`${step}\` (${mode})`, async (s) => {
      quiet(s);

      const w = await world(s);

      await setGroupHost(w.stores, "vff", OLD, { now: later(-DAY) });
      await asFarm(w, { stores: cutAt(w.stores, pathOf(), step, mode) });
      assert.ok(await closedNow(w), "the window is open");
      assert.equal(recordOf(w.stores)?.steps?.hosts?.doneAt, undefined,
        "`hosts` has not run");

      await farmSetsHost(w, OTHER, later(MINUTE));
      await finish(w);
      assert.equal(recordOf(w.stores)?.end?.status, "done",
        "the jobs finished the rename");
      assert.equal((await getGroupRecord(w.stores, "vff"))?.host, OTHER,
        "the farm's host stands");

      const lines = await hostLines(w);
      let host = refOf(OLD);

      assert.deepEqual(lines.map((line) => line.at),
        [later(MINUTE).toISOString()],
        "one `host.set` line, the farm's: the job wrote none");
      for (const [i, line] of lines.entries()) {
        assert.equal(line.refs?.["before.host"], host,
          `line ${i + 1}: its before is the host it replaced`);
        host = line.refs?.["after.host"];
      }
      assert.equal(host, refOf(OTHER),
        "the last line's after is the host that stands");
    });
  }
});

// A consent write on the old record, made by one already past its
// check: the record writer's event with it.
const onOld = async (w, change, when) => {
  const old = await w.stores.customers.get(customerKey(OLD));
  const at = when.toISOString();

  await w.stores.customers.set(customerKey(OLD), {
    ...old, ...change, marketingAt: at,
    consent: [...old.consent || [], {
      action: change.marketing ? "in" : "out", type: change.marketingSource,
      detail: "a write in flight", at, recordedAt: at, capturedBy: null,
      evidence: null,
    }],
  });
};
const OUT = { marketing: false, marketingSource: "unsubscribe" };
const IN = { marketing: true, marketingSource: "signup" };

// Pat on Farm News at OLD before the window.
const onTheList = (w) => optIn(w.stores, OLD, { source: "signup" },
  later(-DAY));

// In each window that leaves the old record standing: `writes(w)`, then
// the jobs. Pat ends opted out at NEW, and the old record is gone.
const outWins = async (t, writes) => {
  let ran = 0;

  await inEachWindow(t, onTheList, async (w, where) => {
    const old = w.stores.customers.data.get(customerKey(OLD));

    if (!old || isTombstone(old)) return;
    ran += 1;
    await writes(w, where);
    await finish(w);
    tombstoneAt(w.stores.customers, customerKey(OLD), "rename",
      `${where}: the carry-over ran`);
    assert.equal((await getCustomer(w.stores, NEW))?.marketing, false,
      `${where}: opted out at NEW`);
  });
  assert.ok(ran > 0, "some window leaves the old record standing");
};

test("34. Opted out wins at the carry-over, whichever is later: a " +
  "subscription written after the withdrawal, on the other record, " +
  "never undoes it.", async (t) => {
  await t.test("withdrawn on the old record, subscribed later at NEW",
    (s) => {
      quiet(s);

      return outWins(s, async (w, where) => {
        await optOut(w.stores, NEW, {}, later(MINUTE));
        await onOld(w, OUT, later(2 * MINUTE));
        await optIn(w.stores, NEW, {}, later(3 * MINUTE));
        assert.equal((await getCustomer(w.stores, NEW))?.marketing, true,
          `${where}: subscribed at NEW, the later write`);
      });
    });

  await t.test("withdrawn at NEW, subscribed later on the old record",
    (s) => {
      quiet(s);

      return outWins(s, async (w, where) => {
        await onOld(w, OUT, later(MINUTE));
        await optOut(w.stores, NEW, {}, later(2 * MINUTE));
        await onOld(w, IN, later(3 * MINUTE));
        assert.equal((await w.stores.customers.get(customerKey(OLD)))
          ?.marketing, true, `${where}: subscribed on the old record, later`);
      });
    });
});

// No line of `m`, field or body, names NEW, whole or masked.
const namesNoNew = (m, where) => {
  const { text = "", html = "", ...fields } = m;
  const lines = [
    ...Object.entries(fields).map(([k, v]) => `${k}: ${JSON.stringify(v)}`),
    ...String(text).split("\n"), ...String(html).split("\n"),
  ];

  for (const line of lines) {
    const lower = line.toLowerCase();

    assert.ok(!lower.includes(NEW) && !lower.includes(maskEmail(NEW)),
      `${where}: the receipt names NEW: ${line.slice(0, 120)}`);
  }
};

test("26 (S22). A guest order typed with the old address in the window: " +
  "its receipt goes to the address typed, and no header or line of it " +
  "names the new one.", async (t) => {
  quiet(t);

  await inEachWindow(t, async (w) => {
    fakeSquare.forgetFake();
    await setCount(w.stores, SKU, STOCK);
  }, async (w, where) => {
    const placed = await orderAt(w, OLD, later(MINUTE));

    assert.equal(placed.status, 200, `${where}: placed`);
    await finish(w);

    const receipts = w.box.sent.filter((m) => String(m.idempotencyKey)
      .startsWith(`${placed.data.orderId}-orderConfirmed`));

    assert.ok(receipts.length > 0, `${where}: a receipt`);
    for (const m of receipts) {
      assert.deepEqual([m.to].flat(), [OLD], `${where}: To is the address ` +
        "typed");
      namesNoNew(m, where);
    }
  });
});

// Each rename alert, raised as job-rename-6 raises it.
const RAISE = {
  "job.rename.move-refused": async (w) => {
    await saveCustomer(w.stores, { email: OTHER, name: "Sam" });
    await asFarm(w, { stores: takenOverAt(w.stores, pathOf(), "record",
      async () => {
        await w.stores.customers.set(creditKey(OLD), {
          ...await getLedger(w.stores, OLD), movingTo: OTHER,
          movingSince: NOW.toISOString(),
        });
      }) });
  },
  "job.rename.stale-mark": async (w) => {
    await markedBefore(w, "gone");
    await accountAt(w, OLD, "Alex Newcomer");
    await jobsAt(w, later(20 * MINUTE));
  },
  "rename.mark_cleared": async (w) => {
    await markedBefore(w, "gone");
    await jobsAt(w, later(20 * MINUTE));
    await jobsAt(w, later(2 * HOUR));
  },
  "job.rename.stuck": async (w) => {
    await asFarm(w, { stores: cutAt(w.stores, pathOf(), "cart", "throw") });
    await w.stores.customers.delete(customerKey(OLD));
    await jobsAt(w, later(2 * HOUR));
  },
  "job.rename.tries": async (w) => {
    const broken = {
      ...w.stores, orders: faultyStore(w.stores.orders, () => "throw"),
    };

    await asFarm(w, { stores: broken });
    for (let n = 1; n <= 8 && !recordOf(w.stores)?.parked; n += 1) {
      await jobsOn(w, broken, later(n * 15 * MINUTE));
    }
  },
};

// Each `bin/nff <group> <action>` in `text`.
const commandsOf = (text) => new Set([...text
  .matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)].map(([, command]) => command));

test("25, rows. Every command an alert's row gives is one its guide " +
  "gives, for each of the rename's five alerts.", async (t) => {
  for (const [kind, raise] of Object.entries(RAISE)) {
    await t.test(kind, async (s) => {
      quiet(s);

      const w = await world(s);

      await raise(w);

      const alerts = alertsOf(w, kind);

      assert.ok(alerts.length > 0, `${kind}: an alert`);
      for (const m of alerts) {
        const text = String(m.text);
        const todo = text.indexOf("What to do");
        const means = text.indexOf("What this means");

        assert.ok(todo > 0 && means > 0, `${kind}: a guide`);

        const rows = commandsOf(text.slice(0, Math.min(todo, means)));
        const guide = commandsOf(text.slice(todo,
          text.indexOf("Open the runbook", todo)));

        for (const command of rows) {
          assert.ok(guide.has(command), `${kind}: the row's bin/nff ` +
            `${command} is in its guide, which gives ${[...guide]
              .join(", ")}`);
        }
      }
    });
  }
});
