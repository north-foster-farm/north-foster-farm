// What the farm does from the CLI: decide addresses, set pricing
// groups, close and cancel orders, settle returns, count stock. The
// same records and rules as the customer-facing functions, with the
// farm's authority. bin/nff is the thin front.

import { isDeepStrictEqual } from "node:util";

import terms from "../../../data/delivery.json" with { type: "json" };
import { dollars } from "../../../assets/scripts/order/lib/totals.mjs";
import {
  addDays, today,
} from "../../../assets/scripts/order/lib/zoned.mjs";
import {
  adjust, getCounts, hiddenCounts, hiddenInStock, setCount,
} from "./stock.mjs";
import { normalizeEmail, validEmail } from "./auth.mjs";
import {
  authRecordsFor, deleteAuth, putAuth,
} from "./auth-records.mjs";
import { company } from "./company.mjs";
import { DELIVERING, alert } from "./health.mjs";
import { completeInSquare } from "./complete.mjs";
import { holderOf } from "./holder.mjs";
import { perksOf } from "../../../assets/scripts/order/lib/perks.mjs";
import { getLedger, mergeLedger, restoreCredit } from "./credit.mjs";
import { cardLines, cardsKept, centsIn } from "./giftcard-cart.mjs";
import { voidCard } from "./giftcards.mjs";
import { audit, auditLog, noteJoin, refOf } from "./group-log.mjs";
import {
  GROUPS, getGroupRecord, groupOf, memberKeyOf, setGroupHost,
} from "./groups.mjs";
import {
  HASHED, addressHash, listAddressed, segmentAddress,
} from "./address-key.mjs";
import { log } from "./log.mjs";
import { devEmails, sendMail } from "./mail.mjs";
import { maskEmail, maskIn } from "./mask.mjs";
import * as newsApi from "./news.mjs";
import {
  customerEmailWithheld, notifyFarm, recordRefund, sendForOrder,
} from "./payments.mjs";
import * as paypalApi from "./paypal.mjs";
import {
  OPEN, allCustomers, allOrders, amendOrder, answerQuestion, cartKey,
  creditRefunded, deleteByEmail, deleteCustomer, deleteOrder, dueOn,
  getCartOf, getCustomer, getOrder, keptFee,
  listCheckouts, moveStatus, ordersFor, paidByHand, paidTotal, paymentRef,
  paymentsOf, questionOpen, refundPlan, refundedTotal, refundsOf,
  saveCustomer,
  setStatus, settledRefunds, supportKey,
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

export const showCustomer = async (stores, email) => ({
  customer: need(await getCustomer(stores, email), "customer"),
  orders: await ordersFor(stores, email),
});

export const setCustomer = async (stores, email, patch, money) => {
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
  news = newsApi, contacts = null,
} = {}) => {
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

// Neither a rename nor a merge goes ahead while a Venmo payment from
// the address is under way: its order would land on an address that
// is gone.
const refuseVenmo = async (stores, email) => {
  if ((await listCheckouts(stores)).some(
    (c) => normalizeEmail(c.order && c.order.customer
      && c.order.customer.email) === email
  )) {
    throw new Error(`A Venmo payment from ${email} is under way. Try ` +
      "again once it has finished or lapsed (a day at most). Nothing " +
      "changed.");
  }
};

// An order's change when its customer's address moves from `from` to
// `to`: the customer's email when it was `from`, and the address whose
// credit the order spent when that was `from`, so a later refund puts
// the credit back on the ledger where it now is (QA on gift cards,
// step 1). Null when the order names neither.
const readdressed = (from, to) => (order) => {
  const mine = normalizeEmail(order.customer && order.customer.email)
    === from;
  const spent = !!order.creditFrom
    && normalizeEmail(order.creditFrom) === from;

  if (!mine && !spent) return null;

  return {
    ...(mine ? { customer: { ...order.customer, email: to } } : {}),
    ...(spent ? { creditFrom: to } : {}),
  };
};

// The orders whose credit a moved ledger's spends name, from the
// grants the move marked on `into`'s ledger: an order signed in as
// `from` and typed under another address too, since orders.mjs takes
// creditFrom from the session, never the form. Marked, so a rerun
// after the ledger moved still finds them.
const spentOn = async (stores, from, into) => {
  const ref = refOf(from);
  const { entries } = await getLedger(stores, into);

  return entries.filter((e) => e.mergedFrom === ref)
    .flatMap((e) => (e.spent || []).map((x) => x.orderId));
};

// Every order that names `from`, as its customer or as whose credit it
// spent, re-addressed to `to`, its index under `from` gone. Each is
// changed once, whatever is run twice.
const readdressOrders = async (stores, from, to, { orders, event, now }) => {
  const ids = new Set([
    ...orders.map((o) => o.id), ...await spentOn(stores, from, to),
  ]);

  for (const id of ids) {
    await amendOrder(stores, id, readdressed(from, to), event, now);
    await deleteByEmail(stores, from, id);
  }
};

// The new record's rename mark gone, once the old record is.
const unmark = async (stores, email) => {
  const record = await getCustomer(stores, email);

  if (!record || !record.renamedFrom) return;

  const rest = { ...record };

  delete rest.renamedFrom;
  await saveCustomer(stores, rest);
};

// Help messages moved under another address; one whose id the address
// already holds keeps its own under the id with "~merged". One the
// address already holds unchanged, under either id, is not written
// again, so a rerun after a failed delete makes no copy. The address's
// own are found under every form of its key (#758); a moved one goes
// under the hashed key, naming the address it now sits under, as a
// rename files it.
const moveSupport = async (stores, support, email) => {
  const same = (a, b) => !!a && JSON.stringify(a) === JSON.stringify(b);
  const idOf = (key) => key.split("/").pop();
  const keys = new Map((await listAddressed(stores.customers, "support",
    email)).map(({ key }) => [idOf(key), key]));
  const heldAs = (id) => (keys.has(id) ? stores.customers.get(keys.get(id))
    : null);

  for (const { key } of support) {
    const id = idOf(key);
    const stored = await stores.customers.get(key);
    const message = stored && stored.email ? { ...stored, email } : stored;

    if (!same(await heldAs(id), message)
      && !same(await heldAs(`${id}~merged`), message)) {
      await stores.customers.set(supportKey(email,
        keys.has(id) ? `${id}~merged` : id), message);
    }
    await stores.customers.delete(key);
  }
};

// An address's sessions end and its sign-in links are voided; its
// unsubscribe and farm-news links name the new address.
const moveAuth = async (stores, auth, email) => {
  for (const { key, value } of auth) {
    if (/^(session|token)\//.test(key)) {
      await deleteAuth(stores, key, value);
    } else {
      await putAuth(stores, key, { ...value, email }, { before: value });
    }
  }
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

// A perk the customer holds and that has not ended or been removed.
const openPerk = (perk, day) => !perk.removedAt
  && (!perk.end || perk.end >= day);

// A perk as it stood when it was granted, to match a source's perk with
// its moved copy: the merge mark aside, and its removal too, since
// `perks remove` on either record between a crash and the rerun dates
// one copy removed and leaves the other as it was (qa, PR #885).
const unmarked = (perk) => {
  const rest = { ...perk };

  delete rest.mergedFrom;
  delete rest.removedAt;
  delete rest.removedBy;

  return rest;
};

// One customer folded into another, from the CLI (#776): `from`'s
// orders (their ids, statuses and money untouched), perks, credit,
// help messages and links move onto `into`, which keeps everything of
// its own; `from`'s buying group goes too when `into` has none, and
// its cart when `into`'s is empty (a membership `into`'s own group
// replaces is logged as removed), and `into` becomes the host of each
// group `from` hosts. A rerun after a failure partway moves nothing
// twice. `from`'s sessions end, its sign-in
// links are voided, and its record goes. Resend keeps `into`'s
// contact (or makes it from `from`'s, with its choice) and drops
// `from`'s; Square loses `from`'s customer, found by its exact email,
// while the moved orders keep the Square ids they name (Square is the
// record for money). Refuses when `into` has no account or a Venmo
// payment from `from` is under way. With `apply` false nothing is
// written and Square and Resend are only read. One masked
// customer.merged line per merge applied. -> the report.
export const mergeCustomer = async (stores, from, into, {
  apply = false, by = null, env = process.env, fetchImpl = globalThis.fetch,
  square = squareApi, news = newsApi, now = new Date(),
} = {}) => {
  const source = address(from);
  const target = address(into);

  if (source === target) throw new Error("The two addresses are the same.");

  const customer = need(await getCustomer(stores, source), "customer");
  const keeper = await getCustomer(stores, target);

  if (!keeper) {
    throw new Error(`${target} has no account to merge into. Nothing ` +
      "changed.");
  }
  await refuseVenmo(stores, source);

  const orders = await ordersFor(stores, source);
  const auth = await authRecordsFor(stores, source);
  const support = await listAddressed(stores.customers, "support", source);
  const ledger = await getLedger(stores, source);
  const day = today(now, siteTerms.timeZone);
  const held = new Set(perksOf(keeper).filter((p) => openPerk(p, day))
    .map((p) => p.type));
  // A perk the target already holds open is not doubled. Each moved
  // perk is marked `mergedFrom`, the hash of the source's address, as
  // moved grants are (lib/credit.mjs mergeLedger), and only a perk so
  // marked counts as already moved: a rerun after a crash before the
  // source's perks were cleared moves nothing twice (#793), while the
  // target's own perk, never marked, is never mistaken for one that
  // looks the same (security, PR #780).
  const ref = refOf(source);
  const moved = perksOf(keeper).filter((p) => p.mergedFrom === ref)
    .map(unmarked);
  const perks = perksOf(customer).filter((p) => !(openPerk(p, day)
    && held.has(p.type))
    && !moved.some((m) => isDeepStrictEqual(m, unmarked(p))));
  const group = memberKeyOf(keeper) ? null : memberKeyOf(customer);
  // The source's membership, when the target keeps a group of its own.
  const dropped = group ? null : memberKeyOf(customer);
  // The groups the source hosts: the host moves to the target.
  const hosted = [];

  for (const { key } of GROUPS) {
    const record = await getGroupRecord(stores, key);

    if (record && record.host === source) hosted.push(key);
  }
  const keeperCart = await getCartOf(stores, target);
  const cart = !(keeperCart && keeperCart.payload)
    ? await getCartOf(stores, source) : null;
  const count = (prefix) => auth.filter((a) => a.key.startsWith(prefix))
    .length;
  const report = {
    summary: `${source} is removed. Its records move to ${target}, which ` +
      "is kept.",
    apply, from: source, into: target, removed: source, kept: target,
    orders: orders.map((o) => o.id),
    perks: perks.length,
    credit: ledger.entries.length,
    supportMessages: support.length,
    sessionsEnded: count("session/"),
    signInLinksVoided: count("token/"),
    linksRepointed: count("unsub/") + count("news/"),
    group,
    groupDropped: dropped,
    hostOf: hosted,
    cart: !!cart,
  };
  // The outside services are asked even on a dry run: reads only.
  const outside = async (name, fn) => {
    try {
      report[name] = await fn();
    } catch (error) {
      report[name] = maskIn(maskIn(`not reached: ${error.message}`, source),
        target);
    }
  };
  const squareIds = async () => {
    const ids = await square.customersByEmail(source, { env, fetchImpl });

    if (apply) {
      for (const id of ids) await square.deleteCustomer(id, { env, fetchImpl });
    }

    return ids.length;
  };

  if (!apply) {
    await outside("resend", () => news.moveContact(source, target, {
      env, fetchImpl,
    }));
    await outside("square", squareIds);

    return report;
  }

  await saveCustomer(stores, {
    ...keeper,
    perks: [...perksOf(keeper),
      ...perks.map((p) => ({ ...p, mergedFrom: ref }))],
    ...(group ? { memberGroup: customer.memberGroup } : {}),
  });
  if (perksOf(customer).length) await saveCustomer(stores, {
    ...customer, perks: [],
  });
  // The source's removal from its group is logged once: a rerun finds
  // the entry it wrote, for this address, since the source joined.
  const removalLogged = async (key) => {
    const since = (customer.memberGroup && customer.memberGroup.joinedAt)
      || "";

    return (await auditLog(stores, key)).some((e) =>
      e.action === "member.remove" && e.refs && e.refs.target === ref
      && String(e.at) >= since);
  };

  if (group && !await removalLogged(group)) {
    const fold = { role: "farm" };

    await audit(stores, { group, by: fold, action: "member.remove",
      target: source, before: { group }, after: { group: null }, now });
    await audit(stores, { group, by: fold, action: "member.add",
      target, before: { group: null }, after: { group }, now });
  }
  // A membership the target's own group replaces is a membership
  // change, logged as `groups remove` logs one.
  if (dropped && !await removalLogged(dropped)) {
    await audit(stores, { group: dropped, by: { role: "farm" },
      action: "member.remove", target: source, before: { group: dropped },
      after: { group: null }, now });
  }
  // The same person hosts under the address that stays, so the round's
  // reward reaches an account; logged as `groups set` logs it.
  for (const key of hosted) {
    const record = await setGroupHost(stores, key, target, { now });

    await audit(stores, { group: key, by: { role: "farm" },
      action: "host.set", target: record.host, before: { host: source },
      after: { host: record.host }, now });
  }
  // The grants moved this run, which a rerun may make fewer, then the
  // orders, with those whose credit the ledger spent.
  report.credit = await mergeLedger(stores, source, target, { by, now });
  await readdressOrders(stores, source, target, {
    orders, event: "customer merged", now,
  });
  await moveSupport(stores, support, target);
  await moveAuth(stores, auth, target);
  if (cart) await stores.customers.set(cartKey(target), cart);
  await deleteCustomer(stores, source);
  await outside("resend", () => news.moveContact(source, target, {
    env, fetchImpl, apply: true,
  }));
  await outside("square", squareIds);

  log.info({
    event: "customer.merged", by,
    record: maskEmail(source), target: maskEmail(target),
    orders: orders.length, perks: report.perks, credit: report.credit,
    supportMessages: report.supportMessages,
    sessionsEnded: report.sessionsEnded,
    signInLinksVoided: report.signInLinksVoided,
    linksRepointed: report.linksRepointed,
    group: report.group, groupDropped: report.groupDropped,
    hostOf: report.hostOf, cart: report.cart,
    resend: report.resend, square: report.square,
  });

  return report;
};

// A customer's email changed, from the CLI (#238): the record, every
// order and its index, support messages, unsubscribe and farm-news
// links, the ledger of credit and gift card money, the Resend contact
// and the Square customer move to the new address. Sessions end and
// waiting sign-in links are voided, so the next sign-in is with the
// new one. Refuses when the new address has a record, or while a
// Venmo payment for the old one is under way. With `apply` false it
// only reports what it would do. `by` is who asked: the CLI's user,
// or "customer" for the account page's change.
export const renameCustomer = async (stores, from, to, {
  apply = false, by = null, env = process.env, fetchImpl = globalThis.fetch,
  square = squareApi, news = newsApi, now = new Date(),
} = {}) => {
  const old = normalizeEmail(from);
  const next = normalizeEmail(to);

  if (!validEmail(next)) throw new Error(`"${to}" isn't an email address.`);
  if (old === next) throw new Error("The two addresses are the same.");

  need(await getCustomer(stores, old), "customer");

  const there = await getCustomer(stores, next);
  // A rename cut short after it wrote the new record left it marked
  // with the old address's hash. Run again, it finishes.
  const resuming = !!there && there.renamedFrom === refOf(old);

  if (there && !resuming) {
    throw new Error(`${next} already has an account. Nothing changed.`);
  }
  await refuseVenmo(stores, old);

  const orders = await ordersFor(stores, old);
  // Its sessions and links, from its index alone (#508): each names
  // the old address as its email or, a change link, as changeFrom.
  const auth = await authRecordsFor(stores, old);

  const support = await listAddressed(stores.customers, "support", old);
  const count = (prefix) => auth.filter((a) => a.key.startsWith(prefix))
    .length;
  const report = {
    apply, from: old, to: next,
    orders: orders.map((o) => o.id),
    credit: (await getLedger(stores, old)).entries.length,
    supportMessages: support.length,
    sessionsEnded: count("session/"),
    signInLinksVoided: count("token/"),
    linksRepointed: count("unsub/") + count("news/"),
  };
  // The outside services are asked even on a dry run: reads only.
  const outside = async (name, fn) => {
    try {
      report[name] = await fn();
    } catch (error) {
      report[name] = `not reached: ${error.message}`;
    }
  };

  if (!apply) {
    await outside("resend", () => news.moveContact(old, next, {
      env, fetchImpl,
    }));
    await outside("square", () => square.renameCustomerEmail(old, next, {
      env, fetchImpl,
    }));

    return report;
  }

  // The ledger, then the orders, then the record, which is marked
  // until the old one goes: a rename cut short at any write is run
  // again and finishes (the ledger's move and each order's change
  // are made once whatever is run twice).
  report.credit = await mergeLedger(stores, old, next, { by, now });
  await readdressOrders(stores, old, next, {
    orders, event: "email changed", now,
  });
  if (!resuming) {
    await saveCustomer(stores, {
      ...need(await getCustomer(stores, old), "customer"), email: next,
      renamedFrom: refOf(old),
    });
  }
  for (const { key } of support) {
    const message = await stores.customers.get(key);

    await stores.customers.set(
      `support/${addressHash(next)}/${key.split("/").pop()}`,
      message && message.email ? { ...message, email: next } : message
    );
    await stores.customers.delete(key);
  }
  for (const { key, value } of auth) {
    if (/^(session|token)\//.test(key)) {
      await deleteAuth(stores, key, value);
    } else {
      await putAuth(stores, key, { ...value, email: next }, {
        before: value,
      });
    }
  }
  // The address's email-change limit follows it (#240).
  const spent = await stores.auth.get(`change-rate/${old}`);

  if (spent) {
    await stores.auth.set(`change-rate/${next}`, spent);
    await stores.auth.delete(`change-rate/${old}`);
  }
  const cart = await getCartOf(stores, old);

  if (cart) await stores.customers.set(cartKey(next), cart);
  await deleteCustomer(stores, old);
  await unmark(stores, next);
  await outside("resend", () => news.moveContact(old, next, {
    env, fetchImpl, apply: true,
  }));
  await outside("square", () => square.renameCustomerEmail(old, next, {
    env, fetchImpl, apply: true,
  }));

  return report;
};

// One log line per deletion, with `by`, who ran it, and the address
// masked (mask.mjs, #496).
export const removeCustomer = async (stores, email, { by = null } = {}) => {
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

// The calls refundOrder makes, as refundPlan (records.mjs) splits the
// refund, newest payment first, each recorded as it is made. -> the
// order.
const refundPayments = async (stores, order, {
  now, env, reason, square, paypal, fetchImpl, base, source, edit, cents,
  stamp,
}) => {
  const { id } = order;
  let saved = order;

  for (const { index: i, payment: p, take } of
    refundPlan(order, cents).parts) {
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
      const { restored } = await restoreCredit(stores,
        order.creditFrom || order.customer.email, {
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
        ? await stores.customers.get(`customer/${segment}`) : null;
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
// Matching them is the point.
// eslint-disable-next-line no-control-regex -- #791 c7105461370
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
