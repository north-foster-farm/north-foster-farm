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
  window,
} from "../hotfix.mjs";
import { COMMAND, KEPT, LANDED, NAME, SPARES, dropRecord } from "./common.mjs";
import { pushing } from "./push.mjs";
import { reportSecond } from "./second.mjs";

const WHOLE = [KEPT.next, KEPT.was, "main", "next", "staging"];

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
      + "person. Nothing changed.");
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
  await refuseStrays(deps.git, heads, record);

  const updates = updatesOf(heads, record);
  const lanes = await lanesToRebase(deps.git, heads, record.next,
    record.main);

  if (o.dryRun) {
    planFinish(deps.out, updates);

    return;
  }
  if (updates.length) {
    raise(await window(deps, o.file, pushing(deps, updates), NAME));
  }
  dropRecord(o.record);
  deps.out(`The second run had reached origin${updates.length
    ? ", and this run finished it" : ""}: the record is gone.`);
  reportSecond(deps.out, record, lanes);
  deps.out("The rebase is done.");
};

// What a record origin holds nothing of means, and what an abort kept.
const found = (file, record, now) => `${printable(file)} records a first `
  + `run of ${NAME} origin holds nothing of: next is at ${
    short(record.next)} and staging at ${short(record.staging)}, where `
  + `that run found them, and ${SPARES} are gone. An --abort that reached `
  + "origin but reported a failure leaves this, as does a first run whose "
  + `push origin refused.${now[LANDED] ? ` ${LANDED} (${
    short(now[LANDED])}) holds what an abort kept.` : ""}`;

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

  const what = found(o.record, record, now);

  if (o.dryRun) {
    deps.out(`--dry-run: nothing is changed. ${what} This run would `
      + "delete the record.");

    return;
  }
  dropRecord(o.record);
  deps.out(`${what} The record is deleted. To rebase staging onto main `
    + `from the start: ${COMMAND}.`);
};
