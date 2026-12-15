/* eslint-disable camelcase -- GitHub names its fields its way */
// Criteria tests for #902 (promote main moves main to a release branch,
// whether staging is at the cut or has moved on), one test per box of
// its "Done when" list, named for it and numbered; box 4 is one test
// per refusal, 4a to 4e. Written from the boxes before anything was
// built. The implementer may change how a test runs (routes, steps,
// helpers), never what it expects (~/.claude/CLAUDE.md, "Tests and
// implementation come from different agents").
//
// THE CONTRACT
//
// `bin/nff promote main release/<name>` (promoteCommand("main",
// ["release/<name>"], ...)) moves main by a fast-forward push to the
// release branch's head, a commit staging was held at. It reads its
// approval from the open pull request from release/<name> into main
// whose head is that commit and which carries LGTM put on after the
// branch's last push. The full e2e evidence is today's: a green run of
// e2e-staging.yml on e2e/staging-full, pushed, whose head_sha is the
// commit and whose `Run` step passed (stagingSuite), so staging served
// that commit when the specs ran; a run that found staging had moved
// on stands down green with its specs skipped and counts for nothing.
// A failed run ships only through the exemption (#654) or the override
// on the pull request (#693), each logged as today once main has
// moved, and flaky tests are filed as today. After main moves, the
// release branch is deleted on origin and locally. A refusal rejects
// with an Error whose message starts "Refused", as every refusal of
// promote does today, pushes nothing and deletes nothing.
//
// THE FAKES
//
// Recorded, read-only, by earlier lanes; their `_source` fields say
// how and when:
//   - e2e-exempt.json's `activity`: staging's pushes as GitHub listed
//     them on 2026-11-18. Staging stood at 1471cc85 from 20:58:48,
//     then moved on to 5f074746 at 22:09:52. 1471cc85 is the cut here
//     (RELEASE), 7479ca14 before it is main (MAIN), and 5f074746 is
//     where staging moved on to (LATER). Its staging run 44396830525,
//     on 1471cc85 itself, and its e2e.yml runs serve the exemption.
//   - e2e-retry.json: the flaky and the failed staging runs of #693.
//   - check-runs-green.json, e2e-flaky-issues.json, pr-last-edited.json.
//   - e2e-staging-runs.json: the passed and stood-down runs, shaped
//     after GitHub's reference by cloud-502 (its `_source` says so).
// COMPOSED, and only this:
//   - staging still at the cut: the recorded activity without its
//     newest push, as it stood between 20:58:48 and 22:09:52;
//   - `atCommit()` moves a recorded run and its jobs to RELEASE, as
//     test/promote-retry.test.mjs and test/promote-exempt.test.mjs do;
//   - `onlyChallenges()`, copied from test/promote-exempt.test.mjs;
//   - the commit graph: each recorded push's `before` is taken as its
//     `after`'s parent, except that one commit, MID, sits between MAIN
//     and RELEASE (the push from 7479ca14 to 1471cc85 brought two, so
//     staging held MID but never stood at it). OFF is a commit made on
//     the release branch alone, and FORK one main moved to off staging;
//   - the release branch's activity, the release pull request and its
//     LGTM timeline are hand-shaped, as in test/promote.test.mjs's
//     world: no real release branch has held this state to record.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { promoteCommand } from "../bin/promote.mjs";
import { shipLog } from "../bin/ship-log.mjs";
import { flush } from "../netlify/functions/lib/log.mjs";
import { ciAnswer } from "./promote-world.mjs";

const REPO = "north-foster-farm/north-foster-farm";
const BRANCH = "release/launch";
const ROOT = new URL("../", import.meta.url);
const DIR = new URL("fixtures/github/", import.meta.url);
const text = (name) => readFileSync(new URL(name, DIR), "utf8");
const clone = (value) => JSON.parse(JSON.stringify(value));

const E2E = JSON.parse(text("e2e-staging-runs.json"));
const EXEMPT = JSON.parse(text("e2e-exempt.json"));
const RETRY = JSON.parse(text("e2e-retry.json")).staging;
const CHECKS = JSON.parse(text("check-runs-green.json")).response;
const ISSUES = JSON.parse(text("e2e-flaky-issues.json"));
const EDITS = JSON.parse(text("pr-last-edited.json"));

// Staging's recorded pushes, newest first.
const PUSHES = EXEMPT.activity;
const [MOVED_ON, AT_CUT] = PUSHES;
const LATER = MOVED_ON.after;
const RELEASE = AT_CUT.after;
const MAIN = AT_CUT.before;
const MID = "d".repeat(40);
const OFF = "e".repeat(40);
const FORK = "f".repeat(40);

const PARENTS = {
  ...Object.fromEntries(PUSHES.map((p) => [p.after, p.before])),
  [RELEASE]: MID, [MID]: MAIN, [OFF]: RELEASE, [FORK]: MAIN,
};

// The release branch was cut after staging reached RELEASE and before
// it moved on; James labeled the pull request after both.
const CUT_AT = "2026-11-18T21:30:00Z";
const LABELED_AT = "2026-11-18T23:00:00Z";

const ancestry = (sha) => {
  const line = [];

  for (let at = sha; at; at = PARENTS[at]) line.push(at);

  return line;
};
const isAncestor = (a, b) => ancestry(b).includes(a);

