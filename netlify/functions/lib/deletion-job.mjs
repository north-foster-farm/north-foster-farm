// An account's deletion on the job base (#1044 phase 6;
// docs/resumable-jobs.md, "Account deletion and its gift cards"):
// `deletion`, keyed on the address's hash, from the account page, the
// farm's `customers forget --apply` and the jobs. Its steps: the moves
// into or out of the address landed first, then the order
// lib/forget.mjs kept: the Square profiles, the grants owed landed,
// the ledger closed and settled, its gift card money put on new cards
// and their codes emailed, then the scrubs and the last removals, the
// closed ledger the very last. Every list a step acts on is read once
// `land` has run, by that step or `land`. An open order found after
// the cards are made takes the drop branch: the cards go in the email
// that keeps the account, and the ledger opens again.
//
// From the first step's start until the job ends, the address is
// closed (lib/closed-address.mjs): nothing new is made there.

import { randomBytes } from "node:crypto";

import {
  addressHash, endAddressed, isTombstone, listAddressed, listLatest, liveAt,
  tombstoneOf,
} from "./address-key.mjs";
import { deleteAuth, deleteStaleIndex, authRecordsFor } from
  "./auth-records.mjs";
import { normalizeEmail } from "./auth.mjs";
import {
  CREDIT, GIFT_CARD, closeLedger, createClosedMark, dropClosing,
  endClosedLedger, getLedger, reopenLedger, seedLedger, unsettledHolds, worth,
} from "./credit.mjs";
import {
  blocker, emailedPasses, planOf, rateKeys, scrubForDeletion,
  squareProfiles,
} from "./forget.mjs";
import { finishOwedFor, settleClosed } from "./giftcard-claims.mjs";
import { sendBalance, sendDeleted, sendKept } from "./giftcard-emails.mjs";
import {
  codeFor, codeSecretSet, getCard, hashCode, issueCard, reissueCode,
  setCardCode,
} from "./giftcard-records.mjs";
import {
  keyOf, landMoves, landSaved, numbersFor, pieces,
} from "./giftcard-reissue.mjs";
import { goneCards, scrubFor } from "./giftcard-scrub.mjs";
import {
  audit, auditLog, namingKeys, refOf, scrubbed,
} from "./group-log.mjs";
import { GROUPS, getGroupRecord, groupKey } from "./groups.mjs";
import { whileLanding } from "./closed-address.mjs";
import { alert } from "./health.mjs";
import {
  ClaimLost, End, Park, Refuse, defineJob, runJob,
} from "./job-base.mjs";
import { SWAPS } from "./job-fence.mjs";
import { log } from "./log.mjs";
import { maskEmail, maskIn } from "./mask.mjs";
import { freeParty, liveMoves, takeParty } from "./move-party.mjs";
import * as newsApi from "./news.mjs";
import { endPass } from "./passes.mjs";
import {
  birthOf, deleteCheckout, dropDangling, endCustomer, getCustomer,
  getOrder, listCheckouts, memberIdKey, ordersFor,
} from "./records.mjs";
import * as squareApi from "./square.mjs";

const emailOf = (ctx) => normalizeEmail(ctx.input.email);

// An address masked as two parts, as a record may hold it (Masking).
const shownOf = (email) => maskEmail(email).split("@");

// The address a record's key stands for, off the customer record, then
// off the closed ledger, the last record the deletion removes. -> the
// address, or null when neither stands.
const addressAt = async (stores, key) => {
  const customer = await liveAt(stores.customers, `customer/${key}`);

  if (customer && customer.email) return normalizeEmail(customer.email);

  const ledger = await liveAt(stores.customers, `credit/${key}`);

  return ledger && ledger.email ? normalizeEmail(ledger.email) : null;
};

// The moves `start` saw out of the address, as { job, createdAt }. A
// record from before `moves` was saved counts every rename or merge
// keyed on the address.
const movesOut = (record) => (record.state?.moves
  ? record.state.moves.filter((m) => m.role === "from")
  : ["rename", "merge"].map((job) => ({ job })));

// A move that took the account away from the address: one `start` saw
// keyed on it, finished, with the account standing at its target and
// none left here. -> { job, target, to }, `target` the target's key and
// `to` its address, or null
const takenAway = async (stores, record) => {
  if (await liveAt(stores.customers, `customer/${record.key}`)) return null;

  for (const { job: name, createdAt } of movesOut(record)) {
    const move = await stores.jobs.get(`job/${name}/${record.key}`)
      .catch(() => null);

    if (createdAt && move?.createdAt !== createdAt) continue;

    const end = move?.end;
    const finished = end && (end.status === "done"
      || (end.status === "ended" && end.reason === "finished"));
    const target = move?.subject?.to ?? move?.subject?.into;
    const there = finished && target
      ? await liveAt(stores.customers, `customer/${target}`) : null;

    if (there?.email) {
      return { job: name, target, to: normalizeEmail(there.email) };
    }
  }

  return null;
};

