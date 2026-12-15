// The criteria test of #1049's third item (Release tools: window
// timeouts), written from its criterion before any implementation
// (2026-12-15). The implementer may change how it runs, never what it
// expects (~/.claude/CLAUDE.md, "Tests and implementation come from
// different agents"). The harness is test/hotfix-world.mjs.
//
// The seam: NFF_WINDOW_TIMEOUT_MS, read when a window opens, is how
// long in milliseconds a `gh` call (deps.api) or a `git push`
// (deps.git) inside the window may take. Here it is 200, so a hung call
// must be given up well inside GUARD. A call hangs by never settling,
// as one stuck on the network does. A run that throws is one bin/nff
// exits non-zero on.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  F, PLAIN, guards, run, world,
} from "./hotfix-world.mjs";
import { go, mainMoved, moves } from "./rebase-staging-world.mjs";

const TIMEOUT_MS = 200;
const GUARD = 3000;
const HUNG = Symbol("hung");
const never = () => new Promise(() => {});

// The narrowing write: the PUT that leaves the ruleset on main alone.
const narrows = (options = {}) => options.method === "PUT"
  && JSON.stringify(options.body?.conditions?.ref_name?.include)
    === JSON.stringify(["refs/heads/main"]);

// The world's seam with a push of next or staging that hangs.
const pushHangs = (t) => {
  const { git } = t.deps;

  t.deps.git = (args) => (moves(args) ? never() : git(args));

  return t;
};

// The world's seam with the narrowing gh call hanging.
const narrowingHangs = (t) => {
  const { api } = t.deps;

  t.deps.api = (path, options) => (narrows(options) ? never()
    : api(path, options));

  return t;
};

// One command, given up on by the test after GUARD. -> its result.
const within = async (label, command) => {
  const r = await Promise.race([command(),
    delay(GUARD, HUNG, { ref: false })]);

  assert.notEqual(r, HUNG, `${label}: still waiting ${GUARD} ms after `
    + `the call hung, with a timeout of ${TIMEOUT_MS} ms`);

  return r;
};

// The command stopped with an error that says the call timed out and
// the ruleset was restored, and the ruleset is restored, its saved copy
// gone.
const timedOut = (t, r, label) => {
  assert.ok(r.error, `${label}: exits non-zero`);
  assert.match(r.error.message, /timed out/i, `${label}: says it timed out`);
  assert.match(r.error.message, /restored/i,
    `${label}: says the ruleset was restored`);
  assert.deepEqual(guards(t.gh.state()), guards(F.ruleset),
    `${label}: the ruleset is restored`);
  assert.equal(t.saved(), null, `${label}: the saved copy is gone`);
};

describe("window timeouts (#1049)", () => {
  it("3. A gh or git push call inside a window times out. When one hangs, "
    + "the command stops waiting, restores the ruleset, exits non-zero, "
    + "and its refusal says the call timed out and that the ruleset was "
    + "restored", async (c) => {
    const was = process.env.NFF_WINDOW_TIMEOUT_MS;

    process.env.NFF_WINDOW_TIMEOUT_MS = String(TIMEOUT_MS);
    c.after(() => {
      if (was === undefined) {
        delete process.env.NFF_WINDOW_TIMEOUT_MS;
      } else {
        process.env.NFF_WINDOW_TIMEOUT_MS = was;
      }
    });

    for (const [label, hang] of [["hotfix start, git push", pushHangs],
      ["hotfix start, gh", narrowingHangs]]) {
      const t = hang(await world());

      timedOut(t, await within(label, () => run(t, "start")), label);
    }

    const label = "rebase-staging, git push";
    const t = pushHangs(await mainMoved(PLAIN));

    timedOut(t, await within(label, () => go(t)), label);
  });
});
