// An order of emailed gift cards alone closes itself once its cards
// are sent (#1029, step 4): nothing is left to hand over. Each card's
// send (lib/giftcard-send.mjs) closes its order when it is the last.

import { isGiftLine } from "../../../assets/scripts/order/lib/gift-lines.mjs";
import { deliveryOwed, getCard } from "./giftcard-records.mjs";
import { log } from "./log.mjs";
import { getOrder, moveStatus } from "./records.mjs";

export const cardLines = (order) => ((order && order.lines) || [])
  .filter(isGiftLine);

// Whether every card of the order is written and none is owed its
// email.
const allSent = async (stores, order) => {
  const cards = await Promise.all(cardLines(order)
    .map((line) => getCard(stores, line.card)));

  return cards.every((card) => card && !deliveryOwed(card));
};

// An order of emailed cards alone, paid, closed once its cards have
// gone. -> the order
export const closeWhenSent = async (stores, id, now) => {
  const order = await getOrder(stores, id);

  if (!order || order.status !== "paid"
    || order.fulfilment.method !== "email"
    || !(await allSent(stores, order))) return order;

  const moved = await moveStatus(stores, id, "fulfilled", now, {
    extra: { source: "jobs" }, when: (found) => found.status === "paid",
  });

  if (moved.moved) {
    log.info({
      event: "order.fulfilled", by: "jobs", id,
      before: { status: "paid" }, after: { status: "fulfilled" },
    });
  }

  return moved.order;
};
