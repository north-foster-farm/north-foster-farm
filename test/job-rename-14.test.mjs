// Criteria tests for the rename's criteria 38 (its stale `create` after
// a drop) and 39 (docs/resumable-jobs.md, 2026-12-16). Written from the
// document by an agent that does not build the job.
// - A stale run is the farm's rename of Pat from OLD to NEW stalled
//   inside a step, as in test/job-rename-13.test.mjs, while the farm's
//   `jobs` command an hour on, its lease long lapsed, drops it or
//   resumes it.
// - The stale-mark alert is "Site alert: job.rename.stale-mark".
// - A card record is `giftcard/<number>` and a pass `pass/<code>`, both
//   in the orders store.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { listCustomers } from "../netlify/functions/lib/admin.mjs";
import { swapCard } from "../netlify/functions/lib/giftcard-records.mjs";
import { issueCard } from "../netlify/functions/lib/giftcards.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";
import { issuePass } from "../netlify/functions/lib/passes.mjs";
import { getCustomer } from "../netlify/functions/lib/records.mjs";
import { quiet } from "./giftcard-sales.mjs";
import { jobsCli } from "./job-cardsend-kit.mjs";
import { snapshot } from "./job-kit.mjs";
import {
  ENV, HELD, HOUR, NEW, NOW, OLD, alertsOf, asFarm, balances, holdsNone,
  jobsAt, keyOf, later, pathOf, realCommands, recordOf, textOf, wholeAlert,
  world,
} from "./job-rename-kit.mjs";

const NONE = { credit: 0, giftCard: 0 };
const WRITES = ["set", "create", "swap", "delete"];
const STALE_MARK = "job.rename.stale-mark";

// `stores` with every write seen: `seen(i, name, method, key, value,
// write)`, where `write()` makes it. -> the stores
const watched = (stores, seen) => {
  const count = { i: 0 };

  return Object.fromEntries(Object.entries(stores).map(([name, store]) => [
    name, !(store?.data instanceof Map) ? store : {
      ...store,
      ...Object.fromEntries(WRITES.map((method) => [method,
        (key, value, ...rest) => {
          count.i += 1;

          return seen(count.i, name, method, key, value,
            () => store[method](key, value, ...rest));
        }])),
    }]));
};

// The drivers, each call counted in `calls`.
const drivers = (calls = []) => ({
  news: { moveContact: async () => {
    calls.push("resend");

    return "moved";
  } },
  square: { renameCustomerEmail: async () => {
    calls.push("square");

    return "renamed";
  } },
});

// The step a record is in: the first of `order` not done.
const stepIn = (record, order) => order.find((name) =>
  !record?.steps?.[name]?.doneAt) ?? null;

// The unbroken rename's writes in `world(t)` after `setup(w)`, each as
// { at, name, key, value }, and its steps in order.
const writesOf = async (t, setup) => {
  const w = await world(t);
  const writes = [];

  await setup(w);

  const stores = watched(w.stores, (at, name, method, key, value, write) => {
    writes.push({ at, name, method, key, value });

    return write();
  });

  await asFarm(w, { stores, services: drivers() });
  assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename runs");

  return { writes, order: Object.keys(recordOf(w.stores).steps) };
};

// Where `step` begins and ends in the unbroken run: the write to its
// own record that marks it begun, or for a step that writes no start
// mark the one that marks the step before it done, and the one that
// marks it done. -> { start, done }, write numbers
const boundsOf = ({ writes, order }, step) => {
  const mine = writes.filter((x) => x.key === pathOf());
  const before = order[order.indexOf(step) - 1];
  const start = (mine.find((x) => x.value?.steps?.[step]?.startedAt)
    ?? mine.find((x) => before && x.value?.steps?.[before]?.doneAt))?.at ?? 0;
  const done = mine.find((x) => x.value?.steps?.[step]?.doneAt)?.at ?? 0;

  return { start, done };
};

// The points inside `step` a run can stall at: just after the write to
// its own record that marks it begun, and just before each write it
// makes to a record the job does not own (any store but the jobs
// store), until its done mark.
const pointsIn = (run, step) => {
  const { writes } = run;
  const { start, done } = boundsOf(run, step);

  assert.ok(start > 0 && done > start, `the rename runs \`${step}\``);

  return [{ at: start, when: "after", what: `${step} begun` },
    ...writes.filter((x) => x.at > start && x.at < done && x.name !== "jobs")
      .map((x) => ({ at: x.at, when: "before",
        what: `${x.method} ${x.name} ${x.key}` }))];
};

