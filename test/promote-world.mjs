/* eslint-disable camelcase -- GitHub names its fields its way */
// The stand-in for git and the GitHub API that test/promote.test.mjs
// and test/promote-gate.test.mjs share, moved here from the first
// unchanged (2026-12-15). How a test runs, never what it expects.

import { readFileSync } from "node:fs";

import { REQUIRED_CHECKS } from "../bin/promote.mjs";

// The E2E staging workflow's runs on e2e/staging-full and their jobs:
// newest a run that stood down, then a failed one, then one that
// passed (test/fixtures/github/e2e-staging-runs.json says where from).
export const E2E = JSON.parse(readFileSync(
  new URL("fixtures/github/e2e-staging-runs.json", import.meta.url), "utf8"));
export const PASSED_RUN = 40600000001;

// The fixture's runs, made the runs of `sha`.
export const e2eRuns = (sha, runs = E2E.runs.workflow_runs) => runs
  .map((r) => ({ ...r, head_sha: sha }));

export const SHA = "a".repeat(40);
export const OLD = "b".repeat(40);
export const MADE = "2026-10-18T10:00:00Z";
// When staging was pushed to SHA, after the commit was made.
export const PUSHED = "2026-10-18T10:30:00Z";
export const pushOf = (sha, at = PUSHED) => ({
  activity_type: "push", ref: "refs/heads/staging", after: sha,
  timestamp: at,
});

// The app GitHub Actions makes its check runs as, the only one the
// gate counts (#1049).
export const ACTIONS = { slug: "github-actions" };

const recorded = (name) => JSON.parse(readFileSync(new URL(
  `fixtures/github/${name}.json`, import.meta.url), "utf8")).response;

// The workflow runs of the commit test/fixtures/github/
// check-runs-green.json records, and the jobs of its CI, CodeQL and
// release-audit runs by run id, whose ids are its check runs' (#1056;
// workflow-runs-green.json and workflow-jobs-green.json say where
// from).
export const WORKFLOWS = recorded("workflow-runs-green");
export const JOBS = recorded("workflow-jobs-green");

// One page of `list`, as GitHub pages it by `query`'s per_page (30
// unless asked) and page, under `key`.
export const paged = (list, query, key) => {
  const params = new URLSearchParams(query ?? "");
  const size = Number(params.get("per_page") ?? 30);
  const page = Number(params.get("page") ?? 1);

  return {
    total_count: list.length,
    [key]: structuredClone(list.slice((page - 1) * size, page * size)),
  };
};

// The workflow file each required check is a job of, as
// .github/workflows/ has them.
export const WORKFLOW_OF = {
  "lint-and-test": "ci.yml", "supply-chain": "ci.yml", build: "ci.yml",
  "record-shape": "ci.yml", audit: "ci.yml", codeql: "codeql.yml",
  "release-audit": "release-audit.yml",
};
const inFile = (name) => (r) => r.path
  === `.github/workflows/${WORKFLOW_OF[name]}`;

// The newest green job of `name` in a run of the workflow that defines
// it, and that run: what the check run it made carries.
export const jobOf = (name) => {
  const runs = WORKFLOWS.workflow_runs.filter(inFile(name));
  const [job] = runs.flatMap((r) => JOBS[r.id].jobs)
    .filter((j) => j.name === name && j.conclusion === "success")
    .sort((a, b) => b.id - a.id);

  return { job, run: runs.find((r) => r.id === job.run_id) };
};
export const suiteOf = (name) => ({ id: jobOf(name).run.check_suite_id });

// A job's check run, as the check-runs list gives it.
export const checkOf = (name) => ({
  id: jobOf(name).job.id, name, status: "completed", conclusion: "success",
  app: ACTIONS, check_suite: suiteOf(name),
});

const green = [...new Set(Object.values(REQUIRED_CHECKS).flat())]
  .map(checkOf);
export const without = (...names) => green
  .filter((r) => !names.includes(r.name));

