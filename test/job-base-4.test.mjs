// Criteria tests for the shared base of resumable jobs: properties 25
// to 28 of the 28 that docs/resumable-jobs.md, "Testing", lists, one
// test each, named for it; 1 to 10 are test/job-base.test.mjs, 11 to 17
// test/job-base-2.test.mjs and 18 to 24 test/job-base-3.test.mjs.
// Written from the doc, before the base was read, by an agent that did
// not write the base. What each test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import { faultyStore, interleaved, snapshot } from "./job-kit.mjs";
import {
  base, SECOND, MINUTE, HOUR, DAY, LEASE, at, ENV, PAT, KEY, PATH,
  INPUT, ONE, live, world, toyJob, run, times, recordOf, endOf, gate,
  failing, commandOf, CODE, SHOWN,
} from "./job-toy.mjs";

const WALLET = "toy/wallet";
const balanceOf = async (w) => (await w.stores.customers.get(WALLET)).balance;

// The sweep on stores of its own, as the jobs run calls it.
const sweepOn = async (w, stores, jobs, now) =>
  (await base()).resumeStalled(stores, jobs,
    { ...times(now), by: "jobs", env: ENV, mail: w.box.mail });

// The request: 5 cents, its terms `{ cents }`.
const FIVE = { ...INPUT, amount: 5 };
const cents = ({ amount }) => ({ cents: amount });

// A recall that rebuilds the input from the domain record and the
// record's terms, and keeps what it was given.
const byTerms = (seen) => async (stores, record) => {
  seen.push(record.terms);

  return { ...await stores.customers.get(`toy/${record.key}`),
    amount: record.terms?.cents };
};

// The toy money job asked for 5, cut after the write that made its
// record and before its first state write.
const cutShort = async (recall, over = {}) => {
  const w = await world();
  const seen = [];
  const job = await toyJob({ terms: cents,
    recall: (recall || byTerms)(seen), ...over });
  let writes = 0;
  const jobs = faultyStore(w.stores.jobs, (method, key) => {
    if (key !== PATH) return null;
    writes += 1;

    return writes > 1 ? "throw" : null;
  });

  await run(w, job, { input: FIVE, stores: { ...w.stores, jobs } })
    .catch(() => null);

  const record = recordOf(w);

  assert.deepEqual(record?.terms, { cents: 5 },
    "the terms, written by the write that made the record");
  assert.equal(record.state, null, "cut before its first state write");

  return { w, job, seen };
};

test("25. A toy money job with `terms` `{ cents }`, asked for 5 and cut " +
  "after the write that made its record and before its first state " +
  "write, is finished by the sweep and by `jobs resume` for 5 alone: " +
  "`recall` is given the record's terms, an input whose terms differ " +
  "parks `recall-mismatch` with nothing run, and a retry asking 5 meets " +
  "the record and finishes it.", ONE, async (t) => {
  const finishers = {
    sweep: (w, job) => sweepOn(w, w.stores, [job], at(HOUR)),
    "jobs resume": (w, job) => commandOf(w, [job])("resume", ["toy", KEY]),
  };

  for (const [by, finish] of Object.entries(finishers)) {
    await t.test(`${by}: finished for 5`, async () => {
      const { w, job, seen } = await cutShort();

      await finish(w, job);
      assert.equal(endOf(w), "done", "finished");
      assert.deepEqual(seen, [{ cents: 5 }], "recall given the terms");
      assert.equal(await balanceOf(w), 1_995, "for 5 alone");
    });

    // The toy's own recall, which reads the domain record alone: 500.
    await t.test(`${by}: other terms park`, async () => {
      const ignoring = () => async (stores, record) =>
        stores.customers.get(`toy/${record.key}`);
      const { w, job } = await cutShort(ignoring);

      await finish(w, job).catch(() => null);
      assert.equal(recordOf(w)?.parked?.reason, "recall-mismatch");
      assert.equal(w.started, 1, "`start` ran only in the cut run");
      assert.deepEqual(w.ran, { hold: 0, charge: 0, notify: 0 },
        "no step ran");
      assert.equal(await balanceOf(w), 2_000, "no money moved");
    });
  }

  await t.test("a retry asking 5 finishes it", async () => {
    const { w, job } = await cutShort();
    const retry = await run(w, job, { input: FIVE, now: at(MINUTE) });

    assert.equal(retry.status, "done");
    assert.equal(retry.resumed, true, "it met the record");
    assert.equal(endOf(w), "done");
    assert.equal(await balanceOf(w), 1_995);
  });

  // The coordinator's ruling (2026-12-15): with `terms` and no
  // `matches`, the default `matches` needs the input's terms to equal
  // the record's, and a retry asking otherwise is refused as another
  // subject is. A job's own `matches` still decides.
  await t.test("a retry asking other terms is refused", async () => {
    const { w, job } = await cutShort();
    const before = snapshot(w.stores);
    const retry = await run(w, job, { input: { ...FIVE, amount: 10 },
      now: at(MINUTE) });

    assert.deepEqual([retry.status, retry.reason], ["refused", "other"],
      "refused, reason `other`");
    assert.equal(snapshot(w.stores), before, "nothing written");
    assert.deepEqual(w.ran, { hold: 0, charge: 0, notify: 0 },
      "no step ran");

    const own = await cutShort(null, { matches: () => true });
    const carried = await run(own.w, own.job,
      { input: { ...FIVE, amount: 10 }, now: at(MINUTE) });

    assert.notEqual(carried.status, "refused", "a job's own `matches` wins");
  });
});

