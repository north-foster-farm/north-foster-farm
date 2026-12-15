// The implementer's own tests of the resumable jobs base, for the
// guards the criteria tests (test/job-base*.test.mjs) do not reach: a
// write's read-back, the count each write carries, the sweep's look at
// a live or recently written record, a resume with nothing to run on,
// the delete held to the sweep's time (lib/store-deadline.mjs), a
// nested run's options, and the sweep's parked and lost records.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  capped, deleteWithin,
} from "../netlify/functions/lib/store-deadline.mjs";
import { interleaved, watched } from "./job-kit.mjs";
import {
  base, NOW, SECOND, MINUTE, HOUR, DAY, LEASE, ENV, PAT, KEY, PATH, INPUT, ONE,
  CLEARING, at, world, toyJob, run, times, recordOf, endOf, gate, failing,
  alertsOf, takenBy, sweepOf, commandOf, frozenAt,
} from "./job-toy.mjs";
import { capture } from "./merge-rerun-setup.mjs";

// The jobs store with `after(store, key, before)` run once, just after
// the first swap whose value `pick` chooses was made, `before` the
// record as it stood.
const afterSwap = (store, pick, after) => {
  let done = false;

  return {
    ...store,
    swap: async (key, value, etag) => {
      const before = await store.getTagged(key);
      const made = await store.swap(key, value, etag);

      if (made && !done && pick(value)) {
        done = true;
        await after(store, key, before);
      }

      return made;
    },
  };
};

const planned = (value) => value.state !== null;

test("a read-back that finds the run's own earlier write steps back",
  ONE, async () => {
    const w = await world();
    let stale = null;
    const held = (value) => Boolean(value.steps.hold?.doneAt);
    const jobs = afterSwap(w.stores.jobs, held, (store, key, before) => {
      stale = before;
    });
    const reading = { ...jobs, getTagged: async (key) => {
      const found = stale;

      stale = null;

      return found || jobs.getTagged(key);
    } };
    const result = await run(w, await toyJob(),
      { stores: { ...w.stores, jobs: reading } });

    assert.equal(result.status, "busy");
    assert.equal(w.ran.hold, 1, "no step runs again on a stale read");
  });

test("a read-back that finds another run's claim steps back", ONE,
  async () => {
    const w = await world();
    let theirs = null;
    const jobs = afterSwap(w.stores.jobs, planned, async (store, key) => {
      theirs = await takenBy(store, key);
    });
    const result = await run(w, await toyJob(),
      { stores: { ...w.stores, jobs } });

    assert.equal(result.status, "busy");
    assert.equal(w.ran.hold, 0, "no step runs under another's claim");
    assert.deepEqual(recordOf(w), theirs, "and the other's record stands");
  });

test("each write of a run counts one more in its claim", ONE, async () => {
  const w = await world();
  const jobs = watched(w.stores.jobs);

  await run(w, await toyJob(), { stores: { ...w.stores, jobs } });

  const counts = jobs.writes.filter((x) => x.key === PATH)
    .map((x) => x.value.claim.n);

  assert.ok(counts.length > 3);
  assert.deepEqual(counts, counts.map((n, i) => i), "0, 1, 2 and on");
});

// A job no run can finish by itself, failed at NOW.
const lostJob = async (w) => {
  const job = await toyJob({ name: "toy-lost", recall: undefined,
    stuckAfter: HOUR });

  w.hooks["before:notify"] = failing("the service is down");
  await run(w, job);

  return job;
};

test("a job is stuck by its last write, never by its age", ONE,
  async (t) => {
    const lines = capture(t);
    const w = await world();
    const job = await lostJob(w);

    await run(w, job, { now: new Date(NOW.getTime() + 50 * MINUTE) });
    await sweepOf(w, [job])(new Date(NOW.getTime() + 70 * MINUTE));
    assert.equal(recordOf(w, PAT, "toy-lost").toldAt, null,
      "written 20 minutes ago: not stuck");
    await sweepOf(w, [job])(new Date(NOW.getTime() + 111 * MINUTE));
    assert.equal(alertsOf(lines, w.box.sent, "job.toy-lost.stuck").mailed
      .length, 1, "an hour after its last write: told");
  });

