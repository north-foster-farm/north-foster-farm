// Criteria tests for Account deletion's criterion 30, its share of the
// base's property 38 and the merge's 35 (docs/resumable-jobs.md,
// 2026-12-16): a run whose lease lapsed, waking after another run took
// the deletion on, writes nothing stale and destroys nothing. Written
// from the document by an agent that does not build the job.
// - The stale run is the farm's deletion of an address, stalled inside
//   a step: just before each write to a record the job does not own
//   (any store but the jobs store), just after each read of its own
//   record (the fence) whose next write is such a write, so between
//   the fence's read and that write, just after each write to its own
//   record that marks a step begun or done, and just after each
//   outside call (Square, Resend, mail). Meanwhile, from an hour on,
//   its lease long lapsed, the jobs finish the deletion, or go on
//   until they have marked the stalled step done, or finish it and a
//   new account is made at the address a day on, or, where the account moved
//   away, follow it or park `merged-away`.
// - "The world without the stale run" is the stores as they stand when
//   it wakes, and its calls are every outside call from then.
// - A tombstone is exactly `{ tombstone: true, at, by }` (base property
//   38 as revised in the merge's lane, 2026-12-16), `by` "deletion".
// - The followed deletion's create marker is `deletion-followed/<key>/
//   <C>`, in whichever store holds it.
// - The emails' `Idempotency-Key` is the mail's `idempotencyKey`, and C
//   appears in it as the record's `createdAt` does.

import assert from "node:assert/strict";
import { test } from "node:test";

import { getCart, saveCart } from "../netlify/functions/lib/account.mjs";
import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { listCustomers } from "../netlify/functions/lib/admin.mjs";
import { createSession } from "../netlify/functions/lib/auth.mjs";
import {
  GIFT_CARD, creditBalance, grantGiftCard,
} from "../netlify/functions/lib/credit.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { setGroupHost } from "../netlify/functions/lib/groups.mjs";
import { runJobs } from "../netlify/functions/lib/jobs.mjs";
import { issuePass } from "../netlify/functions/lib/passes.mjs";
import {
  getCustomer, ordersFor, saveCustomer, saveOrder, setStatus,
} from "../netlify/functions/lib/records.mjs";
import { forgetCustomer } from "../netlify/functions/lib/forget.mjs";
import { setCount } from "../netlify/functions/lib/stock.mjs";
import { quiet } from "./giftcard-sales.mjs";
import {
  PICKUP, SKU, TZ, body, item,
} from "./giftcard-world.mjs";
import {
  HOUR, MINUTE, NOW, PAT, ROBIN, asCustomer, askLink, cookieId, cutAt,
  deletionLettersTo, follow, isTombstone, jobsAt, keyOf, later, mailTo,
  paidAround, patOrder, pathOf, placeAt, recordOf, sessionAt, tokenTo,
  tombstoneAt, world,
} from "./job-deletion-kit.mjs";
import {
  AMOUNT, MOVES, MOVE_ENV, SAM, askDeletion, netted, moveWorld, untilEnded,
} from "./job-deletion-moves.mjs";
import { snapshot } from "./job-kit.mjs";
import { cutAt as cutMoveAt } from "./job-steps.mjs";

const WRITES = ["set", "create", "swap", "delete"];

const READS = ["get", "getTagged"];

// `stores` with every write seen, and with `reads` every read of the
// jobs store: `seen(i, name, key, value, write, method)`, where
// `write()` makes it. -> the stores
const watched = (stores, seen, { reads = false } = {}) => {
  const count = { i: 0 };

  return Object.fromEntries(Object.entries(stores).map(([name, store]) => [
    name, !(store?.data instanceof Map) ? store : {
      ...store,
      ...Object.fromEntries([...WRITES, ...(reads && name === "jobs" ? READS
        : [])].map((method) => [method, (key, value, ...rest) => {
        count.i += 1;

        return seen(count.i, name, key, value,
          () => store[method](key, value, ...rest), method);
      }])),
    }]));
};

