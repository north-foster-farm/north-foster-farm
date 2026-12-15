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

const green = [...new Set(Object.values(REQUIRED_CHECKS).flat())]
  .map((name) => ({
    name, status: "completed", conclusion: "success", app: ACTIONS,
  }));
export const without = (...names) => green
  .filter((r) => !names.includes(r.name));

// A stand-in for git and the GitHub API. `heads` maps a branch to its
// commit; `descends` says whether `to` is behind `from`. `suite` lists
// the commits the full staging suite ran on (all of them by default),
// and `fullRunsOf` gives those commits' runs.
export const world = ({
  heads = { next: SHA, staging: OLD, main: OLD },
  descends = true, runs = green, pulls = [], timeline = [],
  activity = [pushOf(SHA)], suite, fullRunsOf = e2eRuns,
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
    if (path.includes("/actions/workflows/")) {
      const sha = new URL(path, "https://x/").searchParams.get("head_sha");

      return { workflow_runs: !suite || suite.includes(sha)
        ? fullRunsOf(sha) : [] };
    }
    if (path.includes("/actions/runs/")) {
      return E2E.jobs[path.match(/runs\/(\d+)\/jobs/)[1]];
    }
    if (path.includes("/check-runs")) return { check_runs: runs };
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