// The numbers of the writes of `step`, from the one that marks it begun
// to the one that marks it done.
const writesIn = (run, step) => {
  const { start, done } = boundsOf(run, step);

  return run.writes.filter((x) => x.at >= start && x.at <= done)
    .map((x) => x.at);
};

// The farm's rename on `w`, stalled at `point` while `meanwhile(w)`
// runs. -> what stood when the stale run woke, { world, calls, sent }
const stalled = async (w, point, meanwhile) => {
  const calls = [];
  const woke = {};
  const stall = async () => {
    await meanwhile(w);
    woke.world = snapshot(w.stores);
    woke.calls = calls.length;
    woke.sent = w.box.sent.length;
  };
  const stores = watched(w.stores, async (i, name, method, key, value,
    write) => {
    if (i === point.at && point.when === "before") await stall();

    const answer = await write();

    if (i === point.at && point.when === "after") await stall();

    return answer;
  });

  await asFarm(w, { stores, services: drivers(calls) });
  assert.ok(woke.world, `stalled at write ${point.at}: the stale run woke`);

  return { ...woke, made: calls };
};

// The farm's `jobs` command `action` on the rename, an hour on.
// `stores`: the stores it runs on.
const jobs = (w, action, stores = w.stores) => jobsCli({ ...w, stores },
  action, ["rename", keyOf()], { when: later(HOUR), envOf: ENV })
  .catch((error) => ({ text: error.message, failed: true }));

// Every store but the jobs store, the new record's tag left out: what
// the stale-mark heal may not change.
const kept = (w) => snapshot(Object.fromEntries(Object.entries(w.stores)
  .filter(([name]) => name !== "jobs")))
  .replace(/,?"renamedBy":"[^"]*"/g, "");

test("38 (the rename's), a stale `record` create after a drop: told to " +
  "the farm by the stale-mark alert, its guide working from what it " +
  "holds, and nothing else changed.", async (t) => {
  quiet(t);

  const run = await writesOf(t, () => null);
  const create = `create customers customer/${addressHash(NEW)}`;
  const points = pointsIn(run, "record");
  // The points before the line: up to the new record's create.
  const before = points.slice(0, points.findIndex((p) => p.what === create)
    + 1);
  let landed = 0;

  assert.ok(before.length > 1, "the record step creates the new record");
  for (const point of before) {
    const where = `stalled ${point.when} write ${point.at} (${point.what}),` +
      " then the farm dropped the rename";
    const w = await world(t);

    await stalled(w, point, async () => {
      const said = await jobs(w, "drop");

      assert.ok(!said.failed && (!recordOf(w.stores)
        || recordOf(w.stores).end), `${where}: dropped`);
    });

    // Only a stale create that landed is this case.
    if (!(await getCustomer(w.stores, NEW))) continue;
    landed += 1;

    const was = kept(w);

    await jobsAt(w, later(2 * HOUR));

    const alerts = alertsOf(w, STALE_MARK);
    const text = alerts.map(textOf).join("\n");
    const listed = (await listCustomers(w.stores)).map((c) => c.email);

    assert.equal(alerts.length, 1, `${where}: one stale-mark alert`);
    wholeAlert(w, STALE_MARK);
    assert.ok(text.includes(keyOf()), `${where}: the alert names the key`);
    holdsNone(text, [OLD, NEW], `${where}: the alert`);
    for (const email of [OLD, NEW]) {
      assert.ok(text.includes(maskEmail(email)),
        `${where}: the alert masks ${maskEmail(email)}`);
      // `customers list` finds the account its mask names.
      assert.ok(listed.some((x) => maskEmail(x) === maskEmail(email)),
        `${where}: ${maskEmail(email)} found by \`customers list\``);
    }
    for (const [, command] of text.matchAll(/bin\/nff ([a-z-]+ [a-z-]+)/g)) {
      assert.ok(realCommands().has(command),
        `${where}: bin/nff ${command} is real`);
    }
    assert.equal((await getCustomer(w.stores, NEW))?.renamedBy ?? null, null,
      `${where}: the tag cleared`);
    assert.ok(await getCustomer(w.stores, OLD), `${where}: OLD's account`);
    assert.equal(kept(w), was, `${where}: nothing else changed`);
    assert.deepEqual(await balances(w.stores, OLD), HELD,
      `${where}: the money at OLD`);
    assert.deepEqual(await balances(w.stores, NEW), NONE,
      `${where}: none at NEW`);

    // Told once.
    await jobsAt(w, later(3 * HOUR));
    assert.equal(alertsOf(w, STALE_MARK).length, 1, `${where}: told once`);
    assert.equal(kept(w), was, `${where}: still nothing changed`);
  }
  assert.ok(landed > 0, "some stale create lands after the drop");
});

