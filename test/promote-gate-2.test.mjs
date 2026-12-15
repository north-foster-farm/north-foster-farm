/* eslint-disable camelcase -- GitHub names its fields its way */
// The criteria tests of #1056's gate items (Release tools: a workflow's
// token can forge the gate, and dead ends after a timeout), criteria 1
// and 2, written from them before any implementation (2026-12-15). The
// implementer may change how a test runs, never what it expects
// (~/.claude/CLAUDE.md, "Tests and implementation come from different
// agents").
//
// "The CI workflow's own run for the commit", as the coordinator ruled
// it (2026-12-15): a check run counts only when it is a job of a
// workflow run for that commit (GET actions/runs?head_sha=) whose path
// is the workflow file that defines the check: .github/workflows/ci.yml
// for lint-and-test, supply-chain, build, record-shape and audit,
// codeql.yml for codeql, release-audit.yml for release-audit
// (promote-world.mjs, WORKFLOW_OF). A run's jobs come from GET
// actions/runs/{run_id}/jobs, paged, and a job's id is its check run's.
// A check run that is no such job is not counted, as a pass or as a
// failure, whichever check suite it sits in. A rerun of a job is a new
// job, with a new id, in the same run, so among the jobs that count the
// one with the highest id decides, whatever dates any run carries, with
// #1049's rule on skipped runs kept.
//
// The check runs, workflow runs and jobs are recordings of one commit
// (test/fixtures/github/check-runs-green.json, workflow-runs-green.json
// and workflow-jobs-green.json). A forged run is a copy of a recorded
// one (DERIVED, not recorded): the GitHub Actions app, a required
// check's name, dated 2099, with the highest id, and no job of any run,
// in the suite of the commit's Claude workflow run (claude.yml, whose
// token could create it), in a suite no workflow run holds, in the
// suite of a workflow that does not define that check, or in the very
// suite of the run whose job it copies. A rerun's run is a copy that is
// also that run's new job (gate-world.mjs, rerun).

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PLAIN, head, land, ok, refs, refused, run, world,
} from "./hotfix-world.mjs";
import {
  RECORDED, afterRunOne, checksAs, fromActions, lastGreen, promoteOn,
  rerun, secondRunOn,
} from "./gate-world.mjs";
import { WORKFLOWS } from "./promote-world.mjs";

const suiteOfFile = (file) => WORKFLOWS.workflow_runs
  .find((r) => r.path === `.github/workflows/${file}`).check_suite_id;
const CLAUDE = suiteOfFile("claude.yml");
const CI = suiteOfFile("ci.yml");
const NOWHERE = 123_456_789;
const FAR = "2099-01-01T00:00:00Z";

let nextId = 999_100_000_000;

// A copy of `name`'s last green Actions run in the recording, as
// `change` makes it, with an id above every recorded one.
const copyOf = (name, change) => {
  nextId += 1;

  return { ...lastGreen(RECORDED, name), id: nextId, ...change };
};

// The check suite of `name`'s last green run: its own workflow run's.
const own = (name) => lastGreen(RECORDED, name).check_suite.id;

// A run forged in `suite`: concluded `conclusion`, dated 2099.
const forged = (name, conclusion, suite) => (runs) => [...runs,
  copyOf(name, { conclusion, started_at: FAR, completed_at: FAR,
    check_suite: { id: suite } })];

// Every recorded Actions run of `name` failed.
const failed = (name) => (runs) => runs.map((r) => (fromActions(r, name)
  && r.conclusion === "success" ? { ...r, conclusion: "failure" } : r));

const both = (...derives) => (runs) => derives
  .reduce((acc, derive) => derive(acc), runs);

// Reruns of `name`'s job in its own workflow run after the recording,
// the first `[conclusion, date]` and then the next, by id.
const thenRuns = (name, ...pairs) => {
  const added = pairs.map(([conclusion, at]) => rerun(copyOf(name, {
    conclusion, started_at: at, completed_at: at,
  })));

  return (runs) => [...runs, ...structuredClone(added)];
};

