// Criteria tests for the merge's window, phase 4 of #1044, the notes of
// 2026-12-16 from security's third look at the rename
// (docs/resumable-jobs.md, "Merge"): criterion 24's last sentences (a
// round's reward), 25 (consent) and 26 (every writer, by the rename's
// criterion 35 table), one test per criterion, named with its number.
// Written from the design by an agent that does not build it. The
// world is test/job-merge-kit.mjs, and criteria 15 to 24 are
// test/job-merge-2.test.mjs.
//
// Seams assumed beyond the section's words and the kit's:
//
// - a round's reward is settled by lib/rounds.mjs `settleReward`, as
//   the jobs run settles it, and a refused grant throws there and
//   leaves the round to the next run, as today;
// - a write already in flight that lands on the source record is
//   `saveCustomer` at the source, which no closed check stands before;
// - the farm's busy words are thrown, as bin/jobs.mjs prints them;
// - an answer of "signed out" is the account endpoints' 401.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { handle as account } from "../netlify/functions/account.mjs";
import { handle as auth } from "../netlify/functions/auth.mjs";
import { handle as membership } from "../netlify/functions/membership.mjs";
import { handle as news } from "../netlify/functions/news.mjs";
import { handle as orders } from "../netlify/functions/orders.mjs";
import { applyEvent } from "../netlify/functions/resend-webhook.mjs";
import { handle as staging } from "../netlify/functions/staging.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import {
  applyAudience, decideAddress, forgetCustomer, removeCustomer,
  setCustomer, setNames,
} from "../netlify/functions/lib/admin.mjs";
import { putAuth } from "../netlify/functions/lib/auth-records.mjs";
import {
  createSession, requestLink,
} from "../netlify/functions/lib/auth.mjs";
import { LedgerMoving, getLedger } from "../netlify/functions/lib/credit.mjs";
import * as fakeSquare from "../netlify/functions/lib/fake-square.mjs";
import { createFarmOrder } from "../netlify/functions/lib/farm-orders.mjs";
import { auditLog } from "../netlify/functions/lib/group-log.mjs";
import {
  groupOf, leaveGroup, setGroupHost,
} from "../netlify/functions/lib/groups.mjs";
import { sweepMadeCustomers } from "../netlify/functions/lib/jobs.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import {
  hostMembers, removeMember,
} from "../netlify/functions/lib/membership.mjs";
import {
  drainSquareQueue, ensureMemberId, queueSquareReference, squareQueueKey,
  syncMembers,
} from "../netlify/functions/lib/member-id.mjs";
import {
  importSubscribers, optIn, optOut, removeImported, resendLeft,
  sendOwedWelcomes, syncAudience, unsubscribe, unsubscribeLinks,
} from "../netlify/functions/lib/news.mjs";
import { addPerk, removePerk } from "../netlify/functions/lib/perks.mjs";
import {
  allCustomers, consentLog, getCustomer, getOrder, listMadeCustomers,
  noteMadeCustomer, ordersFor, saveCustomer, saveOrder, touchCustomer,
} from "../netlify/functions/lib/records.mjs";
import { quietAccounts } from "../netlify/functions/lib/retention.mjs";
import {
  closeRound, getRound, settleReward,
} from "../netlify/functions/lib/rounds.mjs";
import terms from "../netlify/functions/lib/terms.mjs";
import { snapshot } from "./job-kit.mjs";
import {
  BALANCE, BY, CREDIT, DEAD, ENV, FROM, GIFT_CARD, GROUP, HOUR, INTO, LATER,
  MINUTE, NOW, PATH, PRICE, SKU, SOON, STEPS, WINDOWS, balanceOf, cutShort,
  ended, finish, jobOf, lapse, listen, live, lostAt, merge, world,
} from "./job-merge-kit.mjs";
import { resendFake } from "./resend-fixture.mjs";
import { cutAt } from "./job-steps.mjs";
import { MORNING } from "./schedule-fixture.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "pat.other@example.com";
const VFF = groupOf("vff");
const at = (date) => date.toISOString();
const after = (ms) => new Date(SOON.getTime() + ms);
const unreached = async () => {
  throw new TypeError("fetch failed");
};

// Today's words: the farm's busy words (bin/jobs.mjs) and a merge into
// a ledger mid-move (lib/credit.mjs `blocked`).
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
const MERGE_MOVING = `The credit of ${FROM} is moving to another ` +
  "address. Finish that move first. Nothing changed.";

// One cut before `auth` and one after it, as the rename's 34 has each
// writer tested, and one whose run still holds its claim.
const TWO = WINDOWS.filter((win) => (win.mode === "throw"
  && ["copy", "cart"].includes(win.step))
  || (win.mode === "lose" && win.step === "copy"));
const beforeAuth = (win) => STEPS.indexOf(win.step) < STEPS.indexOf("auth");

// What a run gave: null, or the words it threw.
const thrown = (run) => Promise.resolve().then(run)
  .then(() => null, (error) => error.message);

// The farm's `customers forget` naming FROM, with the secret a deletion
// needs to put gift card money on new cards (else it parks `no-secret`).
const FORGET_ENV = { ...ENV, GIFT_CARD_CODE_SECRET: "test-only-secret" };
const DELETION = `job/deletion/${addressHash(FROM)}`;
const FORGET = (w) => forgetCustomer(w.stores, FROM, {
  apply: true, by: BY, env: FORGET_ENV, fetchImpl: unreached, now: LATER,
  mail: w.box.mail,
});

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

// Every store but the jobs', for "nothing written".
const untouched = (w) => snapshot(Object.fromEntries(
  Object.entries(w.stores).filter(([name]) => name !== "jobs")));
const customersNow = (w) => snapshot({ customers: w.stores.customers });

const mailTo = (w, email) => w.box.sent
  .filter((m) => [m.to].flat().some((a) => String(a).includes(email)));

