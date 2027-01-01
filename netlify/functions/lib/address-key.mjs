// The key segment of every address-keyed record (#758): customers,
// carts, credit, support messages and the orders-by-address index.
// Netlify's two Blobs routes disagree on an encoded path (the
// functions' route decodes it, the API route keeps "%40" as text), and
// the functions' route reads a raw "+" as a space, so no form of the
// address itself names the same blob on both. A record is keyed by
// base64url(SHA-256(normalized address)) instead, no padding: 43
// letters, digits, "-" and "_", the same on every route. The value
// keeps the address, so listing and showing work as before. It keeps
// addresses out of URLs and request logs; it is no protection against
// anyone with access to the store.
//
// Records written before the switch sit under the address itself, or,
// for a "+", under the space the functions' route made of it. Reads
// try the hashed key first and then those (`addressSegments`); a write
// always goes to the hashed key. `bin/nff customers rekey`
// (lib/rekey.mjs) moves the old ones, and the fallback goes once every
// record has moved.

import { createHash } from "node:crypto";

import { log } from "./log.mjs";
import { maskKey } from "./store.mjs";

export const normalAddress = (email) =>
  String(email || "").trim().toLowerCase();

export const addressHash = (email) => createHash("sha256")
  .update(normalAddress(email)).digest("base64url");

// Whether a key segment is a hashed address rather than an address.
export const HASHED = /^[A-Za-z0-9_-]{43}$/;

// The segments an address's records may sit under, the hashed one
// first: then the address, and the space form of its "+"s.
export const addressSegments = (email) => {
  const address = normalAddress(email);
  const spaced = address.replaceAll("+", " ");

  return [...new Set([addressHash(address), address, spaced])];
};

// The address an old, unhashed segment names: a space in one is a "+"
// the functions' route read as a space, since an address has none.
export const segmentAddress = (segment) =>
  normalAddress(String(segment).replaceAll(" ", "+"));

// A record a job ended (docs/resumable-jobs.md, base property 38): a
// customer record, a ledger, a cart or a member code's index swapped to
// `{ tombstone: true, at, by }`, `by` the job's name. It holds nothing
// personal, is never swept, and every read takes it for no record.
export const isTombstone = (value) => value?.tombstone === true;

// A raw read of one key of `store`, a tombstone read as nothing.
// -> the value, or null
export const liveAt = async (store, key) => {
  const value = await store.get(key);

  return isTombstone(value) ? null : value;
};

// As liveAt, with the etag. -> { value, etag }, or null
export const liveTagged = async (store, key) => {
  const found = await store.getTagged(key);

  return isTombstone(found?.value) ? null : found;
};

// -> the tombstone a job `by` writes at `now`
export const tombstoneOf = (by, now = new Date()) => ({
  tombstone: true, at: now.toISOString(), by,
});

// A job's end of the single-key record `kind` at `email` (a cart),
// never a delete (base property 38): the hashed key, read before the
// job's fence, swapped to a tombstone of the job `by` on that read's
// etag, so a record a new account wrote there since is left alone. One
// under an old key only gets its tombstone at the hashed key by
// `create`, and its old forms are deleted. Where none stands nothing is
// written. -> whether one ended
export const endAddressed = async (store, kind, email, {
  by, now = new Date(),
}) => {
  const key = `${kind}/${addressHash(email)}`;
  const found = await store.getTagged(key);

  if (isTombstone(found?.value)) return false;
  if (!found && !await findAddressed(store, kind, email)) return false;

  const ended = found ? await store.swap(key, tombstoneOf(by, now),
    found.etag) : await store.create(key, tombstoneOf(by, now));

  if (ended) await dropOldForms(store, kind, email, { by });

  return ended;
};

// As endAddressed, for a key named by its hash alone: one that stands
// swapped to a tombstone on its etag. -> whether it ended
export const endKey = async (store, key, { by, now = new Date() }) => {
  const found = await store.getTagged(key);

  return Boolean(found && !isTombstone(found.value)
    && await store.swap(key, tombstoneOf(by, now), found.etag));
};

