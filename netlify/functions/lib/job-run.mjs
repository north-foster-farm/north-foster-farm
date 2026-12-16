// One run of a resumable job (docs/resumable-jobs.md, "Steps"): its
// claim, its steps in order with what the record says is done skipped,
// and the claim alone for a job whose steps live in its caller.
// lib/job-end.mjs ends the run, and lib/job-base.mjs is the API.

import {
  claim, contextOf, copyOf, letGo, markEnd, nextStep, stamp, stepsOf, write,
} from "./job-record.mjs";
import {
  close, failure, finish, lost, save, stopped,
} from "./job-end.mjs";
import { ClaimLost, identify, options } from "./job-words.mjs";
import { recordSafe } from "./mask.mjs";

// The claim, or the answer to give back: a store that fails before a
// claim is held is a failure at step `claim`.
const claimed = async (stores, job, input, opts) => {
  const want = { ident: identify(job, input), input };
  const settings = options(opts);

  return claim(stores, job, want, settings)
    .catch((error) => failure("claim", error));
};

const handed = (run, hand) => {
  if (hand && typeof hand === "object") Object.assign(run.hand, hand);
};

const outOf = (answer) => {
  const out = answer?.out ?? {};

  if (typeof out !== "object" || Array.isArray(out)) {
    throw new TypeError("A step's out is an object.");
  }

  return recordSafe(out);
};

// An `adopt` may never mark a money step done: money wrongly done is
// money never moved and never alerted. A fault in the job, so a try.
const noMoneyDone = (job, state, done) => {
  const money = stepsOf(job, state).find((s) => s.money
    && done.includes(s.name));

  if (money) {
    throw new Error(`The ${job.name} job's adopt marks its money step ` +
      `${money.name} done.`);
  }
};

// Work from before the base, taken on in one write while the state is
// null (Taking on work from before the base). -> true or false as
// `save`, null for none.
const takeOn = async (run) => {
  const { job, opts } = run.held;
  const found = job.adopt
    ? await job.adopt(contextOf(run.held, run.input)) : null;

  if (!found) return null;
  noMoneyDone(job, copyOf(outOf(found)), found.done || []);

  const at = stamp(opts);
  const steps = Object.fromEntries([
    ...(found.started || []).map((name) => [name, { startedAt: at }]),
    ...(found.done || []).map((name) => [name, { startedAt: at, doneAt: at }]),
  ]);

  return save(run, { state: outOf(found), steps: recordSafe(steps) });
};

const begin = async (run) => {
  const took = await takeOn(run);

  if (took !== null) return took;

  const answer = await run.held.job.start(contextOf(run.held, run.input));

  handed(run, answer?.hand);

  return save(run, { state: outOf(answer) });
};

const stamped = (held, name, field) => ({
  steps: {
    ...held.record.steps,
    [name]: { ...held.record.steps[name], [field]: stamp(held.opts) },
  },
});

// The claim alone written, its lease renewed from the clock (property
// 33). -> the milliseconds the lease has left. A run that has lost its
// claim stops, as at any write.
const renewed = async (run) => {
  if (!await save(run, {})) throw new ClaimLost();

  return Date.parse(run.held.record.claim.until)
    - run.held.opts.clock().getTime();
};

// An outside or money step's start is written before it runs, so a
// rerun knows it may have happened (`again`). Its `before`, given, runs
// first, while nothing of the step has happened: what it throws ends
// the run as from any step, with the step never marked started.
const perform = async (run, step) => {
  const again = Boolean(run.held.record.steps[step.name]?.startedAt);
  const marked = step.outside || step.money;

  if (marked && !again && step.before) {
    await step.before(contextOf(run.held, run.input));
  }
  if (marked && !again
    && !await save(run, stamped(run.held, step.name, "startedAt"))) {
    return false;
  }

  const answer = await step.run(contextOf(run.held, run.input, again,
    () => renewed(run)));
  const out = outOf(answer);

  handed(run, answer?.hand);

  return save(run, {
    ...stamped(run.held, step.name, "doneAt"),
    state: { ...run.held.record.state, ...out },
  });
};

export const advance = async (run) => {
  if (run.held.record.state === null && !await begin(run)) {
    return lost(run);
  }

  for (let step = nextStep(run.held.job, run.held.record); step;
    step = nextStep(run.held.job, run.held.record)) {
    run.at = step.name;
    if (!await perform(run, step)) return lost(run);
  }
  run.at = "finish";

  return close(run, "done");
};

// A run on a held claim, from `at`, that returns for every failure.
export const ride = async (held, at, input, work) => {
  const run = { held, at, hand: {}, input };

  try {
    return await work(run);
  } catch (error) {
    return Promise.resolve(stopped(run, error))
      .catch((last) => failure(run.at, last));
  }
};

// A record with `ending` written only finishes it (The fence).
const onward = (run) => (run.held.record.ending ? finish(run)
  : advance(run));

// -> { held, state }, `adopt` run while the state is null, or a result.
// A record with `ending` is finished, and its result returned.
export const claimJob = async (stores, job, input, opts) => {
  const got = await claimed(stores, job, input, opts);

  if (!got.held) return got;

  return ride(got.held, "start", input, async (run) => {
    if (run.held.record.ending) return finish(run);
    if (run.held.record.state === null && await takeOn(run) === false) {
      return lost(run);
    }

    return { held: run.held, state: run.held.record.state };
  });
};

// `out` merged into the state under the claim. -> the claim still
// held, or null when another run has it.
export const saveJob = (held, out) => write(held, {
  state: { ...held.record.state, ...recordSafe(out) },
});

// The claim let go with the record kept, or the record ended by its
// end mark. -> the claim as left, or null when another run has it.
export const endJob = (held, { keep = false } = {}) => (keep
  ? letGo(held) : markEnd(held, "done", null));

const claimOnly = (job) => Array.isArray(job?.steps) && !job.steps.length;

// -> { status: "done", state, hand, resumed } or another result of the
// API's list. Rejects only with a TypeError, for a fault in the call.
export const runJob = async (stores, job, input, opts) => {
  if (claimOnly(job)) {
    throw new TypeError(`The ${job.name} job has no steps: claimJob runs ` +
      "it.");
  }

  const got = await claimed(stores, job, input, opts);

  return got.held ? ride(got.held, "start", input, onward) : got;
};
