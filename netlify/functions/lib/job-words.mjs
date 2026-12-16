// The words a resumable job is made of (docs/resumable-jobs.md,
// "Words", "How a run ends" and "The claim"): its names and key, the
// three ways a job ends on purpose, and a run's options, each checked
// before any write. lib/job-base.mjs is the API.

import { now as businessNow } from "./clock.mjs";
import { recordSafe, unmasked } from "./mask.mjs";

const SECOND = 1_000;

// How long a claim holds after its run's last write: the runner's own
// limit plus 2 s for clocks that differ between instances.
export const LEASE = {
  request: 12 * SECOND, jobs: 40 * SECOND, cli: 120 * SECOND,
};

// How long the sweep's `clearing` mark holds claims off, so its delete,
// however late it lands, removes only the mark (When a record goes):
// 20 s for its capped attempts, 2 s for clocks, and room for an attempt
// Blobs received as it was cut.
export const CLEARING_MS = 60 * SECOND;

const WORD = /^[a-z0-9-]{1,40}$/;
const KEY = /^[A-Za-z0-9_-]{1,120}$/;

// A name, a step's name or a reason (docs/resumable-jobs.md, "Words").
// The message never repeats the value, which may hold an address.
export const wordOf = (value, what) => {
  if (typeof value !== "string" || !WORD.test(value) || unmasked(value)) {
    throw new TypeError(`${what} is a word: 1 to 40 of a-z, 0-9 and -.`);
  }

  return value;
};

export const keyWord = (value) => {
  if (typeof value !== "string" || !KEY.test(value) || unmasked(value)) {
    throw new TypeError("A job's key is 1 to 120 of A-Z, a-z, 0-9, _ and -.");
  }

  return value;
};

// What ends a job on purpose: its reason, a word, for the caller's
// words or the alert's kind, and its detail, facts for a person.
export class Stop extends Error {
  constructor(reason, detail = {}) {
    super(wordOf(reason, "A job's reason"));
    this.name = new.target.name;
    this.reason = reason;
    this.detail = detail;
  }
}

// The job should not run: `release` runs and the record ends.
export class Refuse extends Stop {}

// A run's claim gone to another run, met by `ctx.renew()` (property
// 33): the run stops there and steps back, as at any write.
export class ClaimLost extends Error {
  constructor() {
    super("Another run holds the job's record now.");
    this.name = "ClaimLost";
  }
}

// The run steps back for its caller, changing nothing but letting its
// claim go (property 35): the record stays as it was, for the caller's
// next run.
export class Yield extends Error {
  constructor() {
    super("The run steps back for its caller's fresh run.");
    this.name = "Yield";
  }
}

// The job stops by design with what it has done: before any money step
// as a refusal does, after one with nothing undone.
export class End extends Stop {}

// A person must act: the record stays, parked, and the farm is told.
export class Park extends Stop {}

// The jobs defineJob made, so a run refuses any other object.
const MADE = new WeakSet();

export const register = (job) => MADE.add(job) && job;

const timer = (value, what) => {
  if (typeof value !== "function") {
    throw new TypeError(`${what} is a function that reads the time.`);
  }

  return value;
};

// A run's options with their defaults. `clock` is real time, for the
// record and its claim, `now` the business clock for the job's own
// decisions (The claim, "Clocks"). `runner` sets the lease. `drivers`
// are the outside services a job's steps reach (checkout's Square,
// PayPal and fetch), held in memory and never written.
export const options = ({
  clock = () => new Date(), now = businessNow, by = "site", env, mail,
  runner = "request", resume = false, drivers = {},
} = {}) => {
  if (!Object.hasOwn(LEASE, runner)) {
    throw new TypeError(`No runner ${runner}.`);
  }

  return {
    clock: timer(clock, "clock"), now: timer(now, "now"), by, env, mail,
    runner, resume, drivers: Object.freeze({ ...drivers }),
  };
};

// The options a step passes whole to a job it runs (`ctx.opts`): the
// runner and both clocks, never a park's pass.
export const passedOn = ({
  clock, now, by, env, mail, runner, drivers,
}) => Object.freeze({ clock, now, by, env, mail, runner, drivers });

const flatSafe = (subject) => {
  if (subject === null || typeof subject !== "object"
    || Object.values(subject).some((v) => !["string", "number"]
      .includes(typeof v))) {
    throw new TypeError("A job's subject is a flat object of strings and " +
      "numbers.");
  }

  return recordSafe(subject);
};

const TERM = new Set(["string", "number", "boolean"]);

const termsSafe = (terms) => {
  if (terms === null || typeof terms !== "object" || Array.isArray(terms)
    || Object.values(terms).some((v) => v !== null && !TERM.has(typeof v))) {
    throw new TypeError("A job's terms are a flat object of strings, " +
      "numbers, booleans and nulls.");
  }

  return recordSafe(terms);
};

// The record's key, subject and terms, checked before any write.
export const identify = (job, input) => {
  if (!MADE.has(job)) throw new TypeError("A job is made by defineJob.");

  return { key: keyWord(job.key(input)),
    subject: flatSafe(job.subject(input) ?? {}),
    terms: termsSafe(job.terms(input) ?? {}) };
};

// Whether two records' or inputs' fixed parts are the same.
export const same = (a, b) => JSON.stringify(a ?? {})
  === JSON.stringify(b ?? {});
