// What the farm does from the CLI: decide addresses, set pricing
// groups, close and cancel orders, settle returns, count stock. The
// same records and rules as the customer-facing functions, with the
// farm's authority. bin/nff is the thin front.

import terms from "../../../data/delivery.json" with { type: "json" };
import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import {
  addDays, today,
} from "../../../assets/scripts/order/lib/zoned.mjs";
import {
  adjust, getCounts, hiddenCounts, hiddenInStock, setCount,
} from "./stock.mjs";
import { normalizeEmail, validEmail } from "./auth.mjs";
import { authRecordsFor, deleteAuth } from "./auth-records.mjs";
import { company } from "./company.mjs";
import { DELIVERING, alert } from "./health.mjs";
import { completeInSquare } from "./complete.mjs";
import { holderOf } from "./holder.mjs";
import {
  RENAME_BUSY, closedBy, mergeBusy, refuseClosed, refuseDeleting,
} from "./closed-address.mjs";
import {
  LedgerMoving, checkFreeze, getLedger, resolveLedger, restoreCredit,
} from "./credit.mjs";
import { cardLines, cardsKept, centsIn } from "./giftcard-cart.mjs";
import { voidCard } from "./giftcards.mjs";
import { audit, noteJoin, refOf } from "./group-log.mjs";
import {
  GROUPS, groupOf, memberKeyOf,
} from "./groups.mjs";
import {
  HASHED, addressHash, listAddressed, liveAt, segmentAddress,
} from "./address-key.mjs";
import { log } from "./log.mjs";
import { devEmails, sendMail } from "./mail.mjs";
import { maskEmail, maskIn } from "./mask.mjs";
import { partyOf, runningWords } from "./move-party.mjs";
import * as newsApi from "./news.mjs";
import {
  customerEmailWithheld, notifyFarm, recordRefund, sendForOrder,
} from "./payments.mjs";
import * as paypalApi from "./paypal.mjs";
import {
  OPEN, allCustomers, allOrders, amendOrder, answerQuestion,
  creditRefunded, deleteCustomer, deleteOrder, dueOn,
  getCustomer, getOrder, keptFee,
  moveStatus, ordersFor, paidByHand, paidTotal, paymentRef,
  paymentsOf, questionOpen, refundPlan, refundedTotal, refundsOf,
  saveCustomer,
  setStatus, settledRefunds,
} from "./records.mjs";
import { balancePaid } from "./balance-spend.mjs";
import { paymentPending } from "./pay-pending.mjs";
import { mailLinks, orderUrlFor } from "./site.mjs";
import * as squareApi from "./square.mjs";
import {
  addressDecision, age, devMailTest as devMailTestMessage, farmRefundedClosed,
  missedDelivery, movedDelivery, orderCancelled, orderChanged, sessionsEnded,
} from "./templates.mjs";
import { lastInteraction, quietDue } from "./retention.mjs";
import siteTerms from "./terms.mjs";
import {
  isDeliveryDay, isScheduled, orderOccurrence,
} from "../../../assets/scripts/order/lib/dates.mjs";
import { pickupSchedule } from "./pickups.mjs";

import { forgetCustomer } from "./forget.mjs";
import {
  authCounts, refuseVenmo,
} from "./account-move.mjs";
import { runJob } from "./job-base.mjs";
import { MERGE, mergePlan, planReport } from "./merge-job.mjs";
import { RENAME, renameUnder } from "./rename-job.mjs";

export { forgetCustomer };

// Quiet accounts due their notice (#189, lib/retention.mjs), for
// `bin/nff customers quiet`. Read only: the daily jobs act on them.
// An old twin the list cleans is logged as `by` (#794).
export const quietCustomers = async (stores, now = new Date(), {
  by = "site",
} = {}) =>
  (await allCustomers(stores, { by })).filter((c) => quietDue(c, now))
    .map((c) => ({
      email: c.email,
      lastInteraction: lastInteraction(c),
      onFarmNews: c.marketing === true,
    }));

const need = (thing, what) => {
  if (!thing) throw new Error(`No such ${what}.`);

  return thing;
};

// Customers

export const listCustomers = (stores, { by = "site" } = {}) =>
  allCustomers(stores, { by });

// The time a farm command reads a live move by: its own clock, given,
// else its `now` (the merge's criterion 34).
const readAt = (opts) => opts?.clock?.() ?? opts?.now ?? new Date();

export const showCustomer = async (stores, email, opts = {}) => {
  await refuseClosed(stores, email, { now: readAt(opts),
    deletion: false });

  return {
    customer: need(await getCustomer(stores, email), "customer"),
    orders: await ordersFor(stores, email),
  };
};

export const setCustomer = async (stores, email, patch, money) => {
  await refuseClosed(stores, email, { now: readAt(money) });

  const customer = need(await getCustomer(stores, email), "customer");
  const next = { ...customer };

  if (patch.name !== undefined) next.name = String(patch.name);
  if (patch.phone !== undefined) next.phone = String(patch.phone);
  if (patch.avatar !== undefined) next.avatar = patch.avatar || null;
  if (patch.group !== undefined) {
    const groups = (money && money.discountGroups) || {};
    const key = patch.group === "none" || !patch.group ? null : patch.group;

    if (key && !groups[key]) {
      throw new Error(`Unknown group "${key}". Known: ${
        Object.keys(groups).join(", ") || "none"}.`);
    }
    next.discountGroup = key;
  }
  // A buying group (#471): `member=vff` joins, `member=none` leaves.
  if (patch.member !== undefined) {
    const key = patch.member === "none" || !patch.member ? null : patch.member;

    if (key && !groupOf(key)) {
      throw new Error(`Unknown group "${key}". Known: ${
        GROUPS.map((g) => g.key).join(", ")}.`);
    }
    next.memberGroup = key
      ? (memberKeyOf(next) === key ? next.memberGroup
        : { id: key, joinedAt: new Date().toISOString(), via: "farm" })
      : null;
  }

  const saved = await saveCustomer(stores, next);

  // A membership the farm moved is in each group's audit log, and a
  // join in the new group's join log (#495).
  const was = memberKeyOf(customer);
  const is = memberKeyOf(next);

  if (was !== is) {
    const at = new Date();
    const by = { role: "farm" };

    if (was) {
      await audit(stores, { group: was, by, action: "member.remove",
        target: customer.email, before: { group: was },
        after: { group: is }, now: at });
    }
    if (is) {
      await audit(stores, { group: is, by, action: "member.add",
        target: customer.email, before: { group: was },
        after: { group: is }, now: at });
      await noteJoin(stores, { group: is, email: customer.email,
        via: "farm", now: new Date(next.memberGroup.joinedAt) });
    }
  }

  return saved;
};

const NAME_MAX = 60;

// A customer's first and last name (#496), on the record and on the
// Resend contact: the welcome and Resend use firstName and lastName,
// and `audience sync` never changes a contact's name. A name not given
// stays as it was, and `name` follows the two. The log line names the
// address masked and which fields changed, not the names. `contacts`
// is the audience, when the caller has listed it. With `dryRun`
// nothing is written and Resend is only read. -> the report.
export const setNames = async (stores, email, { first, last }, {
  by = null, dryRun = false, env = process.env, fetchImpl = globalThis.fetch,
  news = newsApi, contacts = null, now = new Date(),
} = {}) => {
  await refuseClosed(stores, email, { now });

  const customer = need(await getCustomer(stores, email), "customer");
  const given = (value, had) => (value === undefined ? had || ""
    : String(value).trim().slice(0, NAME_MAX));
  const firstName = given(first, customer.firstName);
  const lastName = given(last, customer.lastName);
  const name = [firstName, lastName].filter(Boolean).join(" ");
  const changed = Object.entries({ firstName, lastName, name })
    .filter(([key, value]) => (customer[key] || "") !== value)
    .map(([key]) => key);
  const report = {
    dryRun, record: maskEmail(customer.email), firstName, lastName, name,
    changed,
  };

  if (!dryRun && changed.length) {
    await saveCustomer(stores, { ...customer, firstName, lastName, name });
  }
  try {
    report.resend = await news.renameContact(customer.email,
      { firstName, lastName }, { env, fetchImpl, apply: !dryRun, contacts });
  } catch (error) {
    report.resend = maskIn(`not reached: ${error.message}`, customer.email);
  }
  if (!dryRun) {
    log.info({
      event: "customer.renamed", outcome: changed.length ? "renamed"
        : "unchanged", by, record: report.record, changed,
      resend: report.resend,
    });
  }

  return report;
};

