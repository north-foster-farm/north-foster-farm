// The implementer's own tests of #1049's follow-ups (Release tools:
// check gate by app and latest run, hotfix's spare branch, window
// timeouts), for what the criteria tests do not reach: how
// NFF_WINDOW_TIMEOUT_MS is read, that a timed-out call's signal aborts
// (which kills a real git or gh), and hotfix finish on a machine with
// no record of hotfix/rebuilt. Additions only (2026-12-15).

import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { describe, it } from "node:test";

import {
  WINDOW_TIMEOUT_MS, rebuiltPath, window, windowTimeout,
} from "../bin/hotfix.mjs";
import {
  F, PLAIN, guards, land, ok, refs, refused, run, world,
} from "./hotfix-world.mjs";

const VAR = "NFF_WINDOW_TIMEOUT_MS";

// `work()` with NFF_WINDOW_TIMEOUT_MS set to `value`, then put back.
const withTimeout = async (value, work) => {
  const was = process.env[VAR];

  process.env[VAR] = value;
  try {
    return await work();
  } finally {
    if (was === undefined) {
      delete process.env[VAR];
    } else {
      process.env[VAR] = was;
    }
  }
};

describe("NFF_WINDOW_TIMEOUT_MS", () => {
  it("is five minutes when unset or empty", () => {
    assert.equal(WINDOW_TIMEOUT_MS, 300_000);
    assert.equal(windowTimeout({}), WINDOW_TIMEOUT_MS);
    assert.equal(windowTimeout({ [VAR]: "" }), WINDOW_TIMEOUT_MS);
  });

  it("takes a whole number of milliseconds", () => {
    assert.equal(windowTimeout({ [VAR]: "1500" }), 1500);
  });

  it("refuses anything else before the window narrows", () => {
    for (const value of ["0", "-5", "1.5", "soon", "1e400"]) {
      assert.throws(() => windowTimeout({ [VAR]: value }),
        /^Error: Refused: NFF_WINDOW_TIMEOUT_MS is .* Nothing is pushed\.$/,
        value);
    }
  });

  it("refuses a bad value with the ruleset untouched", async () => {
    const t = await world();
    const r = await withTimeout("soon", () => run(t, "start", {
      flags: { yes: true },
    }));

    refused(r);
    assert.deepEqual(t.gh.writes(), [], "no write to the ruleset");
    assert.deepEqual(guards(t.gh.state()), guards(F.ruleset));
  });
});

describe("a call that times out inside the window", () => {
  it("has its signal aborted, which kills a child process", async () => {
    const t = await world();
    const signals = [];
    const deps = {
      ...t.deps,
      out: () => {},
      sleep: async () => {},
      signals: { on: () => {}, off: () => {}, exit: () => {} },
      git: (args, options = {}) => {
        signals.push(options.signal);

        return new Promise(() => {});
      },
    };
    const file = `${t.leftover}.extra`;
    const result = await withTimeout("50", () => window(deps, file,
      (timed) => timed.git(["push", "origin", "x:refs/heads/next"]),
      "hotfix start"));

    assert.match(result.pushError.message, /^git push timed out after 50 ms/);
    assert.equal(result.rulesetError, undefined, "the ruleset is restored");
    assert.equal(signals.length, 1);
    assert.ok(signals[0].aborted, "the hung call's signal aborted");
  });
});

describe("hotfix finish on another machine", () => {
  it("refuses step 2 with no record of hotfix/rebuilt", async () => {
    const t = await world();

    ok(await run(t, "start"));
    await land(t, ...PLAIN);
    ok(await run(t, "finish"));
    rmSync(await rebuiltPath(t.w));

    const before = await refs(t.o);
    const r = await run(t, "finish");

    refused(r);
    assert.match(r.error.message, /no record of the commit the first /);
    assert.deepEqual(r.pushes, [], "pushes nothing");
    assert.deepEqual(await refs(t.o), before, "no ref moved");
  });

  it("deletes its record with the hotfix branches", async () => {
    const t = await world();

    ok(await run(t, "start"));
    await land(t, ...PLAIN);
    ok(await run(t, "finish"));

    const file = await rebuiltPath(t.w);

    assert.ok(existsSync(file), "step 1 keeps it");
    ok(await run(t, "finish"));
    assert.ok(!existsSync(file), "step 2 deletes it");
  });
});