// A job with `abandon`, parked at `tries` with null state: `start`
// failed at every try. Not `parked`: it failed once, at its first step,
// before any money step.
const stranded = async (parked = true) => {
  const w = await world();
  const fenced = [];
  const job = await toyJob({ name: "toy-gone", recall: undefined,
    tries: parked ? 2 : 5,
    abandon: { after: DAY, run: async ({ record }) => {
      const stored = live.w.stores.jobs.data.get(
        `job/toy-gone/${record.key}`);

      fenced.push([stored?.ending?.by ?? null, stored?.claim?.by ?? null]);
      live.w.abandoned += 1;
    } } });

  w.hooks[parked ? "before:start" : "before:hold"] =
    failing("the ledger is down");
  await run(w, job);
  if (parked) await run(w, job, { now: at(SECOND) });

  const record = recordOf(w, PAT, "toy-gone");

  if (parked) {
    assert.equal(record?.parked?.reason, "tries", "parked at `tries`");
    assert.equal(record.state, null, "with null state");
  } else {
    assert.equal(record?.parked, null, "not parked");
  }

  return { w, job, fenced, path: `job/toy-gone/${KEY}` };
};

// The sweep's claim on a due record, lost to another run's.
const lostClaim = async (parked) => {
  const { w, job, path } = await stranded(parked);
  let theirs = null;
  const taking = interleaved(w.stores.jobs, (method, key) => key === path,
    async () => {
      const record = await w.stores.jobs.get(path);

      theirs = { ...record, claim: { run: "another-run", n: 0,
        by: "cli", until: at(3 * DAY).toISOString(), ended: false } };
      await w.stores.jobs.set(path, theirs);
    });
  const report = await sweepOn(w, { ...w.stores, jobs: taking }, [job],
    at(2 * DAY));

  assert.ok(theirs, "another run claimed it as the sweep did");
  assert.deepEqual(recordOf(w, PAT, "toy-gone"), theirs,
    "the other run's claim stays");
  assert.equal(w.abandoned, 0, "`abandon.run` did not run");
  assert.deepEqual([report.left, report.abandoned, report.resumed],
    [1, 0, 0], "counted in `left` alone");
};

test("26. A job with `abandon` whose record is parked at `tries` with " +
  "null state is abandoned by the sweep once `abandon.after` has passed: " +
  "claimed, `ending` written, `abandon.run` run, the end mark written. A " +
  "claim lost to another run counts the record in `left`.", ONE,
async (t) => {
  await t.test("abandoned once due", async () => {
    const { w, job, fenced } = await stranded();
    const early = JSON.stringify(recordOf(w, PAT, "toy-gone"));

    await sweepOn(w, w.stores, [job], at(HOUR));
    assert.equal(JSON.stringify(recordOf(w, PAT, "toy-gone")), early,
      "not yet due: kept as it was");

    const report = await sweepOn(w, w.stores, [job], at(2 * DAY));

    assert.deepEqual(fenced, [["abandon", "jobs"]],
      "claimed, with `ending` written before `abandon.run`");
    assert.equal(w.abandoned, 1, "`abandon.run` run");
    assert.equal(endOf(w, PAT, "toy-gone"), "abandoned", "the end mark");
    assert.equal(report.abandoned, 1);
  });

  await t.test("a lost claim counts in `left`", () => lostClaim(true));
  await t.test("a lost claim on a record not parked counts in `left`",
    () => lostClaim(false));
});