// Every outside call of `w` counted, Square and Resend through its fetch
// and its mail, `hooks.after(k)` awaited once call k has answered.
// -> { calls, hooks }
const counted = (w) => {
  const calls = [];
  const hooks = { after: async () => null };
  const fetchOf = w.net.fetchImpl;
  const mailOf = w.box.mail;

  w.net.fetchImpl = async (url, init = {}) => {
    const answer = await fetchOf(url, init);

    calls.push(`${init.method || "GET"} ${new URL(String(url)).pathname}`);
    await hooks.after(calls.length);

    return answer;
  };
  w.box.mail = async (message) => {
    const answer = await mailOf(message);

    calls.push(`mail ${message.idempotencyKey ?? message.subject}`);
    await hooks.after(calls.length);

    return answer;
  };

  return { calls, hooks };
};

// The jobs an hour on and later, until the deletion of `email` ends.
const finish = (email) => async (w) => {
  await untilEnded(w, email);
  if (recordOf(w.stores, ROBIN.email)) await untilEnded(w, ROBIN.email);
};

// One jobs run an hour on that stops once it has marked `step` of the
// deletion of `email` done, its done mark landing and its answer lost.
const goOn = (email) => (w, step) => {
  const at = later(HOUR + MINUTE);
  const stores = watched(w.stores, async (i, name, key, value, write) => {
    const answer = await write();

    if (key === pathOf(email) && value?.steps?.[step]?.doneAt) {
      throw new Error("the run stops here");
    }

    return answer;
  });

  w.time(at);

  return runJobs(stores, {
    now: at, realNow: at, env: MOVE_ENV, mail: w.box.mail,
    fetchImpl: w.net.fetchImpl,
  }).catch(() => null);
};

// Pat's cart, which the deletion ends by a swap to a tombstone, never a
// delete and never an empty cart (criterion 30, 2026-12-16).
const CART = `cart/${addressHash(PAT.email)}`;
const withCart = async (w) => {
  await saveCart(w.stores, { email: PAT.email }, {
    payload: { lines: [{ sku: SKU, qty: 1 }] }, savedAt: NOW.getTime(),
  }, { now: NOW });

  return w;
};

// Finished, then a new account made at the address a day on, as a
// sign-up there may, with a record of each kind a deletion scrubs,
// deletes or ends: its customer record, a ledger with money, an order,
// a session, a pass, a card it bought, the host of a group and a cart.
const reused = (email) => async (w) => {
  const at = later(24 * HOUR);

  await finish(email)(w);
  w.time(at);
  await saveCustomer(w.stores, { email, name: "New Person" });
  await grantGiftCard(w.stores, email, {
    amount: 5_000, card: "2026-990", now: at,
  });
  await saveOrder(w.stores, { ...patOrder("NFF-2611-NEWA"),
    submittedAt: at.toISOString(), customer: { name: "New Person",
      email } }, at);
  await createSession(w.stores, email, { now: at });
  await issuePass(w.stores, { email, now: at });
  await issueCard(w.stores, { amount: 2_000, buyer: { name: "New Person",
    email }, now: at });
  await setGroupHost(w.stores, "vff", email, { now: at });
  await saveCart(w.stores, { email }, {
    payload: { lines: [{ sku: SKU, qty: 2 }] }, savedAt: at.getTime(),
  }, { now: at });
};

// The worlds, each its address named and what runs meanwhile.
const WORLDS = {
  "an account": {
    named: PAT.email,
    make: async (s) => withCart(await moveWorld(s, "rename")),
    meanwhile: {
      "finished it": finish(PAT.email),
      "went on past the stalled step": goOn(PAT.email),
      "finished it and a new account was made there": reused(PAT.email),
    },
  },
  "an account renamed away while `land` runs": {
    named: PAT.email,
    make: async (s) => {
      const w = await moveWorld(s, "rename");

      await MOVES.rename.run(w, cutMoveAt(w.stores, MOVES.rename.path,
        "freeze", "throw")).catch(() => null);

      return w;
    },
    meanwhile: { "followed it": finish(PAT.email) },
  },
  "an account merged away while `land` runs": {
    named: SAM.email,
    make: async (s) => {
      const w = await moveWorld(s, "merge");

      await MOVES.merge.run(w, cutMoveAt(w.stores, MOVES.merge.path,
        "freeze", "throw")).catch(() => null);

      return w;
    },
    meanwhile: { "parked it `merged-away`": finish(SAM.email) },
  },
};

// The steps a record has marked begun or done.
const marked = (record) => Object.entries(record?.steps ?? {})
  .filter(([, mark]) => mark?.startedAt || mark?.doneAt)
  .map(([name, mark]) => `${name}${mark.doneAt ? " done" : " begun"}`);

