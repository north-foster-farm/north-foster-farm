// The farm's merge on the job base (docs/resumable-jobs.md, "Merge"):
// one job, `merge`, keyed on the source address's hash, which
// `bin/nff customers merge --apply` runs through admin.mergeCustomer,
// and which the jobs, `jobs resume` and a deletion's landMoves finish
// when it is cut short. Its input is `{ from, into }`, held in memory:
// the record keeps the two addresses only as hashes, and the two
// customer records hold them until `drop-record`, which is how
// `recall` finds them. A source whose record vanished once `freeze`
// began is found by its frozen ledger or an order indexed under its
// hash, or not at all: then `from` is null, `fromKey` its hash, and
// every step works without it (criterion 33). `start` fixes the plan
// in the state before anything moves, so a rerun never works it out
// again from a target it has already changed.
import { isDeepStrictEqual } from "node:util";

import { perksOf } from "../../../assets/scripts/order/lib/perks.mjs";
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";
import { hashedAs, moveCards } from "./account-cards.mjs";
import {
  addressHash, endAddressed, endKey, listAddressed, liveAt,
} from "./address-key.mjs";
import {
  INDEX, authRecordsFor, namedBy,
} from "./auth-records.mjs";
import {
  authCounts, authStep, cartStep, ledgerSteps, moveAuth, moveSupport,
  ordersStep, outsideStep, refuseVenmo, supportStep,
} from "./account-move.mjs";
import {
  checkFreeze, creditKey, dropMovedLedger, getLedger, healMarks,
} from "./credit.mjs";
import { audit, auditLog, masked, refOf } from "./group-log.mjs";
import {
  GROUPS, getGroupRecord, memberKeyOf, setGroupHost,
} from "./groups.mjs";
import { alert } from "./health.mjs";
import { End, Refuse, defineJob, noticeOf } from "./job-base.mjs";
import { log } from "./log.mjs";
import { maskEmail, maskText, unmasked } from "./mask.mjs";
import { freeParty, partyOf, underParty } from "./move-party.mjs";
import * as newsApi from "./news.mjs";
import { resendLeft } from "./news.mjs";
import {
  allCustomers, birthOf, cartKey, endCustomer, getCartOf, getCustomer,
  getOrder, ordersFor, saveCustomer,
} from "./records.mjs";
import * as squareApi from "./square.mjs";
import siteTerms from "./terms.mjs";

const ends = ({ from, into }) => ({ from, to: into });
const FARM = { role: "farm" };

// The source's hash, whether or not its address is still held.
const sourceKey = (input) => input.fromKey ?? addressHash(input.from);

// The source's `refOf` from its hash alone: both hash the same
// normalized address, one in hex and the other in base64url.
const refOfKey = (key) => Buffer.from(key, "base64url").toString("hex");

// The source's customer record, or null once it is gone.
const sourceRecord = (stores, input) => (input.from
  ? getCustomer(stores, input.from) : null);

// What an outside step gives for want of the source's address
// (criterion 33).
export const NO_LONGER_HELD =
  "not reached: the source address is no longer held";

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

// The source's perks already on the target: only a perk marked
// `mergedFrom` the source counts, so the target's own perk, never
// marked, is never mistaken for one that looks the same (security, PR
// #780).
const movedOf = (keeper, ref) => perksOf(keeper)
  .filter((p) => p.mergedFrom === ref).map(unmarked);

const isMoved = (moved, perk) => moved.some((m) =>
  isDeepStrictEqual(m, unmarked(perk)));

// The target's group, as the merge leaves it: the source's when the
// target has none, or when today's code, cut short, already saved the
// target with the source's perks marked and its group (its first
// write). -> { group, dropped }, each a group key or null.
const groupsOf = (customer, keeper, ref) => {
  const took = perksOf(keeper).some((p) => p.mergedFrom === ref)
    && isDeepStrictEqual(keeper.memberGroup, customer.memberGroup);
  const group = !memberKeyOf(keeper) || took ? memberKeyOf(customer) : null;

  return { group, dropped: group ? null : memberKeyOf(customer) };
};

// The groups `email` hosts.
const hostedBy = async (stores, email) => {
  const hosted = [];

  for (const { key } of GROUPS) {
    const record = await getGroupRecord(stores, key);

    if (record && record.host === email) hosted.push(key);
  }

  return hosted;
};

