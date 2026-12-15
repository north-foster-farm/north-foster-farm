// The account head's balances (#471, #608, #1029): on Sign out's line
// after a dot, the store credit, "Store credit: $45", kept whole, with
// ", expires December 31, 2026" after it; under it, the gift card
// money, "Gift card: $50", and the line that it never expires. Each
// only above zero, but a buying group's member always sees the store
// credit. With neither, Sign out alone and no dot.

import {
  creditHead, giftCardHead,
} from "../order/lib/balance-words.mjs";

const byId = (id) => document.getElementById(id);

// `held` is { credit, giftCard, creditExpires } from /api/me, the
// member's or the account's; `member` says it is a member's.
export const drawBalancesHead = (held, { member, timeZone }) => {
  const line = byId("account-under");

  if (!line) return;

  const credit = held.credit || 0;
  const giftCard = held.giftCard || 0;
  const shown = member || credit > 0;
  const head = creditHead(credit, held.creditExpires, timeZone);
  const store = byId("account-credit");

  store.hidden = !shown;
  byId("account-credit-amount").textContent = shown ? head.balance : "";
  byId("account-credit-expiry").textContent = shown ? head.expiry : "";
  line.toggleAttribute("data-credit", shown);

  const gift = byId("account-gift-card");

  gift.hidden = !(giftCard > 0);
  gift.textContent = giftCard > 0 ? giftCardHead(giftCard) : "";
  byId("account-gift-card-note").hidden = !(giftCard > 0);
};
