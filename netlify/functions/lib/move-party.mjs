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
//
// Who holds an address is decided by the store, never by clocks: each
// move's `start` takes the party lock, `move-party/<hash>` in the jobs
// store, for each address it names (`takeParty`), and its last step,
// its `release` and the farm's drop let go of it (`freeParty`). The
// read above is the second line, for a move from before the lock.

import { addressHash } from "./address-key.mjs";
import { landingNow } from "./closed-address.mjs";
import { log } from "./log.mjs";

// The jobs that move an address, and those of them with a target. A
// live deletion is read first: its address is closing, whatever move
// it is landing there (criterion 22).
const MOVES = ["deletion", "rename", "merge"];
const INTO = ["rename", "merge"];

const live = (record) => Boolean(record && !record.end);
const pathOf = (record) => `job/${record.name}/${record.key}`;

// A move asking from its own `start` (`self`) holds its locks already,
// so another record still in its `start`, its answer not saved, lost
// them and is not a move. One whose `start` is saved passed it, a step
// begun or not (a merge's `freeze` writes no start mark).
const begun = (record) => Object.values(record.steps ?? {})
  .some((step) => step?.startedAt);
const saved = (record) => (record.state ?? null) !== null || begun(record);
const counts = (record, self) => live(record) && (!self || saved(record));
const targetOf = (record) => record.subject?.to ?? record.subject?.into;
const hashOf = (email) => addressHash(String(email || "").trim()
  .toLowerCase());

