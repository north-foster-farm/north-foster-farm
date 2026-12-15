// The criteria tests of #1049's rebase-staging items (Release tools:
// check gate by app and latest run, hotfix's spare branch, window
// timeouts), written from its criteria before any implementation
// (2026-12-15). One test per criterion, numbered as #1049 numbers them,
// 4 to 8. The implementer may change how a test runs, never what it
// expects (~/.claude/CLAUDE.md, "Tests and implementation come from
// different agents"). The harness is test/hotfix-world.mjs, with
// test/rebase-staging-world.mjs.
//
// The record is run one's, found by bin/rebase-staging/common.mjs's
// recordPath. Two runs "at once" run in two worktrees of one checkout,
// so they share the git common directory: one is paused at a chosen
// call through the seam while the other runs.

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";

import { readRecord, recordPath } from "../bin/rebase-staging/common.mjs";
import {
  PLAIN, head, land, ok, refs, refused,
} from "./hotfix-world.mjs";
import {
  addTo, go, mainMoved, moves, secondTree,
} from "./rebase-staging-world.mjs";

const LANDED = "rebase-staging/landed";
const KEPT_NEXT = "rebase-staging/next";

// The world's seam, but `then()` is awaited once, before the first
// call the run makes through it once `when()` holds.
const pausedAt = (t, when, then) => {
  let fired = false;
  const gate = async () => {
    if (!fired && when()) {
      fired = true;
      await then();
    }
  };

  return {
    ...t.deps,
    git: async (args) => {
      await gate();

      return t.deps.git(args);
    },
    api: async (path, options) => {
      await gate();

      return t.deps.api(path, options);
    },
    fired: () => fired,
  };
};

// A run of the command in a second worktree of the world's checkout.
const otherTree = async (t) => {
  const git = await secondTree(t);

  return (flags = {}) => go(t, flags, { deps: { ...t.deps, git } });
};

// What a file is on disk: its inode, times and bytes.
const stamp = (file) => {
  const s = statSync(file, { bigint: true });

  return {
    ino: s.ino, mtime: s.mtimeNs, ctime: s.ctimeNs,
    text: readFileSync(file, "utf8"),
  };
};

// Run one, then run two, which origin took, then its record put back,
// as a run two that died before removing it leaves things.
const finishedButRecorded = async (t, file) => {
  ok(await go(t), "run one");

  const record = readFileSync(file, "utf8");

  ok(await go(t), "run two");
  writeFileSync(file, record);

  return JSON.parse(record);
};

