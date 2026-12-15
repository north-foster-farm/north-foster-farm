/* eslint-disable camelcase -- GitHub names its fields its way */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  REQUIRED_CHECKS, approval, auditCommit, fromBranch, fromStaging,
  fullRuns, missingChecks, promote, promoteCommand, pushedAt, specsRan,
} from "../bin/promote.mjs";

// The E2E staging workflow's runs on e2e/staging-full and their jobs:
// newest a run that stood down, then a failed one, then one that
// passed (test/fixtures/github/e2e-staging-runs.json says where from).
const E2E = JSON.parse(readFileSync(
  new URL("fixtures/github/e2e-staging-runs.json", import.meta.url), "utf8"));
const PASSED_RUN = 40600000001;

// The fixture's runs, made the runs of `sha`.
const e2eRuns = (sha, runs = E2E.runs.workflow_runs) => runs
  .map((r) => ({ ...r, head_sha: sha }));

const SHA = "a".repeat(40);
const OLD = "b".repeat(40);
const MADE = "2026-10-18T10:00:00Z";
// When staging was pushed to SHA, after the commit was made.
const PUSHED = "2026-10-18T10:30:00Z";
const pushOf = (sha, at = PUSHED) => ({
  activity_type: "push", ref: "refs/heads/staging", after: sha,
  timestamp: at,
});

const green = [...new Set(Object.values(REQUIRED_CHECKS).flat())]
  .map((name) => ({ name, status: "completed", conclusion: "success" }));
const without = (...names) => green.filter((r) => !names.includes(r.name));

