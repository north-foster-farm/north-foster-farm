// The email change and the farm's rename on the job base
// (docs/resumable-jobs.md, "Email change and the farm's rename"): one
// job, `rename`, keyed on the old address's hash, which the customer's
// link (lib/email-change.mjs) and `bin/nff customers rename --apply`
// both run through admin.renameCustomer, and which the jobs finish when
// either is cut short. Its input is `{ from, to, notify }`, held in
// memory: the record keeps the two addresses only as hashes, and the
// customer records hold them from `record` to `drop-record`, which is
// how `recall` finds them.

import { createHash } from "node:crypto";

import { moveCards, sameAs } from "./account-cards.mjs";
import {
  addressHash, listLatest, liveAt, liveTagged,
} from "./address-key.mjs";
import {
  cartOnce, cartStep, authStep, ledgerSteps, ordersStep,
  outsideStep, refuseVenmo, supportStep,
} from "./account-move.mjs";
import { putAuth } from "./auth-records.mjs";
import { sessionKey, sessionRef } from "./auth.mjs";
import { closedBy } from "./closed-address.mjs";
import { checkFreeze, creditKey } from "./credit.mjs";
import { audit, auditLog, refOf } from "./group-log.mjs";
import { GROUPS, getGroupRecord, setGroupHost } from "./groups.mjs";
import { alert } from "./health.mjs";
import {
  End, Park, Refuse, defineJob, noticeOf, readJob, runJob,
} from "./job-base.mjs";
import { log } from "./log.mjs";
import { freeParty, partyOf, underParty } from "./move-party.mjs";
import { sendMail } from "./mail.mjs";
import { maskEmail, maskText } from "./mask.mjs";
import * as newsApi from "./news.mjs";
import {
  birthOf, createCustomer, customerKey, endCustomer, getCustomer,
  ordersFor,
  saveCustomer,
} from "./records.mjs";
import { mailLinks } from "./site.mjs";
import * as squareApi from "./square.mjs";
import { emailChanged } from "./templates.mjs";

const ends = ({ from, to }) => ({ from, to });

// A record as the rename writes it at the new address, for comparing:
// its consent log aside, the one part saveCustomer may add to.
const moved = (record, email) => {
  const rest = { ...record, email };

  delete rest.consent;
  delete rest.renamedFrom;
  delete rest.renamedBy;
  delete rest.renamedJob;
  delete rest.renamedEtag;
  delete rest.renamedBase;

  return JSON.stringify(Object.keys(rest).sort()
    .map((name) => [name, rest[name]]));
};

// A record at the new address this job wrote: the old one's but for
// its address, consent log and mark. Any other is another account's.
const ours = (there, old, to) => Boolean(old)
  && moved(there, to) === moved(old, to);

// The session that followed the change's link (`input.session`, its
// id, in memory only), moved to the new address: from the moment the
// new record stands the old address is closed, and this is the one
// session that opens the account there (criterion 24). One the job
// meets at another address is left alone.
const moveSession = async (stores, { session, from, to }) => {
  if (!session) return;

  const key = sessionKey(session);
  const value = await stores.auth.get(key);

  if (value && value.email === from) {
    await putAuth(stores, key, { ...value, email: to }, { before: value });
  }
};

// 1. The new customer record, the old one's with the new address,
// written by `create`, so of two renames into one address exactly one
// wins (criterion 21). It carries the job's mark, `renamedBy`, the
// record's `createdAt`, with its key, `renamedJob`, since two renames
// started in one millisecond share a `createdAt` (criterion 37), until
// `drop-record`: one there already that
// holds it is the rerun's, whatever has been written to either record
// since, and any other refuses before anything has moved. Then the
// change's own session moves with it; until it does, the state's
// `session` lets lib/auth.mjs move it on its next request.
const RECORD = {
  name: "record",
  // Its start is written first: the old address is closed from then,
  // once the new record stands (lib/closed-address.mjs).
  outside: true,
  run: async ({ stores, input, record }) => {
    const old = await getCustomer(stores, input.from);
    const there = await getCustomer(stores, input.to);
    const mine = (found) => found?.renamedBy === record.createdAt
      && found.renamedJob === record.key;

    if (there && !mine(there)) throw new Refuse("taken");
    if (!old) throw new Error("No such customer.");
    // Written again on a rerun, as it stands, so its member-id index is
    // too: what the window wrote to it since (an order's) is kept.
    if (there) {
      await saveCustomer(stores, there);
    } else if (!await createCustomer(stores, {
      ...old, email: input.to, renamedBy: record.createdAt,
      renamedJob: record.key,
      // What it copied, hashed, written with it, for `drop-record` to
      // carry what a write in flight changes on the old record since
      // (criterion 32).
      renamedBase: baseOf(old),
    })) {
      if (!mine(await getCustomer(stores, input.to))) {
        throw new Refuse("taken");
      }
    }
    await moveSession(stores, input);

    return {};
  },
};

