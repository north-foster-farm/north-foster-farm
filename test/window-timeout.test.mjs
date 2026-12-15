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

import {
  F, PLAIN, guards, run, world,
} from "./hotfix-world.mjs";
import { go, mainMoved } from "./rebase-staging-world.mjs";
import {
  narrowingHangs, pushHangs, timeoutFor, within,
} from "./window-world.mjs";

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
    timeoutFor(c);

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