// The unbroken deletion's stall points in a fresh world of `spec`, and
// its steps in order. -> { points, order }
const stallPoints = async (s, spec, wire) => {
  const w = wire(await spec.make(s));
  const points = [];
  const { hooks } = counted(w);
  let last = [];
  const fence = { at: null };
  const stores = watched(w.stores, async (i, name, key, value, write,
    method) => {
    const read = READS.includes(method);

    if (name !== "jobs" && !read) {
      // The last read of its own record before this write: its fence.
      if (fence.at !== null) {
        points.push({ at: fence.at, when: "after",
          what: `the fence before write ${name} ${key}` });
      }
      points.push({ at: i, when: "before", what: `write ${name} ${key}` });
    }
    if (!read) fence.at = null;
    if (read && key === pathOf(spec.named)) fence.at = i;

    const answer = await write();

    if (!read && key === pathOf(spec.named)) {
      const fresh = marked(value).filter((m) => !last.includes(m));

      last = marked(value);
      if (fresh.length > 0) {
        points.push({ at: i, when: "after", what: fresh.join(", ") });
      }
    }

    return answer;
  }, { reads: true });

  const asked = { done: false };

  hooks.after = async (k) => {
    if (!asked.done) points.push({ call: k, what: `outside call ${k}` });
  };
  w.time(NOW);
  await askDeletion(w, spec.named, { stores });
  asked.done = true;
  await finish(spec.named)(w);

  return { points, order: Object.keys(recordOf(w.stores, spec.named)
    ?.steps ?? {}) };
};

// The step the record is in: the first of `order` not done.
const stepIn = (record, order) => order.find((name) =>
  !record?.steps?.[name]?.doneAt) ?? null;

// Whether another run took the deletion over: its record gone, ended,
// parked, or claimed by another run than `claim`.
const takenOver = (record, claim) => !record || Boolean(record.end)
  || Boolean(record.parked) || JSON.stringify(record.claim ?? null)
  !== JSON.stringify(claim ?? null);

test("38 (the base's) and 35 (the merge's), as the deletion has them: a " +
  "stalled run wakes at each write and outside call of each step, and " +
  "lands nothing, sends nothing again, and deletes no Square customer.",
async (t) => {
  for (const [name, spec] of Object.entries(WORLDS)) {
    await t.test(name, async (s) => {
      quiet(s);

      const wire = netted(s);
      const { points, order } = await stallPoints(s, spec, wire);
      let worlds = 0;

      assert.ok(points.some((p) => p.call), `${name}: outside calls`);
      assert.ok(points.some((p) => /^the fence/.test(p.what)),
        `${name}: fences before outside writes`);
      for (const point of points) {
        for (const [what, meanwhile] of Object.entries(spec.meanwhile)) {
          const where = `${name}, stalled ${point.when ?? "after"} ` +
            `${point.what}, then another run ${what}`;
          const w = wire(await spec.make(s));
          const { calls, hooks } = counted(w);
          const woke = {};
          const stall = async () => {
            if (woke.at) return;

            const record = recordOf(w.stores, spec.named);

            woke.at = true;
            await meanwhile(w, stepIn(record, order)).catch((error) => {
              woke.error = error.message;
            });
            woke.taken = takenOver(recordOf(w.stores, spec.named),
              record?.claim);
            woke.world = snapshot(w.stores);
            woke.calls = calls.length;
            woke.deletes = w.net.square.filter((r) => r.startsWith("DELETE"))
              .length;
          };
          const stores = watched(w.stores, async (i, store, key, value,
            write) => {
            if (i === point.at && point.when === "before") await stall();

            const answer = await write();

            if (i === point.at && point.when === "after") await stall();

            return answer;
          }, { reads: true });

          if (point.call) {
            hooks.after = async (k) => {
              if (k === point.call) await stall();
            };
          }
          w.time(NOW);
          await askDeletion(w, spec.named, { stores });
          assert.ok(woke.world, `${where}: the stale run woke`);
          assert.equal(woke.error, undefined, `${where}: the other run ran`);
          assert.ok(woke.taken, `${where}: another run took the deletion`);
          worlds += 1;

          // A stale create of an order's index entry may land; it is
          // read past and healed (criterion 30), so it is left out here.
          const dangling = landedIndex(w.stores, woke.world);
          const keys = dangling.map((d) => d.key);

          assert.equal(without(snapshot(w.stores), keys),
            without(woke.world, keys),
            `${where}: nothing of the stale run's landed`);
          assert.deepEqual(calls.slice(woke.calls), [],
            `${where}: no outside call or email again`);
          assert.equal(w.net.square.filter((r) => r.startsWith("DELETE"))
            .length, woke.deletes, `${where}: no Square customer deleted`);
          await healed(w, dangling, where);
        }
      }
      assert.ok(worlds > 0, `${name}: some stale run woke`);
    });
  }
});