// The deletion a rename's old address follows to, when the account
// stands at the new address under `target`: a new record keyed on it,
// with the same `by`, its `start` read afresh (criterion 29). One
// already there carries on. -> the new address masked as two parts, or
// null when no account stands there
// With the report of the new address as planned before it runs, for the
// farm's command. -> the end's detail: { to, plan }, `to` the new address
// masked as two parts, or {} when no account stands there
const follow = async (stores, record, target, followed, opts) => {
  const to = await addressAt(stores, target);

  if (!to) return {};

  const { report } = await planOf(stores, to, true);

  await runJob(stores, DELETION, { email: to, by: record.terms.by,
    followed }, { runner: "jobs", ...opts });
  // A run whose first write failed began nothing: the follow tries again.
  if (!await stores.jobs.get(`job/deletion/${target}`).catch(() => null)) {
    throw new Error("The deletion of the address the account moved to " +
      "did not begin. Nothing changed. The jobs try again.");
  }

  return { to: shownOf(to), plan: report };
};

const recall = async (stores, record) => {
  if (record.steps["drop-ledger"]?.startedAt) {
    // A delete that threw left this record's closed ledger standing:
    // the step runs again, so the deletion is never begun afresh and
    // what the window kept stays kept.
    const left = await stores.customers.get(`credit/${record.key}`)
      .catch(() => null);

    if (left?.email && left.closing === record.createdAt) {
      return { email: left.email, by: record.terms.by };
    }

    // The ledger's delete landed with its answer lost: whatever stands
    // at the address now was made after the job (criterion 25). Its
    // lock goes first, as `drop-ledger` would have let it go.
    await freeParty(stores, record);

    return { end: "finished" };
  }

  const email = await addressAt(stores, record.key);

  if (email) return { email, by: record.terms.by };

  return away(record);
};

// A record whose address no record holds now (criterion 29). One
// whose `land` found the account renamed away (`follows`), or was cut
// inside `land`, runs on with `email` null: `follow` goes to the new
// address, or `land` decides from the moves `start` saved. Any other
// has nothing to recall.
const away = (record) => {
  const { state, steps } = record;
  const inLand = state && !steps.land?.doneAt;

  return state?.follows || inLand
    ? { email: null, key: record.key, by: record.terms.by } : null;
};

// What every alert of the job names: the address, masked, where a
// record still holds it (criterion 26). Where none does and a move
// `start` saw went out of the address, the address as `start` masked
// it (`shown`), and where a merge took the account away, its target's
// masked off the customer record there (criterion 29's `merged-away`).
// An address no record held at `start` is named by its key alone.
const facts = async (stores, record) => {
  const email = await addressAt(stores, record.key);

  if (email) return { address: maskEmail(email) };

  const out = (record.state?.moves || []).some((m) => m.role === "from");
  const shown = out ? record.state.shown : null;
  const merge = await stores.jobs.get(`job/merge/${record.key}`)
    .catch(() => null);
  const into = merge?.end && merge.subject?.into
    ? await liveAt(stores.customers, `customer/${merge.subject.into}`)
      .catch(() => null) : null;

  return {
    address: shown ? shown.join("@") : null,
    ...(into?.email ? { target: maskEmail(into.email) } : {}),
  };
};

// What `drop-record` and `groups` check against (criterion 30): the
// customer record's own `createdAt`, its birth (lib/records.mjs
// birthOf, for a record saved with no `createdAt`) and its member id,
// or null each.
const bornOf = (customer) => ({ customerAt: customer?.createdAt ?? null,
  born: customer ? birthOf(customer) : null,
  memberId: customer?.memberId ?? null });

// Whether `customer` is the record `start` saw.
const seenAtStart = (state, customer) => (state.born
  ? birthOf(customer) === state.born
  : !state.customerAt || customer.createdAt === state.customerAt);

// The tombstones' `by` (base property 38): the job's name.
const BY = "deletion";

// The orders the account's own records name, by id.
const orderIds = async (stores, email) =>
  (await ordersFor(stores, email)).map((o) => o.id);

// Whether the address needs the codes' secret: gift card money, or
// cards made, on its own ledger, unless a live move is taking it away
// (`away`), or on a ledger frozen toward it (criterion 5).
const needsCards = async (stores, email, { away = false } = {}) => {
  const ledger = await getLedger(stores, email);
  const own = !away && (worth(ledger.entries, GIFT_CARD) > 0
    || Boolean(ledger.reissued));

  return own || (await listLatest(stores.customers, "credit"))
    .some(({ value }) => value && value.movingTo === email);
};

// The secret the cards need, checked against what the address holds:
// without it the job parks `no-secret` where the need shows.
const secretFor = async (ctx, opts) => {
  if (codeSecretSet(ctx.env)) return;
  if (await needsCards(ctx.stores, emailOf(ctx), opts)) {
    throw new Park("no-secret");
  }
};