const APPLY_PACE = 1100;
// Why forgetCustomer waited, for the farm (its WAIT is the customer's).
const HELD_BY = {
  open: "an order is in progress",
  return: "a return is open",
  checkout: "a Venmo payment is under way",
  square: "Square could not be reached",
};
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

// `bin/nff audience apply <csv>` (#496): a cleanup of the imported
// list, one row each of action,email,first,last. A `keep` row sets the
// names as given (setNames): an empty cell sets that name blank, as a
// blank or initial last name and an empty first name are all valid on
// the list (James, comment 6453653919).
// A `remove` row goes the way of `customers forget --apply`: the record
// and everything else that names the address, its orders kept but
// re-pointed to the deleted household, and the Resend contact. A row
// that fails is reported and the rest go on. Rows are paced for
// Resend's rate limit. The report names every address masked. With
// `dryRun` nothing is written. -> { dryRun, rows, counts }.
export const applyAudience = async (stores, rows, {
  by = null, dryRun = false, env = process.env, fetchImpl = globalThis.fetch,
  news = newsApi, square = squareApi, now = new Date(), pace = APPLY_PACE,
} = {}) => {
  // A row naming a rename's closed address stops the run before
  // anything is written (#1044 criterion 35).
  for (const row of rows) {
    await refuseClosed(stores, normalizeEmail(row.email), { now });
  }

  const outside = news.audienceConfigured(env);
  const contacts = outside && rows.some((r) => r.action === "keep")
    ? await news.listContacts(env, fetchImpl) : null;
  const done = [];

  for (const [i, row] of rows.entries()) {
    const email = normalizeEmail(row.email);
    const entry = {
      action: row.action || "", record: maskEmail(email), outcome: null,
    };

    if (outside && pace && i) await pause(pace);
    try {
      if (!validEmail(email)) {
        entry.outcome = "not an email address";
      } else if (entry.action === "keep") {
        if (!await getCustomer(stores, email)) {
          entry.outcome = "no record";
        } else {
          const r = await setNames(stores, email, {
            first: row.firstName, last: row.lastName,
          }, { by, dryRun, env, fetchImpl, news, contacts });

          entry.outcome = r.changed.length ? "names set" : "names as given";
          entry.resend = r.resend;
        }
      } else if (entry.action === "remove") {
        const r = await forgetCustomer(stores, email, {
          apply: !dryRun, env, fetchImpl, news, square, now, by,
        });

        entry.outcome = !r.ok ? `not removed: ${HELD_BY[r.wait] || r.wait}`
          : r.customer ? "removed" : "no record, the rest removed";
        if (r.ok) {
          entry.orders = r.orders.length;
          entry.resend = maskIn(r.resend, email);
        }
      } else {
        entry.outcome = "action is not keep or remove";
      }
    } catch (error) {
      entry.outcome = `failed: ${maskIn(error.message, email)}`;
    }
    done.push(entry);
  }

  const counts = {};

  for (const { outcome } of done) {
    const key = outcome.split(":")[0];

    counts[key] = (counts[key] || 0) + 1;
  }
  if (!dryRun) log.info({ event: "audience.applied", by, counts });

  return { dryRun, rows: done, counts };
};

// A CLI address argument, cleaned and checked: the one email rule
// (auth.mjs) rename and forget use.
const address = (value) => {
  const email = normalizeEmail(value);

  if (!validEmail(email)) {
    throw new Error(`"${value}" isn't an email address. Nothing changed.`);
  }

  return email;
};

// Today's refusals, in today's order, read only: the job's `start`
// reads them again under its claim. -> nothing, or a throw (one with
// `reason` "already" for a source merged into the target already).
const refuseMerge = async (stores, source, target) => {
  const refused = await MERGE.start({ stores, input: { from: source,
    into: target }, now: new Date() }).then(() => null, (error) => error);

  if (refused?.reason === "already") {
    throw Object.assign(new Error("Merged already."), { reason: "already" });
  }
  if (refused) await mergeRefusal(stores, refused, source, target);
};

// A refused merge's words, today's: the refusal read again where it
// has its own.
const mergeRefusal = async (stores, { reason, detail = {} }, source,
  target) => {
  const named = detail.side === 1 ? target : source;

  if (reason === "no-customer") need(null, "customer");
  if (reason === "no-target") {
    throw new Error(`${target} has no account to merge into. Nothing ` +
      "changed.");
  }
  if (reason === "venmo") await refuseVenmo(stores, source);
  if (reason === "frozen") await checkFreeze(stores, source, target);
  if (reason === "running" || reason === "closing") {
    throw partyWords(named, detail);
  }
  throw new Error("The merge was refused. Nothing changed.");
};

// The job's result as the command's: the report, the base's busy
// answer, or a throw.
const mergedReport = async (stores, result, { source, target }) => {
  if (result.status === "busy") {
    return { status: "busy", until: result.until };
  }
  // A parked merge names its park and its key, and no time (a draft
  // for James).
  if (result.status === "parked") {
    throw new Error(`This merge is parked (${result.reason}). Nothing ` +
      "changed. Run bin/nff jobs stuck, then bin/nff jobs resume merge " +
      `${addressHash(source)}.`);
  }
  if (result.status === "refused") {
    return mergeRefusal(stores, result, source, target);
  }
  if (result.status === "ended") {
    return { ...planReport(EMPTY_PLAN, { from: source, into: target,
      apply: true }), already: true };
  }
  if (result.status !== "done") {
    throw new Error(result.error || "The merge stopped. Run it again.");
  }

  const { state, hand } = result;
  const masked = (value) => maskIn(maskIn(String(value), source), target);

  return {
    ...planReport(state.plan, { from: source, into: target, apply: true }),
    perks: hand.perks ?? 0,
    credit: state.moved ?? state.plan.credit,
    resend: masked(hand.resend ?? state.resend),
    square: hand.square ?? state.square,
  };
};

// What a merge done already reports.
const EMPTY_PLAN = {
  orders: [], perks: [], credit: 0, supportMessages: 0, ...authCounts([]),
  group: null, dropped: null, hostOf: [], cart: false,
};

// The merge's matrix (criterion 27): the words for a merge refused
// because `named` is a party to a live move, as the read ahead or the
// job's party lock found it. -> the error to throw
const partyWords = (named, { side, job, role }) => {
  if (job === "deletion") {
    return new Error(`The credit of ${named} is closing with its ` +
      "account. Nothing changed.");
  }
  if (side && role === "from") {
    return new LedgerMoving(`The credit of ${named} is moving to another ` +
      "address. Finish that move first. Nothing changed.");
  }
  // A source a live rename moves from is that rename's, busy (the
  // matrix's cell [rename from, merge from]).
  if (job === "rename" && role === "from") return new Error(RENAME_BUSY);

  return new Error(runningWords(named, job));
};

// The merge's matrix (criterion 27) for today's merge: refused at
// once, with nothing written, when either address is a party to a live
// move. `self` is this merge's own live record, whose rerun goes on.
// -> nothing, or a throw
const refuseParty = async (stores, source, target, self = null) => {
  const party = await partyOf(stores, [source, target], { self });

  if (party) throw partyWords(party.side ? target : source, party);
};

