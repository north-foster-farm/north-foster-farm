// What a gift card line says of its card (criterion 35): whom it is to
// and its send day, or the day its email went. A held card goes after
// the farm's check, in the confirmation's words (#1066). Never its
// code. Kept apart from main.js so it can be read outside the page.

import { cardWhere } from "../../order/lib/gift-lines.mjs";
import { label, today } from "../../order/lib/zoned.mjs";

// "today" on the day its email went, as the confirmation says "by
// email today" (James, 2026-12-16), and the day's name after it.
const sentOn = (sentAt, timeZone, now) => {
  const day = today(new Date(sentAt), timeZone);

  return day === today(now, timeZone) ? "today" : label(day);
};

export const cardState = (line, timeZone, now = new Date()) => {
  const g = line.giftCard;

  if (line.held && !g.sentAt) return cardWhere(g, "", true);
  if (g.by !== "email") return g.to ? `printed for ${g.to}` : "printed";
  // A card may name nobody (James, 2026-12-16): its address stands in.
  const whom = g.to || g.email;

  if (g.sentAt) return `to ${whom}, sent ${sentOn(g.sentAt, timeZone, now)}`;

  return `to ${whom}, by email on ${label(g.on)}`;
};
