/* eslint-disable camelcase -- GitHub names its fields its way */
// The criteria test of #1049's first item (Release tools: check gate by
// app and latest run), written from its criterion before any
// implementation (2026-12-15). The implementer may change how it runs,
// never what it expects (~/.claude/CLAUDE.md, "Tests and implementation
// come from different agents").
//
// The coordinator's rule for "latest run" (2026-12-15): among the
// GitHub Actions runs of a required check for the commit, runs that
// concluded `skipped` are set aside when any other run of that check
// exists. The latest of the rest, by `completed_at`, else `started_at`,
// decides: `success` passes, anything else (failure, cancelled, timed
// out, neutral, still running) does not. If every run was skipped, the
// check is missing, and rebase-staging's refusal says it ended skipped.
//
// The check runs are the recorded GET in
// test/fixtures/github/check-runs-green.json, every run as GitHub
// returns it, with `app.slug` "github-actions" for Actions and
// `started_at` and `completed_at` on each. Each case below derives an
// answer from it (DERIVED, not recorded). Runs added after the
// recording come an hour and more after it, put last in the list, or
// first, as GitHub lists newest first, so the gate cannot go by where a
// run sits.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { promote } from "../bin/promote.mjs";
import {
  CHECKS_PATH, GREEN, PLAIN, head, ok, refs, refused,
} from "./hotfix-world.mjs";
import { pushes, world } from "./promote-world.mjs";
import { go, mainMoved } from "./rebase-staging-world.mjs";

const RECORDED = GREEN.check_runs;
const ACTIONS = "github-actions";
const fromActions = (r, name) => r.name === name && r.app.slug === ACTIONS;

// The newest green Actions run of `name` in the recording.
const lastGreen = (runs, name) => runs
  .filter((r) => fromActions(r, name) && r.conclusion === "success")
  .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0];

// Every Actions run of `name` gone, and one of that name by another app
// that passed.
const byOtherApp = (name) => (runs) => [
  ...runs.filter((r) => !fromActions(r, name)),
  {
    ...lastGreen(runs, name), id: 999_000_000_001,
    app: { ...lastGreen(runs, name).app, id: 1, slug: "not-actions",
      name: "Not Actions" },
  },
];

const hour = (h, m = 0) => `2026-11-18T${h}:${String(m).padStart(2, "0")}:00Z`;

// Actions runs of `name` after its last success in the recording, the
// first at noon and each an hour after the one before, each `changes`
// to a copy of that success. With `first`, they lead the list, newest
// first.
const followedBy = (name, changes, { first = false } = {}) => (runs) => {
  const added = changes.map((change, i) => ({
    ...lastGreen(runs, name), id: 999_000_000_010 + i,
    started_at: hour(12 + i), completed_at: hour(12 + i, 5), ...change,
  }));

  return first ? [...added.reverse(), ...runs] : [...runs, ...added];
};

// Every Actions run of `name` skipped.
const allSkipped = (name) => (runs) => runs.map((r) => (fromActions(r, name)
  ? { ...r, conclusion: "skipped" } : r));

const FAILED = { conclusion: "failure" };
const SKIPPED = { conclusion: "skipped" };
const PASSED = { conclusion: "success" };
const RUNNING = { status: "in_progress", conclusion: null, completed_at: null };

// [what, the check, the answer, whether the gate passes].
const CASES = [
  ["the recording", "codeql", (runs) => runs, true],
  ["a run by another app", "codeql", byOtherApp("codeql"), false],
  ["a later failure, listed first", "lint-and-test",
    followedBy("lint-and-test", [FAILED], { first: true }), false],
  ["a later failure, listed last", "supply-chain",
    followedBy("supply-chain", [FAILED]), false],
  ["a later run still running", "lint-and-test",
    followedBy("lint-and-test", [RUNNING]), false],
  ["a later skip after a success", "build",
    followedBy("build", [SKIPPED]), true],
  ["a later skip after a failure", "record-shape",
    followedBy("record-shape", [FAILED, SKIPPED], { first: true }), false],
  ["a success after a failure", "codeql",
    followedBy("codeql", [FAILED, PASSED]), true],
  ["every run skipped", "build", allSkipped("build"), false],
];

// Promote staging on the recording as `derive` changes it.
const promoteOn = async (derive) => {
  const w = world({ runs: derive(structuredClone(RECORDED)) });
  let error;

  try {
    await promote("staging", { out: w.out }, w.deps);
  } catch (e) {
    error = e;
  }

  return { error, pushed: pushes(w.calls) };
};

// Run two of rebase-staging, the commit staging would take answered by
// the recording as `derive` changes it.
const secondRunOn = async (t, derive) => {
  const { api } = t.deps;
  const deps = {
    ...t.deps,
    api: async (path, options) => {
      const answer = structuredClone(await api(path, options));

      if (!CHECKS_PATH.test(path)) return answer;

      const runs = derive(answer.check_runs);

      return { ...answer, total_count: runs.length, check_runs: runs };
    },
  };

  return go(t, {}, { deps });
};

// A world where rebase-staging's first run is done.
const afterRunOne = async () => {
  const t = await mainMoved(PLAIN);

  ok(await go(t), "rebase-staging's first run");

  return t;
};

describe("the check gate (#1049)", () => {
  it("1. Promote counts a required check only from GitHub Actions, and "
    + "only its latest run for the commit. A check run of the same name "
    + "made by another app does not satisfy the gate, and an older "
    + "success does not when a later run of that check for the same "
    + "commit failed. rebase-staging reads the same gate and gets the "
    + "same answer", async () => {
    for (const [what, name, derive, passes] of CASES) {
      const r = await promoteOn(derive);

      if (passes) {
        assert.ifError(r.error);
        assert.equal(r.pushed.length, 1, `promote takes ${what}`);
      } else {
        refused(r);
        assert.match(r.error.message, new RegExp(`no green .*\\b${name}\\b`),
          `promote names ${name} on ${what}`);
        assert.deepEqual(r.pushed, [], `promote pushes nothing on ${what}`);
      }
    }

    const t = await afterRunOne();
    const before = await refs(t.o);

    for (const [what, name, derive] of CASES.filter((x) => !x[3])) {
      const r = await secondRunOn(t, derive);

      refused(r);
      assert.ok(r.error.message.includes(name),
        `rebase-staging names ${name} on ${what}`);
      assert.deepEqual(await refs(t.o), before,
        `rebase-staging pushes nothing on ${what}`);
      if (what === "every run skipped") {
        assert.match(r.error.message, /ended skipped/,
          "rebase-staging says it ended skipped");
      }
    }

    for (const [what, , derive] of CASES.filter((x) => x[3])) {
      const u = await afterRunOne();
      const rebuilt = await head(u.o, "next");

      ok(await secondRunOn(u, derive), `rebase-staging takes ${what}`);
      assert.equal(await head(u.o, "staging"), rebuilt,
        `staging takes the rebuilt commit on ${what}`);
    }
  });
});
