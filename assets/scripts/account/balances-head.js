// The account head's credit (#471, #608, #1029): on Sign out's line
// after a dot, the store credit and the gift card money as one amount,
// "Credit: $95", kept whole, and beside it an info button whose
// tooltip says that it never expires (James, 2026-12-16: that was a
// line under it). Only above zero: with none, Sign out alone and no
// dot. (2026-12-15: the gift card money had a line of its own, and a
// buying group's member always saw the store credit.)

import { infoFor } from "../order/cart/perk-label.js";
import { creditHead } from "../order/lib/balance-words.mjs";

const byId = (id) => document.getElementById(id);

// The info button, put in once: its words are the slot's `data-tip`.
const drawInfo = (slot, shown) => {
  if (shown && !slot.firstElementChild) {
    const info = infoFor("About your credit", [slot.dataset.tip]);

    if (info) slot.replaceChildren(info.button);
  }
  slot.hidden = !shown;
};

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
  drawInfo(byId("account-credit-info"), shown);
};