// GitHub's answer to `path` when it asks for the workflow runs of a
// commit (all, or one required check's workflow's) or the jobs of one of
// `jobs`' runs, paged as GitHub pages them. "latest" (the default
// filter) gives each job name's newest job, "all" every attempt's.
// Undefined for any other path.
export const ciAnswer = (path, {
  workflows = WORKFLOWS.workflow_runs, jobs = JOBS,
} = {}) => {
  const url = new URL(path, "https://x/");
  const query = url.search.slice(1);
  const sha = url.searchParams.get("head_sha");
  const runsOf = (list) => paged(list.map((r) => ({ ...r, head_sha: sha })),
    query, "workflow_runs");
  const file = /\/actions\/workflows\/([\w.-]+)\/runs/.exec(path)?.[1];
  const jobsOf = /\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];

  if (/\/actions\/runs\?/.test(path)) return runsOf(workflows);
  if (file && Object.values(WORKFLOW_OF).includes(file)) {
    return runsOf(workflows
      .filter((r) => r.path === `.github/workflows/${file}`));
  }
  if (!jobs[jobsOf]) return undefined;

  const all = [...jobs[jobsOf].jobs].sort((a, b) => b.id - a.id);
  const listed = url.searchParams.get("filter") === "all" ? all
    : all.filter((j, i) => all.findIndex((k) => k.name === j.name) === i);

  return paged(listed, query, "jobs");
};

// A stand-in for git and the GitHub API. `heads` maps a branch to its
// commit; `descends` says whether `to` is behind `from`. `suite` lists
// the commits the full staging suite ran on (all of them by default),
// and `fullRunsOf` gives those commits' runs. `runs` are the check runs
// of every commit `workflows` its workflow runs and `jobs` their jobs
// by run id, each paged as GitHub pages them.
export const world = ({
  heads = { next: SHA, staging: OLD, main: OLD },
  descends = true, runs = green, pulls = [], timeline = [],
  activity = [pushOf(SHA)], suite, fullRunsOf = e2eRuns,
  workflows = WORKFLOWS.workflow_runs, jobs = JOBS,
} = {}) => {
  const calls = [];
  const sh = async (args) => {
    calls.push(args.join(" "));

    if (args[0] === "rev-parse") return heads[args[1].replace("origin/", "")];
    if (args[0] === "merge-base" && !descends) throw new Error("no");

    return "";
  };
  const posts = [];
  const api = async (path, { fields } = {}) => {
    if (fields) {
      posts.push({ path, fields });

      return { number: 9, html_url: "https://github.com/pr/9" };
    }
    const ci = ciAnswer(path, { workflows, jobs });

    if (ci) return ci;
    if (path.includes("/actions/workflows/")) {
      const sha = new URL(path, "https://x/").searchParams.get("head_sha");

      return { workflow_runs: !suite || suite.includes(sha)
        ? fullRunsOf(sha) : [] };
    }
    if (path.includes("/actions/runs/")) {
      return E2E.jobs[path.match(/runs\/(\d+)\/jobs/)[1]];
    }
    if (path.includes("/check-runs")) {
      return paged(runs, new URL(path, "https://x/").search.slice(1),
        "check_runs");
    }
    if (path.includes("/pulls")) return pulls;
    if (path.includes("/timeline")) return timeline;
    if (path.includes("/activity?")) return activity;

    return { commit: { committer: { date: MADE } } };
  };
  const show = async (sha, path, list) => {
    if (list) return ".github/workflows/ci.yml";
    if (path === "security/exceptions.json") return "[]";
    if (path.endsWith("ci.yml")) return "jobs: {}";

    return "{}";
  };
  const audit = async () => ({ vulnerabilities: {} });
  const lines = [];

  return {
    calls, lines, posts, deps: { sh, api, show, audit },
    out: (line) => lines.push(line),
  };
};

export const pushes = (calls) => calls.filter((c) => c.startsWith("push"));