// The commit a ref names, as git resolves it in the world's `heads`.
const resolve = (heads, ref) => {
  const name = ref.replace(/^\+/, "").replace(/\^\{commit\}$|\^0$/, "")
    .replace(/^refs\/remotes\/origin\/|^origin\/|^refs\/heads\//, "");

  return /^[0-9a-f]{40}$/.test(name) ? name : heads[name];
};
const mustResolve = (heads, ref) => {
  const sha = resolve(heads, ref);

  if (!sha) throw new Error(`fatal: ambiguous argument '${ref}'`);

  return sha;
};
const operands = (args) => args.slice(1).filter((a) => !a.startsWith("-")
  && !/^\d+$/.test(a));

const revParse = (heads, args) => {
  const ref = operands(args).at(-1);

  if (!ref) return "";
  if (ref.endsWith("^{tree}")) {
    return `7${mustResolve(heads, ref.slice(0, -7)).slice(1)}`;
  }

  return mustResolve(heads, ref);
};

const mergeBase = (heads, args) => {
  const [a, b] = operands(args).map((r) => mustResolve(heads, r));

  if (!args.includes("--is-ancestor")) {
    return ancestry(a).find((c) => isAncestor(c, b)) ?? "";
  }
  if (!isAncestor(a, b)) {
    throw Object.assign(new Error("exit 1"), { code: 1 });
  }

  return "";
};

// `rev-list` over the graph: a commit or a range A..B, with --parents,
// --count and -n N. There are no merges in it.
const revList = (heads, args) => {
  if (args.includes("--merges")) return args.includes("--count") ? "0" : "";

  const [ref] = operands(args);
  const [from, to] = ref.includes("..") ? ref.split("..") : [null, ref];
  const tip = mustResolve(heads, to);
  const shut = from ? ancestry(mustResolve(heads, from)) : [];
  const n = args.includes("-n") ? Number(args[args.indexOf("-n") + 1])
    : Infinity;
  const listed = ancestry(tip).filter((c) => !shut.includes(c)).slice(0, n);

  if (args.includes("--count")) return String(listed.length);
  if (!args.includes("--parents")) return listed.join("\n");

  return listed.map((c) => [c, PARENTS[c]].filter(Boolean).join(" "))
    .join("\n");
};

const GIT = {
  "rev-parse": revParse, "merge-base": mergeBase, "rev-list": revList,
};

// GitHub's `status` filter takes a status or a conclusion.
const CONCLUSIONS = new Set(["success", "failure", "cancelled", "skipped",
  "neutral", "timed_out", "action_required", "stale"]);
const statusMatches = (status, r) => !status || (CONCLUSIONS.has(status)
  ? r.conclusion === status : r.status === status);
const query = (path) => new URL(path, "https://api.github.com/").searchParams;
const runMatches = (q) => (r) => (!q.get("head_sha")
  || r.head_sha === q.get("head_sha"))
  && (!q.get("branch") || r.head_branch === q.get("branch"))
  && statusMatches(q.get("status"), r);
const runsAnswer = (runs, path) => {
  const workflow_runs = clone(runs.filter(runMatches(query(path))));

  return { total_count: workflow_runs.length, workflow_runs };
};

const activityAnswer = (activity, path) => {
  const q = query(path);
  const ref = q.get("ref");
  const want = ref && (ref.startsWith("refs/") ? ref : `refs/heads/${ref}`);
  const type = q.get("activity_type");

  return clone(activity.filter((a) => (!want || a.ref === want)
    && (!type || a.activity_type === type)));
};

const pullMatches = (q) => {
  const state = q.get("state") ?? "open";
  const head = q.get("head");
  const base = q.get("base");

  return (p) => (state === "all" || p.state === state)
    && (!base || p.base.ref === base)
    && (!head || head === `${p.head.repo.full_name.split("/")[0]}:${
      p.head.ref}`);
};

const idIn = (path, pattern) => path.match(pattern)?.[1];

// Where one id's answer is found: the staging suite's, then e2e.yml's.
const recordedFor = (w, kind, id) => {
  const found = w.suite[kind][id] ?? w.local[kind][id];

  if (found === undefined) throw new Error(`no recording for ${kind} ${id}`);

  return clone(found);
};

// The release branch on origin, shaped after GitHub's reference for a
// ref and a branch (no real release branch was there to record).
const refAnswer = (w, path) => {
  if (!w.origin) throw new Error("HTTP 404: Not Found");

  return path.includes("/branches/")
    ? { name: BRANCH, commit: { sha: w.origin } }
    : { ref: `refs/heads/${BRANCH}`, object: { sha: w.origin,
      type: "commit" } };
};

const GETS = [
  // The commit's CI workflow runs and their jobs, which the gate reads
  // (#1056).
  [(p) => ciAnswer(p) !== undefined, (p) => ciAnswer(p)],
  [(p) => p === "graphql", () => clone(EDITS.unedited)],
  [(p) => p.includes("/actions/workflows/e2e-staging.yml/runs"),
    (p, w) => runsAnswer(w.suite.runs, p)],
  [(p) => p.includes("/actions/workflows/e2e.yml/runs"),
    (p, w) => runsAnswer(w.local.runs, p)],
  [(p) => /\/actions\/runs\/\d+\/jobs/.test(p),
    (p, w) => recordedFor(w, "jobs", idIn(p, /runs\/(\d+)\/jobs/))],
  [(p) => /\/actions\/jobs\/\d+\/logs/.test(p),
    (p, w) => recordedFor(w, "logs", idIn(p, /jobs\/(\d+)\/logs/))],
  [(p) => p.includes("/check-runs"), () => clone(CHECKS)],
  [(p) => p.includes("/activity?"), (p, w) => activityAnswer(w.activity, p)],
  [(p) => /\/issues\/\d+\/timeline/.test(p), (p, w) => clone(w.timeline)],
  [(p) => /\/pulls\/\d+$/.test(p), (p, w) => clone(w.pulls.find((pr) =>
    String(pr.number) === idIn(p, /pulls\/(\d+)$/)))],
  [(p) => /\/pulls(\?|$)/.test(p),
    (p, w) => clone(w.pulls.filter(pullMatches(query(p))))],
  [(p) => /\/(?:git\/refs?\/heads|branches)\/release\/launch$/.test(p),
    (p, w) => refAnswer(w, p)],
  [(p) => p.includes("/milestones"), () => clone(ISSUES.milestones)],
  [(p) => /\/issues\?/.test(p) && p.includes("milestone="),
    (p, w) => clone(w.issues)],
];

const POSTS = [
  [(p) => /\/pulls$/.test(p),
    () => ({ number: 9, html_url: `https://github.com/${REPO}/pull/9` })],
  [(p) => /\/issues\/\d+\/comments$/.test(p), () => clone(ISSUES.comment)],
  [(p) => /\/issues$/.test(p), () => clone(ISSUES.issue)],
];

const answer = (table, path, w) => {
  const route = table.find(([matches]) => matches(path));

  if (!route) throw new Error(`no recording for ${path}`);

  return route[1](path, w);
};

const isWrite = (opts) => Boolean(opts?.fields)
  || Boolean(opts?.method && opts.method !== "GET");

// The release pull request, open, at RELEASE, labeled LGTM.
const releasePull = ({
  number = 8, sha = RELEASE, state = "open", labels = ["LGTM"], body = "",
  draft = false,
} = {}) => ({
  number, state, draft, body,
  html_url: `https://github.com/${REPO}/pull/${number}`,
  head: { sha, ref: BRANCH, repo: { full_name: REPO } },
  base: { ref: "main" }, labels: labels.map((name) => ({ name })),
});
// Who put a label on, as the timeline's `actor` gives it. USER is the
// actor of pull request #907's LGTM, recorded read-only with gh on
// 2026-12-15 (`issues/907/timeline`, its labeled event). BOT is the
// same shape for github-actions[bot], GitHub's id for that account and
// `type` "Bot": no bot has labeled a pull request here to record.
const USER = { login: "jbboynton", id: 16706305, type: "User",
  site_admin: false };
const BOT = { login: "github-actions[bot]", id: 41898282, type: "Bot",
  site_admin: false };
const labeled = (at = LABELED_AT, name = "LGTM", actor = USER) => [{
  event: "labeled", label: { name }, created_at: at, actor,
  performed_via_github_app: null,
}];
const branchPush = (after, at = CUT_AT, type = "branch_creation") => ({
  activity_type: type, ref: `refs/heads/${BRANCH}`,
  before: type === "branch_creation" ? "0".repeat(40) : RELEASE, after,
  timestamp: at,
});

// A full staging run's answers: { runs, jobs: by run id, logs: by job id }.
const NONE = { runs: [], jobs: {}, logs: {} };
const fromRecording = (rec, logOf = (t) => t) => {
  const runs = clone(rec.runs.workflow_runs);
  const jobs = rec.jobs.jobs ? { [runs[0].id]: clone(rec.jobs) }
    : clone(rec.jobs);
  const logs = Object.fromEntries(Object.entries(rec.logs)
    .map(([id, file]) => [id, logOf(text(file))]));

  return { runs, jobs, logs };
};

// COMPOSED: runs and their jobs moved to `sha`, and to `branch` if given.
const atCommit = (source, sha, branch) => {
  const moved = clone(source);

  for (const r of moved.runs) {
    r.head_sha = sha;
    r.head_branch = branch ?? r.head_branch;
  }
  for (const j of Object.values(moved.jobs).flatMap((a) => a.jobs)) {
    j.head_sha = sha;
  }

  return moved;
};

const [STOOD_DOWN] = E2E.runs.workflow_runs;
const passedAt = (sha) => atCommit({
  runs: E2E.runs.workflow_runs, jobs: E2E.jobs, logs: {},
}, sha);
const stoodDownAt = (sha) => atCommit({
  runs: [STOOD_DOWN], jobs: E2E.jobs, logs: {},
}, sha);

// The exemption's pieces, copied from test/promote-exempt.test.mjs.
const CHALLENGED = "44396830525";
const WALKED = "9b7353fa6d7795d36ce26c3cc1a65150d6829282";
const LOCAL_RUN = 44260592026;
const OVERFLOW = [375, 768, 992, 1440].flatMap((width) => [
  "every page fits", "every page fits before its images load",
].map((walk) => ({
  spec: "e2e/overflow.spec.mjs", title: `at ${width}px (#185) › ${walk}`,
})));
const recordOf = (tests) => ({
  exemptions: tests.map((t) => ({
    ...t, reason: "Netlify's bot challenge answers the walk on staging",
    date: "2026-11-18", approver: "James",
  })),
});

// COMPOSED, copied from test/promote-exempt.test.mjs: run 44396830525's
// log without the one failure that was not the challenge, recounted.
const onlyChallenges = (log) => {
  const out = [];
  let inReport = false;

  for (const line of log.split("\n")) {
    const bare = line.replace(/^\S+ /, "");

    if (/^ {2}9\) \[phone\] › e2e\/membership\.spec\.mjs:120:3 /
      .test(bare)) inReport = true;
    if (inReport && /^ {2}9 failed$/.test(bare)) inReport = false;
    if (inReport) continue;
    if (bare.includes("e2e/membership.spec.mjs:120:3")
      && /✘|^ {4}\[phone\]/.test(bare)) continue;
    if (/^\S+ {3}9 failed$/.test(line)) {
      out.push(line.replace("9 failed", "8 failed"));
    } else if (/^\S+ Running 1176 tests /.test(line)) {
      out.push(line.replace("Running 1176", "Running 1175"));
    } else {
      out.push(line);
    }
  }

  return out.join("\n");
};

