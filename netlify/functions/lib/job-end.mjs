// How a run of a resumable job ends (docs/resumable-jobs.md, "How a run
// ends"): done, refused, ended or abandoned by an end mark, parked for
// a person, or failed for the next run to try again. Every ending
// begins with a write under the claim, so a run that has lost its claim
// changes nothing more. lib/job-run.mjs runs the steps.

import {
  contextOf, copyOf, letGo, markEnd, stamp, stepsOf, tell, write,
} from "./job-record.mjs";
import { ClaimLost, End, Refuse, Stop, Yield } from "./job-words.mjs";
import { log } from "./log.mjs";
import { maskText, recordSafe } from "./mask.mjs";

// The errors a record keeps, the newest last, and how much of each.
const KEEP = 3;
const ERROR_TEXT = 500;

export const messageOf = (error) => maskText(error?.message ?? error)
  .slice(0, ERROR_TEXT);

export const failure = (step, error) => ({ status: "failed", step,
  error: messageOf(error), tries: null, recorded: false });

const fieldsOf = ({ job, record }) => ({ job: job.name, key: record.key });

// The run's write, `how` a plain one or one that lets the claim go.
// -> whether the claim is still the run's.
export const save = async (run, change, how = write) => {
  const held = await how(run.held, change);

  if (held) run.held = held;

  return Boolean(held);
};

// Another run holds the record now: this one steps back.
export const lost = async (run) => {
  const record = await run.held.stores.jobs.get(run.held.path)
    .catch(() => null);

  return { status: "busy", until: record?.claim?.until ?? null };
};

const ended = ({ state }, run, stop) => ({ reason: stop.reason,
  detail: stop.detail, state, hand: run.hand, resumed: run.held.resumed });

const RESULTS = {
  done: ({ state }, run) => ({ state, hand: run.hand,
    resumed: run.held.resumed }),
  ended,
  abandoned: ended,
  refused: (record, run, stop) => ({ reason: stop.reason,
    detail: stop.detail, hand: run.hand }),
};

// The record ended by its end mark under the claim (When a record
// goes), which the next claim writes over at once.
export const close = async (run, status, stop = null) => {
  const reason = stop?.reason ?? null;

  if (!await save(run, null, (held) => markEnd(held, status, reason))) {
    return lost(run);
  }
  log.info({ event: `job.${status}`, ...fieldsOf(run.held),
    by: run.held.opts.by, step: run.at, reason });

  return { status, ...RESULTS[status](run.held.record, run, stop) };
};

// A run that passed a park and parks there again tells no one: the
// farm was told when the job first parked there (criterion 43 of
// checkout).
export const park = async (run, reason, detail = {}) => {
  // The park's detail is kept with it, record-safe as the alert's, so
  // the farm's commands can name what it holds (`jobs drop`).
  const parked = { at: stamp(run.held.opts), step: run.at, reason,
    ...(Object.keys(detail).length ? { detail } : {}) };
  const again = run.held.passed === true
    && run.held.prior?.parked?.reason === reason;

  if (!await save(run, { parked }, letGo)) return lost(run);
  log.warn({ event: "job.parked", ...fieldsOf(run.held), step: run.at,
    reason, ...(again ? { again } : {}) });
  if (!again) await tell(run.held, reason, { step: run.at, ...detail });

  return { status: "parked", reason, step: run.at };
};

// Whether any money step of the record has started, after which no
// refusal or abandon gives anything back.
export const moneyStarted = ({ job, record }) => record.state !== null
  && stepsOf(job, copyOf(record.state))
    .some((s) => s.money && record.steps[s.name]?.startedAt);

// A transient failure, written under the claim: the try counted, the
// error kept, the claim let go for the next run, and the job parked at
// its last try.
export const fail = async (run, error) => {
  const { job, record, opts } = run.held;
  const message = messageOf(error);
  const tries = record.tries + 1;
  const errors = [...record.errors,
    { step: run.at, at: stamp(opts), error: message }].slice(-KEEP);
  const parked = tries >= job.tries
    ? { at: stamp(opts), step: run.at, reason: "tries" } : null;
  const kept = await save(run, { tries, errors, parked }, letGo)
    .catch(() => null);

  if (kept === null) return failure(run.at, error);
  if (!kept) return lost(run);
  log.warn({ event: "job.failed", ...fieldsOf(run.held), step: run.at,
    error: message, tries });
  if (!parked) {
    return { status: "failed", step: run.at, error: message, tries,
      recorded: true };
  }
  await tell(run.held, "tries", { step: run.at, tries });

  return { status: "parked", reason: "tries", step: run.at };
};

// What each kind of `ending` runs, at which step, and its end mark.
const ENDINGS = {
  refuse: { status: "refused", at: "release", hook: (job) => job.release },
  end: { status: "ended", at: "release", hook: (job) => job.release },
  abandon: { status: "abandoned", at: "abandon",
    hook: (job) => job.abandon?.run },
};

// The hook of the record's `ending`, run by whichever run holds the
// record, then the end mark. No step runs once `ending` is written
// (The fence). A hook that fails is a try at its step.
export const finish = async (run) => {
  const { by, reason, detail } = run.held.record.ending;
  const { status, at, hook } = ENDINGS[by];
  const fn = hook(run.held.job);

  run.at = at;
  try {
    await fn?.(contextOf(run.held, run.input));
  } catch (error) {
    return fail(run, error);
  }

  return close(run, status, { reason, detail });
};

// `ending` written under the claim, then the hook and the end mark.
export const fence = async (run, by, stop) => {
  const ending = { by, reason: stop.reason, detail: stop.detail,
    at: stamp(run.held.opts) };

  return await save(run, { ending }) ? finish(run) : lost(run);
};

// Before any money step has started, the fence. After, nothing is
// undone: a refusal parks, and an end only ends.
const refuse = (run, stop) => (moneyStarted(run.held)
  ? park(run, "refused-late", { refused: stop.reason, ...stop.detail })
  : fence(run, "refuse", stop));

const end = (run, stop) => (moneyStarted(run.held)
  ? close(run, "ended", stop) : fence(run, "end", stop));

// A detail that is not record-safe is dropped, and the reason kept.
const detailOf = (held, error) => {
  try {
    return recordSafe(error.detail ?? {});
  } catch {
    log.warn({ event: "job.detail_dropped", ...fieldsOf(held),
      reason: error.reason });

    return {};
  }
};

// A run that yields lets its claim go and changes nothing else.
const stepBack = async (run) => (await save(run, {}, letGo)
  ? { status: "yielded", step: run.at } : lost(run));

// How a thrown error ends the run: a Refuse, End or listed Park as
// itself, anything else as a transient failure.
export const stopped = (run, error) => {
  if (error instanceof ClaimLost) return lost(run);
  if (error instanceof Yield) return stepBack(run);
  if (!(error instanceof Stop)) return fail(run, error);

  const stop = { reason: error.reason, detail: detailOf(run.held, error) };

  if (error instanceof Refuse) return refuse(run, stop);
  if (error instanceof End) return end(run, stop);
  if (run.held.job.parks.includes(stop.reason)) {
    return park(run, stop.reason, stop.detail);
  }

  return fail(run, new Error(`The ${run.held.job.name} job does not park ` +
    `with ${stop.reason}.`));
};
