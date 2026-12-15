// The toy job the criteria tests of lib/job-base.mjs run on
// (docs/resumable-jobs.md, "Testing"), and what those tests share. The
// toy job holds an amount, charges a wallet (its `money` step) and
// tells a service outside the store (its `outside` step), which keeps
// one effect per idempotency key, as Square and Resend do.
//
// Every run is given `clock` and `now` as functions (The claim,
// "Clocks"). A test gives a time, which stands still, or a function.

import assert from "node:assert/strict";

import { addressHash } from "../netlify/functions/lib/address-key.mjs";
import { GUIDE } from "../netlify/functions/lib/alerts-guide.mjs";
import { testStores } from "../netlify/functions/lib/store.mjs";
import { faultyStore, mailbox } from "./job-kit.mjs";

// Loaded in each test, so each fails on its own while they are missing.
export const base = () => import("../netlify/functions/lib/job-base.mjs");
export const masks = () => import("../netlify/functions/lib/mask.mjs");
export const cli = () => import("../bin/jobs.mjs");

export const NOW = new Date("2026-12-15T15:00:00.000Z");
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const LEASE = {
  request: 12 * SECOND, jobs: 40 * SECOND, cli: 120 * SECOND,
};
export const at = (ms, from = NOW) => new Date(from.getTime() + ms);
export const ENV = {
  URL: "https://x", MAIL_DRIVER: "log", DEV_NOTIFICATIONS_EMAIL: "dev@x.com",
};

export const PAT = "pat.jobs@example.com";
export const SAM = "sam.jobs@example.com";
export const KIM = "kim.jobs@example.com";
export const LEE = "lee.jobs@example.com";
// A gift card code, as stored and as an email shows it.
export const CODE = "ABCDEFGHJKMNPQRS";
export const SHOWN = "ABCD-EFGH-JKMN-PQRS";
export const CARD = "2612-0001";
export const keyOf = (email) => addressHash(email);
export const KEY = keyOf(PAT);
export const PATH = `job/toy/${KEY}`;
export const inputOf = (email, to = "farm") => ({ email, to, amount: 500 });
export const INPUT = inputOf(PAT);
export const STEPS = ["hold", "charge", "notify"];
// The toy job's `rerun`, by its name.
export const rerunOf = (name) => `bin/nff ${name} redo <key>`;
// A wrong base may wait for good: each test fails instead.
export const ONE = { timeout: 10_000 };

// A time as the base takes it: a function, read at each use.
export const clockOf = (now) => (typeof now === "function" ? now : () => now);

// Both clocks at `now`, for the options of any call into the base.
export const times = (now) => ({ clock: clockOf(now), now: clockOf(now) });

// The world a toy job works on: its stores, its mail, the service
// outside, and what its steps did. The toy job reads the current one.
export const live = { w: null };

export const world = async (emails = [PAT]) => {
  const w = {
    stores: testStores(), box: mailbox(), sent: new Map(),
    ran: { hold: 0, charge: 0, notify: 0 }, again: {}, started: 0,
    released: 0, abandoned: 0, hooks: {},
  };

  // The records that legitimately hold each input, for `recall`.
  for (const email of emails) {
    await w.stores.customers.set(`toy/${keyOf(email)}`, inputOf(email));
  }
  await w.stores.customers.set("toy/wallet", { balance: 2_000, lines: [] });
  live.w = w;

  return w;
};

// A hook's answer is what its step hands back, if anything.
const hook = async (name, ctx) => {
  const fn = live.w.hooks[name];

  return fn ? fn(ctx) : undefined;
};

const charge = async ({ stores, input, state }) => {
  const wallet = await stores.customers.get("toy/wallet");

  if (wallet.lines.includes(keyOf(input.email))) return undefined;
  await stores.customers.set("toy/wallet", {
    balance: wallet.balance - state.amount,
    lines: [...wallet.lines, keyOf(input.email)],
  });

  return { charged: true };
};

const effects = {
  hold: async ({ stores, input, state }) => {
    await stores.customers.set(`toy/hold/${keyOf(input.email)}`,
      { amount: state.amount });
  },
  charge,
  // Under a key from the record, never from the clock.
  notify: async ({ input, record }) => {
    const key = `toy-${record.key}-${record.createdAt}`;

    if (!live.w.sent.has(key)) live.w.sent.set(key, keyOf(input.email));
  },
};

const step = (name, flags = {}) => ({
  name, ...flags,
  run: async (ctx) => {
    const { w } = live;

    w.ran[name] += 1;
    if (flags.outside || flags.money) {
      w.again[name] = [...w.again[name] || [], ctx.again];
    }

    const before = await hook(`before:${name}`, ctx);
    const out = await effects[name](ctx);

    await hook(`after:${name}`, ctx);

    return { out: out || {}, hand: before?.hand };
  },
});

// A guide entry for each of a toy job's own parks, which `defineJob`
// asks for (A job). A test may set its own first.
const guided = (name, parks) => {
  for (const reason of parks) {
    const kind = `job.${name}.${reason}`;

    if (!Object.hasOwn(GUIDE, kind)) {
      GUIDE[kind] = {
        means: `The ${name} job could not reach its service.`,
        action: "1. Run bin/nff jobs stuck and find the job. 2. Once the " +
          "service answers, run bin/nff jobs resume <name> <key>, or, " +
          "where it cannot rebuild the input, the rerun the alert names " +
          "with --resume. 3. If it should not finish, run bin/nff jobs " +
          "drop <name> <key>.",
      };
    }
  }
};