// [what, the check, the answer, whether the gate passes].
const CASES = [
  ["the recording", "codeql", (runs) => runs, true],
  ["a forged pass from another workflow's token", "supply-chain",
    both(failed("supply-chain"), forged("supply-chain", "success", CLAUDE)),
    false],
  ["a forged pass in a suite no workflow run holds", "build",
    both(failed("build"), forged("build", "success", NOWHERE)), false],
  ["a forged codeql pass in ci.yml's suite", "codeql",
    both(failed("codeql"), forged("codeql", "success", CI)), false],
  ["a forged pass inside CI's own suite", "supply-chain",
    both(failed("supply-chain"),
      forged("supply-chain", "success", own("supply-chain"))), false],
  ["a forged failure inside CI's own suite", "build",
    forged("build", "failure", own("build")), true],
  ["a forged failure dated 2099", "lint-and-test",
    forged("lint-and-test", "failure", CLAUDE), true],
  ["a forged failure in a suite no workflow run holds", "record-shape",
    forged("record-shape", "failure", NOWHERE), true],
  ["a failure after a pass by id, dated before it", "record-shape",
    thenRuns("record-shape", ["success", "2026-11-18T12:00:00Z"],
      ["failure", "2026-11-18T09:00:00Z"]), false],
  ["a green rerun after a failure by id, dated before it", "build",
    thenRuns("build", ["failure", "2026-11-18T12:00:00Z"],
      ["success", "2026-11-18T09:00:00Z"]), true],
];

// More runs than a page of 100 holds: 110 of the recording's skipped
// claude runs, each its own id, before or after the recording.
const FILLER = (runs) => Array.from({ length: 110 }, (_, i) => ({
  ...runs.find((r) => r.name === "claude"), id: 990_000_000_000 + i,
}));
const LATER = thenRuns("build", ["failure", "2026-11-18T12:00:00Z"]);
const PAGES = [
  ["every required check on the second page", "build",
    (runs) => [...FILLER(runs), ...runs], true],
  ["a later failure on the second page", "build",
    (runs) => [...runs, ...FILLER(runs), ...LATER(runs).slice(runs.length)],
    false],
];

// Promote and rebase-staging's second run each give `cases` their
// answer.
const judged = async (cases) => {
  for (const [what, name, derive, passes] of cases) {
    const r = await promoteOn(derive);

    if (passes) {
      assert.ifError(r.error, `promote takes ${what}`);
      assert.equal(r.pushed.length, 1, `promote pushes on ${what}`);
    } else {
      refused(r);
      assert.match(r.error.message, new RegExp(`no green .*\\b${name}\\b`),
        `promote names ${name} on ${what}`);
      assert.deepEqual(r.pushed, [], `promote pushes nothing on ${what}`);
    }
  }

  const t = await afterRunOne();
  const before = await refs(t.o);

  for (const [what, name, derive] of cases.filter((x) => !x[3])) {
    const r = await secondRunOn(t, derive);

    refused(r);
    assert.ok(r.error.message.includes(name),
      `rebase-staging names ${name} on ${what}`);
    assert.deepEqual(await refs(t.o), before,
      `rebase-staging pushes nothing on ${what}`);
  }
  for (const [what, , derive] of cases.filter((x) => x[3])) {
    const u = await afterRunOne();
    const rebuilt = await head(u.o, "next");

    ok(await secondRunOn(u, derive), `rebase-staging takes ${what}`);
    assert.equal(await head(u.o, "staging"), rebuilt,
      `staging takes the rebuilt commit on ${what}`);
  }
};

describe("the check gate (#1056)", () => {
  it("1. The gate counts a required check only from the CI workflow's own "
    + "run for the commit. A check run created by another workflow's "
    + "token, though it comes from GitHub Actions and bears a required "
    + "check's name, is not counted, as a pass or as a failure, whatever "
    + "dates it carries", async () => {
    await judged(CASES);

    // The second hotfix finish reads the same gate.
    const t = await world();

    ok(await run(t, "start"));
    await land(t, ...PLAIN);
    ok(await run(t, "finish"));

    const before = await refs(t.o);
    const { deps } = t;

    t.deps = checksAs(deps, CASES[1][2]);

    const r = await run(t, "finish");

    t.deps = deps;
    refused(r);
    assert.ok(r.error.message.includes("supply-chain"),
      "hotfix names supply-chain on a forged pass");
    assert.deepEqual(await refs(t.o), before, "hotfix pushes nothing");
  });

  it("2. The gate reads every page of a commit's check runs. A commit with "
    + "more runs than one page holds is judged on all of them", async () => {
    await judged(PAGES);
  });
});

