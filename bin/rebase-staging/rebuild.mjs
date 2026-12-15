// The rebuild of `bin/nff rebase-staging` (#890): `staging` rebased
// onto `main`, and `next` onto the rebased staging, in a scratch
// worktree with a detached HEAD, so no branch of the checkout moves and
// the checkout stays on its own branch. A conflict is never resolved
// here: the rebase is aborted and refused, naming the commit and files.
// No hook runs: every call that touches the scratch worktree turns them
// off, since `core.hooksPath` may be relative (`.githooks`, as npm
// install sets it) and so name hooks in the commits being rebuilt.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { printable } from "../e2e/dispatch.mjs";
import {
  REBASE, REBASE_FLAGS, listed, said, short, stepsIn, tryGit,
} from "../hotfix.mjs";

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

const subject = async (git, sha) =>
  printable(await git(["log", "-1", "--format=%s", sha]));

// The commits to rebase onto `main` (`staging`'s and `next`'s own) may
// hold no merge commit: a rebase would flatten it, so it is refused.
export const refuseMerges = async (git, { main, next }) => {
  const merges = (await git(["rev-list", "--merges", `${main}..${next}`]))
    .split("\n").filter(Boolean);
  const named = [];

  for (const sha of merges) named.push(`${short(sha)} ${await subject(git,
    sha)}`);
  if (named.length) {
    throw new Error("Refused: the commits to rebase onto main hold "
      + `${named.length === 1 ? "a merge commit" : "merge commits"}: ${
        named.join(", ")}. A rebase would flatten them, so this needs a `
      + "person. Nothing changed.");
  }
};

// The tree of `head` merged with `main`, or undefined when the two do
// not merge cleanly.
const mergedTree = async (git, main, head) => (await tryGit(git,
  ["merge-tree", "--write-tree", "--no-messages", main, head]))
  ?.split("\n")[0];

const sameAsMerged = async (git, main, [label, old, rebuilt]) => {
  const want = await mergedTree(git, main, old);
  const got = await git(["rev-parse", `${rebuilt}^{tree}`]);

  if (want === got) return;
  if (!want) {
    throw new Error(`Refused: the old ${label} and main (${short(main)}) `
      + `do not merge cleanly, so the rebased ${label} cannot be checked `
      + "against them. Nothing is pushed.");
  }

  const paths = (await git(["diff-tree", "-r", "--name-only",
    "--no-renames", want, got])).split("\n").filter(Boolean).map(printable);

  throw new Error(`Refused: the rebased ${label} differs from the old `
    + `${label} merged with main (${short(main)}), in ${listed(paths)}: the `
    + "rebase lost or added a change there. Nothing is pushed.");
};

// Each rebuilt branch holds exactly its old self merged with `main`:
// no more and no less than what `main` added.
export const checkRebuilt = async (git, heads, built) => {
  for (const pair of [["staging", heads.staging, built.staging],
    ["next", heads.next, built.next]]) {
    await sameAsMerged(git, heads.main, pair);
  }
};

const conflict = async (at, main, error) => {
  const sha = await tryGit(at, ["rev-parse", "--verify", "-q",
    "REBASE_HEAD"]);
  const files = (await tryGit(at, ["diff", "--name-only",
    "--diff-filter=U"]))?.split("\n").filter(Boolean).map(printable) ?? [];
  const what = sha ? `${short(sha)} ${printable(await tryGit(at,
    ["log", "-1", "--format=%s", sha]) ?? "")}` : "a commit";

  await tryGit(at, ["rebase", "--abort"]);

  return new Error(`Refused: rebasing onto main (${short(main)}) stops on a `
    + `conflict: ${what}, in ${files.join(", ") || "files git has not named"
    }. This command resolves no conflict, so the rebase needs a person. `
    + `${stepsIn("A rebase that stops on a conflict")} Nothing is pushed. `
    + `(${said(error)})`, { cause: error });
};

// A rebase in the scratch worktree (`at`). -> the rebased head.
const replay = async (at, main, args) => {
  try {
    await at([...REBASE, "rebase", ...REBASE_FLAGS, ...args]);
  } catch (error) {
    throw await conflict(at, main, error);
  }

  return at(["rev-parse", "HEAD"]);
};

// -> { staging, next }, the rebased commits. The worktree is gone after,
// whatever happens.
export const rebuild = async (git, { main, staging, next }) => {
  const dir = mkdtempSync(join(tmpdir(), "nff-rebase-staging-"));
  const at = (args) => git(["-C", dir, ...NO_HOOKS, ...args]);

  try {
    await git([...NO_HOOKS, "worktree", "add", "-q", "--detach", dir,
      staging]);

    const rebased = await replay(at, main, [main]);

    await at(["checkout", "-q", "--detach", next]);

    return {
      staging: rebased,
      next: await replay(at, main, ["--onto", rebased, staging]),
    };
  } finally {
    await tryGit(git, [...NO_HOOKS, "worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    await tryGit(git, [...NO_HOOKS, "worktree", "prune"]);
  }
};