// One customer folded into another, from the CLI (#776): `from`'s
// orders (their ids, statuses and money untouched), perks, credit,
// help messages and links move onto `into`, which keeps everything of
// its own; `from`'s buying group goes too when `into` has none, and
// its cart when `into`'s is empty (a membership `into`'s own group
// replaces is logged as removed), and `into` becomes the host of each
// group `from` hosts. `from`'s sessions end, its sign-in links are
// voided, and its record goes. Resend keeps `into`'s contact (or makes
// it from `from`'s, with its choice) and drops `from`'s; Square loses
// `from`'s customer, found by its exact email, while the moved orders
// keep the Square ids they name (Square is the record for money).
// Refuses when `into` has no account or a Venmo payment from `from` is
// under way. With `apply` false nothing is written and Square and
// Resend are only read. Applied, it runs the merge job
// (lib/merge-job.mjs), whose steps a cut-short run resumes, `resume`
// the command's --resume, past a park, and `mail` for a park's alert.
// A rerun while another run holds the job answers the base's
// `{ status: "busy", until }`. One masked customer.merged line per
// merge finished. -> the report.
export const mergeCustomer = async (stores, from, into, {
  apply = false, by = null, env = process.env, fetchImpl = globalThis.fetch,
  square = squareApi, news = newsApi, now = new Date(), resume = false,
  mail, clock,
} = {}) => {
  const source = address(from);
  const target = address(into);

  if (source === target) throw new Error("The two addresses are the same.");
  const found = await stores.jobs?.get(
    `job/${MERGE.name}/${addressHash(source)}`).catch(() => null);

  // Either address a party to a live move, from that job's first write
  // (the merge's criterion 27, the rename's 37): a target that is
  // another move's source is moving, and any other party running.
  await refuseParty(stores, source, target, found?.end ? null : found);
  // A closed address (lib/closed-address.mjs): its ledger is moving, in
  // today's words for one mid-move, and a source a rename closes is
  // busy (criterion 27). A source this merge's own job closes is its
  // rerun, which goes on.
  if (await closedBy(stores, target)) {
    throw new LedgerMoving(`The credit of ${target} is moving to another ` +
      "address. Finish that move first. Nothing changed.");
  }
  const closed = await closedBy(stores, source);

  // Another merge from it, to another target, gets the busy words.
  if (closed && (closed.job !== "merge"
    || closed.record.subject?.into !== addressHash(target))) {
    await refuseClosed(stores, source, { now });
  }
  if (!apply) {
    return previewMerge(stores, source, target, { env, fetchImpl, square,
      news, now });
  }

  // A fresh merge is refused before its job writes anything, as today,
  // and one done already answers so only while nothing stands at the
  // source (criterion 28): an account there since makes it a new merge,
  // whose record replaces the ended one. A live record there already is
  // a rerun's: the job reads its own.
  if (!found || found.end) {
    const refused = await refuseMerge(stores, source, target).catch(
      (error) => error);

    if (refused instanceof Error) {
      if (refused.reason !== "already") throw refused;

      return mergedReport(stores, { status: "ended" }, { source, target });
    }
  }

  const result = await runJob(stores, MERGE, { from: source, into: target },
    { runner: "cli", resume, env, mail, now: () => now,
      ...(by ? { by } : {}), ...(clock ? { clock } : {}),
      drivers: { square, news, fetchImpl } });
  // The job's `log` step writes the one customer.merged line.
  return mergedReport(stores, result, { source, target });
};

// The dry run: today's refusals and the report, Square and Resend only
// read.
const previewMerge = async (stores, source, target, {
  env, fetchImpl, square, news, now,
}) => {
  const customer = need(await getCustomer(stores, source), "customer");
  const keeper = await getCustomer(stores, target);

  if (!keeper) {
    throw new Error(`${target} has no account to merge into. Nothing ` +
      "changed.");
  }
  await refuseVenmo(stores, source);

  const report = planReport(await mergePlan(stores, customer, keeper,
    { now }), { from: source, into: target, apply: false });
  const outside = async (name, fn) => {
    try {
      report[name] = await fn();
    } catch (error) {
      report[name] = maskIn(maskIn(`not reached: ${error.message}`, source),
        target);
    }
  };

  await outside("resend", () => news.moveContact(source, target, {
    env, fetchImpl,
  }));
  await outside("square", async () => (await square.customersByEmail(source,
    { env, fetchImpl })).length);

  return report;
};

// What a rename would move, read only: the counts of today's report.
// Its sessions and links are read from its index alone (#508), and
// only once: applied, the job's own read counts them.
const renameReport = async (stores, old, next, apply) => ({
  apply, from: old, to: next,
  orders: (await ordersFor(stores, old)).map((o) => o.id),
  credit: (await getLedger(stores, old)).entries.length,
  supportMessages: (await listAddressed(stores.customers, "support", old))
    .length,
  ...authCounts(apply ? [] : await authRecordsFor(stores, old)),
});

// The dry run: today's refusals and the report, Square and Resend only
// read. A record at the new address that a rename cut short wrote (its
// job's, or one marked `renamedFrom` from before the base) is the
// rename's own.
const previewRename = async (stores, old, next, { env, fetchImpl, square,
  news }) => {
  need(await getCustomer(stores, old), "customer");

  const there = await getCustomer(stores, next);
  const own = there && (there.renamedFrom === refOf(old)
    || await renameUnder(stores, old, next));

  if (there && !own) {
    throw new Error(`${next} already has an account. Nothing changed.`);
  }
  await refuseVenmo(stores, old);

  const report = await renameReport(stores, old, next, false);
  const outside = async (name, fn) => {
    try {
      report[name] = await fn();
    } catch (error) {
      report[name] = `not reached: ${error.message}`;
    }
  };

  await outside("resend", () => news.moveContact(old, next, {
    env, fetchImpl,
  }));
  await outside("square", () => square.renameCustomerEmail(old, next, {
    env, fetchImpl,
  }));

  return report;
};

export { RENAME_BUSY };

// A refused rename's words, today's: the refusal read again where it
// has its own. Another input meeting the address's live rename
// (`other`) is that job's busy words, and an address that is a party
// to another live move names it (criterion 37).
// A rename from a live merge's source gets the merge's own words, read
// at `at`, the command's clock (the merge's criterion 34). -> nothing,
// or a throw
const refuseAtSource = async (stores, { detail = {} }, old, at) => {
  if (detail.job !== "merge" || detail.side === 1) return;

  const merge = await stores.jobs?.get(`job/merge/${addressHash(old)}`)
    .catch(() => null);

  if (merge && !merge.end) throw new Error(mergeBusy(merge, at));
};

const refusal = async (stores, refused, old, next, at = new Date()) => {
  const { reason, detail = {} } = refused;
  const named = detail.side === 1 ? next : old;

  if (reason === "venmo") await refuseVenmo(stores, old);
  if (reason === "frozen") await checkFreeze(stores, old, next);
  if (reason === "taken") {
    throw new Error(`${next} already has an account. Nothing changed.`);
  }
  if (reason === "no-customer") need(null, "customer");
  if (reason === "other") throw new Error(RENAME_BUSY);
  if (reason === "running") {
    await refuseAtSource(stores, refused, old, at);
    throw new Error(runningWords(named, detail.job));
  }
  if (reason === "closing") {
    throw new Error(`The credit of ${named} is closing with its account. ` +
      "Nothing changed.");
  }
  throw new Error("The rename was refused. Nothing changed.");
};

// A fresh rename that meets another move or a taken address, refused
// before its job writes a record, as a fresh merge is (the merge's
// criterion 27). A record there already is a rerun's, which the job
// reads under its claim.
const refuseRenameAhead = async (stores, old, next, at) => {
  const own = await stores.jobs?.get(`job/${RENAME.name}/${
    addressHash(old)}`).catch(() => null);

  if (own && !own.end) return;

  const refused = await RENAME.start({ stores, input: { from: old,
    to: next }, record: null }).then(() => null, (error) => error);

  // A new record marked `renamedFrom` the old address is a rename cut
  // short before the base, which the job adopts.
  const marked = (await getCustomer(stores, next))?.renamedFrom
    === refOf(old);

  if (["running", "closing"].includes(refused?.reason)
    || (refused?.reason === "taken" && !marked)) {
    await refusal(stores, refused, old, next, at);
  }
};

// The job's result as the command's: the report, or a throw.
const renamed = async (stores, result, report, at) => {
  const { from: old, to: next } = report;

  if (result.status === "busy") throw new Error(RENAME_BUSY);
  if (result.status === "parked") {
    throw new Error("This rename is waiting on another move of the same " +
      "credit. Finish that one first (bin/nff jobs stuck), then run this " +
      "again with --resume.");
  }
  if (result.status === "refused") {
    return refusal(stores, result, old, next, at);
  }
  if (result.status === "ended") return { ...report, already: true };
  if (result.status !== "done") {
    throw new Error(result.error || "The rename stopped. Run it again.");
  }

  const { state, hand } = result;

  return {
    ...report,
    ...Object.fromEntries(Object.keys(authCounts([]))
      .map((name) => [name, state[name] ?? 0])),
    credit: state.moved ?? report.credit,
    resend: hand.resend ?? state.resend,
    square: hand.square ?? state.square,
  };
};

