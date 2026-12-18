// Criteria tests for the account deletion's phase 6
// (docs/resumable-jobs.md, "Deleting an account", criterion 28 and the
// table of where the address is held, as of 2026-12-16). Criteria 1
// to 27 are test/job-deletion.test.mjs and -2 and -3, whose headers
// name the seams. Beyond those:
// - A group's host is lib/groups.mjs `setGroupHost`, as `bin/nff
//   groups set <key> host=<email>|none` runs it, and its record
//   `getGroupRecord`. The group log is lib/group-log.mjs `auditLog`.
// - A round is closed by lib/rounds.mjs `closeRound` and its reward
//   chosen by `chooseReward` and settled by `settleReward`, as the jobs
//   run's `workRounds` does. The rounds report is `workRounds`'s
//   answer, and `jobs.errors` the jobs run's `errors`.
// - The account's Square queue entry is lib/member-id.mjs
//   `queueSquareReference`'s, marked refused so the jobs' drain leaves
//   it, and read with `squareQueueEntry`. The section names it
//   `square-queue/<memberId>`; the code keys it `member-square/<id>`.
// - A `credit-moved/` mark is lib/credit.mjs's { to, at }, under the
//   hash of the address that moved.
// - A merge's audit record is seeded as the merge's step 14 describes
//   it (the merge job is not on this branch): `merge-log/<source's
//   hash>/<createdAt>` in the orders store, the `customer.merged` line
//   with `record` and `target` masked and `refs` holding the hash
//   (lib/group-log.mjs `refOf`) of each address by its field, as a
//   group log keeps them.
//
// Written from the document by an agent that does not build the job.
// What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { creditBalance } from "../netlify/functions/lib/credit.mjs";
import { auditLog, refOf } from "../netlify/functions/lib/group-log.mjs";
import {
  getGroupRecord, groupOf, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  queueSquareReference, squareQueueEntry, squareQueueKey,
} from "../netlify/functions/lib/member-id.mjs";
import {
  getCustomer, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import {
  chooseReward, closeRound, getRound, settleReward, workRounds,
} from "../netlify/functions/lib/rounds.mjs";
import terms from "../netlify/functions/lib/terms.mjs";
import { instant } from "../assets/scripts/order/lib/zoned.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  DAY, HOUR, MINUTE, NOW, PAT, alertsOf, asCustomer, asFarm,
  holdsNone, inEachWindow, jobsAt, keyOf, later, realCommands, recordOf,
  textOf, tombstoneAt, world,
} from "./job-deletion-kit.mjs";
import { cliEnv } from "./job-cardsend-kit.mjs";
import { SKU } from "./giftcard-world.mjs";

const VFF = groupOf("vff");
const MEMBER = { name: "Member One", email: "member.one@example.com" };
const ELSEWHERE = "pat.earlier@example.com";
const SOMEONE = "sam.earlier@example.com";
const MEMBER_ID = "NFM-4P76-G7YK";
const ny = (day) => instant(day, 0, 1, "America/New_York");
// Rounds closed before the deletion: the first earns $100 (10% of
// $1,000 of real money), the second is the next round that settles it.
const ROUNDS = ["2026-11-22", "2026-12-06"];
const REWARD = 10_000;
const CLEARED = "job.deletion.host-cleared";
const NO_HOST = "rounds.no_host";
const GUIDE = ["has no host. Its round rewards wait until it has one.",
  "1. Run `bin/nff groups set vff host=<email>` with the new host's " +
    "email address.",
  "2. The next jobs run settles any reward that waited."];
const NO_HOST_WORDS = "The host of vff has no email address on record: " +
  "bin/nff groups set vff host=<email>";

// Whether each of `runs` is in `text`, in that order.
const inOrder = (text, runs) => runs.map((run) => text.indexOf(run))
  .every((n, i, all) => n >= 0 && (i === 0 || n > all[i - 1]));