// Today's waits, read only, then the secret for the money the job can
// see: without it the job parks before anything is written. It fixes
// only the address, `by` and these first answers: every list is read
// once `land` has run.
const start = async (ctx) => {
  const { stores } = ctx;
  const email = emailOf(ctx);
  const wait = await blocker(stores, email, await ordersFor(stores, email));

  if (wait) throw new Refuse(wait);

  const { followMarker, followRun } = ctx.record.terms;
  const followed = followMarker
    ? { marker: followMarker, run: followRun } : null;

  if (followed) {
    const marker = await stores.customers.get(followed.marker);

    if (marker?.run !== followed.run) throw new End("unstarted");
  }
  // The party lock on the address (the merge's criterion 27), under
  // the record. One a live move holds stays the move's: `land` lands
  // that move, then takes it.
  await takeParty(stores, ctx.record, [[email, "from"]],
    { clock: ctx.clock });

  const hash = addressHash(email);
  const moves = await liveMoves(stores, email);

  await secretFor(ctx, { away: moves.some((r) => r.key === hash) });
  if (followed) await followedStart(stores, followed);

  // Each live move at the address, keys hashed, and the address masked,
  // so a rerun cut inside `land` after a move took the account decides
  // from them (criterion 29). With the lock no move joins after this.
  return { out: {
    moves: moves.map((r) => ({ job: r.name, key: r.key,
      createdAt: r.createdAt, role: r.key === hash ? "from" : "into" })),
    shown: shownOf(email), ...bornOf(await getCustomer(stores, email)),
  } };
};

// A closed ledger with no deletion record, from before the base
// (Records already written): taken on past its close, its own
// `closing` kept for the cards' keys, and `email` treated as started
// when any card it made exists, so a code that may have gone is never
// replaced unasked (criterion 19).
const adopt = async (ctx) => {
  const { stores } = ctx;
  const email = emailOf(ctx);
  const ledger = await getLedger(stores, email);

  if (!ledger.closing) return null;

  const cards = await Promise.all((ledger.reissued || [])
    .map((number) => getCard(stores, number)));

  return {
    out: { orders: await orderIds(stores, email), legacy: true,
      account: Boolean(await getCustomer(stores, email)),
      hosted: await hostedBy(stores, email) },
    done: ["square-profiles", "land", "owed", "close"],
    started: cards.some(Boolean) ? ["email"] : [],
  };
};

// 2. The Square customers named by the orders at the address once
// `land` has run, one already gone counting as done.
const squareProfilesStep = async (ctx) => {
  const { stores, env, drivers } = ctx;
  const square = drivers.square || squareApi;
  const fetchImpl = drivers.fetchImpl || globalThis.fetch;
  const orders = await ordersFor(stores, emailOf(ctx));

  for (const id of squareProfiles(orders)) {
    await square.deleteCustomer(id, { env, fetchImpl });
  }
};

// A move `land` finished that took the account away (criterion 29). A
// merge's: the account lives inside the target now, so this deletion
// parks `merged-away` at `land`, the address closed, with nothing of
// its own written or sent. A rename's: `land` is done with the new
// address's key (`follows`), and `follow` goes there. -> the state
// for a rename's, or null
const awayFrom = async (ctx) => {
  const away = await takenAway(ctx.stores, ctx.record);

  if (away?.job === "merge") throw new Park("merged-away");

  return away ? { follows: away.target } : null;
};

// The follow's create marker, `deletion-followed/<key>/<C>` (hashes
// only, kept as `forgotten/` marks are; criterion 30).
const markerOf = (record) =>
  `deletion-followed/${record.key}/${record.createdAt}`;

// A create whose refusal reads as false, a lost claim excepted.
const created = (store, key, value) => store.create(key, value)
  .catch((error) => {
    if (error instanceof ClaimLost) throw error;

    return false;
  });

// What this run does at the follow, by the marker (criterion 30): `run`,
// the marker's run, under which it starts or carries on the followed
// deletion, or `moved`, when that deletion has run. Only the run whose
// create made the marker, or whose lost answer reads back its own
// `run`, starts it. Another run's marker: the followed deletion carried
// on while its record stands, this one ended `moved` once it ended or
// has `started`, and with neither, the marker taken over by a swap on
// the etag read, since its maker was a run of this record that lost its
// claim. A lost swap reads again and chooses again.
// -> { run } or { moved: true }
const followAt = async (stores, record, target, now) => {
  const key = markerOf(record);
  const mine = { run: record.claim.run, at: now.toISOString() };

  for (let i = 0; i < SWAPS; i++) {
    const found = await stores.customers.getTagged(key);

    if (!found) {
      if (await created(stores.customers, key, mine)) return mine;
      continue;
    }

    const marker = found.value;

    if (marker.run === mine.run) return marker;

    const there = await stores.jobs.get(`job/deletion/${target}`)
      .catch(() => null);

    if (there?.terms?.followMarker === key) {
      return there.end ? { moved: true } : marker;
    }
    if (marker.started) return { moved: true };
    if (await stores.customers.swap(key, mine, found.etag)) return mine;
  }

  throw new Error("Another run kept changing this deletion's follow. " +
    "Nothing changed. The jobs try again.");
};