// The staging run 44396830525, failed on RELEASE only on the
// challenge, with the e2e.yml pass and record that exempt it.
const exempted = () => ({
  suite: fromRecording(EXEMPT.staging[CHALLENGED], onlyChallenges),
  local: atCommit(fromRecording(EXEMPT.local[WALKED]), RELEASE),
  record: recordOf(OVERFLOW),
});

// The override's pieces, copied from test/promote-retry.test.mjs.
const FLAKY = { spec: "e2e/zz-retry-flaky.spec.mjs",
  title: "fails on its first try and passes on a retry" };
const FAILS = { spec: "e2e/zz-retry-fails.spec.mjs",
  title: "fails on every try" };
const named = (t) => `${t.spec} › ${t.title}`;
const REASON = "fails on purpose, to record the fixture (#693)";
const LISTED = ["Release notes.", "", "## Failing tests shipped past", "",
  `- \`${named(FAILS)}\`: ${REASON}`].join("\n");
const retried = (kind) => atCommit(fromRecording(RETRY[kind]), RELEASE,
  "e2e/staging-full");

// Git, GitHub and the audit for one promotion of main from BRANCH.
// `staging` is where staging stands now; `head` the release branch's
// head; `suite` the full staging runs; `local` the e2e.yml runs;
// `record` the exemption record at `head`; `stagingPushes` staging's
// activity; `movedTo` where the release branch stands on origin by the
// time it is deleted, when someone pushed to it after the fetch. Every
// git call and API call goes into `events`, in order, and `origin`
// says where the release branch stands on origin (null once deleted).
const world = ({
  staging = LATER, head = RELEASE, main = MAIN, suite = passedAt(RELEASE),
  local = NONE, record, pulls = [releasePull()], timeline = labeled(),
  branchActivity = [branchPush(RELEASE)], issues = ISSUES.issues,
  stagingPushes = staging === RELEASE ? PUSHES.slice(1) : PUSHES, movedTo,
} = {}) => {
  const heads = { main, staging, next: LATER, [BRANCH]: head };
  const w = {
    heads, suite, local, pulls, timeline, issues, origin: movedTo ?? head,
    activity: [...branchActivity, ...stagingPushes].sort((a, b) =>
      Date.parse(b.timestamp) - Date.parse(a.timestamp)),
    events: [], lines: [], posts: [],
  };
  const sh = async (args) => {
    w.events.push({ via: "git", argv: args });
    if (args[0] === "push") return pushTo(w, args);

    return GIT[args[0]] ? GIT[args[0]](heads, args) : "";
  };
  const api = async (path, opts) => {
    w.events.push({ via: "api", path, opts });
    if (opts?.fields) w.posts.push({ path, fields: opts.fields });
    if (opts?.fields) return answer(POSTS, path, w);
    if (isWrite(opts)) return writeTo(w, path, opts);

    return answer(GETS, path, w);
  };
  const show = async (at, path, list) => {
    if (list) return ".github/workflows/ci.yml";
    if (path === "security/exceptions.json") return "[]";
    if (path.endsWith("ci.yml")) return "jobs: {}";
    if (path !== "e2e/staging-exempt.json") return "{}";
    if (at !== head || record === undefined) {
      throw new Error(`fatal: path '${path}' does not exist in '${at}'`);
    }

    return JSON.stringify(record);
  };
  const audit = async () => ({ vulnerabilities: {} });

  return Object.assign(w, {
    out: (line) => w.lines.push(String(line)),
    deps: { sh, api, show, audit },
  });
};