// The first record found for `email` under `kind/<segment>`, hashed
// first. A tombstone at the hashed key is no record, and the old keys
// are not tried. -> { key, value } or null.
export const findAddressed = async (store, kind, email) => {
  for (const segment of addressSegments(email)) {
    const key = `${kind}/${segment}`;
    const value = await store.get(key);

    if (isTombstone(value)) return null;
    if (value !== null && value !== undefined) return { key, value };
  }

  return null;
};

export const readAddressed = async (store, kind, email) => {
  const found = await findAddressed(store, kind, email);

  return found ? found.value : null;
};

// Deletes the record under every segment, so nothing is left behind
// under an old key. `rest` follows the segment: `/<id>` for an index
// entry.
export const deleteAddressed = async (store, kind, email, rest = "") => {
  for (const segment of addressSegments(email)) {
    await store.delete(`${kind}/${segment}${rest}`);
  }
};

// Logs one leftover taken out: an old key whose record the hashed key
// has replaced. `by` is who acted.
const dropped = (key, by) => log.info({
  event: "store.leftover-deleted", by, store: "customers",
  before: maskKey(key), after: null,
});

// Deletes `kind/<segment>` under each old segment of `email`, after a
// write to its hashed key has succeeded, so no stale twin of a
// single-key record (customer, cart, credit) stays for a list to find
// (#758, qa on #787). -> how many it deleted.
export const dropOldForms = async (store, kind, email, {
  by = "site",
} = {}) => {
  let n = 0;

  for (const segment of addressSegments(email).slice(1)) {
    const key = `${kind}/${segment}`;

    if (await store.get(key) === null) continue;
    await store.delete(key);
    dropped(key, by);
    n++;
  }

  return n;
};

// A listed key -> { key, value } as stored, or null. @netlify/blobs
// hands back the key the server lists, verbatim (Store
// formatListResultBlob, 11.1.0), and staging lists a record that
// answers only to "james dog@..." as "james+dog@..." (the
// coordinator's read-only check, 2026-11-21, #758). So the listed key
// is not always the stored one: when it misses, its "+"s read as
// spaces name the record.
export const storedAs = async (store, listed) => {
  const value = await store.get(listed);

  if (value !== null) return { key: listed, value };

  const decoded = listed.replaceAll("+", " ");
  const found = decoded === listed ? null : await store.get(decoded);

  return found === null ? null : { key: decoded, value: found };
};

// Every record of a single-key kind (customer, cart, credit), one per
// address: where a hashed record and an old one name the same address,
// the hashed one wins, since every write since the switch goes to it,
// and the old one is deleted and logged. Of two old forms with no
// hashed twin, the first listed is kept and the other ignored. A
// tombstone is no record, and is skipped.
// -> [{ key, value }]
export const listLatest = async (store, kind, { by = "site" } = {}) => {
  const prefix = `${kind}/`;
  const listed = await store.list(prefix);
  const found = (await Promise.all(listed.map(({ key }) =>
    storedAs(store, key)))).filter(Boolean);
  const hashed = new Set(found
    .filter(({ key }) => HASHED.test(key.slice(prefix.length)))
    .map(({ key }) => key));
  const seen = new Set();
  const out = [];

  for (const record of found) {
    const segment = record.key.slice(prefix.length);

    if (HASHED.test(segment)) {
      if (!isTombstone(record.value)) out.push(record);
      continue;
    }

    const own = record.value && record.value.email;
    const twin = `${prefix}${addressHash(own || segmentAddress(segment))}`;

    if (hashed.has(twin)) {
      await store.delete(record.key);
      dropped(record.key, by);
    } else if (!seen.has(twin)) {
      seen.add(twin);
      out.push(record);
    }
  }

  return out;
};

// The keys listed under `kind/<segment>/` for every segment, hashed
// first. -> [{ key }]
export const listAddressed = async (store, kind, email) => {
  const out = [];

  for (const segment of addressSegments(email)) {
    out.push(...await store.list(`${kind}/${segment}/`));
  }

  return out;
};