// What a merge of `customer` into `keeper` would move, read only: the
// plan `start` fixes and the dry run reports. Record-safe: counts, ids
// and group keys, and the source's perks by their place in its list.
export const mergePlan = async (stores, customer, keeper, { now }) => {
  const source = customer.email;
  const ref = refOf(source);
  const day = today(now, siteTerms.timeZone);
  const held = new Set(perksOf(keeper).filter((p) => openPerk(p, day))
    .map((p) => p.type));
  const moved = movedOf(keeper, ref);
  const perks = perksOf(customer).flatMap((p, i) => (
    (openPerk(p, day) && held.has(p.type)) || isMoved(moved, p) ? [] : [i]));
  const keeperCart = await getCartOf(stores, keeper.email);
  const auth = await authRecordsFor(stores, source);

  return {
    orders: (await ordersFor(stores, source)).map((o) => o.id),
    perks,
    credit: (await getLedger(stores, source)).entries.length,
    supportMessages: (await listAddressed(stores.customers, "support",
      source)).length,
    ...authCounts(auth),
    ...groupsOf(customer, keeper, ref),
    hostOf: await hostedBy(stores, source),
    cart: !(keeperCart && keeperCart.payload)
      && Boolean(await getCartOf(stores, source)),
  };
};

// The plan as today's report, with its two addresses.
export const planReport = (plan, { from, into, apply }) => ({
  summary: `${from} is removed. Its records move to ${into}, which is ` +
    "kept.",
  apply, from, into, removed: from, kept: into,
  orders: plan.orders,
  perks: plan.perks.length,
  credit: plan.credit,
  supportMessages: plan.supportMessages,
  sessionsEnded: plan.sessionsEnded,
  signInLinksVoided: plan.signInLinksVoided,
  linksRepointed: plan.linksRepointed,
  group: plan.group,
  groupDropped: plan.dropped,
  hostOf: plan.hostOf,
  cart: plan.cart,
});

// Whether a ledger or an order stands at the source: made there since
// a merge from it finished (criterion 28).
const heldAt = async (stores, email) => Boolean(
  (await liveAt(stores.customers, creditKey(email)))
  || (await ordersFor(stores, email)).length);

// An address a party to another live move is refused `running`, or
// `closing` for a deletion, with the party's `side`, 0 for the source
// and 1 for the target, its `job` and its `role` (criterion 27).
const refuseParty = (party) => {
  if (party) {
    throw new Refuse(party.job === "deletion" ? "closing" : "running",
      { side: party.side, job: party.job, role: party.role });
  }
};

// Today's refusals, read only but for the party lock, before anything
// moves. The caller's words for each are its own (admin.mergeCustomer).
// The party lock on both addresses comes first, under the job's record
// (lib/move-party.mjs): from then no other move can change what the
// rest reads. Read ahead with no record (admin.refuseMerge), it is not
// taken. A source gone with its grants on the target is a merge done
// already, but only while no ledger or order stands at the source: one
// there is refused `no-customer`, today's words (criterion 28). Then
// the live moves the lock cannot see. A refusal or an end lets go of
// the lock (`release`).
const readAhead = async ({ stores, input, record, now }) => {
  const customer = await getCustomer(stores, input.from);
  const keeper = await getCustomer(stores, input.into);

  if (!customer) {
    const ref = refOf(input.from);
    const done = keeper && !await heldAt(stores, input.from)
      && (await getLedger(stores, input.into)).entries
        .some((e) => e.mergedFrom === ref);

    throw done ? new End("already") : new Refuse("no-customer");
  }
  if (!keeper) throw new Refuse("no-target");
  refuseParty(await partyOf(stores, [input.from, input.into],
    { self: record ?? null }));
  await refuseVenmo(stores, input.from).catch(() => {
    throw new Refuse("venmo");
  });
  await checkFreeze(stores, input.from, input.into).catch(() => {
    throw new Refuse("frozen");
  });

  // The source's consent as the job found it, so `drop-record` carries
  // only a withdrawal made since (criterion 25). `shown`: both
  // addresses masked, which every alert names (criterion 30).
  const plan = await mergePlan(stores, customer, keeper, { now });

  return { out: { plan: {
    ...plan,
    shown: { from: partsOf(input.from), into: partsOf(input.into) },
  }, consentAt: customer.marketingAt ?? null,
  source: sourceCopy(customer, plan) } };
};
// What the steps from `perks` to `group` take from the source record,
// kept at `start` so they need no record once it is gone (criterion
// 33): the plan's perks, one that holds an address or a code left out
// as null, and the membership. `born`, the record's birth hashed, is
// what `drop-record` ends it by, so a new account made at the source
// since is never touched (base property 38).
const sourceCopy = (customer, plan) => ({
  perks: plan.perks.map((i) => perksOf(customer)[i])
    .map((p) => (p && !unmasked(JSON.stringify(p)) ? p : null)),
  memberGroup: customer.memberGroup ?? null,
  born: birthOf(customer),
});