// A followed deletion's `start` (criterion 30): it goes on only while
// the marker holds the run it was started under, else it ends
// `unstarted`, and once its checks pass it marks the marker `started`,
// the run kept, so its own rerun passes too.
const followedStart = async (stores, followed) => {
  for (let i = 0; i < SWAPS; i++) {
    const found = await stores.customers.getTagged(followed.marker);

    if (found?.value?.run !== followed.run) throw new End("unstarted");
    if (found.value.started || await stores.customers.swap(followed.marker,
      { ...found.value, started: true }, found.etag)) return;
  }

  throw new Error("Another run kept changing this deletion's follow. " +
    "Nothing changed. The jobs try again.");
};

// 1b. After a rename took the account away: the deletion of the new
// address started, and this one ended `moved`, sending nothing. The
// new address, masked as two parts, goes with the end (`to`).
const followStep = async (ctx) => {
  const { stores, record, state, now, by, env, mail, drivers } = ctx;
  const at = await followAt(stores, record, state.follows, now);

  throw new End("moved", at.moved ? {} : await follow(stores, record,
    state.follows, { marker: markerOf(record), run: at.run },
    { by, env, mail, now: () => now, drivers }));
};

// A rerun cut inside `land` with the account gone from the address
// (`email` null): the moves `start` saved landed through their own
// jobs, then decided as `land` decides. With none that took the account
// away, it went by other means, and the deletion ends with nothing
// done. -> the state for a rename's
const landAway = async (ctx) => {
  const { stores, now, by, env, mail, drivers, record, state } = ctx;

  await whileLanding(`job/deletion/${record.key}`,
    () => landSaved(stores, state.moves || [], { now, by, env, mail,
      drivers }));

  const gone = await awayFrom(ctx);

  if (!gone) throw new End("finished");

  return { out: gone };
};

// 1. Every move into or out of the address finished, through its own
// job (phases 3 and 4), with this deletion's drivers and under its
// landing (lib/closed-address.mjs whileLanding), so every check deep
// in the move's code passes over this deletion. A move its `recall`
// ends is ended, which lets go of its lock. Done only when no move at
// the address is live and this deletion holds the address's lock:
// until then it throws and resumes, and no later step runs. A move
// landed here takes orders, money and hosts away or brings them, so
// the secret is checked again for the money as it stands, and the
// orders, the account and the groups the address hosts are read here,
// before any scrub (criteria 5, 22, 23 and 29).
const land = async (ctx) => {
  const { stores, now, by, env, mail, drivers, record } = ctx;

  if (!ctx.input.email) return landAway(ctx);

  const email = emailOf(ctx);

  await whileLanding(`job/deletion/${record.key}`,
    () => landMoves(stores, email, { now, by, env, mail, drivers }));
  if (await takeParty(stores, record, [[email, "from"]],
    { clock: ctx.clock })) {
    throw new Error(`A move of ${maskEmail(email)} still holds its ` +
      "address. Nothing changed. Try again in a minute.");
  }

  const away = await awayFrom(ctx);

  if (away) return { out: away };
  await secretFor(ctx);

  // A move landed here may have brought the record in: what it is now
  // is what `drop-record` ends.
  const customer = await getCustomer(stores, email);

  return { out: { orders: await orderIds(stores, email),
    account: Boolean(customer), ...bornOf(customer),
    hosted: await hostedBy(stores, email) } };
};

// 3. Grants owed to the account made.
const owed = async (ctx) => {
  await finishOwedFor(ctx.stores, emailOf(ctx), { now: ctx.now });
};

// 4. The ledger closed with this record's `createdAt`, the tag
// `release` reads and the time the cards' keys are made from. One
// closed under another `closing` is a close from before the base: it
// stays closed, its own `closing` kept.
const close = async (ctx) => {
  const { stores, record } = ctx;
  const email = emailOf(ctx);
  const ledger = await getLedger(stores, email);

  if (ledger.closing && ledger.closing !== record.createdAt) {
    return { out: { legacy: true } };
  }
  await closeLedger(stores, email, { now: new Date(record.createdAt) });

  return {};
};

// 5. Claims settled against the closed ledger. A hold for an order not
// yet recorded refuses, and `release` opens the ledger again.
const settle = async (ctx) => {
  const { stores, now } = ctx;
  const email = emailOf(ctx);

  await settleClosed(stores, email, { now });

  const ledger = await getLedger(stores, email);
  const pending = await unsettledHolds(stores, ledger);

  if (pending.length) throw new Refuse("order", { orders: pending });

  return { out: { amount: worth(ledger.entries, GIFT_CARD),
    credit: worth(ledger.entries, CREDIT) } };
};

