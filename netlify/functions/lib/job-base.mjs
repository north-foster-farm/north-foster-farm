// The shared base for resumable multi-step jobs
// (docs/resumable-jobs.md). A job names its key and lists its steps,
// and the base does the rest: it claims each run, records each step in
// the jobs store, skips what the record says is done, and parks and
// alerts what cannot finish. Each job supplies only its own steps.
//
//   lib/job-words.mjs    its words, the ways it ends, a run's options
//   lib/job-record.mjs   the record, the claim on it, the alert
//   lib/job-run.mjs      one run: its steps, or the claim alone
//   lib/job-end.mjs      how a run ends, and the fence before a release
//   lib/job-recall.mjs   a run from the record alone, and recallFor
//   lib/job-sweep.mjs    the jobs run's look at every record, and drop

import { generic, guideFor } from "./job-guide.mjs";
import { register, same, wordOf } from "./job-words.mjs";
import { recordSafe } from "./mask.mjs";

const HOUR = 60 * 60_000;

const checkSteps = (name, steps) => {
  if (typeof steps === "function") return;
  if (!Array.isArray(steps)) {
    throw new TypeError(`The ${name} job lists its steps.`);
  }

  const names = steps.map((step) => wordOf(step.name, "A step's name"));

  if (new Set(names).size !== names.length) {
    throw new TypeError(`The ${name} job names each step once.`);
  }
};

// Each reason a job parks with is a word with a guide entry, and none
// is a generic one (The alert).
const checkParks = (name, parks) => {
  for (const reason of parks) {
    if (generic(wordOf(reason, "A park's reason"))) {
      throw new TypeError(`The ${name} job may not list ${reason} in its ` +
        "parks: the base parks with it.");
    }
    if (!guideFor(`job.${name}.${reason}`)) {
      throw new TypeError(`The ${name} job parks with ${reason}, which ` +
        "has no guide entry.");
    }
  }
};

// A job without steps (checkout's form) is a claim and nothing more:
// it has `abandon`, and no `rerun`, `recall` or `release`.
const checkClaimOnly = ({ name, rerun, recall, release, abandon }) => {
  if (!abandon || rerun || recall || release) {
    throw new TypeError(`The ${name} job has no steps, so it names its ` +
      "abandon and no rerun, recall or release.");
  }
};

// A late retry resends its money step's own keys, so only a job with
// a money step may declare one (A retry past `refused-late`).
const checkLate = ({ name, steps, lateRetry }) => {
  if (!lateRetry) return;

  const listed = typeof steps === "function" ? steps({}) : steps;

  if (!listed.some((step) => step.money)) {
    throw new TypeError(`The ${name} job has no money step, so it may ` +
      "not declare lateRetry.");
  }
};

const checkEnds = ({ name, rerun, abandon }) => {
  if (!rerun && !abandon) {
    throw new TypeError(`The ${name} job names its rerun or its abandon.`);
  }
  if (abandon && (typeof abandon.run !== "function"
    || !(abandon.after > 0))) {
    throw new TypeError(`The ${name} job: abandon is { after, run }.`);
  }
};

const check = (definition) => {
  const { name, key, terms, steps, parks } = definition;

  wordOf(name, "A job's name");
  if (typeof key !== "function" || typeof terms !== "function") {
    throw new TypeError(`The ${name} job: its key and terms are ` +
      "functions.");
  }
  checkSteps(name, steps);
  checkParks(name, parks);
  if (Array.isArray(steps) && !steps.length) checkClaimOnly(definition);
  checkEnds(definition);
  checkLate(definition);
};

// The default `matches`: a new input carries on the record when its
// subject and terms are the record's.
const sameAsked = (subject, terms) => (record, input) =>
  same(record.subject, subject(input)) && same(record.terms, terms(input));

// A job, made once at module load (docs/resumable-jobs.md, "A job").
// `reruns` gives a park's alert its own rerun row in place of `rerun`,
// or none (null), where its guide sends the farm elsewhere.
// `undroppable(record, stores)` gives the words `jobs drop` prints in
// place of a drop, or null where a drop is clean, read off the store
// (property 37). `fence: true` fences the steps' writes and calls
// (property 38): the rename, the merge and the deletion take it.
export const defineJob = ({
  name, key, subject = () => ({}), terms = () => ({}), matches = null,
  adopt = null, start = async () => ({}), steps, recall = null,
  release = null, rerun = null, reruns = {}, abandon = null, parks = [],
  tries = 5, stuckAfter = HOUR, lateRetry = false, recallAfter = 0,
  facts = null, dropWords = null, undroppable = null, fence = false,
}) => {
  check({ name, key, terms, steps, recall, release, rerun, abandon,
    parks, lateRetry });
  recordSafe({ rerun, reruns });

  return register(Object.freeze({
    name, key, subject, terms, matches: matches || sameAsked(subject, terms),
    adopt,
    start, steps, recall, release, rerun,
    reruns: Object.freeze({ ...reruns }), abandon,
    parks: Object.freeze([...parks]), tries, stuckAfter,
    lateRetry: lateRetry === true, recallAfter, facts, dropWords,
    undroppable, fence: fence === true,
  }));
};

export { live, noticeOf, readJob, standsAt } from "./job-record.mjs";
export { recallFor, recallJob, resumeJob } from "./job-recall.mjs";
export { claimJob, endJob, runJob, saveJob } from "./job-run.mjs";
export { dropJob, resumeStalled } from "./job-sweep.mjs";
export { ClaimLost, End, Park, Refuse, Yield } from "./job-words.mjs";
export { recordSafe } from "./mask.mjs";
