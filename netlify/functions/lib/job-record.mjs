// The record of a resumable job and the claim on it
// (docs/resumable-jobs.md, "The record" and "The claim"): one record
// per job, `job/<name>/<key>` in the jobs store, held by one run at a
// time, and the alert a person acts on. lib/job-base.mjs is the API,
// lib/job-run.mjs runs a job's steps on this record.

import { createHash, randomUUID } from "node:crypto";

import { alert } from "./health.mjs";
import { fenceOf, fencedDrivers, fencedMail, fencedStores } from
  "./job-fence.mjs";
import { log } from "./log.mjs";
import {
  CLEARING_MS, LEASE, keyWord, passedOn, same, wordOf,
} from "./job-words.mjs";
import { exposed, maskText } from "./mask.mjs";

// Reads of a record lost to another run's write before giving up.
const CLAIM_TRIES = 3;

export const pathOf = (name, key) => `job/${name}/${key}`;

export const stamp = (opts) => opts.clock().toISOString();

const after = (opts, ms) => new Date(opts.clock().getTime() + ms)
  .toISOString();

// Whether the record carries the end mark or the sweep's `clearing`
// mark, either of which a reader takes as gone (When a record goes).
export const marked = (record) => Boolean(record.end || record.clearing);

// Whether a run may still be working the record.
export const live = (record, clock) => !marked(record) && !record.claim.ended
  && Date.parse(record.claim.until) > clock().getTime();

export const stepsOf = (job, state) => (typeof job.steps === "function"
  ? job.steps(state) : job.steps);

// The first step the record has not marked done, or null.
export const nextStep = (job, record) => (record.state === null ? null
  : stepsOf(job, record.state).find((s) => !record.steps[s.name]?.doneAt)
    || null);

// The step a record stands at: where it parked, else the next one to
// run, else (with no definition to read) where it last failed.
export const standsAt = (record, job = null) => {
  if (record.parked) return record.parked.step;
  if (record.state === null) return "start";
  if (!job) return record.errors.at(-1)?.step ?? null;

  return nextStep(job, record)?.name ?? "finish";
};

const frozen = (value) => {
  if (value !== null && typeof value === "object") {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }

  return value;
};

export const copyOf = (value) => frozen(structuredClone(value));

// A step's `renew` (property 33) is its run's own. Anywhere else it
// is a fault in the job.
const NO_RENEW = async () => {
  throw new TypeError("Only a step's run may renew its claim.");
};

// What a fenced job's steps write and call through: its stores but the
// jobs', its drivers' fetch and its mail, each past the fence first
// (property 38, lib/job-fence.mjs). A job without `fence: true` is given
// them as they are.
const reachOf = (held) => {
  const { stores, opts } = held;

  if (held.job.fence !== true) {
    return { stores, mail: opts.mail, drivers: opts.drivers };
  }

  const fence = fenceOf(held);

  return { stores: fencedStores(stores, fence),
    mail: fencedMail(opts.mail, fence),
    drivers: fencedDrivers(opts.drivers, fence), fence };
};

// What a job's own functions are given (docs/resumable-jobs.md, "A
// job"), frozen. The input is held in memory only.
export const contextOf = (held, input, again = false, renew = NO_RENEW) =>
  Object.freeze({
    ...reachOf(held), input, state: copyOf(held.record.state),
    record: copyOf(held.record), now: held.opts.now(),
    clock: held.opts.clock, opts: passedOn(held.opts), by: held.opts.by,
    env: held.opts.env, runner: held.opts.runner,
    again, resumed: held.resumed, passed: held.passed === true,
    passedFrom: held.passed === true ? held.prior?.parked?.reason ?? null
      : null,
    passedPark: held.passed === true ? copyOf(held.prior?.parked ?? null)
      : null,
    renew,
  });

// A write whose answer may be lost reaches here as a throw: made when
// the record now holds this run's own value, which its claim's `run`
// and `n` make unique. -> whether it was made.
const settled = async (jobs, path, value, write) => {
  try {
    return (await write()) !== false;
  } catch (error) {
    const stored = await jobs.get(path);

    if (JSON.stringify(stored) === JSON.stringify(value)) return true;
    throw error;
  }
};

// The record read back after a write, with the etag the next one needs
// (the store's swap gives none), while the claim is still this run's.
const readBack = async (held, value) => {
  const found = await held.stores.jobs.getTagged(held.path);
  const mine = found?.value.claim?.run === value.claim.run
    && found.value.claim.n === value.claim.n;

  return mine ? { ...held, record: found.value, etag: found.etag } : null;
};

