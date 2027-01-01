// The old address in a rename's window (docs/resumable-jobs.md, "The
// old address in the window"): from the moment the new record stands
// until the job ends, the old address is closed. Nothing new is made
// there, and every lookup that names it resolves to the new address.
// The check is one read of the rename's record, `job/rename/<hash>`,
// then one of the customer record at its `subject.to`. It imports no
// job code, so the sign-in, order, help and claim paths can all use it.

import { addressHash } from "./address-key.mjs";

// The rename that closes `email`: a live rename record keyed on it
// (no end mark, a parked one included), its `record` step started,
// whose new record stands.
// -> { record, to }, `to` the new address, or null when it is open.
export const closedBy = async (stores, email) => {
  const address = String(email || "").trim().toLowerCase();

  if (!address || !stores.jobs) return null;

  const record = await stores.jobs.get(`job/rename/${addressHash(address)}`)
    .catch(() => null);

  if (!record || record.end || !record.subject?.to
    || !record.steps?.record?.startedAt) {
    return null;
  }

  const next = await stores.customers.get(`customer/${record.subject.to}`);

  return next && next.email
    ? { record, to: String(next.email).trim().toLowerCase() } : null;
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
  const record = await stores.customers.get(`customer/${hash}`);

  if (!record || !record.renamedBy) return false;
  for (const { key } of await stores.jobs.list("job/rename/")) {
    const job = await stores.jobs.get(key);

    if (job && !job.end && job.subject?.to === hash
      && job.createdAt === record.renamedBy) {
      const old = await stores.customers.get(`credit/${job.key}`);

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

// The address `email` stands for now: the new one while a rename
// closes it, else `email` as given.
export const currentAddress = async (stores, email) =>
  (await closedBy(stores, email))?.to ?? email;

// What the farm's command prints when another run holds the rename.
export const RENAME_BUSY = "This rename is busy in another run. Nothing " +
  "changed. Run it again in a minute.";

// The farm's commands on a customer (show, set, forget, delete) answer
// a closed address with the rename's busy words, changing nothing
// (criterion 27). Throws.
export const refuseClosed = async (stores, email) => {
  if (await closedBy(stores, email)) throw new Error(RENAME_BUSY);
};
