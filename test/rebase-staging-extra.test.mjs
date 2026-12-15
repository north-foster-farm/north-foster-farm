// The implementer's own tests of bin/rebase-staging.mjs (#890): what
// the criteria tests in test/rebase-staging.test.mjs leave unreached,
// beside them and never in their place. They run on the hotfix
// criteria tests' harness, test/hotfix-world.mjs, unchanged.

import assert from "node:assert/strict";
import {
  existsSync, readFileSync, readdirSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { describe, it } from "node:test";

import { flagRefusal, rebaseStagingCommand } from "../bin/rebase-staging.mjs";
import {
  readRecord, recordPath, writeRecord,
} from "../bin/rebase-staging/common.mjs";
import {
  CHECKS_PATH, CONFLICT, PLAIN, commit, guards, F, head, ok, pushTargets,
  refs, refused, world,
} from "./hotfix-world.mjs";

// `main` one commit past where `staging` was cut, by `change`.
const mainMoved = (change) => world({
  shape: async (s, c, seed) => {
    c.H = await commit(s, seed, ...change);
    await s(["push", "-q", "origin", `${c.H}:refs/heads/main`]);
  },
});

// One run, with no real waits. -> { error, text }.
const go = async (t, flags = {}) => {
  const printed = [];
  let error;

  try {
    await rebaseStagingCommand([], {
      flags, out: (line) => printed.push(String(line)),
    }, { ...t.deps, sleep: async () => {} });
  } catch (e) {
    error = e;
  }

  return { error, text: [...printed, error?.message ?? ""].join("\n") };
};

const pushesMain = (args) => args[0] === "push"
  && pushTargets(args).some((x) => x.dst === "main");

const local = async (t) => ({
  refs: await refs(t.w), branch: await t.w(["symbolic-ref", "HEAD"]),
  worktrees: await t.w(["worktree", "list", "--porcelain"]),
});

describe("bin/rebase-staging.mjs: the implementer's own", () => {
  it("refuses every flag but a bare --dry-run or --abort", () => {
    assert.equal(flagRefusal({}), undefined);
    assert.equal(flagRefusal({ "dry-run": true, abort: true }), undefined);
    for (const flags of [{ "dry-run": "false" }, { yes: true },
      { dryrun: true }, { abort: "yes" }]) {
      assert.match(flagRefusal(flags).message, /^Refused: .*--dry-run/);
    }
  });

  it("takes no arguments", async () => {
    const t = await mainMoved(PLAIN);
    let error;

    try {
      await rebaseStagingCommand(["now"], { flags: {}, out: () => {} },
        t.deps);
    } catch (e) {
      error = e;
    }
    refused({ error });
    assert.match(error.message, /no arguments/);
  });

  it("refuses a conflict, pushing nothing and leaving the checkout as it "
    + "was", async () => {
    const t = await mainMoved(CONFLICT);
    const before = { origin: await refs(t.o), local: await local(t) };
    const r = await go(t);

    refused(r);
    assert.match(r.error.message,
      /conflict: [0-9a-f]{7} Reword two, in a\.txt/);
    assert.deepEqual(await refs(t.o), before.origin, "origin is untouched");
    assert.ok(!t.events.some((e) => e.kind === "send"), "no ruleset write");
    assert.deepEqual(await local(t), before.local,
      "the checkout's branch, refs and worktrees are as they were");
  });

  it("leaves the checkout on its branch, pushes no main, and names the "
    + "lanes in the end", async () => {
    const t = await mainMoved(PLAIN);
    const before = await local(t);
    const one = await go(t);
    const two = await go(t);

    ok(one);
    ok(two);
    assert.match(two.text, /lane\/alpha/);
    assert.doesNotMatch(two.text, /lane\/beta/);
    assert.equal(await t.w(["symbolic-ref", "HEAD"]), before.branch);
    assert.equal(await t.w(["worktree", "list", "--porcelain"]),
      before.worktrees, "the scratch worktree is gone");
    assert.ok(!t.gitCalls.some(pushesMain), "main is never pushed");
    assert.equal(await head(t.o, "main"), t.c.H);
    assert.deepEqual(guards(t.gh.state()), guards(F.ruleset));
  });

  it("between the runs, a dry run plans the second and names the checks "
    + "not yet green", async () => {
    const t = await mainMoved(PLAIN);

    ok(await go(t));
    t.ci = "partial";

    const origin = await refs(t.o);
    const dry = await go(t, { "dry-run": true });

    ok(dry);
    assert.match(dry.text, /second run/);
    assert.match(dry.text, /refuse: codeql not yet green on next/);
    assert.deepEqual(await refs(t.o), origin, "origin is untouched");

    const r = await go(t);

    refused(r);
    assert.match(r.error.message, /codeql has not passed yet/);
    assert.match(r.error.message, /bin\/nff rebase-staging again/);
  });

  it("refuses when only one kept branch is left", async () => {
    const t = await mainMoved(PLAIN);

    ok(await go(t));
    await t.o(["update-ref", "-d", "refs/heads/rebase-staging/was-next"]);

    const r = await go(t);

    refused(r);
    assert.match(r.error.message, /rebase-staging\/was-next is gone/);
  });

  it("says what a required check ended as when it ended without passing",
    async () => {
      const t = await mainMoved(PLAIN);

      ok(await go(t));

      const { api } = t.deps;

      t.deps.api = async (path, options) => {
        const answer = structuredClone(await api(path, options));
        const builds = CHECKS_PATH.test(path) ? answer.check_runs
          .filter((run) => run.name === "build") : [];

        for (const run of builds) run.conclusion = "skipped";

        return answer;
      };

      const r = await go(t);

      refused(r);
      assert.match(r.error.message, /build ended skipped/);
      assert.match(r.error.message, /--abort/);
    });

  it("names spare branches left with no record, and what to do",
    async () => {
      const t = await mainMoved(PLAIN);

      await t.o(["update-ref", "refs/heads/rebase-staging/next", t.c.N2]);

      const r = await go(t);

      refused(r);
      assert.match(r.error.message, /origin has rebase-staging\/next, but/);
      assert.match(r.error.message, /--abort on the machine/);
    });

  it("keeps its record in the git common directory, gone once done",
    async () => {
      const t = await mainMoved(PLAIN);
      const file = await recordPath(t.w);

      ok(await go(t));
      assert.ok(existsSync(file), "run one leaves its record");
      ok(await go(t));
      assert.ok(!existsSync(file), "run two removes it");
    });

  it("deletes a record origin holds nothing of, says so, and starts "
    + "nothing", async () => {
    const t = await mainMoved(PLAIN);
    const file = await recordPath(t.w);
    const origin = await refs(t.o);

    writeFileSync(file, JSON.stringify({
      main: t.c.M0, staging: t.c.S1, next: t.c.N2,
      rebuiltStaging: t.c.H, rebuiltNext: t.c.H,
    }));

    const dry = await go(t, { "dry-run": true });

    ok(dry);
    assert.match(dry.text, /would delete the record/);
    assert.ok(existsSync(file), "a dry run keeps it");

    const r = await go(t);

    ok(r);
    assert.match(r.text, /origin holds nothing of/);
    assert.match(r.text, /The record is deleted/);
    assert.ok(!existsSync(file), "the record is gone");
    assert.deepEqual(await refs(t.o), origin, "nothing is pushed");
    ok(await go(t), "the next run is a run one");
    assert.ok(existsSync(file), "with a record of its own");
  });

  it("refuses a torn record, naming the file and what to do", async () => {
    const t = await mainMoved(PLAIN);
    const file = await recordPath(t.w);
    const origin = await refs(t.o);

    writeFileSync(file, "{\"main\": \"02294ea");
    for (const flags of [{}, { abort: true }]) {
      const r = await go(t, flags);

      refused(r);
      assert.ok(r.error.message.includes(file), "it names the file");
      assert.match(r.error.message, /cannot be read/);
      assert.match(r.error.message, /delete the file/);
    }
    assert.deepEqual(await refs(t.o), origin, "nothing is pushed");
    assert.equal(readFileSync(file, "utf8"), "{\"main\": \"02294ea",
      "the record is left as it was");
  });

  it("writes a record only where none is, leaving no part file",
    async () => {
      const t = await mainMoved(PLAIN);
      const file = await recordPath(t.w);
      const record = {
        main: t.c.H, staging: t.c.S1, next: t.c.N2, rebuiltStaging: t.c.H,
        rebuiltNext: t.c.H,
      };

      writeRecord(file, record);
      assert.throws(() => writeRecord(file, { ...record, next: t.c.H }),
        /already records a first run/);
      assert.deepEqual(readRecord(file), record, "the first is kept");
      assert.deepEqual(readdirSync(dirname(file))
        .filter((name) => name.endsWith(".part")), [], "no part file");
    });

  it("finishes a run two whose staging reached origin but not next",
    async () => {
      const t = await mainMoved(PLAIN);
      const file = await recordPath(t.w);

      ok(await go(t));

      const record = readRecord(file);

      await t.o(["update-ref", "refs/heads/staging", record.rebuiltStaging]);

      const dry = await go(t, { "dry-run": true });

      ok(dry);
      assert.match(dry.text, /reached origin, so this run would finish it/);
      assert.equal(await head(t.o, "next"), record.rebuiltStaging);

      const r = await go(t);

      ok(r);
      assert.match(r.text, /this run finished it/);
      assert.match(r.text, /The rebase is done/);
      assert.equal(await head(t.o, "next"), record.rebuiltNext);
      assert.deepEqual(Object.keys(await refs(t.o))
        .filter((ref) => ref.includes("rebase-staging/")), [], "no spare");
      assert.ok(!existsSync(file), "the record is gone");
      assert.deepEqual(guards(t.gh.state()), guards(F.ruleset));
    });

  it("refuses to finish when a spare branch moved after run two",
    async () => {
      const t = await mainMoved(PLAIN);
      const file = await recordPath(t.w);

      ok(await go(t));

      const record = readRecord(file);

      await t.o(["update-ref", "refs/heads/staging", record.rebuiltStaging]);
      await t.o(["update-ref", "refs/heads/rebase-staging/next", t.c.H]);

      const origin = await refs(t.o);
      const r = await go(t);

      refused(r);
      assert.match(r.error.message, /rebase-staging\/next is [0-9a-f]{7}, not/);
      assert.match(r.error.message, /need a person/);
      assert.deepEqual(await refs(t.o), origin, "nothing is pushed");
      assert.ok(existsSync(file), "the record stays");
    });

  it("refuses a plain run, with --abort ruled out, once staging moved",
    async () => {
      const t = await mainMoved(PLAIN);

      ok(await go(t));
      await t.o(["update-ref", "refs/heads/staging", t.c.H]);

      const r = await go(t);

      refused(r);
      assert.match(r.error.message, /staging is [0-9a-f]{7}, not/);
      assert.match(r.error.message, /--abort cannot undo/);
    });
});
