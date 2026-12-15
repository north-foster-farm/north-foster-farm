// A Blobs delete held to a time (docs/resumable-jobs.md, "When a record
// goes"). Blobs' client retries a request 5 times, 5 s apart or longer
// (@netlify/blobs 11.1.12, `fetchAndRetry`), so a delete alone can run
// past 25 s. The sweep's delete must land within its `clearing` mark's
// hold, so within its time each attempt is cut at 10 s and none is sent
// once the time is up: the client takes the 408 given in its place as a
// final answer, and the delete throws.

import { AsyncLocalStorage } from "node:async_hooks";

const ATTEMPT = 10_000;

// The time the call under way must send by, as a Date.now() value.
const deadline = new AsyncLocalStorage();

const NOT_SENT = 408;

// `fetch` as the jobs store's client uses it, capped inside a call
// made through `deleteWithin` and the same as before outside one. Each
// attempt is cut at `attempt` ms.
export const capped = (fetch, attempt = ATTEMPT) => async (url,
  options = {}) => {
  const until = deadline.getStore();

  if (until === undefined) return fetch(url, options);
  if (Date.now() >= until) return new Response(null, { status: NOT_SENT });

  const cut = AbortSignal.timeout(attempt);
  const signal = options.signal ? AbortSignal.any([options.signal, cut])
    : cut;

  return fetch(url, { ...options, signal });
};

// `blobs.delete(key)`, sending nothing after `within` ms from now when
// given, through a client whose fetch is `capped`.
export const deleteWithin = (blobs, key, within) => (within === undefined
  ? blobs.delete(key)
  : deadline.run(Date.now() + within, () => blobs.delete(key)));