test("27. An `adopt` that marks a `money` step done is refused as a " +
  "fault: no step is marked, the try is counted, and at `tries` the job " +
  "parks.", ONE, async () => {
  const w = await world();
  const job = await toyJob({ tries: 2, adopt: async () => ({
    out: { amount: 500 }, started: ["hold", "charge"],
    done: ["hold", "charge"],
  }) });
  const unmarked = () => Object.values(recordOf(w)?.steps || {})
    .every((marks) => !marks?.startedAt && !marks?.doneAt);

  const first = await run(w, job);

  assert.equal(first.status, "failed", "a fault");
  assert.ok(unmarked(), "no step is marked");
  assert.equal(recordOf(w).tries, 1, "the try is counted");

  const second = await run(w, job, { now: at(SECOND) });

  assert.deepEqual([second.status, second.reason], ["parked", "tries"]);
  assert.equal(recordOf(w).parked?.reason, "tries", "at `tries` it parks");
  assert.ok(unmarked(), "still no step marked");
  assert.deepEqual(w.ran, { hold: 0, charge: 0, notify: 0 }, "nothing ran");
  assert.equal(await balanceOf(w), 2_000, "no money moved");
});

const holdOf = (key) => `toy/hold/${key}`;

// The toy hold, tagged with its record's `createdAt`, and the hook that
// gives back only a hold with its own record's tag. The first call of
// the hook waits at `g`: the stale run.
const tagged = async (w, g, extra = () => ({})) => {
  const giveBack = async ({ stores, record }) => {
    w.released += 1;
    if (w.released === 1) await g.wait();

    const hold = await stores.customers.get(holdOf(record.key));

    if (hold?.tag === record.createdAt) {
      await stores.customers.delete(holdOf(record.key));
    }
  };

  return toyJob({ name: "toy-tag", recall: undefined, release: giveBack,
    steps: [
      { name: "hold", run: async (ctx) => {
        await ctx.stores.customers.set(holdOf(ctx.record.key),
          { amount: ctx.state.amount, tag: ctx.record.createdAt });
        await w.hooks["after:hold"]?.(ctx);
      } },
      { name: "notify", outside: true, run: async (ctx) => {
        await w.hooks["before:notify"]?.(ctx);
      } },
    ],
    ...extra(giveBack),
  });
};

test("28. `release` and `abandon.run` given a record act only on holds " +
  "tagged with its `createdAt`: a stale run's hook, finishing after a " +
  "newer record took the key, leaves the newer record's holds in place. " +
  "Tested on a toy hold.", ONE, async (t) => {
  const { Park, Refuse } = await base();
  const unreachable = () => {
    throw new Park("unreachable");
  };

  await t.test("`release`", async () => {
    const w = await world();
    const g = gate();
    const job = await tagged(w, g);

    w.hooks["after:hold"] = () => {
      if (!w.newer) throw new Refuse("taken");
    };
    w.hooks["before:notify"] = unreachable;

    const stale = run(w, job);

    await g.arrived;
    await run(w, job, { now: at(LEASE.request + SECOND) });
    assert.equal(endOf(w, PAT, "toy-tag"), "refused", "taken over, ended");
    w.newer = true;
    assert.equal((await run(w, job, { now: at(MINUTE) })).status, "parked",
      "a newer record holds the key");

    const held = await w.stores.customers.get(holdOf(KEY));

    assert.equal(held?.tag, at(MINUTE).toISOString(), "its own hold");
    g.free();
    await stale;
    assert.deepEqual(await w.stores.customers.get(holdOf(KEY)), held,
      "the stale `release` left it in place");
  });

  await t.test("`abandon.run`", async () => {
    const v = await world();
    const h = gate();
    const job = await tagged(v, h, (giveBack) => ({ release: undefined,
      abandon: { after: DAY, run: giveBack } }));
    const due = at(2 * DAY);

    v.hooks["before:notify"] = (ctx) => {
      if (v.newer) unreachable(ctx);
      throw new Error("the service is down");
    };
    await run(v, job);

    const stale = sweepOn(v, v.stores, [job], due);

    await h.arrived;
    await sweepOn(v, v.stores, [job], at(LEASE.jobs + SECOND, due));
    assert.equal(endOf(v, PAT, "toy-tag"), "abandoned", "taken over, ended");
    v.newer = true;
    assert.equal((await run(v, job, { now: at(2 * MINUTE, due) })).status,
      "parked", "a newer record holds the key");

    const held = await v.stores.customers.get(holdOf(KEY));

    assert.equal(held?.tag, at(2 * MINUTE, due).toISOString(),
      "its own hold");
    h.free();
    await stale;
    assert.deepEqual(await v.stores.customers.get(holdOf(KEY)), held,
      "the stale `abandon.run` left it in place");
  });
});

