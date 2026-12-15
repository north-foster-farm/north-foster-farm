/* eslint-disable camelcase -- GitHub names its fields its way */
// What the check gate's tests share: the recorded check runs, a run of
// promote or of rebase-staging's second run on them as a test derives
// them, and the world where rebase-staging's first run is done. Moved
// here from test/promote-gate.test.mjs (2026-12-15, #1056), the
// derivation now made on every page at once. How a test runs, never
// what it expects.
//
// A check run of a workflow is that run's job, with the same id
// (test/fixtures/github/workflow-jobs-green.json). So the jobs the
// world answers follow the check runs a test derives: a recorded job
// takes its check run's state, and is gone with it, and a copy marked
// with `rerun` is a new job of its run, made by a rerun of it (#1056).
// A check run made any other way is no job.

import { promote } from "../bin/promote.mjs";
import {
  CHECKS_PATH, GREEN, NONE, PLAIN, ok,
} from "./hotfix-world.mjs";
import {
  JOBS, ciAnswer, paged, pushes, world,
} from "./promote-world.mjs";
import { go, mainMoved } from "./rebase-staging-world.mjs";

export const RECORDED = GREEN.check_runs;
const ACTIONS = "github-actions";

export const fromActions = (r, name) => r.name === name
  && r.app.slug === ACTIONS;

// The newest green Actions run of `name` in the recording.
export const lastGreen = (runs, name) => runs
  .filter((r) => fromActions(r, name) && r.conclusion === "success")
  .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))[0];

const RERUNS = new Map();

// `check`, a copy of a recorded check run with an id of its own, made
// the check run of a job a rerun added to that check run's workflow run.
export const rerun = (check) => {
  RERUNS.set(check.id, Number(/runs\/(\d+)\//.exec(check.html_url)[1]));

  return check;
};

const STATE = ["status", "conclusion", "started_at", "completed_at"];
const stateOf = (check) => Object.fromEntries(STATE
  .map((key) => [key, check[key]]));
const RECORDED_IDS = new Set(RECORDED.map((r) => r.id));

// The jobs of the recorded runs, by run id, as the check runs `runs`
// have them.
export const jobsFrom = (runs) => {
  const byId = new Map(runs.map((r) => [r.id, r]));
  const jobs = structuredClone(JOBS);

  for (const run of Object.values(jobs)) {
    run.jobs = run.jobs
      .filter((j) => byId.has(j.id) || !RECORDED_IDS.has(j.id))
      .map((j) => (byId.has(j.id) ? { ...j, ...stateOf(byId.get(j.id)) } : j));
  }
  for (const check of runs) {
    const runId = RERUNS.get(check.id);

    if (!runId || !jobs[runId]) continue;

    const [like] = jobs[runId].jobs;

    jobs[runId].jobs.push({ ...like, id: check.id, name: check.name,
      run_attempt: like.run_attempt + 1, ...stateOf(check) });
  }
  for (const run of Object.values(jobs)) run.total_count = run.jobs.length;

  return jobs;
};

// Promote staging on the recording as `derive` changes it.
export const promoteOn = async (derive) => {
  const runs = derive(structuredClone(RECORDED));
  const w = world({ runs, jobs: jobsFrom(runs) });
  let error;

  try {
    await promote("staging", { out: w.out }, w.deps);
  } catch (e) {
    error = e;
  }

  return { error, pushed: pushes(w.calls) };
};

// `deps` with a commit's check runs, every page of them, as `derive`
// changes them, then paged as asked, and its runs' jobs to match.
export const checksAs = (deps, derive) => ({
  ...deps,
  api: async (path, options) => {
    const asked = CHECKS_PATH.exec(path);
    const jobs = /\/actions\/runs\/\d+\/jobs/.test(path)
      && ciAnswer(path, { jobs: jobsFrom(derive(structuredClone(RECORDED))) });

    if (jobs) return jobs;
    if (!asked) return deps.api(path, options);

    const all = [];
    const bare = path.replace(/\?.*$/, "");

    for (let page = 1; ; page += 1) {
      const got = await deps.api(`${bare}?per_page=100&page=${page}`,
        options);

      all.push(...got.check_runs);
      if (got.check_runs.length < 100) break;
    }

    return {
      ...structuredClone(NONE),
      ...paged(derive(all), asked[2], "check_runs"),
    };
  },
});

// Run two of rebase-staging, the commit staging would take answered by
// the recording as `derive` changes it.
export const secondRunOn = (t, derive) => go(t, {},
  { deps: checksAs(t.deps, derive) });

// A world where rebase-staging's first run is done.
export const afterRunOne = async () => {
  const t = await mainMoved(PLAIN);

  ok(await go(t), "rebase-staging's first run");

  return t;
};
