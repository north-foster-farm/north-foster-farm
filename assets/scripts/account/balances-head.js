// The account head's credit (#471, #608, #1029): on Sign out's line
// after a dot, the store credit and the gift card money as one amount,
// "Credit: $95", kept whole, and under it the line that it never
// expires. Only above zero: with none, Sign out alone and no dot.
// (2026-12-15: the gift card money had a line of its own, and a buying
// group's member always saw the store credit.)

import { creditHead } from "../order/lib/balance-words.mjs";

const byId = (id) => document.getElementById(id);

// `held` is { credit, giftCard } from /api/me, the member's or the
// account's.
export const drawBalancesHead = (held) => {
  const line = byId("account-under");

  if (!line) return;

  const total = (held.credit || 0) + (held.giftCard || 0);
  const shown = total > 0;
  const store = byId("account-credit");

  store.hidden = !shown;
  store.textContent = shown ? creditHead(total) : "";
  line.toggleAttribute("data-credit", shown);
  byId("account-credit-note").hidden = !shown;
};
