// Criteria tests for the base's property 38 as rewritten on 2026-12-16,
// from security's fifth look at #1081 (docs/resumable-jobs.md: "Read,
// fence, swap", "No delete of a record another writer can make again",
// "A tombstone"), with the rename's steps 1, 4 and 14 as they read that
// day. Written from the document by an agent that does not build the
// job. The seams, beyond the document's words:
// - The fence is the run's read of its own record in the jobs store. A
//   stall "after the fence" is just after each such read whose next
//   write is to a record the job does not own (any store but the jobs
//   store): between the fence's read and that write, whichever order
//   the run's other reads come in. A stall "before" is just before each
//   such write.
// - The stale run is the farm's rename of Pat from OLD to NEW. Meanwhile,
//   an hour on, its lease long lapsed, the farm's `jobs resume`
//   finishes the rename, or goes on until it has marked the stalled
//   step done and stops.
// - A new account at OLD is the kit's `accountAt`: a record, farm credit,
//   an order, a help message, a cart and a session.
// - A stale `record` create with no new record standing is base property
//   37's case, left out of the first test as test/job-rename-13 leaves
//   it out.

import assert from "node:assert/strict";
import { test } from "node:test";

import { getCart, saveCart } from "../netlify/functions/lib/account.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { listCustomers } from "../netlify/functions/lib/admin.mjs";
import { creditKey, getLedger } from "../netlify/functions/lib/credit.mjs";
import { joinGroup } from "../netlify/functions/lib/groups.mjs";
import { ensureMemberId } from "../netlify/functions/lib/member-id.mjs";
import {
  customerByMemberId, customerKey, getCustomer, memberIdKey, ordersFor,
} from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { jobsCli } from "./job-cardsend-kit.mjs";
import { snapshot } from "./job-kit.mjs";
import {
  ENV, HOUR, MINUTE, NEW, NOW, OLD, accountAt, asFarm, askLink, balances,
  cookieId, follow, isTombstone, keyOf, later, moved, orderAt, pathOf,
  recordOf, sessionAt, standing, tokenTo, tombstoneAt, world,
} from "./job-rename-kit.mjs";

const NONE = { credit: 0, giftCard: 0 };
const WRITES = ["set", "create", "swap", "delete"];
const READS = ["get", "getTagged"];
const NEW_RECORD = customerKey(NEW);

// The step a record is in: the first one not done.
const stepIn = (record, order) => order.find((name) =>
  !record?.steps?.[name]?.doneAt) ?? null;

// `stores` with every write, and every read of the jobs store, seen:
// `seen(i, name, method, key, value, act)`, where `act()` makes it.
// -> the stores
const watched = (stores, seen) => {
  const count = { i: 0 };
  const wrap = (name, store, method) => (key, value, ...rest) => {
    count.i += 1;

    return seen(count.i, name, method, key, value,
      () => store[method](key, value, ...rest));
  };

  return Object.fromEntries(Object.entries(stores).map(([name, store]) => [
    name, !(store?.data instanceof Map) ? store : {
      ...store,
      ...Object.fromEntries([...WRITES, ...(name === "jobs" ? READS : [])]
        .map((method) => [method, wrap(name, store, method)])),
    }]));
};

// The drivers, each call counted in `calls`.
const drivers = (calls) => ({
  news: { moveContact: async () => {
    calls.push("resend");

    return "moved";
  } },
  square: { renameCustomerEmail: async () => {
    calls.push("square");

    return "renamed";
  } },
});

// The unbroken rename's stall points, and the order of its steps:
// "after" read n of its own record, the fence, where the next write is
// to a record the job does not own, and "before" each such write.
const stallPoints = async (t) => {
  const w = await world(t);
  const ops = [];
  const stores = watched(w.stores, async (i, name, method, key, value,
    act) => {
    ops.push({ i, name, method, key });

    return act();
  });

  await asFarm(w, { stores, services: drivers([]) });
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename runs");

  const outside = (op) => op.name !== "jobs" && WRITES.includes(op.method);
  const fences = ops.filter((op, n) => op.name === "jobs"
    && READS.includes(op.method) && op.key === pathOf()
    && outside(ops.slice(n + 1).find((next) => WRITES.includes(next.method))
      ?? {}));
  const what = (op) => `${op.method} ${op.name} ${op.key}`;
  const next = (op) => what(ops.find((x) => x.i > op.i && outside(x)));

  return {
    fences: fences.map((op) => ({ at: op.i, when: "after",
      what: `the fence before ${next(op)}` })),
    writes: ops.filter(outside).map((op) => ({ at: op.i, when: "before",
      what: what(op) })),
    order: Object.keys(recordOf(w.stores).steps),
  };
};