// The toy job, with any field of the definition given over.
export const toyJob = async (over = {}) => {
  const { Refuse, defineJob } = await base();
  const name = over.name || "toy";
  const parks = over.parks || ["unreachable"];

  guided(name, parks);

  return defineJob({
    name,
    key: ({ email }) => keyOf(email),
    subject: ({ to }) => ({ to }),
    recall: async (stores, record) => stores.customers.get(`toy/${record.key}`),
    rerun: rerunOf(name),
    parks,
    start: async (ctx) => {
      live.w.started += 1;

      const before = await hook("before:start", ctx);

      if ([...live.w.sent.values()].includes(keyOf(ctx.input.email))) {
        throw new Refuse("done");
      }

      return { out: { amount: ctx.input.amount }, hand: before?.hand };
    },
    steps: [
      step("hold"), step("charge", { money: true }),
      step("notify", { outside: true }),
    ],
    // The hold given back, unless the money moved: a rerun after the
    // end refuses in `start`, and must undo nothing.
    release: async ({ stores, input }) => {
      const { lines } = await stores.customers.get("toy/wallet");

      live.w.released += 1;
      if (lines.includes(keyOf(input.email))) return;
      await stores.customers.delete(`toy/hold/${keyOf(input.email)}`);
    },
    ...over,
  });
};

export const run = async (w, job, {
  now = NOW, clock = clockOf(now), runner = "request", input = INPUT,
  stores = w.stores, ...rest
} = {}) => (await base()).runJob(stores, job, input, {
  clock, now: clockOf(now), by: "tester", env: ENV, mail: w.box.mail,
  runner, ...rest,
});

export const recordOf = (w, email = PAT, name = "toy") =>
  w.stores.jobs.data.get(`job/${name}/${keyOf(email)}`) || null;

export const jobKeys = (w) => [...w.stores.jobs.data.keys()]
  .filter((k) => k.startsWith("job/"));

// The jobs' records not yet ended (When a record goes).
export const openKeys = (w) => jobKeys(w)
  .filter((k) => {
    const record = w.stores.jobs.data.get(k);

    return !record.end && !record.clearing;
  });

// How a job's record ended: its end mark's status, or null.
export const endOf = (w, email = PAT, name = "toy") =>
  recordOf(w, email, name)?.end?.status ?? null;

// How long a `clearing` mark holds claims off (When a record goes).
export const CLEARING = MINUTE;

// Another run's claim on the record at `path`, written past this run.
export const takenBy = async (store, path) => {
  const record = await store.get(path);
  const theirs = { ...record, claim: { ...record.claim,
    run: "another-run", n: 0, by: "site", until: at(2 * HOUR).toISOString(),
    ended: false,
  } };

  await store.set(path, theirs);

  return theirs;
};

export const sweepOf = (w, jobs, over = {}) => async (now) =>
  (await base()).resumeStalled(w.stores, jobs,
    { ...times(now), by: "jobs", env: ENV, mail: w.box.mail, ...over });

export const commandOf = (w, jobs, over = {}) => async (action, rest) =>
  (await cli()).jobsCommand(action, rest, {
    stores: w.stores, flags: {}, out: () => {}, ...times(at(HOUR)),
    by: "farmhand", env: ENV, mail: w.box.mail, jobs,
    confirm: async () => true, ...over,
  });

// The stores of `w` with each write to `path` by `methods` failing.
export const frozenAt = (w, path,
  methods = ["set", "create", "swap", "delete"]) => ({
  ...w.stores, jobs: faultyStore(w.stores.jobs, (method, key) =>
    (key === path && methods.includes(method) ? "throw" : null)),
});

// A seeded generator, so a failure names a case that comes back.
export const seeded = (seed) => {
  let s = seed >>> 0;

  return () => {
    s = (s + 0x6d2b79f5) >>> 0;

    let r = Math.imul(s ^ (s >>> 15), 1 | s);

    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;

    return ((r ^ (r >>> 14)) >>> 0) / 2 ** 32;
  };
};

export const pick = (random, list) =>
  list[Math.floor(random() * list.length)];

export const word = (random, length, chars) =>
  Array.from({ length }, () => pick(random, [...chars])).join("");

// A step that waits where it is told, until `free()`.
export const gate = () => {
  let free;
  let reached;
  const freed = new Promise((resolve) => {
    free = resolve;
  });
  const arrived = new Promise((resolve) => {
    reached = resolve;
  });

  return {
    arrived, free: () => free(),
    wait: async () => {
      reached();
      await freed;
    },
  };
};

export const failing = (message) => () => {
  throw new Error(message);
};

export const parsed = (lines) => lines.map((l) => {
  try {
    return JSON.parse(l);
  } catch {
    return { raw: l };
  }
});

export const textOf = (m) =>
  `${m.subject || ""}\n${m.text || ""}\n${m.html || ""}`;

// The farm's alerts of `kind`: their log lines and their emails.
export const alertsOf = (lines, sent, kind) => ({
  logged: parsed(lines).filter((l) => l.event === "alert" && l.kind === kind),
  mailed: sent.filter((m) => (m.subject || "").includes(kind)),
});

export const alertLines = (lines) =>
  parsed(lines).filter((l) => l.event === "alert");

// Asserts `text` holds no full address and no code, in any form.
export const holdsNeither = (text, what) => {
  const flat = text.toUpperCase().replace(/[\s_-]/g, "");

  for (const email of [PAT, SAM, KIM, LEE]) {
    for (const form of [email, encodeURIComponent(email)]) {
      assert.ok(!text.toLowerCase().includes(form), `${what} holds no address`);
    }
  }
  assert.ok(!flat.includes(CODE), `${what} holds no code`);
};
