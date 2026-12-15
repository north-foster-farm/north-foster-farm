/* eslint-disable camelcase -- GitHub names its fields its way */
// Criteria tests for #890 (A guarded command to rebase staging onto main
// inside the ruleset window), written by a test agent from the issue's
// "Done when" list before any implementation (2026-12-15). One test per
// criterion, named and numbered for it; criterion 1 is a describe of
// sub-tests 1a to 1e, one per guarantee of the window, so a failure
// names the guarantee. The implementer may change how a test runs, never
// what it expects (~/.claude/CLAUDE.md, "Tests and implementation come
// from different agents"). Criterion 7 is not on the issue's list: it is
// from the release docs James approved on pull request #889 ("Document
// the hand-rolled release process", docs/rollback.md), added by the
// coordinator on 2026-12-15. Criteria 8 to 10 are from the security
// review of pull request #1048 ("Add a guarded command to rebase staging
// onto main"), the same day.
//
// The contract these tests read, where the issue names nothing (the
// coordinator ruled each as written here, 2026-12-15; the command stops,
// not waits, while checks run, which the tests allow):
// - The command is `bin/nff rebase-staging [--dry-run]`. Its module,
//   bin/rebase-staging.mjs, exports
//   `rebaseStagingCommand(rest, { flags, out }, deps)`, in the form of
//   hotfixCommand, and `deps` is hotfix's seam: git, api, confirm, sleep
//   and signals (test/hotfix-world.mjs fills git and api with real git
//   on throwaway repositories and the recorded GitHub).
// - One run or several. `drive` runs the command again while it stops
//   with the work unfinished, so a command that waits for the checks on
//   `next` (through deps.sleep) and one that stops and is run again, as
//   `hotfix finish` does, both pass. A stop must say how to resume by
//   naming `bin/nff rebase-staging`.
// - The window is hotfix's: the saved copy is hotfix's own file in the
//   git common directory (nff-hotfix-ruleset-25361439.json), the signals
//   and their exit codes are hotfix's SIGNALS, and refusals begin
//   "Refused:".
// - The required checks are the ones promote reads before `staging`
//   takes a commit, REQUIRED_CHECKS.staging in bin/promote.mjs.
// - The log: hotfix logs nothing, so the lines follow promote's form
//   (`event`, `by: "cli"`, the commits before and after). The tests
//   read no key names: each line's event names the rebase, `by` is
//   "cli", and the whole SHAs sit in the lines. Log a SHA under an id
//   key (`beforeId`, `afterId`): lib/log.mjs scrubs a run of 10 or more
//   digits anywhere else, and these worlds' SHAs change every run, so a
//   plain `before` passes or fails by chance.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { SIGNALS } from "../bin/hotfix.mjs";
import { REQUIRED_CHECKS } from "../bin/promote.mjs";
import { flush } from "../netlify/functions/lib/log.mjs";
import {
  CHECKS_PATH, CONFLICT, F, LEFTOVER, PLAIN, ZERO, commit, gitIn, guards,
  head, isAncestor, neverOpens, ok, pushTargets, refs, refused, show,
  withLine, world,
} from "./hotfix-world.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const COMMAND = "bin/nff rebase-staging";
const REQUIRED = REQUIRED_CHECKS.staging;

// Loaded in each run, so the missing module fails each test, not the
// file. A URL, not a literal, so Knip does not refuse the import of a
// module that does not exist yet.
const MODULE = new URL("../bin/rebase-staging.mjs", import.meta.url).href;
const command = async () => {
  const module = await import(MODULE);

  assert.equal(typeof module.rebaseStagingCommand, "function",
    "bin/rebase-staging.mjs exports rebaseStagingCommand");

  return module.rebaseStagingCommand;
};

// --- the worlds

// test/hotfix-world.mjs's repositories (`staging` one commit past the
// old `main`, `next` two past `staging`, lane/alpha cut from `next`,
// lane/beta from the old `main`), with lane/gamma cut from `staging` and
// `main` one commit ahead, as a hotfix that reached `main` some other
// way leaves it.
const ahead = () => world({
  shape: async (s, c, seed) => {
    c.H = await commit(s, seed, ...PLAIN);
    await s(["checkout", "-q", "-b", "lane/gamma", c.S1]);
    c.gamma = await commit(s, seed, { "g.txt": "gamma\n" }, "Gamma work");
    await s(["push", "-q", "origin", `${c.H}:refs/heads/main`, "lane/gamma"]);
  },
});

const named = (run) => REQUIRED.includes(run.name);
const unproven = (runs) => REQUIRED.filter((name) => !runs.some((run) =>
  run.name === name && run.status === "completed"
    && run.conclusion === "success"));

// What CI makes of a commit the command made, by phase: as recorded
// (green once origin took it as a head), still running, or with one
// required check failed.
const FAILED = ["supply-chain", "record-shape"];
const CI = {
  green: (answer) => answer,
  pending: (answer) => ({
    ...answer, check_runs: answer.check_runs.map((run) => (named(run)
      ? { ...run, status: "in_progress", conclusion: null } : run)),
  }),
  failed: (answer, failing) => ({
    ...answer, check_runs: answer.check_runs.map((run) => (
      run.name === failing ? { ...run, conclusion: "failure" } : run)),
  }),
};

// The seam as these tests use it. No real waits: a command that waits
// for the checks is stopped after WAITS of them. Each read of a new
// commit's checks is answered by phase ("pending" turns "green" after
// its first answer) and noted as a verdict event, with the ruleset, the
// saved copy and origin's `staging` as they stood.
const WAITS = 50;
const prepare = (t) => {
  const { api } = t.deps;
  const old = new Set([t.c.N2, t.c.S1, t.c.H]);

  Object.assign(t, { phase: "green", failing: FAILED[0], waits: 0, at: 0 });
  t.deps.sleep = async () => {
    t.waits += 1;
    if (t.waits > WAITS) throw new Error("waited too long for the checks");
  };
  t.deps.api = async (path, options = {}) => {
    const answer = await api(path, options);
    const sha = CHECKS_PATH.exec(path)?.[1];

    if (!sha || old.has(sha)) return answer;

    const phase = t.phase;
    const given = CI[phase](answer, t.failing);

    if (phase === "pending") t.phase = "green";
    t.events.push({
      kind: "verdict", sha, phase, run: t.at,
      green: !unproven(given.check_runs).length,
      ruleset: t.gh.state(), file: t.saved(),
      staging: await head(t.o, "staging"),
    });
    t.onChecks?.();

    return given;
  };

  return t;
};

// Someone with push access adds a commit to `branch` on origin, as a
// fast-forward. -> the commit.
const plant = async (t, branch) => {
  await t.l(["fetch", "-q", "origin"]);
  await t.l(["checkout", "-q", "--detach", `origin/${branch}`]);
  const sha = await commit(t.l, t.lander,
    { "planted.txt": `${branch}\n` }, "Planted between the runs");

  await t.l(["push", "-q", "origin", `${sha}:refs/heads/${branch}`]);

  return sha;
};

// One run of the command, as bin/nff would make it, and what it did.
const once = async (t, { dryRun = false, flags = {}, deps } = {}) => {
  const seam = deps ?? t.deps;
  const rebaseStaging = await command();
  const printed = [];
  const since = [t.events.length, t.gitCalls.length, t.pushes().length];
  const result = { printed };

  t.at += 1;
  try {
    await rebaseStaging([], {
      flags: dryRun ? { ...flags, "dry-run": true } : flags,
      out: (line) => printed.push(String(line)),
    }, seam);
  } catch (error) {
    result.error = error;
  }

  return Object.assign(result, {
    run: t.at, staging: await head(t.o, "staging"),
    text: [...printed, result.error?.message ?? ""].join("\n"),
    events: t.events.slice(since[0]), gitCalls: t.gitCalls.slice(since[1]),
    pushes: t.pushes().slice(since[2]),
  });
};