// The farm's resume an hour on. `upTo`: a step it stops after marking
// done, its done mark landing and its answer lost.
const resume = (w, upTo = null) => {
  const stores = !upTo ? w.stores : watched(w.stores, async (i, name,
    method, key, value, act) => {
    const answer = await act();

    if (WRITES.includes(method) && key === pathOf()
      && value?.steps?.[upTo]?.doneAt) {
      throw new Error("the run stops here");
    }

    return answer;
  });

  return jobsCli({ ...w, stores }, "resume", ["rename", keyOf()],
    { when: later(HOUR), envOf: ENV }).catch(() => null);
};

// The farm's rename of Pat, stalled at `point`, `meanwhile(w, step)`
// awaited there. -> what `meanwhile` returned, once the run is over
const stalledRename = async (w, point, meanwhile, calls = []) => {
  let woke = null;
  const stall = async () => {
    woke = { value: await meanwhile(w, stepIn(recordOf(w.stores),
      point.order)) };
  };
  const stores = watched(w.stores, async (i, name, method, key, value,
    act) => {
    if (i === point.at && point.when === "before") await stall();

    const answer = await act();

    if (i === point.at && point.when === "after") await stall();

    return answer;
  });

  await asFarm(w, { stores, services: drivers(calls) });
  assert.ok(woke, `${point.where}: the stale run woke`);

  return woke.value;
};

const MEANWHILE = {
  "finished the rename": (w) => resume(w),
  "went on past the stalled step": (w, step) => resume(w, step),
};

test("38 (the base's, read, fence, swap): a run whose lease lapsed, " +
  "stalled between its fence's read and its write at each outside " +
  "write, lands nothing over what another run wrote meanwhile, calls " +
  "nothing again and leaves the world as it stood.", async (t) => {
  quiet(t);
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("no network in tests");
  });

  const { fences, order } = await stallPoints(t);
  let worlds = 0;

  assert.ok(fences.length > 0, "a fence before an outside write");
  for (const fence of fences) {
    for (const [name, meanwhile] of Object.entries(MEANWHILE)) {
      const where = `stalled after ${fence.what} (read ${fence.at}), then ` +
        `another run ${name}`;
      const w = await world(t);
      const calls = [];
      const woke = await stalledRename(w, { ...fence, order, where },
        async (_w, step) => {
          await meanwhile(w, step);

          return {
            step, world: snapshot(w.stores), calls: calls.length,
            sent: w.box.sent.length,
            newStood: w.stores.customers.data.has(NEW_RECORD),
          };
        }, calls);

      // A stale `record` create with no new record standing: base
      // property 37's case.
      if (woke.step === "record" && !woke.newStood) continue;
      worlds += 1;
      assert.equal(snapshot(w.stores), woke.world,
        `${where}: nothing of the stale run's landed`);
      assert.equal(calls.length, woke.calls,
        `${where}: no outside call again`);
      assert.equal(w.box.sent.length, woke.sent, `${where}: no mail again`);
    }
  }
  assert.ok(worlds > 0, "some stale run woke");
});

test("38 (the base's, a tombstone), with the rename's steps 4, 10 and " +
  "14: the old address's record, ledger and cart end as tombstones of " +
  "exactly `{ tombstone: true, at, by }`, and every read takes the " +
  "address for one with no account and no cart, where a sign-up, a " +
  "sign-in, a cart carried in and a checkout work as at any free " +
  "address.", async (t) => {
  quiet(t);

  const w = await world(t);

  await asFarm(w, { services: drivers([]) });
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename ran");
  tombstoneAt(w.stores.customers, customerKey(OLD), "rename",
    "the record at OLD");
  tombstoneAt(w.stores.customers, creditKey(OLD), "rename",
    "the ledger at OLD");
  tombstoneAt(w.stores.customers, `cart/${addressHash(OLD)}`, "rename",
    "the cart at OLD");

  // Read as no account.
  const listed = (await listCustomers(w.stores)).map((c) => c.email);

  assert.equal(await getCustomer(w.stores, OLD), null, "no record at OLD");
  assert.deepEqual(await getLedger(w.stores, OLD),
    { email: OLD, entries: [] }, "no ledger at OLD");
  assert.deepEqual(await balances(w.stores, OLD), NONE, "nothing at OLD");
  assert.equal((await getCart(w.stores, { email: OLD })).cart, null,
    "no cart at OLD");
  assert.deepEqual([listed.includes(OLD), listed.includes(NEW)],
    [false, true], "`customers list` lists NEW, not OLD");

  // A sign-up and sign-in at OLD: a new, empty account.
  const asked = await askLink(w, OLD, later(2 * HOUR));

  assert.deepEqual([asked.status, asked.body], [200, { ok: true }],
    "today's answer to a link request");

  const signed = await follow(w, {
    token: tokenTo(w, OLD), when: later(2 * HOUR + MINUTE),
  });
  const fresh = await sessionAt(w.stores, cookieId(signed),
    later(2 * HOUR + 2 * MINUTE));

  assert.equal(fresh?.email, OLD, "signed in at OLD");
  assert.equal(fresh.customer.avatar, null, "a new account");
  assert.equal(isTombstone(w.stores.customers.data.get(customerKey(OLD))),
    false, "the sign-up wrote over the tombstone");

  // A guest draft carried in at sign-in, saved before the rename ran:
  // the cart's tombstone is no cart, so the draft is kept.
  const draft = await saveCart(w.stores, { email: OLD }, {
    payload: { lines: [{ sku: "EGGS-DOZ", qty: 2 }] },
    savedAt: later(-HOUR).getTime(),
  }, { now: later(2 * HOUR + 3 * MINUTE) });

  assert.equal(draft.kept, true, "the draft kept over the tombstone");
  assert.deepEqual((await getCart(w.stores, { email: OLD })).cart
    ?.payload?.lines, [{ sku: "EGGS-DOZ", qty: 2 }], "the new account's cart");

  // A checkout at OLD.
  const placed = await orderAt(w, OLD, later(3 * HOUR));

  assert.equal(placed.status, 200, "the order placed");
  assert.equal((await ordersFor(w.stores, OLD)).length, 1,
    "the order recorded at OLD");
  assert.deepEqual(await balances(w.stores, OLD), NONE, "still empty");
});