// A request to `handler` at `path`, from the site's own pages.
// -> { status, body, location }
const ask = async (w, handler, path, { body, cookie = null,
  method = "POST", env = ENV, type = "application/json" } = {}) => {
  const res = await handler(new Request(`https://x${path}`, {
    method,
    headers: {
      "Content-Type": type, "sec-fetch-site": "same-origin",
      ...(cookie ? { cookie } : {}),
    },
    ...(body === undefined ? {} : {
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  }), {
    stores: w.stores, env, now: SOON, mail: w.box.mail, fetchImpl: unreached,
  });

  return {
    status: res.status, body: await res.json().catch(() => null),
    location: res.headers.get("location"),
  };
};

// The two accounts on Farm News, or as `subscribed` says, before the
// merge.
const subscribed = async (w, { from = true, into = true } = {}) => {
  for (const [email, yes] of [[FROM, from], [INTO, into]]) {
    if (yes) await optIn(w.stores, email, { source: "signup" }, NOW);
  }
};

// A world closed by a merge cut short in `win`.
const closedIn = async (win, setUp = async () => {}) => {
  const w = await world();

  await setUp(w);
  await cutShort(w, win);
  assert.ok(live(await jobOf(w)), `set up: ${win.name} is a window`);

  return w;
};

// A write already in flight that lands on the source record anyway.
const lands = async (w, change, consent = null) => {
  const source = await getCustomer(w.stores, FROM);

  assert.ok(source, "set up: the source record stands");

  return saveCustomer(w.stores, { ...source, ...change },
    consent ? { consent } : {});
};

const marketingOf = async (w, email) =>
  (await getCustomer(w.stores, email))?.marketing === true;

// --- Criterion 24's reward -------------------------------------------

const ROUND = "2026-09-13";
const NEXT = "2026-09-20";

// A paid order of `dollars` by `email` in a round of the group.
const roundOrder = (id, email, dollars, round) => ({
  id, status: "paid", submittedAt: "2026-09-01T12:00:00.000Z",
  customer: { email, name: email.split("@")[0] },
  lines: [{ sku: SKU, label: "Whole", qty: 1, unitPrice: dollars,
    lineTotal: dollars }],
  totals: { total: dollars * 100 },
  payments: [{ amount: dollars * 100, via: "square" }],
  refunds: [],
  group: { key: "vff", round, viaCode: true },
});

// A closed round that earned its host a reward, and the next round
// closed, its settlement due. -> the reward in cents
const rewardDue = async (w) => {
  await saveOrder(w.stores, roundOrder("NFF-2609-RWAAAA", OTHER, 400, ROUND),
    NOW);
  await saveOrder(w.stores, roundOrder("NFF-2609-RWBBBB", OTHER, 50, NEXT),
    NOW);

  const { round } = await closeRound(w.stores, VFF, ROUND, { now: NOW,
    terms });

  await closeRound(w.stores, VFF, NEXT, { now: NOW, terms });
  assert.equal(round.reward.earned, true, "set up: the reward is earned");

  return round.reward.amount;
};

// The jobs run's settlement of the round's reward, as it stands.
const settle = async (w, now = SOON) => settleReward(w.stores, VFF,
  await getRound(w.stores, "vff", ROUND), await getRound(w.stores, "vff",
    NEXT), { now, mail: w.box.mail, env: ENV });

const ledgers = async (w) => JSON.stringify([
  await getLedger(w.stores, FROM), await getLedger(w.stores, INTO)]);
const rewardGrants = async (w, email) => (await getLedger(w.stores, email))
  .entries.filter((e) => e.from?.round === ROUND).length;

// --- Criterion 25's Resend recordings ---------------------------------

// A webhook delivery Resend made, recorded by the coordinator: the
// event as delivered, its email swapped. None is recorded yet.
const recordedEvent = (name, email) => {
  const recorded = JSON.parse(readFileSync(new URL(
    `./fixtures/resend/webhook-${name}.json`, import.meta.url), "utf8"));
  const event = structuredClone(recorded.body);

  event.data.email = email;

  return event;
};
const MISSING = (name) => "needs a recorded Resend webhook delivery, " +
  `test/fixtures/resend/webhook-${name}.json ({ _source, body }, body ` +
  "the event as delivered), from `bin/fixtures/record`";
const RESEND_ENV = (event) => ({ ...ENV,
  RESEND_AUDIENCE_ID: event.data.audience_id });

// The page an order posts, its form naming FROM and ticking Farm News.
let orderKeys = 0;
const guestOrder = (extra = {}) => {
  orderKeys += 1;

  return {
    ...extra,
    idempotencyKey: `00000000-0000-4000-9400-${
      String(orderKeys).padStart(12, "0")}`,
    attempt: 1,
    customer: {
      firstName: "Pat", lastName: "Example", email: FROM,
      phone: "401-555-0100", contact: "call", marketing: true,
    },
    lines: [{ sku: SKU, qty: 1 }],
    fulfilment: { method: "onfarm", date: "2026-10-07",
      onfarm: { window: MORNING } },
    claimedTotal: PRICE,
    payment: { method: "card", sourceId: "cnon:card-nonce-ok" },
  };
};

// A Farm News confirm link for FROM, sent before the merge. -> its
// token
const confirmLink = async (w) => {
  const token = "confirm-token-for-the-merge-tests";

  await putAuth(w.stores, `news/${createHash("sha256").update(token)
    .digest("hex")}`, {
    email: FROM, createdAt: at(NOW), expires: LATER.getTime() + 24 * HOUR,
    via: "form", firstName: "Pat", lastName: "Old",
  });

  return token;
};

// The opted-out answer when a household's two people disagree: the
// criterion's today, open for James (opted out wins). A change is this
// one line.
const HOUSEHOLD_SUBSCRIBED = false;

// --- Criterion 26's table ---------------------------------------------

const DOC = new URL("../docs/resumable-jobs.md", import.meta.url);

// The rows of the rename's criterion 35 table, each as its first
// column, the cells of a row's lines joined. -> [name], or null when
// the doc holds no such table
const tableRows = () => {
  const lines = readFileSync(DOC, "utf8").split("\n");
  const from = lines.findIndex((l) =>
    l.startsWith("35. Every function that writes a customer record"));

  if (from < 0) return null;

  const rows = [];
  let open = false;

  for (const line of lines.slice(from + 1)) {
    if (/^\d+\. /.test(line)) break;

    const cells = line.trim().startsWith("|")
      ? line.trim().split("|").slice(1, -1).map((c) => c.trim()) : null;

    if (!cells || /^-+$/.test(cells[0]) || cells[0] === "Writer (lib)") {
      continue;
    }
    // A row's first line names its answer; a line after one ending in
    // a comma, or with no answer of its own, goes on with it.
    if (cells[0] && cells[2] && !open) rows.push(cells[0]);
    else if (cells[0]) rows[rows.length - 1] += ` ${cells[0]}`;
    open = cells[0].endsWith(",");
  }

  return rows;
};

// Each writer at the closed source, in the window `win`, held to its
// answer.
const busyEach = async (w, where, runs) => {
  for (const [name, run] of Object.entries(runs)) {
    const before = untouched(w);

    heldWords(await thrown(run), w.win, `${where}: ${name}`);
    assert.equal(untouched(w), before, `${where}: ${name} wrote nothing`);
  }
};

// A link to FROM asked for before the merge, `extra` its kind.
// -> its token
const earlierLink = async (w, extra = {}) => {
  const { url } = await requestLink(w.stores, { email: FROM }, {
    now: LATER, env: ENV, mail: w.box.mail, ...extra,
  });

  return new URL(url).searchParams.get("token");
};
const linkAnswer = (win) => ({
  ok: false, reason: beforeAuth(win) ? "expired" : "unknown",
});

// A customer due a quiet-account notice or a held welcome, beside the
// source in the same state, so a writer that skips the source is seen
// to have run.
const LONG_AGO = "2020-01-02T12:00:00.000Z";
const quiet = { createdAt: LONG_AGO, lastOrderAt: null,
  interaction: { at: LONG_AGO, kind: "sign-in" } };
const owedWelcome = (customer) => ({ ...customer, marketing: true,
  marketingAt: at(NOW), marketingSource: "import",
  welcome: { state: "owed", for: at(NOW), at: at(NOW) } });

// A group hosted by `host`, the source still its member.
const hostedBy = async (w, host) => {
  await saveCustomer(w.stores, { email: host, name: "Sam Host" });
  await setGroupHost(w.stores, GROUP, host, { now: NOW });
};

// The two ways the farm and a host take a member out.
const REMOVALS = {
  "the host's group page": async (x) => {
    const session = await createSession(x.stores, OTHER, { now: NOW });
    const r = await ask(x, membership, "/api/membership/remove", {
      body: { group: GROUP, email: FROM },
      cookie: `nff_session=${session.id}`,
    });

    assert.equal(r.status, 200, JSON.stringify(r.body));
  },
  "`groups remove`": async (x) => {
    assert.deepEqual(await removeMember(x.stores, GROUP, FROM,
      { by: { role: "farm" }, now: SOON }), { ok: true });
  },
};

const SWEEP_ENV = { ...ENV, SQUARE_ACCESS_TOKEN: "fake-token",
  SQUARE_LOCATION_ID: "fake-location" };

// The cuts where a row's answer can differ: every one, or, for a
// member's removal, those after `group` has moved the membership to the
// target. Before that the target holds none, and the section says
// nothing of the removal there.
const GROUPED = WINDOWS.filter((win) =>
  STEPS.indexOf(win.step) > STEPS.indexOf("group"));
const CUTS = {
  "`setGroupHost` (groups)": WINDOWS,
  "`removeMember` (membership)": GROUPED,
  "`joinGroup` (groups)": WINDOWS,
  "`sweepMadeCustomers`": WINDOWS,
  "`syncSquareReference` (member-id)": WINDOWS,
};
const TODO = {};

const AUDIENCE_ENV = { ...ENV, SITE_CONTEXT: "", RESEND_API_KEY: "re_test",
  RESEND_AUDIENCE_ID: "aud" };

const ACCOUNT_PAGE = "`updateProfile`, `saveAddress`, `leaving`, "
  + "`noteInteraction`, `memberCode`, `joinGroup`, `leaveGroup`, deletion";

const ROWS = {
  "`unsubscribe` (news)": async (w, where) => {
    await optIn(w.stores, INTO, { source: "signup" }, NOW);

    const { post } = await unsubscribeLinks(w.stores, FROM, { env: ENV,
      now: NOW });

    await w.cutShort();

    const r = await unsubscribe(w.stores, new URL(post).searchParams
      .get("token"), { now: SOON });

    assert.equal(r.ok, true, where);
    assert.equal(await marketingOf(w, INTO), false,
      `${where}: resolved, the target opted out`);
  },
  "`resendLeft` (news)": async (w, where) => {
    await optIn(w.stores, INTO, { source: "signup" }, NOW);
    await w.cutShort();
    await resendLeft(w.stores, FROM, at(SOON), SOON);

    const target = await getCustomer(w.stores, INTO);

    assert.deepEqual([target.marketing, target.resendLeftAt],
      [false, at(SOON)], `${where}: resolved, the target left`);
  },
  "`touchCustomer` (records)": async (w, where) => {
    await w.cutShort();

    const source = JSON.stringify(await getCustomer(w.stores, FROM));

    await touchCustomer(w.stores, { email: FROM, name: "Pat Old",
      firstName: "Pat", lastName: "Old", phone: "401-555-0100",
      marketing: true }, SOON, { orderId: "NFF-2610-TOUCH1" });

    const target = await getCustomer(w.stores, INTO);

    assert.equal(target.lastOrderAt, at(SOON), `${where}: resolved`);
    assert.deepEqual([target.firstName || "", target.lastName || "",
      target.phone || ""], ["", "", ""],
    `${where}: no empty name or phone filled from what was typed`);
    assert.equal(target.marketing === true, false,
      `${where}: its Farm News box subscribes no one (34)`);
    assert.equal(JSON.stringify(await getCustomer(w.stores, FROM)), source,
      `${where}: the source left alone`);
  },
  "`createFarmOrder`": async (w, where) => {
    await w.cutShort();

    const was = (await ordersFor(w.stores, INTO)).length;
    const r = await createFarmOrder(w.stores, {
      customer: { firstName: "Pat", lastName: "Old", email: FROM,
        phone: "401-555-0100", contact: "call" },
      lines: [{ sku: SKU, qty: 1 }],
      fulfilment: { method: "onfarm", date: "2026-10-07",
        onfarm: { window: MORNING } },
    }, { key: "farm-merge-3", now: SOON, env: ENV, mail: w.box.mail,
      square: w.square, paid: { tender: "cash" } });

    assert.equal(r.ok, true, JSON.stringify(r.errors));

    const placed = await ordersFor(w.stores, INTO);

    assert.equal(placed.length, was + 1, `${where}: at the target`);
    assert.ok(placed.every((o) => o.customer.email === INTO),
      `${where}: naming the target`);
  },
  "`syncAudience` (news)": async (w, where) => {
    await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });
    await subscribed(w);
    await optIn(w.stores, OTHER, { source: "signup" }, NOW);
    await w.cutShort();

    const source = JSON.stringify(await getCustomer(w.stores, FROM));
    const { fetchImpl } = resendFake([{ email: FROM, unsubscribed: true },
      { email: OTHER, unsubscribed: true }]);

    await syncAudience(w.stores, { env: AUDIENCE_ENV, fetchImpl, now: SOON,
      pace: 0 });
    assert.equal(await marketingOf(w, OTHER), false, "set up: the sync ran");
    assert.equal(JSON.stringify(await getCustomer(w.stores, FROM)), source,
      `${where}: skipped`);
  },
  "`quietAccounts`": async (w, where) => {
    await saveCustomer(w.stores, { email: OTHER, name: "Sam Other",
      ...quiet });
    await saveCustomer(w.stores, { ...await getCustomer(w.stores, FROM),
      ...quiet });
    await w.cutShort();

    const source = JSON.stringify(await getCustomer(w.stores, FROM));
    const other = JSON.stringify(await getCustomer(w.stores, OTHER));

    await quietAccounts(w.stores, { env: ENV, mail: w.box.mail, now: SOON });
    assert.ok(mailTo(w, OTHER).length || JSON.stringify(
      await getCustomer(w.stores, OTHER)) !== other, "set up: it ran");
    assert.equal(JSON.stringify(await getCustomer(w.stores, FROM)), source,
      `${where}: skipped`);
    assert.equal(mailTo(w, FROM).length + mailTo(w, INTO).length, 0,
      `${where}: no notice for either account`);
  },
  "`sendOwedWelcomes` (news)": async (w, where) => {
    await saveCustomer(w.stores, owedWelcome({ email: OTHER,
      name: "Sam Other" }));
    await saveCustomer(w.stores, owedWelcome(await getCustomer(w.stores,
      FROM)));
    await w.cutShort();

    const source = JSON.stringify(await getCustomer(w.stores, FROM));

    await sendOwedWelcomes(w.stores, { now: SOON, env: ENV,
      mail: w.box.mail });
    assert.ok(mailTo(w, OTHER).length, "set up: the welcomes went");
    assert.equal(JSON.stringify(await getCustomer(w.stores, FROM)), source,
      `${where}: skipped`);
    assert.equal(mailTo(w, FROM).length, 0, `${where}: none to the source`);
  },
  "`syncMembers`": async (w, where) => {
    await saveCustomer(w.stores, { email: OTHER, name: "Sam Other",
      memberGroup: { id: "vff", joinedAt: at(NOW), via: "code" } });
    await w.cutShort();

    const source = JSON.stringify(await getCustomer(w.stores, FROM));

    await syncMembers(w.stores, [FROM, OTHER], {
      by: { role: "cli", name: BY }, env: ENV, fetchImpl: unreached,
      now: SOON,
    }).catch(() => null);
    assert.ok((await getCustomer(w.stores, OTHER)).memberId,
      "set up: the mint ran");
    assert.equal(JSON.stringify(await getCustomer(w.stores, FROM)), source,
      `${where}: skipped`);
  },
  "`confirmSubscribe` (news)": async (w, where) => {
    const token = await confirmLink(w);

    await w.cutShort();

    const before = customersNow(w);
    const r = await ask(w, news, `/api/news/confirm?token=${token}`,
      { method: "GET" });

    assert.deepEqual([r.status, r.location],
      [303, `${ENV.URL}/news/?news=expired`], where);
    assert.equal(customersNow(w), before, `${where}: nothing written`);
  },
  "`optIn` from the form": async (w, where) => {
    await w.cutShort();

    const before = untouched(w);
    const sent = w.box.sent.length;
    const r = await ask(w, news, "/api/news/subscribe", {
      body: { email: FROM },
    });

    assert.deepEqual([r.status, r.body], [200, { ok: true }], where);
    assert.equal(w.box.sent.length, sent, `${where}: nothing sent`);
    assert.equal(untouched(w), before, `${where}: nothing written`);
  },
  "`importSubscribers`, `removeImported`, `applyAudience`": async (w,
    where) => {
    await w.cutShort();
    await busyEach(w, where, {
      "audience import": () => importSubscribers(w.stores, [{ email: FROM,
        first: "Pat", last: "Old", date: "2026-09-01" }], { now: SOON,
        env: ENV, mail: w.box.mail }),
      "audience remove": () => removeImported(w.stores, FROM, { by: BY,
        now: SOON }),
      "audience apply": () => applyAudience(w.stores, [{ action: "keep",
        email: FROM, first: "Pat", last: "Old" }], { by: BY, env: ENV,
        fetchImpl: unreached, now: SOON, pace: 0 }),
    });
  },
  "`setCustomer`, `setNames`": async (w, where) => {
    await w.cutShort();
    await busyEach(w, where, {
      "customers set": () => setCustomer(w.stores, FROM,
        { phone: "401-555-0199" }, { now: SOON }),
      "customers set first= last=": () => setNames(w.stores, FROM,
        { first: "Sam", last: "Other" },
        { by: BY, env: ENV, fetchImpl: unreached, now: SOON }),
    });
  },
  "`decideAddress`": async (w, where) => {
    await saveCustomer(w.stores, { ...await getCustomer(w.stores, FROM),
      address: { line1: "1 Farm Road", town: "Foster", state: "RI",
        zip: "02825", status: "pending" } });
    await w.cutShort();
    await busyEach(w, where, {
      "address approve": () => decideAddress(w.stores, FROM, "approved",
        { now: SOON, env: ENV, mail: w.box.mail }),
      "address deny": () => decideAddress(w.stores, FROM, "denied",
        { now: SOON, env: ENV, mail: w.box.mail }),
    });
  },
  "`removeCustomer`, `forgetCustomer`": async (w, where) => {
    await w.cutShort();
    await busyEach(w, where, {
      "customers delete": () => removeCustomer(w.stores, FROM,
        { by: BY, now: SOON }),
    });
    await landedThenForgotten(w, where);
  },
  "`mergeCustomer`": async (w, where, win) => {
    await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });
    await w.cutShort();

    const before = untouched(w);

    assert.equal(await thrown(() => merge(w, { from: OTHER, into: FROM })),
      MERGE_MOVING, `${where}: into the source (criterion 18)`);
    heldWords(await thrown(() => merge(w, { from: FROM, into: OTHER })),
      win, `${where}: from the source, another command naming it`
      + " (criterion 18)");
    assert.equal(untouched(w), before, `${where}: nothing changed`);
  },
  "`addPerk`, `removePerk`": async (w, where) => {
    await w.cutShort();
    await busyEach(w, where, {
      "perks add": () => addPerk(w.stores, FROM, "free-delivery",
        { by: "cli", now: SOON }),
      "perks remove": () => removePerk(w.stores, FROM, "free-delivery",
        { by: "cli", now: SOON }),
    });
  },
  "`setGroupHost` (groups)": async (w, where) => {
    await w.cutShort();
    await busyEach(w, where, {
      "groups set vff host=": () => setGroupHost(w.stores, GROUP, FROM,
        { now: SOON }),
    });
  },
  "`removeMember` (membership)": async (w, where, win) => {
    for (const [path, remove] of Object.entries(REMOVALS)) {
      const x = await world();

      await hostedBy(x, OTHER);
      await cutShort(x, win);
      assert.ok(live(await jobOf(x)), `set up: ${where}`);

      const roster = (await hostMembers(x.stores, GROUP)).map((m) => m.email);

      assert.deepEqual([roster.filter((e) => e === INTO).length,
        roster.includes(FROM)], [1, false],
      `${where}: the roster lists the member once, at the target`);
      await remove(x);
      assert.equal((await getCustomer(x.stores, INTO)).memberGroup ?? null,
        null, `${where}, ${path}: removed at the target`);
      await finish(x);
      assert.equal((await getCustomer(x.stores, INTO)).memberGroup ?? null,
        null, `${where}, ${path}: still out once the job ends`);
      assert.equal((await auditLog(x.stores, GROUP))
        .filter((l) => l.action === "member.remove").at(-1)?.target,
      maskEmail(INTO), `${where}, ${path}: its line names the target`);
    }
  },
  "`joinGroup` (groups)": async (w, where) => {
    await hostedBy(w, OTHER);
    await leaveGroup(w.stores, FROM);
    await w.cutShort();

    const r = await ask(w, orders, "/api/orders",
      { body: guestOrder({ groupCode: "GYM2026" }) });

    assert.equal(r.status, 200, JSON.stringify(r.body));
    await finish(w);
    assert.equal((await getCustomer(w.stores, INTO)).memberGroup ?? null,
      null, `${where}: the typed source joins no group`);
    assert.equal((await getOrder(w.stores, r.body.orderId))?.group?.key,
      GROUP, `${where}: the order keeps its group`);
  },
  "`sweepMadeCustomers`": async (w, where) => {
    const made = new Date(SOON.getTime() - 48 * HOUR);

    await noteMadeCustomer(w.stores, { customerId: "SQ-MADE-SOURCE",
      email: FROM, orderId: "NFF-2610-NONE01" }, made);
    await noteMadeCustomer(w.stores, { customerId: "SQ-MADE-OTHER",
      email: OTHER, orderId: "NFF-2610-NONE02" }, made);
    await w.cutShort();

    const deleted = [];
    const square = { ...w.square, deleteCustomer: (id, options) => {
      deleted.push(id);

      return w.square.deleteCustomer(id, options);
    } };

    await sweepMadeCustomers(w.stores, { env: SWEEP_ENV, now: SOON, square,
      fetchImpl: unreached, remove: true });
    assert.ok(deleted.includes("SQ-MADE-OTHER"), "set up: the sweep ran");
    assert.equal(deleted.includes("SQ-MADE-SOURCE"), false,
      `${where}: skipped`);
    assert.ok((await listMadeCustomers(w.stores))
      .some((m) => m.customerId === "SQ-MADE-SOURCE"),
    `${where}: its note kept until the job ends`);
  },
  "`syncSquareReference` (member-id)": async (w, where) => {
    const { memberId } = await ensureMemberId(w.stores, FROM,
      { by: { role: "farm" }, now: NOW });

    await queueSquareReference(w.stores, await getCustomer(w.stores, FROM),
      { by: { role: "member" }, now: NOW });
    await w.cutShort();

    const queued = JSON.stringify(await w.stores.jobs.get(
      squareQueueKey(memberId)));
    const source = JSON.stringify(await getCustomer(w.stores, FROM));
    const drain = () => drainSquareQueue(w.stores, { env: ENV,
      fetchImpl: unreached, now: SOON });

    await drain();
    assert.equal(JSON.stringify(await w.stores.jobs.get(
      squareQueueKey(memberId))), queued, `${where}: skipped, still queued`);
    assert.equal(JSON.stringify(await getCustomer(w.stores, FROM)), source,
      `${where}: the source left alone`);
    await finish(w);

    const target = JSON.stringify(await getCustomer(w.stores, INTO));

    await drain();
    assert.equal(await w.stores.jobs.get(squareQueueKey(memberId)), null,
      `${where}: dropped once the source is gone`);
    assert.equal(JSON.stringify(await getCustomer(w.stores, INTO)), target,
      `${where}: the target's own member id kept`);
  },
  "`addPerk`, `linkSquare`": async (w, where, win) => {
    const token = await earlierLink(w, { invite: { id: "inv-merge-3",
      tokenHash: "0".repeat(64) } });

    await w.cutShort();

    const before = customersNow(w);
    const r = await ask(w, auth, "/api/auth/verify", { body: { token } });

    assert.deepEqual(r.body, linkAnswer(win), `${where}: criterion 23`);
    assert.equal(customersNow(w), before, `${where}: no perk, nothing written`);
  },
  "`ensureCustomer`, `fillIn`": async (w, where, win) => {
    const token = await earlierLink(w);

    await w.cutShort();

    const before = customersNow(w);
    const r = await ask(w, auth, "/api/auth/verify", { body: { token } });

    assert.deepEqual(r.body, linkAnswer(win), `${where}: criterion 23`);
    assert.equal(customersNow(w), before, `${where}: no record made`);
  },
  [ACCOUNT_PAGE]: async (w, where) => {
    await w.cutShort();

    const before = customersNow(w);
    const pages = [
      ["PATCH", "/api/account/profile", { firstName: "Sam" }],
      ["PUT", "/api/account/address", { line1: "1 Farm Road" }],
      ["POST", "/api/account/support", { message: "Hello" }],
      ["POST", "/api/account/delete", {}],
    ];

    for (const [method, path, body] of pages) {
      const r = await ask(w, account, path, { method, body,
        cookie: w.cookie });

      assert.equal(r.status, 401, `${where}: ${method} ${path} signed out`);
    }
    assert.equal(customersNow(w), before, `${where}: nothing written`);
  },
  "the rename's own steps": async (w, where) => {
    await w.cutShort();
    await lapse(w, DEAD);
    assert.equal(await thrown(() => merge(w)), null,
      `${where}: \`mergeCustomer\` is this job, its rerun goes on`);
    assert.ok(ended(await jobOf(w)), `${where}: and ends it`);
  },
  "e2e `OPS`": async (w, where) => {
    await w.cutShort();

    const before = untouched(w);
    const res = await staging(new Request("https://x/api/staging/e2e", {
      method: "POST",
      headers: { "Content-Type": "application/json",
        authorization: "Bearer e2e-token" },
      body: JSON.stringify({ op: "ordersList", email: FROM }),
    }), { stores: w.stores, env: { ...ENV, SITE_CONTEXT: "production",
      E2E_STAGING_TOKEN: "e2e-token" }, now: SOON });

    assert.equal(res.status, 404, `${where}: not on production`);
    assert.equal(untouched(w), before, `${where}: nothing written`);
  },
};