// `bin/nff promote main release/launch`, as the command line gives it.
const promoteRelease = (w, flags = {}) => promoteCommand("main", [BRANCH],
  { flags, out: w.out }, w.deps);

const gitCalls = (w) => w.events.filter((e) => e.via === "git")
  .map((e) => e.argv);
const isFlag = (t) => t.startsWith("-");
const pushParts = (argv) => {
  const words = argv.slice(1).filter((t) => !isFlag(t));
  const flags = argv.slice(1).filter(isFlag);

  return {
    flags, remote: words[0], refspecs: words.slice(1),
    deleting: flags.includes("--delete") || flags.includes("-d"),
  };
};
const src = (spec) => (spec.includes(":") ? spec.split(":")[0] : spec);
const dest = (spec) => (spec.includes(":") ? spec.split(":")[1] : spec);
const MAIN_REF = /^(?:refs\/heads\/)?main$/;

// Each refspec of a git push that sets main, with the push's flags and
// its place in `events`.
const mainPushes = (w) => w.events.flatMap((e, at) => {
  if (e.via !== "git" || e.argv[0] !== "push") return [];

  const parts = pushParts(e.argv);

  return parts.deleting ? [] : parts.refspecs
    .filter((s) => MAIN_REF.test(dest(s).replace(/^\+/, "")))
    .map((spec) => ({ spec, flags: parts.flags, at }));
});
// The commits main was pushed to.
const movedMainTo = (w) => mainPushes(w)
  .map((p) => resolve(w.heads, src(p.spec)));

const BRANCH_REF = /^(?:refs\/heads\/)?release\/launch$/;
const deletesRemote = (e) => {
  if (e.via === "api") {
    return e.opts?.method === "DELETE"
      && e.path.endsWith(`git/refs/heads/${BRANCH}`);
  }
  if (e.argv[0] !== "push") return false;

  const parts = pushParts(e.argv);

  return parts.refspecs.some((s) => (parts.deleting
    ? BRANCH_REF.test(s) : s.startsWith(":") && BRANCH_REF.test(s.slice(1))));
};
const deletesLocal = (e) => e.via === "git" && ((e.argv[0] === "branch"
  && e.argv.some((t) => ["-d", "-D", "--delete"].includes(t))
  && e.argv.includes(BRANCH)) || (e.argv[0] === "update-ref"
  && e.argv.includes("-d") && e.argv.includes(`refs/heads/${BRANCH}`)));

// A git push to origin. A delete of the release branch leased on a
// commit fails, as git's does, once the branch stands elsewhere; one
// with no lease deletes whatever the branch holds.
const LEASE = `--force-with-lease=refs/heads/${BRANCH}:`;
const pushTo = (w, argv) => {
  if (!deletesRemote({ via: "git", argv })) return "";

  const lease = argv.find((t) => t.startsWith(LEASE));

  if (lease && lease.slice(LEASE.length) !== w.origin) {
    throw new Error(` ! [rejected]        ${BRANCH} (stale info)`);
  }
  w.origin = null;

  return "";
};
const writeTo = (w, path, opts) => {
  if (deletesRemote({ via: "api", path, opts })) w.origin = null;

  return {};
};