test("38 (the base's, no delete of a record another writer can make " +
  "again): an account made at the old address once the rename is " +
  "through survives a run whose lease lapsed, stalled at each outside " +
  "write and after each fence, wholly as it was made.", async (t) => {
  quiet(t);
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("no network in tests");
  });

  const { fences, writes, order } = await stallPoints(t);
  let worlds = 0;

  for (const point of [...fences, ...writes]) {
    const where = `stalled ${point.when} ${point.what} (${point.at}), ` +
      "then another run finished the rename and an account was made at OLD";
    const w = await world(t);
    const check = await stalledRename(w, { ...point, order, where },
      async () => {
        await resume(w);

        const status = recordOf(w.stores)?.end?.status ?? null;

        // A takeover that found `record` unstarted ended the rename with
        // Pat still at OLD (criterion 22): no free address to take.
        if (status !== "done") return { status };

        const session = await accountAt(w, OLD, "Alex Newcomer");

        return { status, session, check: await standing(w, OLD, session) };
      });

    if (check.status !== "done") continue;
    worlds += 1;
    await check.check(where);
    assert.equal((await getCustomer(w.stores, OLD))?.name, "Alex Newcomer",
      `${where}: theirs at OLD`);
    assert.equal(isTombstone(w.stores.customers.data.get(creditKey(OLD))),
      false, `${where}: their ledger at OLD`);
    assert.equal((await sessionAt(w.stores, check.session.id))?.email, OLD,
      `${where}: their session`);
    assert.ok(w.stores.customers.data.get(`support/${addressHash(OLD)}/m9`),
      `${where}: their help message`);
    assert.deepEqual(w.stores.customers.data.get(`cart/${addressHash(OLD)}`),
      { payload: { theirs: true }, savedAt: 9 }, `${where}: their cart`);
  }
  assert.ok(worlds > 0 && fences.length > 0, "stall points of each kind");
});

test("Rename step 1, over a tombstone: a rename into an address whose " +
  "record and ledger a job ended is no rename into a taken address. " +
  "`record` writes the new record over the tombstone and the rename " +
  "moves everything.", async (t) => {
  quiet(t);

  const w = await world(t);
  const ended = { tombstone: true, at: later(-HOUR).toISOString(),
    by: "deletion" };

  await w.stores.customers.set(customerKey(NEW), ended);
  await w.stores.customers.set(creditKey(NEW), ended);
  assert.equal(await getCustomer(w.stores, NEW), null, "no account at NEW");

  const ran = await asFarm(w, { when: NOW, services: drivers([]) });

  assert.equal(ran.error, undefined, "the rename is not refused");
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename ran");
  assert.equal(isTombstone(w.stores.customers.data.get(customerKey(NEW))),
    false, "the record at NEW written over the tombstone");
  await moved(w, "into a tombstone");
});

test("Rename step 14, a member code: the rename's `member-id/` entry " +
  "stands at the end as `{ email }` naming the new address, no code is " +
  "tombstoned, and the code finds the account at NEW.", async (t) => {
  quiet(t);

  const w = await world(t);

  await joinGroup(w.stores, OLD, "vff", { now: later(-HOUR), via: "qr" });

  const { memberId } = await ensureMemberId(w.stores, OLD,
    { by: { role: "farm" }, now: later(-HOUR) });

  assert.ok(memberId, "Pat has a member code");
  await asFarm(w, { services: drivers([]) });
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename ran");
  assert.deepEqual(w.stores.customers.data.get(memberIdKey(memberId)),
    { email: NEW }, "the entry names NEW");
  assert.deepEqual([...w.stores.customers.data]
    .filter(([key, value]) => key.startsWith("member-id/")
      && isTombstone(value)).map(([key]) => key), [], "no code tombstoned");
  assert.equal((await customerByMemberId(w.stores, memberId))?.email, NEW,
    "the code finds the account at NEW");
});