// The addresses these worlds hold, by the hash their index keys use.
const ADDRESSES = [PAT.email, ROBIN.email, SAM.email];

// The order index entries, `by-email/<hash>/<id>`, that stand now and
// did not in `world` (a snapshot), at an address a deletion ended: a
// stale run's create that landed after the deletion there removed the
// entry. No tombstone goes on an index entry: every reader keeps only
// orders that still name the address, and a job that lists the index
// deletes a dangling one after its fence (base property 38, criterion
// 30, 2026-12-16). -> [{ key, id, email }]
const landedIndex = (stores, world) => {
  const was = new Set(JSON.parse(world)
    .flatMap(([name, entries]) => (name === "orders" ? entries : []))
    .map(([key]) => key));

  return [...stores.orders.data.keys()]
    .filter((key) => key.startsWith("by-email/") && !was.has(key))
    .map((key) => key.split("/"))
    .filter(([, hash]) => stores.customers.data.get(`customer/${hash}`)
      ?.by === "deletion")
    .map(([kind, hash, id]) => ({
      key: `${kind}/${hash}/${id}`, id,
      email: ADDRESSES.find((e) => addressHash(e) === hash) ?? null,
    }));
};

// A snapshot's text without `keys` in the orders store.
const without = (text, keys) => JSON.stringify(JSON.parse(text)
  .map(([name, entries]) => [name, name !== "orders" ? entries
    : entries.filter(([key]) => !keys.includes(key))]));

// Each dangling entry read past by a new account at its address, then
// removed by the next job there: that account's deletion.
const healed = async (w, dangling, where) => {
  for (const { key, id, email } of dangling) {
    const at = later(3 * 24 * HOUR);

    assert.ok(email, `${where}: ${key} under an address of the world`);
    w.time(at);
    await saveCustomer(w.stores, { email, name: "New Person" });
    assert.equal((await ordersFor(w.stores, email)).some((o) => o.id === id),
      false, `${where}: the new account's orders hold none of the ` +
      "deleted person's");

    const asked = await forgetCustomer(w.stores, email, {
      apply: true, by: "farmhand", runner: "cli", env: MOVE_ENV, now: at,
      mail: w.box.mail, fetchImpl: w.net.fetchImpl,
    }).catch((error) => ({ error }));

    assert.equal(asked.error, undefined, `${where}: the next deletion asked`);
    for (const hours of [1, 2, 4, 8]) {
      await jobsAt(w, later(hours * HOUR, at), { env: MOVE_ENV });
    }
    assert.equal(w.stores.orders.data.has(key), false,
      `${where}: the next deletion there removed ${key}`);
  }
};

// The writes of the unbroken deletion of `spec.named`, each as { at,
// name, method, key }.
const writesOf = async (s, spec, wire) => {
  const w = wire(await spec.make(s));
  const writes = [];
  const stores = watched(w.stores, (at, name, key, value, write, method) => {
    writes.push({ at, name, method, key, value });

    return write();
  });

  w.time(NOW);
  await askDeletion(w, spec.named, { stores });

  return { w, writes };
};

// `stores` with write `at` refused ("throw") or its answer lost
// ("lose").
const cutAtWrite = (stores, at, mode) => watched(stores, async (i, name,
  key, value, write) => {
  if (i === at && mode === "throw") throw new Error("refused");

  const answer = await write();

  if (i === at) throw new Error("answer lost");

  return answer;
});

const RECORD = `customer/${addressHash(PAT.email)}`;
const LEDGER = `credit/${addressHash(PAT.email)}`;

