// What the window timeout tests share: NFF_WINDOW_TIMEOUT_MS set for
// one test, calls that hang, and a run given up on by the test. Moved
// here from test/window-timeout.test.mjs unchanged (2026-12-15, #1056).
// How a test runs, never what it expects.

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { RULESET_PATH } from "./hotfix-world.mjs";
import { moves } from "./rebase-staging-world.mjs";

export const TIMEOUT_MS = 200;
const VAR = "NFF_WINDOW_TIMEOUT_MS";
const GUARD = 3000;
const HUNG = Symbol("hung");

export const never = () => new Promise(() => {});

// NFF_WINDOW_TIMEOUT_MS set to `value` until test context `c` ends.
export const timeoutFor = (c, value = String(TIMEOUT_MS)) => {
  const was = process.env[VAR];

  process.env[VAR] = value;
  c.after(() => {
    if (was === undefined) {
      delete process.env[VAR];
    } else {
      process.env[VAR] = was;
    }
  });
};

// The narrowing write: the PUT that leaves the ruleset on main alone.
export const narrows = (options = {}) => options.method === "PUT"
  && JSON.stringify(options.body?.conditions?.ref_name?.include)
    === JSON.stringify(["refs/heads/main"]);

// The world's seam with each gh call `when(path, options, n)` holds for
// hanging, `n` counting the reads of the ruleset so far. -> the world.
export const apiHangs = (t, when) => {
  const { api } = t.deps;
  let reads = 0;

  t.deps.api = (path, options = {}) => {
    if (RULESET_PATH.test(path) && (options.method ?? "GET") === "GET") {
      reads += 1;
    }

    return when(path, options, reads) ? never() : api(path, options);
  };

  return t;
};

// The world's seam with a push of next or staging that hangs.
export const pushHangs = (t) => {
  const { git } = t.deps;

  t.deps.git = (args) => (moves(args) ? never() : git(args));

  return t;
};

// The world's seam with the narrowing gh call hanging.
export const narrowingHangs = (t) => apiHangs(t,
  (path, options) => narrows(options));

// One command, given up on by the test after GUARD. -> its result.
export const within = async (label, command) => {
  const r = await Promise.race([command(),
    delay(GUARD, HUNG, { ref: false })]);

  assert.notEqual(r, HUNG, `${label}: still waiting ${GUARD} ms after `
    + `the call hung, with a timeout of ${TIMEOUT_MS} ms`);

  return r;
};