// Pat's cards and pass at OLD: one bought by and for OLD, one claimed
// at OLD and granted, one claimed there and still owed, and a pass
// tied to OLD.
const cardsAt = async (w) => {
  const pat = { name: "Pat Example", email: OLD };
  const bought = await issueCard(w.stores, {
    amount: 2_000, buyer: pat, recipient: pat, now: NOW,
  });
  const claim = async (granted) => {
    const { card } = await issueCard(w.stores, { amount: 1_500, now: NOW });

    await swapCard(w.stores, card.number, (stored) => ({
      ...stored, claimed: { at: NOW.toISOString(), email: OLD,
        amount: 1_500, grantedAt: granted ? NOW.toISOString() : null },
    }));

    return card.number;
  };

  await issuePass(w.stores, { email: OLD, now: NOW });

  return [bought.card.number, await claim(true), await claim(false)];
};

// The live card and pass records.
const cardRecords = (w) => [...w.stores.orders.data]
  .filter(([key]) => key.startsWith("giftcard/") || key.startsWith("pass/"));

// No card or pass names OLD in any field, and each that named it names
// NEW.
const readdressed = (w, where) => {
  const records = cardRecords(w);
  const named = records.filter(([, value]) => JSON.stringify(value)
    .includes(NEW)).map(([key]) => key);

  assert.ok(records.length >= 4, `${where}: the cards and the pass`);
  for (const [key, value] of records) {
    assert.ok(!JSON.stringify(value).includes(OLD),
      `${where}: ${key} holds no old address`);
  }
  assert.equal(named.length, 4, `${where}: each moved to NEW`);
};

test("39. A finished rename leaves the old address in no live card or " +
  "pass record, at each cut of `cards` on a rerun, and a stale run's " +
  "write there is fenced.", async (t) => {
  await t.test("unbroken", async (s) => {
    quiet(s);

    const w = await world(s);

    await cardsAt(w);
    await asFarm(w, { services: drivers() });
    assert.equal(recordOf(w.stores)?.end?.status, "done", "the rename runs");
    readdressed(w, "unbroken");
  });

  await t.test("cut at each write of `cards`, then rerun", async (s) => {
    quiet(s);

    const run = await writesOf(s, cardsAt);
    const cuts = writesIn(run, "cards");

    assert.ok(cuts.length > 2, "`cards` writes the cards");
    for (const at of cuts) {
      for (const mode of ["throw", "lose"]) {
        const where = `cut at write ${at} (${mode})`;
        const w = await world(s);

        await cardsAt(w);
        await asFarm(w, { services: drivers(), stores: watched(w.stores,
          async (i, name, method, key, value, write) => {
            if (i === at && mode === "throw") throw new Error("refused");

            const answer = await write();

            if (i === at) throw new Error("answer lost");

            return answer;
          }) });
        await jobs(w, "resume");
        assert.equal(recordOf(w.stores)?.end?.status, "done",
          `${where}: finished by the rerun`);
        readdressed(w, where);
      }
    }
  });

  await t.test("a stale run inside `cards`", async (s) => {
    quiet(s);

    const run = await writesOf(s, cardsAt);
    const meanwhile = {
      "finished the rename": (w) => jobs(w, "resume"),
      "went on past `cards`": (w) => jobs(w, "resume", watched(w.stores,
        async (i, name, method, key, value, write) => {
          const answer = await write();

          if (key === pathOf() && value?.steps?.cards?.doneAt) {
            throw new Error("the run stops here");
          }

          return answer;
        })),
    };

    for (const point of pointsIn(run, "cards")) {
      for (const [name, act] of Object.entries(meanwhile)) {
        const where = `stalled ${point.when} write ${point.at} ` +
          `(${point.what}), then another run ${name}`;
        const w = await world(s);

        await cardsAt(w);

        const woke = await stalled(w, point, act);

        assert.equal(stepIn(recordOf(w.stores), run.order) === "cards",
          false, `${where}: the other run passed \`cards\``);
        assert.equal(snapshot(w.stores), woke.world,
          `${where}: nothing of the stale run's landed`);
        assert.equal(woke.made.length, woke.calls,
          `${where}: no outside call again`);
        assert.equal(w.box.sent.length, woke.sent, `${where}: no mail again`);
      }
    }
  });
});
