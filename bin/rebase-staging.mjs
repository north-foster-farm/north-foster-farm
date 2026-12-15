// `bin/nff rebase-staging [--dry-run] [--abort]` (#890): when `main`
// has moved ahead of `staging` (a hotfix that reached it by another
// road), rebase `staging` onto `main` and `next` onto the rebased
// staging, each force-push inside hotfix's window on ruleset 25361439
// (bin/hotfix.mjs: the same preflight, saved copy, signals and whole
// read-back).
//
// Two runs, as `hotfix finish` takes, since `staging` takes only a
// commit whose required checks (promote's REQUIRED_CHECKS.staging)
// passed on a push to `next`. Run one (rebase-staging/first.mjs)
// rebuilds both branches in a scratch worktree with no hooks, refuses
// a rebuild that is not clean, records the commits in the git common
// directory, and in one window forces `next` to the rebuilt staging,
// keeping the rebuilt and old next on origin as spare branches. Then
// it stops: it never holds a process open on CI. Run two
// (rebase-staging/second.mjs), once those checks are green, moves only
// what the record holds: `staging` to that commit and `next` to the
// rebuilt next in a second window. `--abort` (rebase-staging/abort.mjs)
// undoes run one from its record while `staging` is untouched. A run
// two that origin took is finished by the next run, never undone, and
// a record origin holds nothing of is removed (rebase-staging/
// finish.mjs), as is one whose rebase origin has since built on. A
// record whose run one is still under way is left alone (#1049). A run
// one whose push timed out keeps its record, marked, and the next run
// carries on from that push if it landed, or makes it again (#1056). It
// never pushes `main` and rebases no lane, but names
// the lanes that must rebase. Each push is logged before it is sent
// and after (rebase-staging/push.mjs).

import { printable } from "./e2e/dispatch.mjs";
import {
  dirty, fetchHeads, isAncestor, listed, preflight, realDeps, short,
  windowTimeout,
} from "./hotfix.mjs";
import { shipNow } from "./promote-release.mjs";
import { abortRun } from "./rebase-staging/abort.mjs";
import {
  KEPT, NAME, dropRecord, phaseOf, readRecord, recordPath, refuseInUse,
} from "./rebase-staging/common.mjs";
import {
  clearedRun, finishRun, isDone, leftRun,
} from "./rebase-staging/finish.mjs";
import { firstRun } from "./rebase-staging/first.mjs";
import { secondRun } from "./rebase-staging/second.mjs";

// The only flags it takes, each bare.
const FLAGS = ["dry-run", "abort"];

export const USAGE = `
  bin/nff rebase-staging [--dry-run]  two runs, when main is ahead of
                                      staging. First: rebase staging
                                      onto main and next onto it, then
                                      force-push next to the rebased
                                      staging inside ruleset 25361439's
                                      window. Second, once staging's
                                      required checks are green on next:
                                      force staging to that commit and
                                      next to the rebased next in a
                                      second window, and name the lanes
                                      that must rebase. A second run
                                      origin took but reported failed
                                      is finished by the next run, never
                                      undone. --dry-run prints the plan
                                      and changes nothing
  bin/nff rebase-staging --abort [--dry-run]
                                      undo a first run while staging is
                                      untouched: put next back where it
                                      found it, keep what landed on next
                                      since on rebase-staging/landed,
                                      print the git commands that bring
                                      it back after a fresh run, and
                                      delete the other spare branches`
  .slice(1);

// A signal inside a window exits at once: what was logged ships first.
const REAL = {
  ...realDeps,
  signals: {
    ...realDeps.signals,
    exit: async (code) => {
      await Promise.resolve(shipNow()).catch(() => null);
      realDeps.signals.exit(code);
    },
  },
};

const flagText = ([name, value]) => (value === true ? `--${printable(name)}`
  : `--${printable(name)}=${printable(String(value))}`);

// Any flag but a bare --dry-run or --abort, refused before anything is
// read, so a typo of one never runs for real. bin/nff asks this before
// it routes. -> undefined, or the Error.
export const flagRefusal = (flags = {}) => {
  const wrong = Object.entries(flags)
    .filter(([name, value]) => !FLAGS.includes(name) || value !== true);

  return wrong.length ? new Error(`Refused: ${NAME} takes only --dry-run `
    + `and --abort, bare, not ${wrong.map(flagText).join(", ")}. Nothing `
    + "changed.") : undefined;
};

// What any run but --abort needs first: the three branches and a
// clean working tree.
const ready = async (git, heads) => {
  const gone = ["main", "next", "staging"].filter((name) => !heads[name]);

  if (gone.length) {
    throw new Error(`Refused: origin has no ${listed(gone)}. Nothing changed.`);
  }
  if (await dirty(git)) {
    throw new Error("Refused: the working tree has uncommitted changes. "
      + "Commit or put them aside, then run it again. Nothing changed.");
  }
};

// With no record: run two's refusal while spare branches are on origin,
// else run one, once `main` is ahead of `staging`.
const fresh = async (o, d, heads) => {
  if (Object.values(KEPT).some((name) => heads[name])) {
    return secondRun(o, d, heads);
  }
  if (await isAncestor(d.git, heads.main, heads.staging)) {
    throw new Error(`Refused: staging (${short(heads.staging)}) already `
      + `holds main (${short(heads.main)}), so main is not ahead of staging `
      + "and there is nothing to rebase. Nothing changed.");
  }

  return firstRun(o, d, heads);
};

// Each run goes by the record and where origin stands against it.
const RUNS = {
  none: [leftRun, leftRun], first: [secondRun, abortRun],
  second: [finishRun, abortRun],
};

// A run one whose push timed out and that origin holds nothing of: the
// push never landed, so its record goes and this run makes it again as
// a run one (#1056).
const again = (o, d, heads) => {
  d.out(`${printable(o.record)} records a first run of ${NAME} whose push `
    + "timed out, and origin holds none of it, so this run "
    + `${o.dryRun ? "would delete the record and make" : "deletes the record "
      + "and makes"} that first run again.`);
  if (!o.dryRun) dropRecord(o.record);

  return fresh(o, d, heads);
};

// A record whose run one is under way is left alone, and one whose
// rebase is done is removed (#1049).
const route = async (o, d, heads, abort) => {
  const record = readRecord(o.record);

  if (!record) return abort ? abortRun(o, d, heads) : fresh(o, d, heads);
  refuseInUse(o.record, record);

  const phase = phaseOf(record, heads);

  if (phase === "none" && record.timedOut === true && !abort) {
    return again(o, d, heads);
  }
  if (phase === "first" && await isDone(d.git, heads, record)) {
    return clearedRun(o, d, heads, record);
  }

  return RUNS[phase][abort ? 1 : 0](o, d, heads, record);
};

export const rebaseStagingCommand = async (rest, { flags = {}, out },
  deps = {}) => {
  const refusal = flagRefusal(flags);

  if (refusal) throw refusal;
  if (rest.length) {
    throw new Error(`Refused: ${NAME} takes no arguments. Nothing changed.`);
  }

  // A bad NFF_WINDOW_TIMEOUT_MS is refused before anything changes
  // (#1056).
  windowTimeout();

  const d = { ...REAL, ...deps, out };
  const file = await preflight(d);
  const heads = await fetchHeads(d.git);
  const o = {
    dryRun: flags["dry-run"] === true, file, record: await recordPath(d.git),
  };

  if (flags.abort !== true) await ready(d.git, heads);

  return route(o, d, heads, flags.abort === true);
};
