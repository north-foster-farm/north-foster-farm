// One attempt of a submission at a time (gift cards step 2, criteria
// 21 and 22). Two attempts under one key once ran side by side: a
// retry trimmed a hold that an attempt still waiting on Square relied
// on, and a late decline gave back a balance another attempt had paid
// with. Now an attempt holds `attempt/<key>` in the orders store from
// before it reads whether the order is recorded until it answers. One
// that arrives meanwhile waits for it while its own budget allows,
// then finds its outcome, or is told to try again in a moment. The
// lock also names whose ledger holds balances for the submission
// (`from`), so a retry with no session, or another's, puts them back.
import { randomUUID } from "node:crypto";

import { holdsAny } from "./balance-spend.mjs";
import { real } from "./clock.mjs";
import { getOrder } from "./records.mjs";

const attemptKey = (key) => `attempt/${key}`;

// Past this an attempt is gone: a function lives 10 s at most, and an
// order's calls share 8 of them (lib/http.mjs).
export const ATTEMPT_STALE_MS = 60_000;

// The answer to an attempt that arrives while another is under way:
// the page's retry, like a timeout's, finds the first one's outcome.
export const IN_FLIGHT = "We're still taking your payment. Please " +
  "wait a moment.";

const busy = (value, at) => !!value && value.busy === true
  && at.getTime() - Date.parse(value.at) < ATTEMPT_STALE_MS;

// -> this attempt's lock, { token, at, busy, from }, or null while
// another attempt of the submission holds it.
export const lockAttempt = async (stores, key, now) => {
  const at = real(now);
  const fresh = { token: randomUUID(), at: at.toISOString(), busy: true };
  const tagged = await stores.orders.getTagged(attemptKey(key));

  if (!tagged) {
    const mine = { ...fresh, from: null };

    return (await stores.orders.create(attemptKey(key), mine)) ? mine : null;
  }
  if (busy(tagged.value, at)) return null;

  const mine = { ...fresh, from: (tagged.value || {}).from || null };

  return (await stores.orders.swap(attemptKey(key), mine, tagged.etag))
    ? mine : null;
};

// How often a waiting attempt asks again, by the real clock's timer so
// the attempt it waits on runs meanwhile.
const WAIT_STEP_MS = 100;

// This attempt's lock, waited for until `until` (ms since the epoch)
// while another attempt holds it. -> the lock, or null when the other
// is still under way by then.
export const awaitAttempt = async (stores, key, { now, until }) => {
  let lock = await lockAttempt(stores, key, now);

  while (!lock && Date.now() + WAIT_STEP_MS < until) {
    await new Promise((resolve) => { setTimeout(resolve, WAIT_STEP_MS); });
    lock = await lockAttempt(stores, key, now);
  }

  return lock;
};

// Whose ledger still holds balances for order `id`, when that is
// `from` and the order is not recorded: a recorded order's balances
// are its own. -> the address, or null.
const stillHeld = async (stores, { id, from }) => (from
  && !(await getOrder(stores, id)) && (await holdsAny(stores, from, id)) > 0
  ? from : null);

// Ends the attempt on order `id`. Whose ledger still holds balances for
// it, of `from`'s, is kept for the next attempt; with none the record
// goes.
export const unlockAttempt = async (stores, key, lock, { id, from }) => {
  const tagged = await stores.orders.getTagged(attemptKey(key));

  if (!tagged || !tagged.value || tagged.value.token !== lock.token) return;

  const left = await stillHeld(stores, { id, from });

  if (!left) {
    await stores.orders.delete(attemptKey(key));

    return;
  }
  await stores.orders.swap(attemptKey(key), {
    ...tagged.value, busy: false, from: left,
  }, tagged.etag);
};

// Every ended attempt record older than a day, deleted: what one named
// was put back by the sweep of stranded holds (lib/credit.mjs), so it
// keeps no address longer than that. -> the keys deleted.
export const sweepAttempts = async (stores, { now, olderThan }) => {
  const cutoff = real(now).getTime() - olderThan;
  const gone = [];

  for (const { key } of await stores.orders.list("attempt/")) {
    const value = await stores.orders.get(key);

    if (!value || Date.parse(value.at) < cutoff) {
      await stores.orders.delete(key);
      gone.push(key);
    }
  }

  return gone;
};