const start = (ctx) => (ctx.record
  ? underParty(ctx.stores, ctx.record, [[ctx.input.from, "from"],
    [ctx.input.into, "to"]], { refuse: refuseParty,
    read: () => readAhead(ctx), clock: ctx.clock })
  : readAhead(ctx));

// The two records, read at a step, the source's null once it is gone.
// A step after `drop-record` never reads them.
const records = async (stores, input) => ({
  customer: await sourceRecord(stores, input),
  keeper: await getCustomer(stores, input.into),
});

// The plan's perks as the source holds them, or as `start` kept them
// once its record is gone.
const plannedPerks = (customer, state) => (customer
  ? state.plan.perks.map((i) => perksOf(customer)[i])
  : state.source?.perks ?? []);

// 2. The plan's perks onto the target, each marked `mergedFrom` the
// source, but for one a cut run moved already. -> how many this run
// moved, for the report.
const PERKS = {
  name: "perks",
  run: async ({ stores, input, state, record }) => {
    const { customer, keeper } = await records(stores, input);
    const ref = refOfKey(sourceKey(input));
    const moved = movedOf(keeper, ref);
    const adding = plannedPerks(customer, state)
      .filter((p) => p && !isMoved(moved, p));

    if (adding.length) {
      await saveCustomer(stores, { ...keeper, perks: [...perksOf(keeper),
        ...adding.map((p) => ({ ...p, mergedFrom: ref }))] });
    }

    // Kept with the run that moved them, so the `log` line counts only
    // what its own run moved, as the report does.
    return { hand: { perks: adding.length },
      out: { perksMoved: { n: adding.length, run: record.claim?.run } } };
  },
};

// 3. The source's perks gone from it, nothing to clear once its record
// is gone.
const CLEAR_PERKS = {
  name: "clear-perks",
  run: async ({ stores, input }) => {
    const customer = await sourceRecord(stores, input);

    if (customer && perksOf(customer).length) {
      await saveCustomer(stores, { ...customer, perks: [] });
    }

    return {};
  },
};

// Whether the group's log holds `action` for `ref` since `since`.
const logged = async (stores, group, { action, ref, since }) =>
  (await auditLog(stores, group)).some((e) => e.action === action
    && e.refs && e.refs.target === ref && String(e.at) >= since);

// Where a merge's lines sort in a group's log, after its record's
// `createdAt`: in the order its steps write them, whatever run wrote
// each, so a cut run's log reads as an uncut one's.
const LINE_ORDER = { "member.remove": 1, "member.add": 2, "host.set": 3 };

// The key a merge's line takes, the same for every run of one record
// (lib/group-log.mjs audit's `once`).
const onceOf = (record, line) => ({
  at: new Date(Date.parse(record.createdAt) + (LINE_ORDER[line.action]
    ?? 0)).toISOString(),
  seed: [record.key, record.createdAt, line.group, line.action].join("/"),
});

// One audit line, unless the log holds it already, `ref` its target's.
const auditOnce = async (stores, record, { ref, ...line }, since) => {
  if (await logged(stores, line.group, { action: line.action, ref,
    since })) return;
  await audit(stores, { by: FARM, ...line, once: onceOf(record, line) });
};

// 4. The target's group, then the audit lines, each of `member.remove`
// and `member.add` written only when that line is not yet in the log,
// as `groups remove` and `groups add` log them. A membership the
// target's own group replaces is logged as removed.
const GROUP = {
  name: "group",
  run: async ({ stores, input, state, now, record }) => {
    const { group, dropped } = state.plan;
    const { customer, keeper } = await records(stores, input);
    // The membership from the record, or as `start` kept it.
    const member = customer ? customer.memberGroup
      : state.source?.memberGroup ?? null;
    const since = member?.joinedAt || "";
    const removed = (key) => ({ group: key, action: "member.remove",
      target: input.from, ref: refOfKey(sourceKey(input)),
      before: { group: key }, after: { group: null }, now });

    if (group && member && !isDeepStrictEqual(keeper.memberGroup, member)) {
      await saveCustomer(stores, { ...keeper, memberGroup: member });
    }
    if (group) {
      await auditOnce(stores, record, removed(group), since);
      await auditOnce(stores, record, { group, action: "member.add",
        target: input.into, ref: refOf(input.into),
        before: { group: null }, after: { group }, now }, since);
    }
    if (dropped) await auditOnce(stores, record, removed(dropped), since);

    return {};
  },
};