// Done: `main` in `staging`, and `staging` in a `next` past it.
const done = async (t) => {
  const [main, staging, next] = await Promise.all(
    ["main", "staging", "next"].map((name) => head(t.o, name)));

  return staging !== next && await isAncestor(t.o, main, staging)
    && await isAncestor(t.o, staging, next);
};

// Runs the command until it is done, or twice in a row moves nothing on
// origin, or RUNS runs. -> every run, and all they did together.
const RUNS = 5;
const drive = async (t) => {
  const runs = [];
  let idle = 0;

  while (runs.length < RUNS && idle < 2 && !await done(t)) {
    const before = JSON.stringify(await refs(t.o));

    runs.push(await once(t));
    idle = JSON.stringify(await refs(t.o)) === before ? idle + 1 : 0;
  }

  return {
    runs, error: runs.at(-1)?.error,
    text: runs.map((r) => r.text).join("\n"),
    events: runs.flatMap((r) => r.events),
    gitCalls: runs.flatMap((r) => r.gitCalls),
  };
};

// --- what the fakes saw

const include = (e) => e.body?.conditions?.ref_name?.include ?? [];
const isNarrowing = (e) => e.kind === "send"
  && JSON.stringify(include(e)) === JSON.stringify(["refs/heads/main"]);
const isRestoring = (e) => e.kind === "send"
  && include(e).includes("refs/heads/next");
const forces = (e, branch) => e.kind === "push" && pushTargets(e.args)
  .some((x) => x.force && !x.delete && x.dst === branch);
const forcesEither = (e) => forces(e, "next") || forces(e, "staging");
const touches = (e, branch) => e.kind === "push" && pushTargets(e.args)
  .some((x) => !x.delete && x.dst === branch);
const moves = (args) => args[0] === "push" && pushTargets(args)
  .some((x) => !x.delete && ["next", "staging"].includes(x.dst));

// Each window: from the narrowing send to the first send that restores.
const windowsOf = (events) => events.flatMap((e, i) => (isNarrowing(e)
  ? [{ start: i, end: events.findIndex((x, j) => j > i && isRestoring(x)) }]
  : []));

const NARROWED = guards({
  ...structuredClone(F.ruleset),
  conditions: { ...F.ruleset.conditions, ref_name: {
    ...F.ruleset.conditions.ref_name, include: ["refs/heads/main"] } },
});
const parsed = (file) => (file ? JSON.parse(file) : null);

// One window, in order: the ruleset read; the saved copy, whole, in
// hotfix's file before the narrowing; the narrowing, which changes the
// include list alone; the forced pushes while it covers `main` alone;
// the restore of the whole saved copy; a read-back before anything else.
const heldInOrder = (events, w, from, label) => {
  const write = events.slice(w.start).find((e) => e.kind === "write");
  const inside = events.slice(w.start, w.end);
  const rest = events.slice(w.end + 1);
  const until = rest.findIndex((e) => e.kind === "push" || isNarrowing(e));

  assert.ok(events.slice(from, w.start).some((e) => e.kind === "read"),
    `${label}: reads ruleset 25361439 before it narrows it`);
  assert.deepEqual(parsed(events[w.start].file), guards(F.ruleset),
    `${label}: saves the whole ruleset in hotfix's file before it narrows`);
  assert.deepEqual(guards(write.ruleset), NARROWED,
    `${label}: narrows the include list to main and changes nothing else`);
  assert.ok(inside.some(forcesEither), `${label}: force-pushes inside`);
  for (const p of inside.filter((e) => e.kind === "push")) {
    assert.deepEqual(p.ruleset.conditions.ref_name.include,
      ["refs/heads/main"], `${label}: pushes while it covers main alone`);
  }
  assert.ok(w.end > w.start, `${label}: restores the ruleset`);
  assert.deepEqual(guards(events[w.end].body), guards(F.ruleset),
    `${label}: restores the saved copy, whole`);
  assert.ok(rest.slice(0, until < 0 ? undefined : until)
    .some((e) => e.kind === "read"), `${label}: reads the ruleset back`);
};

// A refusal: nothing pushed, nothing sent to GitHub, no saved copy, and
// origin and the ruleset as they were.
const unchanged = async (t, r, before, label) => {
  assert.ok(!r.gitCalls.some((args) => args[0] === "push"),
    `${label}: pushes nothing`);
  assert.ok(!r.events.some((e) => e.kind === "send"),
    `${label}: writes nothing to GitHub`);
  assert.deepEqual(await refs(t.o), before.origin, `${label}: no ref moved`);
  assert.deepEqual(t.gh.state(), before.ruleset,
    `${label}: the ruleset stays as found`);
  assert.equal(t.saved(), before.file, `${label}: the saved copy as found`);
};
const found = async (t) => ({
  origin: await refs(t.o), ruleset: t.gh.state(), file: t.saved(),
});

// The lines the command logged since the last call, as the log store
// receives them.
const AXIOM = { AXIOM_TOKEN: "t", AXIOM_DATASET: "nff-site" };
const logged = async () => {
  const sent = [];

  await flush({
    env: AXIOM,
    fetchImpl: async (url, init) => {
      sent.push(...JSON.parse(init.body));

      return { ok: true, status: 200 };
    },
  });

  return sent.map((l) => ({ ...l, ...l.data }));
};

const subjects = async (t, range) => (await t.o(["log", "--reverse",
  "--format=%s", range])).split("\n").filter(Boolean);
const others = async (t) => Object.fromEntries(Object.entries(await refs(t.o))
  .filter(([ref]) => !/^refs\/heads\/(main|next|staging)$/.test(ref)));

// What the runs leave in the git common directory beside git's own
// files, and its config: where run one's record is expected (criteria
// 8, 11 and 12), whatever its name or form.
const GIT_OWN = new Set(["HEAD", "config", "description", "hooks", "info",
  "objects", "refs", "logs", "packed-refs", "index", "index.lock",
  "FETCH_HEAD", "ORIG_HEAD", "COMMIT_EDITMSG", "AUTO_MERGE", "REBASE_HEAD",
  "CHERRY_PICK_HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "worktrees",
  "rebase-merge", "rebase-apply", "sequencer", "lost-found", "rr-cache",
  "branches", "shallow", "gc.log", "gc.pid", LEFTOVER]);
const leftIn = async (t) => {
  const dir = await t.w(["rev-parse", "--path-format=absolute",
    "--git-common-dir"]);

  return {
    files: readdirSync(dir, { recursive: true }).map(String)
      .filter((path) => !GIT_OWN.has(path.split("/")[0])).sort(),
    config: readFileSync(join(dir, "config"), "utf8"),
  };
};

const ABORT = { flags: { abort: true } };
const SPARES = ["rebase-staging/next", "rebase-staging/was-next"];
const LANDED = "rebase-staging/landed";
// Run one, stopped with next at the rebuilt staging, and what the
// common directory held before it. -> that commit.
const runOne = async (t) => {
  t.start ??= await leftIn(t);
  ok(await once(t), "run one");
  assert.equal(await head(t.o, "staging"), t.c.S1, "run one stops");

  return head(t.o, "next");
};
// A refusal that changed nothing, as test 1's are.
const refusesAbort = async (t, label, options = ABORT) => {
  const before = await found(t);
  const r = await once(t, options);

  refused(r);
  await unchanged(t, r, before, label);

  return r;
};