// A customer's email changed, from the CLI (#238), or by the customer
// (lib/email-change.mjs): the record, every order and its index,
// support messages, unsubscribe and farm-news links, the ledger of
// credit and gift card money, the Resend contact and the Square
// customer move to the new address. Sessions end and waiting sign-in
// links are voided, so the next sign-in is with the new one. Refuses
// when the new address has a record, or while a Venmo payment for the
// old one is under way. With `apply` false it only reports what it
// would do. Applied, it runs the rename job (lib/rename-job.mjs), whose
// steps a cut-short run resumes, `runner` the caller (`cli`, or
// `request` for the account page), `resume` the command's --resume,
// past a park, `notify` whether the old address is told, `mail` for
// the notice and a park's alert, and `clock` the claim's real time.
// `by` is who asked: the CLI's user, or "customer" for the account
// page's change. One masked customer.renamed line per rename finished.
export const renameCustomer = async (stores, from, to, {
  apply = false, by = null, env = process.env, fetchImpl = globalThis.fetch,
  square = squareApi, news = newsApi, now = new Date(), runner = "cli",
  resume = false, notify = false, mail, clock, session = null,
} = {}) => {
  const old = normalizeEmail(from);
  const next = normalizeEmail(to);

  if (!validEmail(next)) throw new Error(`"${to}" isn't an email address.`);
  if (old === next) throw new Error("The two addresses are the same.");
  await refuseDeleting(stores, old);
  await refuseDeleting(stores, next);
  if (!apply) {
    return previewRename(stores, old, next, { env, fetchImpl, square, news });
  }

  const at = readAt({ clock, now });

  await refuseRenameAhead(stores, old, next, at);

  const report = await renameReport(stores, old, next, true);
  const result = await runJob(stores, RENAME, {
    from: old, to: next, notify, ...(session ? { session } : {}),
  }, {
    runner, resume, env, mail, now: () => now, ...(by ? { by } : {}),
    ...(clock ? { clock } : {}),
    drivers: { square, news, fetchImpl },
  });
  const done = await renamed(stores, result, report, at);

  if (!done.already) {
    log.info({
      event: "customer.renamed", by, record: maskEmail(old),
      target: maskEmail(next), orders: done.orders.length,
      credit: done.credit, supportMessages: done.supportMessages,
      sessionsEnded: done.sessionsEnded,
      resend: maskIn(maskIn(String(done.resend), old), next),
      square: maskIn(maskIn(String(done.square), old), next),
    });
  }

  return done;
};

// One log line per deletion, with `by`, who ran it, and the address
// masked (mask.mjs, #496).
export const removeCustomer = async (stores, email, {
  by = null, now = new Date(),
} = {}) => {
  await refuseClosed(stores, email, { now });
  need(await getCustomer(stores, email), "customer");
  await deleteCustomer(stores, email);
  log.info({
    event: "customer.deleted", outcome: "deleted", by,
    record: maskEmail(normalizeEmail(email)),
  });

  return true;
};

// Approve or deny a delivery address and tell the customer.
export const decideAddress = async (stores, email, decision, {
  now = new Date(), env = process.env, mail = sendMail,
} = {}) => {
  await refuseClosed(stores, email, { now });

  const customer = need(await getCustomer(stores, email), "customer");

  if (!customer.address) throw new Error("This customer has no address.");
  if (!["approved", "denied"].includes(decision)) {
    throw new Error("Decision must be approved or denied.");
  }

  const saved = await saveCustomer(stores, {
    ...customer,
    address: {
      ...customer.address,
      status: decision,
      reviewedAt: now.toISOString(),
      reviewedBy: "farm",
    },
  });

  try {
    if (customerEmailWithheld()) return saved;

    await mail({
      to: saved.email,
      idempotencyKey: `address-${decision}-${now.getTime()}`,
      ...addressDecision(saved, decision, { links: mailLinks(env) }),
    }, { env });
  } catch (error) {
    console.error(`Mail failed: ${error.message}`);
  }

  return saved;
};

// Orders

export const listOrders = async (stores, {
  status, email, open,
} = {}) => {
  let orders = email ? await ordersFor(stores, email) : await allOrders(stores);

  if (status) orders = orders.filter((o) => o.status === status);
  if (open) orders = orders.filter((o) => OPEN.includes(o.status));

  return orders;
};

// The occurrences that stored orders name (in their fulfilment, and in
// the history of a move), and the orders that name one no data file
// defines any more (a series is archived, never deleted). Read only;
// the build cannot read this store (a site-wide store answers 401 from
// a build, docs/monitoring.md), so this is the check of real
// references. -> { occurrences: { id: count }, missing: [{ id, occurrence }] }
export const occurrenceUse = async (stores) => {
  const occurrences = {};
  const missing = [];

  for (const o of await allOrders(stores)) {
    const f = o.fulfilment || {};

    if (!isScheduled(f)) continue;

    const here = orderOccurrence(siteTerms, f);
    const id = here ? here.id : f.occurrence || f.site || f.method;

    occurrences[id] = (occurrences[id] || 0) + 1;
    if (!here) missing.push({ id: o.id, occurrence: id });

    for (const e of (o.history || [])) {
      for (const named of [e.from, e.to]) {
        if (e.event === "fulfilment.moved" && named
          && !orderOccurrence(siteTerms, {
            method: "scheduled", occurrence: named,
          })) {
          missing.push({ id: o.id, occurrence: named });
        }
      }
    }
  }

  return { occurrences, missing };
};

export const showOrder = async (stores, id) =>
  need(await getOrder(stores, id), "order");

// Money back, whole or part, through whichever processor took it: a
// card or wallet payment through Square, a Venmo payment through
// PayPal (and noted on the Square copy so the books agree, best
// effort). Anything not yet refunded can go back, in as many calls as
// the farm likes; an order changed after paying has several payments,
// and a refund comes out of the newest first. -> the order.
export const refundOrder = async (stores, id, {
  now = new Date(), env = process.env, amount, reason = "",
  square = squareApi, paypal = paypalApi, fetchImpl,
  // An edit's refund carries the edit's key, so a retry refunds once,
  // and is recorded as the edit's (`edit`).
  key: base, source = "farm", edit,
} = {}) => {
  const order = need(await getOrder(stores, id), "order");

  if (!["paid", "cancelled", "fulfilled"].includes(order.status)) {
    throw new Error(`This order is ${order.status}.`);
  }

  const payments = paymentsOf(order);
  // A refund of all that is left voids each gift card nobody has used,
  // and keeps back the value of each one used (#1029, step 4). One of
  // an amount never reaches a card that still works.
  const fee = keptFee(order);
  const cards = await cardsKept(stores, order, {
    voiding: amount === undefined, voidCard, now, by: source,
  });
  const kept = centsIn(cards.kept);
  const left = refundPlan(order).left - kept - centsIn(cards.held);

  if (!payments.length) throw new Error("This order has no payment to refund.");
  if (left <= 0 && (fee || kept)
    && refundedTotal(order) < paidTotal(order)) {
    throw new Error(fee
      ? `Only the delivery fee is left (${dollars(fee)}), and an ` +
        "attempted delivery keeps it."
      : `Only gift cards already used are left (${dollars(kept)}), ` +
        "and they stay good.");
  }

  const cents = amount === undefined ? left : amount;

  refundFits(cents, { left, held: cards.held, order });

  const marked = await refundMarked(stores, order, {
    now, env, reason, square, paypal, fetchImpl, base, source, edit,
    cents,
  });

  // Which cards kept how much back, for whoever asked.
  return withKept(marked, cards.kept);
};

// An order holding gift cards answers with `kept` beside its record:
// each used card's value a refund kept back ([{ card, cents }]). Any
// other order answers with its record alone.
const withKept = (order, kept) => (order && cardLines(order).length
  ? { ...order, kept } : order);

