// Criteria tests for the merge on the job base (docs/resumable-jobs.md,
// "Merge", phase 4), for the mutants QA's second look at pull request
// #1081 (Move the merge onto the job base) left alive in -5 and -6:
// each test holds the criterion named in it in a world where the
// mutant's change shows. Criteria 1 to 29 are test/job-merge.test.mjs
// to -8.
//
// Written from the document by an agent that does not build it. The
// world is test/job-merge-kit.mjs. Seams beyond the document's words
// and those files':
// - The farm's `perks remove` is lib/perks.mjs `removePerk`, its
//   `customers set` lib/admin.mjs `setCustomer`, and its `groups set
//   vff host=` lib/groups.mjs `setGroupHost`.
// - A cart is the customers store's `cart/<hash>`, saved by
//   lib/account.mjs `saveCart`.
// - A write in flight on a record is a direct write to the store at a
//   picked moment: after a read of the record the step makes, or
//   before the migration's own write (job-kit `interleaved`).
// - A stranded order is test/job-merge.test.mjs's: FROM's order, its
//   ledger moved to INTO by a merge that left `creditFrom` naming FROM,
//   the grants marked with when they moved or, before #1042, with no
//   time.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { saveCart } from "../netlify/functions/lib/account.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { setCustomer } from "../netlify/functions/lib/admin.mjs";
import {
  creditKey, deleteLedger, getLedger, resolveLedger,
} from "../netlify/functions/lib/credit.mjs";
import { refOf } from "../netlify/functions/lib/group-log.mjs";
import { setGroupHost } from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import * as migrate from "../netlify/functions/lib/migrate.mjs";
import { removePerk } from "../netlify/functions/lib/perks.mjs";
import {
  customerKey, getCustomer, getOrder, saveCustomer, saveOrder,
} from "../netlify/functions/lib/records.mjs";
import { interleaved } from "./job-kit.mjs";
import {
  BY, DEAD, ENV, FROM, GROUP, INTO, LATER, NOW, PATH, cutShort, jobOf,
  SOON, lapse, listen, lostAt, merge, parsed, place, world,
} from "./job-merge-kit.mjs";
import { cutAt } from "./job-steps.mjs";

const SLOW = { timeout: 600_000 };
const OTHER = "sam.other@example.com";
const THIRD = "pat.third@example.com";

const withOther = async () => {
  const w = await world();

  await saveCustomer(w.stores, { email: OTHER, name: "Sam Other" });

  return w;
};
const perksFrom = async (w) => ((await getCustomer(w.stores, INTO))
  ?.perks ?? []).filter((p) => p.mergedFrom === refOf(FROM));

// An order of FROM's, its ledger moved to INTO and FROM's deleted by an
// earlier merge that left its `creditFrom` naming FROM, the grants
// marked with when they moved (`moved`) or, before #1042, with no time.
// -> { w, id }
const stranded = async ({ moved = true } = {}) => {
  const w = await withOther();
  const id = await place(w, { credit: true });
  const { entries } = await getLedger(w.stores, FROM);

  await w.stores.customers.set(creditKey(INTO), {
    email: INTO,
    entries: entries.map((e) => ({ ...e, mergedFrom: refOf(FROM),
      mergedId: e.id, ...moved ? { mergedAt: LATER.toISOString() } : {} })),
  });
  await deleteLedger(w.stores, FROM);

  const order = await getOrder(w.stores, id);

  await saveOrder(w.stores, { ...order,
    customer: { ...order.customer, email: INTO }, creditFrom: FROM });

  return { w, id };
};

// A merge of INTO into OTHER cut once its `copy` is done, before its
// `drop-ledger`: both ledgers hold the copied lines.
const midCopy = async (w) => {
  const path = `job/merge/${addressHash(INTO)}`;

  await merge(w, { from: INTO, into: OTHER, stores: lostAt(w.stores,
    (_m, key, value) => key === path && Boolean(value?.steps?.copy?.doneAt)),
  }).catch(() => null);
  assert.ok((await w.stores.jobs.get(path))?.steps?.copy?.doneAt,
    "set up: INTO's merge copied");
};

// The migration's amend met by a write in flight that names `to` as
// the order's `creditFrom`. -> { w, id, answer }
const amendMet = async (to) => {
  const { w, id } = await stranded();
  const orders = interleaved(w.stores.orders, (_m, key) => key
    === `order/${id}`, async () => {
    const order = await getOrder(w.stores, id);

    await w.stores.orders.set(`order/${id}`, { ...order, creditFrom: to });
  });
  const answer = await migrate.migrateStrandedCredit({ ...w.stores,
    orders }, { apply: true, by: BY, now: LATER });

  return { w, id, answer };
};