// A stand-in for git and the GitHub API. `heads` maps a branch to its
// commit; `descends` says whether `to` is behind `from`. `suite` lists
// the commits the full staging suite ran on (all of them by default),
// and `fullRunsOf` gives those commits' runs.
const world = ({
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

const pushes = (calls) => calls.filter((c) => c.startsWith("push"));

describe("bin/nff promote", () => {
  it("fast-forwards staging to next's commit and pushes nothing else",
    async () => {
      const w = world();

      await promote("staging", { out: w.out }, w.deps);

      assert.deepEqual(pushes(w.calls),
        [`push origin ${SHA}:refs/heads/staging`]);
      assert.match(w.lines.at(-1), /staging is now at a{40}/);
      assert.ok(!w.calls.some((c) => /--force|-f\b/.test(c)));
    });

  it("does nothing when the branches already match", async () => {
    const w = world({ heads: { next: SHA, staging: SHA } });

    await promote("staging", { out: w.out }, w.deps);

    assert.deepEqual(pushes(w.calls), []);
    assert.match(w.lines[0], /already at next/);
  });

  it("refuses anything that is not a fast-forward", async () => {
    const w = world({ descends: false });

    await assert.rejects(promote("staging", { out: w.out }, w.deps),
      /not a fast-forward of staging/);
    assert.deepEqual(pushes(w.calls), []);
  });

  // No release merge can reach main since #902, so the way back is to
  // rebase staging onto main with the guarded command (#890).
  it("points to rebasing staging once staging cannot fast-forward main",
    async () => {
      const w = world({ descends: false, heads: { staging: SHA, main: OLD } });
      let message = "";

      await assert.rejects(promote("main", { out: w.out }, w.deps),
        (error) => {
          message = String(error?.message);

          return true;
        });
      assert.match(message, /not a fast-forward of main/);
      assert.match(message, /rebas\w*.{0,40}\bstaging\b|rebase-staging/i);
      assert.doesNotMatch(message, /release merge/i);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("refuses a commit missing a required check, naming it", async () => {
    const w = world({ runs: without("codeql") });

    await assert.rejects(promote("staging", { out: w.out }, w.deps),
      /no green codeql/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("holds each branch to its own ruleset's checks", () => {
    assert.deepEqual(REQUIRED_CHECKS, {
      staging: [
        "lint-and-test", "supply-chain", "codeql", "build", "record-shape",
      ],
      main: [
        "lint-and-test", "supply-chain", "codeql", "build", "release-audit",
      ],
    });
  });

  it("refuses staging without build or record-shape", async () => {
    const w = world({ runs: without("build", "record-shape") });

    await assert.rejects(promote("staging", { out: w.out }, w.deps),
      /no green build, record-shape/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("does not ask staging for release-audit", async () => {
    const w = world({ runs: without("release-audit") });

    await promote("staging", { out: w.out }, w.deps);

    assert.equal(pushes(w.calls).length, 1);
  });

  it("does not count a check that failed or is still running", () => {
    assert.deepEqual(missingChecks([
      { name: "lint-and-test", status: "completed", conclusion: "failure" },
      { name: "supply-chain", status: "in_progress", conclusion: null },
      { name: "codeql", status: "completed", conclusion: "success" },
      { name: "build", status: "completed", conclusion: "success" },
      { name: "record-shape", status: "completed", conclusion: "success" },
    ], "staging"), ["lint-and-test", "supply-chain"]);
  });

  it("changes nothing on a dry run", async () => {
    const w = world();

    await promote("staging", { out: w.out, dryRun: true }, w.deps);

    assert.deepEqual(pushes(w.calls), []);
    assert.match(w.lines.at(-1), /Would fast-forward staging/);
  });

  it("knows only staging and main", async () => {
    const w = world();

    await assert.rejects(promote("next", { out: w.out }, w.deps),
      /staging or main/);
  });
});

describe("promoting main", () => {
  const heads = { next: SHA, staging: SHA, main: OLD };
  const pr = (head = SHA, ref = "staging",
    repo = "north-foster-farm/north-foster-farm", labels = ["LGTM"]) => [{
    number: 7, head: { sha: head, ref, repo: { full_name: repo } },
    labels: labels.map((name) => ({ name })),
  }];
  const label = (at, name = "LGTM") => [{
    event: "labeled", label: { name }, created_at: at,
  }];

  it("pushes only the commit of an approved pull request", async () => {
    const w = world({
      heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
    });

    await promote("main", { out: w.out }, w.deps);

    assert.deepEqual(pushes(w.calls), [`push origin ${SHA}:refs/heads/main`]);
    assert.ok(w.lines.includes("PR #7 approved"));
  });

  it("names the full staging run that passed on the commit", async () => {
    const w = world({
      heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
    });

    await promote("main", { out: w.out }, w.deps);

    assert.ok(w.lines.some((l) => l.startsWith(`full e2e passed on staging `
      + `at ${SHA}: `) && l.endsWith(`/runs/${PASSED_RUN}`)));
  });

  it("refuses a commit the full staging suite has not passed on",
    async () => {
      const w = world({
        heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
        suite: [OLD],
      });

      await assert.rejects(promote("main", { out: w.out }, w.deps),
        /has not passed against staging on a{40}\. Push it to e2e\/staging-/);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("refuses when the only green full run stood down or ran elsewhere",
    async () => {
      const [stoodDown, , passed] = E2E.runs.workflow_runs;
      const only = (...picked) => world({
        heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
        fullRunsOf: (sha) => e2eRuns(sha, picked),
      });

      // A failed run beside the stood-down one is now judged by the
      // staging exemption (#654); test/promote-exempt-reading.test.mjs
      // holds that case.
      for (const w of [only(stoodDown), only({
        ...passed, head_branch: "e2e/staging",
      }), only({ ...passed, event: "workflow_dispatch" })]) {
        await assert.rejects(promote("main", { out: w.out }, w.deps),
          /full e2e suite has not passed/);
        assert.deepEqual(pushes(w.calls), []);
      }
    });

  // The world, with the Actions API answering paths that hold `part`
  // through `reply`.
  const actions = (part, reply) => {
    const w = world({
      heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
    });
    const { api } = w.deps;

    w.deps.api = (path, opts) => (path.includes(part)
      ? reply()
      : api(path, opts));

    return w;
  };

  it("refuses when the staging runs can't be read", async () => {
    const w = actions("/actions/workflows/",
      () => Promise.reject(new Error("HTTP 502: Bad Gateway")));

    await assert.rejects(promote("main", { out: w.out }, w.deps),
      /HTTP 502: Bad Gateway/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("refuses when the runs or jobs reply is malformed", async () => {
    for (const part of ["/actions/workflows/", "/actions/runs/"]) {
      const w = actions(part, async () => ({}));

      await assert.rejects(promote("main", { out: w.out }, w.deps),
        /Refused: the full e2e suite has not passed against staging/);
      assert.deepEqual(pushes(w.calls), []);
    }
  });

  it("asks staging's promotion for no e2e run", async () => {
    const w = world({ suite: [] });

    await promote("staging", { out: w.out }, w.deps);

    assert.equal(pushes(w.calls).length, 1);
  });

  it("fullRuns() keeps green full runs of the commit, newest first", () => {
    const runs = [...e2eRuns(SHA), ...e2eRuns(OLD)];

    assert.deepEqual(fullRuns(runs, SHA).map((r) => r.id),
      [40600000003, PASSED_RUN]);
  });

  it("specsRan() takes only a run whose Run step passed", () => {
    assert.equal(specsRan(E2E.jobs[PASSED_RUN].jobs), true);
    assert.equal(specsRan(E2E.jobs[40600000003].jobs), false);
    assert.equal(specsRan(E2E.jobs[40600000002].jobs), false);
    assert.equal(specsRan([]), false);
  });

  it("refuses with no pull request for that commit", async () => {
    const w = world({ heads, pulls: pr("c".repeat(40)) });

    await assert.rejects(promote("main", { out: w.out }, w.deps),
      /no open staging-to-main pull request/);
    assert.deepEqual(pushes(w.calls), []);
    assert.deepEqual(w.posts, []);
  });

  it("opens the staging-to-main pull request when none is open, and stops",
    async () => {
      const w = world({ heads, pulls: pr(SHA, "hotfix") });

      await assert.rejects(promote("main", { out: w.out }, w.deps),
        /PR #9 is new.*release-audit.*LGTM/);
      assert.equal(w.posts.length, 1);
      assert.equal(w.posts[0].path,
        "repos/north-foster-farm/north-foster-farm/pulls");
      assert.deepEqual(
        [w.posts[0].fields.head, w.posts[0].fields.base], ["staging", "main"]);
      assert.match(w.posts[0].fields.body, /the head of staging/);
      assert.doesNotMatch(w.posts[0].fields.body, /a{40}/);
      assert.match(w.lines.at(-1), /Opened PR #9: https:/);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("opens the pull request before release-audit has run on it",
    async () => {
      const w = world({ heads, runs: without("release-audit") });

      await assert.rejects(promote("main", { out: w.out }, w.deps),
        /PR #9 is new/);
      assert.equal(w.posts.length, 1);
    });

  it("refuses an approved commit with no green release-audit",
    async () => {
      const w = world({
        heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
        runs: without("release-audit"),
      });

      await assert.rejects(promote("main", { out: w.out }, w.deps),
        /no green release-audit/);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("does not ask main for record-shape", async () => {
    const w = world({
      heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
      runs: without("record-shape"),
    });

    await promote("main", { out: w.out }, w.deps);

    assert.equal(pushes(w.calls).length, 1);
  });

  it("opens no pull request on a dry run", async () => {
    const w = world({ heads });

    await assert.rejects(
      promote("main", { out: w.out, dryRun: true }, w.deps),
      /no staging-to-main pull request is open/);
    assert.deepEqual(w.posts, []);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("opens nothing for staging", async () => {
    const w = world();

    await promote("staging", { out: w.out }, w.deps);

    assert.deepEqual(w.posts, []);
  });

  it("refuses with no LGTM label, or one older than the push",
    async () => {
      const none = world({
        heads, pulls: pr(), timeline: label(MADE, "other"),
      });
      const stale = world({
        heads, pulls: pr(), timeline: label("2026-10-18T09:00:00Z"),
      });

      await assert.rejects(promote("main", { out: none.out }, none.deps),
        /no LGTM label/);
      await assert.rejects(promote("main", { out: stale.out }, stale.deps),
        /older than the push that brought this commit/);
      assert.deepEqual([...pushes(none.calls), ...pushes(stale.calls)], []);
    });

  it("approval() uses the latest label", () => {
    const timeline = [
      ...label("2026-10-18T09:00:00Z"), ...label("2026-10-18T12:00:00Z"),
    ];

    assert.equal(approval({
      pulls: pr(), sha: SHA, pushedAt: PUSHED, timeline,
    }).ok, true);
  });

  it("refuses a label put on after the commit was made but before "
    + "staging reached it", async () => {
    const w = world({
      heads, pulls: pr(), timeline: label("2026-10-18T10:15:00Z"),
      activity: [pushOf(SHA, "2026-10-18T10:20:00Z"), pushOf(OLD,
        "2026-10-18T10:05:00Z")],
    });

    await assert.rejects(promote("main", { out: w.out }, w.deps),
      /older than the push/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("refuses when no push to staging left it at the commit", async () => {
    const w = world({
      heads, pulls: pr(), timeline: label("2026-10-18T11:00:00Z"),
      activity: [pushOf(OLD)],
    });

    await assert.rejects(promote("main", { out: w.out }, w.deps),
      /no push that brought this commit to staging/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("refuses an LGTM that was taken off after it was put on",
    async () => {
      const w = world({
        heads,
        pulls: pr(SHA, "staging", "north-foster-farm/north-foster-farm", []),
        timeline: [...label("2026-10-18T11:00:00Z"), {
          event: "unlabeled", label: { name: "LGTM" },
          created_at: "2026-10-18T11:05:00Z",
        }],
      });

      await assert.rejects(promote("main", { out: w.out }, w.deps),
        /PR #7 has no LGTM label/);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("dates the label against the latest push of the commit", () => {
    assert.equal(pushedAt([
      pushOf(SHA, "2026-10-18T10:00:00Z"), pushOf(OLD, "2026-10-18T10:10:00Z"),
      pushOf(SHA, "2026-10-18T10:20:00Z"),
      { ...pushOf(SHA, "2026-10-18T10:40:00Z"), activity_type: "force_push" },
    ], SHA), "2026-10-18T10:20:00Z");
  });

  it("ignores a pull request from a fork's staging branch", async () => {
    const fork = world({
      heads, pulls: pr(SHA, "staging", "someone/north-foster-farm"),
      timeline: label("2026-10-18T11:00:00Z"),
    });

    await assert.rejects(promote("main", { out: fork.out }, fork.deps),
      /PR #9 is new/);
    assert.equal(fork.posts.length, 1);
    assert.deepEqual(pushes(fork.calls), []);
    assert.deepEqual(fromStaging(pr(SHA, "staging", "someone/x")), []);
  });
});

describe("promoting a release branch", () => {
  const BRANCH = "release/launch";
  const REPO = "north-foster-farm/north-foster-farm";
  // The release branch's head, a commit staging was held at (#902).
  const CUT = "c".repeat(40);
  const AFTER = "2026-10-18T11:00:00Z";
  const created = (sha = CUT, type = "branch_creation") => ({
    activity_type: type, ref: `refs/heads/${BRANCH}`, after: sha,
    timestamp: PUSHED,
  });
  const pr = (head = CUT, ref = BRANCH, repo = REPO) => [{
    number: 8, head: { sha: head, ref, repo: { full_name: repo } },
    labels: [{ name: "LGTM" }],
  }];
  const label = (at = AFTER) => [{
    event: "labeled", label: { name: "LGTM" }, created_at: at,
  }];

  // The git facts of a release branch, over the generic world: the
  // head's parents (by default one, main), and whether the head is on
  // staging. Staging stood at the head before the branch was cut.
  // `paths` records the API paths asked.
  const releaseWorld = ({
    parents = [OLD], onStaging = true, pulls = pr(), timeline = label(),
    activity = [created(), pushOf(CUT, "2026-10-18T10:10:00Z")], ...rest
  } = {}) => {
    const base = world({
      heads: { [BRANCH]: CUT, staging: CUT, main: OLD },
      pulls, timeline, activity, ...rest,
    });
    const paths = [];
    const sh = async (args) => {
      if (args[0] === "rev-list") {
        base.calls.push(args.join(" "));

        return [CUT, ...parents].join(" ");
      }
      if (args[0] === "merge-base" && args[3] === "origin/staging"
        && args[2] !== "origin/main" && !onStaging) {
        base.calls.push(args.join(" "));
        throw new Error("no");
      }

      return base.deps.sh(args);
    };
    // The activity of the branch asked about, as GitHub answers it.
    const api = async (path, options) => {
      paths.push(path);
      if (!path.includes("/activity?")) return base.deps.api(path, options);

      const q = new URL(path, "https://x/").searchParams;

      return activity.filter((a) => (!q.get("ref") || a.ref === q.get("ref"))
        && (!q.get("activity_type")
          || a.activity_type === q.get("activity_type")));
    };

    return { ...base, paths, deps: { ...base.deps, sh, api } };
  };
  // The pushes that move main: a release also deletes its branch.
  const toMain = (calls) => pushes(calls)
    .filter((c) => c.endsWith(":refs/heads/main"));
  const release = (w, extra = {}) => promote("main",
    { out: w.out, release: BRANCH, ...extra }, w.deps);

  it("does not count a green run on an earlier staging commit",
    async () => {
      const w = releaseWorld({ suite: [OLD] });

      await assert.rejects(release(w),
        /full e2e suite has not passed against staging on c{40}/);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("counts a rebuilt branch's force-push as the push", async () => {
    // Staging stood at the head before the branch was rebuilt.
    const activity = [created(CUT, "force_push"),
      pushOf(CUT, "2026-10-18T10:10:00Z")];
    const ok = releaseWorld({ activity });
    const stale = releaseWorld({
      activity, timeline: label("2026-10-18T10:15:00Z"),
    });

    await release(ok);

    assert.equal(toMain(ok.calls).length, 1);
    await assert.rejects(release(stale),
      /older than the push that brought this commit to release\/launch/);
    assert.deepEqual(pushes(stale.calls), []);
  });

  it("finds no push of the commit in other branch activity", async () => {
    const w = releaseWorld({
      activity: [created(OLD), pushOf(CUT, "2026-10-18T10:10:00Z")],
    });

    await assert.rejects(release(w),
      /no push that brought this commit to release\/launch/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("refuses a release branch whose head is a merge commit", async () => {
    const w = releaseWorld({ parents: [OLD, "d".repeat(40)] });

    await assert.rejects(release(w), /^Refused.*merge/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("asks the release head itself for every required check", async () => {
    const w = releaseWorld({ runs: without("codeql", "release-audit") });

    await assert.rejects(release(w), /no green codeql\./);
    assert.ok(w.paths.some((p) => p.includes(`/commits/${CUT}/check-runs`)));
    assert.deepEqual(pushes(w.calls), []);
  });

  it("refuses with no green release-audit on the approved release head",
    async () => {
      const w = releaseWorld({ runs: without("release-audit") });

      await assert.rejects(release(w), /no green release-audit/);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("does not take the staging-to-main pull request as approval",
    async () => {
      const w = releaseWorld({ pulls: pr(CUT, "staging") });

      await assert.rejects(release(w), /PR #9 is new/);
      assert.equal(w.posts.length, 1);
      assert.deepEqual(pushes(w.calls), []);
    });

  it("refuses with no release pull request open, and opens none that "
    + "speaks of a merge commit", async () => {
    const w = releaseWorld({ pulls: [] });

    await assert.rejects(release(w), /^Refused/);
    for (const { fields } of w.posts) {
      assert.deepEqual([fields.head, fields.base], [BRANCH, "main"]);
      assert.doesNotMatch(fields.body, /merge commit/);
    }
    assert.deepEqual(pushes(w.calls), []);
  });

  it("refuses a pull request whose head is an earlier build", async () => {
    const w = releaseWorld({ pulls: pr("a".repeat(40)) });

    await assert.rejects(release(w),
      /no open pull request from release\/launch into main/);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("refuses with no LGTM, or one older than the push", async () => {
    const none = releaseWorld({ timeline: [] });
    const stale = releaseWorld({ timeline: label("2026-10-18T10:00:00Z") });

    await assert.rejects(release(none), /no LGTM label/);
    await assert.rejects(release(stale), /older than the push/);
    assert.deepEqual([...pushes(none.calls), ...pushes(stale.calls)], []);
  });

  it("ignores a pull request from a fork's release branch", async () => {
    const w = releaseWorld({ pulls: pr(CUT, BRANCH, "someone/x") });

    await assert.rejects(release(w), /PR #9 is new/);
    assert.deepEqual(fromBranch(pr(CUT, BRANCH, "someone/x"), BRANCH), []);
    assert.deepEqual(pushes(w.calls), []);
  });

  it("keeps the staging query and pull request choice for staging",
    async () => {
      const heads = { next: SHA, staging: SHA, main: OLD };
      const w = releaseWorld({ heads, pulls: pr(SHA, BRANCH) });

      assert.equal(fromBranch(pr(SHA, "staging")).length, 1);
      assert.equal(fromStaging(pr(SHA, BRANCH)).length, 0);
      await assert.rejects(promote("main", { out: w.out }, w.deps),
        /PR #9 is new/);
      assert.equal(w.posts[0].fields.head, "staging");
      assert.ok(!w.paths.some((p) => p.includes(BRANCH)));

      const ok = releaseWorld({
        heads, pulls: pr(SHA, "staging"), activity: [pushOf(SHA)],
      });

      await promote("main", { out: ok.out }, ok.deps);

      assert.ok(ok.paths.some((p) => p.includes("ref=refs/heads/staging"
        + "&activity_type=push&")));
      assert.deepEqual(pushes(ok.calls),
        [`push origin ${SHA}:refs/heads/main`]);
    });

  it("pushes nothing on a dry run", async () => {
    const w = releaseWorld();

    await release(w, { dryRun: true });

    assert.deepEqual(pushes(w.calls), []);
    assert.match(w.lines.at(-1), /Would fast-forward main to c{40}/);
  });

  it("does nothing when main is already at the release", async () => {
    const w = releaseWorld();

    w.deps.sh = async (args) => (args[0] === "rev-parse" ? CUT : "");
    await release(w);

    assert.deepEqual(pushes(w.calls), []);
    assert.match(w.lines[0], /already at release\/launch/);
  });

  it("takes only a release/<name> branch, and only for main", async () => {
    for (const name of ["staging", "next", "feature/x", "release/",
      "release/Launch", "release/a/b", "release/..", "release/a b"]) {
      const w = releaseWorld();

      await assert.rejects(release(w, { release: name }),
        /not a release\/<name> branch/, name);
      assert.deepEqual(w.calls, []);
    }

    const w = releaseWorld();

    await assert.rejects(promote("staging",
      { out: w.out, release: BRANCH }, w.deps), /only main takes/);
    assert.deepEqual(w.calls, []);
  });

  it("reads the branch from the command line, one word at most",
    async () => {
      const w = releaseWorld();

      await promoteCommand("main", [BRANCH],
        { flags: {}, out: w.out }, w.deps);

      assert.deepEqual(toMain(w.calls),
        [`push origin ${CUT}:refs/heads/main`]);
      assert.throws(() => promoteCommand("main", [BRANCH, "x"],
        { flags: {}, out: w.out }, w.deps), /at most one release branch/);
    });
});

describe("the audit at promotion", () => {
  it("fails on a finding the commit's own exceptions do not cover",
    async () => {
      const show = async (sha, path, list) => {
        if (list) return "";
        if (path === "security/exceptions.json") return "[]";

        return "{}";
      };
      const audit = async () => ({
        vulnerabilities: {
          pkg: {
            fixAvailable: true,
            via: [{
              source: 1, severity: "high",
              url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
            }],
          },
        },
      });
      const result = await auditCommit(SHA, { show, audit });

      assert.equal(result.failed, true);
      assert.match(result.counts[0], /unresolved: 1/);
    });

  it("runs npm beside the commit's .nvmrc, so mise picks its Node",
    async () => {
      const show = async (sha, path, list) => {
        if (list) return "";
        if (path === ".nvmrc") return "24.22.1\n";
        if (path === "security/exceptions.json") return "[]";

        return "{}";
      };
      const dirs = [];
      const audit = async (dir) => {
        dirs.push(dir);

        return { vulnerabilities: {} };
      };

      await auditCommit(SHA, { show, audit });

      assert.equal(dirs.length, 1);
      assert.equal(readFileSync(`${dirs[0]}/.nvmrc`, "utf8"), "24.22.1\n");
      assert.equal(readFileSync(`${dirs[0]}/package.json`, "utf8"), "{}");
    });
});