// Each run of `text` that is `email` with some characters starred.
const MASKED = /[^\s()<>"',;`]*\*[^\s()<>"',;`]*/g;
const masksOf = (text, email) => [...String(text).matchAll(MASKED)]
  .map(([run]) => run.replace(/[.:]+$/, ""))
  .filter((run) => run.length === email.length
    && [...run].every((c, i) => c === "*" || c === email[i]));

// Pat hosts vff, from a day before.
const hosting = (w) => setGroupHost(w.stores, "vff", PAT.email,
  { now: later(-DAY) });

// An order of `who` in `round` of vff, paid by card and fulfilled (an
// open one would hold the deletion, as today), of `dollars`.
const roundOrder = (who, round, dollars, n) => ({
  id: `NFF-2611-${n}AAAAA`, status: "fulfilled",
  submittedAt: "2026-11-01T12:00:00.000Z",
  customer: { email: who.email, name: who.name },
  lines: [{ sku: SKU, label: "Whole", qty: 1, unitPrice: dollars,
    lineTotal: dollars }],
  totals: { total: dollars * 100 },
  payments: [{ amount: dollars * 100, via: "square" }],
  refunds: [],
  group: { key: "vff", round, viaCode: true },
});

// Pat and Member One in vff, each with an order in the first round, and
// both rounds closed. -> the rounds
const rounds = async (w) => {
  for (const who of [PAT, MEMBER]) {
    const [firstName, lastName] = who.name.split(" ");

    await saveCustomer(w.stores, {
      ...await getCustomer(w.stores, who.email), email: who.email,
      name: who.name, firstName, lastName,
      memberGroup: { id: "vff", joinedAt: later(-DAY).toISOString(),
        via: "code" },
    });
  }
  await saveOrder(w.stores, roundOrder(PAT, ROUNDS[0], 600, "P"),
    later(-DAY));
  await saveOrder(w.stores, roundOrder(MEMBER, ROUNDS[0], 400, "M"),
    later(-DAY));

  const closed = [];

  for (const round of ROUNDS) {
    closed.push((await closeRound(w.stores, VFF, round,
      { now: ny(round), terms, env: cliEnv, mail: w.box.mail })).round);
  }

  return closed;
};

// The deletion run through: resumed by the farm and the jobs, then run
// again by both, as a rerun after any cut would be.
const through = async (w) => {
  await asFarm(w, { resume: true, when: later(MINUTE) }).catch(() => null);
  await jobsAt(w, later(HOUR));
  await asFarm(w, { resume: true, when: later(2 * HOUR) }).catch(() => null);
  await jobsAt(w, later(3 * HOUR));
  assert.ok(recordOf(w.stores)?.end, "the deletion ended");
};

// Criterion 28's group, held: no host, the cause told, one alert of
// its own and one `host.set` line.
const cleared = async (w, where) => {
  const group = await getGroupRecord(w.stores, "vff");

  assert.equal(group?.host, null, `${where}: no host`);
  assert.equal(group.noHostTold, group.hostSetAt,
    `${where}: its cause told`);

  const alerts = alertsOf(w, CLEARED);

  assert.equal(alerts.length, 1, `${where}: one ${CLEARED} alert`);

  const text = textOf(alerts[0]);
  const masks = masksOf(text, PAT.email);

  assert.ok(text.includes(keyOf()), `${where}: names the job's key`);
  assert.ok(text.includes("vff"), `${where}: names the group`);
  assert.ok(masks.length > 0, `${where}: names ${maskEmail(PAT.email)}`);
  assert.deepEqual([...new Set(masks)], [maskEmail(PAT.email)],
    `${where}: masked once, in the standard form`);
  holdsNone(text, { emails: [PAT.email] }, `${where}: the alert`);
  assert.ok(inOrder(text, GUIDE), `${where}: the guide's words`);
  for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
    assert.ok(realCommands().has(command), `${where}: bin/nff ${command}`);
  }

  const log = await auditLog(w.stores, "vff");

  assert.equal(log.filter((line) => line.action === "host.set").length, 1,
    `${where}: one host.set line`);
  holdsNone(JSON.stringify(log), { emails: [PAT.email] },
    `${where}: the group log`);
};

