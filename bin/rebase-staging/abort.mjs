// `bin/nff rebase-staging --abort` (#890): undo a run one that cannot
// go on (a check that failed, a landing on `next`, `main` moving
// again). It trusts run one's record, never origin's spare branches,
// and only while origin's `staging` is where the record has it: a run
// two that origin took is finished, never undone. Inside a window it
// puts `next` back at the commit run one found it at, keeps any
// commits that landed on `next` since on a spare branch it names,
// deletes the other spare branches and then the record.

import { printable } from "../e2e/dispatch.mjs";
import {
  RULESET, isAncestor, raise, short, stepsIn, window,
} from "../hotfix.mjs";
import {
  COMMAND, KEPT, LANDED, LOST, NAME, SPARES, STAGING_MOVED, dropRecord,
  refuseUnsound,
} from "./common.mjs";
import { pushing } from "./push.mjs";

const noRecord = (file, heads) => {
  const left = Object.values(KEPT).filter((name) => heads[name]);

  return new Error("Refused: there is nothing to abort: this machine has "
    + `no record of a first run of ${NAME} (${printable(file)}).${
      left.length ? ` Origin still has ${left.join(" and ")}: run ${COMMAND} `
        + "--abort on the machine that ran the first run, or, with no such "
        + "machine, the branches need a person, who writes the record again "
        + `from origin's branches. ${stepsIn(LOST)}` : ""} Nothing changed.`);
};

// Refused once origin's staging is not where the record has it.
const untouched = (heads, record) => {
  if (heads.staging === record.rebuiltStaging) {
    throw new Error(`Refused: staging is ${short(record.rebuiltStaging)}, `
      + "the commit the first run pushed to next, so the second run reached "
      + "origin. A second run origin took is finished, never undone: run "
      + `${COMMAND} to finish it. Nothing changed.`);
  }
  if (heads.staging !== record.staging) {
    throw new Error(`Refused: origin's staging is ${heads.staging
      ? short(heads.staging) : "gone"}, not ${short(record.staging)}, where `
      + "the first run's record has it. --abort puts next back only while "
      + "staging is untouched, so the branches need a person, who saves "
      + `what moved staging and puts staging back. ${stepsIn(STAGING_MOVED)} `
      + "Nothing changed.");
  }
};

// What landed on `next` since run one: undefined when `next` is still
// the commit run one pushed. Any other `next` is refused, and so is a
// landing that would overwrite the one an earlier abort kept.
const landedOn = async (git, heads, record) => {
  const { next } = heads;

  if (next === record.rebuiltStaging) return undefined;
  if (!next || !await isAncestor(git, record.rebuiltStaging, next)) {
    throw new Error(`Refused: origin's next (${next ? short(next) : "gone"}) `
      + "is neither the commit the first run pushed "
      + `(${short(record.rebuiltStaging)}) nor built on it, so --abort `
      + "cannot tell what to keep. Check origin. Nothing changed.");
  }
  if (heads[LANDED]) {
    throw new Error(`Refused: ${LANDED} is already on origin `
      + `(${short(heads[LANDED])}), kept by an earlier --abort, and this `
      + `abort would keep what landed on next since (${short(next)}) there. `
      + `Bring ${LANDED}'s commits back onto next or keep them on another `
      + `branch, delete ${LANDED}, then run ${COMMAND} --abort again. `
      + "Nothing changed.");
  }

  return next;
};

const updatesOf = (heads, record, landed) => [
  { ref: "next", was: heads.next, to: record.next },
  ...landed ? [{ ref: LANDED, was: "", to: landed }] : [],
  ...Object.values(KEPT).filter((name) => heads[name])
    .map((name) => ({ ref: name, was: heads[name] })),
];

const planAbort = (out, heads, record, landed) => {
  out(`--dry-run: nothing is changed. ${NAME} --abort would:`);
  out(`  narrow ruleset ${RULESET} to main, force next from `
    + `${short(heads.next)} back to ${short(record.next)}, where the first `
    + `run found it, delete ${SPARES}, restore the ruleset and read it back`);
  if (landed) {
    out(`  keep what landed on next since (${short(landed)}) as ${LANDED}`);
  }
  out("  delete the first run's record");
};

// The commits kept on LANDED, and the git commands that bring them back
// onto next once a fresh run has rebased it.
export const reportLanded = async (git, out, record, landed) => {
  const base = record.rebuiltStaging;
  const commits = await git(["log", "--reverse", "--format=%h %s",
    `${base}..${landed}`]);

  out(`What landed on next since the first run is kept as ${LANDED}:`);
  for (const line of commits.split("\n").filter(Boolean)) {
    out(`  ${printable(line)}`);
  }
  out(`Once a fresh ${COMMAND} has rebased next, bring them back onto it:`);
  out(`  git fetch origin && git switch -c landed origin/${LANDED}`);
  out(`  git rebase --onto origin/next ${base.slice(0, 12)}`);
  out(`then land that branch on next as any change lands, and delete ${
    LANDED}.`);
};

// The record is checked as a finishing run checks it before anything
// is pushed from it (#1056).
export const abortRun = async (o, deps, heads, record) => {
  if (!record) throw noRecord(o.record, heads);
  await refuseUnsound(deps.git, o.record, record);
  untouched(heads, record);

  const landed = await landedOn(deps.git, heads, record);

  if (o.dryRun) {
    planAbort(deps.out, heads, record, landed);

    return;
  }
  raise(await window(deps, o.file,
    pushing(deps, updatesOf(heads, record, landed)), `${NAME} --abort`),
  `${COMMAND} --abort`);
  dropRecord(o.record);
  deps.out(`next is back at ${short(record.next)}, where the first run `
    + `found it, pushed while ruleset ${RULESET} was narrowed to main and `
    + `restored after. ${SPARES} and the record are gone.`);
  if (landed) await reportLanded(deps.git, deps.out, record, landed);
  deps.out(`To rebase staging onto main from the start: ${COMMAND}.`);
};