// Why a refund of `cents` that reaches the cards `held` is refused:
// each card named, with the command that voids it, and how much may go
// back without them, if any.
export const reachesCards = (cents, held, left) => {
  const named = held.map((h) => `gift card No. ${h.card} (${
    dollars(h.cents)})`).join(" and ");
  const many = held.length > 1;
  const voids = held.map((h) => `bin/nff giftcards void ${h.card} ` +
    "--refunded").join(", then ");
  const them = many ? "the cards" : "the card";
  const instead = left > 0 ? `Refund at most ${dollars(left)}, or void ${
    them} first` : `Void ${them} first`;

  return `A refund of ${dollars(cents)} would reach ${named}, ${
    many ? "which still work" : "which still works"}. ${instead}: ${
    voids}.`;
};

// The refund of `cents` checked against what may go back, `left`: one
// that reaches a card that still works names it and the command that
// voids it.
const refundFits = (cents, { left, held, order }) => {
  const reach = left + centsIn(held);

  if (reach <= 0) {
    throw new Error(`Already refunded in full (${
      dollars(refundedTotal(order))}).`);
  }
  if (Number.isInteger(cents) && cents > left && cents <= reach) {
    throw new Error(reachesCards(cents, held, left));
  }
  if (!Number.isInteger(cents) || cents <= 0 || cents > left) {
    throw new Error(`The refund must be between $0.01 and ${dollars(left)}.`);
  }
};

// The refund made, marked as the CLI's while it is under way. -> the
// order.
const refundMarked = async (stores, order, {
  now, env, reason, square, paypal, fetchImpl, base, source, edit, cents,
}) => {
  const { id } = order;

  // The time, in base 36, and how many refunds the order has already:
  // two partial refunds at one instant would otherwise share a key,
  // and the ledger, which goes back once per key (#684), would take the
  // second for the first (#1029, step 2). Base 36 keeps the key Square
  // is sent within its 45 characters (square.mjs squareKey). Each
  // refund the farm makes takes a new key, so none from before this
  // form is ever sent again.
  const stamp = `${now.getTime().toString(36)}n${refundsOf(order).length}`;
  const marker = { key: base || `refund-${id}-${stamp}`,
    at: now.toISOString() };

  // Marked as the CLI's before any processor is asked, so a webhook
  // for this refund that beats the write below is not taken for one
  // made elsewhere, which would close the order (#783).
  await stores.orders.set(refundingKey(id), marker);

  try {
    return await refundPayments(stores, order, {
      now, env, reason, square, paypal, fetchImpl, base, source, edit,
      cents, stamp,
    });
  } finally {
    const held = await stores.orders.get(refundingKey(id));

    if (held && held.key === marker.key && held.at === marker.at) {
      await stores.orders.delete(refundingKey(id));
    }
  }
};

// What a refund of the order would give back now, writing nothing:
// `cents`, of `amount` or of all that is left, and `kept`, each used
// gift card's value kept back ([{ card, cents }]). `held` is each
// unused card an amount may not reach (#1029, step 4). bin/nff prints
// it before a cancel or a refund.
export const refundPreview = async (stores, id, { amount } = {}) => {
  const order = need(await getOrder(stores, id), "order");
  const { kept, held } = await cardsKept(stores, order, {
    voiding: amount === undefined, dry: true,
  });
  const left = refundPlan(order).left - centsIn(kept) - centsIn(held);

  return {
    cents: amount === undefined ? Math.max(left, 0) : amount, left, kept,
    held,
  };
};

// A refund the CLI is making stands marked this long at most: one
// that died midway never keeps a refund made elsewhere from closing
// an order for good.
export const REFUNDING_MS = 10 * 60_000;

const refundingKey = (id) => `refunding/${id}`;

// Whether the CLI is refunding the order this minute (refundOrder).
const refunding = async (stores, id, now) => {
  const held = await stores.orders.get(refundingKey(id));

  return !!held && Math.abs(now.getTime() - Date.parse(held.at))
    < REFUNDING_MS;
};

// The address of the ledger a refund's balance parts go back on
// (resolveLedger), read before any part is refunded: an order whose
// spend no ledger holds is refused with nothing asked of a processor.
// -> the address, or null when no part is a balance.
const ledgerFor = async (stores, order, parts) => {
  if (!parts.some(({ payment }) => balancePaid(payment))) return null;

  const ledger = await resolveLedger(stores, order);

  if (!ledger) {
    throw new Error(`No ledger holds the store credit or gift card money ` +
      `spent on ${order.id}. Nothing was refunded or recorded. See ` +
      "bin/nff migrate stranded-credit.");
  }

  return ledger;
};

// The calls refundOrder makes, as refundPlan (records.mjs) splits the
// refund, newest payment first, each recorded as it is made. -> the
// order.
const refundPayments = async (stores, order, {
  now, env, reason, square, paypal, fetchImpl, base, source, edit, cents,
  stamp,
}) => {
  const { id } = order;
  const { parts } = refundPlan(order, cents);
  const ledger = await ledgerFor(stores, order, parts);
  let saved = order;

  for (const { index: i, payment: p, take } of parts) {
    const key = `${base || `refund-${id}-${stamp}`}-${i}`;
    let refund;

    if (balancePaid(p)) {
      // Store credit (#471) and gift card money (#1029) go back on the
      // ledger they came from, store credit first, then gift card money
      // (the newest payments), and the record says so. Nothing is asked
      // of Square or PayPal. The refund's key names it on the ledger,
      // so it goes back once (#684), even when an edit's refund is
      // retried by its key.
      // All of it or nothing: a ledger that holds less against the
      // order fails the refund before anything is recorded or asked
      // of a processor (QA on gift cards, step 1).
      const { restored } = await restoreCredit(stores, ledger, {
        orderId: id, amount: take, refundId: key, now, whole: true,
        kind: p.via,
      });

      if (restored < take) {
        throw new Error(`Only ${dollars(restored)} of the ${dollars(take)} ` +
          `of ${p.via === "credit" ? "store credit" : "gift card money"} ` +
          `on ${id} went back. Nothing was recorded.`);
      }
      refund = { status: "COMPLETED", via: p.via, restored };
    } else if (paidByHand(p)) {
      // Money the farm took by hand (#181): Square holds a note of it,
      // not the money, so the farm hands it back itself and the record
      // says so. Nothing is asked of Square or PayPal.
      refund = { status: "COMPLETED", byHand: true };
    } else if (p.via === "venmo" && p.paypalCaptureId) {
      refund = await paypal.refundCapture({
        paypalCaptureId: p.paypalCaptureId, amount: take, key,
        note: reason || `${company.name} order ${id}`,
      }, { env, fetchImpl, now });
      if (p.squarePaymentId) {
        try {
          const copy = await square.refundPayment({
            squarePaymentId: p.squarePaymentId, amount: take, key, reason,
          }, { env, fetchImpl });

          refund.squareRefundId = copy.squareRefundId;
        } catch (error) {
          console.error(`Square could not note the refund: ${error.message}`);
        }
      }
    } else {
      // A Square payment: refundPlan leaves out any it can't refund.
      refund = await square.refundPayment({
        squarePaymentId: p.squarePaymentId, amount: take, key, reason,
      }, { env, fetchImpl });
    }

    saved = await recordRefund(stores, order, {
      ...refund, amount: take, payment: paymentRef(p), edit,
    }, source, now, { env });
  }

  return saved;
};

// Every Square order a record names that may hold an open fulfillment,
// once each, the one the farm packs from first: the holder (holderOf),
// then a stale holder a switch failed to cancel (#658), then the order
// the customer paid on.
const holdersToCancel = (order) => {
  const sq = order.square || {};

  return [...new Set([
    holderOf(order), sq.oldFulfilmentOrderId, sq.squareOrderId,
  ])].filter(Boolean);
};

// Whether everything paid on the order has gone back.
const refundedInFull = (order) => paidTotal(order) > 0
  && refundedTotal(order) >= paidTotal(order);

