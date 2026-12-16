// At most five cards emailed to one inbox in 24 hours (#1029, step 4,
// criteria 16 and 26; docs/gift-cards.md, "Plain words"), across every
// buyer and order, so the farm's email can't be turned into a flood.
// The count is taken at the send, in the same step: checkout never
// refuses for it and answers the same for any address. A card over the
// count is held, still good, for the farm to send by hand. A card the
// farm issues from the CLI, and a held one the farm sends, are not
// counted.
//
// The count is the record giftcard-sent/<hash>, the hash of the inbox
// (lib/address-key.mjs), never the address: { sends: [{ card, at }],
// heldOn }, one entry for each card sent there in the last day, and
// the farm's day on which a card to it was last held. The jobs remove
// it 48 hours after its last send.

import { addressHash } from "./address-key.mjs";
import { log } from "./log.mjs";
import { maskKey } from "./store.mjs";
import terms from "../../../data/delivery.json" with { type: "json" };
import { today } from "../../../assets/scripts/order/lib/zoned.mjs";

export const PER_ADDRESS = 5;
const WINDOW_MS = 24 * 3_600_000;
const KEEP_MS = 48 * 3_600_000;
const PREFIX = "giftcard-sent/";
const TRIES = 40;
const GMAIL = ["gmail.com", "googlemail.com"];

// One inbox however it is spelled: case folded, a "+tag" dropped, and
// Gmail's dots and its two domains as one.
export const inboxOf = (email) => {
  const address = String(email || "").trim().toLowerCase();
  const at = address.lastIndexOf("@");

  if (at < 1) return address;

  const local = address.slice(0, at).split("+")[0];
  const domain = address.slice(at + 1);

  return GMAIL.includes(domain) ? `${local.replaceAll(".", "")}@gmail.com`
    : `${local}@${domain}`;
};

export const sentKey = (email) => `${PREFIX}${addressHash(inboxOf(email))}`;

// The sends of the 24 hours before `now`.
const recent = (record, now) => ((record && record.sends) || [])
  .filter((s) => now.getTime() - Date.parse(s.at) < WINDOW_MS);

// The count with `card` sent at `now` in it, or held. -> { next, sent,
// first }, `first` when this is the day's first card held there.
const taken = (record, { card, now }) => {
  const sends = recent(record, now);
  const day = today(now, terms.timeZone);

  if (sends.length < PER_ADDRESS) {
    return { next: { ...record, sends: [...sends, {
      card, at: now.toISOString(),
    }] }, sent: true, before: sends.length };
  }

  return { next: { ...record, sends, heldOn: day }, sent: false,
    first: record.heldOn !== day, before: sends.length };
};

// Whether the count at `found` already holds `card`.
const counted = (found, card) => !!found
  && (found.value.sends || []).some((s) => s.card === card);

// One more card to the inbox of `email` taken up, in one conditional
// write with the decision. A card already counted is not counted
// again. -> { sent, first }
export const takeSend = async (stores, email, { card, now }) => {
  const key = sentKey(email);

  for (let i = 0; i < TRIES; i++) {
    const found = await stores.orders.getTagged(key);

    // A card counted once, when its order was paid, goes on that count.
    if (counted(found, card)) return { sent: true, first: false };

    const step = taken(found ? found.value : {}, { card, now });
    const wrote = found ? await stores.orders.swap(key, step.next, found.etag)
      : await stores.orders.create(key, step.next);

    if (wrote) {
      log.info({
        event: step.sent ? "giftcard.sent_count" : "giftcard.count_full",
        by: "site", card, target: maskKey(key),
        before: { cards: step.before },
        after: { cards: step.next.sends.length },
      });

      return { sent: step.sent, first: !!step.first };
    }
  }

  throw new Error("A gift card count kept changing. Try again.");
};

// Whether the inbox of `email` has `card` in its count already.
export const holdsCard = async (stores, email, card) => counted(
  await stores.orders.getTagged(sentKey(email)), card);

// The jobs' sweep: each count whose last send is 48 hours old or more,
// removed. -> how many
export const forgetSent = async (stores, { now = new Date() } = {}) => {
  let gone = 0;

  for (const { key } of await stores.orders.list(PREFIX)) {
    const record = await stores.orders.get(key);
    const last = Math.max(0, ...((record && record.sends) || [])
      .map((s) => Date.parse(s.at)));

    if (now.getTime() - last >= KEEP_MS) {
      await stores.orders.delete(key);
      log.info({
        event: "giftcard.sent_forgotten", by: "jobs", target: maskKey(key),
        before: { cards: record.sends.length }, after: null,
      });
      gone += 1;
    }
  }

  return gone;
};
