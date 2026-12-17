// The Place your order pane's credit box (#1029, step 2): one box for
// the store credit and the gift card money together, "credit"
// (2026-12-15; it was a box for each), checked when it first shows
// (James, 2026-12-16; it was unchecked, so nothing applied by itself).
// Credit comes off only while the box is checked, the customer's
// uncheck stays, and the form's own change handler redraws the cart.

import { qs } from "./dom.js";
import { useCreditLabel } from "../lib/balance-words.mjs";

const BOX = "[data-use-credit]";

// `held` is { credit, giftCard } in cents, from /api/me; `shown` is
// false while a paid order is being changed, which counts no balance.
// `cards` says whether the cart holds a gift card (`any`) and nothing
// else (`only`): credit never pays for one (James, 2026-12-16), so the
// box goes while the cart holds cards alone, where it did nothing, and
// a line under it says so while the cart holds any. The box shows with
// its label while there is credit to use, checked the first time it
// comes into view. Hidden, it keeps the customer's choice for when it
// shows again.
export const drawBalances = (form, { held, shown, cards = {} }) => {
  const total = shown ? (held.credit || 0) + (held.giftCard || 0) : 0;
  const pane = qs(form, "[data-balances]");
  const box = qs(form, BOX);

  if (!pane || !box) return;

  const row = box.closest("[data-balance]");
  const note = qs(pane, "[data-balances-note]");

  row.hidden = !(total > 0) || !!cards.only;
  if (!row.hidden && !box.dataset.offered) {
    box.checked = true;
    box.dataset.offered = "true";
  }
  qs(row, "label").textContent = row.hidden ? "" : useCreditLabel(total);
  if (note) note.hidden = !(total > 0 && cards.any);
  pane.hidden = row.hidden && (!note || note.hidden);
};

// Whether the customer chose credit while the box is shown: both kinds
// or neither, as the request's `use` carries them. -> null while there
// is no box, so an account with no credit posts as it always has.
export const chosenBalances = (form) => {
  const box = qs(form, BOX);

  if (!box || box.closest("[data-balance]").hidden) return null;

  return { credit: box.checked, giftCard: box.checked };
};
