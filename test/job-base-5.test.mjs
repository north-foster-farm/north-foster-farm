// Criteria test for the shared base of resumable jobs: property 31 of
// the 31 that docs/resumable-jobs.md, "Testing", lists, named for it;
// 1 to 30 are test/job-base.test.mjs to test/job-base-4.test.mjs.
// Written from the doc, before the base was changed, by an agent that
// did not change it. What the test expects is the contract.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  base, SECOND, MINUTE, at, KEY, ONE, world, toyJob, run, recordOf, endOf,
  commandOf,
} from "./job-toy.mjs";

const STEPS = ["hold", "charge", "notify"];

// Each step's `ctx.passed`, as [run, step, passed], kept in `seen`.
const watching = (w, seen, label) => {
  for (const name of STEPS) {
    const before = w.hooks[`before:${name}`];

    w.hooks[`before:${name}`] = (ctx) => {
      seen.push([label.now, name, ctx.passed]);

      return before?.(ctx);
    };
  }
};

test("31. `ctx.passed` is true for every step of the run that passed a " +
  "park, by `jobs resume` or a rerun given `--resume`, and false in " +
  "every other run: a toy step that parks when `again` and not `passed` " +
  "parks again on a plain retry and goes on when the park is passed.",
ONE, async (t) => {
  const { Park } = await base();

  // Parked at its first step, then passed: every step sees it.
  const passers = {
    "a rerun given --resume": (w, job) => run(w, job,
      { runner: "cli", resume: true, now: at(MINUTE) }),
    "jobs resume": (w, job) => commandOf(w, [job])("resume", ["toy", KEY]),
  };

  for (const [by, pass] of Object.entries(passers)) {
    await t.test(`passed by ${by}`, async () => {
      const w = await world();
      const job = await toyJob();
      const seen = [];
      const label = { now: "plain" };

      w.hooks["before:hold"] = () => {
        if (!w.free) throw new Park("unreachable");
      };
      watching(w, seen, label);
      await run(w, job);
      assert.equal(recordOf(w)?.parked?.reason, "unreachable");
      w.free = true;
      label.now = "passed";
      await pass(w, job);
      assert.equal(endOf(w), "done");
      assert.deepEqual(seen, [["plain", "hold", false],
        ...STEPS.map((name) => ["passed", name, true])],
      "false in the plain run, true at every step of the passing one");
    });
  }

  await t.test("false on a --resume that passes no park", async () => {
    const w = await world();
    const job = await toyJob();
    const seen = [];

    watching(w, seen, { now: "resumed" });
    await run(w, job, { runner: "cli", resume: true });
    assert.deepEqual(seen, STEPS.map((name) => ["resumed", name, false]));
  });

  // A record left by a failure, not parked: a --resume passes no park.
  await t.test("false on a --resume of a failed run, not parked",
    async () => {
      const w = await world();
      const job = await toyJob();
      const seen = [];

      w.hooks["before:notify"] = (ctx) => {
        if (!ctx.again) throw new Error("the service timed out");
      };
      await run(w, job);
      assert.ok(recordOf(w) && !recordOf(w).parked, "failed, not parked");
      watching(w, seen, { now: "resumed" });
      await run(w, job, { runner: "cli", resume: true, now: at(SECOND) });
      assert.deepEqual(seen, [["resumed", "notify", false]]);
      assert.equal(endOf(w), "done");
    });

  // The toy step: once it may have happened, it goes on only when the
  // farm passes the park.
  await t.test("parks on a retry, goes on when passed", async () => {
    const w = await world();
    const job = await toyJob();

    w.hooks["before:notify"] = (ctx) => {
      if (!ctx.again) throw new Error("the service timed out");
      if (!ctx.passed) throw new Park("unreachable");
    };
    await run(w, job);

    const retry = await run(w, job, { now: at(SECOND) });

    assert.deepEqual([retry.status, retry.reason], ["parked", "unreachable"],
      "a plain retry parks");

    const again = await run(w, job, { now: at(2 * SECOND) });

    assert.equal(again.status, "parked", "and stays parked");
    assert.equal(w.ran.notify, 2, "the parked job ran no step");
    assert.equal((await run(w, job, { runner: "cli", resume: true,
      now: at(3 * SECOND) })).status, "done", "passed, it goes on");
    assert.equal(endOf(w), "done");
  });
});
