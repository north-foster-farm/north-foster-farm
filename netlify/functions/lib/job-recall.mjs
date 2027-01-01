// A run of a resumable job from its record alone, with no caller's
// input (docs/resumable-jobs.md, "The jobs run"): the jobs run's and
// `bin/nff jobs resume`'s. A record with `ending` is finished, and any
// other has its input rebuilt by one rule, `recallFor`, after the run
// has claimed. lib/job-base.mjs is the API.

import { claim, copyOf, letGo, stepsOf } from "./job-record.mjs";
import { close, fail, failure, finish, park } from "./job-end.mjs";
import { advance, ride } from "./job-run.mjs";
import { identify, options, same, wordOf } from "./job-words.mjs";

// A claim by the record itself: its own key and subject, no input.
export const wantOf = (record) => ({
  ident: { key: record.key, subject: record.subject }, input: null,
});

// Whether a rebuilt input names the record's own key, subject and
// terms, so nothing restarted does more than was asked.
const fits = (job, record, input) => {
  try {
    const ident = identify(job, input);

    return ident.key === record.key && same(ident.subject, record.subject)
      && same(ident.terms, record.terms);
  } catch {
    return false;
  }
};

// Whether any step of the record is done.
const begun = (record) => Object.values(record.steps || {})
  .some((step) => step.doneAt);

// Whether every step is done but the last, which started: its write
// landed or not, its answer lost, and nothing is left to do but end.
const lastLeft = (job, record) => {
  const steps = stepsOf(job, record.state);
  const last = steps.at(-1);

  return Boolean(last && record.steps?.[last.name]?.startedAt)
    && steps.slice(0, -1).every((s) => record.steps?.[s.name]?.doneAt);
};

// A `recall` answer of `{ end: reason }` ("A record cut before it
// began"): the record's end mark is written as `End(reason)` writes
// it, for a record with no step done, or with every step done but the
// last, which started (2026-12-16: a rename's lost delete, its
// criterion 28), or for any record the farm resumes by its key, which
// asks the job to finish however it can (2026-12-16: a rename whose old
// record is gone, its criterion 25). `release` does not run: no step
// is done to give back, or none is left, and there is no input to give
// it. For any other record, it is a fault in the job, a try.
const endOf = (job, record, input, { resume }) => {
  if (begun(record) && !lastLeft(job, record) && !resume) {
    return { error: new Error("A recall may end only a record no step " +
      "has written for.") };
  }

  return { end: input.end };
};

// The input rebuilt for a claimed record. `recall` is told whether the
// farm resumes it (`{ resume }`), and is given the run's `env`, `mail`
// and `clock` for a notice of its own (`noticeOf`). -> { input } to
// run on (null for none), { end } for a record to end, { mismatch:
// true } for one that is not the record's, which parks the job, or
// { error } for a `recall` that threw, a try.
export const recallFor = async (stores, job, record, {
  resume = false, env, mail, clock,
} = {}) => {
  const got = await Promise.resolve()
    .then(() => job.recall(stores, copyOf(record), { resume, env, mail,
      clock }))
    .then((input) => ({ input: input || null }), (error) => ({ error }));

  if ("error" in got || !got.input) return got;
  if (Object.hasOwn(got.input, "end")) {
    return endOf(job, record, got.input, { resume });
  }

  return fits(job, record, got.input) ? got : { mismatch: true };
};

// The run on from a held claim: its `ending` finished, or its input
// recalled and its steps run. -> the result, or null when there is no
// input, the claim still held.
export const onRecord = (held) => ride(held, "recall", null, async (run) => {
  if (held.record.ending) return finish(run);
  if (!held.job.recall) return null;

  const { env, mail, clock } = held.opts;
  const got = await recallFor(held.stores, held.job, held.record,
    { resume: held.opts.resume === true, env, mail, clock });

  if ("error" in got) return fail(run, got.error);
  if ("end" in got) {
    return close(run, "ended", { reason: wordOf(got.end, "A recall's end"),
      detail: {} });
  }
  if (got.mismatch) return park(run, "recall-mismatch");
  if (!got.input) return null;
  Object.assign(run, { at: "start", input: got.input });

  return advance(run);
});

// One live record run on as the jobs run would, by a caller that
// names it (a deletion's `land`, Account deletion step 1): claimed,
// its `ending` finished or its input recalled and its steps run, or
// ended as its `recall` answers. -> a result, or { status: "none" }
// when there is no input, the claim let go.
export const recallJob = async (stores, job, record, opts) => {
  const got = await claim(stores, job, wantOf(record), options(opts))
    .catch((error) => failure("claim", error));

  if (!got.held) return got;

  const result = await onRecord(got.held);

  if (result) return result;
  await letGo(got.held, { updatedAt: got.held.prior.updatedAt });

  return { status: "none" };
};

// `bin/nff jobs resume`: the record claimed past its park (runner
// `cli`) and run on. With no input, the park is put back and nothing
// runs. -> a result, or { status: "none" }.
export const resumeJob = async (stores, job, record, opts) => {
  const got = await claim(stores, job, wantOf(record),
    options({ runner: "cli", ...opts, resume: true }))
    .catch((error) => failure("claim", error));

  if (!got.held) return got;

  const result = await onRecord(got.held);

  if (result) return result;

  const { prior } = got.held;

  await letGo(got.held, { parked: prior.parked, tries: prior.tries,
    updatedAt: prior.updatedAt });

  return { status: "none" };
};