// 6. The ledger's seed for the cards' codes, made once.
const seed = async (ctx) => {
  const { stores, state } = ctx;
  const email = emailOf(ctx);
  const ledger = await getLedger(stores, email);

  if (state.amount > 0 && !ledger.codeSeed) {
    await seedLedger(stores, email, randomBytes(32).toString("hex"));
  }
};

// The cards' pieces, each with its key and its code from the seed and
// the secret, the same on every run.
const partsOf = (ledger, amount, env) => {
  const key = keyOf(ledger);

  return pieces(amount).map((piece, i) => ({
    piece, key: `${key}-${i + 1}`, label: `${i + 1}`,
    code: () => codeFor(ledger.codeSeed, `${i + 1}`, { env }),
  }));
};

const closedAt = (ledger, ctx) => (ledger.closing
  ? new Date(ledger.closing) : ctx.now);

// 7. The cards' numbers held under their keys and put on the ledger
// (`reissued`) before any card is written.
const numbers = async (ctx) => {
  const { stores, state, env } = ctx;

  if (!(state.amount > 0)) return {};

  const ledger = await getLedger(stores, emailOf(ctx));
  const parts = partsOf(ledger, state.amount, env);
  const held = await numbersFor(stores, ledger, parts.map((p) => p.key),
    closedAt(ledger, ctx));

  return { out: { cards: held } };
};

// 8. Each card made or found by its key. A card found whose code no
// longer matches is left as it is: only `email` sets it right.
const cards = async (ctx) => {
  const { stores, state, env, by } = ctx;

  if (!(state.amount > 0)) return {};

  const ledger = await getLedger(stores, emailOf(ctx));
  const at = closedAt(ledger, ctx);

  for (const [i, part] of partsOf(ledger, state.amount, env).entries()) {
    await issueCard(stores, {
      amount: part.piece, origin: "reissue", now: at, key: part.key,
      actor: by, code: part.code(), number: state.cards[i],
    });
  }

  return {};
};

// 9. A wait found now, while `email` has not started, takes the drop
// branch, logged as the jobs logged it before the base.
const recheck = async (ctx) => {
  const { stores, record, by } = ctx;
  const email = emailOf(ctx);

  if (record.steps.email?.startedAt) return {};

  const wait = await blocker(stores, email, await ordersFor(stores, email));

  if (!wait) return {};
  log.info({
    event: "credit.closed_refused", by, record: maskEmail(email), wait,
  });

  return { out: { outcome: "drop", wait } };
};

// The cards with the codes this run sends. One whose code no longer
// matches its seed's: set from it while no email can have gone; with
// one that may have, the job parks, and passed, it gets a new code.
const codesToSend = async (ctx) => {
  const { stores, state, env, again, passed, now } = ctx;
  const ledger = await getLedger(stores, emailOf(ctx));
  const parts = partsOf(ledger, state.amount, env);
  const found = await Promise.all(state.cards
    .map((number) => getCard(stores, number)));
  const wrong = parts.filter((part, i) => found[i].codeHash
    !== hashCode(part.code()));

  if (wrong.length && again && !passed) throw new Park("secret-changed");

  const made = [];

  for (const [i, part] of parts.entries()) {
    const number = state.cards[i];
    const code = part.code();

    if (!wrong.includes(part)) {
      made.push({ card: found[i], code });
    } else if (again) {
      made.push(await reissueCode(stores, number, { now }));
    } else {
      made.push({ card: await setCardCode(stores, number, code, { now }),
        code });
    }
  }

  return made;
};

// An email's `Idempotency-Key` for the deletion's step: its key, `C`
// and the step (criterion 30), which Resend holds for a day.
const stepKey = (record, step) =>
  `deletion-${record.key}-${record.createdAt}-${step}`;

const nameAt = async (stores, email) =>
  (await getCustomer(stores, email))?.name || "";

// 10. The codes in one email. With no cards, the confirming email for
// a customer's deletion a later run finishes, or nothing.
const email = async (ctx) => {
  const { stores, state, env, mail, now, by, record, resumed } = ctx;
  const to = emailOf(ctx);
  const name = await nameAt(stores, to);

  if (!(state.amount > 0)) {
    if (record.terms.by === "customer" && resumed && state.account) {
      await sendDeleted({ to, name, env, mail,
        key: `account-deleted-${record.key}-${record.createdAt}` });
    }

    return {};
  }

  const made = await codesToSend(ctx);

  if (made.every(({ card }) => card.emails?.reissued)) return {};
  await sendBalance(stores, made, { to, name, credit: state.credit, env,
    mail, now, key: stepKey(record, "email") });
  log.info({
    event: "giftcard.reissue", by, cards: state.cards, amount: state.amount,
    record: maskEmail(to),
  });

  return {};
};

// An order placed once the job began (`C`) is not the account's to
// scrub: another buyer's naming the address for a card it bought
// (criterion 23), or a new account's at the address (criterion 30).
const madeSince = (order, since) => order.submittedAt > since;

