// What `bin/nff rebase-staging` (#890) does with a record origin has
// moved past. A run two that origin took, whether or not it reported
// success, is finished, never undone: `next` on to the rebuilt next if
// it is not there yet, the spare branches deleted, then the record. A
// record origin holds nothing of (an --abort that reached origin but
// reported a failure, or a run one whose push origin refused) is
// removed, and nothing starts.

import { printable } from "../e2e/dispatch.mjs";
import {
  RULESET, fetchHeads, isAncestor, lanesToRebase, listed, raise, short,
  stepsIn, window,
} from "../hotfix.mjs";
import { reportLanded } from "./abort.mjs";
import {
  COMMAND, KEPT, LANDED, NAME, SPARES, dropRecord, refuseUnsound,
} from "./common.mjs";
import { pushing } from "./push.mjs";
import { reportSecond } from "./second.mjs";

const WHOLE = [KEPT.next, KEPT.was, "main", "next", "staging"];

// The section of docs/rollback.md for a finish that cannot go on
// (#1056).
const UNACCOUNTED = "A rebase-staging finish that cannot account for a "
  + "branch";

// Refused when a finish cannot account for a branch: a spare branch
// moved, or a next neither the rebuilt staging nor built on the rebuilt
// next.
const refuseStrays = async (git, heads, record) => {
  const wrong = [[KEPT.next, record.rebuiltNext], [KEPT.was, record.next]]
    .filter(([name, sha]) => heads[name] && heads[name] !== sha)
    .map(([name, sha]) => `${name} is ${short(heads[name])}, not ${
      short(sha)}`);
  const { next } = heads;

  if (next !== record.rebuiltStaging
    && !(next && await isAncestor(git, record.rebuiltNext, next))) {
    wrong.push(`next is ${next ? short(next) : "gone"}, neither `
      + `${short(record.rebuiltStaging)} nor built on ${
        short(record.rebuiltNext)}`);
  }
  if (wrong.length) {
    throw new Error(`Refused: staging is ${short(record.rebuiltStaging)}, `
      + `so the second run of ${NAME} reached origin, but ${
        wrong.join("; ")}. A second run origin took is never undone, and `
      + "this one cannot tell what is left to finish: the branches need a "
      + "person, who finishes it by hand. "
      + `${stepsIn(UNACCOUNTED)} `
      + "Nothing changed.");
  }
};

// `next` on, if run two did not move it, and each spare branch left.
const updatesOf = (heads, record) => [
  ...heads.next === record.rebuiltStaging ? [{
    ref: "next", was: record.rebuiltStaging, to: record.rebuiltNext,
  }] : [],
  ...Object.values(KEPT).filter((name) => heads[name])
    .map((name) => ({ ref: name, was: heads[name] })),
];

const planFinish = (out, updates) => {
  out(`--dry-run: nothing is changed. The second run of ${NAME} reached `
    + "origin, so this run would finish it:");
  for (const u of updates) {
    out(u.to ? `  narrow ruleset ${RULESET} to main, move next from `
      + `${short(u.was)} on to ${short(u.to)}, then restore it`
      : `  delete ${u.ref}`);
  }
  out("  delete the first run's record, and say the rebase is done");
};

export const finishRun = async (o, deps, heads, record) => {
  await refuseUnsound(deps.git, o.record, record);
  await refuseStrays(deps.git, heads, record);

  const updates = updatesOf(heads, record);
  const lanes = await lanesToRebase(deps.git, heads, record.next,
    record.main);

  if (o.dryRun) {
    planFinish(deps.out, updates);

    return;
  }
  if (updates.length) {
    raise(await window(deps, o.file, pushing(deps, updates), NAME),
      COMMAND);
  }
  dropRecord(o.record);
  deps.out(`The second run had reached origin${updates.length
    ? ", and this run finished it" : ""}: the record is gone.`);
  reportSecond(deps.out, record, lanes);
  deps.out("The rebase is done.");
};

// What a record origin holds nothing of means.
const found = (file, record) => `${printable(file)} records a first `
  + `run of ${NAME} origin holds nothing of: next is at ${
    short(record.next)} and staging at ${short(record.staging)}, where `
  + `that run found them, and ${SPARES} are gone. An --abort that reached `
  + "origin but reported a failure leaves this, as does a first run whose "
  + "push origin refused.";

// What an abort kept on LANDED, with the commands that bring it back,
// printed while the record that holds their base commit is still there
// (#1049). A LANDED not built on the record's rebuilt staging is only
// named: this record holds no base for it.
const keptLanding = async ({ git, out }, record, landed) => {
  if (await isAncestor(git, record.rebuiltStaging, landed)) {
    await reportLanded(git, out, record, landed);

    return;
  }
  out(`${LANDED} (${short(landed)}) is on origin, but it is not built on `
    + `this record's rebuilt staging (${short(record.rebuiltStaging)}), so `
    + "it is left as it is for a person to bring back.");
};

// A record origin holds nothing of, removed unless origin moved since
// this run fetched it, as when another run is under way.
export const leftRun = async (o, deps, heads, record) => {
  const now = await fetchHeads(deps.git);
  const moved = WHOLE.filter((name) => now[name] !== heads[name]);

  if (moved.length) {
    throw new Error(`Refused: origin's ${listed(moved)} moved while this `
      + `run read it, so another run of ${NAME} may be under way. Run `
      + `${COMMAND} --dry-run to see where things stand. Nothing changed.`);
  }

  const what = found(o.record, record);

  deps.out(o.dryRun ? `--dry-run: nothing is changed. ${what} This run `
    + "would delete the record." : what);
  if (now[LANDED]) await keptLanding(deps, record, now[LANDED]);
  if (o.dryRun) return;
  dropRecord(o.record);
  deps.out(`The record is deleted. To rebase staging onto main from the `
    + `start: ${COMMAND}.`);
};

// Whether a record's rebase is done though its record is left (#1049):
// no spare branch on origin, and origin's staging and next built on the
// rebuilt staging and next, as when a run two that died before removing
// the record was followed by an ordinary promote.
export const isDone = async (git, heads, record) => {
  const { staging, next } = heads;

  if (Object.values(KEPT).some((name) => heads[name])) return false;
  if (!staging || !next
    || !await isAncestor(git, record.rebuiltStaging, staging)) return false;

  return isAncestor(git, record.rebuiltNext, next);
};

// A done rebase's record, removed: nothing else changes.
export const clearedRun = (o, { out }, heads, record) => {
  const what = `${printable(o.record)} records a rebase of ${NAME} that `
    + `is done: staging (${short(heads.staging)}) and next (${
      short(heads.next)}) are built on the rebuilt staging (${
      short(record.rebuiltStaging)}) and next (${short(record.rebuiltNext)}) `
    + "it records, and no spare branch is left.";

  if (o.dryRun) {
    out(`--dry-run: nothing is changed. ${what} This run would remove the `
      + "record.");

    return;
  }
  dropRecord(o.record);
  out(`${what} The record is removed. To rebase staging onto main again, `
    + `once main is ahead of it: ${COMMAND}.`);
};
