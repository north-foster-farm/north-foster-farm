// The jobs run's look at every resumable job's record
// (docs/resumable-jobs.md, "The jobs run" and "When a record goes"):
// each one nobody holds is finished past its `ending`, abandoned when
// due, resumed when its job can rebuild the input, or told once as
// stuck, and each end mark over an hour old is cleared. And
// `bin/nff jobs drop`, a person's end to one. lib/job-base.mjs is the
// API.

import {
  claim, letGo, live, marked, pathOf, stamp, standsAt, tell,
} from "./job-record.mjs";
import {
  fence, messageOf, moneyStarted, park,
} from "./job-end.mjs";
import { onRecord, wantOf } from "./job-recall.mjs";
import { ride } from "./job-run.mjs";
import { CLEARING_MS, keyWord, options, wordOf } from "./job-words.mjs";
import { log } from "./log.mjs";

// No record starts after this much of the clock, so the run stays
// inside its 30 s and the next run takes the rest.
const BUDGET = 10_000;

// How long an end mark stays before the sweep clears it.
const HOUR = 60 * 60_000;

const ageOf = (iso, ctx) => ctx.opts.clock().getTime() - Date.parse(iso);

// `toldAt` swapped in on the etag read, with no claim, and the farm
// told once that took, so a job a run has just claimed is not told.
const toldOnce = async (ctx, { path, found }, job, reason) => {
  const record = found.value;
  const told = await ctx.stores.jobs.swap(path,
    { ...record, toldAt: stamp(ctx.opts) }, found.etag);

  if (told) {
    await tell({ stores: ctx.stores, job, record, opts: ctx.opts }, reason,
      { step: standsAt(record, ctx.named.get(record.name)) });
  }

  return told;
};

// A record of a job this version of the site does not define: reported
// on every run, and told once.
const unknown = async (ctx, seen) => {
  const record = seen.found.value;

  if (!record.toldAt && !live(record, ctx.opts.clock)) {
    await toldOnce(ctx, seen, { name: record.name }, "unknown-job");
  }

  ctx.report.unknown.push({ name: record.name, key: record.key });

  return null;
};

const stuckDue = (ctx, job, record) => !job.abandon && !record.toldAt
  && ageOf(record.updatedAt, ctx) > job.stuckAfter;

// A job no run can finish by itself, told once when it is stuck.
const stuck = async (ctx, seen, job) => {
  const record = seen.found.value;
  const told = stuckDue(ctx, job, record)
    && await toldOnce(ctx, seen, job, "stuck");

  return told ? "told" : null;
};

// The claim let go when the record gave no input, `toldAt` with it
// when the job is stuck, and the farm told once that write took.
const letGoTold = async (ctx, held) => {
  const due = stuckDue(ctx, held.job, held.record);
  const freed = await letGo(held, { updatedAt: held.record.updatedAt,
    ...(due ? { toldAt: stamp(ctx.opts) } : {}) });

  if (!freed || !due) return null;
  await tell(freed, "stuck", { step: standsAt(freed.record, freed.job) });

  return "told";
};

// A claim lost to another run, before or during this one, leaves the
// record in `left` for the next run. A record that ended or parked
// meanwhile counts nowhere.
const COUNTS = { abandoned: "abandoned", busy: "left" };

const countOf = (result) => COUNTS[result.status] || "resumed";

// The claim, or null with `count` what the sweep counts instead.
const claimed = async (ctx, job, want) => {
  const got = await claim(ctx.stores, job, want, ctx.opts);

  return got.held ? { held: got.held }
    : { count: got.status === "busy" ? "left" : null };
};

// Claimed and run on: its `ending` finished, or its input recalled.
const recalled = async (ctx, job, record) => {
  const { held, count } = await claimed(ctx, job, wantOf(record));

  if (!held) return count;

  const result = await onRecord(held);

  return result ? countOf(result) : letGoTold(ctx, held);
};

// Claimed past any park, `ending` written, then its own `abandon` run.
// Past its money a record is never abandoned: it parks `refused-late`,
// the farm told once, nothing given back and the record kept.
const abandoned = async (ctx, job, record) => {
  const { held, count } = await claimed(ctx, job,
    { ...wantOf(record), pastPark: true });

  if (!held) return count;
  if (!moneyStarted(held)) {
    return countOf(await ride(held, "abandon", null, (run) =>
      fence(run, "abandon", { reason: "abandoned", detail: {} })));
  }

  const result = await ride(held, standsAt(held.record, job), null,
    (run) => park(run, "refused-late", { refused: "abandoned" }));

  return result.status === "parked" ? "told" : countOf(result);
};

// Due to be abandoned, parked or not, unless an `ending` is already
// written, which its own hook finishes, or it is parked `refused-late`,
// which only a record past its money is, or for one of the job's own
// `parks`, each waiting for a person who has been told (2026-12-16,
// round 2 of #1078: a job's own park was parked again `refused-late`).
// A record a late retry passed (`latePassed`) is not due again either.
const abandonDue = (ctx, job, record) => Boolean(job.abandon)
  && !record.ending && record.parked?.reason !== "refused-late"
  && !job.parks.includes(record.parked?.reason) && !record.latePassed
  && ageOf(record.createdAt, ctx) > job.abandon.after;

