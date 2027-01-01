// A gift card by its code (#1029, docs/gift-cards.md, "Adding a card
// to an account"):
//
//   POST /api/gift-cards/balance  { code }
//     200 { number, balance }        no session needed, and nothing
//                                    that names a buyer or recipient
//   POST /api/gift-cards/redeem   { code }, from a live session
//     200 { status: "added", number, amount, giftCard }
//     200 { status: "already", number, giftCard }
//     401 with no session
//     409 a balance being moved between addresses, or an account
//         being deleted: try again, or not
//
// A code that is not valid answers 422 with `errors.code`, the same
// words for every kind: unknown, blank, pending, void, spent, or added
// to another account. A redeem past the account's cap answers 422 too,
// and the card keeps its value.
//
// Five codes that are not valid in an hour, from one address or one
// signed-in account, on both endpoints together, and every code is
// refused with 429 until the hour has passed, a right one too. Each
// try is counted before its code is looked up, by compare-and-swap,
// so tries sent at once cannot all pass, and a right code gives its
// count back. The counts are in the auth store, in the sign-in
// limits' shape (lib/auth.mjs hit): `rate/giftcard/<email>` and
// `rate/giftcard-ip/<sha256 of the address>`, or for a request with no
// address the one bucket `rate/giftcard-ip/none`.

import { createHash } from "node:crypto";

import { sameSite, sessionFrom } from "./lib/auth.mjs";
import { now as clock, real } from "./lib/clock.mjs";
import {
  CREDIT, GIFT_CARD, creditBalance, worth,
} from "./lib/credit.mjs";
import { CAPS, cardBalance, findByCode, redeemCard } from "./lib/giftcards.mjs";
import { tellAdded } from "./lib/giftcard-emails.mjs";
import { json, readJson } from "./lib/http.mjs";
import { gate } from "./lib/maintenance.mjs";
import { stores as defaultStores } from "./lib/store.mjs";
import { withLog } from "./lib/with-log.mjs";

export const LIMIT = { windowMs: 60 * 60_000, max: 5 };

// The copy deck's wording (D, "The add field"), a draft for James.
export const INVALID = "That code isn't valid. Check it against the card " +
  "and try again.";
export const TOO_MANY = "You've tried too many gift card codes. Wait an " +
  "hour, then try again.";
// The customer reads one balance, "credit", and the cap names gift
// cards alone (2026-12-15: these said "your gift card balance" and
// "your balance").
const OVER_CAP = `An account can hold up to $${CAPS.accountMax} from ` +
  "gift cards, and this card would go past that. The card keeps its " +
  "value. Add it once you've used enough of your credit to make room.";
// A draft of the deck's E line for a balance being moved, for adding.
const MOVING = "We're moving your credit to your new email address, so " +
  "we couldn't add the card just now. Try again in a minute.";
// A draft, for an account being deleted while a card is added to it.
const CLOSING = "Your account is being deleted, so we couldn't add the " +
  "card. It keeps its full value.";

const refuse = (status, code) => json(status, { errors: { code } });

// The bucket of a request with no address: every one of them shares it.
const NO_ADDRESS = "giftcard-ip/none";

// The most times a count is read again after losing a swap.
const TRIES = 5;

// Each bucket a try counts in, under `rate/`.
const buckets = (ip, email) => [
  ip ? `giftcard-ip/${createHash("sha256").update(ip).digest("hex")}`
    : NO_ADDRESS,
  ...(email ? [`giftcard/${email}`] : []),
];

// A bucket's count changed by compare-and-swap. `change(times)` -> the
// next times, or null to write nothing. -> whether it wrote.
const swapCount = async (stores, bucket, change) => {
  for (let i = 0; i < TRIES; i++) {
    const found = await stores.auth.getTagged(`rate/${bucket}`);
    const next = change(found ? found.value.times : []);

    if (!next) return false;
    if (found
      ? await stores.auth.swap(`rate/${bucket}`, { times: next }, found.etag)
      : await stores.auth.create(`rate/${bucket}`, { times: next })) {
      return true;
    }
  }

  return false;
};