// Every entry of `list` without Pat, by address or name, and the rest
// of it as it was.
const emptied = (list, was, what) => {
  assert.equal(list.length, was.length, `${what}: every entry kept`);
  holdsNone(JSON.stringify(list), { emails: [PAT.email] }, what);
  assert.ok(!JSON.stringify(list).includes(PAT.name), `${what}: no name`);
  for (const [i, entry] of was.entries()) {
    const amounts = (e) => Object.fromEntries(Object.entries(e)
      .filter(([, v]) => typeof v === "number"));

    assert.deepEqual(amounts(list[i]), amounts(entry),
      `${what}: amounts kept`);
    if (entry.email === MEMBER.email) {
      assert.deepEqual(list[i], entry, `${what}: Member One's as it was`);
    }
  }
};

// Every round record of vff without Pat, its amounts kept.
const roundsEmptied = async (w, was, where) => {
  for (const before of was) {
    const after = await getRound(w.stores, "vff", before.round);

    emptied(after.members, before.members, `${where}: ${before.round}'s ` +
      "members");
    emptied(after.settled?.shares ?? [], before.settled?.shares ?? [],
      `${where}: ${before.round}'s shares`);
  }
};

// The records beside the group: Pat's Square queue entry, refused so
// the jobs leave it, and a `credit-moved/` mark to Pat and one to
// someone else.
const beside = async (w) => {
  await saveCustomer(w.stores, {
    ...await getCustomer(w.stores, PAT.email), memberId: MEMBER_ID,
  });
  await queueSquareReference(w.stores,
    { email: PAT.email, memberId: MEMBER_ID },
    { by: { role: "farm" }, now: later(-DAY) });
  await w.stores.jobs.set(squareQueueKey(MEMBER_ID), {
    ...await w.stores.jobs.get(squareQueueKey(MEMBER_ID)),
    refused: true, refusedAt: later(-DAY).toISOString(),
    lastError: "Square refused it",
  });
  for (const [from, to] of [[ELSEWHERE, PAT.email], [SOMEONE, MEMBER.email]]) {
    await w.stores.customers.set(`credit-moved/${addressHash(from)}`,
      { to, at: later(-HOUR).toISOString() });
  }
};

const besideCleared = async (w, where) => {
  assert.equal(await squareQueueEntry(w.stores, MEMBER_ID), null,
    `${where}: no Square queue entry`);
  // The member code's index ends as the record does (criterion 30).
  tombstoneAt(w.stores.customers, `member-id/${MEMBER_ID}`, "deletion",
    `${where}: the member code's index`);
  assert.equal(await w.stores.customers.get(
    `credit-moved/${addressHash(ELSEWHERE)}`), null,
  `${where}: no credit-moved mark to Pat`);
  assert.deepEqual(await w.stores.customers.get(
    `credit-moved/${addressHash(SOMEONE)}`),
  { to: MEMBER.email, at: later(-HOUR).toISOString() },
  `${where}: another's mark kept`);
};

// The first round's reward shared, as chosen, between Pat and Member
// One, so its `settled.shares` names both.
const shared = async (w, [first, second]) => {
  await chooseReward(w.stores, VFF, first.round, "share",
    { now: later(-HOUR), by: "host" });
  await settleReward(w.stores, VFF, await getRound(w.stores, "vff",
    first.round), second, { now: later(-HOUR), mail: w.box.mail,
    env: cliEnv });

  return Promise.all(ROUNDS.map((round) => getRound(w.stores, "vff",
    round)));
};

