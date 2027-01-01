// One move at a time per address (docs/resumable-jobs.md, "Merge",
// criterion 27, which the rename's criterion 37 holds too): an address
// that is a party to a live move, the source or the target of a rename,
// a merge or a deletion, from the job's first write until its end mark,
// parked included, cannot become a party to another. The one check
// for all three jobs' `start`: the live records keyed on the address,
// then every live rename or merge whose `subject.to` or `subject.into`
// is its hash. A ledger's marks for a freeze from before the base are
// the freeze's own check (lib/credit.mjs checkFreeze). It imports no
// job code, so each job can call it.

import { addressHash } from "./address-key.mjs";

// The jobs that move an address, and those of them with a target.
const MOVES = ["rename", "merge", "deletion"];
const INTO = ["rename", "merge"];

const live = (record) => Boolean(record && !record.end);
const pathOf = (record) => `job/${record.name}/${record.key}`;

// Of two starts at once, each finding the other's new record, the one
// made later (by `createdAt`, then path) gives way: a record still in
// its own `start`, no step begun, that is younger than the asker's is
// not yet a move. One that has begun a step passed its `start`.
const begun = (record) => Object.values(record.steps ?? {})
  .some((step) => step?.startedAt);
const younger = (record, self) => record.createdAt > self.createdAt
  || (record.createdAt === self.createdAt && pathOf(record) > pathOf(self));
const counts = (record, self) => live(record) && (!self || begun(record)
  || !younger(record, self));
const targetOf = (record) => record.subject?.to ?? record.subject?.into;
const hashOf = (email) => addressHash(String(email || "").trim()
  .toLowerCase());

// The live move keyed on `hash`, other than the asker's own record,
// among `jobs`.
const keyedOn = async (stores, hash, { self, jobs }) => {
  for (const job of MOVES.filter((name) => jobs.includes(name))) {
    const path = `job/${job}/${hash}`;
    const record = self && path === pathOf(self) ? null
      : await stores.jobs.get(path).catch(() => null);

    if (counts(record, self)) return { job, role: "from" };
  }

  return null;
};

// The live move whose target is `hash`, other than the asker's own
// record, among `jobs`.
const into = async (stores, hash, { self, jobs }) => {
  for (const job of INTO.filter((name) => jobs.includes(name))) {
    for (const { key } of await stores.jobs.list(`job/${job}/`)) {
      const record = self && key === pathOf(self) ? null
        : await stores.jobs.get(key);

      if (counts(record, self) && targetOf(record) === hash) {
        return { job, role: "to" };
      }
    }
  }

  return null;
};

// The live move `email` is a party to, the asking job's own record
// (`self`, as its `start` reads it) aside, among `jobs` (every moving
// job by default): `job` its name and `role` the address's, "from" (a
// deletion's address counts as one) or "to".
// -> { job, role } or null when it is a party to none
export const liveMove = async (stores, email, {
  self = null, jobs = MOVES,
} = {}) => {
  if (!email || !stores.jobs) return null;

  const hash = hashOf(email);
  const opts = { self, jobs };

  return await keyedOn(stores, hash, opts) ?? into(stores, hash, opts);
};

// The first of `addresses` that is a party to a live move, with that
// move, each address with its own options (`liveMove`'s), or `opts`.
// -> { side, job, role }, `side` its index, or null
export const partyOf = async (stores, addresses, opts = {}) => {
  for (const [side, item] of addresses.entries()) {
    const [email, own] = Array.isArray(item) ? item : [item, {}];
    const found = await liveMove(stores, email, { ...opts, ...own });

    if (found) return { side, ...found };
  }

  return null;
};

// The farm's words for a move refused because `email` is a party to a
// live rename or merge (a draft for James).
export const runningWords = (email, job) => `${email} is part of a ${
  job} that is still running. Finish it first: bin/nff jobs stuck lists ` +
  "it. Nothing changed.";