test("the sweep tells nothing of a job a run holds", ONE, async (t) => {
  const { claimJob } = await base();
  const lines = capture(t);
  const w = await world();
  const job = await lostJob(w);
  const later = new Date(NOW.getTime() + 2 * HOUR);

  await claimJob(w.stores, job, INPUT, {
    ...times(new Date(later.getTime() - SECOND)), by: "farm", runner: "cli",
  });
  await sweepOf(w, [job])(later);
  assert.equal(recordOf(w, PAT, "toy-lost").toldAt, null);
  assert.equal(alertsOf(lines, w.box.sent, "job.toy-lost.stuck").mailed
    .length, 0);
});

test("a recall that gives nothing tells the job stuck, its time kept",
  ONE, async (t) => {
    const lines = capture(t);
    const w = await world();
    const job = await toyJob({ name: "toy-none", recall: async () => null,
      stuckAfter: HOUR });

    w.hooks["before:notify"] = failing("the service is down");
    await run(w, job);

    const written = recordOf(w, PAT, "toy-none").updatedAt;

    await sweepOf(w, [job])(new Date(NOW.getTime() + 2 * HOUR));
    assert.ok(recordOf(w, PAT, "toy-none").toldAt);
    assert.equal(recordOf(w, PAT, "toy-none").updatedAt, written);
    assert.equal(alertsOf(lines, w.box.sent, "job.toy-none.stuck").mailed
      .length, 1);
  });

test("a resume with nothing to run on puts the park back", ONE,
  async () => {
    const w = await world();
    const job = await toyJob({ name: "toy-none", recall: async () => null,
      tries: 1 });

    w.hooks["before:notify"] = failing("the service is down");
    await run(w, job);

    const { parked, tries } = recordOf(w, PAT, "toy-none");

    await assert.rejects(commandOf(w, [job])("resume",
      ["toy-none", recordOf(w, PAT, "toy-none").key]), /--resume/);
    assert.deepEqual(recordOf(w, PAT, "toy-none").parked, parked);
    assert.equal(recordOf(w, PAT, "toy-none").tries, tries);
    assert.equal(w.ran.notify, 1, "no step ran");
  });

test("a delete held to a time sends nothing once it is up", async () => {
  const calls = [];
  const fetch = capped(async (url, options) => {
    calls.push(options.signal ? "capped" : "plain");

    return new Response(null, { status: 204 });
  });
  const blobs = { delete: async () => (await fetch("u", {})).status };

  assert.equal(await deleteWithin(blobs, "k"), 204, "no time: as before");
  assert.equal(await deleteWithin(blobs, "k", 5 * SECOND), 204,
    "within its time, each attempt cut");
  assert.equal(await deleteWithin(blobs, "k", 0), 408, "after it, none sent");
  assert.deepEqual(calls, ["plain", "capped"]);
});

// A toy job refused after `hold`, its release waiting at a gate on its
// first run: a record with `ending` written and the hook under way.
const ending = async (w, over = {}) => {
  const { Refuse } = await base();
  const g = gate();
  const job = await toyJob({ release: async ({ stores }) => {
    w.released += 1;
    if (w.released === 1) await g.wait();
    await stores.customers.delete(`toy/hold/${KEY}`);
  }, ...over });

  w.hooks["after:hold"] = () => {
    throw new Refuse("taken");
  };

  const dead = run(w, job);

  await g.arrived;
  delete w.hooks["after:hold"];

  return { job, dead, free: g.free };
};

test("a record past its `ending` is finished whatever the input matches",
  ONE, async () => {
    const w = await world();
    const { job, dead, free } = await ending(w, {
      matches: (record, input) => record.state.amount === input.amount,
    });
    const next = await run(w, job, { input: { ...INPUT, amount: 700 },
      now: at(LEASE.request + SECOND) });

    assert.deepEqual([next.status, next.reason], ["refused", "taken"]);
    assert.equal(w.released, 2, "the hook run again");
    assert.equal(endOf(w), "refused");
    free();
    await dead;
  });