// Cancels the fulfillment on each holder of a cancelled order (#662).
// One that fails stops none of the others: it is logged, and the
// order stays cancelled as before. A stale holder whose cancel went
// through is no longer named, so the farm is not sent to cancel it
// by hand. Any that failed leave an open fulfillment on an order
// whose money is already back, which the drift check never sees (it
// compares paid orders only): the order is flagged squareOutOfSync,
// as a failed edit or fulfil is, and the farm gets one alert naming
// them. `by` is who cancelled.
const cancelHolders = async (stores, order, {
  now, env, fetchImpl, mail, square, source,
}) => {
  const { id } = order;
  const stale = order.square && order.square.oldFulfilmentOrderId;
  const failed = [];

  for (const holder of holdersToCancel(order)) {
    try {
      await square.cancelFulfillment(holder, { env, fetchImpl });
    } catch (error) {
      const code = (error && error.code) || null;

      log.error({
        event: "square.fulfilment_cancel_failed", id, holder, by: source,
        code, error: String(error && error.message),
      });
      failed.push({ holder, code });
      continue;
    }

    log.info({ event: "square.fulfilment_cancelled", id, holder,
      by: source });
    if (holder !== stale) continue;

    let cleared = false;

    await amendOrder(stores, id, (f) => {
      if (!f.square || f.square.oldFulfilmentOrderId !== stale) return null;
      const rest = { ...f.square };

      delete rest.oldFulfilmentOrderId;
      cleared = true;

      return { square: rest };
    }, "square.stale_cancelled", now);
    if (!cleared) continue;

    log.info({
      event: "square.stale_cleared", id, by: source,
      field: "square.oldFulfilmentOrderId", before: stale, after: null,
    });
  }

  if (!failed.length) return;

  // One mute per order: a second order failing inside the hour is
  // news of its own, and nothing else surfaces it.
  await alert(stores, "square.cancel_failed", {
    id, holders: failed.map((f) => f.holder), code: failed[0].code,
  }, { env, mail, now, mute: `square.cancel_failed/${id}` });
  await amendOrder(stores, id, (f) => ({
    flags: { ...(f.flags || {}), squareOutOfSync: true },
  }), "square.out_of_sync", now);
};

// What a cancel's email says went back (T1a): what went back just now,
// or else what went back before, dated. The account's balances that
// went back are `credited`, and `refunded` is then the money alone
// (2026-12-15: one sum for both).
const cancelMoney = (order, cancelled) => {
  const earlier = settledRefunds(order);
  const justNow = refundedTotal(cancelled) - refundedTotal(order);
  const credited = justNow ? creditRefunded(cancelled) - creditRefunded(order)
    : creditRefunded(order);

  return {
    refunded: (justNow || refundedTotal(order)) - credited,
    credited,
    refundedOn: justNow || !earlier.length ? null
      : earlier[earlier.length - 1].at,
  };
};

// A cancel, the farm's or the customer's: any status but fulfilled,
// which it refuses.
// Stock goes back, the fulfillment is cancelled in Square, the money
// goes back unless the farm says otherwise (--no-refund: W11a-1,
// T1c), the customer is told. The farm's `reason`, one of the
// templates' CANCEL_REASONS keys, or its `reasonText` is the
// customer's line why (T2a); either also goes on the refund. A
// booked pickup time the farm can't keep is cancelled the same way;
// nothing is denied (W11d, T2d).
export const cancelOrder = async (stores, id, {
  now = new Date(), env = process.env, mail = sendMail,
  square = squareApi, paypal = paypalApi, refund = true, amount, reason,
  reasonText = "", fetchImpl, source = "farm", key,
} = {}) => {
  const order = need(await getOrder(stores, id), "order");

  if (["cancelled", "abandoned"].includes(order.status)) return order;
  // Handed over: what goes back now is a refund or a return, not a
  // cancel.
  if (order.status === "fulfilled") {
    throw new Error("This order is fulfilled. Refund it instead.");
  }
  // An unpaid order being paid this minute (#181): money must never
  // land on an order being cancelled.
  if (order.status === "unpaid" && await paymentPending(stores, id, now)) {
    throw new Error("A payment is under way; try again in a minute.");
  }

  // Whatever has not gone back yet, less a fee an attempted delivery
  // keeps and each used gift card's value; a refund made earlier stays
  // as it was.
  const preview = await refundPreview(stores, id, { amount });
  const refundNow = refund
    && paidTotal(order) - keptFee(order) > refundedTotal(order)
    && (amount !== undefined || preview.cents > 0);
  const { kept } = refundNow ? await refundOrder(stores, id, {
    now, env, amount, reason: reasonText || reason, square, paypal,
    fetchImpl, source, key,
  }) : preview;

  const { order: cancelled, moved } = await moveStatus(stores, id,
    "cancelled", now, { extra: { source } });

  // Lost to a close (the jobs' or the farm's): the order was handed
  // over, so nothing of a cancel follows, not Square, stock or email.
  if (!cancelled || cancelled.status !== "cancelled") {
    throw new Error(`This order became ${cancelled
      ? cancelled.status : "unknown"} while it was being cancelled${
      refundNow ? ", after its refund was made, so check it with " +
        "bin/nff orders show" : ""}.`);
  }
  // Cancelled meanwhile by another writer (a customer's cancel, or a
  // refund closed elsewhere), which did the rest: done once (#783).
  if (!moved) return cancelled;

  if (!order.cancelRequested) await adjust(stores, order.lines, 1);

  await cancelHolders(stores, cancelled, {
    now, env, fetchImpl, mail, square, source,
  });

  // A customer who already asked was already told. The email states
  // the money (T1a): what went back just now, or else what went back
  // before, dated.
  if (!order.cancelRequested) {
    await sendForOrder(stores, cancelled, "orderCancelled",
      orderCancelled(cancelled, {
        ...cancelMoney(order, cancelled),
        by: ["customer", "hold"].includes(source) ? source : "farm",
        reason, reasonText, links: mailLinks(env),
      }), { mail, env, now });
  }

  // Which gift cards kept how much back, for whoever asked.
  return withKept(await getOrder(stores, id), kept);
};

const WHERE = { square: "Square", paypal: "PayPal" };

// A refund made elsewhere (Square's dashboard, PayPal) that brings an
// unfulfilled order's refunds up to everything paid closes the order
// as `orders cancel --no-refund` does (#775): cancelled, stock back,
// its Square fulfillment closed, off every list. No money moves and
// the customer is not emailed (James, 2026-11-21: Square's or PayPal's
// own receipt tells them). The farm gets one notice, since someone
// refunded the order without cancelling it. A fulfilled order, or one
// partly refunded, is left as it is. `source` is the webhook that
// recorded the refund. Safe to run again: only the run that cancels
// the order does the rest. A refund the CLI is making is the CLI's
// (refundOrder), and an unpaid order being paid this minute is left
// as cancelOrder leaves it. `voided` is each gift card the refund
// voided (#1029, step 4), which the notice names. -> the order.
export const closeRefunded = async (stores, id, {
  now = new Date(), env = process.env, mail = sendMail,
  square = squareApi, fetchImpl, source, voided = [],
} = {}) => {
  const order = await getOrder(stores, id);
  const closes = (o) => OPEN.includes(o.status) && refundedInFull(o);

  if (!order || !closes(order)) return order;
  if (await refunding(stores, id, now)) return order;
  if (order.status === "unpaid" && await paymentPending(stores, id, now)) {
    return order;
  }

  // Decided on the record as the write finds it: a payment recorded
  // since the read above keeps the order open.
  const reason = "refunded in full";
  const { order: cancelled, moved, before } = await moveStatus(stores, id,
    "cancelled", now, { extra: { source, reason }, when: closes });

  // Another writer got there first: a cancel, a close, or this same
  // refund delivered twice at once.
  if (!moved) return cancelled;

  log.info({
    event: "order.cancelled", id, by: source, field: "status",
    before, after: "cancelled", reason,
  });

  if (!cancelled.cancelRequested) await adjust(stores, cancelled.lines, 1);

  await cancelHolders(stores, cancelled, {
    now, env, fetchImpl, mail, square, source,
  });
  await notifyFarm(stores, cancelled, "farmRefundedClosed",
    farmRefundedClosed(cancelled, {
      where: WHERE[source] || "Square", links: mailLinks(env), voided,
    }), { mail, env, now });

  return getOrder(stores, id);
};

// Why a delivery could not be left (C6a). The fee follows the cause,
// not the bare miss (James, C1): a customer's miss keeps it, the
// farm's or the weather's waives it. No address we could find counts
// as the customer's, since the truck can't tell it from our own
// wrong turn; waive it when in doubt (C6b).
export const CUSTOMER_CAUSES = ["no-cooler", "no-access", "no-address"];
export const ATTEMPT_CAUSES = [...CUSTOMER_CAUSES, "weather", "farm"];