// A job's `recallAfter` holds the sweep off a record until its last
// write is that old, so a caller still at work is never raced.
const recallDue = (ctx, job, record) => Boolean(job.recall)
  && ageOf(record.updatedAt, ctx) >= job.recallAfter;

const due = (ctx, seen, job) => {
  const record = seen.found.value;

  if (abandonDue(ctx, job, record)) return abandoned(ctx, job, record);
  if (record.parked) return null;
  if (record.ending) return recalled(ctx, job, record);
  if (job.recall) return recallDue(ctx, job, record) ? recalled(ctx, job,
    record) : null;

  return stuck(ctx, seen, job);
};

const sweepRecord = async (ctx, path) => {
  const found = await ctx.stores.jobs.getTagged(path);
  const record = found?.value;
  const job = record && ctx.named.get(record.name);

  if (!record) return null;
  if (marked(record)) {
    ctx.marked.push({ path, found });

    return null;
  }
  if (!job) return unknown(ctx, { path, found });
  if (live(record, ctx.opts.clock)) return null;

  return due(ctx, { path, found }, job);
};

const spent = (ctx) => ctx.opts.clock().getTime() - ctx.started;

// An end mark over an hour old, or a `clearing` mark older than
// CLEARING_MS (a lost delete), swapped on its etag for a fresh
// `clearing` mark, then deleted, the delete sending nothing after the
// budget. For CLEARING_MS a claim answers busy, so the delete, however
// late it lands, removes only the mark.
const clear = async (ctx, { path, found }) => {
  const record = found.value;
  const old = record.clearing ? ageOf(record.clearing, ctx) > CLEARING_MS
    : ageOf(record.end.at, ctx) > HOUR;

  if (!old || !await ctx.stores.jobs.swap(path,
    { ...record, clearing: stamp(ctx.opts) }, found.etag)) {
    return null;
  }
  await ctx.stores.jobs.delete(path, { within: BUDGET - spent(ctx) });

  return null;
};

// One record, whose fault is the report's and stops no other.
const guarded = async (ctx, path, work) => {
  try {
    const swept = await work();

    if (swept) ctx.report[swept] += 1;
  } catch (error) {
    const [, name, key] = path.split("/");
    const message = messageOf(error);

    ctx.report.errors.push({ name, key, error: message });
    log.error({ event: "job.sweep_failed", job: name, key, error: message });
  }
};

// Each item worked in turn until the budget is spent. -> whether all
// were, the rest counted as left for the next run.
const within = async (ctx, items, work) => {
  for (const [i, item] of items.entries()) {
    if (spent(ctx) >= BUDGET) {
      ctx.report.left += items.length - i;

      return false;
    }
    await guarded(ctx, item.path, () => work(item));
  }

  return true;
};

const listed = (ctx) => ctx.stores.jobs.list("job/").catch((error) => {
  ctx.report.errors.push({ name: "jobs", key: "list",
    error: messageOf(error) });

  return [];
});

// -> { resumed, abandoned, told, unknown, errors, left }: counts, but
// `unknown` and `errors` list each record, and `left` counts those the
// budget or another run's claim left for the next run. Never rejects. Clearing
// comes last.
export const resumeStalled = async (stores, jobs, opts = {}) => {
  const ctx = {
    stores, named: new Map(jobs.map((job) => [job.name, job])),
    opts: options({ ...opts, runner: "jobs" }), marked: [],
    report: { resumed: 0, abandoned: 0, told: 0, unknown: [], errors: [],
      left: 0 },
  };
  const paths = (await listed(ctx)).map(({ key }) => ({ path: key }));

  ctx.started = ctx.opts.clock().getTime();
  if (await within(ctx, paths, ({ path }) => sweepRecord(ctx, path))) {
    await within(ctx, ctx.marked, (seen) => clear(ctx, seen));
  } else {
    ctx.report.left += ctx.marked.length;
  }

  return ctx.report;
};

// The record as a drop ends it: its end mark, its claim let go.
const dropped = (record, clock) => {
  const at = clock().toISOString();

  return { ...record, updatedAt: at,
    end: { status: "dropped", reason: "dropped", at },
    claim: { ...record.claim, until: at, ended: true } };
};

// `bin/nff jobs drop`: the record ended by its end mark on its etag,
// which the sweep clears later, and nothing it did undone. -> the
// record, or null.
export const dropJob = async (stores, name, key, {
  by, clock = () => new Date(),
} = {}) => {
  const path = pathOf(wordOf(name, "A job's name"), keyWord(key));
  const found = await stores.jobs.getTagged(path);
  const record = found?.value;

  if (!record || marked(record)) return null;
  if (live(record, clock)) {
    throw new Error(`The ${name} job ${key} is running until ${
      record.claim.until}. Try again after that.`);
  }
  if (!await stores.jobs.swap(path, dropped(record, clock), found.etag)) {
    throw new Error(`The ${name} job ${key} changed as it was dropped. ` +
      "Run the drop again.");
  }
  log.info({ event: "job.dropped", job: name, key, by,
    step: standsAt(record), parked: record.parked?.reason ?? null,
    tries: record.tries, steps: record.steps, state: record.state });

  return record;
};