test("the sweep finishes a record past its `ending`", ONE, async () => {
  const w = await world();
  const { job, dead, free } = await ending(w, { recall: undefined });

  free();
  await dead;
  w.released = 0;
  // The first run's end mark taken back, as if it had died in its hook.
  await w.stores.jobs.set(PATH, { ...recordOf(w), end: null,
    claim: { ...recordOf(w).claim, ended: true } });
  await sweepOf(w, [job])(at(30 * MINUTE));
  assert.equal(w.released, 1, "the hook run again");
  assert.equal(endOf(w), "refused");
  assert.deepEqual(w.ran, { hold: 1, charge: 0, notify: 0 });
});

test("a run from the record alone never starts a fresh one", ONE,
  async () => {
    const { readJob, resumeJob } = await base();
    const w = await world();
    const job = await toyJob();

    w.hooks["before:notify"] = failing("the service is down");
    await run(w, job);

    const record = await readJob(w.stores, "toy", KEY);

    delete w.hooks["before:notify"];
    await run(w, job, { now: at(SECOND) });
    assert.equal(endOf(w), "done");

    const result = await resumeJob(w.stores, job, record,
      { ...times(at(MINUTE)), by: "farmhand", env: ENV, mail: w.box.mail });

    assert.equal(result.status, "gone");
    assert.equal(w.started, 1, "no fresh job started");
    assert.equal(endOf(w), "done");
  });

test("a `clearing` mark is renewed only once it is old", ONE, async () => {
  const w = await world();
  const job = await toyJob();
  const sweepAt = at(2 * HOUR);

  await run(w, job);
  await (await base()).resumeStalled(frozenAt(w, PATH, ["delete"]), [job],
    { ...times(sweepAt), by: "jobs", env: ENV, mail: w.box.mail });

  const first = recordOf(w).clearing;

  assert.ok(first, "the delete was lost, the mark stays");
  await (await base()).resumeStalled(frozenAt(w, PATH, ["delete"]), [job],
    { ...times(at(30 * SECOND, sweepAt)), by: "jobs", env: ENV,
      mail: w.box.mail });
  assert.equal(recordOf(w).clearing, first, "within CLEARING_MS: kept");
  await sweepOf(w, [job])(at(CLEARING + SECOND, sweepAt));
  assert.equal(recordOf(w), null, "then marked afresh and deleted");
});

test("the sweep's delete is held to the time its budget leaves",
  ONE, async () => {
    const w = await world();
    const job = await toyJob();
    const asked = [];
    const jobs = { ...w.stores.jobs, delete: async (key, opts) => {
      asked.push(opts?.within);

      return w.stores.jobs.delete(key);
    } };

    await run(w, job);
    await (await base()).resumeStalled({ ...w.stores, jobs }, [job],
      { ...times(at(2 * HOUR)), by: "jobs", env: ENV, mail: w.box.mail });
    assert.equal(asked.length, 1, "the end mark's record deleted");
    assert.ok(asked[0] > 0 && asked[0] <= 10 * SECOND,
      "within the sweep's 10 s");
  });

test("each attempt of a held delete is cut, a caller's signal or not",
  { timeout: 2_000 }, async () => {
    const cut = (url, { signal }) => new Promise((resolve) => {
      signal.addEventListener("abort",
        () => resolve(new Response(null, { status: 499 })));
    });
    const fetch = capped(cut, 20);
    const outer = new AbortController();
    const blobs = { delete: async () => (await fetch("u", {})).status };
    const signalled = { delete: async () =>
      (await fetch("u", { signal: outer.signal })).status };

    assert.equal(await deleteWithin(blobs, "k", 5 * SECOND), 499);
    assert.equal(await deleteWithin(signalled, "k", 5 * SECOND), 499);
  });