// The farm tried to deliver and could not: no cooler, nobody reached
// (James, F1). The attempt records its cause and the fee kept, in
// cents: 0 when waived, so a refund, a cancellation, a switch to
// pickup and every email read one fact. A customer's miss can be
// waived anyway, with the reason, at the same moment (C2). `note` is
// that private reason; `detail` is what the customer's email adds
// about where we couldn't get to (no-access). Marking the same
// delivery twice keeps the first. A day the customer rescheduled to,
// missed in its turn, is marked again: the fee kept before stays kept
// (`fee` adds up), and the customer is asked and told afresh.
//
// A customer's miss, waived or not, asks them what to do (F2): the
// order holds a `missed` question until they reschedule, switch or
// cancel, or until the hold runs out (C8, `until`), and the
// missed-delivery email says so. Marking again, once that email has
// failed, sends it again. The jobs close a delivery the day after, so
// a miss marked up to MARK_LATE_DAYS late reopens the order first.
// -> the order.
export const markAttempted = async (stores, id, {
  cause, waive = "", detail = "", now = new Date(), env = process.env,
  mail = sendMail, square = squareApi, fetchImpl,
} = {}) => {
  let order = need(await getOrder(stores, id), "order");

  // The same delivery marked again is a retry. A miss of its own is a
  // later day than the one marked, already come: a rescheduled day
  // missed in its turn. A record from before `attempted.date`, or a
  // weather miss moved to a day still ahead, is the same delivery.
  const prior = order.attempted;
  const again = prior && !(prior.date
    && order.fulfilment.date > prior.date
    && order.fulfilment.date <= today(now, terms.timeZone));

  if (again) {
    return missedUntold(order)
      ? tellMissed(stores, order, { now, env, mail })
      : order;
  }
  if (!ATTEMPT_CAUSES.includes(cause)) {
    throw new Error(`Why did the delivery fail? One of: ${
      ATTEMPT_CAUSES.join(", ")}.`);
  }
  if (order.fulfilment.method !== "delivery") {
    throw new Error("Only a delivery can be attempted.");
  }
  if (closedLately(order, now)) {
    order = await amendOrder(stores, id, {
      status: dueOn(order) > 0 ? "unpaid" : "paid", fulfilledAt: undefined,
    }, "reopened", now);
  }
  if (!OPEN.includes(order.status)) {
    throw new Error(`This order is ${order.status}.`);
  }

  const note = waive.trim();
  const theirs = CUSTOMER_CAUSES.includes(cause);
  const waived = !theirs || !!note;
  const marked = await amendOrder(stores, id, (fresh) => ({
    attempted: {
      at: now.toISOString(),
      date: order.fulfilment.date,
      cause,
      fee: keptFee(order) + (waived ? 0 : order.totals.deliveryFee || 0),
      waived,
      note,
      detail: detail.trim(),
    },
    ...theirs && {
      emails: { ...fresh.emails, missedDelivery: undefined },
      question: {
        kind: "missed", reason: "", openedAt: now.toISOString(),
        until: addDays(order.fulfilment.date, terms.delivery.holdDays),
        answeredAt: null, answer: null, by: null,
      },
    },
  }), "delivery.attempted", now);

  // Ours or the weather's: moved to the next delivery day, no fee, no
  // question (C7).
  if (!theirs) {
    return moveDelivery(stores, id, nextDeliveryDay(order.fulfilment.date,
      pickupSchedule(env)),
    { now, env, mail, square, fetchImpl, email: "movedDelivery" });
  }

  return tellMissed(stores, marked, { now, env, mail });
};

// How many days after a delivery its miss can still be marked, though
// the jobs have closed it.
export const MARK_LATE_DAYS = 2;

const closedLately = (order, now) => order.status === "fulfilled"
  && [...order.history || []].reverse()
    .find((h) => h.event === "fulfilled")?.source === "jobs"
  && today(now, terms.timeZone)
    <= addDays(order.fulfilment.date, MARK_LATE_DAYS);

// A missed delivery whose email never went out: the customer doesn't
// know it is held.
export const missedUntold = (order) => OPEN.includes(order.status)
  && questionOpen(order) && order.question.kind === "missed"
  && !(order.emails && order.emails.missedDelivery);

// Tells the customer their delivery was missed and how long it is
// held. The hold runs at least `holdDays` from the day they are told,
// never from a day they didn't know about. A send that fails leaves
// the order untold, so the hold does not run, and the jobs try again
// each run.
export const tellMissed = async (stores, order, {
  now = new Date(), env = process.env, mail = sendMail,
} = {}) => {
  const from = addDays(today(now, terms.timeZone), terms.delivery.holdDays);
  const until = order.question.until > from ? order.question.until : from;

  // The record holds the day the email names before the email goes, so
  // a crash between the two can't leave a hold shorter than promised.
  const held = until === order.question.until ? order
    : await amendOrder(stores, order.id, {
      question: { ...order.question, until },
    }, "question.held", now);

  const { cents } = await refundPreview(stores, order.id);

  return sendForOrder(stores, held, "missedDelivery",
    missedDelivery(held, {
      pickUrl: orderUrlFor(env, order.id), links: mailLinks(env), now,
      schedule: pickupSchedule(env), cents,
    }), {
      mail, env, now,
      idempotencyKey: `${order.id}-missedDelivery-${order.attempted.date}`,
    });
};

// The first delivery day after `date`, a moved week's day included
// (#640): the schedule as the functions read it.
export const nextDeliveryDay = (date, schedule = pickupSchedule()) => {
  let d = addDays(date, 1);

  while (!isDeliveryDay(d, terms, schedule)) d = addDays(d, 1);

  return d;
};

