// A ledger's move made outside a job, for tests that need one as setup
// or as a racing write. `mergeLedger` is removed (the merge's criterion
// 38, 2026-12-16), so a move outside a job is a freeze from before the
// base landed by `landMove`, the path that replaces it, and the state
// such a move left before the base is written from that.

import { landMove } from "../netlify/functions/lib/account-move.mjs";
import { creditKey, getLedger } from "../netlify/functions/lib/credit.mjs";
import { MERGE } from "../netlify/functions/lib/merge-job.mjs";
import { RENAME } from "../netlify/functions/lib/rename-job.mjs";

// `from` frozen toward `into` as a move from before the base froze it:
// `movingTo` and `movingSince` alone, no job named. Left as it is when
// already frozen.
export const legacyFreeze = async (stores, from, into, { now }) => {
  const ledger = await getLedger(stores, from);

  if (ledger.movingTo) return;
  await stores.customers.set(creditKey(from), { ...ledger,
    movingTo: into, movingSince: now.toISOString() });
};

// `from`'s ledger moved onto `into`: frozen as before the base, then
// landed as a deletion's `land` lands it (lib/account-move.mjs
// `landMove`). The source ends as the landing ends it.
export const landedMove = async (stores, from, into, {
  now, by = "deletion",
}) => {
  await legacyFreeze(stores, from, into, { now });
  await landMove(stores, await getLedger(stores, from), [RENAME, MERGE], {
    now, by, env: { URL: "https://x" }, mail: async () => ({ id: "m" }),
  });
};

// The state a move from before the base left: every grant of `from` at
// `into`, and no ledger at `from`, which that move deleted.
export const movedBeforeBase = async (stores, from, into, { now }) => {
  await landedMove(stores, from, into, { now });
  await stores.customers.delete(creditKey(from));
};

// The ledgers that stand, as the code reads them: a ledger a job ended
// is a tombstone, which every read takes for none (base property 38,
// 2026-12-16).
export const ledgersLeft = async (stores) => {
  const left = [];

  for (const { key } of await stores.customers.list("credit/")) {
    if ((await stores.customers.get(key))?.tombstone !== true) left.push(key);
  }

  return left;
};
