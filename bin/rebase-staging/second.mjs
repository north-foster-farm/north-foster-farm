// Run two of `bin/nff rebase-staging` (#890): once the checks promote
// requires of `staging` pass on `next`, force `staging` to that commit
// and `next` to the rebuilt next in a second window, then delete the
// spare branches and run one's record. It moves only what run one
// recorded: every branch on origin must be exactly as the record has
// it, and the commits it pushes come from the record, never from
// origin's spare branches.

import { printable } from "../e2e/dispatch.mjs";
import {
  RULESET, checkRuns, lanesToRebase, listed, raise, short, window,
} from "../hotfix.mjs";
import { ACTIONS_APP, decidingRun, missingChecks } from "../promote.mjs";
import {
  ABORT, COMMAND, KEPT, NAME, REQUIRED, SPARES, drift, dropRecord,
  lanesLine, refuseUnsound,
} from "./common.mjs";
import { pushing } from "./push.mjs";

const noRecord = (file, heads) => new Error(`Refused: origin has ${
  listed(Object.values(KEPT).filter((name) => heads[name]))}, but this `
  + `machine has no record of the first run of ${NAME} that made them (${
    printable(file)}). Run ${COMMAND} --abort on the machine that ran it, `
  + `which puts next back, then start over with ${COMMAND}. With no such `
  + "machine, the branches need a person. Nothing changed.");

// -> run one's record, with origin exactly as it left things.
const recorded = (file, heads, record) => {
  if (!record) throw noRecord(file, heads);

  const off = drift(record, heads);

  // --abort puts next back only while staging is untouched.
  const then = heads.staging === record.staging ? ABORT : "staging moved, "
    + "so --abort cannot undo the first run either, and the branches need a "
    + "person";

  if (off.length) {
    throw new Error(`Refused: origin is not as the first run left it: ${
      off.join("; ")}. So nothing is pushed: ${then}. Nothing changed.`);
  }

  return record;
};

// How a required check ended, by promote's gate (#1049): its deciding
// run's conclusion, "skipped" when every GitHub Actions run of it was
// skipped, or "" while it has not ended or not run.
const endedAs = (runs, name) => {
  const run = decidingRun(runs, name);

  if (run) return run.status === "completed" ? String(run.conclusion) : "";

  return runs.some((r) => r.name === name && r.app?.slug === ACTIONS_APP)
    ? "skipped" : "";
};

// The required checks not yet passed on a commit: those whose deciding
// run has ended, with how, and those still to finish or start.
const verdictOf = (runs) => {
  const ended = (name) => endedAs(runs, name);
  const missing = missingChecks(runs, "staging");

  return {
    ended: missing.filter(ended).map((name) => `${name} ended ${
      printable(ended(name))}`),
    waiting: missing.filter((name) => !ended(name)),
  };
};

const refuseUnproven = (sha, { ended, waiting }) => {
  const where = `on next (${short(sha)}), the commit staging would take`;

  if (ended.length) {
    throw new Error(`Refused: ${listed(ended)} ${where}, so staging stays `
      + "where it was. If that was by chance, rerun it and run "
      + `${COMMAND} again. If not, ${ABORT}. Nothing changed.`);
  }
  if (waiting.length) {
    throw new Error(`Refused: ${listed(waiting)} ${waiting.length === 1
      ? "has" : "have"} not passed yet ${where}. Run ${COMMAND} again once `
      + `${listed(REQUIRED)} are green there. Nothing changed.`);
  }
};

const planSecond = ({ out }, record, { lanes, verdict }) => {
  const { ended, waiting } = verdict;

  out(`--dry-run: nothing is changed. ${NAME} (second run) would:`);
  if (ended.length) out(`  refuse: ${listed(ended)} on next`);
  if (waiting.length) out(`  refuse: ${listed(waiting)} not yet green on next`);
  out(`  narrow ruleset ${RULESET} to main, force staging from `
    + `${short(record.staging)} to next's commit `
    + `${short(record.rebuiltStaging)} and next to ${KEPT.next} `
    + `(${short(record.rebuiltNext)}), delete ${SPARES}, restore the `
    + "ruleset and read it back");
  out(`  lanes that must rebase: ${lanesLine(lanes)}`);
};

export const reportSecond = (out, record, lanes) => {
  out(`staging is now ${short(record.rebuiltStaging)}, the commit the `
    + `checks passed on, and next is ${short(record.rebuiltNext)}, the `
    + `rebased next, pushed while ruleset ${RULESET} was narrowed to main `
    + `and restored after. ${SPARES} are deleted.`);
  if (!lanes.length) {
    out("No lane holds a commit of the old next; none must rebase.");

    return;
  }
  out("Lanes that must rebase onto the new next (each: git rebase --onto "
    + `origin/next ${record.next.slice(0, 12)}):`);
  for (const lane of lanes) out(`  ${printable(lane)}`);
};

export const secondRun = async (o, deps, heads, given) => {
  const { git, api } = deps;
  const record = recorded(o.record, heads, given);

  await refuseUnsound(git, o.record, record);

  const lanes = await lanesToRebase(git, heads, record.next, record.main);
  const verdict = verdictOf(await checkRuns(api, record.rebuiltStaging));

  if (o.dryRun) return planSecond(deps, record, { lanes, verdict });
  refuseUnproven(record.rebuiltStaging, verdict);
  raise(await window(deps, o.file, pushing(deps, [
    { ref: "staging", was: record.staging, to: record.rebuiltStaging },
    { ref: "next", was: record.rebuiltStaging, to: record.rebuiltNext },
    { ref: KEPT.next, was: record.rebuiltNext },
    { ref: KEPT.was, was: record.next },
  ]), NAME));
  dropRecord(o.record);

  return reportSecond(deps.out, record, lanes);
};
