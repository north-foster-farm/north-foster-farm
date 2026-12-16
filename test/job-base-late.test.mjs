// Criteria test for the shared base of resumable jobs: property 32 of
// docs/resumable-jobs.md, "Testing" (A retry past `refused-late`), which
// checkout's phase 5 brings. Written from the doc before the base took
// it, by an agent that does not build it, on the toy job of
// test/job-toy.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DAY, INPUT, MINUTE, ONE, PAT, at, base, commandOf, failing, live,
  recordOf, run, sweepOf, toyJob, world,
} from "./job-toy.mjs";

const NAME = "toy-late";
const KIND = `job.${NAME}.refused-late`;
const told = (w) => w.box.sent
  .filter((m) => String(m.subject || "").includes(KIND)).length;

// The toy money job, its terms `{ cents }`, whose `charge` started and
// failed, then was due for abandon: parked `refused-late` by the sweep.
const parkedLate = async (over = {}) => {
  const w = await world();
  const job = await toyJob({
    name: NAME, terms: ({ amount }) => ({ cents: amount }), lateRetry: true,
    abandon: { after: DAY, run: async () => {
      live.w.abandoned += 1;
    } },
    ...over,
  });

  w.hooks["before:charge"] = failing("the service is down");
  await run(w, job);
  delete w.hooks["before:charge"];
  await sweepOf(w, [job])(at(2 * DAY));

  const record = recordOf(w, PAT, NAME);

  assert.equal(record?.parked?.reason, "refused-late", "parked late");
  assert.ok(record.steps?.charge?.startedAt, "its money step started");
  assert.ok(record.errors?.length, "an error kept");
  assert.equal(told(w), 1);

  return { w, job, record };
};

test("32. A toy money job with `lateRetry`, parked `refused-late`, is"
  + " passed by a `request` run whose terms equal the record's: the park"
  + " cleared, `tries` 0, `errors` kept, `latePassed` set, the money step"
  + " run with `again`, no second alert, and no listing in `jobs stuck`"
  + " once it ends. A run with other terms, a `jobs` or `cli` run, and any"
  + " run of a job without `lateRetry` meet the park and change nothing."
  + " A record with `latePassed` due for abandon is not parked again."
  + " `defineJob` throws for `lateRetry` on a job with no `money` step.",
ONE, async (t) => {
  await t.test("passed by the request's own retry", async () => {
    const { w, job, record } = await parkedLate();
    const passed = await run(w, job, { now: at(2 * DAY + MINUTE) });
    const after = recordOf(w, PAT, NAME);
    const lines = [];

    assert.equal(passed.status, "done", JSON.stringify(passed));
    assert.equal(after.parked, null, "the park cleared");
    assert.equal(after.tries, 0);
    assert.deepEqual(after.errors, record.errors, "errors kept");
    assert.ok(after.latePassed, "latePassed set");
    assert.deepEqual(w.again.charge.at(-1), true, "run with `again`");
    assert.equal(told(w), 1, "no second alert");
    await commandOf(w, [job], { out: (line) => lines.push(String(line)) })(
      "stuck", []);
    assert.ok(!lines.join("\n").includes(record.key), lines.join("\n"));
  });

  await t.test("other terms, the jobs, the farm: the park stays",
    async () => {
      for (const how of ["other terms", "jobs", "cli"]) {
        const { w, job, record } = await parkedLate();
        const input = how === "other terms" ? { ...INPUT, amount: 7 }
          : undefined;

        await run(w, job, { now: at(2 * DAY + MINUTE),
          ...(input ? { input } : { runner: how }) });
        assert.deepEqual(recordOf(w, PAT, NAME), record, how);
        assert.equal(told(w), 1, how);
      }
    });

  await t.test("a job without `lateRetry`: the park stays", async () => {
    const { w, job, record } = await parkedLate({ lateRetry: false });

    await run(w, job, { now: at(2 * DAY + MINUTE) });
    assert.deepEqual(recordOf(w, PAT, NAME), record);
  });

  await t.test("passed, failed again, due for abandon: not parked again",
    async () => {
      const { w, job } = await parkedLate();

      w.hooks["before:charge"] = failing("the service is down again");
      await run(w, job, { now: at(2 * DAY + MINUTE) });
      assert.ok(recordOf(w, PAT, NAME).latePassed, "it passed");
      delete w.hooks["before:charge"];
      await sweepOf(w, [job])(at(3 * DAY));
      assert.notEqual(recordOf(w, PAT, NAME)?.parked?.reason,
        "refused-late", "not parked again");
      assert.equal(told(w), 1, "not told again");
      assert.equal(w.abandoned, 0, "never abandoned");
    });

  await t.test("`defineJob` refuses `lateRetry` with no `money` step",
    async () => {
      const { defineJob } = await base();
      const plain = {
        name: "toy-nomoney", key: () => "k", rerun: "bin/nff toy redo <key>",
        start: async () => ({ out: {} }),
        steps: [{ name: "only", run: async () => ({}) }],
      };

      assert.doesNotThrow(() => defineJob(plain), "the job itself is fine");
      assert.throws(() => defineJob({ ...plain, lateRetry: true }));
    });
});