// The merge's audit record of `source` merged into `target` on `day`:
// -> [key, record]
const mergeLine = (source, target, day) => {
  const createdAt = `${day}T15:00:00.000Z`;
  const key = `merge-log/${addressHash(source)}/${createdAt}`;

  return [key, {
    event: "customer.merged", at: createdAt,
    id: `${addressHash(source)}/${createdAt}`, by: "farmhand",
    record: maskEmail(source), target: maskEmail(target), orders: 2,
    perks: 0, credit: 1_500, supportMessages: 1, sessionsEnded: 1,
    signInLinksVoided: 0, linksRepointed: 0, group: null,
    groupDropped: false, hostOf: [], cart: false, resend: "moved",
    square: "moved",
    refs: { record: refOf(source), target: refOf(target) },
  }];
};

// Three merges from before: Sam's account into Pat's (Pat the target),
// Pat's earlier account into Bea's (Pat the source, since made again),
// and Sam's into Bea's, which names no Pat. -> { target, source, other }
const merges = async (w) => {
  const lines = {
    target: mergeLine(SOMEONE, PAT.email, "2026-10-01"),
    source: mergeLine(PAT.email, BEA_EMAIL, "2026-10-02"),
    other: mergeLine(SOMEONE, BEA_EMAIL, "2026-10-03"),
  };

  for (const [key, record] of Object.values(lines)) {
    await w.stores.orders.set(key, record);
  }

  return lines;
};
const BEA_EMAIL = "bea.giver@example.com";

// Each merge record that named Pat stands at its key, forgotten: the
// address and its hash gone, the act, its date, its counts and the
// other party kept. The record naming no Pat is as it was.
const mergesScrubbed = async (w, lines, where) => {
  const forgotten = { target: ["target", "record"],
    source: ["record", "target"] };

  for (const [which, [pat, other]] of Object.entries(forgotten)) {
    const [key, was] = lines[which];
    const now = await w.stores.orders.get(key);
    const what = `${where}: the merge with Pat as its ${which}`;

    assert.ok(now, `${what} stands at its key`);
    assert.equal(now.forgotten, true, `${what} is marked forgotten`);
    assert.equal(now[pat], "", `${what}: Pat's address blanked`);
    assert.equal(now.refs?.[pat], undefined, `${what}: Pat's ref dropped`);
    assert.deepEqual([now[other], now.refs?.[other]],
      [was[other], was.refs[other]], `${what}: the other party kept`);
    assert.deepEqual(
      [now.event, now.at, now.id, now.orders, now.credit, now.by],
      [was.event, was.at, was.id, was.orders, was.credit, was.by],
      `${what}: the act, its date and its counts kept`);

    const text = JSON.stringify(now).toLowerCase();

    for (const part of [PAT.email, maskEmail(PAT.email), refOf(PAT.email)]) {
      assert.ok(!text.includes(part.toLowerCase()),
        `${what}: no part of Pat's address`);
    }
  }
  assert.deepEqual(await w.stores.orders.get(lines.other[0]),
    lines.other[1], `${where}: another customer's merge record untouched`);
};

test("28, the merge's audit records. A deletion scrubs each " +
  "`merge-log/` record that names the address by its `refs`, whether " +
  "the account was the merge's target or a source made again since: " +
  "the record stands, blanked and marked `forgotten`, keeping the act " +
  "and the other party, and another customer's record is untouched.",
async (t) => {
  await t.test("run through", async (s) => {
    quiet(s);

    const w = await world(s);
    const lines = await merges(w);

    await asCustomer(w).catch(() => null);
    await through(w);
    await mergesScrubbed(w, lines, "run through");
  });

  await t.test("at every cut and its rerun", (s) => {
    quiet(s);

    return inEachWindow(s, {
      setup: merges,
      run: async (w, where, lines) => {
        await through(w);
        await mergesScrubbed(w, lines, where);
      },
    });
  });
});