describe("the merge's window, security's third look", () => {
  it("24. A round's reward for a group the source hosts, settled in the"
    + " window, is refused until `drop-ledger`, then granted once at the"
    + " target, never at the source, and none of it reaches a stranger"
    + " who signs up at the source after the end", SLOW, async (t) => {
    listen(t);

    const DROPPED = STEPS.indexOf("drop-ledger");

    for (const win of WINDOWS) {
      await t.test(win.name, async () => {
        const w = await world();
        const reward = await rewardDue(w);

        await cutShort(w, win);
        assert.ok(live(await jobOf(w)), "set up: in the window");
        if (STEPS.indexOf(win.step) < DROPPED) {
          const before = await ledgers(w);
          const refused = await settle(w).then(() => null, (e) => e);

          assert.ok(refused instanceof LedgerMoving,
            `refused while the ledgers move: ${refused}`);
          assert.equal(await ledgers(w), before, "nothing granted");

          // The merge on past `drop-ledger`, cut at `orders`: the
          // source still closed.
          await lapse(w, DEAD);
          await merge(w, { stores: cutAt(w.stores, PATH, "orders", "throw") })
            .catch(() => null);
          assert.ok(live(await jobOf(w)), "set up: still in the window");
        }
        await settle(w, after(MINUTE));
        await finish(w);
        assert.ok(ended(await jobOf(w)), "the job ended");

        // A stranger at the source, and the jobs' settlement again.
        await saveCustomer(w.stores, { email: FROM, name: "Sam Stranger" });
        await settle(w, after(2 * MINUTE)).catch(() => null);
        assert.deepEqual([await balanceOf(w, FROM, CREDIT),
          await balanceOf(w, INTO, CREDIT)], [0, BALANCE + reward],
        "the reward at the target, none at the source");
        assert.deepEqual([await rewardGrants(w, FROM),
          await rewardGrants(w, INTO)], [0, 1], "granted once");
      });
    }
  });

  it("25. A withdrawal of consent made in the window, by any path, holds at"
    + " the target when the job ends, one that lands on the source anyway"
    + " is carried by `drop-record` with its event and `resendLeftAt`, opted"
    + " out wins, and a subscription never comes to the target because of"
    + " the merge", SLOW, async (t) => {
    listen(t);

    for (const win of WINDOWS) {
      await t.test(`the unsubscribe link's page, ${win.name}`, async () => {
        let token;
        const w = await closedIn(win, async (x) => {
          await subscribed(x);
          token = new URL((await unsubscribeLinks(x.stores, FROM,
            { env: ENV, now: NOW })).page).searchParams.get("unsubscribe");
        });
        const r = await ask(w, news, "/api/news/unsubscribe",
          { body: { token } });

        assert.deepEqual([r.status, r.body], [200, { ok: true }]);
        await finish(w);
        assert.equal(await marketingOf(w, INTO), false, "held at the target");
      });

      await t.test(`the one-click header, ${win.name}`, async () => {
        let post;
        const w = await closedIn(win, async (x) => {
          await subscribed(x);
          ({ post } = await unsubscribeLinks(x.stores, FROM,
            { env: ENV, now: NOW }));
        });
        const url = new URL(post);
        const r = await ask(w, news, `${url.pathname}${url.search}`, {
          body: "List-Unsubscribe=One-Click",
          type: "application/x-www-form-urlencoded",
        });

        assert.equal(r.status, 200);
        await finish(w);
        assert.equal(await marketingOf(w, INTO), false, "held at the target");
      });

      await t.test(`Resend's webhook, ${win.name}`,
        { todo: MISSING("contact-updated") }, async () => {
          const event = recordedEvent("contact-updated", FROM);
          const w = await closedIn(win, subscribed);

          await applyEvent(w.stores, event, { env: RESEND_ENV(event),
            now: SOON });
          await finish(w);
          assert.equal(await marketingOf(w, INTO), false,
            "held at the target");
        });

      await t.test("a withdrawal that lands on the source anyway is carried"
        + ` with its event and \`resendLeftAt\`, ${win.name}`, async () => {
        const w = await closedIn(win, subscribed);
        const landed = await lands(w, { marketing: false,
          marketingAt: at(SOON), marketingSource: "resend",
          resendLeftAt: at(SOON) }, { detail: "unsubscribed in Resend" });
        const event = consentLog(landed).at(-1);

        await finish(w);

        const target = await getCustomer(w.stores, INTO);

        assert.equal(target.marketing, false, "the target opted out");
        assert.equal(target.resendLeftAt, at(SOON), "with `resendLeftAt`");
        assert.ok(consentLog(target).some((e) => JSON.stringify(e)
          === JSON.stringify(event)), "and the event");
      });

      await t.test(`an opt-in that lands on the source is never carried,
        ${win.name}`.replace(/\s+/g, " "), async () => {
        const w = await closedIn(win, (x) => subscribed(x, { from: false,
          into: false }));

        await lands(w, { marketing: true, marketingAt: at(SOON),
          marketingSource: "signup" }, { detail: "a sign-up in flight" });
        await finish(w);
        assert.equal(await marketingOf(w, INTO), false,
          "the target as it was");
      });

      await t.test("opted out wins over a later subscription at the target"
        + ` (a household's two people, open for James), ${win.name}`,
      async () => {
        const w = await closedIn(win, (x) => subscribed(x, { into: false }));

        await lands(w, { marketing: false, marketingAt: at(SOON),
          marketingSource: "unsubscribe" }, { detail: "the list email" });
        await optIn(w.stores, INTO, { source: "signup" }, after(MINUTE));
        await finish(w);
        assert.equal(await marketingOf(w, INTO), HOUSEHOLD_SUBSCRIBED);
      });

      await t.test("`lastOrderAt` and `interaction` carried when the"
        + ` source's is later, no other field, ${win.name}`, async () => {
        const mine = { lastOrderAt: at(NOW),
          interaction: { at: at(NOW), kind: "sign-in" } };
        const w = await closedIn(win, async (x) => saveCustomer(x.stores, {
          ...await getCustomer(x.stores, INTO), ...mine, phone: "" }));
        const later = { lastOrderAt: at(SOON),
          interaction: { at: at(SOON), kind: "order" } };

        await lands(w, { ...later, phone: "401-555-0199",
          name: "Sam Changed" });
        await finish(w);

        const target = await getCustomer(w.stores, INTO);

        assert.deepEqual({ lastOrderAt: target.lastOrderAt,
          interaction: target.interaction }, later, "the later ones");
        assert.deepEqual([target.phone, target.name], ["", "Pat"],
          "no other field");
      });

      await t.test("`lastOrderAt` and `interaction` kept when the target's"
        + ` is later, ${win.name}`, async () => {
        const mine = { lastOrderAt: at(after(HOUR)),
          interaction: { at: at(after(HOUR)), kind: "sign-in" } };
        const w = await closedIn(win, async (x) => saveCustomer(x.stores, {
          ...await getCustomer(x.stores, INTO), ...mine }));

        await lands(w, { lastOrderAt: at(SOON),
          interaction: { at: at(SOON), kind: "order" } });
        await finish(w);

        const target = await getCustomer(w.stores, INTO);

        assert.deepEqual({ lastOrderAt: target.lastOrderAt,
          interaction: target.interaction }, mine);
      });

      await t.test(`a confirm link for the source, ${win.name}`, async () => {
        let token;
        const w = await closedIn(win, async (x) => {
          await subscribed(x, { from: false, into: false });
          token = await confirmLink(x);
        });
        const before = customersNow(w);
        const r = await ask(w, news, `/api/news/confirm?token=${token}`,
          { method: "GET" });

        assert.deepEqual([r.status, r.location],
          [303, `${ENV.URL}/news/?news=expired`], "today's expired answer");
        assert.equal(customersNow(w), before, "nothing written");
        await finish(w);
        assert.equal(await marketingOf(w, INTO), false, "no one subscribed");
      });

      await t.test("an order's Farm News box, the source's address typed,"
        + ` ${win.name}`, async () => {
        const w = await closedIn(win, (x) => subscribed(x, { from: false,
          into: false }));
        const r = await ask(w, orders, "/api/orders", { body: guestOrder() });

        assert.equal(r.status, 200, JSON.stringify(r.body));
        await finish(w);
        assert.equal(await marketingOf(w, INTO), false, "no one subscribed");
        assert.equal(await getCustomer(w.stores, FROM), null,
          "and no record at the source");
      });
    }

    // The farm's command is `audience remove`, refused at the closed
    // source with the busy words. `audience sync` in the window skips
    // the source's record and its contact. An opted-out source has the
    // target opted out when the job ends, by `drop-record` and the
    // `resend` step, with no sync run, and the next sync changes
    // nothing.
    for (const win of WINDOWS.filter((x) => (x.mode === "throw"
      && STEPS.indexOf(x.step) < STEPS.indexOf("resend"))
      || (x.mode === "lose" && x.step === "copy"))) {
      await t.test(`the farm's command, ${win.name}`, async () => {
        const w = await world();
        const audience = resendFake([{ email: FROM, unsubscribed: true },
          { email: INTO, unsubscribed: false }]);
        const sync = (now) => syncAudience(w.stores, { env: AUDIENCE_ENV,
          fetchImpl: audience.fetchImpl, now, pace: 0 });
        const writes = () => audience.calls.filter((c) => c.method
          !== "GET");
        const fromContact = audience.contacts[0].id;

        await subscribed(w);
        await merge(w, { stores: win.mode === "throw"
          ? cutAt(w.stores, PATH, win.step, "throw")
          : lostAt(w.stores, (_m, key, value) => key === PATH
            && Boolean(value?.steps?.[win.step]?.doneAt)),
        env: AUDIENCE_ENV, fetchImpl: audience.fetchImpl })
          .catch(() => null);
        assert.ok(live(await jobOf(w)), "set up: a window");

        const source = JSON.stringify(await getCustomer(w.stores, FROM));
        const made = writes().length;

        await sync(SOON);
        assert.equal(JSON.stringify(await getCustomer(w.stores, FROM)),
          source, "the sync skips the source's record");
        assert.deepEqual(writes().slice(made).filter((c) => [
          encodeURIComponent(FROM), fromContact].some((id) =>
          c.pathname.endsWith(`/contacts/${id}`))), [],
        "and writes nothing for its contact");

        const before = customersNow(w);

        heldWords(await thrown(() => removeImported(w.stores, FROM,
          { by: BY, now: SOON })), win,
        "`audience remove` refused in the words for the window");
        assert.equal(customersNow(w), before, "nothing written");
        await lapse(w, DEAD);
        await merge(w, { env: AUDIENCE_ENV, fetchImpl: audience.fetchImpl })
          .catch(() => null);
        assert.ok(ended(await jobOf(w)), "set up: the merge ended");
        assert.equal(await marketingOf(w, INTO), false,
          "the target opted out when the job ends, no sync run");

        const target = JSON.stringify(await getCustomer(w.stores, INTO));
        const synced = writes().length;

        await sync(after(HOUR));
        assert.equal(JSON.stringify(await getCustomer(w.stores, INTO)),
          target, "the next sync changes the target's record not at all");
        assert.deepEqual(writes().slice(synced), [],
          "nor any contact");
      });
    }

    await t.test("an opt-out made before the job began is not carried, as"
      + " today", async () => {
      const w = await world();

      await subscribed(w);
      await optOut(w.stores, FROM, { source: "unsubscribe" }, NOW);
      await merge(w);
      assert.ok(ended(await jobOf(w)), "set up: the merge ended");
      assert.equal(await marketingOf(w, INTO), true);
    });

    await t.test("a merge brings no subscription to the target",
      async () => {
        const w = await world();

        await subscribed(w, { into: false });
        await merge(w);
        assert.ok(ended(await jobOf(w)), "set up: the merge ended");
        assert.equal(await marketingOf(w, INTO), false);
      });

    for (const step of ["resend", "square"]) {
      await t.test(`Resend's \`contact.deleted\` for the source once the`
        + ` \`resend\` step has started, cut at \`${step}\``,
      { todo: MISSING("contact-deleted") }, async () => {
        const event = recordedEvent("contact-deleted", FROM);
        const w = await closedIn({ step, mode: "throw", name: step },
          subscribed);

        await applyEvent(w.stores, event, { env: RESEND_ENV(event),
          now: SOON });
        await finish(w);
        assert.equal(await marketingOf(w, INTO), true, "changes nothing");
      });
    }

    await t.test("the `resend` step sets an existing target contact"
      + " unsubscribed when the source's is", async () => {
      const w = await world();
      const audience = resendFake([{ email: FROM, unsubscribed: true },
        { email: INTO, unsubscribed: false }]);

      await subscribed(w, { from: false });
      await merge(w, { env: AUDIENCE_ENV, fetchImpl: audience.fetchImpl });
      assert.ok(ended(await jobOf(w)), "set up: the merge ended");

      const target = audience.contacts.find((c) => c.email === INTO);

      assert.ok(audience.calls.some((c) => c.method === "PATCH"
        && [encodeURIComponent(INTO), target?.id]
          .some((id) => c.pathname.endsWith(`/contacts/${id}`))
        && c.body?.unsubscribed === true),
      JSON.stringify(audience.calls.map((c) => [c.method, c.pathname])));
    });
  });

  it("26. Every writer of a customer record answers at a closed source as"
    + " the rename's criterion 35 table lists it, and a list of every"
    + " record skips the source", SLOW, async (t) => {
    listen(t);

    await t.test("the table's every row has its subtest here", () => {
      const rows = tableRows();

      assert.ok(rows, "the rename's criterion 35 table is in the doc");
      assert.deepEqual([...rows].sort(), Object.keys(ROWS).sort());
    });

    for (const [row, check] of Object.entries(ROWS)) {
      if (TODO[row]) {
        await t.test(row, { todo: TODO[row] });
        continue;
      }
      for (const win of CUTS[row] || TWO) {
        await t.test(`${row}, ${win.name}`, async () => {
          fakeSquare.forgetFake();

          const w = await world();

          w.win = win;
          w.cutShort = async () => {
            await cutShort(w, win);
            assert.ok(live(await jobOf(w)), `set up: ${win.name}`);
          };
          await check(w, win.name, win);
        });
      }
    }

    for (const win of TWO) {
      await t.test(`\`allCustomers\` skips the source, ${win.name}`,
        async () => {
          const w = await closedIn(win);
          const emails = (await allCustomers(w.stores)).map((c) => c.email);

          assert.deepEqual([emails.includes(FROM), emails.includes(INTO)],
            [false, true]);
        });
    }
  });
});
