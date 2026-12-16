// `bin/nff jobs stuck|resume|drop` (docs/resumable-jobs.md, "The farm's
// commands"): the unfinished resumable jobs, and a person's hand on one.
//
//   stuck                 every unfinished job: its name, key, the step
//                         it stands at, its age, why it waits, its last
//                         error and the steps started and not done
//   resume <name> <key>   runs it on from where it stands, a parked one
//                         included, its input rebuilt by its `recall`
//   drop <name> <key>     ends its record; nothing it did is undone
//
// Resume asks on production and drop on every context, for the job's
// key (bin/confirm.mjs), and lib/job-base.mjs logs each with who acted.

import { userInfo } from "node:os";

import {
  dropJob, live, readJob, resumeJob, standsAt,
} from "../netlify/functions/lib/job-base.mjs";
import { JOBS } from "../netlify/functions/lib/jobs.mjs";
import { sendMail } from "../netlify/functions/lib/mail.mjs";

const USAGE = "bin/nff jobs stuck | resume <name> <key> | " +
  "drop <name> <key>";

const MINUTE = 60_000;

const ageOf = (record, clock) => {
  const minutes = Math.floor((clock() - Date.parse(record.createdAt))
    / MINUTE);
  const hours = Math.floor(minutes / 60);

  if (minutes < 120) return `${minutes} min old`;

  return hours < 48 ? `${hours} h old` : `${Math.floor(hours / 24)} days old`;
};

const whyOf = (record, clock) => {
  if (record.parked) return `parked: ${record.parked.reason}`;
  if (live(record, clock)) return `running until ${record.claim.until}`;

  return record.tries ? `failed ${record.tries} of its tries` : "waiting";
};

const openSteps = (record) => Object.entries(record.steps)
  .filter(([, marks]) => marks.startedAt && !marks.doneAt)
  .map(([name]) => name);

const lineOf = (record, job, clock) => {
  const last = record.errors.at(-1);
  const open = openSteps(record);

  return [
    `${record.name}  ${record.key}  at ${standsAt(record, job)}  ${
      ageOf(record, clock)}  ${whyOf(record, clock)}`,
    ...last ? [`    last error: ${last.error}`] : [],
    ...open.length ? [`    started and not done: ${open.join(", ")}`] : [],
  ].join("\n");
};

const stuck = async ({ stores, out, clock, jobs }) => {
  const named = new Map(jobs.map((job) => [job.name, job]));
  const listed = await stores.jobs.list("job/");
  const records = (await Promise.all(listed.map(({ key }) =>
    stores.jobs.get(key)))).filter((record) => record && !record.end
    && !record.clearing);

  for (const record of records) {
    out(lineOf(record, named.get(record.name), clock));
  }
  if (!records.length) out("No unfinished jobs.");
};

const target = ([name, key]) => {
  if (!name || !key) throw new Error(`Usage: ${USAGE}`);

  return [name, key];
};

const SAID = {
  done: () => "Done.",
  ended: (r) => `Ended: ${r.reason}. Its record is gone.`,
  busy: (r) => `Running elsewhere until ${r.until}. Try again after that.`,
  abandoned: () => "Abandoned, as its job does when it is never finished.",
  refused: (r) => `Refused: ${r.reason}. Its record is gone.`,
  gone: () => "It ended meanwhile. Nothing changed.",
  parked: (r) => `Parked again at ${r.step}: ${r.reason}. The farm has ` +
    "been told.",
  failed: (r) => `Failed at ${r.step}${r.tries ? ` (try ${r.tries})` : ""}: ${
    r.error}`,
};

// The two ways on when the input cannot be rebuilt: the job's own
// rerun, and the drop.
const waysOn = (job, key) => [
  `The ${job.name} job ${key} cannot rebuild what it needs, so nothing ` +
    "changed.",
  ...job.rerun
    ? [`Run it again with ${job.rerun} --resume, key ${key}.`] : [],
  `Or drop it with bin/nff jobs drop ${job.name} ${key}.`,
].join(" ");

const resume = async ({ stores, rest, out, jobs, confirm, ...opts }) => {
  const [name, key] = target(rest);
  const job = jobs.find((j) => j.name === name);

  if (!job) {
    throw new Error(`No job is named ${name} in this version of the site.`);
  }

  const record = await readJob(stores, name, key);

  if (!record) return out(`No unfinished ${name} job has the key ${key}.`);
  // A record with `ending` needs no input. Any other is rebuilt by the
  // job's `recall` once claimed, a mismatch parking it as the sweep does.
  if (!record.ending && !job.recall) throw new Error(waysOn(job, key));
  if (!await confirm({ group: "jobs", action: "resume", rest })) {
    return out("Nothing changed.");
  }

  const result = await resumeJob(stores, job, record, opts);

  if (result.status === "none") throw new Error(waysOn(job, key));

  return out(SAID[result.status](result));
};

const markOf = (marks = {}) => {
  if (marks.doneAt) return `done ${marks.doneAt}`;

  return marks.startedAt ? `started ${marks.startedAt}, not done`
    : "not started";
};

// The job's steps, or with no definition each step the record marks,
// taken as one that may have reached outside.
const stepsShown = (record, job) => {
  if (Array.isArray(job?.steps)) return job.steps;
  if (job && record.state !== null) return job.steps(record.state);

  return Object.keys(record.steps).map((name) => ({ name, outside: true }));
};

// Every step with its marks, what stays, and the state.
const show = (record, job, out) => {
  out(`The ${record.name} job ${record.key} stands at ${
    standsAt(record, job)}. Its steps:`);
  for (const step of stepsShown(record, job)) {
    const marks = record.steps[step.name];
    const stays = (step.money || step.outside) && marks?.startedAt
      ? " What it did stays where it went." : "";

    out(`  ${step.name}${step.money ? ", which moves money" : ""}: ${
      markOf(marks)}.${stays}`);
  }
  out(`Its state: ${JSON.stringify(record.state)}`);
  out("Dropping it ends its record and undoes none of this.");
};

const drop = async ({ stores, rest, out, clock, by, jobs, confirm }) => {
  const [name, key] = target(rest);
  const record = await readJob(stores, name, key);

  if (!record) return out(`No unfinished ${name} job has the key ${key}.`);
  if (live(record, clock)) {
    throw new Error(`The ${name} job ${key} is running until ${
      record.claim.until}. Try again after that.`);
  }
  const job = jobs.find((j) => j.name === name);
  // A job may name what a drop leaves, in place of today's words.
  const words = job?.dropWords?.(record) || null;

  show(record, job, out);
  if (words) out(words.before);
  if (!await confirm({ group: "jobs", action: "drop", rest })) {
    return out("Nothing changed.");
  }
  await dropJob(stores, name, key, { by, clock });

  return out(words ? words.after
    : `Dropped the ${name} job ${key}. Nothing it did was undone.`);
};

const ACTIONS = { stuck, resume, drop };

// -> what the command did, said through `out`. `confirm(command)`
// resolves false to change nothing; `jobs` defaults to the site's own.
export const jobsCommand = async (action, rest, {
  stores, out = console.log, clock = () => new Date(), now,
  by = userInfo().username, env = process.env, mail = sendMail, jobs = JOBS,
  confirm = async () => true,
} = {}) => {
  const act = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;

  if (!act) throw new Error(`Usage: ${USAGE}`);

  // The business clock as a reading or as the time itself.
  const read = now instanceof Date ? () => now : now;

  return act({ stores, rest, out, clock, now: read, by, env, mail, jobs,
    confirm });
};