test("28. A deletion leaves the address in no group record: each group " +
  "it hosts has no host, with one `host.set` line and one " +
  "`job.deletion.host-cleared` alert per group, however often it is " +
  "cut and rerun. Its entries in every round record are emptied, its " +
  "Square queue entry and the `credit-moved/` marks to it deleted. A " +
  "hostless group's reward waits, told once per cause through " +
  "`noHostTold`, listed as `waiting` in the rounds report.", async (t) => {
  await t.test("the host cleared, run through", async (s) => {
    quiet(s);

    const w = await world(s);

    await hosting(w);
    await asCustomer(w).catch(() => null);
    await through(w);
    await cleared(w, "run through");
  });

  await t.test("the host cleared, at every cut and its rerun", (s) => {
    quiet(s);

    return inEachWindow(s, { setup: hosting, run: async (w, where) => {
      await through(w);
      await cleared(w, where);
    } });
  });

  await t.test("the round records, the Square queue entry and the " +
    "credit-moved marks, run through", async (s) => {
    quiet(s);

    const w = await world(s);

    await hosting(w);

    const was = await shared(w, await rounds(w));

    await beside(w);
    assert.ok(was[0].settled.shares.some((e) => e.email === PAT.email),
      "Pat has a share before");
    await asCustomer(w).catch(() => null);
    await through(w);
    await roundsEmptied(w, was, "run through");
    await besideCleared(w, "run through");
  });

  await t.test("the round records, the Square queue entry and the " +
    "credit-moved marks, at every cut and its rerun", (s) => {
    quiet(s);

    return inEachWindow(s, {
      setup: async (w) => {
        await hosting(w);

        const was = await shared(w, await rounds(w));

        await beside(w);

        return was;
      },
      run: async (w, where, was) => {
        await through(w);
        await roundsEmptied(w, was, where);
        await besideCleared(w, where);
      },
    });
  });

  await t.test("a hostless group's reward waits, told once per cause, " +
    "listed as waiting, and is granted once a host is set", async (s) => {
    quiet(s);

    const w = await world(s);

    await hosting(w);

    const [first] = await rounds(w);

    await asCustomer(w).catch(() => null);
    await through(w);
    await cleared(w, "after the deletion");

    // The deletion's alert told this cause: the rounds tell nothing.
    const report = await workRounds(w.stores, { now: later(4 * HOUR), terms,
      env: cliEnv, mail: w.box.mail });
    const jobs = await jobsAt(w, later(5 * HOUR));
    const isFirst = (e) => e.group === "vff" && e.round === first.round;

    assert.ok((report.waiting ?? []).some(isFirst), "listed as waiting");
    assert.ok(!report.errors.some(isFirst), "not in the rounds' errors");
    assert.ok(!jobs.errors.some((e) => e.step === "rounds"),
      "not in jobs.errors");
    assert.equal(alertsOf(w, NO_HOST).length, 0, "no rounds.no_host alert");
    assert.equal((await getRound(w.stores, "vff", first.round)).settled,
      null, "neither granted nor lost");

    // A new cause: the farm sets the host to none.
    await setGroupHost(w.stores, "vff", null, { now: later(6 * HOUR) });
    for (const hours of [7, 9, 12]) await jobsAt(w, later(hours * HOUR));

    const told = alertsOf(w, NO_HOST);

    assert.equal(told.length, 1, "one rounds.no_host alert for the cause");
    assert.ok(textOf(told[0]).includes(NO_HOST_WORDS), "today's words");
    assert.match(textOf(told[0]), /\$100\b/, "the reward in dollars");

    const group = await getGroupRecord(w.stores, "vff");

    assert.equal(group.noHostTold, group.hostSetAt, "the cause marked told");

    const again = await workRounds(w.stores, { now: later(13 * HOUR), terms,
      env: cliEnv, mail: w.box.mail });

    assert.ok((again.waiting ?? []).some(isFirst), "still waiting");
    assert.ok(!again.errors.some(isFirst), "and no error");

    // A host set: the reward that waited is granted once.
    await setGroupHost(w.stores, "vff", MEMBER.email,
      { now: later(14 * HOUR) });
    await jobsAt(w, later(15 * HOUR));
    await jobsAt(w, later(16 * HOUR));
    assert.equal(await creditBalance(w.stores, MEMBER.email, NOW), REWARD,
      "the new host's reward, once");
    assert.equal(alertsOf(w, NO_HOST).length, 1, "nothing more told");
  });
});
