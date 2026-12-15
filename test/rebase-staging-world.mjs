// What the tests of bin/rebase-staging.mjs share beyond
// test/hotfix-world.mjs: a world where main has moved, one run of the
// command with no real waits, a second worktree of the same checkout,
// and which pushes move next or staging. Moved here from
// test/rebase-staging-extra.test.mjs unchanged, with the rest added for
// the follow-ups of #1049 (2026-12-15). How a test runs, never what it
// expects.

import { join } from "node:path";

import { rebaseStagingCommand } from "../bin/rebase-staging.mjs";
import { commit, gitIn, pushTargets, world } from "./hotfix-world.mjs";

// `main` one commit past where `staging` was cut, by `change`.
export const mainMoved = (change) => world({
  shape: async (s, c, seed) => {
    c.H = await commit(s, seed, ...change);
    await s(["push", "-q", "origin", `${c.H}:refs/heads/main`]);
  },
});

// One run, with no real waits, through `deps` (the world's by default).
// `seen(line)` hears each printed line as it is printed.
// -> { error, text, printed }.
export const go = async (t, flags = {}, { deps = t.deps, seen } = {}) => {
  const printed = [];
  let error;

  try {
    await rebaseStagingCommand([], {
      flags,
      out: (line) => {
        printed.push(String(line));
        seen?.(String(line));
      },
    }, { ...deps, sleep: async () => {} });
  } catch (e) {
    error = e;
  }

  return {
    error, printed, text: [...printed, error?.message ?? ""].join("\n"),
  };
};

// A second worktree of the world's checkout, detached at its HEAD: the
// same git common directory, so the same record and saved copy.
// -> git in it.
export const secondTree = async (t) => {
  const dir = join(t.dir, "second");

  await t.w(["worktree", "add", "-q", "--detach", dir]);

  return gitIn(dir);
};

// Whether git `args` is a push that moves next or staging.
export const moves = (args) => args[0] === "push" && pushTargets(args)
  .some((x) => !x.delete && ["next", "staging"].includes(x.dst));

// Someone with push access adds a commit to `branch` on origin, as a
// fast-forward, from the world's lander clone. -> the commit.
export const addTo = async (t, branch, file = "added.txt") => {
  await t.l(["fetch", "-q", "origin"]);
  await t.l(["checkout", "-q", "--detach", `origin/${branch}`]);

  const sha = await commit(t.l, t.lander, { [file]: `${branch}\n` },
    `Added to ${branch}`);

  await t.l(["push", "-q", "origin", `${sha}:refs/heads/${branch}`]);

  return sha;
};