// Each gift card naming the old address, as its buyer, its recipient
// or its claimer, and each pass tied to it, names the new one, so it is
// emailed to the new inbox and nothing is left at the old address
// (criteria 26 and 39, lib/account-cards.mjs). A card bought in the
// window names the new one from its sale (netlify/functions/
// orders.mjs). Each is a swap, and a rerun finds none left.
const CARDS = {
  name: "cards",
  run: async ({ stores, input }) => {
    await moveCards(stores, sameAs(input.from), input.to,
      { recipient: true });

    return {};
  },
};

// The groups the address hosts, as `start` found them.
const hostedBy = async (stores, email) => {
  const hosted = [];

  for (const { key } of GROUPS) {
    if ((await getGroupRecord(stores, key))?.host === email) hosted.push(key);
  }

  return hosted;
};

// Whether this job logged the group's host set to `to`.
const hostLogged = async (stores, key, to, since) => (await auditLog(stores,
  key)).some((e) => e.action === "host.set" && e.refs?.target === refOf(to)
  && String(e.at) >= since);

// A group the old address hosts names the new one, logged as `groups
// set` logs it, once: a rerun finds the line written (criterion 36).
// Only a host still the old address moves: one the farm set in the
// window stands, and its own line names what it replaced. A host
// already the new address is this step's write whose line was lost.
const HOSTS = {
  name: "hosts",
  run: async ({ stores, input, state, record, now }) => {
    for (const key of state.hosted ?? await hostedBy(stores, input.from)) {
      if (await hostLogged(stores, key, input.to, record.createdAt)) continue;

      const host = (await getGroupRecord(stores, key))?.host;

      if (host !== input.from && host !== input.to) continue;
      if (host === input.from) {
        await setGroupHost(stores, key, input.to, { now });
      }
      await audit(stores, { group: key, by: { role: "farm" },
        action: "host.set", target: input.to,
        before: { host: input.from }, after: { host: input.to }, now,
        // Keyed on the job, so a stale run's line and its takeover's are
        // one (lib/group-log.mjs audit's `once`).
        once: { at: record.createdAt, seed: [record.key, record.createdAt,
          key, "host.set"].join("/") } });
    }

    return {};
  },
};

// 8. The address's email-change limit follows it (#240).
const LIMITS = {
  name: "limits",
  run: async ({ stores, input }) => {
    const spent = await stores.auth.get(`change-rate/${input.from}`);

    if (spent) {
      await stores.auth.set(`change-rate/${input.to}`, spent);
      await stores.auth.delete(`change-rate/${input.from}`);
    }

    return {};
  },
};

const servicesOf = (ctx) => ({
  news: ctx.drivers.news || newsApi, square: ctx.drivers.square || squareApi,
  fetchImpl: ctx.drivers.fetchImpl || globalThis.fetch,
});

const RESEND = outsideStep("resend", (ctx) => {
  const { news, fetchImpl } = servicesOf(ctx);

  return news.moveContact(ctx.input.from, ctx.input.to, {
    env: ctx.env, fetchImpl, apply: true,
  });
});

const SQUARE = outsideStep("square", (ctx) => {
  const { square, fetchImpl } = servicesOf(ctx);

  return square.renameCustomerEmail(ctx.input.from, ctx.input.to, {
    env: ctx.env, fetchImpl, apply: true,
  });
});