// 11. The scrubs of forgetCustomer, in its order. The orders' own
// `checkout/` records of the address go with them, so an approval
// left behind is never captured.
const ordersStep = async (ctx) => {
  const { stores, state, now, record } = ctx;
  const address = emailOf(ctx);

  for (const id of state.orders || []) {
    const order = await getOrder(stores, id);

    if (order && !madeSince(order, record.createdAt)) {
      await scrubForDeletion(stores, order, address, now,
        await goneCards(stores, order));
    }
  }
  for (const checkout of await listCheckouts(stores)) {
    if (normalizeEmail(checkout.order?.customer?.email) === address) {
      await deleteCheckout(stores, checkout.key, checkout.paypalOrderId);
    }
  }
  // An entry a stale move left after a scrub names an order that no
  // longer names the address (criterion 30): it goes too.
  await dropDangling(stores, address);
};

// A help message written once the job began is kept, as any new one
// is (criterion 23).
const messages = async (ctx) => {
  const { stores, record } = ctx;
  const address = emailOf(ctx);

  for (const { key } of await listAddressed(stores.customers, "support",
    address)) {
    const message = await stores.customers.get(key);

    if (!(message?.at > record.createdAt)) {
      await stores.customers.delete(key);
    }
  }
  for (const { key } of await stores.customers.list("messages/")) {
    const m = await stores.customers.get(key);

    if (m && normalizeEmail(m.email) === address
      && !(m.at > record.createdAt)) {
      await stores.customers.delete(key);
    }
  }
};

// Its sessions and links, from its index alone, and its rate records.
const auth = async (ctx) => {
  const { stores } = ctx;
  const address = emailOf(ctx);
  const stale = [];
  const found = await authRecordsFor(stores, address, {
    stale: (key) => stale.push(key),
  });

  let count = found.length;

  for (const { key } of found) await deleteAuth(stores, key);
  for (const key of rateKeys(address)) {
    if (await stores.auth.get(key)) {
      await deleteAuth(stores, key);
      count += 1;
    }
  }
  await deleteStaleIndex(stores, stale);

  return { out: { authRecords: count } };
};

// Its minimum passes lose the address, one still open revoked.
const passes = async (ctx) => {
  const { stores, now } = ctx;
  const address = emailOf(ctx);

  for (const pass of await emailedPasses(stores)) {
    if (normalizeEmail(pass.email) === address) {
      await endPass(stores, pass.code, { revoke: true, now });
    }
  }
};

// A buying group's join and audit logs keep each act and lose the
// address.
const groupLogs = async (ctx) => {
  const { stores } = ctx;
  const address = emailOf(ctx);

  for (const key of await namingKeys(stores, address)) {
    const record = await stores.orders.get(key);

    if (record) await stores.orders.set(key, scrubbed(record, address));
  }
};

// The keys of the groups whose host is the address.
const hostedBy = async (stores, address) => {
  const keys = [];

  for (const group of GROUPS) {
    const record = await getGroupRecord(stores, group.key);

    if (record?.host && normalizeEmail(record.host) === address) {
      keys.push(group.key);
    }
  }

  return keys;
};

// A write whose answer is lost counts as made once `landed()` reads it
// back, so the step goes on.
const settled = async (write, landed) => {
  try {
    await write();
  } catch (error) {
    if (!await landed()) throw error;
  }
};

// The group's host cleared and its cause told in one write, so the
// alert goes once (criterion 28): a rerun finds the cause told and
// sends nothing. A host set since `C` is a new account's, and stays
// (criterion 30). Then the `host.set` line, unless a run wrote it, by
// `create` under a key from `C`, so a stale run's makes no second.
const clearHost = async (ctx, key) => {
  const { stores, env, mail, now, record } = ctx;
  const address = emailOf(ctx);
  const group = await getGroupRecord(stores, key);

  if (group?.host && normalizeEmail(group.host) === address
    && !(group.hostSetAt > record.createdAt)) {
    const at = now.toISOString();

    await settled(() => stores.orders.set(groupKey(key), {
      ...group, host: null, hostSetAt: at, noHostTold: at,
    }), async () => {
      const back = await getGroupRecord(stores, key);

      return back?.host === null && back.noHostTold === at;
    });
    await alert(stores, "job.deletion.host-cleared", {
      job: "deletion", key: record.key, group: key,
      address: maskEmail(address),
    }, { env, mail, now, dedupe: false, ref: key });
  }

  const lines = await auditLog(stores, key);
  const told = lines.some((e) => e.action === "host.set"
    && e.refs?.["before.host"] === refOf(address)
    && e.at >= record.createdAt);

  if (!told) {
    await audit(stores, { group: key, by: { role: "farm" },
      action: "host.set", target: null, before: { host: address },
      after: { host: null }, now, once: { at: record.createdAt,
        seed: `deletion:${record.key}:host.set` } });
  }
};