describe("rebase-staging's record (#1049)", () => {
  it("4. rebase-staging never deletes a record another run may still be "
    + "using. A run in a second worktree, started between another run "
    + "linking its record and taking the window's saved copy, leaves "
    + "that record alone, and the first run finishes with its record "
    + "intact", async () => {
    const t = await mainMoved(PLAIN);
    const file = await recordPath(t.w);
    const other = await otherTree(t);
    let linked;
    const deps = pausedAt(t, () => existsSync(file), async () => {
      linked = readFileSync(file, "utf8");
      assert.equal(t.saved(), null, "the saved copy is not yet taken");
      await other();
      assert.ok(existsSync(file), "the other run leaves the record");
      assert.equal(readFileSync(file, "utf8"), linked,
        "the other run leaves the record as it was");
    });
    const first = await go(t, {}, { deps });

    assert.ok(deps.fired(), "the other run ran between the two");
    ok(first, "the first run");
    assert.ok(existsSync(file), "the first run ends with its record");
    assert.equal(readFileSync(file, "utf8"), linked, "intact");
    assert.equal(readRecord(file).rebuiltStaging, await head(t.o, "next"),
      "and it is the record of what origin holds");
  });

  it("5. The finishing run checks its record before it pushes. When the "
    + "record's rebuilt next does not descend from its rebuilt staging, "
    + "the finishing run refuses with nothing pushed", async () => {
    const t = await mainMoved(PLAIN);
    const file = await recordPath(t.w);

    ok(await go(t), "run one");

    const record = readRecord(file);

    // Run two reached origin with staging only, and the record and the
    // spare branch both hold a next that is not built on the rebuilt
    // staging: the old next.
    await t.o(["update-ref", "refs/heads/staging", record.rebuiltStaging]);
    await t.o(["update-ref", `refs/heads/${KEPT_NEXT}`, t.c.N2]);
    writeFileSync(file, JSON.stringify({ ...record, rebuiltNext: t.c.N2 }));

    const before = await refs(t.o);
    const r = await go(t);

    refused(r);
    assert.ok(!t.pushes().some((p) => p.ref === "refs/heads/next"
      && p.now === t.c.N2), "next is never pushed to that commit");
    assert.deepEqual(await refs(t.o), before, "nothing is pushed");
  });

  it("6. A landing kept by an abort is never left without its way back. "
    + "When an abort that kept rebase-staging/landed reached origin but "
    + "reported failure, the next run prints the commands that bring the "
    + "landing back, base commit included, before it deletes the record",
  async () => {
    const t = await mainMoved(PLAIN);
    const file = await recordPath(t.w);

    ok(await go(t), "run one");

    const base = readRecord(file).rebuiltStaging;

    await land(t, { "l.txt": "landed\n" }, "Landed after run one",
      { to: ["next"] });
    t.failAfter = moves;

    const abort = await go(t, { abort: true });

    t.failAfter = () => false;
    assert.ok(abort.error, "the abort reports failure");
    assert.ok(await head(t.o, LANDED), "after it reached origin");

    const kept = [];
    const r = await go(t, {}, {
      seen: (line) => kept.push({ line, record: existsSync(file) }),
    });
    const before = kept.filter((x) => x.record).map((x) => x.line)
      .join("\n");

    assert.ok(!existsSync(file), "the record is deleted");
    for (const [what, words] of [
      ["the landed branch", `origin/${LANDED}`],
      ["the rebase", "rebase --onto"],
      ["the base commit", base.slice(0, 12)],
    ]) {
      assert.ok(r.text.includes(words), `it prints ${what}`);
      assert.ok(before.includes(words),
        `it prints ${what} before the record goes`);
    }
  });

  it("7. A finished rebase's leftover record is cleared, not a dead end. "
    + "When a run two finished but died before removing its record, and "
    + "staging was then promoted in the ordinary way, a plain run "
    + "recognizes that origin descends from the rebuilt commits, removes "
    + "the record and says so, and a new rebase can then start",
  async () => {
    const t = await mainMoved(PLAIN);
    const file = await recordPath(t.w);
    const record = await finishedButRecorded(t, file);

    await land(t, { "p.txt": "promoted\n" }, "Promoted after the rebase",
      { to: ["next", "staging"] });

    const cleared = await go(t);

    assert.ok(!existsSync(file), "the record is removed");
    assert.match(cleared.text, /record/i, "it names the record");
    assert.match(cleared.text, /\b(removed|deleted|cleared|gone)\b/i,
      "and says it is removed");

    await addTo(t, "main", "z.txt");

    const fresh = await go(t);

    ok(fresh, "a new rebase starts");
    assert.ok(existsSync(file), "with a record of its own");
    assert.notEqual(readRecord(file).rebuiltStaging, record.rebuiltStaging);
    assert.equal(readRecord(file).rebuiltStaging, await head(t.o, "next"));
  });

  it("8. The record is linked into place, never copied. Two first runs at "
    + "once cannot both end with a record: a test fails if the record is "
    + "written by copy or overwrite", async () => {
    const t = await mainMoved(PLAIN);
    const file = await recordPath(t.w);
    const second = await secondTree(t);
    let seen;
    // Each call either run makes notes the record as it first finds it
    // in place.
    const noting = (call) => (...args) => {
      if (!seen && existsSync(file)) seen = stamp(file);

      return call(...args);
    };
    // Both runs reach the check of the rebuild, past every read of the
    // record, before either goes on: run A waits there while run B runs
    // in the second worktree up to there, then both go on.
    let release;
    const arrived = new Promise((resolve) => {
      release = resolve;
    });
    const atCheck = (args) => args.includes("merge-tree");
    const b = { git: noting(async (args) => {
      if (atCheck(args)) release();

      return second(args);
    }) };
    const a = { git: noting(async (args) => {
      if (atCheck(args) && !b.run) {
        b.run = go(t, {}, { deps: { ...t.deps, git: b.git,
          api: noting(t.deps.api) } });
        await arrived;
      }

      return t.deps.git(args);
    }), api: noting(t.deps.api) };
    const outcomes = [await go(t, {}, { deps: { ...t.deps, ...a } }),
      await b.run];

    assert.ok(outcomes[1], "both runs reached the check of the rebuild");

    const owners = outcomes.filter((r) => !r.error);

    assert.equal(owners.length, 1, "exactly one run ends with a record");
    refused(outcomes.find((r) => r.error));
    assert.ok(existsSync(file), "the record is there");
    assert.ok(seen, "the record was seen once it was in place");
    assert.deepEqual(stamp(file), seen,
      "never written over or replaced once in place");
    assert.equal(readRecord(file).rebuiltStaging, await head(t.o, "next"),
      "and it is the record of what origin holds");
  });
});