// 12. The old address told, for the customer's own change: once, under
// a key from the record, so a rerun's email is the same email. A
// failure is logged and is the step's outcome.
const NOTIFY = {
  name: "notify",
  outside: true,
  run: async ({ input, record, env, mail }) => {
    if (!record.terms.notify) return {};
    try {
      await (mail || sendMail)({
        to: input.from,
        idempotencyKey: `email-changed-${record.createdAt}`,
        ...emailChanged(input.from, input.to, { links: mailLinks(env) }),
      }, { env });
    } catch (error) {
      log.warn({ event: "email.change_notice_failed",
        error: maskText(error && error.message) });
    }

    return {};
  },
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

// The old record's end: swapped to a tombstone on the etag this step
// read it with (`own`), never deleted (base property 38). One that
// fails with the record still there, or whose swap another write won,
// takes `renamedEtag` off the new record first, so the rerun reads
// whatever has landed on the old one since as Pat's. One whose answer
// was lost stops the step all the same, for `recall` (criterion 28).
const dropOld = async (stores, { from, to }, record, { own, now }) => {
  try {
    if (!await endCustomer(stores, from, { by: "rename", found: own,
      now })) {
      throw new Error("The old record changed while the rename ended it. " +
        "Nothing changed. The jobs try again.");
    }
  } catch (error) {
    if (await getCustomer(stores, from)) {
      const rest = { ...record };

      delete rest.renamedEtag;
      await saveCustomer(stores, { ...rest, email: to });
    }
    throw error;
  }
};

// The record at `email` saved without its marks, `renamedFrom`,
// `renamedBy`, `renamedJob` or `renamedEtag`.
const unmarkedOf = (record) => {
  const rest = { ...record };

  delete rest.renamedFrom;
  delete rest.renamedBy;
  delete rest.renamedJob;
  delete rest.renamedEtag;
  delete rest.renamedBase;

  return rest;
};

const unmark = (stores, record) => saveCustomer(stores, unmarkedOf(record));

// The job's own tag cleared off the new record by a swap on the etag it
// was read with, only while it is still this job's (criterion 28), so a
// write landed since is never undone.
const untag = async (stores, record) => {
  const key = `customer/${record.subject.to}`;
  const found = await liveTagged(stores.customers, key);

  if (found?.value?.renamedBy !== record.createdAt
    || found.value.renamedJob !== record.key) return;
  await stores.customers.swap(key, unmarkedOf(found.value), found.etag);
};

// Whether a record still carries a rename's mark.
const marked = (record) => Boolean(record
  && (record.renamedFrom || record.renamedBy));

// Whether the old record's stamp, read by `at`, is later than the new
// one's.
const laterOn = (old, mine, at) => Boolean(at(old)
  && (!at(mine) || at(old) > at(mine)));

// The fields no general rule carries: the address and the job's marks,
// consent (`carryConsent`), and the three a later order carries.
const OWN_RULE = new Set(["email", "consent", "marketing", "marketingAt",
  "marketingSource", "resendLeftAt", "renamedFrom", "renamedBy",
  "renamedJob", "renamedEtag", "renamedBase", "lastOrderAt", "phone",
  "interaction"]);

// A field's value as `state.base` holds it: a hash, so the record holds
// no address or name.
const hashOf = (value) => createHash("sha256")
  .update(JSON.stringify(value ?? null)).digest("hex").slice(0, 24);

// Each field of the old record as `record` copied it, hashed.
const baseOf = (old) => ({
  ...Object.fromEntries(Object.keys(old)
    .filter((field) => !OWN_RULE.has(field))
    .map((field) => [field, hashOf(old[field])])),
  marketingAt: hashOf(old.marketingAt),
});

// A withdrawal that landed on the old record since `record` (criterion
// 34): carried with its consent log event and `resendLeftAt`, whichever
// record is later, since opted out wins. A subscription never is.
const carryConsent = (old, record, base, carried) => {
  const left = old.resendLeftAt && old.resendLeftAt !== record.resendLeftAt
    && (!record.resendLeftAt || old.resendLeftAt > record.resendLeftAt);

  if (left) {
    record.resendLeftAt = old.resendLeftAt;
    carried.push("resendLeftAt");
  }
  if (old.marketing === true || hashOf(old.marketingAt) === base.marketingAt
    || record.marketing !== true) {
    return;
  }

  const out = [...(old.consent || [])].reverse()
    .find((e) => e.action === "out");

  Object.assign(record, {
    marketing: false, marketingAt: old.marketingAt,
    marketingSource: old.marketingSource,
    consent: [...(record.consent || []), ...out ? [out] : []],
  });
  carried.push("marketing");
};

// The new record with what a write in flight left on the old one when
// the new one stood (#1044 criterion 32), by `state.base`'s hashes:
// `lastOrderAt`, and `phone` with it, when the old one's order is
// later, `interaction` when the old one's is later, a withdrawal of
// consent, and any other field only the old record changed, the new
// record's standing where both did. -> { record, carried: [names] }
const carriedOver = (old, there, base = null) => {
  const record = { ...there };
  const carried = [];
  // A rename cut before `record` kept a base carries the three alone.
  const fields = base ? new Set([...Object.keys(old), ...Object.keys(base)])
    : [];

  for (const field of fields) {
    if (OWN_RULE.has(field)) continue;

    const was = base[field] ?? hashOf(undefined);

    if (hashOf(old[field]) !== was && hashOf(there[field]) === was) {
      record[field] = old[field];
      carried.push(field);
    }
  }
  if (base) carryConsent(old, record, base, carried);
  if (laterOn(old, there, (r) => r.lastOrderAt)) {
    record.lastOrderAt = old.lastOrderAt;
    carried.push("lastOrderAt");
    if (old.phone) {
      record.phone = old.phone;
      carried.push("phone");
    }
  }
  if (laterOn(old, there, (r) => r.interaction?.at)) {
    record.interaction = old.interaction;
    carried.push("interaction");
  }

  return { record, carried };
};

// A record's birth, as its copy keeps it: its `createdAt` and its
// first consent event. A write in flight writes the record it read, so
// it keeps them; a stranger's sign-up has its own. -> a hash, or null
// for a record that holds neither
// Whether the record at the old address is Pat's, by the new record
// copied from it.
const pats = (old, there) => Boolean(birthOf(there))
  && birthOf(old) === birthOf(there);

// The old record, read with its etag, unless it is a stranger's: a
// record made at the old address after this step's delete landed and
// its answer was lost. The new record holds the etag the old one had
// when this step first read it (`renamedEtag`) until the delete is
// known to have failed: one with another etag is Pat's only when a
// write in flight made it, by its birth. -> the old record, or null
const ownOld = async (stores, from, there) => {
  const found = await liveTagged(stores.customers, customerKey(from));
  const old = found ? found.value : await getCustomer(stores, from);
  const etag = found ? found.etag : null;

  if (!old) return null;
  if (Object.hasOwn(there, "renamedEtag") && there.renamedEtag !== etag
    && !pats(old, there)) {
    return null;
  }

  return { old, etag };
};

// The old record made again by a write in flight after the delete:
// Pat's by its birth, else a stranger's, left alone.
const strayOld = async (stores, { from, to }, there, now) => {
  const old = await getCustomer(stores, from);

  if (!old || !pats(old, there)) return;

  const record = { ...there };
  const carried = [];

  carryConsent(old, record, {}, carried);
  if (carried.length) {
    await saveCustomer(stores, record);
    log.info({ event: "rename.carried", by: "job", record: maskEmail(to),
      fields: carried });
  }
  await endCustomer(stores, from, { by: "rename", now, still: (stood) =>
    pats(stood, there) });
};

// 13. The old record goes, its member-id index with it, once what a
// write in flight left on it is carried over to the new one (criterion
// 32). Its cart goes to the new address unless that has one, and the
// new record's marks go last. The old address has been closed since
// `record` (criterion 23), so nothing was made there since the steps
// before ran. Its start is written first (`outside`): a delete whose
// answer was lost leaves `recall` to end the job `finished`
// (criterion 28), and a record made at the old address after it, whose
// etag is not the one the new record holds, is never read or deleted.
const DROP_RECORD = {
  name: "drop-record",
  outside: true,
  run: async ({ stores, input, again, now }) => {
    const there = await getCustomer(stores, input.to);

    if (!there) return {};
    // Its mark is cleared last, so a rerun that finds none is done, but
    // for a write in flight that landed on the old record after its
    // delete: Pat's, made when the new record's copy was, its
    // withdrawal carried and the record deleted again (criterion 34).
    if (again && !marked(there)) {
      await strayOld(stores, input, there, now);

      return {};
    }

    const own = await ownOld(stores, input.from, there);

    if (own) {
      const { record, carried } = carriedOver(own.old, there,
        there.renamedBase);

      await cartOnce(stores, input.from, input.to,
        { by: "rename", now });
      await settled(() => saveCustomer(stores,
        { ...record, renamedEtag: own.etag }), async () =>
        (await getCustomer(stores, input.to))?.renamedEtag === own.etag);
      if (carried.length) {
        log.info({ event: "rename.carried", by: "job",
          record: maskEmail(input.to), fields: carried });
      }
      await dropOld(stores, input, record, { now,
        own: own.etag ? { value: own.old, etag: own.etag } : null });
      await settled(() => unmark(stores, record), async () =>
        !marked(await getCustomer(stores, input.to)));
    } else {
      await unmark(stores, there);
    }

    return {};
  },
};

// A party to another live move, met by the lock or the read: `closing`
// for a deletion, `taken` at the new address and `running` at the old
// (the merge's matrix, criterion 27).
const refuseParty = (party) => {
  if (party?.job === "deletion") {
    throw new Refuse("closing", { side: party.side });
  }
  if (party) {
    throw party.side ? new Refuse("taken")
      : new Refuse("running", { job: party.job });
  }
};

// The last step, then the party lock let go (criterion 27).
const freedAfter = (step) => ({
  ...step,
  run: async (ctx) => {
    const answer = await step.run(ctx);

    await freeParty(ctx.stores, ctx.record);

    return answer;
  },
});

// Whether a ledger or an order stands at `email`: made there since a
// rename from it finished, so a rerun is no longer that rename.
const heldAt = async (stores, email) => Boolean(
  (await liveAt(stores.customers, creditKey(email)))
  || (await ordersFor(stores, email)).length);

// Today's refusals, read only, before anything moves. The caller's
// words for each are its own (admin.renameCustomer). A rename whose old
// record is gone and whose new one stands is done already, but only
// while no ledger or order stands at the old address either: one there
// is refused `no-customer`, today's words (criterion 14). An old
// address that is a party to another live move is refused `running`,
// a new one `taken`, as the merge's matrix has it, and either `closing`
// for a deletion, `side` 0 for the old address and 1 for the new
// (criterion 37, lib/move-party.mjs). A new address another rename
// holds is that rename's record or closed, so taken above, or not
// yet written: then `record`'s create decides between the two
// (criterion 21). Under its record, `start` first takes the party lock
// on both addresses, as the merge's does (its criterion 27): from then
// no other move can change what the rest reads. Read ahead with no
// record (admin.refuseRenameAhead), it is not taken. A refusal or an
// end lets go of the lock (`release`).
const readAhead = async ({ stores, input, record }) => {
  const old = await getCustomer(stores, input.from);
  const there = await getCustomer(stores, input.to);

  if (!old) {
    throw there && !await heldAt(stores, input.from) ? new End("already")
      : new Refuse("no-customer");
  }
  // A closed address (lib/closed-address.mjs) is taken (criterion 27).
  if (there || await closedBy(stores, input.to)) throw new Refuse("taken");

  refuseParty(await partyOf(stores, [input.from,
    [input.to, { jobs: ["merge", "deletion"] }]], { self: record ?? null }));
  await refuseVenmo(stores, input.from).catch(() => {
    throw new Refuse("venmo");
  });
  await checkFreeze(stores, input.from, input.to).catch(() => {
    throw new Refuse("frozen");
  });

  // The change's own session, by the hash of its id, never the id: the
  // one session lib/auth.mjs opens at the new address in the window.
  return { out: {
    hosted: await hostedBy(stores, input.from),
    ...input.session ? { session: sessionRef(input.session) } : {},
  } };
};
const start = (ctx) => (ctx.record
  ? underParty(ctx.stores, ctx.record, [[ctx.input.from, "from"],
    [ctx.input.to, "to"]], { refuse: refuseParty,
    read: () => readAhead(ctx), clock: ctx.clock })
  : readAhead(ctx));

// A rename cut short under today's order (ledger, orders, record): its
// new record marked with the old address's hash. It is taken on only
// when the record at the old address is the marked copy's (criterion
// 20). Any other there is a stranger's: nothing moves, the mark is
// cleared, and the farm is told (A stale mark).
const adopt = async ({ stores, input }) => {
  const there = await getCustomer(stores, input.to);

  if (!there || there.renamedFrom !== refOf(input.from)) return null;
  if (!ours(there, await getCustomer(stores, input.from), input.to)) {
    await unmark(stores, there);
    throw new Park("stale-mark");
  }

  return { out: {}, done: ["record", "freeze", "copy", "drop-ledger",
    "orders"] };
};

// The sweep's hold on a record (`recallAfter`): today's `PAGE_GRACE`,
// so a customer's change cut short is the customer's to retry first.
const RECALL_AFTER = 10 * 60_000;

// Both customer records hold the addresses from `record` to
// `drop-record`. A record whose `record` step never finished has moved
// nothing and its input cannot be rebuilt, since it holds only hashes:
// it ends `unstarted` (A record cut before it began). One whose
// `drop-record` started, its old record gone and its new one standing,
// lost the delete's answer: everything has moved, and it ends
// `finished` with nothing more done (criterion 28).
const recalled = async (stores, record, { resume } = {}) => {
  const [old, next] = await Promise.all([
    liveAt(stores.customers, `customer/${record.key}`),
    liveAt(stores.customers, `customer/${record.subject.to}`),
  ]);

  if (old && next) {
    return { from: old.email, to: next.email, notify: record.terms.notify };
  }
  if (!old && next && record.steps["drop-record"]?.startedAt) {
    // A run cut between the old record's end and its mark's clear left
    // the new record tagged. The jobs run and the farm's resume alike
    // clear the job's own tag by a guarded swap, as that run would
    // have, and do nothing more (criterion 28).
    await untag(stores, record);

    return { end: "finished" };
  }
  // The old record gone before `drop-record`: nothing on record names
  // the old address, so the jobs tell it stuck, and the farm's resume by
  // the key alone ends it `finished` with what moved (criterion 25).
  // Its Resend contact and Square customer stay as they were.
  if (!old && next && resume && record.steps.record?.doneAt) {
    return { end: "finished" };
  }

  return record.steps.record?.doneAt ? null : { end: "unstarted" };
};

// Every end `recall` answers lets go of the record's locks first, only
// those that hold its own path and `createdAt`, so a move ended by its
// recall, by the jobs run or a deletion's `land`, holds no address
// (the merge's criterion 31). A cut here leaves one a later `start`
// takes over.
const recall = async (stores, record, opts = {}) => {
  const input = await recalled(stores, record, opts);

  if (input && Object.hasOwn(input, "end")) await freeParty(stores, record);

  return input;
};

// What every park's alert names: the two addresses, masked, where a
// record still holds each.
const facts = async (stores, record) => {
  const [old, next] = await Promise.all([
    liveAt(stores.customers, `customer/${record.key}`),
    liveAt(stores.customers, `customer/${record.subject.to}`),
  ]);

  return { from: old ? maskEmail(old.email) : null,
    to: next ? maskEmail(next.email) : null };
};

// Whether the rename has written outside its record: its tagged new
// record stands, or a step after `record` has begun or been marked
// done. A start mark on `record` alone, its `create` not landed, is a
// clean drop (criterion 38, base property 37).
const pastRecord = async (record, stores) => {
  const { record: first, ...rest } = record.steps ?? {};

  if (first?.doneAt || Object.values(rest)
    .some((s) => s?.startedAt || s?.doneAt)) return true;
  if (!first?.startedAt) return false;

  const there = await liveAt(stores.customers, `customer/${record.subject.to}`)
    .catch(() => null);

  return Boolean(there && there.renamedBy === record.createdAt
    && there.renamedJob === record.key);
};

export const RENAME = defineJob({
  name: "rename",
  // Its steps' writes and calls pass the fence (base property 38).
  fence: true,
  key: ({ from }) => addressHash(from),
  subject: ({ from, to }) => ({ from: addressHash(from), to: addressHash(to) }),
  terms: ({ notify }) => ({ notify: notify === true }),
  // One claim for every run of the address's rename: the farm's rerun
  // finishes the customer's change, which keeps its notice.
  matches: () => true,
  adopt,
  start,
  steps: [
    RECORD, ...ledgerSteps("rename", ends),
    ordersStep(ends, "email changed"), CARDS, HOSTS, supportStep(ends),
    authStep(ends, { spent: ["news/"] }),
    LIMITS, cartStep(ends), RESEND, SQUARE, NOTIFY, freedAfter(DROP_RECORD),
  ],
  recall,
  // A refusal or an end lets go of the party lock (criterion 27).
  release: ({ stores, record }) => freeParty(stores, record),
  recallAfter: RECALL_AFTER,
  parks: ["move-refused", "stale-mark"],
  facts,
  // The key alone reruns it (criterion 25): the addresses the alert
  // masks are never needed. A stale mark's guide drops the job, since
  // nothing is left to move, so its alert offers no rerun.
  rerun: "bin/nff jobs resume rename <key>",
  reruns: { "stale-mark": null },
  undroppable: async (record, stores) => (!record.end
    && await pastRecord(record, stores)
    ? "This rename has started moving the account, and dropping it would " +
      "leave it half moved. Nothing changed. Run bin/nff jobs resume " +
      `rename ${record.key} to finish it.` : null),
});

// The address's rename, unfinished, toward `to`: the record, or null.
export const renameUnder = async (stores, from, to) => {
  const record = await readJob(stores, RENAME.name, addressHash(from))
    .catch(() => null);

  return record && record.subject.to === addressHash(to) ? record : null;
};

// A mark whose old record is gone: it is cleared, and the farm told
// once by its own alert, `rename.mark_cleared`, since no job or key
// stands behind it (criterion 20). Resend and Square are never asked:
// the old address is unknown, and may be someone else's now.
const staleMark = async (stores, record, opts) => {
  const mute = `rename.mark_cleared/${addressHash(record.email)}`;

  await unmark(stores, record);
  log.warn({ event: "rename.mark_cleared", to: maskEmail(record.email) });
  await alert(stores, "rename.mark_cleared", {
    to: maskEmail(record.email),
  }, { env: opts.env, mail: opts.mail, now: opts.clock(), mute,
    heldFor: "for this account" });
};

// Whether a tagged new record has no job behind it: its rename's
// record gone, ended, or another's, while an account stands at the old
// address (criterion 38). A finished rename moved the old one away.
const orphaned = async (stores, record) => {
  if (record.renamedFrom || !record.renamedBy || !record.renamedJob
    || !await liveAt(stores.customers, `customer/${record.renamedJob}`)) {
    return false;
  }

  const job = await stores.jobs.get(`job/rename/${record.renamedJob}`);

  // A rename that ended `finished` after a lost answer leaves its tag
  // on purpose (criterion 28): its job is behind it.
  if (job?.end?.reason === "finished"
    && job.createdAt === record.renamedBy) return false;

  return !job || Boolean(job.end) || job.createdAt !== record.renamedBy;
};

// A tagged new record a stale run's `create` landed after the farm
// dropped its rename (criterion 38): told as a stale mark, the tag
// cleared by a swap, and nothing else written. It is neither finished,
// since the farm dropped it, nor deleted, since the new address may be
// someone's account now.
const staleTag = async (stores, record, opts) => {
  const key = customerKey(record.email);
  const found = await liveTagged(stores.customers, key);

  if (found?.value?.renamedBy !== record.renamedBy) return;

  const rest = { ...found.value };

  delete rest.renamedBy;
  if (!await stores.customers.swap(key, rest, found.etag)) return;

  const { detail, options } = await noticeOf({ job: RENAME, stores,
    record: { key: record.renamedJob,
      subject: { to: addressHash(record.email) } }, opts }, "stale-mark");

  await alert(stores, "job.rename.stale-mark", detail, options);
};

// For the jobs: each rename cut short under today's order before the
// base, its new record marked `renamedFrom` while its old one stands,
// finished through the job (Records already written), which takes it
// on only for the marked copy. Farm or customer, it sends no notice.
// A mark with no old record is cleared. A tagged record with no job
// behind it is told as a stale mark (criterion 38). -> how many ran
export const adoptRenames = async (stores, opts) => {
  const records = (await listLatest(stores.customers, "customer"))
    .map(({ value }) => value).filter(Boolean);
  const marked = records.filter((r) => r.renamedFrom);

  for (const record of records) {
    if (await orphaned(stores, record)) await staleTag(stores, record, opts);
  }
  if (!marked.length) return 0;

  const byRef = new Map(records.map((r) => [refOf(r.email), r.email]));
  let ran = 0;

  for (const record of marked) {
    const from = byRef.get(record.renamedFrom);

    if (from) {
      await runJob(stores, RENAME, { from, to: record.email, notify: false },
        { ...opts, runner: "jobs" });
      ran += 1;
    } else {
      await staleMark(stores, record, opts);
    }
  }

  return ran;
};