// An entry of a round's list without the address and its name, its
// amounts kept for the books.
const withoutAddress = (list, address) => (list || []).map((entry) => {
  if (normalizeEmail(entry?.email) !== address) return entry;

  const rest = { ...entry };

  delete rest.email;
  delete rest.name;

  return rest;
});

const names = (list, address) => (list || [])
  .some((entry) => normalizeEmail(entry?.email) === address);

// Every round record of every group without the address.
const emptyRounds = async (stores, address) => {
  for (const group of GROUPS) {
    for (const { key } of await stores.orders.list(`round/${group.key}/`)) {
      const round = await stores.orders.get(key);

      if (!round || !(names(round.members, address)
        || names(round.settled?.shares, address))) continue;
      await stores.orders.set(key, {
        ...round, members: withoutAddress(round.members, address),
        ...(round.settled ? { settled: { ...round.settled,
          shares: withoutAddress(round.settled.shares, address) } } : {}),
      });
    }
  }
};

// Each record of `store` under `prefix` that `names`, deleted, past
// `fence` when given.
const dropNaming = async (store, prefix, names, fence) => {
  for (const { key } of await store.list(prefix)) {
    const value = await store.get(key);

    if (value && names(value)) {
      await fence?.();
      await store.delete(key);
    }
  }
};

// The account's `member-square/<memberId>` entry (jobs store), only
// under the member id `start` saved. A record from before it was saved
// drops each entry naming the address.
const dropMemberSquare = async (ctx, address) => {
  const { stores, state, fence } = ctx;
  const names = (entry) => normalizeEmail(entry.email) === address;

  if (state.memberId === undefined) {
    await dropNaming(stores.jobs, "member-square/", names, fence);

    return;
  }
  if (!state.memberId) return;

  const key = `member-square/${state.memberId}`;
  const entry = await stores.jobs.get(key);

  if (entry && names(entry)) {
    await fence?.();
    await stores.jobs.delete(key);
  }
};

// 11b. The address off every group record and round, the jobs' Square
// reference queue and the empty-ledger move marks (criterion 28),
// before `drop-ledger`, so a rerun still recalls the address.
const groups = async (ctx) => {
  const { stores, state } = ctx;
  const address = emailOf(ctx);

  for (const key of state.hosted || []) await clearHost(ctx, key);
  await emptyRounds(stores, address);
  await dropMemberSquare(ctx, address);
  await dropNaming(stores.customers, "credit-moved/", (mark) =>
    normalizeEmail(mark.to) === address
    && !(mark.at > ctx.record.createdAt));
};

// 12. The cards naming the address lose it: one it bought and not yet
// sent goes anonymous at once.
const cardScrub = async (ctx) => {
  const { stores, state, now, record } = ctx;

  await scrubFor(stores, emailOf(ctx), {
    now, orders: new Set(state.orders || []), since: record.createdAt,
  });
};

// 13. The Resend contact, outside: one not reached is marked for the
// jobs to remove later.
const resend = async (ctx) => {
  const { stores, env, now, drivers } = ctx;
  const address = emailOf(ctx);
  const news = drivers.news || newsApi;
  const fetchImpl = drivers.fetchImpl || globalThis.fetch;

  try {
    const said = await news.removeContact(address, {
      env, fetchImpl, apply: true,
    });

    return { out: { resend: maskIn(String(said), address) } };
  } catch (error) {
    await stores.customers.set(newsApi.forgottenKey(address), {
      at: now.toISOString(),
    });

    return { out: { resend: maskIn(`not reached: ${error.message}`,
      address) } };
  }
};

// The cart, then the customer record and its member code's index,
// each ended by a swap to a tombstone, never deleted (criterion 30):
// only the record `start` saw, by its `createdAt`. A miss stops the
// step with nothing changed.
const dropRecord = async (ctx) => {
  const { stores, state, now } = ctx;
  const address = emailOf(ctx);

  await endAddressed(stores.customers, "cart", address, { by: BY, now });
  if (!await endCustomer(stores, address, { by: BY, now,
    still: (customer) => seenAtStart(state, customer) })) {
    throw new Error("The account's record changed while its deletion " +
      "ended it. Nothing changed. The jobs try again.");
  }
  // A rerun after the record's end landed with its answer lost finds
  // its tombstone: the member code's index is ended under the id
  // `start` saved.
  if (state.memberId) {
    const index = await stores.customers.getTagged(
      memberIdKey(state.memberId));

    if (index && !isTombstone(index.value)
      && normalizeEmail(index.value.email) === address) {
      await stores.customers.swap(memberIdKey(state.memberId),
        tombstoneOf(BY, now), index.etag);
    }
  }
};

// The address marked closed before the ledger goes, so a grant still
// in flight cannot make it a new one: by `create`, holding `C`, only
// while the ledger, read just before, is still closed with it
// (criterion 30). A ledger closed before the base holds its own.
const closedMark = async (ctx) => {
  const { stores, record, state, now } = ctx;
  const email = emailOf(ctx);
  const { closing } = await getLedger(stores, email);

  if (!closing || (!state.legacy && closing !== record.createdAt)) return;
  await createClosedMark(stores, email, { now, closing });
};