test("a job a step runs with `ctx.opts` never passes its park", ONE,
  async () => {
    const { Park, defineJob, runJob } = await base();
    const w = await world();
    const inner = await toyJob({ name: "toy-inner" });
    let nested = null;
    const outer = defineJob({ name: "toy-outer", key: () => "k1",
      rerun: "bin/nff toy-outer", steps: [{ name: "nest",
        run: async (ctx) => {
          nested = await runJob(ctx.stores, inner, INPUT, ctx.opts);
        } }] });

    w.hooks["before:notify"] = () => {
      throw new Park("unreachable");
    };
    await run(w, inner);
    delete w.hooks["before:notify"];
    assert.equal(recordOf(w, PAT, "toy-inner").parked?.reason,
      "unreachable");
    await run(w, outer, { runner: "cli", resume: true, now: at(MINUTE) });
    assert.equal(nested?.status, "parked", "the nested run stepped back");
    assert.equal(recordOf(w, PAT, "toy-inner").parked?.reason,
      "unreachable", "its park kept");
  });

// The kinds of alert mailed so far.
const mailedOf = (w, kind) => w.box.sent.filter((m) => (m.subject || "")
  .includes(kind)).length;

test("the sweep leaves a parked job as it is, and tells nothing", ONE,
  async () => {
    const { Park } = await base();
    const w = await world();
    const job = await toyJob({ name: "toy-p", recall: undefined });

    w.hooks["before:notify"] = () => {
      throw new Park("unreachable");
    };
    await run(w, job);

    const parked = JSON.stringify(recordOf(w, PAT, "toy-p"));

    await sweepOf(w, [job])(at(3 * HOUR));
    assert.equal(JSON.stringify(recordOf(w, PAT, "toy-p")), parked,
      "nothing written");
    assert.equal(mailedOf(w, "job.toy-p.stuck"), 0, "nothing told");
  });

test("an abandon that loses its claim partway counts in `left`", ONE,
  async () => {
    const w = await world();
    const job = await toyJob({ name: "toy-a", recall: undefined,
      abandon: { after: DAY, run: async () => {
        w.abandoned += 1;
      } } });
    const path = `job/toy-a/${KEY}`;

    w.hooks["before:start"] = failing("the ledger is down");
    await run(w, job);

    const jobs = interleaved(w.stores.jobs,
      (method, key, n) => key === path && n === 2, async () => {
        const record = await w.stores.jobs.get(path);

        await w.stores.jobs.set(path, { ...record, claim: { ...record.claim,
          run: "another-run", n: 0, until: at(3 * DAY).toISOString(),
          ended: false } });
      });
    const report = await (await base()).resumeStalled({ ...w.stores, jobs },
      [job], { ...times(at(2 * DAY)), by: "jobs", env: ENV,
        mail: w.box.mail });

    assert.equal(recordOf(w, PAT, "toy-a").claim.run, "another-run");
    assert.equal(w.abandoned, 0, "`abandon.run` did not run");
    assert.deepEqual([report.left, report.abandoned, report.resumed],
      [1, 0, 0]);
  });

test("a record parked `refused-late` past its money is not swept again",
  ONE, async () => {
    const w = await world();
    const job = await toyJob({ name: "toy-late", recall: undefined,
      abandon: { after: DAY, run: async () => {
        w.abandoned += 1;
      } } });
    const sweep = sweepOf(w, [job]);

    w.hooks["before:notify"] = failing("the service is down");
    await run(w, job);
    await sweep(at(2 * DAY));
    assert.equal(recordOf(w, PAT, "toy-late").parked?.reason,
      "refused-late");

    const parked = JSON.stringify(recordOf(w, PAT, "toy-late"));

    await sweep(at(2 * DAY + 3 * HOUR));
    assert.equal(JSON.stringify(recordOf(w, PAT, "toy-late")), parked,
      "nothing written");
    assert.equal(mailedOf(w, "job.toy-late.refused-late"), 1, "told once");
    assert.equal(w.abandoned, 0);
  });