// 5. Each group the source hosts, hosted by the target, then its
// `host.set` line, as `groups set` logs it, each checked on its own:
// the line is the one from the source to the target. A group is moved
// only while its host is still the source, read afresh, so a host the
// farm set in the window stands and gets no line from the job. One
// already the target is this job's own write, whose line was lost.
const HOSTS = {
  name: "hosts",
  run: async ({ stores, input, state, now, record: job }) => {
    const ref = refOfKey(sourceKey(input));

    for (const key of state.plan.hostOf) {
      const record = await getGroupRecord(stores, key);
      // The source, by its hash: its address may be no longer held.
      const source = record?.host && refOf(record.host) === ref
        ? record.host : input.from;

      if (record?.host === source) {
        await setGroupHost(stores, key, input.into, { now });
      } else if (record?.host !== input.into) {
        continue;
      }

      const lines = await auditLog(stores, key);
      const told = lines.some((e) => e.action === "host.set" && e.refs
        && e.refs["before.host"] === ref
        && e.refs["after.host"] === refOf(input.into));

      if (!told) {
        await audit(stores, { group: key, by: FARM, action: "host.set",
          target: input.into, before: { host: source },
          after: { host: input.into }, now,
          once: onceOf(job, { group: key, action: "host.set" }) });
      }
    }

    return {};
  },
};

// 9a. Each gift card the source bought or claimed, and each pass tied
// to it, the target's (criterion 37): a recipient's address stands as
// typed. Matched by the source's hash, so it runs with the source's
// record gone. The counts are kept with the run that moved them, as
// the perks' are.
const CARDS = {
  name: "cards",
  run: async ({ stores, input, record }) => {
    const moved = await moveCards(stores, hashedAs(record.key), input.into,
      { recipient: false });

    return { out: { cardsMoved: { ...moved, run: record.claim?.run } } };
  },
};

const servicesOf = (ctx) => ({
  news: ctx.drivers.news || newsApi, square: ctx.drivers.square || squareApi,
  fetchImpl: ctx.drivers.fetchImpl || globalThis.fetch,
});

// An outside step whose outcome is kept in `state` as well, for the
// `log` step's line, which a later run writes (step 14).
const kept = (step) => ({
  ...step,
  run: async (ctx) => {
    const result = await step.run(ctx);
    const value = result.hand[step.name];

    return { ...result,
      out: { ...result.out, [step.name]: result.out?.[step.name]
        ?? (typeof value === "number" ? value : String(value)) } };
  },
});

// 12. Resend keeps the target's contact, or makes it from the source's.
// A source whose contact had left the list leaves the target's record
// opted out as `audience sync` would, so no sync is needed after
// (criterion 25).
const RESEND = kept(outsideStep("resend", (ctx) => {
  const { news, fetchImpl } = servicesOf(ctx);

  if (!ctx.input.from) return NO_LONGER_HELD;

  return news.moveContact(ctx.input.from, ctx.input.into, {
    env: ctx.env, fetchImpl, apply: true,
    left: () => resendLeft(ctx.stores, ctx.input.into,
      ctx.now.toISOString(), ctx.now),
  });
}));

// 13. Square loses the source's customer, found by its exact email.
// The moved orders keep the Square ids they name. -> how many went.
const SQUARE = kept(outsideStep("square", async (ctx) => {
  const { square, fetchImpl } = servicesOf(ctx);

  if (!ctx.input.from) return NO_LONGER_HELD;

  const ids = await square.customersByEmail(ctx.input.from, {
    env: ctx.env, fetchImpl,
  });

  for (const id of ids) {
    await square.deleteCustomer(id, { env: ctx.env, fetchImpl });
  }

  return ids.length;
}));

// Whether the store's `create` made `key`, its answer lost or not: a
// lost answer is read back, and the record is this run's when it holds
// the run's id.
const madeHere = async (store, key, value) => {
  try {
    return await store.create(key, value);
  } catch (error) {
    const back = await store.get(key).catch(() => null);

    if (back?.run !== value.run) throw error;

    return true;
  }
};

// The target a merge's audit records name for `email`, a source the
// merge left with no account and no ledger (criterion 29): read whole
// from the target's customer record, found by the record's ref, with
// the day the merge was logged. A record a deletion scrubbed names no
// target. -> { target, at }, or null when `email` is not such a source
const mergedAway = async (stores, email) => {
  const address = String(email || "").trim().toLowerCase();

  if (!address || await getCustomer(stores, address)
    || await liveAt(stores.customers, creditKey(address))) {
    return null;
  }

  const keys = (await stores.orders.list(`merge-log/${addressHash(
    address)}/`)).map(({ key }) => key).sort().reverse();

  for (const key of keys) {
    const record = await stores.orders.get(key);
    const ref = !record?.forgotten && record?.refs?.target;
    const target = ref && (await allCustomers(stores))
      .find((c) => refOf(c.email) === ref);

    if (target) return { target: target.email, at: record.at };
  }

  return null;
};