describe("The merge, QA's second look: the mutants left alive", SLOW, () => {
  it("5 (M16). A cut and rerun ends as an uncut run: a perk moved before"
    + " the cut and removed on the target before the rerun is not moved"
    + " again", async (t) => {
    listen(t);

    const w = await world();

    await cutShort(w, { step: "perks", mode: "throw" });
    assert.equal((await perksFrom(w)).length, 1, "set up: the perk moved");
    await removePerk(w.stores, INTO, "free-delivery", { by: "cli",
      now: LATER });
    await lapse(w, DEAD);
    await merge(w);
    assert.equal((await jobOf(w))?.end?.status, "done", "set up: ended");

    const moved = await perksFrom(w);

    assert.equal(moved.length, 1, "one copy of the source's perk");
    assert.ok(moved[0].removedAt, "the copy as the farm removed it");
  });

  it("3 (M18). The source's cart moves only when the target's own is"
    + " empty: a target with a cart of its own keeps it", async (t) => {
    listen(t);

    const w = await world();
    const own = { payload: { lines: [{ sku: "NFF-EGG-DZN", qty: 2 }] },
      savedAt: 5 };

    await saveCart(w.stores, { email: INTO, name: "Pat" }, own, { now: NOW });

    const before = JSON.stringify(await w.stores.customers
      .get(`cart/${addressHash(INTO)}`));

    await merge(w);
    assert.equal((await jobOf(w))?.end?.status, "done", "set up: ended");
    assert.equal(JSON.stringify(await w.stores.customers
      .get(`cart/${addressHash(INTO)}`)), before, "the target's own cart");
  });

  it("25 (M20). A subscription is never carried: a subscribed target"
    + " whose source subscribes in the window stays subscribed",
  async (t) => {
    listen(t);

    const w = await world();
    const target = await getCustomer(w.stores, INTO);

    await saveCustomer(w.stores, { ...target, marketing: true,
      marketingAt: NOW.toISOString(), marketingSource: "form" });
    await cutShort(w, { step: "copy", mode: "throw" });

    const source = await getCustomer(w.stores, FROM);

    // A request begun before the close lands its subscription.
    await w.stores.customers.set(customerKey(FROM), { ...source,
      marketing: true, marketingAt: LATER.toISOString(),
      marketingSource: "form" });
    await lapse(w, DEAD);
    await merge(w);
    assert.equal((await jobOf(w))?.end?.status, "done", "set up: ended");
    assert.equal((await getCustomer(w.stores, INTO)).marketing, true,
      "the target subscribed");
  });

  it("The merge's `recall` (M25, M26): with the source's record gone"
    + " before `drop-record` started and a step done, the jobs run"
    + " finishes the merge `done` (criterion 33), never `finished` or"
    + " `unstarted`", async (t) => {
    listen(t);

    const w = await world();

    await cutShort(w, { step: "copy", mode: "lose" });
    assert.ok((await jobOf(w))?.steps?.copy?.doneAt, "set up: copy done");
    await w.stores.customers.delete(customerKey(FROM));
    await lapse(w, DEAD);
    await runJobs(w.stores, { now: SOON, realNow: SOON, env: ENV,
      mail: w.box.mail });
    assert.equal((await jobOf(w))?.end?.status, "done",
      "finished by the jobs run");
  });

  it("2 (M31). The report's `hostOf` lists only the groups the source"
    + " hosts: a group another person hosts is not in it, on the dry run"
    + " or applied", async (t) => {
    listen(t);

    const w = await withOther();

    await setGroupHost(w.stores, GROUP, OTHER, { now: NOW });

    const dry = await merge(w, { apply: false });
    const applied = await merge(w);

    assert.deepEqual([dry.hostOf, applied.hostOf], [[], []]);
  });

  it("26 (M34). A farm write that lands on the target while `group`"
    + " runs, the target already in the source's group, is kept",
  async (t) => {
    listen(t);

    const w = await world();

    // The target saved with the source's group, the step's mark lost.
    await merge(w, { stores: cutAt(w.stores, PATH, "group", "throw") })
      .catch(() => null);
    assert.deepEqual((await getCustomer(w.stores, INTO)).memberGroup,
      (await getCustomer(w.stores, FROM)).memberGroup,
      "set up: the target in the source's group");
    await lapse(w, DEAD);

    const { customers } = w.stores;
    const seen = { armed: false, acted: false };
    const jobs = interleaved(w.stores.jobs, (_m, key) => key === PATH,
      async () => {
        seen.armed = true;
      });
    const reading = { ...customers, get: async (key, ...rest) => {
      const value = await customers.get(key, ...rest);

      if (seen.armed && !seen.acted && key === customerKey(INTO)) {
        seen.acted = true;
        await setCustomer(w.stores, INTO, { phone: "401-555-0142" }, {});
      }

      return value;
    } };

    await merge(w, { stores: { ...w.stores, jobs, customers: reading } });
    assert.ok(seen.acted, "set up: the farm's write landed");
    assert.equal((await jobOf(w))?.end?.status, "done", "set up: ended");
    assert.equal((await getCustomer(w.stores, INTO)).phone, "401-555-0142",
      "the farm's write kept");
  });

  it("9 (K2). `resolveLedger` follows the named ledger's moves (step 2)"
    + " before it looks for the one ledger holding the spend (step 3)",
  async (t) => {
    listen(t);

    const { w, id } = await stranded();

    await midCopy(w);
    assert.equal(await resolveLedger(w.stores, await getOrder(w.stores, id)),
      OTHER, "followed to where the moves took it");
  });

  it("9 (K3). With no move to follow, `resolveLedger` answers only the one"
    + " ledger holding the spend: two holding it answer null", async (t) => {
    listen(t);

    const { w, id } = await stranded({ moved: false });

    await midCopy(w);
    assert.equal(await resolveLedger(w.stores, await getOrder(w.stores, id)),
      null);
  });

  it("10 (G3). The amend rereads the order it changes: a write in flight"
    + " that names another ledger is kept", async (t) => {
    listen(t);

    const { w, id } = await amendMet(THIRD);

    assert.equal((await getOrder(w.stores, id)).creditFrom, THIRD);
  });

  it("10 (G4). An amend a write in flight made moot logs no"
    + " `order.readdressed` line and counts no change", async (t) => {
    const lines = listen(t);
    const { answer } = await amendMet(THIRD);

    assert.deepEqual(parsed(lines).filter((line) => line.event
      === "order.readdressed"), [], "no line");
    assert.deepEqual(answer.changes, [], "no change counted");
  });
});