// The live move keyed on `hash`, other than the asker's own record and
// the deletion landing it (`skip`, its record's path), among `jobs`.
const keyedOn = async (stores, hash, { self, jobs, skip }) => {
  for (const job of MOVES.filter((name) => jobs.includes(name))) {
    const path = `job/${job}/${hash}`;
    const record = (self && path === pathOf(self)) || path === skip ? null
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
// deletion's address counts as one) or "to". A move run by a deletion's
// `land` passes over that deletion (`landingNow`).
// -> { job, role } or null when it is a party to none
export const liveMove = async (stores, email, {
  self = null, jobs = MOVES,
} = {}) => {
  if (!email || !stores.jobs) return null;

  const hash = hashOf(email);
  const opts = { self, jobs, skip: landingNow() };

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

// The party lock on an address: `move-party/<hash>`, holding the path
// and `createdAt` of the job record that took it and the address's
// role in that move, "from" or "to".
const lockKey = (hash) => `move-party/${hash}`;
const lockOf = (record, role) => ({ path: pathOf(record),
  createdAt: record.createdAt, job: record.name, role });
const isMine = (lock, record) => lock?.path === pathOf(record)
  && lock.createdAt === record.createdAt;

// Whether the lock's holder is still the move that took it: its record
// stands with no end mark and the same `createdAt`, and it holds while
// a run's lease on it lasts, while it is parked (as a deletion parked
// `no-secret` at its `start` is), and from the moment its `start` is
// saved until its end, whatever its lease says.
// Two renames into one address are decided by its customer record,
// as before the lock: a rename into it whose `record` step has not
// written, with no run on it, gives way to another rename into it,
// whose `record` step then makes the record or is refused `taken`.
const claimed = (record, clock) => !record.claim?.ended
  && Date.parse(record.claim?.until) > clock().getTime();
const renamesInto = (lock, record, asker) => lock.job === "rename"
  && lock.role === "to" && asker.job === "rename" && asker.role === "to"
  && !record.steps?.record?.doneAt;
const ours = (record, lock) => live(record)
  && record.createdAt === lock.createdAt;
const holding = (record, lock, { clock, asker }) => ours(record, lock)
  && (claimed(record, clock) || Boolean(record.parked)
    || (saved(record) && !renamesInto(lock, record, asker)));

// A holder still inside its `start`, its lease lapsed by the taker's
// clock: its record ended `unstarted` by a swap on the etag read, so
// its own save of `start`, a swap under its claim, fails and it writes
// nothing more. -> the record ended, or null when there was none to
// end; false when the swap lost
const endStart = async (stores, held, { lock, clock, by }) => {
  if (!held || !ours(held.value, lock) || saved(held.value)
    || held.value.parked) return null;

  const at = clock().toISOString();
  const record = { ...held.value, updatedAt: at,
    end: { status: "ended", reason: "unstarted", at },
    claim: { ...held.value.claim, n: held.value.claim.n + 1, until: at,
      ended: true } };

  if (!await stores.jobs.swap(lock.path, record, held.etag)) return false;
  log.info({ event: "job.ended", job: record.name, key: record.key,
    step: "start", reason: "unstarted", by });

  return record;
};

// The lock at `key`, found held by another, taken over by swap when
// its holder has finished or is ended here inside its `start`. The
// ended holder's other locks go with it. -> null when taken, the live
// holder, or false when a swap lost
const takeOver = async (stores, found, { key, lock, clock }) => {
  const held = await stores.jobs.getTagged(found.value.path)
    .catch(() => null);

  if (held && holding(held.value, found.value, { clock, asker: lock })) {
    return found.value;
  }

  const ended = await endStart(stores, held,
    { lock: found.value, clock, by: lock.path });

  if (ended === false || !await stores.jobs.swap(key, lock, found.etag)) {
    return false;
  }
  if (ended) await freeParty(stores, ended);

  return null;
};

// The lock made new. -> null, or false when another made it first
const made = async (stores, key, lock) =>
  (await stores.jobs.create(key, lock) ? null : false);

// A lock found: kept when it is the record's own or the landing
// deletion's, else taken over. -> as takeOver
const keptOrTaken = (stores, found, { key, lock, record, clock }) =>
  (isMine(found.value, record) || found.value.path === landingNow()
    ? null : takeOver(stores, found, { key, lock, clock }));

// One address's lock taken for `record`: made new, kept as its own, or
// taken over from a holder that has finished or is still inside its
// `start` with its lease lapsed. A swap that loses reads the holder
// once more. The lock of the deletion landing this move (`landingNow`)
// is passed over and left as it is.
// -> null when held or passed over, or the live holder
const takeOne = async (stores, hash, record, { role, clock }) => {
  const key = lockKey(hash);
  const lock = lockOf(record, role);

  if (await stores.jobs.create(key, lock)) return null;
  for (let read = 0; read < 2; read += 1) {
    const found = await stores.jobs.getTagged(key);
    const taken = found
      ? await keptOrTaken(stores, found, { key, lock, record, clock })
      : await made(stores, key, lock);

    if (taken !== false) return taken;
  }

  return { job: (await stores.jobs.get(key))?.job ?? record.name,
    role: "from" };
};

// The locks of `parties`, `[email, role]` each, taken for the job
// record `record` in the order of their hashes, `clock` the run's. A
// move that takes one and loses the next lets go of the first. -> null
// when every one is held, or the first live holder met:
// { side, job, role }, `side` the index of its address in `parties`
const sorted = (parties) => parties.map(([email, role], side) => ({
  hash: hashOf(email), role, side,
})).sort((a, b) => (a.hash < b.hash ? -1 : Number(a.hash > b.hash)));

// The locks on `hashes` that `record` holds, deleted.
const letGo = async (stores, record, hashes) => {
  for (const hash of hashes) {
    const key = lockKey(hash);

    if (isMine(await stores.jobs.get(key).catch(() => null), record)) {
      await stores.jobs.delete(key);
    }
  }
};

export const takeParty = async (stores, record, parties, {
  clock = () => new Date(),
} = {}) => {
  const tried = [];

  try {
    for (const { hash, role, side } of sorted(parties)) {
      tried.push(hash);

      const holder = await takeOne(stores, hash, record, { role, clock });

      if (holder) {
        await letGo(stores, record, tried);

        return { side, job: holder.job, role: holder.role };
      }
    }
  } catch (error) {
    // A write that failed lets go of what this start took, so the
    // address waits on no start that cannot go on.
    await letGo(stores, record, tried).catch(() => {});
    throw error;
  }

  return null;
};

// Every lock `record` holds deleted: on its address and its target's.
export const freeParty = async (stores, record) => {
  if (!record || !stores.jobs) return;
  await letGo(stores, record, [record.key, targetOf(record)]
    .filter(Boolean));
};

// Throws when the record at `record`'s path is no longer `record`:
// ended by a taker while its `start` ran, or made again.
const stillOurs = async (stores, record) => {
  const now = await stores.jobs.get(pathOf(record)).catch(() => null);

  if (!live(now) || now.createdAt !== record.createdAt) {
    throw new Error("This move's record ended while its start ran. " +
      "Nothing changed.");
  }
};

// `read` run under the party lock of `parties` for the job record
// `record`, the lock taken first. A refusal names the live holder met
// (`refuse(party)`). A `read` that throws lets go of the lock, so a
// start that cannot go on holds no address, and so does a start whose
// record a taker ended meanwhile, so no lock outlives it.
// -> what `read` gives
export const underParty = async (stores, record, parties, {
  refuse, read, clock,
}) => {
  refuse(await takeParty(stores, record, parties, { clock }));
  try {
    const value = await read();

    await stillOurs(stores, record);

    return value;
  } catch (error) {
    await freeParty(stores, record).catch(() => {});
    throw error;
  }
};

// A live move whose `start` never saved, with no run on it by
// `clock` and not parked, ended `unstarted` by a swap on its etag as a
// taker ends one, its locks let go: what a deletion's `land` does with
// a dead move, rather than land it (Account deletion, criterion 23).
// -> true when it is ended or gone, null while a run or a park holds
// it or its `start` saved, false when the swap lost
export const endUnstarted = async (stores, record, { clock, by }) => {
  const held = await stores.jobs.getTagged(pathOf(record))
    .catch(() => null);

  if (!held || !live(held.value)
    || held.value.createdAt !== record.createdAt) return true;
  if (claimed(held.value, clock)) return null;

  const ended = await endStart(stores, held,
    { lock: lockOf(record, null), clock, by });

  if (ended === false) return false;
  if (!ended) return null;
  await freeParty(stores, ended);

  return true;
};

// Every live rename or merge record `email` is a party to, the one
// keyed on it and each whose target it is: what a deletion's `land`
// finishes first, the matrix's column "delete". -> the records
export const liveMoves = async (stores, email) => {
  if (!email || !stores.jobs) return [];

  const hash = hashOf(email);
  const found = [];

  for (const job of INTO) {
    const own = await stores.jobs.get(`job/${job}/${hash}`)
      .catch(() => null);

    if (live(own)) found.push(own);
    for (const { key } of await stores.jobs.list(`job/${job}/`)) {
      const record = await stores.jobs.get(key).catch(() => null);

      if (live(record) && record.key !== hash
        && targetOf(record) === hash) found.push(record);
    }
  }

  return found;
};

// The farm's words for a move refused because `email` is a party to a
// live rename or merge (a draft for James).
export const runningWords = (email, job) => `${email} is part of a ${
  job} that is still running. Finish it first: bin/nff jobs stuck lists ` +
  "it. Nothing changed.";