// The account's record, ledger and cart ended as tombstones, read as
// no account and no cart.
const ended = async (w, where) => {
  tombstoneAt(w.stores.customers, RECORD, "deletion", `${where}: the record`);
  tombstoneAt(w.stores.customers, LEDGER, "deletion", `${where}: the ledger`);
  tombstoneAt(w.stores.customers, CART, "deletion", `${where}: the cart`);
  assert.equal((await getCart(w.stores, { email: PAT.email })).cart, null,
    `${where}: no cart read`);
  assert.equal(await getCustomer(w.stores, PAT.email), null,
    `${where}: no account read`);
  assert.equal(await creditBalance(w.stores, PAT.email, later(HOUR),
    GIFT_CARD), 0, `${where}: no money read`);
  assert.ok(!(await listCustomers(w.stores))
    .some((c) => c.email === PAT.email), `${where}: none listed`);
};

test("30, ends, never deletes: `drop-record` and `drop-ledger` end the " +
  "customer record, the ledger and the cart by a swap to a tombstone of " +
  "exactly `{ tombstone: true, at, by }`, delete none of them, nor a " +
  "member code's index, and a cut at any of those swaps reruns to the " +
  "same end.", async (t) => {
  quiet(t);

  const spec = WORLDS["an account"];
  const wire = netted(t);
  const { w, writes } = await writesOf(t, spec, wire);
  const kept = writes.filter((x) => x.method === "delete" && (
    [RECORD, LEDGER, CART].includes(x.key)
      || x.key.startsWith("member-id/")));

  await untilEnded(w, PAT.email);
  assert.equal(recordOf(w.stores, PAT.email)?.end?.status, "done",
    "the deletion done");
  await ended(w, "uncut");
  assert.deepEqual(kept.map((x) => `${x.method} ${x.key}`), [],
    "no delete of the record, the ledger, the cart or a member code's " +
    "index");
  for (const key of [RECORD, LEDGER, CART]) {
    const swaps = writes.filter((x) => x.key === key && x.method === "swap"
      && isTombstone(x.value));

    assert.equal(swaps.length, 1, `${key}: one swap to a tombstone`);
    for (const mode of ["throw", "lose"]) {
      const where = `${key}, its swap cut (${mode})`;
      const cut = wire(await spec.make(t));

      cut.time(NOW);
      await askDeletion(cut, PAT.email, {
        stores: cutAtWrite(cut.stores, swaps[0].at, mode),
      });
      assert.ok(await untilEnded(cut, PAT.email), `${where}: rerun`);
      assert.equal(recordOf(cut.stores, PAT.email)?.end?.status ?? "done",
        "done", `${where}: done`);
      await ended(cut, where);
    }
  }
});

test("30, a new account at the address afterwards: a sign-up, a sign-in, " +
  "a cart carried in and a checkout there work as at any free address, " +
  "writing over the tombstones, and a second deletion deletes the new " +
  "account.",
async (t) => {
  quiet(t);

  const spec = WORLDS["an account"];
  const wire = netted(t);
  const w = wire(await spec.make(t));

  w.time(NOW);
  await askDeletion(w, PAT.email);
  assert.ok(await untilEnded(w, PAT.email), "the first deletion ended");
  await ended(w, "after the first deletion");

  // A sign-up and sign-in a day on.
  const day = later(24 * HOUR);
  const asked = await askLink(w, PAT.email, day);

  assert.deepEqual([asked.status, asked.body], [200, { ok: true }],
    "today's answer to a link request");

  const signed = await follow(w, tokenTo(w), later(24 * HOUR + MINUTE));
  const fresh = await sessionAt(w.stores, cookieId(signed),
    later(24 * HOUR + 2 * MINUTE));

  assert.equal(fresh?.email, PAT.email, "signed in at the address");
  assert.equal(isTombstone(w.stores.customers.data.get(RECORD)), false,
    "the new record written over the tombstone");

  // A guest draft carried in at sign-in, saved before the deletion ran:
  // the cart's tombstone is no cart, so the draft is kept.
  const draft = await saveCart(w.stores, { email: PAT.email }, {
    payload: { lines: [{ sku: SKU, qty: 2 }] },
    savedAt: later(-HOUR).getTime(),
  }, { now: later(24 * HOUR + 3 * MINUTE) });

  assert.equal(draft.kept, true, "the draft kept over the tombstone");
  assert.deepEqual((await getCart(w.stores, { email: PAT.email })).cart
    ?.payload?.lines, [{ sku: SKU, qty: 2 }], "the new account's cart");

  // A checkout there.
  await setCount(w.stores, SKU, 20);

  // For pickup the day after it is placed, as a customer then would.
  const placedAt = later(25 * HOUR);
  const pickupDay = new Date(placedAt.getTime() + 24 * HOUR)
    .toLocaleDateString("en-CA", { timeZone: TZ });
  const placed = await placeAt(w, body([item(SKU)], 3_000, {
    customer: { email: PAT.email },
    fulfilment: { ...PICKUP, date: pickupDay },
  }), placedAt, { session: fresh });

  assert.equal(placed.status, 200, "the order placed");
  assert.equal((await ordersFor(w.stores, PAT.email)).length, 1,
    "the new account's one order");

  // Picked up on its day, so no order of the new account's is open.
  const [{ id }] = await ordersFor(w.stores, PAT.email);

  await setStatus(w.stores, id, "fulfilled", later(48 * HOUR),
    { source: "farm" });

  // A second deletion, of the new account.
  const second = later(49 * HOUR);

  w.time(second);

  const again = await forgetCustomer(w.stores, PAT.email, {
    apply: true, by: "farmhand", runner: "cli", env: MOVE_ENV, now: second,
    mail: w.box.mail, fetchImpl: w.net.fetchImpl,
  }).catch((error) => ({ error }));

  assert.equal(again.error, undefined, "the second deletion asked");
  for (const hours of [50, 51, 53, 57]) {
    if (recordOf(w.stores, PAT.email)?.end?.status === "done"
      && Date.parse(recordOf(w.stores, PAT.email).createdAt) >= second
        .getTime()) break;
    await jobsAt(w, later(hours * HOUR), { env: MOVE_ENV });
  }

  const record = recordOf(w.stores, PAT.email);

  assert.deepEqual([record?.end?.status, Date.parse(record?.createdAt)
    >= second.getTime()], ["done", true], "the second deletion done");
  await ended(w, "after the second deletion");
  assert.equal(new Date(w.stores.customers.data.get(RECORD).at).getTime()
    >= second.getTime(), true, "ended again by the second");
});