const DAY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", dateStyle: "long",
});

// A farm grant, or a claim of card `card`, at a source a merge left
// with no account is refused with nothing written, unless `newAddress`
// (the command's --new-address) asks for that address on purpose
// (criterion 29). The words are drafts for James. Throws.
export const refuseMergedAway = async (stores, email, {
  newAddress, card = null,
}) => {
  const found = newAddress ? null : await mergedAway(stores, email);

  if (!found) return;

  const source = String(email).trim().toLowerCase();
  const { target } = found;
  const merged = `${source} was merged into ${target} on ${
    DAY.format(new Date(found.at))} and has no account.`;

  throw new Error(card
    ? `${merged} Card ${card} was not claimed, and its code still works. ` +
      `Run it again with --to ${target} to add it to that account, or ` +
      `add --new-address to add it at ${source}.`
    : `${merged} Nothing was granted. Run it again with ${target} to ` +
      `grant to that account, or add --new-address to grant at ${source}.`);
};

// 14. The one masked `customer.merged` line, while both records still
// stand, so a cut here leaves `recall` its input. The line is a record,
// `merge-log/<key>/<createdAt>` in the orders store, masked with its
// refs as a group's audit line is, so a deletion can scrub it, and
// made by the store's `create`: a rerun's create is refused, so there
// is one per merge. Its shipped copy goes out only when this run made
// the record. Today's fields, each from the step that learned it.
// What each outside step not carried for want of the source's address
// leaves the farm to do by hand, for the notice (criterion 33).
const BY_HAND = { resend: "the Resend contact", square: "the Square customer" };

