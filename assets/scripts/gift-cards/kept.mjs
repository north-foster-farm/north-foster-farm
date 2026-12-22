// Where a card's code waits while its visitor signs in (#1095). The
// sign-in link from the email often opens in a new tab, which has none
// of the old tab's sessionStorage, so the code waits in this browser's
// localStorage, with an expiry. It is never sent anywhere: no request
// URL, no server log, no email. Every access is guarded, since storage
// can be absent, full or blocked.
//
// The hold lasts a sign-in link's lifetime (data/accounts.json's
// signInLinkMinutes, which the page passes in), counted from the last
// time the page kept it. The redeem page keeps it again when the
// visitor asks for a link, so the code outlives the link it waits on
// and no longer. Adding the card drops it, and so does whatever forgets
// the customer at this browser (order/draft.js, forgetCustomer).

export const KEY = "nff-gift-code";

const MINUTE = 60_000;

// `storage` is a getter: reading window.localStorage can throw.
const slot = (storage) => {
  try {
    return storage() || null;
  } catch {
    return null;
  }
};

const read = (store) => {
  try {
    return JSON.parse(store.getItem(KEY));
  } catch {
    return null;
  }
};

const forget = (store) => {
  try {
    store.removeItem(KEY);
  } catch {
    // Nothing kept.
  }
};

const fresh = (held, now) => Boolean(held)
  && typeof held.code === "string" && held.code !== ""
  && typeof held.until === "number" && held.until > now;

// -> the code kept and still in time, or "". A stale or malformed hold
// is dropped.
export const keptCode = ({ storage, now }) => {
  const store = slot(storage);

  if (!store) return "";

  const held = read(store);

  if (fresh(held, now)) return held.code;
  forget(store);

  return "";
};

// Drops whatever is kept, in time or not.
export const dropCode = ({ storage }) => {
  const store = slot(storage);

  if (store) forget(store);
};

// Keeps `code` for `minutes` from `now`, or drops the hold when `code`
// is empty or `minutes` is not a positive number.
export const keepCode = ({ storage, now, minutes }, code) => {
  const store = slot(storage);

  if (!store) return;
  if (!code || !(minutes > 0)) {
    forget(store);

    return;
  }
  try {
    store.setItem(KEY, JSON.stringify({
      code, until: now + minutes * MINUTE,
    }));
  } catch {
    // The code stays on the page all the same.
  }
};
