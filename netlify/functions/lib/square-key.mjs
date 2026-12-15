// Square takes an idempotency key of 45 characters at most (#1029,
// step 2, QA). A key that fits goes as it always has, so a refund
// retried under it is still the same refund. A longer one, which
// Square refused, so nothing was ever made under it, goes as a digest
// of itself: the same key always gives the same digest, and two keys
// two digests.

import { createHash } from "node:crypto";

const SQUARE_KEY_MAX = 45;

// -> `${key}-${suffix}` when it fits, else a digest of `key` with the
// suffix.
export const squareKey = (key, suffix) => {
  const whole = `${key}-${suffix}`;

  if (whole.length <= SQUARE_KEY_MAX) return whole;

  return `k${createHash("sha256").update(key).digest("hex").slice(0, 32)}-${
    suffix}`;
};