// The notice's words for a merge that finished without its source's
// record (a draft for James).
// The Square customers the orders now at the target name, by id, for
// a merge in Square the farm may make and nothing waits on (criterion
// 33).
const missingNote = (notCarried, squareIds = []) => "The account at this " +
  "merge's source was gone before the merge finished. The credit, orders " +
  `and groups moved to the target. Not carried: ${notCarried.length
    ? notCarried.map((step) => BY_HAND[step]).join(" and ") : "nothing"
  }.${squareIds.length
    ? ` The orders now at the target name the source's Square customer ` +
      `${squareIds.join(", ")}.` : ""} Nothing more to run.`;

// The Square customer ids the plan's orders name. -> the ids, once each
const squareIdsOf = async (stores, ids) => [...new Set((await Promise.all(
  ids.map((id) => getOrder(stores, id)))).map((order) =>
  order?.square?.customerId).filter(Boolean))];

// The source as the line names it: its address, or once that is no
// longer held its masked form from `shown`, with the ref a deletion
// scrubs by.
const sourceLine = (line, input, state) => (input.from ? line : {
  ...line, record: state.plan.shown?.from?.join("@") ?? null,
  refs: { ...line.refs, record: refOfKey(sourceKey(input)) },
});

// The one `job.merge.source-missing` notice, outside the parks
// (criteria 31 and 33): the key and both addresses masked, as every
// alert of the merge names them, with `note`. `opts` the run's `env`,
// `mail` and `clock`.
// Its mail carries an `Idempotency-Key` from the job's key and the step
// it tells of, so a run that lost its claim as it mailed and the run
// that took over send one email (criterion 35).
const tellMissing = async (stores, record, note, opts, step = "freeze") => {
  const { detail, options } = await noticeOf({ job: MERGE, stores,
    record, opts }, "source-missing", { note });

  await alert(stores, "job.merge.source-missing", detail, { ...options,
    idempotencyKey: `job-merge-${record.key}-${record.createdAt}-${step}` });
};

const LOG = {
  name: "log",
  run: async ({ stores, input, state, by, record, now, env, mail,
    clock }) => {
    const report = planReport(state.plan, { ...input, apply: true });
    // A source whose record is gone (criterion 33), and the steps that
    // could not reach a service for want of its address.
    const sourceMissing = !await sourceRecord(stores, input);
    const notCarried = Object.keys(BY_HAND)
      .filter((step) => state[step] === NO_LONGER_HELD);
    const id = `${record.key}/${record.createdAt}`;
    // The perks this run moved, a rerun's fewer (criterion 1).
    const perks = state.perksMoved?.run === record.claim?.run
      ? state.perksMoved.n : 0;
    const ours = state.cardsMoved?.run === record.claim?.run;
    const line = sourceLine(masked({
      event: "customer.merged", by: by ?? null,
      record: input.from, target: input.into,
      orders: report.orders.length, perks, credit: report.credit,
      supportMessages: report.supportMessages,
      sessionsEnded: report.sessionsEnded,
      signInLinksVoided: report.signInLinksVoided,
      linksRepointed: report.linksRepointed,
      group: report.group, groupDropped: report.groupDropped,
      hostOf: report.hostOf, cart: report.cart,
      cards: ours ? state.cardsMoved.cards : 0,
      passes: ours ? state.cardsMoved.passes : 0,
      resend: maskText(String(state.resend ?? "")),
      square: state.square ?? "",
      ...(sourceMissing ? { sourceMissing, notCarried } : {}),
      id,
    }), input, state);

    if (await madeHere(stores.orders, `merge-log/${id}`, {
      ...line, at: now.toISOString(), run: record.claim.run,
    })) {
      const copy = { ...line };

      delete copy.refs;
      log.info(copy);
      // One notice, from the run that made the line.
      if (sourceMissing) {
        await tellMissing(stores, record, missingNote(notCarried,
          await squareIdsOf(stores, report.orders)),
        { env, mail, clock }, "log");
      }
    }

    return {};
  },
};

// Whether the source's stamp, read by `at`, is later than the target's.
const laterOn = (source, target, at) => Boolean(at(source)
  && (!at(target) || at(source) > at(target)));

// The target with what a write in flight left on the source since the
// job began (criterion 25): `lastOrderAt` and `interaction` when the
// source's is later, and a withdrawal of consent with its event and
// `resendLeftAt`, which wins over the target's own subscription. A
// subscription is never carried. -> { record, carried: [names] }
const carriedOver = (source, target, consentAt) => {
  const record = { ...target };
  const carried = [];

  for (const [field, at] of [["lastOrderAt", (r) => r.lastOrderAt],
    ["interaction", (r) => r.interaction?.at]]) {
    if (laterOn(source, target, at)) {
      record[field] = source[field];
      carried.push(field);
    }
  }
  if (source.marketing !== true && source.marketingAt
    && source.marketingAt !== consentAt && record.marketing === true) {
    const out = [...(source.consent || [])].reverse()
      .find((e) => e.action === "out");

    Object.assign(record, {
      marketing: false, marketingAt: source.marketingAt,
      marketingSource: source.marketingSource,
      consent: [...(record.consent || []), ...out ? [out] : []],
    });
    carried.push("marketing");
  }
  if (source.resendLeftAt && source.resendLeftAt !== record.resendLeftAt
    && (!record.resendLeftAt || source.resendLeftAt > record.resendLeftAt)) {
    record.resendLeftAt = source.resendLeftAt;
    carried.push("resendLeftAt");
  }

  return { record, carried };
};

// What a write in flight left on the source, onto the target, logged
// by name without its value.
const carry = async (stores, input, state) => {
  const [source, target] = await Promise.all([
    sourceRecord(stores, input), getCustomer(stores, input.into)]);

  if (!source || !target) return;

  const { record, carried } = carriedOver(source, target,
    state.consentAt ?? null);

  if (!carried.length) return;
  await saveCustomer(stores, record);
  log.info({ event: "merge.carried", by: "job",
    record: maskEmail(input.into), fields: carried });
};

// 15. The source's record ends, its cart and member-id index with it,
// by a swap to a tombstone on the etag read before the fence, never a
// delete (base property 38), and only the record `start` read, by its
// birth, so a new account made at the freed source is never touched.
// The source has been closed since `freeze` started (criterion 15), so
// nothing was made there meanwhile. Its start is written first
// (`outside`): a swap whose answer was lost leaves `recall` to end the
// job `finished` (criterion 19).
const DROP_RECORD = {
  name: "drop-record",
  outside: true,
  run: async ({ stores, input, state, record, now }) => {
    // What landed on the source carried over first, then any cart left
    // ends as a tombstone by a swap, never a delete (base property 38).
    await carry(stores, input, state);
    await (input.from ? endAddressed(stores.customers, "cart", input.from,
      { by: "merge", now })
      : endKey(stores.customers, `cart/${sourceKey(input)}`,
        { by: "merge", now }));
    if (input.from) {
      const born = state.source?.born;

      await endCustomer(stores, input.from, { by: "merge", now,
        still: (stood) => !born || birthOf(stood) === born });
    }
    // The last step lets go of the party lock (criterion 27).
    await freeParty(stores, record);

    return {};
  },
};

// The source's records found by its hash alone, for a step whose
// address is no longer held (criterion 33): its help messages, its
// sign-in records, each read and kept only while it names an address
// of that hash, and its cart.
const supportByKey = (stores, key) => stores.customers.list(`support/${key}/`);
const authByKey = async (stores, key) => {
  const base = `${INDEX}${refOfKey(key)}/`;
  const keys = (await stores.auth.list(base))
    .map(({ key: k }) => k.slice(base.length));
  const found = await Promise.all(keys.map(async (k) => ({
    key: k, value: await stores.auth.get(k),
  })));

  return found.filter(({ value }) => namedBy(value)
    .some((email) => addressHash(email) === key));
};

// Each step after `drop-ledger`'s start that reads the source by its
// address, in its form for a source no longer held: by its hash.
const BY_KEY = {
  freeze: async () => ({}),
  copy: async () => ({}),
  "drop-ledger": async ({ stores, input, record }) => {
    await dropMovedLedger(stores, null, input.into,
      { fromKey: record.key, movingRun: record.createdAt, by: record.name });

    return {};
  },
  // An order under the source would have given `recall` its address.
  orders: async () => ({}),
  support: async ({ stores, input }) => {
    await moveSupport(stores, await supportByKey(stores, input.fromKey),
      input.into);

    return {};
  },
  auth: async ({ stores, input }) => {
    const auth = await authByKey(stores, input.fromKey);

    await moveAuth(stores, auth, input.into, { spent: ["news/"] });

    return { out: authCounts(auth) };
  },
  cart: async ({ stores, input, state }) => {
    const cart = await liveAt(stores.customers, `cart/${input.fromKey}`);

    if (cart && state.plan.cart && !await getCartOf(stores, input.into)) {
      await stores.customers.set(cartKey(input.into), cart);
    }

    return {};
  },
};
const byKey = (step) => (Object.hasOwn(BY_KEY, step.name)
  ? { ...step, run: (ctx) => (ctx.input.from ? step.run(ctx)
    : BY_KEY[step.name](ctx)) }
  : step);

// The source's whole address once its record is gone: its frozen
// ledger's, held from `freeze` until `drop-ledger`, then an order's
// indexed under its hash. -> the address, or null when none holds it
const heldAddress = async (stores, key) => {
  const ledger = await liveAt(stores.customers, `credit/${key}`);

  if (ledger?.email && addressHash(ledger.email) === key) return ledger.email;
  for (const { key: index } of await stores.orders.list(`by-email/${key}/`)) {
    const order = await stores.orders.get(`order/${index.split("/").pop()}`);
    const email = order?.customer?.email;

    if (email && addressHash(email) === key) {
      return String(email).trim().toLowerCase();
    }
  }

  return null;
};

// Whether any step of the record has begun or is done.
const begun = (record) => Object.values(record.steps)
  .some((s) => s.startedAt || s.doneAt);

// The words of the notice for a source gone before `freeze` began
// (criterion 31, a draft for James).
const UNSTARTED_NOTE = "The account at this merge's source was gone " +
  "before the merge began. Nothing moved, and the merge has ended. " +
  "Nothing more to run.";

// Both customer records hold the addresses until `drop-record`. A
// record no step of which has begun has moved nothing: with either
// record gone it ends `unstarted`, the farm told of a source gone
// (criterion 31). From `freeze`'s start the merge finishes without
// the source's record (criterion 33), its address from `heldAddress`
// or none.
const recalled = async (stores, record, opts) => {
  const [old, keeper] = await Promise.all([
    liveAt(stores.customers, `customer/${record.key}`),
    liveAt(stores.customers, `customer/${record.subject.into}`),
  ]);

  if (old && keeper) return { from: old.email, into: keeper.email };
  if (!old && keeper && record.steps["drop-record"]?.startedAt) {
    return { end: "finished" };
  }
  if (!begun(record)) {
    if (!old && opts.clock) {
      await tellMissing(stores, record, UNSTARTED_NOTE, opts);
    }

    return { end: "unstarted" };
  }
  if (!keeper) return null;

  return { from: await heldAddress(stores, record.key), into: keeper.email,
    fromKey: record.key };
};

// Any end `recall` gives lets go of the party lock first, only locks
// that hold its own path and `createdAt`: a cut here leaves one a
// later `start` takes over (criterion 31).
const recall = async (stores, record, opts = {}) => {
  const input = await recalled(stores, record, opts);

  if (input && Object.hasOwn(input, "end")) await freeParty(stores, record);

  return input;
};

// An address masked by the house rule (lib/mask.mjs), kept as its two
// parts: a record holds no `@` (Masking), and `facts` joins them.
const partsOf = (email) => maskEmail(email).split("@");

// What every park's alert names: the two addresses masked, from the
// plan's `shown`, fixed at `start` (criterion 30). A record from
// before `shown` reads them where a record still holds each, a source
// whose customer record is gone off its frozen ledger.
const facts = async (stores, record) => {
  const shown = record.state?.plan?.shown;

  if (shown) {
    return { from: shown.from.join("@"), into: shown.into.join("@") };
  }

  const [old, keeper, ledger] = await Promise.all([
    liveAt(stores.customers, `customer/${record.key}`),
    liveAt(stores.customers, `customer/${record.subject.into}`),
    liveAt(stores.customers, `credit/${record.key}`),
  ]);
  const from = old?.email ?? ledger?.email;

  return { from: from ? maskEmail(from) : null,
    into: keeper ? maskEmail(keeper.email) : null };
};

// 1. The freeze, its start written first (`outside`): from that moment
// the source is closed (lib/closed-address.mjs, criterion 15), whether
// or not the freeze's answer comes back.
// A source whose record is gone before it begins ends the merge
// `unstarted`, the farm told, as `recall` ends it (criterion 31).
const FREEZE = {
  ...ledgerSteps("merge", ends)[0],
  outside: true,
  before: async ({ stores, input, record, env, mail, clock }) => {
    if (!await sourceRecord(stores, input)) {
      await tellMissing(stores, record, UNSTARTED_NOTE,
        { env, mail, clock });
      throw new End("unstarted");
    }
  },
};

// Whether `freeze` has written a ledger for this merge: the source
// frozen `movingBy: "merge"` toward the target, the target marked
// `movingFrom` the source, or an empty source's `credit-moved/` mark
// toward the target.
// A read that fails throws, so the drop refuses (criterion 32).
const frozeHere = async (stores, { key, subject }) => {
  const read = (name) => liveAt(stores.customers, name);
  const [source, target, mark] = await Promise.all([read(`credit/${key}`),
    read(`credit/${subject.into}`), read(`credit-moved/${key}`)]);
  const toward = (email) => Boolean(email)
    && addressHash(email) === subject.into;

  return Boolean((source?.movingBy === "merge" && toward(source.movingTo))
    || target?.movingFrom === key || toward(mark?.to));
};

// What a drop heals, read once the record has ended: a ledger a stale
// run of this merge wrote between the drop's first read and its end,
// a mark whose job is over (criteria 32 and 36), in the farm's words
// (a draft for James).
const HEALED = {
  movingTo: "the ledger thawed",
  movingFrom: "the target's mark cleared",
};
const healDropped = async (stores, { key, subject }) => {
  const said = [];

  for (const hash of [key, subject.into]) {
    const ledger = await liveAt(stores.customers, `credit/${hash}`);
    const done = ledger?.email
      ? await healMarks(stores, ledger.email, { by: "drop" }) : [];

    if (done.length) {
      said.push("A run of this merge that had stopped wrote to " +
        `${maskEmail(ledger.email)} as it was dropped. That change is ` +
        `taken back: ${done.map((mark) => HEALED[mark]).join(" and ")}.`);
    }
  }

  return said.length ? [...said, "Nothing else changed."].join(" ") : null;
};

// A merge's first outside write has landed once `freeze` has written a
// ledger, or `freeze` is done or a later step begun: a drop from then
// on would leave the work half done. A start mark on `freeze` with
// nothing written is a clean drop (criterion 32, base property 37; a
// draft for James). Read again once the drop has ended the record, it
// heals what a stale run landed in between.
const undroppable = async (record, stores) => {
  if (record.end) return healDropped(stores, record);

  const { freeze, ...rest } = record.steps ?? {};
  const past = freeze?.doneAt || Object.values(rest)
    .some((s) => s?.startedAt || s?.doneAt)
    || (freeze?.startedAt && await frozeHere(stores, record));

  return past ? "This merge has started moving one account into " +
    "another, and dropping it would leave it half done. Nothing " +
    `changed. Run bin/nff jobs resume merge ${record.key} to finish ` +
    "it." : null;
};

export const MERGE = defineJob({
  name: "merge",
  // Its steps' writes and calls pass the fence (base property 38).
  fence: true,
  key: (input) => sourceKey(input),
  subject: (input) => ({
    from: sourceKey(input), into: addressHash(input.into),
  }),
  start,
  steps: [
    FREEZE, PERKS, CLEAR_PERKS, GROUP, HOSTS,
    ...ledgerSteps("merge", ends).slice(1),
    ordersStep(ends, "customer merged"), CARDS, supportStep(ends),
    authStep(ends, { spent: ["news/"] }),
    cartStep(ends, async ({ state }) => state.plan.cart),
    RESEND, SQUARE, LOG, DROP_RECORD,
  ].map(byKey),
  recall,
  // A refusal or an end lets go of the party lock (criterion 27).
  release: ({ stores, record }) => freeParty(stores, record),
  parks: ["move-refused"],
  facts,
  rerun: "bin/nff jobs resume merge <key>",
  // A source gone is told once the merge ends, with nothing more to
  // run, so its notice offers no rerun.
  reruns: { "source-missing": null },
  undroppable,
});
