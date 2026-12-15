// The pushes of `bin/nff rebase-staging` (#890), each made inside
// hotfix's window, and their log lines. Each branch a push moves gets a
// line before the push starts, sent to the log store at once, so a
// push cut off after origin took it is still on record, and a line
// with its outcome after. The whole SHAs sit under id keys, which the
// log's scrubber leaves whole.

import { printable } from "../e2e/dispatch.mjs";
import { said } from "../hotfix.mjs";
import { shipNow } from "../promote-release.mjs";
import { log } from "../../netlify/functions/lib/log.mjs";
import { NAME } from "./common.mjs";

const note = (updates, outcome, error) => {
  for (const u of updates.filter((x) => ["next", "staging"]
    .includes(x.ref))) {
    const fields = {
      event: `${NAME}.push`, by: "cli", branch: u.ref, beforeId: u.was,
      afterId: u.to, outcome,
    };

    if (error) {
      log.warn({ ...fields, error: said(error) });
    } else {
      log.info(fields);
    }
  }
};

// Sends what is logged so far. A send that fails stops nothing: the
// line is printed too.
const send = async (out) => {
  try {
    await shipNow();
  } catch (error) {
    out(`Could not send the log line of this push to the log store (${
      printable(String(error?.message))}): it is printed above.`);
  }
};

// One atomic push of `updates` ({ ref, was, to }), each ref leased on
// where it was ("" for one that must not exist yet) and deleted when it
// has no `to`. -> the push, for window() to run with its own git, which
// times out (#1049).
export const pushing = ({ git, out }, updates) => async (timed = { git }) => {
  note(updates, "starting");
  await send(out);
  try {
    await timed.git(["push", "--atomic",
      ...updates.map((u) => `--force-with-lease=refs/heads/${u.ref}:${u.was}`),
      "origin", ...updates.map((u) => `${u.to ?? ""}:refs/heads/${u.ref}`)]);
  } catch (error) {
    note(updates, "failed", error);
    throw error;
  }
  note(updates, "pushed");
};
