// The criteria test of #1056's refusals item (Release tools: a
// workflow's token can forge the gate, and dead ends after a timeout),
// criterion 7, written from it before any implementation (2026-12-15).
// The implementer may change how a test runs, never what it expects
// (~/.claude/CLAUDE.md, "Tests and implementation come from different
// agents"). The harness is test/hotfix-world.mjs, with
// test/rebase-staging-world.mjs.
//
// "Says what that person does", as this test reads it: after its last
// word that a person is needed, the refusal names a concrete next step,
// a command (bin/nff, git, gh, rm) or docs/rollback.md, never only the
// need. Its prose is the implementer's. "A record held by a dead run
// that cannot be cleared" is read as the record of a finished first
// run once origin's staging moved, which neither the next run nor
// --abort can clear.

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { describe, it } from "node:test";

import { rebuiltPath } from "../bin/hotfix.mjs";
import {
  PLAIN, head, land, ok, refs, refused, run, world,
} from "./hotfix-world.mjs";
import { addTo, go, mainMoved } from "./rebase-staging-world.mjs";

const PERSON = /needs? a person/gi;
const STEP = new RegExp(String.raw`docs/rollback\.md|bin/nff [a-z-]+|\bgit `
  + String.raw`[a-z-]+ |\bgh [a-z]+ |\brm `);

// `r` is refused with nothing moved on origin since `before`, and
// names a next step after its last word that a person is needed.
const gives = async (t, r, before, label) => {
  refused(r);
  assert.deepEqual(await refs(t.o), before, `${label}: nothing is pushed`);

  const text = r.error.message;
  const needs = [...text.matchAll(PERSON)].at(-1);
  const rest = needs ? text.slice(needs.index + needs[0].length) : text;

  assert.match(rest, STEP, `${label}: says what the person does`);
};

// A hotfix after its first finish, the two finishes apart.
const finishedOnce = async () => {
  const t = await world();

  ok(await run(t, "start"));
  await land(t, ...PLAIN);
  ok(await run(t, "finish"));

  return t;
};

describe("refusals that need a person (#1056)", () => {
  it("7. Every refusal that needs a person says what that person does. "
    + "The refusals for a record held by a dead run that cannot be "
    + "cleared, for a second hotfix finish on a machine without its "
    + "record, and for a hotfix/rebuilt that moved each give the steps, "
    + "and the last says to save the added commit before putting the "
    + "branch back", async () => {
    // A finished first run's record, origin's staging moved since.
    const t = await mainMoved(PLAIN);

    ok(await go(t), "run one");
    await addTo(t, "staging");

    const before = await refs(t.o);

    await gives(t, await go(t), before, "the next run, staging moved");
    await gives(t, await go(t, { abort: true }), before,
      "--abort, staging moved");

    // A second hotfix finish without its record.
    const u = await finishedOnce();

    rmSync(await rebuiltPath(u.w), { force: true });
    await gives(u, await run(u, "finish"), await refs(u.o),
      "hotfix finish, no record");

    // A hotfix/rebuilt that moved.
    const v = await finishedOnce();
    const added = await addTo(v, "hotfix/rebuilt");
    const r = await run(v, "finish");

    await gives(v, r, await refs(v.o), "hotfix/rebuilt moved");

    const text = r.error.message;
    const save = text.search(/\bsave|git branch |git tag /i);
    const back = text.search(/put[^.]*\bback\b|back at\b/i);

    assert.ok(save >= 0, "says to save the added commit");
    assert.ok(text.slice(save).includes(added.slice(0, 7)),
      "names the added commit where it says to save it");
    assert.ok(back >= 0 && save < back,
      "saves the added commit before putting the branch back");
    assert.equal(await head(v.o, "hotfix/rebuilt"), added,
      "the added commit is still on hotfix/rebuilt");
  });
});
