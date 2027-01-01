// `bin/nff migrate stranded-credit` (docs/resumable-jobs.md, "Merge"):
// the orders an earlier merge left naming a ledger it moved or
// deleted, re-addressed to the ledger that holds their spend. A dry run
// unless --apply. Each address is masked in what it prints. It keeps
// no stores of its own, so a test runs it in process and reads `out`.
// `migrate scheduled-pickup` stays in bin/nff.

import {
  migrateStrandedCredit,
} from "../netlify/functions/lib/migrate.mjs";
import { maskEmail } from "../netlify/functions/lib/mask.mjs";

const USAGE = "bin/nff migrate stranded-credit [--apply]";

const strandedCredit = async ({ stores, flags, out, by, now }) => {
  const apply = Boolean(flags.apply) && flags.apply !== "false";
  const { changes, unresolved, moving } = await migrateStrandedCredit(
    stores, { apply, by, now });

  for (const c of changes) {
    out(`${c.id}  ${maskEmail(c.from)}  ->  ${maskEmail(c.to)}`);
  }
  for (const m of moving) {
    out(`MOVING  ${m.id}: its account is being moved. Left as it is.`);
  }
  for (const u of unresolved) {
    out(`NO LEDGER  ${u.id}: no ledger holds this order's spend. Left as ` +
      "it is.");
  }
  out(apply ? `${changes.length} order(s) changed.`
    : `${changes.length} order(s) would change. Run again with --apply ` +
      "to change them.");
  if (unresolved.length) {
    out(`${unresolved.length} order(s) where no ledger holds the spend ` +
      "were left as they are, for the farm to look at.");
  }
};

const ACTIONS = { "stranded-credit": strandedCredit };

// -> nothing; throws on an unknown action.
export const migrateCommand = async (action, rest, {
  stores, flags = {}, out = console.log, by = null, now = new Date(),
}) => {
  const run = ACTIONS[action];

  if (!run) throw new Error(`Usage: ${USAGE}`);

  return run({ stores, rest, flags, out, by, now });
};