// Whether the release branch was deleted on origin by its full ref and
// only while it held RELEASE: a git push with --delete (or a `:ref`
// refspec) of refs/heads/release/launch alone, leased on RELEASE, or an
// API delete of that ref right after a read of it.
const FULL_REF = `refs/heads/${BRANCH}`;
const leasedPush = (e) => e.via === "git" && deletesRemote(e)
  && e.argv.includes(`${LEASE}${RELEASE}`)
  && pushParts(e.argv).refspecs.every((s) => s.replace(/^:/, "")
    === FULL_REF);
const readsRef = (e) => e?.via === "api" && !isWrite(e.opts)
  && /\/(?:git\/refs?\/heads|branches)\/release\/launch$/.test(e.path);
const checkedDelete = (w) => w.events.some((e, i) => e.via === "api"
  && deletesRemote(e) && readsRef(w.events[i - 1]));
const deletedSafely = (w) => w.events.some(leasedPush) || checkedDelete(w);

const printed = (w) => `\n${w.lines.join("\n")}`;

// Main moved by one push, to exactly the release branch's head, and
// staging was not pushed.
const movesMain = async (w, why) => {
  await promoteRelease(w);

  assert.deepEqual(movedMainTo(w), [w.heads[BRANCH]],
    `${why}: main moves to the release branch's head${printed(w)}`);
  assert.ok(!gitCalls(w).some((a) => a[0] === "push"
    && pushParts(a).refspecs.some((s) => /(?:^|:|\/)staging$/.test(s))),
  `${why}: staging is not pushed`);
};

// Refused, naming `reason`, with nothing pushed to main and nothing
// deleted.
const refused = async (w, reason, why) => {
  let message = "";

  await assert.rejects(promoteRelease(w), (error) => {
    message = String(error?.message);

    return true;
  });
  assert.match(message, /^Refused/, `${why}: refused, said ${message}`);
  assert.match(message, reason, `${why}: names the reason: ${message}`);
  assert.deepEqual(movedMainTo(w), [], `${why}: main does not move`);
  assert.ok(!w.events.some((e) => deletesRemote(e) || deletesLocal(e)),
    `${why}: the release branch is kept`);
};

// The lines the run left for bin/nff to ship, as shipped.
const AXIOM = { AXIOM_TOKEN: "t", AXIOM_DATASET: "nff-site" };
const shipped = async (event) => {
  const bodies = [];

  await shipLog({
    env: AXIOM,
    fetchImpl: async (url, init) => {
      bodies.push(init.body);

      return { ok: true, status: 200 };
    },
  });

  return bodies.flatMap((b) => JSON.parse(b))
    .map((l) => ({ ...l, ...l.data }))
    .filter((l) => event === undefined || l.event === event);
};

// The log lines shipped so far that name the release branch and the
// released commit, whatever their event is called.
const releaseLogged = async () => (await shipped()).filter((l) => {
  const said = JSON.stringify(l);

  return said.includes(BRANCH) && said.includes(RELEASE);
});

// Stands `answer` in for the first deletion of the release branch,
// local or remote, and resolves with releaseLogged() as it stood when
// that deletion was asked for.
const atFirstDeletion = (w, answer) => {
  let reached;
  let seen = false;
  const snapshot = new Promise((resolve) => {
    reached = resolve;
  });
  const wrap = (inner, isDeletion) => async (...args) => {
    if (seen || !isDeletion(...args)) return inner(...args);
    seen = true;
    reached(await releaseLogged());

    return answer();
  };

  w.deps.sh = wrap(w.deps.sh, (argv) => deletesRemote({ via: "git", argv })
    || deletesLocal({ via: "git", argv }));
  w.deps.api = wrap(w.deps.api,
    (path, opts) => deletesRemote({ via: "api", path, opts }));

  return snapshot;
};