// One try counted in the bucket, unless it holds five in the hour: ->
// whether it was counted. A count that kept changing counts as full.
const reserve = (stores, key, at) => swapCount(stores, key, (times) => {
  const recent = times.filter((t) => at - t < LIMIT.windowMs);

  return recent.length >= LIMIT.max ? null : [...recent, at];
});

// The try given back, for a code that was right.
const giveBack = (stores, key, at) => swapCount(stores, key, (times) => {
  const i = times.indexOf(at);

  return i < 0 ? null : times.toSpliced(i, 1);
});

// A try counted in every bucket, or in none. -> whether it was.
const reserveAll = async (stores, keys, at) => {
  const held = [];

  for (const key of keys) {
    if (!await reserve(stores, key, at)) {
      for (const k of held) await giveBack(stores, k, at);

      return false;
    }
    held.push(key);
  }

  return true;
};

const missed = () => refuse(422, INVALID);

// The answer to a code that was right, its try given back.
const kept = async (stores, { keys, at }, answer) => {
  for (const key of keys) await giveBack(stores, key, at);

  return answer;
};

const balanceOf = async (stores, code, { keys, at }) => {
  const card = await findByCode(stores, code);

  if (!card || card.status !== "active") return missed();

  return kept(stores, { keys, at }, json(200, {
    number: card.number, balance: cardBalance(card),
  }));
};

const redeemOf = async (stores, code, { keys, at, email, now, env, mail }) => {
  let left = null;
  const result = await redeemCard(stores, { code, email, now,
    granted: (ledger) => {
      left = worth(ledger.entries, CREDIT) + worth(ledger.entries, GIFT_CARD);
    } });

  if (result.status === "invalid") return missed();
  await kept(stores, { keys, at }, null);
  if (result.status === "over_cap") return refuse(422, OVER_CAP);
  if (result.status === "moving") return refuse(409, MOVING);
  if (result.status === "closing") return refuse(409, CLOSING);

  const giftCard = await creditBalance(stores, email, now, GIFT_CARD);

  if (result.status === "added") {
    await tellAdded(stores, email, { ...result, balance: left },
      { env, mail, now });

    return json(200, { ...result, giftCard });
  }

  return json(200, { status: result.status, number: result.number, giftCard });
};

export const handle = async (req, {
  stores = defaultStores(),
  env = process.env,
  now = clock(),
  ip = "",
  mail,
} = {}) => {
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  const redeem = path === "/api/gift-cards/redeem";

  if (req.method !== "POST" || (!redeem
    && path !== "/api/gift-cards/balance")) {
    return json(404, { error: "Not found." });
  }
  if (!sameSite(req)) return json(403, { error: "Cross-site request." });

  const closed = await gate(stores, { req, env, now, area: "account" });

  if (closed) return closed;

  const session = await sessionFrom(stores, req, { now });

  if (redeem && !session) return json(401, { error: "Please sign in." });

  const body = await readJson(req);

  if (!body || typeof body.code !== "string") {
    return json(400, { errors: { body: "Expected JSON with a code." } });
  }

  // Real time: a tester's clock must not reopen the limit.
  const at = real(now).getTime();
  const email = session ? session.email : null;
  const keys = buckets(ip, email);

  if (!await reserveAll(stores, keys, at)) return refuse(429, TOO_MANY);

  return redeem
    ? redeemOf(stores, body.code, { keys, at, email, now, env, mail })
    : balanceOf(stores, body.code, { keys, at });
};

export default withLog("gift-cards", async (req, context) =>
  handle(req, { ip: context && context.ip }));

export const config = {
  path: ["/api/gift-cards/balance", "/api/gift-cards/redeem"],
  method: "POST",
};
