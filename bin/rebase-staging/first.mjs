// Run one of `bin/nff rebase-staging` (#890): rebuild `staging` and
// `next` on `main`, record the commits on this machine, then force
// `next` to the rebuilt staging in one window, keeping the rebuilt and
// old next on origin. `staging` waits for run two.

import {
  RULESET, fetchHeads, isAncestor, lanesToRebase, listed, raise, short,
  window,
} from "../hotfix.mjs";
import {
  COMMAND, KEPT, NAME, REQUIRED, SPARES, dropRecord, holding, lanesLine,
  markRecord, writeRecord,
} from "./common.mjs";
import { pushing } from "./push.mjs";
import { checkRebuilt, rebuild, refuseMerges } from "./rebuild.mjs";

// `staging` part of `next`, and no merge commit to flatten. A record
// never reaches run one, which writes its own only where none is.
const ready = async (git, heads) => {
  if (!await isAncestor(git, heads.staging, heads.next)) {
    throw new Error(`Refused: staging (${short(heads.staging)}) is not part `
      + `of next (${short(heads.next)}), so the two cannot be rebased as one `
      + "line. Nothing changed.");
  }
  await refuseMerges(git, heads);
};

const firstPlan = ({ main, next, staging }, counts, lanes) => [
  `rebase staging (${short(staging)}), its ${counts[0]} commit(s) main `
    + `lacks, onto main (${short(main)})`,
  `rebase next (${short(next)}), its ${counts[1]} commit(s) past staging, `
    + "onto the rebased staging",
  "refuse, pushing nothing, on a conflict, a merge commit, or a rebased "
    + "branch that differs from its old self merged with main",
  `narrow ruleset ${RULESET} to main, force-push next to the rebased `
    + `staging, keep the rebased next as ${KEPT.next} and the old next as `
    + `${KEPT.was}, restore the ruleset and read it back`,
  `stop, leaving staging at ${short(staging)} until ${listed(REQUIRED)} `
    + "pass on next",
  "then, run again: force staging to that commit and next to the rebased "
    + `next in a second window, and delete ${SPARES}`,
  `lanes that must rebase after that: ${lanesLine(lanes)}`,
];

const planFirst = async ({ git, out }, heads, lanes) => {
  const count = (from, to) => git(["rev-list", "--count", `${from}..${to}`]);
  const counts = [await count(heads.main, heads.staging),
    await count(heads.staging, heads.next)];

  out(`--dry-run: nothing is changed. ${NAME} would:`);
  for (const line of firstPlan(heads, counts, lanes)) out(`  ${line}`);
};

// Whether origin took any of window 1's push, as far as a fetch shows.
const tookAny = async (git, heads) => {
  try {
    const now = await fetchHeads(git);

    return now.next !== heads.next || Object.values(KEPT).some((n) => now[n]);
  } catch {
    return true;
  }
};

// Whether a failed push may still reach origin: one that timed out
// once it began, since the far end of a killed push can carry on
// (#1056).
const mayLand = (error) => Boolean(error?.timedOut && !error.beforePush);

// The record goes before the push, so --abort can undo a push cut off
// after origin took it, and goes again when origin took none of it,
// unless the push timed out: then it stays, marked, and the next run
// carries on if the push landed after all, or makes it again (#1056).
// It is never written over by another run: a record already there
// refuses this run. It names this run as its owner, so no other run
// deletes it while this one is under way (#1049).
const pushFirst = (o, deps, heads, built) => holding(async (owner) => {
  const record = {
    main: heads.main, staging: heads.staging, next: heads.next,
    rebuiltStaging: built.staging, rebuiltNext: built.next, owner,
  };

  writeRecord(o.record, record);

  let result;

  try {
    result = await window(deps, o.file, pushing(deps, [
      { ref: "next", was: heads.next, to: built.staging },
      { ref: KEPT.next, was: "", to: built.next },
      { ref: KEPT.was, was: "", to: heads.next },
    ]), NAME);
  } catch (error) {
    dropRecord(o.record);
    throw error;
  }
  if (mayLand(result.pushError)) {
    markRecord(o.record, { ...record, timedOut: true });
  } else if (result.pushError && !await tookAny(deps.git, heads)) {
    dropRecord(o.record);
  }
  raise(result, COMMAND);
});

const reportFirst = (out, { main, next, staging }, built, lanes) => {
  for (const line of [
    `next is now ${short(built.staging)}, staging rebased onto main `
      + `(${short(main)}), pushed while ruleset ${RULESET} was narrowed to `
      + "main and restored after.",
    `The rebased next waits as ${KEPT.next} (${short(built.next)}) and `
      + `the old next is kept as ${KEPT.was} (${short(next)}).`,
    `staging stays at ${short(staging)}: once ${listed(REQUIRED)} pass on `
      + `next (${short(built.staging)}), run ${COMMAND} again. Land nothing `
      + `on next until then. To undo this run: ${COMMAND} --abort.`,
    `Lanes that must rebase after that run: ${lanesLine(lanes)}.`,
  ]) out(line);
};

export const firstRun = async (o, deps, heads) => {
  const { git } = deps;

  await ready(git, heads);

  const lanes = await lanesToRebase(git, heads, heads.next, heads.main);

  if (o.dryRun) return planFirst(deps, heads, lanes);

  const built = await rebuild(git, heads);

  await checkRebuilt(git, heads, built);
  await pushFirst(o, deps, heads, built);

  return reportFirst(deps.out, heads, built, lanes);
};