test("30, `follow`: two runs at it make one followed deletion, through " +
  "its create marker, and a stale one after that deletion ended starts " +
  "none.", async (t) => {
  quiet(t);

  const spec = WORLDS["an account renamed away while `land` runs"];
  const wire = netted(t);
  const { writes } = await writesOf(t, spec, wire);
  const marker = writes.find((x) => x.key.startsWith("deletion-followed/"));

  assert.ok(marker, "`follow` creates its marker");
  assert.ok(!marker.key.includes(PAT.email) && !marker.key.includes(
    ROBIN.email), "the marker holds hashes only");
  assert.deepEqual(Object.keys(marker.value ?? {}).sort(), ["at", "run"],
    "the marker made holding `{ run, at }`");

  const once = (w, where) => {
    assert.equal(recordOf(w.stores, ROBIN.email)?.end?.status, "done",
      `${where}: the followed deletion done`);
    assert.equal(deletionLettersTo(w, ROBIN.email), 1,
      `${where}: one final email`);
  };
  const MEANWHILE = {
    "another run followed": finish(PAT.email),
    "another run followed, and the followed deletion's record was swept":
      async (w) => {
        await finish(PAT.email)(w);
        await jobsAt(w, later(48 * HOUR));
      },
  };

  for (const [what, meanwhile] of Object.entries(MEANWHILE)) {
    const where = `stalled before the marker, ${what}`;
    const w = wire(await spec.make(t));
    const woke = {};
    const stores = watched(w.stores, async (i, name, key, value, write) => {
      if (i === marker.at) {
        await meanwhile(w);
        woke.world = snapshot(w.stores);
        woke.letters = deletionLettersTo(w, ROBIN.email);
      }

      return write();
    });

    w.time(NOW);
    await askDeletion(w, PAT.email, { stores });
    assert.ok(woke.world, `${where}: the stale run woke`);
    assert.equal(woke.letters, 1, `${where}: the other run followed once`);
    assert.equal(snapshot(w.stores), woke.world,
      `${where}: no second followed deletion`);
    assert.equal(deletionLettersTo(w, ROBIN.email), 1,
      `${where}: still one final email`);
  }

  for (const mode of ["throw", "lose"]) {
    const where = `the marker's create cut (${mode}), then the rerun`;
    const w = wire(await spec.make(t));

    w.time(NOW);
    await askDeletion(w, PAT.email, {
      stores: cutAtWrite(w.stores, marker.at, mode),
    });
    await finish(PAT.email)(w);
    once(w, where);
  }

  // The marker made, and its maker stopped before the followed deletion
  // started: the rerun takes the marker over and starts it.
  const where = "the marker made, its maker stopped at its next write";
  const w = wire(await spec.make(t));

  w.time(NOW);
  await askDeletion(w, PAT.email, {
    stores: cutAtWrite(w.stores, marker.at + 1, "throw"),
  });

  const made = [...w.stores.jobs.data, ...w.stores.customers.data]
    .find(([key]) => key === marker.key)?.[1];

  assert.deepEqual([typeof made?.run, made?.started ?? null],
    ["string", null], `${where}: the maker's marker, not started`);
  await finish(PAT.email)(w);
  once(w, where);

  const after = [...w.stores.jobs.data, ...w.stores.customers.data]
    .find(([key]) => key === marker.key)?.[1];

  assert.equal(after?.started, true, `${where}: the marker started`);
  assert.notEqual(after?.run, made.run, `${where}: under the rerun's own run`);
});

