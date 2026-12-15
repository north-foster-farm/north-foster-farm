// The Place your order pane's credit box (#1029, step 2): one box for
// the store credit and the gift card money together, "credit"
// (2026-12-15; it was a box for each), unchecked at first. Nothing
// applies by itself: credit comes off only while the box is checked,
// and the form's own change handler redraws the cart.

import { qs } from "./dom.js";
import { useCreditLabel } from "../lib/balance-words.mjs";

const BOX = "[data-use-credit]";

// `held` is { credit, giftCard } in cents, from /api/me; `shown` is
// false while a paid order is being changed, which counts no balance.
// The box shows with its label while there is credit, and is hidden
// and unchecked while there is none.
export const drawBalances = (form, { held, shown }) => {
  const total = shown ? (held.credit || 0) + (held.giftCard || 0) : 0;
  const pane = qs(form, "[data-balances]");
  const box = qs(form, BOX);

  if (!pane || !box) return;

  const row = box.closest("[data-balance]");

  row.hidden = !(total > 0);
  if (row.hidden) box.checked = false;
  qs(row, "label").textContent = total > 0 ? useCreditLabel(total) : "";
  pane.hidden = row.hidden;
};

// Whether the customer chose credit while the box is shown: both kinds
// or neither, as the request's `use` carries them. -> null while there
// is no box, so an account with no credit posts as it always has.
export const chosenBalances = (form) => {
  const box = qs(form, BOX);

  if (!box || box.closest("[data-balance]").hidden) return null;

  return { credit: box.checked, giftCard: box.checked };
};
