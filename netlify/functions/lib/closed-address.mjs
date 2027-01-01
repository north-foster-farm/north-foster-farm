// The old address in a rename's window (docs/resumable-jobs.md, "The
// old address in the window"): from the moment the new record stands
// until the job ends, the old address is closed. Nothing new is made
// there, and every lookup that names it resolves to the new address.
// The check is one read of the rename's record, `job/rename/<hash>`,
// then one of the customer record at its `subject.to`. It imports no
// job code, so the sign-in, order, help and claim paths can all use it.

import { addressHash, liveAt } from "./address-key.mjs";

// The jobs that close an address, each with the step whose start
// closes it and the subject's side that names where it goes: a rename's
// old address from `record`, a merge's source from `freeze` (#1044
// criterion 15).
const WINDOWS = [["rename", "record", "to"], ["merge", "freeze", "into"]];

// Whether a move's record is in its window: no end mark (a parked one
// included) and the step that closes its address started.
const inWindow = (record, step, side) => Boolean(record && !record.end
  && record.subject?.[side] && record.steps?.[step]?.startedAt);

// The move that closes `email`: a live rename or merge record keyed on
// it, in its window, whose record at the other side stands.
// -> { record, job, to }, `to` where it goes, or null when it is open.
export const closedBy = async (stores, email) => {
  const address = String(email || "").trim().toLowerCase();

  if (!address || !stores.jobs) return null;

  const hash = addressHash(address);
  // The records read together, one round trip: never cached, since a
  // move can start between two checks of one request.
  const moves = await Promise.all(WINDOWS.map(([job]) =>
    stores.jobs.get(`job/${job}/${hash}`).catch(() => null)));

  for (const [i, [job, step, side]] of WINDOWS.entries()) {
    const record = moves[i];

    if (inWindow(record, step, side)) {
      const next = await liveAt(stores.customers,
        `customer/${record.subject[side]}`);

      if (next && next.email) {
        return { record, job, to: String(next.email).trim().toLowerCase() };
      }
    }
  }

  return null;
};

// Whether a rename's move holds `email`'s ledger as its target before
// the target is marked `movingFrom`: the record there carries a live
// rename's tag (`renamedBy`, its record's `createdAt`), and that
// rename's old ledger is frozen toward it. Read only for a tagged
// record, so only in a rename's window.
export const movingInto = async (stores, email) => {
  const address = String(email || "").trim().toLowerCase();

  if (!address || !stores.jobs) return false;

  const hash = addressHash(address);
  const record = await liveAt(stores.customers, `customer/${hash}`);

  if (!record || !record.renamedBy) return false;
  for (const { key } of await stores.jobs.list("job/rename/")) {
    const job = await stores.jobs.get(key);

    if (job && !job.end && job.subject?.to === hash
      && job.createdAt === record.renamedBy) {
      const old = await liveAt(stores.customers, `credit/${job.key}`);

      return Boolean(old && old.movingTo === address);
    }
  }

  return false;
};

// The live rename moving into `email`, its `record` step written: the
// job record its tagged new record names (`renamedJob`), or null. Read
// only for a tagged record, so only in a rename's window.
export const renameInto = async (stores, email) => {
  const address = String(email || "").trim().toLowerCase();

  if (!address || !stores.jobs) return null;

  const record = await stores.customers.get(
    `customer/${addressHash(address)}`);

  if (!record || !record.renamedBy || !record.renamedJob) return null;

  const job = await stores.jobs.get(`job/rename/${record.renamedJob}`)
    .catch(() => null);

  return job && !job.end && job.createdAt === record.renamedBy
    && job.subject?.to === addressHash(address) ? job : null;
};

// Whether a live merge has saved its `start`: from then it holds both
// ledgers for its `freeze`, which a source gone before it ends
// `unstarted` with both as they were (the merge's criterion 31).
const merging = (record, job) => job === "merge" && Boolean(record
  && !record.end && record.state && record.subject?.into);

// The address hashes every move in its window holds, at either side,
// for the jobs' credit notice: a ledger a move is writing, or a merge
// is about to, is told once the move ends (#1044, the merge's 19 and
// 31). -> a Set
export const movingHashes = async (stores) => {
  const held = new Set();

  if (!stores.jobs) return held;
  for (const [job, step, side] of WINDOWS) {
    for (const { key } of await stores.jobs.list(`job/${job}/`)) {
      const record = await stores.jobs.get(key).catch(() => null);

      if (inWindow(record, step, side) || merging(record, job)) {
        held.add(record.key).add(record.subject[side]);
      }
    }
  }

  return held;
};

// The address `email` stands for now: the new one while a rename
// closes it, else `email` as given.
export const currentAddress = async (stores, email) =>
  (await closedBy(stores, email))?.to ?? email;

// What the farm's command prints for a merge's closed source at `now`:
// the jobs' busy words (bin/jobs.mjs) only under a live claim, its
// `until` in the future. A parked merge, and one whose lease lapsed
// because its run stopped, print no time (the merge's property 3;
// drafts for James). Every farm command that meets a live merge reads
// it by the command's own clock (the merge's criterion 34).
export const mergeBusy = (record, now) => {
  const { claim, parked, key } = record;

  if (parked) {
    return `This merge is parked (${parked.reason}). Nothing changed. ` +
      `Run bin/nff jobs stuck, then bin/nff jobs resume merge ${key}.`;
  }
  if (claim && !claim.ended && Date.parse(claim.until) > now.getTime()) {
    return `Running elsewhere until ${claim.until}. Try again after that.`;
  }

  return "This merge stopped partway and waits for the next jobs run. " +
    "Nothing changed. To finish it now, run bin/nff jobs resume merge " +
    `${key}.`;
};

// What the farm's command prints when another run holds the rename.
export const RENAME_BUSY = "This rename is busy in another run. Nothing " +
  "changed. Run it again in a minute.";

// The farm's commands on a customer (show, set, forget, delete) answer
// a closed address with the rename's busy words, changing nothing
// (criterion 27), and a merge's closed source with the merge's words
// at `now`. Throws.
export const refuseClosed = async (stores, email, {
  now = new Date(),
} = {}) => {
  const closed = await closedBy(stores, email);

  if (!closed) return;
  if (closed.job === "merge") {
    throw new Error(mergeBusy(closed.record, now));
  }
  throw new Error(RENAME_BUSY);
};