// The last removal, its start written first: a delete whose answer was
// lost ends the job `finished` (criterion 25).
const dropLedger = async (ctx) => {
  const { stores, state, by, record, now } = ctx;
  const address = emailOf(ctx);
  const closing = state.legacy
    ? (await getLedger(stores, address)).closing : record.createdAt;

  // A swap whose answer was lost counts once its tombstone reads back.
  await settled(async () => {
    if (!await endClosedLedger(stores, address, closing, { by: BY, now })) {
      throw new Error("The account's ledger changed while its deletion " +
        "ended it. Nothing changed. The jobs try again.");
    }
  }, async () => isTombstone((await stores.customers.getTagged(
    `credit/${record.key}`))?.value));
  await freeParty(stores, record);
  log.info({
    event: "customer.forgotten", outcome: "forgotten", by,
    record: maskEmail(address), orders: (state.orders || []).length,
    resend: state.resend ?? null,
  });
};

// The drop branch: the cards the money went on, sent with the account
// kept, then the ledger in use again with its store credit.
const keptEmail = async (ctx) => {
  const { stores, state, env, mail, record } = ctx;
  const to = emailOf(ctx);

  if (!(state.amount > 0)) return {};

  const made = await codesToSend(ctx);

  await sendKept(made, { to, name: await nameAt(stores, to), env, mail,
    wait: state.wait, key: stepKey(record, "kept-email") });

  return {};
};

const reopen = async (ctx) => {
  const { stores, state, now, by, record } = ctx;
  const address = emailOf(ctx);
  const dropped = await dropClosing(stores, address, { now });

  await freeParty(stores, record);

  if (dropped) {
    log.info({
      event: "credit.closing_dropped", by, record: maskEmail(address),
      cards: state.cards || [],
      before: { giftcard: state.amount ?? 0, credit: state.credit ?? 0 },
      after: { giftcard: worth(dropped.entries, GIFT_CARD),
        credit: worth(dropped.entries, CREDIT) },
    });
  }
};

// `land` writes its start first: a move it lands may take the account
// away, and a park there shows it begun.
const LAND = { name: "land", outside: true, run: land };

const FIRST = [
  LAND,
  { name: "square-profiles", outside: true, run: squareProfilesStep },
  { name: "owed", run: owed },
  { name: "close", run: close },
  { name: "settle", run: settle },
  { name: "seed", run: seed },
  { name: "numbers", money: true, run: numbers },
  { name: "cards", money: true, run: cards },
  { name: "recheck", run: recheck },
];

const DELETE = [
  { name: "email", outside: true, run: email },
  { name: "orders", run: ordersStep },
  { name: "messages", run: messages },
  { name: "auth", run: auth },
  { name: "passes", run: passes },
  { name: "group-logs", run: groupLogs },
  { name: "groups", run: groups },
  { name: "card-scrub", run: cardScrub },
  { name: "resend", outside: true, run: resend },
  { name: "drop-record", run: dropRecord },
  { name: "closed-mark", run: closedMark },
  { name: "drop-ledger", outside: true, run: dropLedger },
];

const DROP = [
  { name: "kept-email", outside: true, run: keptEmail },
  { name: "reopen", run: reopen },
];

// On a refusal or an end before `numbers`, the ledger this record
// closed is opened again. One closed before the base never is. Its
// lock goes either way.
const release = async (ctx) => {
  const { stores, record } = ctx;
  const ledger = ctx.input.email ? await getLedger(stores, emailOf(ctx))
    : {};

  if (ledger.closing && ledger.closing === record.createdAt) {
    await reopenLedger(stores, emailOf(ctx));
  }
  await freeParty(stores, record);
};

export const DELETION = defineJob({
  name: "deletion",
  fence: true,
  // A rerun whose account went (`recall`, criterion 29) has no address,
  // only the record's key.
  key: ({ email: address, key }) => (address
    ? addressHash(normalizeEmail(address)) : key),
  // A followed deletion's carry the marker and its run (criterion 30).
  terms: ({ by, followed }) => ({ by: by === "farm" ? "farm" : "customer",
    ...(followed ? { followMarker: followed.marker,
      followRun: followed.run } : {}) }),
  // Any deletion of the address carries on the one under way, under
  // its record's own terms: the customer's retry, the farm's rerun and
  // the jobs finish the same deletion.
  matches: () => true,
  start, adopt, recall, release, facts,
  rerun: "bin/nff jobs resume deletion <key>",
  parks: ["merged-away", "no-secret", "secret-changed"],
  steps: (state) => (state?.follows
    ? [LAND, { name: "follow", outside: true, run: followStep }]
    : [...FIRST, ...(state?.outcome === "drop" ? DROP : DELETE)]),
});