// The signal handlers, kept, and the exit, noted. The signal comes
// while the first push of `next` or `staging` runs, which then dies.
const trap = (t, signal) => {
  const seen = { handlers: new Map() };
  const { git } = t.deps;
  let exit;
  const exited = new Promise((resolve) => {
    exit = resolve;
  });

  t.deps.signals = {
    on: (name, handler) => seen.handlers.set(name, handler),
    off: (name) => seen.handlers.delete(name),
    exit: (code) => exit(code),
  };
  t.deps.git = async (args) => {
    if (!moves(args) || seen.fired) return git(args);

    const handler = seen.handlers.get(signal);

    seen.fired = true;
    seen.open = t.gh.state().conditions.ref_name.include;
    if (!handler) throw new Error(`no ${signal} handler inside the window`);
    handler();
    seen.code = await Promise.race([exited,
      delay(5000, undefined, { ref: false })]);
    throw new Error("killed");
  };

  return seen;
};

describe("bin/nff rebase-staging (#890)", () => {
  describe("1. One command rebases next and staging onto main, reusing "
    + "hotfix's window() and preflight: it refuses unless ruleset "
    + "25361439 covers exactly next, staging and main, saves its copy "
    + "without overwriting one, restores it on exit and on INT, TERM and "
    + "HUP, and reads the whole ruleset back", () => {
    it("1a. it rebases next and staging onto main, next forced first in "
      + "one window, then staging in a second, each window in order",
    async () => {
      const t = prepare(await ahead());
      const { c } = t;
      const kept = await others(t);
      const r = await drive(t);

      ok(r);
      for (const x of r.runs.filter((y) => y.gitCalls
        .some((args) => args[0] === "push"))) {
        assert.ok(x.events.findIndex((e) => e.kind === "read")
          < x.events.findIndex((e) => e.kind === "push"),
        "each run reads the ruleset before its first push");
      }

      const windows = windowsOf(r.events);
      const span = (w) => r.events.slice(w.start, w.end);

      assert.ok(windows.length >= 2, "the window is opened twice");
      windows.forEach((w, i) => heldInOrder(r.events, w,
        i ? windows[i - 1].end + 1 : 0, `window ${i + 1}`));
      assert.ok(span(windows[0]).some((e) => forces(e, "next"))
        && !span(windows[0]).some((e) => touches(e, "staging")),
      "the first window forces next and leaves staging alone");
      assert.ok(windows.slice(1).some((w) => span(w)
        .some((e) => forces(e, "staging"))), "a later window forces staging");
      r.events.forEach((e, i) => assert.ok(!forcesEither(e)
        || windows.some((w) => w.start < i && i < w.end),
      "every forced push of next or staging is inside a window"));
      neverOpens(r.events);
      assert.equal(t.saved(), null, "the saved copy is deleted after");
      assert.deepEqual(guards(t.gh.state()), guards(F.ruleset),
        "ruleset 25361439 is left whole");

      const main = await head(t.o, "main");
      const staging = await head(t.o, "staging");
      const next = await head(t.o, "next");

      assert.equal(main, c.H, "main does not move");
      assert.deepEqual(await subjects(t, `${main}..${staging}`), ["Add c"],
        "staging is its own commit replayed onto main");
      assert.deepEqual(await subjects(t, `${main}..${next}`),
        ["Add c", "Change b", "Reword two"],
        "next is its own commits replayed onto the rebased staging");
      assert.equal(await t.o(["rev-list", "--merges", `${main}..${next}`]),
        "", "with no merge commit");
      assert.equal(await show(t, "next", "a.txt"),
        withLine(7, "eight fixed").replace("two\n", "two from next\n"),
        "next holds main's change and its own");
      assert.deepEqual(await others(t), kept,
        "lanes, other branches and tags are as they were");
    });

    it("1b. it refuses unless ruleset 25361439 covers exactly next, "
      + "staging and main, at each window", async () => {
      const withInclude = (list) => {
        const ruleset = structuredClone(F.ruleset);

        ruleset.conditions.ref_name.include = list;

        return ruleset;
      };
      const WIDENED = withInclude([...F.ruleset.conditions.ref_name.include,
        "refs/heads/release/*"]);
      const noDeletion = structuredClone(F.ruleset);

      noDeletion.rules = noDeletion.rules.filter((x) => x.type !== "deletion");
      for (const [label, ruleset] of [
        ["a branch more", WIDENED],
        ["staging missing",
          withInclude(["refs/heads/next", "refs/heads/main"])],
        ["main alone", withInclude(["refs/heads/main"])],
        ["no deletion rule", noDeletion],
      ]) {
        const t = prepare(await ahead());

        t.gh.set(ruleset);
        const before = await found(t);
        const r = await once(t);

        refused(r);
        assert.match(r.error.message, /25361439/, `${label}: names it`);
        await unchanged(t, r, before, label);
      }

      // Widened between the windows: staging is not forced.
      const t = prepare(await ahead());

      t.onChecks = () => {
        t.onChecks = undefined;
        t.gh.set(WIDENED);
      };
      const r = await drive(t);
      const after = r.events.findIndex((e) => e.kind === "verdict");

      assert.ok(after >= 0, "the checks of the rebased next are read");
      refused(r);
      assert.match(r.error.message, /25361439/, "naming the ruleset");
      assert.ok(!r.events.slice(after).some((e) => e.kind === "send"),
        "nothing is sent to GitHub after the ruleset changed");
      assert.equal(await head(t.o, "staging"), t.c.S1, "staging stays");
      assert.deepEqual(t.gh.state(), WIDENED, "the ruleset stays as found");
    });

    it("1c. it saves its copy in hotfix's file without overwriting one, "
      + "and refuses, saying how to restore, while one is left", async () => {
      const t = prepare(await ahead());
      const left = `${JSON.stringify({ ...guards(F.ruleset),
        left: "by an earlier run" }, null, 2)}\n`;

      writeFileSync(t.leftover, left);
      const before = await found(t);
      const r = await once(t);

      refused(r);
      assert.match(r.error.message, /25361439/, "names the ruleset");
      assert.ok(r.error.message.includes(t.leftover), "names the file");
      assert.match(r.error.message, /restor/i, "says how to restore");
      await unchanged(t, r, before, "a left copy");
      assert.equal(readFileSync(t.leftover, "utf8"), left,
        "the left copy is kept byte for byte");
    });

    it("1d. it restores the ruleset on exit and on INT, TERM and HUP",
      async () => {
        // A push that fails inside the window.
        const t = prepare(await ahead());
        const before = await refs(t.o);

        t.failPush = moves;
        const r = await once(t);

        assert.ok(r.error, "the failed push is an error");
        assert.ok(windowsOf(r.events).length, "inside the window");
        assert.deepEqual(guards(t.gh.state()), guards(F.ruleset),
          "the ruleset is restored after a failed push");
        assert.equal(t.saved(), null, "and the saved copy deleted");
        assert.deepEqual(await refs(t.o), before, "nothing moved");

        for (const [signal, code] of Object.entries(SIGNALS)) {
          const s = prepare(await ahead());
          const seen = trap(s, signal);

          await once(s);
          assert.deepEqual(seen.open, ["refs/heads/main"],
            `${signal} comes inside the window`);
          assert.equal(seen.code, code, `${signal} exits ${code}`);
          assert.deepEqual(guards(s.gh.state()), guards(F.ruleset),
            `${signal} restores the ruleset`);
          assert.equal(s.saved(), null, `${signal} deletes the saved copy`);
          assert.equal(seen.handlers.size, 0, `${signal}: the handlers go`);
        }
      });

    it("1e. it reads the whole ruleset back, not its include list alone",
      async () => {
        const changes = {
          enforcement: (r) => ({ ...r, enforcement: "evaluate" }),
          bypass_actors: (r) => ({ ...r, bypass_actors: [{
            actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always",
          }] }),
        };

        for (const [field, change] of Object.entries(changes)) {
          const t = prepare(await ahead());
          const { api } = t.deps;

          // GitHub stores the restore with every branch but `field` off.
          t.deps.api = async (path, options = {}) => {
            const answer = await api(path, options);

            if (isRestoring({ kind: "send", body: options.body })) {
              t.gh.set(change(t.gh.state()));
            }

            return answer;
          };
          const r = await once(t);

          assert.ok(r.error, `${field}: a read-back that differs is an error`);
          assert.match(r.error.message, /25361439/, `${field}: names it`);
          assert.deepEqual(parsed(t.saved()), guards(F.ruleset),
            `${field}: the saved copy stays, whole`);
          assert.ok(!r.events.some((e) => forces(e, "staging")),
            `${field}: and it goes no further`);
        }
      });
  });

  it("2. It takes --dry-run, which prints the plan and changes nothing",
    async () => {
      const t = prepare(await ahead());
      const local = async () => ({
        ...await found(t), local: await refs(t.w),
        head: await t.w(["rev-parse", "HEAD"]),
        status: await t.w(["status", "--porcelain"]),
        config: readFileSync(join(t.work, ".git", "config"), "utf8"),
        rebasing: ["rebase-merge", "rebase-apply"]
          .some((name) => existsSync(join(t.work, ".git", name))),
      });
      const before = await local();

      await logged();
      const dry = await once(t, { dryRun: true });

      ok(dry);
      assert.deepEqual(await local(), before,
        "origin, the checkout, the ruleset and the saved copy are unchanged");
      assert.ok(!dry.gitCalls.some((args) => args[0] === "push"),
        "it pushes nothing");
      assert.ok(!dry.events.some((e) => e.kind === "send"),
        "it writes nothing to GitHub");
      assert.deepEqual(await logged(), [], "it logs nothing");
      for (const word of ["main", "next", "staging", "25361439",
        t.c.H.slice(0, 7), ...REQUIRED, "lane/alpha", "lane/gamma"]) {
        assert.ok(dry.text.includes(word), `the plan names ${word}`);
      }
      assert.ok(!dry.text.includes("lane/beta"),
        "and not lane/beta, which holds nothing of the old next");

      // A misspelled --dry-run is refused before git or gh runs.
      const dir = mkdtempSync(join(tmpdir(), "rebase-staging-"));
      const calls = join(dir, "calls");

      try {
        writeFileSync(calls, "");
        for (const tool of ["git", "gh"]) {
          writeFileSync(join(dir, tool),
            `#!/bin/sh\necho "${tool} $*" >> "${calls}"\nexit 1\n`,
            { mode: 0o755 });
        }

        const cli = spawnSync(process.execPath,
          [join(ROOT, "bin/nff"), "rebase-staging", "--dryrun"],
          { cwd: ROOT, encoding: "utf8",
            env: { PATH: `${dir}:/usr/bin:/bin` } });

        assert.notEqual(cli.status, 0, `${COMMAND} --dryrun fails`);
        assert.match(`${cli.stdout}${cli.stderr}`, /--dryrun/,
          "naming the flag it does not take");
        assert.equal(readFileSync(calls, "utf8"), "", "no git, no gh");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

  it("3. It refuses unless the working tree is clean and main is ahead of "
    + "staging, and names the lanes that must rebase", async () => {
    const dirty = {
      "a tracked file changed": (t) => writeFileSync(join(t.work, "a.txt"),
        "changed in the checkout\n"),
      "a change staged": async (t) => {
        writeFileSync(join(t.work, "z.txt"), "staged\n");
        await t.w(["add", "z.txt"]);
      },
    };

    for (const [label, make] of Object.entries(dirty)) {
      const t = prepare(await ahead());

      await make(t);
      const status = await t.w(["status", "--porcelain"]);
      const before = await found(t);
      const r = await once(t);

      refused(r);
      assert.match(r.error.message, /uncommitted|working tree|clean/i,
        `${label}: says why`);
      await unchanged(t, r, before, label);
      assert.equal(await t.w(["status", "--porcelain"]), status,
        `${label}: the change is left as it was`);
    }

    const notAhead = {
      "staging already holds main": () => world(),
      "main at staging's commit": () => world({
        shape: (s, c) => s(["push", "-q", "origin", "--force",
          `${c.S1}:refs/heads/main`]),
      }),
    };

    for (const [label, make] of Object.entries(notAhead)) {
      const t = prepare(await make());
      const before = await found(t);
      const r = await once(t);

      refused(r);
      assert.match(r.error.message, /main/, `${label}: names main`);
      assert.match(r.error.message, /staging/, `${label}: names staging`);
      await unchanged(t, r, before, label);
    }

    // The lanes holding a commit of the old next that main lacks.
    const t = prepare(await ahead());
    const dry = await once(t, { dryRun: true });
    const r = await drive(t);

    ok(r);
    for (const [label, text] of [["the plan", dry.text], ["the run", r.text]]) {
      assert.match(text, /lane\/alpha/, `${label} names lane/alpha`);
      assert.match(text, /lane\/gamma/, `${label} names lane/gamma`);
      assert.doesNotMatch(text, /lane\/beta/,
        `${label} leaves out lane/beta, cut from main`);
    }
  });

  describe("4. staging takes the rebased commit only after its required "
    + "checks pass on next", () => {
    // Where the rebased staging went first, and when staging took it.
    const proven = async (t, r) => {
      const staging = await head(t.o, "staging");
      const pushes = t.pushes();
      const toNext = pushes.findIndex((p) => p.ref === "refs/heads/next"
        && p.now === staging);
      const toStaging = pushes.findIndex((p) => p.ref === "refs/heads/staging"
        && p.now === staging);
      const green = r.events.findIndex((e) => e.kind === "verdict"
        && e.sha === staging && e.green);
      const pushed = r.events.findIndex((e) => touches(e, "staging"));

      assert.notEqual(staging, t.c.S1, "staging takes the rebased commit");
      assert.ok(await isAncestor(t.o, t.c.H, staging), "which holds main");
      assert.ok(toNext >= 0 && toNext < toStaging,
        "that commit was pushed to next first");
      assert.ok(green >= 0 && green < pushed, `${REQUIRED.join(", ")} `
        + "are read green on that commit before staging is pushed");
      for (const v of r.events.filter((e) => e.kind === "verdict")) {
        assert.deepEqual(guards(v.ruleset), guards(F.ruleset),
          "the ruleset is whole while the checks are read");
        assert.equal(v.file, null, "with no saved copy left open");
      }
    };

    it("4a. with the checks green, staging takes that commit", async () => {
      const t = prepare(await ahead());
      const r = await drive(t);

      ok(r);
      await proven(t, r);
    });

    it("4b. with the checks still running, it waits or stops saying how "
      + "to resume, and staging takes the commit once they pass",
    async () => {
      const t = prepare(await ahead());

      t.phase = "pending";
      const r = await drive(t);
      const pending = r.events.find((e) => e.kind === "verdict"
        && e.phase === "pending");

      ok(r);
      assert.ok(pending, "the checks are read while they run");
      assert.equal(pending.staging, t.c.S1,
        "staging has not moved while they run");

      const stopped = r.runs.find((x) => x.run === pending.run);

      assert.ok(stopped.staging !== t.c.S1 ? t.waits > 0
        : stopped.text.includes(COMMAND),
      `it waits, or stops naming ${COMMAND} to resume`);
      await proven(t, r);
    });

    it("4c. with a required check failed, it stops with staging untouched "
      + "and the ruleset restored", async () => {
      for (const failing of FAILED) {
        const t = prepare(await ahead());

        Object.assign(t, { phase: "failed", failing });
        const r = await drive(t);

        assert.ok(r.events.some((e) => e.kind === "verdict"),
          `${failing}: the checks of the rebased next are read`);
        assert.ok(r.error, `${failing}: it stops`);
        assert.ok(r.error.message.includes(failing),
          `${failing}: naming the failed check`);
        assert.ok(!r.events.some((e) => touches(e, "staging")),
          `${failing}: staging is never pushed`);
        assert.equal(await head(t.o, "staging"), t.c.S1,
          `${failing}: staging is untouched`);
        assert.deepEqual(guards(t.gh.state()), guards(F.ruleset),
          `${failing}: the ruleset is restored`);
        assert.equal(t.saved(), null, `${failing}: no saved copy is left`);
      }
    });
  });

  it("5. Every use is logged", async () => {
    // A dry run and a refusal log nothing.
    await logged();
    ok(await once(prepare(await ahead()), { dryRun: true }));
    assert.deepEqual(await logged(), [], "a dry run logs nothing");
    refused(await once(prepare(await world())));
    assert.deepEqual(await logged(), [], "a refusal logs nothing");

    // Each window is on record: who, and each branch's commits before
    // and after, whole.
    const t = prepare(await ahead());
    const { c } = t;
    const r = await drive(t);
    const lines = await logged();
    const holding = (...shas) => lines.some((l) => shas
      .every((sha) => JSON.stringify(l).includes(sha)));

    ok(r);
    assert.ok(lines.length >= windowsOf(r.events).length,
      "a line for each window at least");
    for (const l of lines) {
      assert.match(String(l.event), /rebase/, "each line's event names it");
      assert.equal(l.by, "cli", "and who acted");
    }

    const staging = await head(t.o, "staging");

    assert.ok(holding(c.N2, staging), "next's move: its old commit and the "
      + "rebased staging it was forced to");
    assert.ok(holding(c.S1, staging), "staging's move: before and after");
    assert.ok(holding(await head(t.o, "next")), "next's last commit");

    // A window whose push failed was still opened: it is on record.
    const f = prepare(await ahead());

    f.failPush = moves;
    assert.ok((await once(f)).error, "the push fails");
    assert.ok((await logged()).length >= 1, "a window whose push failed is "
      + "logged");
  });

  it("6. docs/rollback.md and docs/cloud-lanes.md name the command in "
    + "place of the \"not by hand\" notice", () => {
    const NOTICE = [/Not built: #890/, /until #890 lands/,
      /#890 builds the command/];

    for (const name of ["rollback.md", "cloud-lanes.md"]) {
      const text = readFileSync(join(ROOT, "docs", name), "utf8");

      assert.ok(text.includes(COMMAND), `docs/${name} names ${COMMAND}`);
      for (const notice of NOTICE) {
        assert.doesNotMatch(text, notice, `docs/${name} drops the notice`);
      }
    }

    const lanes = readFileSync(join(ROOT, "docs", "cloud-lanes.md"), "utf8");
    const unbuilt = lanes.split(/^## /m)
      .find((part) => part.startsWith("Not built yet")) ?? "";

    assert.doesNotMatch(unbuilt, /#890|guarded rebase/i,
      "\"Not built yet\" no longer lists the guarded rebase");
  });

  describe("7. It pushes nothing when the rebuild is not clean: a "
    + "conflict, a merge commit in the rebuilt range, or a rebuilt next "
    + "that differs from the old next by more than what main added each "
    + "refuse, with no window opened and every branch where it was", () => {
    // What each refusal names, so it says which of the three it was.
    const WHY = {
      conflict: /conflict/i, merge: /merge commit/i, differs: /differ/i,
    };
    const branchesOf = async (g) => Object.fromEntries(Object
      .entries(await refs(g)).filter(([ref]) => ref.startsWith("refs/heads/")));
    const onBranch = (t) => t.w(["symbolic-ref", "-q", "HEAD"])
      .catch(() => "a detached HEAD");
    const refusesUnclean = async (t, kind) => {
      const branch = await onBranch(t);
      const local = await branchesOf(t.w);
      const before = await found(t);
      const r = await once(t);

      refused(r);
      for (const [name, why] of Object.entries(WHY)) {
        const says = why.test(r.error.message);

        assert.equal(says, name === kind, `${kind}: the refusal ${
          says ? "says" : "does not say"} ${why}`);
      }
      await unchanged(t, r, before, kind);
      assert.ok(!r.events.some(isNarrowing), `${kind}: no window is opened`);
      assert.equal(await onBranch(t), branch,
        `${kind}: the checkout ends on the branch it started on`);
      assert.deepEqual(await branchesOf(t.w), local,
        `${kind}: every local branch is where it was`);
    };
    // `main` one commit ahead with `files`, and `more` to reshape the
    // branches first.
    const aheadWith = (hotfix, more) => world({
      shape: async (s, c, seed) => {
        if (more) await more(s, c, seed);
        await s(["checkout", "-q", "--detach", c.M0]);
        c.H = await commit(s, seed, ...hotfix);
        await s(["push", "-q", "-f", "origin", `${c.H}:refs/heads/main`,
          `${c.S}:refs/heads/staging`, `${c.N}:refs/heads/next`]);
      },
    });
    const asIs = async (s, c) => Object.assign(c, { S: c.S1, N: c.N2 });

    it("7a. a conflict: main's change and next's rewrite one line",
      async () => refusesUnclean(prepare(await aheadWith(CONFLICT, asIs)),
        "conflict"));

    it("7b. a merge commit in the range rebuilt onto main", async () => {
      // `next` holds a side branch merged back in.
      const merged = async (s, c, seed) => {
        await s(["checkout", "-q", "--detach", c.N1]);
        await commit(s, seed, { "s.txt": "side\n" }, "Side work");
        const side = await s(["rev-parse", "HEAD"]);

        await s(["checkout", "-q", "--detach", c.N2]);
        await s(["merge", "-q", "--no-ff", "-m", "Merge side", side]);
        Object.assign(c, { S: c.S1, N: await s(["rev-parse", "HEAD"]) });
      };

      await refusesUnclean(prepare(await aheadWith(PLAIN, merged)), "merge");
    });

    it("7c. a rebuilt next that differs from the old next merged with "
      + "main", async () => {
      // `staging` adds x.txt and takes it out again, and main adds it
      // with the same patch. A replay drops or empties the add and keeps
      // the removal, so it cleanly loses main's x.txt, which the old next
      // merged with main keeps.
      const readded = async (s, c, seed) => {
        await s(["checkout", "-q", "--detach", c.S1]);
        await commit(s, seed, { "x.txt": "ex\n" }, "Add x");
        c.S = await commit(s, seed, { "x.txt": null }, "Take x out");
        await s(["cherry-pick", c.N1, c.N2]);
        c.N = await s(["rev-parse", "HEAD"]);
      };

      await refusesUnclean(prepare(await aheadWith(
        [{ "x.txt": "ex\n" }, "Add x"], readded)), "differs");
    });
  });

  describe("8. Run two moves only what run one built. Run one records, on "
    + "this machine and outside the work tree, the commits it pushed and "
    + "kept. Run two refuses, with nothing pushed and no window opened, "
    + "unless origin's next and both spare branches are exactly those "
    + "commits, and it says which one differs. A second run on a machine "
    + "with no record refuses the same way and says how to start over",
  () => {
    // The branches run two checks, and how a refusal names each.
    const NAMED = {
      "next": /(?<!rebase-staging\/|was-)\bnext\b/,
      "rebase-staging/next": /rebase-staging\/next/,
      "rebase-staging/was-next": /was-next/,
    };
    const runOne = async (t) => {
      const tree = await t.w(["status", "--porcelain", "--ignored"]);
      const one = await once(t);
      const on = await refs(t.o);

      ok(one);
      assert.equal(on["refs/heads/staging"], t.c.S1,
        "run one leaves staging where it was");
      for (const spare of Object.keys(NAMED).slice(1)) {
        assert.ok(on[`refs/heads/${spare}`], `run one keeps ${spare}`);
      }
      assert.equal(await t.w(["status", "--porcelain", "--ignored"]), tree,
        "run one keeps its record outside the work tree");
    };
    const refusesTwo = async (t, label) => {
      const before = await found(t);
      const r = await once(t);

      refused(r);
      await unchanged(t, r, before, label);

      return r;
    };

    Object.entries(NAMED).forEach(([branch, says], i) => {
      it(`8${"abc"[i]}. run two refuses when ${branch} moved on origin, `
        + "naming it", async () => {
        const t = prepare(await ahead());

        await runOne(t);
        await plant(t, branch);
        const r = await refusesTwo(t, branch);

        assert.match(r.error.message, says, `${branch}: the refusal names it`);
      });
    });

    it("8d. run two on a machine with no record refuses, saying how to "
      + "start over", async () => {
      const t = prepare(await ahead());

      await runOne(t);
      // Run two from the other clone, which run one never touched.
      t.deps.git = async (args) => {
        t.gitCalls.push(args);
        if (args[0] === "push") {
          t.events.push({ kind: "push", args, ruleset: t.gh.state() });
        }

        return t.l(args);
      };
      const r = await refusesTwo(t, "no record");

      assert.ok(r.error.message.includes(COMMAND),
        `the refusal says how to start over with ${COMMAND}`);
    });
  });

  describe("9. The rebuild runs no hook. No hook file in the repository, in "
    + "the fetched commits or configured through core.hooksPath executes "
    + "during the rebuild in the scratch worktree", () => {
    const HOOKS = ["post-checkout", "post-commit", "post-rewrite",
      "prepare-commit-msg", "reference-transaction"];
    // Each hook notes its name and where it ran.
    const plantHooks = (dir, marker) => {
      mkdirSync(dir, { recursive: true });
      for (const name of HOOKS) {
        writeFileSync(join(dir, name),
          `#!/bin/sh\necho "${name} $(pwd -P)" >> '${marker}'\n`,
          { mode: 0o755 });
      }
    };
    // `staging` carries .githooks in its content, `next` is rebuilt on
    // it, and main is one commit ahead.
    const hooked = (marker) => world({
      shape: async (s, c, seed) => {
        await s(["checkout", "-q", "--detach", c.S1]);
        plantHooks(join(seed, ".githooks"), marker);
        c.S = await commit(s, seed, {}, "Hooks in staging's content");
        await s(["cherry-pick", c.N1, c.N2]);
        c.N = await s(["rev-parse", "HEAD"]);
        await s(["checkout", "-q", "--detach", c.M0]);
        c.H = await commit(s, seed, ...PLAIN);
        await s(["push", "-q", "-f", "origin", `${c.H}:refs/heads/main`,
          `${c.S}:refs/heads/staging`, `${c.N}:refs/heads/next`]);
      },
    });
    const ran = (marker) => (existsSync(marker)
      ? readFileSync(marker, "utf8").split("\n").filter(Boolean) : []);
    const rebuilt = async (t) => {
      const r = await drive(t);

      ok(r);
      assert.ok(await done(t), "the rebuild ran to the end");
    };

    it("9a. hooks in the commits being rebuilt, with core.hooksPath "
      + "relative as npm install sets it", async () => {
      const marker = join(tmpdir(), `rebase-staging-9a-${process.pid}`);
      const t = prepare(await hooked(marker));

      rmSync(marker, { force: true });
      await t.w(["config", "core.hooksPath", ".githooks"]);
      await rebuilt(t);
      assert.deepEqual(ran(marker), [], "no hook ran");
    });

    it("9b. hooks configured through an absolute core.hooksPath",
      async () => {
        const marker = join(tmpdir(), `rebase-staging-9b-${process.pid}`);
        const t = prepare(await hooked(marker));
        const dir = join(t.dir, "hooks");

        rmSync(marker, { force: true });
        plantHooks(dir, marker);
        await t.w(["config", "core.hooksPath", dir]);
        await rebuilt(t);
        assert.deepEqual(ran(marker).filter((line) =>
          !line.endsWith(` ${realpathSync(t.work)}`)), [],
        "no hook ran anywhere but the checkout itself");
      });
  });

  describe("10. A push is on the log before it is sent. Each force-push "
    + "writes a line naming the branch and both commits before the push "
    + "starts and a line with its outcome after, so a push interrupted "
    + "after origin took it still has its line", () => {
    // "On the log" is in the log store, not in this process's buffer: a
    // line still buffered when the process dies is lost (the security
    // review's surviving mutation). So the store is set up as bin/nff
    // has it (AXIOM_TOKEN, AXIOM_DATASET) and fetch answers its ingest,
    // and each force-push of next or staging notes how many lines the
    // store had when it began, with its branch, from and to.
    const watch = (t) => {
      const seen = { shipped: [], pushes: [] };
      const { git } = t.deps;
      const real = globalThis.fetch;
      const env = ["AXIOM_TOKEN", "AXIOM_DATASET"]
        .map((name) => [name, process.env[name]]);

      Object.assign(process.env, AXIOM);
      globalThis.fetch = async (url, init) => {
        if (!String(url).startsWith("https://api.axiom.co/")) {
          return real(url, init);
        }
        seen.shipped.push(...JSON.parse(init.body)
          .map((l) => ({ ...l, ...l.data })));

        return { ok: true, status: 200 };
      };
      seen.restore = () => {
        globalThis.fetch = real;
        for (const [name, value] of env) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      };
      t.deps.git = async (args) => {
        const forced = args[0] === "push" ? pushTargets(args).filter((x) =>
          x.force && !x.delete && ["next", "staging"].includes(x.dst)) : [];

        if (!forced.length) return git(args);

        const cut = seen.shipped.length;
        const from = await Promise.all(forced.map((x) => head(t.o, x.dst)));

        try {
          return await git(args);
        } finally {
          for (const [i, x] of forced.entries()) {
            seen.pushes.push({
              branch: x.dst, from: from[i], to: await head(t.o, x.dst), cut,
            });
          }
        }
      };

      return seen;
    };
    const about = (l, p) => /rebase/.test(String(l.event)) && l.by === "cli"
      && l.beforeId === p.from && l.afterId === p.to;
    const names = (l, branch) => Object.entries(l).some(([key, value]) =>
      key !== "event" && [branch, `refs/heads/${branch}`].includes(value));
    const before = (seen, p) => assert.ok(seen.shipped.slice(0, p.cut)
      .some((l) => about(l, p) && names(l, p.branch)), `${p.branch}: a line `
      + "naming it, beforeId and afterId is in the log store before the "
      + "push starts");

    it("10a. each force-push has its line before and its outcome after",
      async () => {
        const t = prepare(await ahead());
        const seen = watch(t);

        try {
          await logged();
          ok(await drive(t));

          const all = [...seen.shipped, ...await logged()];

          assert.ok(["next", "staging"].every((branch) => seen.pushes
            .some((p) => p.branch === branch)), "next and staging are forced");
          for (const p of seen.pushes) {
            before(seen, p);
            assert.ok(all.slice(p.cut).some((l) => about(l, p)),
              `${p.branch}: a line after gives the push's outcome`);
          }
        } finally {
          seen.restore();
        }
      });

    it("10b. a push that fails after origin took it still has its line",
      async () => {
        const t = prepare(await ahead());
        const seen = watch(t);

        try {
          await logged();
          t.failAfter = (args) => moves(args) && !seen.pushes.length;
          assert.ok((await once(t)).error, "the push reports a failure");

          const [p] = seen.pushes;

          assert.ok(p, "a force-push began");
          assert.notEqual(p.to, p.from, `origin took ${p.branch}`);
          before(seen, p);
        } finally {
          seen.restore();
          await logged();
        }
      });
  });

  describe("11. A stopped rebase can always be undone. bin/nff "
    + "rebase-staging --abort puts next back to the commit run one found "
    + "it at, inside a window, then removes the spare branches and run "
    + "one's record, and logs the push. Commits that landed on next since "
    + "run one are kept on a spare branch that the command names, never "
    + "dropped. It refuses when there is nothing to abort. With --dry-run "
    + "it prints the plan and changes nothing. Every refusal of a second "
    + "run says what to do next: run again, or abort", () => {
    // An abort that went through: next back at the old next inside a
    // window, staging and main where they are, run one's spare branches
    // gone, the ruleset whole, and the push logged from `from`.
    const undone = async (t, r, { from, main = t.c.H }) => {
      const on = await refs(t.o);
      const lines = await logged();
      const [w] = windowsOf(r.events);

      ok(r, "the abort");
      assert.equal(on["refs/heads/next"], t.c.N2,
        "next is back where run one found it");
      assert.equal(on["refs/heads/staging"], t.c.S1, "staging stays");
      assert.equal(on["refs/heads/main"], main, "main stays");
      for (const spare of SPARES) {
        assert.ok(!on[`refs/heads/${spare}`], `${spare} is removed`);
      }
      assert.ok(w, "next is pushed inside a window");
      heldInOrder(r.events, w, 0, "the abort's window");
      assert.ok(forces(r.events.slice(w.start, w.end)
        .find((e) => e.kind === "push"), "next"), "the window forces next");
      assert.deepEqual(guards(t.gh.state()), guards(F.ruleset),
        "ruleset 25361439 is whole after");
      assert.equal(t.saved(), null, "no saved copy is left");
      assert.ok(lines.some((l) => /rebase/.test(String(l.event))
        && l.by === "cli" && l.beforeId === from && l.afterId === t.c.N2),
      "the push is logged, by cli, with beforeId and afterId whole");
      assert.deepEqual(await leftIn(t), t.start, "run one's record is gone");
    };

    it("11a. after run one, it undoes it, and a fresh run starts from the "
      + "beginning", async () => {
      const t = prepare(await ahead());
      const kept = await others(t);
      const rebuilt = await runOne(t);

      await logged();
      await undone(t, await once(t, ABORT), { from: rebuilt });
      assert.deepEqual(await others(t), kept,
        "every other branch and tag is as before run one");
      await refusesAbort(t, "a second abort, with the record gone");
      ok(await once(t), "a fresh run");
      assert.ok(await isAncestor(t.o, t.c.H, await head(t.o, "next")),
        "starts again from the beginning: next is rebuilt on main");
      assert.equal(await head(t.o, "staging"), t.c.S1, "and staging waits");
    });

    it("11b. after a landing on next, it keeps the landed commits on a "
      + "spare branch it names", async () => {
      const t = prepare(await ahead());
      const rebuilt = await runOne(t);
      const landed = await plant(t, "next");

      await logged();
      const r = await once(t, ABORT);

      await undone(t, r, { from: landed });
      assert.equal(await head(t.o, LANDED), landed, `${LANDED} holds them`);
      assert.ok(r.text.includes(LANDED), `the output names ${LANDED}`);
      assert.ok(r.text.includes(landed.slice(0, 7)),
        "and the commits on it");
      // The base those commits need goes with the record, so the command
      // that brings them back names it, or names every commit.
      assert.ok(r.text.split("\n").some((line) =>
        /git (?:rebase|cherry-pick)\b/.test(line)
          && (line.includes(rebuilt.slice(0, 7))
            || line.includes(landed.slice(0, 7)))),
      "and a git command that brings them back onto next, naming their "
        + "base or each commit");
    });

    it("11h. an abort while a branch named rebase-staging/landed is on "
      + "origin overwrites nothing and fails nothing halfway", async () => {
      const t = prepare(await ahead());

      // The first abort leaves the landed commit there.
      await runOne(t);
      const first = await plant(t, "next");

      ok(await once(t, ABORT), "the first abort");
      assert.equal(await head(t.o, LANDED), first);

      // A fresh run one, a second landing and a second abort.
      await runOne(t);
      const second = await plant(t, "next");
      const before = await found(t);
      const r = await once(t, ABORT);

      assert.equal(await head(t.o, LANDED), first,
        `${LANDED} is not overwritten`);
      if (r.error) {
        refused(r);
        assert.ok(r.error.message.includes(LANDED), `it names ${LANDED}`);
        await unchanged(t, r, before, "a refused abort");

        return;
      }
      assert.equal(await head(t.o, "next"), t.c.N2, "or the abort is whole");
      assert.ok(Object.entries(await refs(t.o)).some(([ref, sha]) =>
        sha === second && ref !== "refs/heads/next"
        && r.text.includes(ref.replace("refs/heads/", ""))),
      "keeping the second landing on a branch it names");
      assert.deepEqual(guards(t.gh.state()), guards(F.ruleset));
    });

    it("11c. after main moved again, it undoes run one", async () => {
      const t = prepare(await ahead());
      const rebuilt = await runOne(t);
      const main = await plant(t, "main");

      await logged();
      await undone(t, await once(t, ABORT), { from: rebuilt, main });
    });

    it("11d. it refuses when there is nothing to abort", async () => {
      // Nothing has run, and then a run one it can abort.
      const t = prepare(await ahead());

      await refusesAbort(t, "before any run");
      await runOne(t);
      ok(await once(t, ABORT), "an abort after run one goes through");

      // A rebase that finished.
      const f = prepare(await ahead());

      ok(await drive(f), "the rebase");
      assert.ok(await done(f));
      await refusesAbort(f, "after the rebase finished");
    });

    it("11e. it refuses with no record on this machine, and when next is "
      + "not run one's commit or built on it", async () => {
      const t = prepare(await ahead());
      const { git } = t.deps;

      await runOne(t);
      t.deps.git = async (args) => {
        t.gitCalls.push(args);

        return t.l(args);
      };
      const r = await refusesAbort(t, "no record");

      assert.match(r.error.message, /record/i, "it says there is no record");
      t.deps.git = git;

      // A next put somewhere run one did not build.
      const s = prepare(await ahead());

      await runOne(s);
      await s.l(["fetch", "-q", "origin"]);
      await s.l(["push", "-q", "-f", "origin", "origin/main:refs/heads/next"]);
      await refusesAbort(s, "a foreign next");
    });

    it("11f. --dry-run prints the plan and changes nothing", async () => {
      const t = prepare(await ahead());
      const rebuilt = await runOne(t);
      const before = await found(t);

      await logged();
      const dry = await once(t, { ...ABORT, dryRun: true });

      ok(dry, "the dry run");
      await unchanged(t, dry, before, "the dry run");
      assert.deepEqual(await logged(), [], "it logs nothing");
      for (const word of ["next", "25361439", t.c.N2.slice(0, 7), ...SPARES]) {
        assert.ok(dry.text.includes(word), `the plan names ${word}`);
      }
      await undone(t, await once(t, ABORT), { from: rebuilt });
    });

    it("11g. each refusal of a second run says to run again or to abort",
      async () => {
        const second = async (label, change, what) => {
          const t = prepare(await ahead());

          await runOne(t);
          await change(t);
          const r = await once(t);

          refused(r);
          assert.match(r.error.message, what, `${label}: says ${what}`);
        };
        const AGAIN = /\bagain\b/i;
        const ABORTS = /--abort/;

        await second("checks still running", (t) => {
          t.phase = "pending";
        }, AGAIN);
        await second("a failed check", (t) => {
          t.phase = "failed";
        }, ABORTS);
        await second("a landing on next", (t) => plant(t, "next"), ABORTS);
        await second("main moved again", (t) => plant(t, "main"), ABORTS);
        await second("a spare branch moved",
          (t) => plant(t, "rebase-staging/next"), ABORTS);
      });
  });

  describe("12. A second run that origin took is finished, never undone. "
    + "When run two's push reached origin, whether or not it reported "
    + "success, --abort refuses with nothing pushed, and a plain run "
    + "recognizes the state, finishes whatever was left (moving next on, "
    + "removing the spare branches and the record) and says the rebase is "
    + "done. --abort refuses whenever origin's staging is not where the "
    + "record has it. Run one refuses to start while a record exists, and "
    + "never overwrites one", () => {
    const spareBranches = (on) => Object.keys(on)
      .filter((ref) => ref.startsWith("refs/heads/rebase-staging/"));
    const whole = (t, label) => {
      assert.deepEqual(guards(t.gh.state()), guards(F.ruleset),
        `${label}: ruleset 25361439 is whole`);
      assert.equal(t.saved(), null, `${label}: no saved copy is left`);
    };
    // The rebase finished: main in staging, staging in a next past it
    // holding every commit of the old next, no spare branch, no record.
    const finished = async (t, label) => {
      const on = await refs(t.o);
      const [main, staging, next] = ["main", "staging", "next"]
        .map((name) => on[`refs/heads/${name}`]);
      const log = await subjects(t, `${main}..${next}`);

      assert.ok(await isAncestor(t.o, main, staging),
        `${label}: main is in staging`);
      assert.ok(staging !== next && await isAncestor(t.o, staging, next),
        `${label}: staging is in next`);
      for (const subject of ["Add c", "Change b", "Reword two"]) {
        assert.ok(log.includes(subject), `${label}: next holds ${subject}`);
      }
      assert.deepEqual(spareBranches(on), [], `${label}: no spare branch`);
      assert.deepEqual(await leftIn(t), t.start, `${label}: no record`);
      whole(t, label);
    };
    // From run two's push of staging on, every update origin took of
    // next or staging is a fast-forward: nothing is forced backward. That
    // push is the first to move staging off its old commit; world()'s
    // seed push of staging, and run one's force of next, come before it.
    // `after` skips a test's own set-up pushes.
    const forwardOnly = async (t, label, after = 0) => {
      const pushes = t.pushes();
      const moved = pushes.findIndex((p) => p.ref === "refs/heads/staging"
        && p.old === t.c.S1);

      assert.ok(moved >= 0, `${label}: run two pushed staging`);
      for (const p of pushes.slice(Math.max(moved + 1, after)).filter((x) =>
        /^refs\/heads\/(next|staging)$/.test(x.ref) && x.now !== ZERO)) {
        assert.ok(await isAncestor(t.o, p.old, p.now),
          `${label}: ${p.ref} only moves forward`);
      }
    };
    // Run two stopped once origin took staging: --abort refuses, and one
    // plain run finishes and says so.
    const finishes = async (t, label, after = 0) => {
      await refusesAbort(t, `${label}, then --abort`);

      const plain = await once(t);

      ok(plain, `${label}, then a plain run`);
      assert.match(plain.text, /\bdone\b/i, `${label}: it says it is done`);
      await finished(t, label);
      await forwardOnly(t, label, after);
    };

    it("12f. run two stopped after staging moved and before next moved",
      async () => {
        const t = prepare(await ahead());
        const rebuilt = await runOne(t);
        let seen = 0;

        t.failAfter = () => {
          seen += 1;

          return seen === 1;
        };
        await once(t);
        t.failAfter = () => false;
        assert.equal(await head(t.o, "staging"), rebuilt,
          "origin took staging");
        // Where a run two that pushes staging and next apart would stop.
        await t.l(["fetch", "-q", "origin"]);
        await t.l(["push", "-q", "-f", "origin", `${rebuilt}:refs/heads/next`]);
        await finishes(t, "next not yet moved", t.pushes().length);
      });

    it("12a. each push of run two taken by origin but reported failed",
      async () => {
        const clean = prepare(await ahead());

        await runOne(clean);
        const count = (await once(clean)).gitCalls
          .filter((args) => args[0] === "push").length;

        assert.ok(count > 0, "run two pushes");
        for (let k = 1; k <= count; k += 1) {
          const t = prepare(await ahead());
          let seen = 0;

          await runOne(t);
          t.failAfter = () => {
            seen += 1;

            return seen === k;
          };
          const two = await once(t);

          t.failAfter = () => false;
          if (await head(t.o, "staging") === t.c.S1) continue;
          if (two.error) await finishes(t, `push ${k} of run two`);
          else await finished(t, `push ${k} of run two`);
        }
      });

    it("12b. run two's restore of the ruleset fails after its push",
      async () => {
        const t = prepare(await ahead());

        await runOne(t);
        t.gh.failRestore = true;
        assert.ok((await once(t)).error, "run two reports the failure");
        t.gh.failRestore = false;
        assert.notEqual(await head(t.o, "staging"), t.c.S1,
          "origin took staging");
        // Restored by hand, as the refusal says.
        t.gh.set(F.ruleset);
        rmSync(t.leftover, { force: true });
        await finishes(t, "a failed restore");
      });

    it("12c. --abort refuses when origin's staging is not where the record "
      + "has it", async () => {
      const t = prepare(await ahead());

      await runOne(t);
      await plant(t, "staging");
      await refusesAbort(t, "staging moved");
    });

    it("12d. a run one in a second worktree, started at the same time, "
      + "refuses and leaves the record as it is", async () => {
      const t = prepare(await ahead());
      const dir = join(t.dir, "second");

      await t.w(["worktree", "add", "-q", "--detach", dir, "origin/main"]);
      t.start = await leftIn(t);

      // The second run one waits at its check of the working tree while
      // the first runs whole.
      const g2 = gitIn(dir);
      let release;
      let paused;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const pausing = new Promise((resolve) => {
        paused = resolve;
      });
      const deps = {
        ...t.deps,
        git: async (args) => {
          t.gitCalls.push(args);
          if (args[0] === "status" && paused) {
            paused();
            paused = undefined;
            await gate;
          }

          return g2(args);
        },
      };
      const late = once(t, { deps });

      await Promise.race([pausing, delay(10000, undefined, { ref: false })]);
      const first = await once(t);

      release();
      const second = await late;

      assert.equal([first, second].filter((r) => !r.error).length, 1,
        "one run one goes through and the other refuses");
      ok(await drive(t), "the rebase goes on from the record");
      await finished(t, "two run ones");
    });

    it("12e. after an abort origin took but reported failed, a second "
      + "--abort or a plain run leaves next consistent", async () => {
      for (const [label, options] of [["a second --abort", ABORT],
        ["a plain run", {}]]) {
        const t = prepare(await ahead());
        let seen = 0;

        await runOne(t);
        t.failAfter = () => {
          seen += 1;

          return seen === 1;
        };
        assert.ok((await once(t, ABORT)).error, `${label}: the abort fails`);
        t.failAfter = () => false;
        await once(t, options);

        const on = await refs(t.o);
        const [main, staging, next] = ["main", "staging", "next"]
          .map((name) => on[`refs/heads/${name}`]);
        const back = next === t.c.N2 && staging === t.c.S1;
        const done = staging !== next && await isAncestor(t.o, main, staging)
          && await isAncestor(t.o, staging, next);

        assert.ok(back || done, `${label}: next and staging are undone or `
          + "rebased, never diverged");
        assert.deepEqual(spareBranches(on), [], `${label}: no spare branch`);
        assert.deepEqual(await leftIn(t), t.start, `${label}: no record`);
        whole(t, label);
      }
    });
  });
});
