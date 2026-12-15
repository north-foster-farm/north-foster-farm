// A run of a resumable job from its record alone, with no caller's
// input (docs/resumable-jobs.md, "The jobs run"): the jobs run's and
// `bin/nff jobs resume`'s. A record with `ending` is finished, and any
// other has its input rebuilt by one rule, `recallFor`, after the run
// has claimed. lib/job-base.mjs is the API.

import { claim, copyOf, letGo } from "./job-record.mjs";
import { fail, failure, finish, park } from "./job-end.mjs";
import { advance, ride } from "./job-run.mjs";
import { identify, options, same } from "./job-words.mjs";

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

// The input rebuilt for a claimed record. -> { input } to run on (null
// for none), { mismatch: true } for one that is not the record's, which
// parks the job, or { error } for a `recall` that threw, a try.
export const recallFor = async (stores, job, record) => {
  const got = await Promise.resolve()
    .then(() => job.recall(stores, copyOf(record)))
    .then((input) => ({ input: input || null }), (error) => ({ error }));

  if ("error" in got || !got.input) return got;

  return fits(job, record, got.input) ? got : { mismatch: true };
};

// The run on from a held claim: its `ending` finished, or its input
// recalled and its steps run. -> the result, or null when there is no
// input, the claim still held.
export const onRecord = (held) => ride(held, "recall", null, async (run) => {
  if (held.record.ending) return finish(run);
  if (!held.job.recall) return null;

  const got = await recallFor(held.stores, held.job, held.record);

  if ("error" in got) return fail(run, got.error);
  if (got.mismatch) return park(run, "recall-mismatch");
  if (!got.input) return null;
  Object.assign(run, { at: "start", input: got.input });

  return advance(run);
});

// `bin/nff jobs resume`: the record claimed past its park (runner
// `cli`) and run on. With no input, the park is put back and nothing
// runs. -> a result, or { status: "none" }.
export const resumeJob = async (stores, job, record, opts) => {
  const got = await claim(stores, job, wantOf(record),
    options({ ...opts, runner: "cli", resume: true }))
    .catch((error) => failure("claim", error));

  if (!got.held) return got;

  const result = await onRecord(got.held);

  if (result) return result;

  const { prior } = got.held;

  await letGo(got.held, { parked: prior.parked, tries: prior.tries,
    updatedAt: prior.updatedAt });

  return { status: "none" };
};
