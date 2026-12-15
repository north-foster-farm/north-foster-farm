// The criteria tests of #1056's window items (Release tools: a
// workflow's token can forge the gate, and dead ends after a timeout),
// criteria 3, 4 and 8, written from them before any implementation
// (2026-12-15). The implementer may change how a test runs, never what
// it expects (~/.claude/CLAUDE.md, "Tests and implementation come from
// different agents"). The harness is test/hotfix-world.mjs, with
// test/window-world.mjs.
//
// A push that "lands after all" is one the seam holds back while the
// window waits on it, then sends once the command has returned, as the
// receiving end of a killed push carries on. "A hung read of the
// ruleset inside the window" is the run's second GET of it: the first
// is the preflight's, before the window opens. A timer holds at most
// 2147483647 ms (2^31 - 1).

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, it } from "node:test";

import { readRecord, recordPath } from "../bin/rebase-staging/common.mjs";
import {
  F, PLAIN, RULESET_PATH, guards, head, ok, refs, refused, run, world,
} from "./hotfix-world.mjs";
import { go, mainMoved, moves } from "./rebase-staging-world.mjs";
import {
  TIMEOUT_MS, apiHangs, narrowingHangs, never, timeoutFor, within,
} from "./window-world.mjs";

const PERSON = /needs? a person/i;
const MAYBE_PUSHED = /may have gone through/i;

// The first run of rebase-staging with its push of next held back: never
// sent, or (with `land`) sent once the run has returned.
// -> { r, record, file, t }.
const heldBack = async (land) => {
  const t = await mainMoved(PLAIN);
  const file = await recordPath(t.w);
  const { git } = t.deps;
  const held = [];

  t.deps.git = (args) => {
    if (!moves(args)) return git(args);
    held.push(args);

    return never();
  };

  // The short timeout holds for this run alone: the runs after it push
  // for real, which can take longer than it under the suite's load.
  process.env.NFF_WINDOW_TIMEOUT_MS = String(TIMEOUT_MS);

  const r = await within("run one", () => go(t));

  delete process.env.NFF_WINDOW_TIMEOUT_MS;

  t.deps.git = git;
  assert.ok(existsSync(file), "the timed-out run keeps its record");

  const record = readRecord(file);

  if (land) {
    for (const args of held) await git(args);
  }

  return { r, record, file, t };
};

// The ruleset as found: never narrowed, no saved copy left.
const neverNarrowed = (t, label) => {
  assert.deepEqual(t.gh.writes(), [], `${label}: nothing narrows`);
  assert.deepEqual(guards(t.gh.state()), guards(F.ruleset),
    `${label}: the ruleset is as found`);
  assert.equal(t.saved(), null, `${label}: no saved copy is left`);
};

// Each command, in a world `hang` makes some call of hang in.
const COMMANDS = [
  ["hotfix start", () => world(), (t) => run(t, "start")],
  ["rebase-staging", () => mainMoved(PLAIN), (t) => go(t)],
];

describe("window timeouts (#1056)", () => {
  it("3. A push that times out keeps the run's record. When the push "
    + "landed after all, the next run recognizes it and carries on from "
    + "there, and when it did not, the next run repeats it. Neither ends "
    + "in \"the branches need a person\"", async (c) => {
    timeoutFor(c);

    const landed = await heldBack(true);
    const { t } = landed;

    assert.ok(landed.r.error, "the timed-out run reports it");
    assert.equal(await head(t.o, "next"), landed.record.rebuiltStaging,
      "the push landed after the run returned");

    const after = await go(t);

    ok(after, "the next run after a push that landed");
    assert.doesNotMatch(after.text, PERSON);
    assert.equal(await head(t.o, "staging"), landed.record.rebuiltStaging,
      "it carries on: staging takes the rebuilt staging");

    const lost = await heldBack(false);
    const u = lost.t;

    assert.equal(await head(u.o, "next"), u.c.N2, "the push never landed");

    const again = await go(u);

    ok(again, "the next run after a push that never landed");
    assert.doesNotMatch(again.text, PERSON);
    assert.notEqual(await head(u.o, "next"), u.c.N2,
      "it repeats the push: next moves to a rebuilt staging");
    assert.ok(existsSync(lost.file), "with a record of that run");
    assert.equal(readRecord(lost.file).rebuiltStaging,
      await head(u.o, "next"));
  });

  it("4. NFF_WINDOW_TIMEOUT_MS above what a timer can hold is refused "
    + "before anything narrows, like any other invalid value",
  async (c) => {
    for (const [value, refuses] of [["2147483648", true],
      ["3000000000", true], ["abc", true], ["2147483647", false]]) {
      timeoutFor(c, value);

      const t = await world();
      const before = await refs(t.o);
      const r = await within(`NFF_WINDOW_TIMEOUT_MS=${value}`,
        () => run(t, "start"));

      if (!refuses) {
        ok(r, `${value} is taken`);
        continue;
      }
      refused(r);
      assert.match(r.error.message, /NFF_WINDOW_TIMEOUT_MS/,
        `${value}: the refusal names the variable`);
      neverNarrowed(t, value);
      assert.ok(!r.gitCalls.some(moves), `${value}: no push of next or `
        + "staging");
      assert.deepEqual(await refs(t.o), before, `${value}: no ref moved`);
    }
  });

  it("8. A hung read of the ruleset inside the window is refused in the "
    + "usual words and says the ruleset was never changed, and a "
    + "narrowing that times out does not say a push may have gone "
    + "through", async (c) => {
    timeoutFor(c);

    for (const [label, make, command] of COMMANDS) {
      const t = apiHangs(await make(), (path, options, reads) => reads === 2
        && RULESET_PATH.test(path)
        && (options.method ?? "GET") === "GET");
      const r = await within(`${label}, read`, () => command(t));

      refused(r);
      assert.match(r.error.message, /timed out/i, `${label}: read timed out`);
      assert.match(r.error.message,
        /never changed|not changed|unchanged|untouched/i,
        `${label}: says the ruleset was never changed`);
      assert.doesNotMatch(r.error.message, MAYBE_PUSHED, label);
      neverNarrowed(t, `${label}, read`);

      const u = narrowingHangs(await make());
      const n = await within(`${label}, narrowing`, () => command(u));

      refused(n);
      assert.match(n.error.message, /timed out/i,
        `${label}: narrowing timed out`);
      assert.doesNotMatch(n.error.message, MAYBE_PUSHED,
        `${label}: a narrowing that timed out pushed nothing`);
    }
  });
});