// A delivery moved to another delivery day by the farm, past any
// cutoff: the record, Square's fulfillment, and the customer told.
// It answers a missed delivery's question, unless that miss was the
// customer's and kept the fee: the next trip charges the fee again
// (C1), which only the customer can pay, on the order page. `email`
// names the template: orderChanged, or movedDelivery after the farm's
// or the weather's miss (C7). -> the order.
export const moveDelivery = async (stores, id, date, {
  now = new Date(), env = process.env, mail = sendMail, square = squareApi,
  fetchImpl, email = "orderChanged",
} = {}) => {
  const order = need(await getOrder(stores, id), "order");

  if (order.fulfilment.method !== "delivery") {
    throw new Error("Only a delivery can be moved.");
  }
  if (!OPEN.includes(order.status)) {
    throw new Error(`This order is ${order.status}.`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")
    || !isDeliveryDay(date, terms, pickupSchedule(env))
    || date <= today(now, terms.timeZone)) {
    throw new Error("Move it to a delivery day after today (YYYY-MM-DD).");
  }
  if (questionOpen(order) && order.question.kind === "missed"
    && keptFee(order) > 0) {
    throw new Error("The customer missed this delivery, so another trip " +
      `charges the fee of ${dollars(keptFee(order))} again, which only ` +
      "they can pay: they choose the day with Change items on their " +
      "account page, which the missed-delivery email links to.");
  }

  const moved = await amendOrder(stores, id, {
    fulfilment: { ...order.fulfilment, date },
    question: answerQuestion(order, "reschedule", "farm", now),
  }, "delivery.moved", now);
  const holder = order.square
    && (order.square.fulfilmentOrderId || order.square.squareOrderId);
  let saved = moved;

  if (holder) {
    try {
      await square.updateFulfillment(holder, moved, { env, fetchImpl });
    } catch (error) {
      console.error(`Square could not follow the move: ${error.message}`);
      saved = await amendOrder(stores, id, (f) => ({
        flags: { ...(f.flags || {}), squareOutOfSync: true },
      }), "square.out_of_sync", now);
    }
  }

  const links = mailLinks(env);
  const orderUrl = orderUrlFor(env, id);
  const message = email === "movedDelivery"
    ? movedDelivery(saved, {
      pickUrl: orderUrl, links, now,
      cents: (await refundPreview(stores, id)).cents,
    })
    : orderChanged(saved, { orderUrl, links });

  return sendForOrder(stores, saved, `${email}-${date}`, message,
    { mail, env, now });
};

// The record first, then Square (#328): the order and its fulfillment
// are completed there. A Square that cannot follow flags the record and
// tells the farm; the status change stands either way.
export const fulfillOrder = async (stores, id, {
  now = new Date(), env = process.env, mail = sendMail, square = squareApi,
  fetchImpl,
} = {}) => {
  const order = need(
    await setStatus(stores, id, "fulfilled", now, { source: "farm" }),
    "order"
  );

  // Only a paid order is handed over: a cancelled one is refunded, not
  // completed in Square.
  if (order.status !== "fulfilled") {
    throw new Error(`This order is ${order.status}.`);
  }

  return completeInSquare(stores, order, {
    now, env, mail, square, fetchImpl,
  });
};

export const removeOrder = async (stores, id) => {
  need(await getOrder(stores, id), "order");
  await deleteOrder(stores, id);

  return true;
};

// Returns

// No email goes out: James answers a return himself, in his own words.
export const resolveReturn = async (stores, id, returnId, {
  now = new Date(), note = "", outcome = "resolved",
} = {}) => {
  const order = need(await getOrder(stores, id), "order");
  const entry = (order.returns || []).find((r) => r.id === returnId);

  if (!entry) throw new Error("No such return on that order.");

  const returns = order.returns.map((r) => (r.id === returnId
    ? { ...r, status: outcome, note, resolvedAt: now.toISOString() }
    : r));

  await amendOrder(stores, id, { returns }, `return.${outcome}`, now);

  return getOrder(stores, id);
};

// Messages

// Every message to the farm, from the contact page (`messages/<id>`)
// and the account page's help form (`support/<hash>/<id>`), in one
// shape, oldest first; only the open ones unless `all`. `order` is
// whether the order number is one the writer placed, null when none
// was given or when the help form sent it (it offers only the
// customer's own).
export const listMessages = async (stores, { all = false } = {}) => {
  const found = [];

  for (const { key } of await stores.customers.list("messages/")) {
    const m = await stores.customers.get(key);

    if (m) {
      found.push({
        id: m.id, from: "contact", at: m.at, status: m.status,
        name: m.name, email: m.email, orderId: m.orderId || "",
        order: m.order ?? null, subject: "", message: m.message,
        answeredAt: m.answeredAt || null, key,
      });
    }
  }
  for (const { key } of await stores.customers.list("support/")) {
    const m = await stores.customers.get(key);

    if (m) {
      // The address is in the message; one written before #758 has it
      // only in its key, and one moved by `customers rekey` in the
      // record its hashed key also names.
      const segment = key.slice("support/".length, key.lastIndexOf("/"));
      const named = HASHED.test(segment)
        ? await liveAt(stores.customers, `customer/${segment}`) : null;
      const email = m.email || (named && named.email)
        || (HASHED.test(segment) ? "" : segmentAddress(segment));
      const customer = email ? await getCustomer(stores, email) : null;

      found.push({
        id: m.id, from: "help", at: m.at, status: m.status,
        name: (customer && customer.name) || "", email,
        orderId: m.orderId || "", order: null, subject: m.subject || "",
        message: m.message, answeredAt: m.answeredAt || null, key,
      });
    }
  }

  return found.filter((m) => all || m.status === "open")
    .sort((a, b) => (a.at < b.at ? -1 : 1));
};

// Marks one message answered, so the morning report stops listing it.
// Marking twice keeps the first. -> the message.
// A writer's text, safe to print on the farm's terminal: no control
// characters (escape sequences, carriage returns) and no bidirectional
// overrides, either of which could make a line show something it is
// not (#167, security review).
// eslint-disable-next-line no-control-regex -- matching them is the point
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

export const plain = (value) => String(value ?? "").replace(UNSAFE, "");

// One message as `bin/nff messages` prints it: id, age, form, writer,
// order, and the first 70 characters, every field made plain.
export const messageLine = (m, now = new Date()) => {
  const order = m.orderId ? `  order ${plain(m.orderId)}${
    m.order === false ? " (not their order)" : ""}` : "";
  const gist = plain(String(m.subject || m.message || "")
    .replace(/\s+/g, " "));
  const who = m.name ? `${plain(m.name)} <${plain(m.email)}>`
    : plain(m.email);

  return `${plain(m.id)}  ${age(m.at, now).padEnd(15)}${
    plain(m.from).padEnd(9)}${who}${order}${
    m.status === "open" ? "" : `  answered ${m.answeredAt.slice(0, 10)}`
  }\n      ${gist.length > 70 ? `${gist.slice(0, 69)}…` : gist}`;
};

export const answeredLine = (m) => `Answered ${plain(m.id)} from ${
  plain(m.name || m.email)} (${m.answeredAt.slice(0, 16)}).`;

export const answerMessage = async (stores, id, { now = new Date() } = {}) => {
  const all = await listMessages(stores, { all: true });
  const m = need(all.find((x) => x.id === id), "message");

  if (m.status === "answered") return m;

  const record = await stores.customers.get(m.key);
  const answeredAt = now.toISOString();

  await stores.customers.set(m.key, {
    ...record, status: "answered", answeredAt,
  });

  return { ...m, status: "answered", answeredAt };
};

// Stock

// Sessions

// Deletes every session, then tells the developer. Customers sign in
// again by magic link. With `apply` false it only counts.
export const endAllSessions = async (stores, {
  apply = false, by = "bin/nff", env = process.env, mail = sendMail,
  now = new Date(),
} = {}) => {
  const keys = (await stores.auth.list("session/")).map((e) => e.key);

  if (!apply) return { count: keys.length, ended: false };

  for (const key of keys) await deleteAuth(stores, key);

  const to = devEmails(env);

  if (to.length) {
    await mail({
      to,
      idempotencyKey: `sessions-ended-${now.getTime()}`,
      ...sessionsEnded({
        count: keys.length, by, at: now,
        context: env.SITE_CONTEXT || env.CONTEXT || "",
      }),
    }, { env, stores });
  }

  return { count: keys.length, ended: true, notified: to.length > 0 };
};

// `bin/nff mail test-dev`: one real message to DEV_NOTIFICATIONS_EMAIL
// alone (no fallback to the farm's address, which would hide a dev@
// that does not work), sent the way the deploy-failed, alert and
// rotation notices are. Names and counts only, never an address.
// -> { variable, count, driver, delivered, error }
export const devMailTest = async (stores, {
  env = process.env, mail = sendMail, now = new Date(),
} = {}) => {
  const to = devEmails(env);
  const driver = env.MAIL_DRIVER || "log";

  if (!to.length) {
    return {
      variable: "DEV_NOTIFICATIONS_EMAIL", count: 0, driver,
      delivered: false, error: "not set",
    };
  }

  try {
    await mail({
      to,
      idempotencyKey: `dev-mail-test-${now.getTime()}`,
      ...devMailTestMessage({
        at: now, context: env.SITE_CONTEXT || env.CONTEXT || "",
      }),
    }, { env, stores });
  } catch (error) {
    return {
      variable: "DEV_NOTIFICATIONS_EMAIL", count: to.length, driver,
      delivered: false, error: error.status
        ? `the mail service answered ${error.status}`
        : "the send was refused",
    };
  }

  return {
    variable: "DEV_NOTIFICATIONS_EMAIL", count: to.length, driver,
    delivered: DELIVERING.includes(driver), error: null,
  };
};

export const stockList = (stores) => getCounts(stores);

export const stockSet = (stores, sku, value) =>
  setCount(stores, sku, value === "none" ? null : Number(value));

// `stock hidden` (#499): every tier the order page keeps off whatever
// its count, archived or `inStock: false`, with Square's count, read
// only. -> { list, inStock }, inStock those above 0, the ones the jobs
// alert on. Throws when Square can't be read, so the command never
// passes on counts it didn't see. `inventory` and `catalogIndex` are
// for tests.
export const stockHidden = async (opts = {}) => {
  const list = await hiddenCounts(opts);

  if (!list) {
    throw new Error("Square's counts could not be read: it didn't answer, " +
      "or this environment has no production catalog to ask (try " +
      "--production).");
  }

  return { list, inStock: hiddenInStock(list) };
};

// One line of `stock hidden`: "IN STOCK  SKU  archived  3  name".
export const hiddenLine = (i) => `${i.count > 0 ? "IN STOCK" : "ok      "}  ${
  i.sku}  ${i.why}  ${i.count === null ? "not counted" : i.count}  ${
  i.name}`;