// A change to the record under the claim, which renews the lease from
// the clock. -> the claim still held, or null when another run has it.
export const write = async (held, change) => {
  const { stores, path, record, opts } = held;
  const value = {
    ...record, updatedAt: stamp(opts), ...change,
    claim: {
      ...record.claim, n: record.claim.n + 1,
      until: after(opts, LEASE[opts.runner]), ...change.claim,
    },
  };
  const made = await settled(stores.jobs, path, value,
    () => stores.jobs.swap(path, value, held.etag));

  return made ? readBack(held, value) : null;
};

// The change made and the claim let go, so the next run need not wait
// out the lease.
export const letGo = (held, change = {}) => write(held, {
  ...change, claim: { until: after(held.opts, 0), ended: true },
});

// The end mark, written under the claim (When a record goes). A reader
// takes the record as gone from here, and the next claim writes a
// fresh one over it. No run deletes: only the sweep does.
export const markEnd = (held, status, reason) => letGo(held, {
  end: { status, reason, at: stamp(held.opts) },
});

const claimOf = (opts) => ({
  run: randomUUID(), n: 0, by: opts.by,
  until: after(opts, LEASE[opts.runner]), ended: false,
});

const fresh = ({ job, opts }, ident) => ({
  v: 1, name: job.name, key: ident.key, subject: ident.subject,
  terms: ident.terms, state: null, steps: {}, claim: claimOf(opts),
  tries: 0, errors: [], parked: null, toldAt: null, ending: null,
  end: null, clearing: null,
  createdAt: stamp(opts), updatedAt: stamp(opts),
});

// A fresh record, made new or over a marked one on its etag.
const place = async (base, ident, found) => {
  const { jobs } = base.stores;
  const value = fresh(base, ident);
  const made = await settled(jobs, base.path, value, () => (found
    ? jobs.swap(base.path, value, found.etag)
    : jobs.create(base.path, value)));

  return made ? readBack({ ...base, resumed: false }, value) : null;
};

// A takeover of a claim not let go is logged, and so is a run that
// passes a park.
const noteClaim = ({ job, opts }, record) => {
  const fields = { job: job.name, key: record.key, by: opts.by,
    step: standsAt(record, job) };

  if (opts.resume) {
    const before = { parked: record.parked?.reason ?? null,
      tries: record.tries };

    log.info({ event: "job.resumed", ...fields, before,
      after: record.parked ? { parked: null, tries: 0 } : before });
  }
  if (!record.claim.ended) {
    log.warn({ event: "job.taken_over", ...fields, heldBy: record.claim.by });
  }
};

// Whether this run is its job's own caller retrying past `refused-late`
// (A retry past `refused-late`): a request whose terms are the
// record's, so its money step resends the same idempotency keys.
const lateRetry = ({ job, opts }, record, want) => job.lateRetry === true
  && record.parked?.reason === "refused-late" && opts.runner === "request"
  && want.input !== null && same(record.terms, want.ident.terms);

// What the claiming write clears: a park passed by the farm, its tries
// with it, or one passed by the caller's late retry, which also sets
// `latePassed`. A job not parked keeps its tries.
const passing = (base, record, want) => {
  if (base.opts.resume && record.parked) return { parked: null, tries: 0 };
  if (lateRetry(base, record, want)) {
    return { parked: null, tries: 0, latePassed: stamp(base.opts) };
  }

  return {};
};

// This run's claim swapped in, which clears a park, and its tries with
// it, when the run passes one. Its `updatedAt` stays, so a claim alone
// never makes a stuck job look fresh. The record as found is kept as
// `prior`, so a run that then finds nothing to do can put a park back,
// and `passed` says whether this run passed a park (`ctx.passed`).
const takeOver = async (base, found, want) => {
  const { opts } = base;
  const value = {
    ...found.value, claim: claimOf(opts),
    ...passing(base, found.value, want),
  };
  const made = await settled(base.stores.jobs, base.path, value,
    () => base.stores.jobs.swap(base.path, value, found.etag));

  if (!made) return null;
  noteClaim(base, found.value);

  return readBack({ ...base, resumed: true, prior: found.value,
    passed: Boolean(opts.resume && found.value.parked) }, value);
};

const iso = (ms) => new Date(ms).toISOString();

const OTHER = Object.freeze({
  status: "refused", reason: "other", detail: {}, hand: {},
});

// A `clearing` mark holds claims off for CLEARING_MS, after which its
// delete was lost and a claim may write over it.
const clearingVerdict = (record, opts) => {
  const until = Date.parse(record.clearing) + CLEARING_MS;

  return until > opts.clock().getTime()
    ? { status: "busy", until: iso(until) } : { replace: true };
};