// Criterion 8's reader: the instructions in a Markdown doc to push to
// main by hand. A command is a fenced line or an inline code span; it
// pushes main when it is a `git push` with a refspec whose destination
// is main. Prose instructs when a sentence or list item tells the
// reader to push (the bare verb, leading or after "then", "and",
// "now", "first" or a comma) and names main before the next comma or
// stop. A sentence that says
// never, not, don't, must not or no before it prohibits instead.
const FENCE = /^\s*(?:```|~~~)/;
const PROHIBITS = /\b(?:never|not|don't|no)\b/i;
const IMPERATIVE = new RegExp("(?:^|[,:]\\s+|\\b(?:then|and|now|first)\\s+)"
  + "push\\b[^,;.!?]*?\\bmain\\b", "i");

const closePara = (parts, state) => {
  if (!state.para) return;

  const textOf = state.para.lines.join("\n");

  parts.paragraphs.push({ line: state.para.line, text: textOf });
  state.lead = textOf;
  state.para = null;
};
const step = (parts, state, line, n) => {
  if (FENCE.test(line)) {
    closePara(parts, state);
    state.fence = !state.fence;

    return;
  }
  if (state.fence) {
    parts.fenced.push({ line: n, text: line, lead: state.lead });

    return;
  }
  if (!line.trim()) {
    closePara(parts, state);

    return;
  }
  state.para ??= { line: n, lines: [] };
  state.para.lines.push(line);
};
const partsOf = (doc) => {
  const parts = { paragraphs: [], fenced: [] };
  const state = { fence: false, para: null, lead: "" };

  doc.split("\n").forEach((line, i) => step(parts, state, line, i + 1));
  closePara(parts, state);

  return parts;
};

const lineAt = (para, index) => para.line
  + para.text.slice(0, index).split("\n").length - 1;
const sentenceBefore = (textOf, index) => textOf.slice(0, index)
  .split(/[.!?](?:\s|$)/).at(-1);

const spansOf = (para) => [...para.text.matchAll(/`([^`]+)`/g)]
  .map((m) => ({
    line: lineAt(para, m.index), text: m[1].replace(/\s+/g, " "),
    lead: sentenceBefore(para.text, m.index),
  }));

const pushesMain = (command) => command.replace(/^\s*\$\s*/, "")
  .split(/&&|\|\||[;|()]/).some((segment) => {
    const words = segment.trim().split(/\s+/);
    const at = words.indexOf("push");

    if (words[0] !== "git" || at < 0) return false;

    const specs = words.slice(at + 1).filter((t) => !isFlag(t)).slice(1);

    return specs.some((s) => MAIN_REF.test(dest(s).replace(/^\+/, "")));
  });

// Each sentence or list item of a paragraph, its code spans unwrapped.
const sentencesOf = (para) => {
  const found = [];
  // A stop that ends a sentence is followed by a space or the end.
  const pattern = /(?:[^.!?]|[.!?](?!\s|$))+[.!?]*/g;
  let start = 0;

  for (const m of para.text.matchAll(/(?:^|\n)\s*(?:[-*]|\d+\.)\s|$/g)) {
    const from = start;
    const item = para.text.slice(from, m.index);

    found.push(...[...item.matchAll(pattern)].map((s) => ({
      line: lineAt(para, from + s.index),
      text: s[0].replace(/[`*]/g, "").replace(/\s+/g, " ").trim(),
    })));
    start = m.index + m[0].length;
  }

  return found.filter((s) => s.text);
};
const instructs = (sentence) => {
  const m = sentence.text.match(IMPERATIVE);

  return Boolean(m) && !PROHIBITS.test(sentence.text
    .slice(0, m.index + m[0].length));
};

const handPushesIn = (file, doc) => {
  const { paragraphs, fenced } = partsOf(doc);
  const commands = [
    ...fenced, ...paragraphs.flatMap(spansOf),
  ].filter((c) => pushesMain(c.text) && !PROHIBITS.test(c.lead));
  const prose = paragraphs.flatMap(sentencesOf).filter(instructs);

  return [...commands, ...prose].map((c) => ({
    file, line: c.line, text: c.text.trim(),
  })).sort((a, b) => a.line - b.line);
};

// Lines allowed by hand, each with why. None was needed on 2026-12-15.
const ALLOWED = [];

const allowed = (hit) => ALLOWED.some((a) => a.file === hit.file
  && hit.text.includes(a.includes));

// The docs: every tracked Markdown file but the site's own pages and
// templates (content/, layouts/).
const docs = () => execFileSync("git", ["ls-files", "-z", "--", "*.md"],
  { cwd: ROOT, encoding: "utf8" }).split("\0")
  .filter((f) => f && !/^(?:content|layouts)\//.test(f));

describe("bin/nff promote main release/<name> (#902 criteria)", () => {
  it("1. promote main release/<name> fast-forwards main to the branch's "
    + "head when staging still stands at that commit", async () => {
    const w = world({ staging: RELEASE });

    await movesMain(w, "staging at the cut");
    assert.ok(w.events.some((e) => e.via === "api"
      && e.path.includes(`/commits/${RELEASE}/check-runs`)),
    "the checks are read for the release commit");
  });

  it("2. the same when staging has moved on, provided the commit was "
    + "staging's head when the full e2e run passed on it", async () => {
    await movesMain(world({ staging: LATER }), "staging moved on");

    // Provided: the only green run on RELEASE found staging gone and
    // stood down, so no specs ran while it was staging's head.
    await refused(world({ staging: LATER, suite: stoodDownAt(RELEASE) }),
      /e2e/i, "the run on the commit stood down");
  });

  it("3. it refuses a release branch whose head was never staging's head, "
    + "or whose full e2e run did not pass on it, unless exempted or "
    + "overridden as today", async () => {
    // Never staging's head: a commit made on the release branch alone,
    // whose push to e2e/staging-full stood down because staging never
    // served it.
    await refused(world({
      head: OFF, suite: stoodDownAt(OFF),
      pulls: [releasePull({ sha: OFF })],
      branchActivity: [branchPush(RELEASE),
        branchPush(OFF, "2026-11-18T21:45:00Z", "push")],
    }), /staging/i, "a commit staging never held");
    // Nor a commit staging held but never stood at.
    await refused(world({
      head: MID, suite: stoodDownAt(MID), pulls: [releasePull({ sha: MID })],
      branchActivity: [branchPush(MID)],
    }), /staging/i, "a commit staging passed over");
    // Nor one that a green full run passed on, though staging never
    // stood at it. The refusal is staging's: the e2e refusals all speak
    // of e2e, and staging's never does.
    await refused(world({
      head: OFF, suite: passedAt(OFF), pulls: [releasePull({ sha: OFF })],
      branchActivity: [branchPush(RELEASE),
        branchPush(OFF, "2026-11-18T21:45:00Z", "push")],
    }), /^(?![\s\S]*e2e)[\s\S]*staging/i,
    "a green run on a commit staging never held");

    // Its full run failed, and nothing exempts or lists the failures.
    await refused(world({ ...exempted(), record: undefined }),
      /exempt|e2e/i, "a failed run, no exemption");
    await refused(world({ suite: retried("failed") }), /zz-retry-fails/,
      "a failed run, nothing listed");

    // As today, the exemption and the override accept it.
    await movesMain(world(exempted()), "exempted");
    await movesMain(world({
      suite: retried("failed"), pulls: [releasePull({ body: LISTED })],
    }), "overridden");
  });

  it("4a. it refuses without a pull request from release/<name> into main",
    async () => {
      await refused(world({ pulls: [] }), /pull request|PR #\d+/i,
        "no pull request");
    });

  it("4b. it refuses when the pull request from release/<name> into main "
    + "is closed", async () => {
    const w = world({ pulls: [releasePull({ state: "closed" })] });

    await refused(w, /pull request|PR #\d+/i, "a closed pull request");
    assert.ok(!w.lines.includes("PR #8 approved"),
      "the closed pull request is no approval");
  });

  it("4c. it refuses a pull request whose head is another commit",
    async () => {
      await refused(world({ pulls: [releasePull({ sha: MID })] }),
        /pull request|PR #\d+/i, "a pull request at an earlier head");
    });

  it("4d. it refuses a pull request without the LGTM label", async () => {
    await refused(world({
      pulls: [releasePull({ labels: ["ready"] })],
      timeline: labeled(LABELED_AT, "ready"),
    }), /LGTM/, "no LGTM label");
  });

  it("4e. it refuses an LGTM label older than the branch's last push",
    async () => {
      // Put on after staging reached the commit (20:58:48), before the
      // branch was cut.
      await refused(world({ timeline: labeled("2026-11-18T21:15:00Z") }),
        /LGTM/, "a label older than the branch's creation");
      // Put on before the branch was pushed again at the same head.
      await refused(world({
        branchActivity: [branchPush(RELEASE),
          branchPush(RELEASE, "2026-11-18T23:30:00Z", "force_push")],
      }), /LGTM/, "a label older than the branch's last push");
    });

  it("5. it never makes a merge commit and never force-pushes main",
    async () => {
      const merges = (argv) => (argv[0] === "merge"
        && !argv.includes("--ff-only")) || (argv[0] === "pull"
        && !argv.includes("--ff-only"))
        || ["commit", "commit-tree"].includes(argv[0]);
      const forcing = (flag) => ["-f", "--force", "--force-if-includes",
        "--mirror", "--force-with-lease"].includes(flag)
        || /^--force-with-lease=(?:refs\/heads\/)?main(?::|$)/.test(flag);
      const apiMerges = (e) => e.via === "api" && isWrite(e.opts)
        && /\/merges$|\/pulls\/\d+\/merge$|\/git\/commits$|refs\/heads\/main$/
          .test(e.path);
      const w = world();

      await promoteRelease(w);

      const [push, ...more] = mainPushes(w);

      assert.ok(push, `main is pushed${printed(w)}`);
      assert.deepEqual(more, [], "by one push");
      assert.equal(resolve(w.heads, src(push.spec)), RELEASE,
        "to the release branch's head");
      assert.ok(!push.spec.startsWith("+"), `no + refspec: ${push.spec}`);
      assert.deepEqual(push.flags.filter(forcing), [], "no force");
      assert.deepEqual(gitCalls(w).filter(merges), [], "no merge commit");
      assert.deepEqual(w.events.filter(apiMerges), [],
        "no merge through GitHub");

      // Main moved to a commit staging never held, so the release head
      // is no descendant of it: refused, never merged.
      const forked = world({ main: FORK });

      await refused(forked, /fast-forward/i, "main off the release's line");
      assert.deepEqual(gitCalls(forked).filter(merges), [], "nothing merged");
      assert.deepEqual(forked.events.filter(apiMerges), [],
        "nothing merged through GitHub");
    });

  it("6. the exemption and override log lines and the filing of flaky "
    + "tests are written as before", async () => {
    // The exemption, staging moved on: logged as on the staging path.
    await flush({ env: {} });
    await movesMain(world(exempted()), "exempted");

    const exemptions = await shipped("promote.exemptions");

    assert.equal(exemptions.length, 1, "one promote.exemptions line");
    assert.deepEqual(
      ["by", "target", "before", "after", "stagingRun"]
        .map((k) => exemptions[0][k]),
      ["cli", "main", MAIN, RELEASE, Number(CHALLENGED)]);
    assert.deepEqual(exemptions[0].exemptions,
      OVERFLOW.map((t) => ({ ...t, localRun: LOCAL_RUN })));

    // The override: logged as on the staging path.
    const failed = retried("failed");

    await flush({ env: {} });
    await movesMain(world({
      suite: failed, pulls: [releasePull({ body: LISTED })],
    }), "overridden");

    const overrides = await shipped("promote.override");

    assert.equal(overrides.length, 1, "one promote.override line");
    assert.deepEqual(
      ["by", "target", "before", "after", "stagingRun"]
        .map((k) => overrides[0][k]),
      ["cli", "main", MAIN, RELEASE, failed.runs[0].id]);
    assert.deepEqual(overrides[0].failures, [{ ...FAILS, reason: REASON }]);

    // A refusal logs neither.
    await flush({ env: {} });
    await refused(world({ ...exempted(), record: undefined }), /./,
      "no exemption");
    assert.deepEqual([...await shipped("promote.exemptions"),
      ...await shipped("promote.override")], [], "a refusal logs none");

    // A flaky test of the accepted run is filed in Next release.
    const flaky = retried("flaky");
    const url = flaky.runs[0].html_url;
    const w = world({ suite: flaky });

    await movesMain(w, "a run with a flaky test");

    const opened = w.posts.filter((p) => /\/issues$/.test(p.path));

    assert.equal(opened.length, 1, `one issue is opened${printed(w)}`);
    assert.ok(String(opened[0].fields.title).includes(named(FLAKY)),
      `its title names the test: ${opened[0].fields.title}`);
    assert.equal(Number(opened[0].fields.milestone), 8, "in Next release");
    assert.ok(String(opened[0].fields.body).includes(url),
      "its body links the run");
  });

  it("7. after a successful promote the release branch is deleted, local "
    + "and remote", async () => {
    const w = world();

    await promoteRelease(w);

    const [moved] = mainPushes(w);
    const remote = w.events.findIndex(deletesRemote);
    const local = w.events.findIndex(deletesLocal);

    assert.ok(moved, `main moves${printed(w)}`);
    assert.ok(remote >= moved.at, "the branch is deleted on origin, "
      + `after main moves: ${JSON.stringify(gitCalls(w))}`);
    assert.ok(local >= 0, `and locally: ${JSON.stringify(gitCalls(w))}`);
    assert.ok(local > moved.at, "after main moves");

    // A refusal and a dry run delete nothing.
    await refused(world({ pulls: [releasePull({ labels: [] })],
      timeline: [] }), /LGTM/, "refused");

    const dry = world();

    await promoteRelease(dry, { "dry-run": true });
    assert.deepEqual(movedMainTo(dry), [], "a dry run pushes nothing");
    assert.ok(!dry.events.some((e) => deletesRemote(e) || deletesLocal(e)),
      "and deletes nothing");
  });

  it("8. no doc tells anyone to push to main by hand", () => {
    // The reader itself tells an instruction from a prohibition.
    const hits = (doc) => handPushesIn("x.md", doc).map((h) => h.line);

    for (const doc of [
      "Then run `git push origin main`.",
      "Once green:\n\n```\ngit push origin HEAD:main\n```",
      "- Push `staging` to `main` by hand.",
      "Run `git push origin\nstaging:main` once it passes.",
      "Then `git push --force origin +abc:refs/heads/main`.",
      "1. Check staging, then push it to main.",
    ]) {
      assert.equal(hits(doc).length, 1, `an instruction: ${doc}`);
    }
    for (const doc of [
      "Never run `git push origin main`.",
      "Do not run:\n\n```\ngit push origin staging:main\n```",
      "Pushing to `main` deploys the live site.",
      "The agent never pushes main.",
      "A push to `staging` or `main` re-checks nothing.",
      "Run `bin/nff promote main release/<name>`.",
      "Push staging's sha (`git push origin abc:e2e/staging-full`).",
      "No plain push to `main`, ever.",
    ]) {
      assert.deepEqual(hits(doc), [], `no instruction: ${doc}`);
    }

    const found = docs().flatMap((file) => handPushesIn(file,
      readFileSync(new URL(file, ROOT), "utf8"))).filter((h) => !allowed(h));

    assert.deepEqual(found, [], found.map((h) => `${h.file}:${h.line}: ${
      h.text}`).join("\n"));
  });

  it("9. the move of main is logged as soon as main is pushed, before the "
    + "release branch is deleted, and the line stands when the deletion "
    + "fails or never returns", async () => {
    for (const [why, answer, settles] of [
      ["fails", () => Promise.reject(new Error("HTTP 502: Bad Gateway")),
        true],
      ["never returns", () => new Promise(() => {}), false],
    ]) {
      await flush({ env: {} });

      const w = world();
      const reached = atFirstDeletion(w, answer);
      const done = promoteRelease(w).then(() => null, () => null);
      const lines = await Promise.race([reached, done]);

      assert.ok(lines, `${why}: the branch is deleted${printed(w)}`);
      assert.deepEqual(movedMainTo(w), [RELEASE], `${why}: main moved`);
      assert.equal(lines.length, 1, `${why}: one line naming ${BRANCH} and `
        + `${RELEASE} is written before the deletion`);
      // What it writes after a failed deletion belongs to no other case.
      if (settles) await done;
    }
  });

  it("10. the release branch is deleted on origin by its full ref name, "
    + "and only while it still stands at the released commit: a branch "
    + "that has moved is left, and that is reported", async () => {
    const w = world();

    await promoteRelease(w);
    assert.deepEqual(movedMainTo(w), [RELEASE], `main moves${printed(w)}`);
    assert.ok(deletedSafely(w), `deleted as ${FULL_REF}, leased on `
      + `${RELEASE}: ${JSON.stringify(w.events.filter(deletesRemote))}`);
    assert.equal(w.origin, null, "and it is gone");

    // Someone pushed OFF to the branch after the fetch.
    const moved = world({ movedTo: OFF });

    await promoteRelease(moved);
    assert.deepEqual(movedMainTo(moved), [RELEASE], "main moves");
    assert.equal(moved.origin, OFF, "the moved branch is left");
    assert.ok(moved.lines.some((l) => l.includes(BRANCH)
      && /moved|kept|left/i.test(l)), `and that is said${printed(moved)}`);
  });

  it("11. a draft release pull request is refused, and so is one whose "
    + "LGTM label was applied by a bot", async () => {
    await refused(world({ pulls: [releasePull({ draft: true })] }),
      /draft/i, "a draft pull request");
    await refused(world({ timeline: labeled(LABELED_AT, "LGTM", BOT) }),
      /bot/i, "an LGTM put on by github-actions[bot]");
    await movesMain(world({ timeline: labeled(LABELED_AT, "LGTM", USER) }),
      "an LGTM put on by a person");
  });

  it("12. a release head that staging reached by a force-push counts as "
    + "held on staging", async () => {
    // COMPOSED: the recorded push that brought staging to the cut, as
    // a rebase of staging onto main records it.
    const rebased = PUSHES.map((p) => (p === AT_CUT
      ? { ...p, activity_type: "force_push" } : p));

    await movesMain(world({ stagingPushes: rebased }),
      "staging force-pushed to the cut");
  });

  it("13. the pull request promote opens names the full command, "
    + "bin/nff promote main release/<name>", async () => {
    const command = `bin/nff promote main ${BRANCH}`;
    const w = world({ pulls: [] });
    let message = "";

    await assert.rejects(promoteRelease(w), (error) => {
      message = String(error?.message);

      return true;
    });

    const opened = w.posts.filter((p) => /\/pulls$/.test(p.path));

    for (const { fields } of opened) {
      assert.ok(String(fields.body).includes(command),
        `the pull request names ${command}: ${fields.body}`);
    }
    if (!opened.length) {
      assert.ok([message, ...w.lines].some((t) => t.includes(command)),
        `none opened, so the refusal names ${command}: ${message}`);
    }
  });
});