test("30, outward calls: the codes email and the kept-account email each " +
  "carry an `Idempotency-Key` of the deletion's key, C and the step.",
async (t) => {
  await t.test("the codes email", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });

    await asCustomer(w);

    const created = recordOf(w.stores)?.createdAt;
    const sent = mailTo(w).filter((m) => /reissued/.test(
      String(m.idempotencyKey)));

    assert.equal(sent.length, 1, "the codes email");
    for (const part of [keyOf(), created, "email"]) {
      assert.ok(String(sent[0].idempotencyKey).includes(part),
        `its key holds ${part === created ? "C" : part}`);
    }
  });

  await t.test("the kept-account email", async (s) => {
    quiet(s);

    const w = await world(s, { amount: AMOUNT });
    const paid = await paidAround(w, async () => {
      await asCustomer(w, { stores: cutAt(w.stores, "cards", "throw") });
    });

    assert.equal(paid.status, 200, "an open order");

    const created = recordOf(w.stores)?.createdAt;

    await jobsAt(w, later(HOUR + MINUTE));
    assert.equal(recordOf(w.stores)?.state?.outcome, "drop", "the drop");

    const sent = mailTo(w).filter((m) => /kept/.test(
      String(m.idempotencyKey)));

    assert.equal(sent.length, 1, "the kept-account email");
    for (const part of [keyOf(), created, "kept-email"]) {
      assert.ok(String(sent[0].idempotencyKey).includes(part),
        `its key holds ${part === created ? "C" : part}`);
    }
  });
});

test("30, Resend's contact removal: bounded by the read before it, so a " +
  "stale run that passed its read makes that one call and nothing " +
  "more, and one stalled before it makes none.", async (t) => {
  quiet(t);

  const spec = WORLDS["an account"];
  const wire = netted(t);
  const removal = (url, init = {}) => init.method === "DELETE"
    && new URL(String(url)).hostname === "api.resend.com";

  for (const before of [false, true]) {
    const where = before ? "stalled before its read"
      : "stalled inside the call";
    const w = wire(await spec.make(t));
    const fetchOf = w.net.fetchImpl;
    const calls = [];
    const woke = {};
    const stall = async () => {
      if (woke.world) return;
      await finish(PAT.email)(w);
      woke.world = snapshot(w.stores);
      woke.calls = calls.length;
    };
    const stores = watched(w.stores, async (i, name, key, value, write) => {
      const answer = await write();

      if (before && key === pathOf() && value?.steps?.resend?.startedAt
        && !value.steps.resend.doneAt) {
        await stall();
      }

      return answer;
    });

    w.net.fetchImpl = async (url, init = {}) => {
      if (!before && removal(url, init)) await stall();
      calls.push(`${init.method || "GET"} ${new URL(String(url)).pathname}`);

      return fetchOf(url, init);
    };
    w.time(NOW);
    await askDeletion(w, PAT.email, { stores });
    assert.ok(woke.world, `${where}: the stale run woke`);
    assert.deepEqual(calls.slice(woke.calls), before ? []
      : [`DELETE /audiences/aud/contacts/${encodeURIComponent(PAT.email)}`],
    `${where}: the calls after it woke`);
    assert.equal(snapshot(w.stores), woke.world,
      `${where}: nothing of the stale run's landed`);
  }
});