// A toy job with `abandon` whose money step ran and whose next step
// failed: once, or until it parked at `tries`.
const pastMoney = async (parked) => {
  const w = await world();
  const job = await toyJob({ name: "toy-gone", recall: undefined, tries: 2,
    abandon: { after: DAY, run: async () => {
      live.w.abandoned += 1;
    } } });

  w.hooks["before:notify"] = failing("the service is down");
  await run(w, job);
  if (parked) await run(w, job, { now: at(SECOND) });

  const record = recordOf(w, PAT, "toy-gone");

  assert.ok(record?.steps?.charge?.startedAt, "its money step started");
  assert.equal(record.parked?.reason ?? null, parked ? "tries" : null);

  return { w, job };
};

test("29. A record whose money step has started is never abandoned: due " +
  "for abandon, parked or not, the sweep calls no `abandon`, gives no " +
  "hold back and does not end it, but parks it `refused-late` and tells " +
  "the farm once. A record no money step has started on is abandoned " +
  "when due.", ONE, async (t) => {
  const due = at(2 * DAY);

  for (const parked of [false, true]) {
    await t.test(parked ? "parked at `tries`" : "not parked", async () => {
      const { w, job } = await pastMoney(parked);
      const hold = await w.stores.customers.get(holdOf(KEY));

      assert.ok(hold, "the toy holds");
      await sweepOn(w, w.stores, [job], due);
      await sweepOn(w, w.stores, [job], at(15 * MINUTE, due));
      assert.equal(w.abandoned, 0, "`abandon` never called");
      assert.deepEqual(await w.stores.customers.get(holdOf(KEY)), hold,
        "no hold given back");
      assert.equal(endOf(w, PAT, "toy-gone"), null, "not ended");
      assert.equal(recordOf(w, PAT, "toy-gone")?.parked?.reason,
        "refused-late", "parked `refused-late`");
      assert.equal(w.box.sent.filter((m) => (m.subject || "")
        .includes("job.toy-gone.refused-late")).length, 1, "told once");
    });
  }

  await t.test("no money step started: abandoned", async () => {
    const { w, job } = await stranded(false);

    await sweepOn(w, w.stores, [job], due);
    assert.equal(w.abandoned, 1, "`abandon.run` run");
    assert.equal(endOf(w, PAT, "toy-gone"), "abandoned", "the end mark");
  });
});

test("30. Terms are held to the record's rules: a job whose `terms` " +
  "returns an address, a code or a nested value is refused when the " +
  "record is created, with nothing written, as the same value in state " +
  "would be.", ONE, async () => {
  const cases = {
    address: () => ({ to: PAT }),
    code: () => ({ card: CODE }),
    "code as shown": () => ({ card: SHOWN }),
    nested: () => ({ edit: { key: "edit-1" } }),
  };

  for (const [name, terms] of Object.entries(cases)) {
    const w = await world();
    const job = await toyJob({ name: "toy-terms", terms });
    const before = snapshot(w.stores);
    const result = await run(w, job)
      .catch((error) => ({ status: "rejected", error }));

    assert.notEqual(result.status, "done", `${name}: refused`);
    assert.equal(snapshot(w.stores), before, `${name}: nothing written`);
    assert.equal(w.started, 0, `${name}: nothing ran`);
  }

  // Flat and record-safe: written.
  const w = await world();
  const flat = { cents: 5, source: "farm" };
  const job = await toyJob({ name: "toy-terms", terms: () => flat });

  assert.equal((await run(w, job)).status, "done");
  assert.deepEqual(recordOf(w, PAT, "toy-terms")?.terms, flat);
});
