// What a resumable job's alert means and what to do about it. The
// alert is `job.<name>.<reason>` (lib/job-base.mjs): its job's own
// entry in lib/alerts-guide.mjs GUIDE comes first, and any other gets
// the generic one here for its reason. Every step names a bin/nff
// command that works for any job, every step that runs the job again
// names both ways to, and the last always gets the farm out.
// docs/monitoring.md repeats each as `job.<name>.<reason>`, and
// test/job-base-extra.test.mjs keeps the two in step.

import { GUIDE } from "./alerts-guide.mjs";

// The two ways to run a job again, which together get any job out
// (The alert): resume, and where it cannot rebuild the input, the
// rerun with --resume, which passes the park.
const AGAIN = "run bin/nff jobs resume <name> <key>, or, where it says " +
  "it cannot rebuild what the job needs, the rerun the alert names with " +
  "--resume and the addresses or ids it needs";

const DROP = "run bin/nff jobs drop <name> <key>, which lists what its " +
  "steps did and undoes none of it.";

const STUCK = "1. Run bin/nff jobs stuck to see the job and the step.";

const BY_REASON = {
  stuck: {
    means: "A job that works in steps stopped partway longer ago than " +
      "its time allows, and nothing on record lets the site finish it by " +
      "itself. What its steps did stays done. The alert names the job, " +
      "its key, the step and the command that runs it again.",
    action: "1. Run bin/nff jobs stuck to see the job, its step and its " +
      `last error. 2. To run it again, ${AGAIN}. 3. If that cannot be ` +
      `done, ${DROP}`,
  },
  tries: {
    means: "A job that works in steps failed on every try the site " +
      "allows it, so the site stopped trying. What its earlier steps did " +
      "stays done, and nothing was undone. The alert names the job, its " +
      "key and the step, and its last error is on record.",
    action: "1. Run bin/nff jobs stuck to see the step and its last " +
      "error. 2. Fix the cause the error names: a service down, or a " +
      "record in a state the step did not expect. 3. To go on from that " +
      `step, ${AGAIN}. 4. If the job should not finish, ${DROP}`,
  },
  "refused-late": {
    means: "A job stopped after its money step began, so its money may " +
      "have moved: it found it should not go on, or it was due to be " +
      "given up unfinished. Money is never undone by guesswork, so the " +
      "job stopped there: whatever moved stays where it went, nothing " +
      "was given back, and the alert gives " +
      "the reason (abandoned for one due to be given up) and what the " +
      "job names.",
    action: `${STUCK} 2. Check the money the alert names and set it right ` +
      "by hand if it should not have moved. 3. If the job should still " +
      "finish, as one given up after a failed step may, once the cause " +
      `is gone ${AGAIN}. 4. If it should not, ${DROP}`,
  },
  "recall-mismatch": {
    means: "The jobs run went to finish a job cut short, and the records " +
      "it rebuilds the job's input from now name another job, by its " +
      "key or by what it acts on. It stopped rather than run the wrong " +
      "one. What the job's steps did stays done.",
    action: `${STUCK} 2. Run the rerun the alert names with --resume and ` +
      "the right addresses or ids, since resume would rebuild the same " +
      `wrong input. 3. If that cannot be done, ${DROP}`,
  },
  "unknown-job": {
    means: "The jobs store holds the record of a job this version of the " +
      "site does not define, so nothing can finish it: the job was " +
      "renamed, or the site went back to a version from before it. What " +
      "its steps did stays done.",
    action: `${STUCK} 2. Deploy a version of the site that defines the ` +
      `job, then ${AGAIN}. 3. If that cannot be done, ${DROP}`,
  },
};

// Whether a reason is one the base itself parks or tells with, which a
// job's own `parks` may not list (A job).
export const generic = (reason) => Object.hasOwn(BY_REASON, reason);

const JOB_KIND = /^job\.[a-z0-9-]+\.([a-z0-9-]+)$/;

// -> the guide's entry for an alert of `kind`, or undefined.
export const guideFor = (kind) => {
  if (Object.hasOwn(GUIDE, kind)) return GUIDE[kind];

  const reason = JOB_KIND.exec(kind)?.[1];

  return reason && generic(reason) ? BY_REASON[reason] : undefined;
};