// Whether a record goes on with this input (The claim, 6).
const carriesOn = (job, record, input) => input === null
  || record.ending !== null || job.matches(record, input);

// Why a run may not claim the record, `replace` for a marked one it
// may write afresh, or null to take it over (The claim, 2 to 7). The
// sweep's abandon passes a park (`want.pastPark`) and clears nothing.
const judge = ({ job, opts }, record, want) => {
  if (record.clearing) return clearingVerdict(record, opts);
  if (record.end) return { replace: true };
  if (!same(record.subject, want.ident.subject)) return { ...OTHER };
  if (record.parked && !opts.resume && !want.pastPark
    && !lateRetry({ job, opts }, record, want)) {
    return { status: "parked", reason: record.parked.reason,
      step: record.parked.step };
  }
  if (!carriesOn(job, record, want.input)) return { ...OTHER };

  return live(record, opts.clock)
    ? { status: "busy", until: record.claim.until } : null;
};

const attempt = async (base, want) => {
  const found = await base.stores.jobs.getTagged(base.path);
  const verdict = found ? judge(base, found.value, want) : { replace: true };

  if (verdict?.status) return verdict;
  // A run from the record alone never starts a fresh one.
  if (verdict && want.input === null) return { status: "gone" };

  const held = verdict ? await place(base, want.ident, found)
    : await takeOver(base, found, want);

  return held && { held };
};

// The claim for one run of `job` on the record `want.ident` names (its
// key and subject), `want.input` null for a run that starts from the
// record. -> { held } or the answer the caller returns as it is.
// Nothing waits: a run that may not claim steps back at once.
export const claim = async (stores, job, want, opts) => {
  const base = { stores, job, path: pathOf(job.name, want.ident.key), opts };

  for (let i = 0; i < CLAIM_TRIES; i += 1) {
    const got = await attempt(base, want);

    if (got) return got;
  }

  return { status: "busy", until: null };
};

const masked = (detail) => JSON.parse(maskText(JSON.stringify(detail)));

// The mute string hashed for the email's idempotency key, which a
// key's slash and length would not suit (the outbox stores by it).
const refOf = (mute) => createHash("sha256").update(mute).digest("hex")
  .slice(0, 16);

// One alert of kind `job.<name>.<reason>` (The alert): the job, its
// key, the step, its rerun and the park's detail, masked, and never an
// error's text. Held an hour for this kind and key alone.
// A job's `facts` for its alert (property 34): a flat object of
// strings, numbers and nulls, shown nowhere but the alert. One that
// throws, is not flat, or shows an address or a code is left out, and
// the alert says so.
const FLAT = new Set(["string", "number"]);

const factsOf = async (job, stores, record) => {
  if (!job.facts) return {};

  let found;

  try {
    found = await job.facts(stores, copyOf(record));
  } catch {
    return { facts: "left out: they could not be read" };
  }

  const flat = found && typeof found === "object" && !Array.isArray(found)
    && Object.values(found).every((v) => v === null || FLAT.has(typeof v));

  if (!flat) return { facts: "left out: they were not flat" };
  if (exposed(JSON.stringify(found))) {
    return { facts: "left out: they showed an address or a code" };
  }

  return found;
};

// What an alert of `reason` for `record` carries, and how it is sent:
// { detail, options } for health.alert, `opts` the run's `env`, `mail`
// and `clock`. A job's own notice outside its parks (`notices`) is
// raised with it under its kind as written, so the guide's scan sees
// it.
export const noticeOf = async ({ job, stores, record, opts }, reason,
  detail = {}) => {
  const mute = `job.${job.name}.${reason}/${record.key}`;
  const facts = await factsOf(job, stores, record);
  const rerun = Object.hasOwn(job.reruns ?? {}, reason)
    ? job.reruns[reason] : job.rerun;

  return {
    detail: masked({
      job: job.name, key: record.key, ...facts, ...detail,
      ...(rerun ? { rerun } : {}),
    }),
    options: { env: opts.env, mail: opts.mail, now: opts.clock(), mute,
      ref: refOf(mute), heldFor: "for this job and key" },
  };
};

export const tell = async (held, reason, detail) => {
  const kind = `job.${held.job.name}.${reason}`;
  const { detail: told, options } = await noticeOf(held, reason, detail);

  await alert(held.stores, kind, told, options);
};

// The record of an unfinished job, or null: a marked one reads as gone.
export const readJob = async (stores, name, key) => {
  const record = await stores.jobs.get(pathOf(wordOf(name, "A job's name"),
    keyWord(key)));

  return record && !marked(record) ? record : null;
};
