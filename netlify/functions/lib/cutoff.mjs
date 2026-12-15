// An order's cutoff, kept apart from lib/jobs.mjs so lib/account.mjs
// reads it without importing the scheduled work (#967,
// docs/refactors/server-cycles.md). From lib/ it imports terms.mjs
// alone. lib/jobs.mjs re-exports it.

import terms from "./terms.mjs";
import {
  cutoffFor, isScheduled,
} from "../../../assets/scripts/order/lib/dates.mjs";
import {
  cutoffOf as eveningBefore,
} from "../../../assets/scripts/order/lib/events.mjs";
import { instant } from "../../../assets/scripts/order/lib/zoned.mjs";

const tz = terms.timeZone;

// When a customer can no longer change or cancel an order themselves:
// the delivery or drop-site cutoff, or midnight before an on-farm
// pickup.
export const cutoffAt = (order) => {
  const { date, method } = order.fulfilment;

  // An order of emailed gift cards alone has no day: its cutoff was its
  // payment, so the farm changes or cancels it (#1029, criterion 28).
  if (!date) return new Date(0);
  if (method === "delivery") return cutoffFor(date, terms);
  if (isScheduled(order.fulfilment)) return eveningBefore(date, tz);

  return instant(date, 0, 0, tz);
};
