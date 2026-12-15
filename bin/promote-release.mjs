// The release-branch path of `bin/nff promote main release/<name>`
// (#902; James, 2026-11-22, on #889): main moves by fast-forward to the
// head of a release branch cut from a commit staging was held at,
// whether staging still stands there or has moved on. No merge commit,
// no force: the head must be a linear descendant of main, and it must
// have been staging's head, which a push or force-push of staging to it
// shows. The full e2e run on it, read by bin/promote.mjs, shows the
// specs ran while staging served it. The release pull request must be
// ready for review and its LGTM a person's. Once main has moved, the
// move is logged at once, then the branch is deleted on origin while it
// still stands at the released commit, and locally.

import { shipLog } from "./ship-log.mjs";
import { configured, log } from "../netlify/functions/lib/log.mjs";

// A refusal reads as its own sentence wherever it is turned to text,
// "Refused: ..." with no "Error: " before it.
export class Refusal extends Error {
  toString() {
    return this.message;
  }
}

const refused = (reason) => new Refusal(`Refused: ${reason}. Nothing is `
  + "pushed.");

// GitHub's or git's words, as printable ASCII only, so none can move
// the terminal's cursor or colors.
const printable = (said) => said.replace(/[^ -~]/g, "?");

const succeeds = async (attempt) => {
  try {
    await attempt();

    return true;
  } catch {
    return false;
  }
};

// The commits main..head, each with its parents, as git lists them.
const commitsAfter = async (sh, main, head) => (await sh(["rev-list",
  "--parents", `${main}..${head}`])).split("\n").filter(Boolean)
  .map((line) => line.split(" "));

// Throws unless `head` is a fast-forward of main with no merge commit
// between them: main only ever moves along one line.
export const linearRelease = async (sh, { release, head, main }) => {
  const fastForward = await succeeds(() => sh(["merge-base",
    "--is-ancestor", main, head]));

  if (!fastForward) {
    throw refused(`${release} (${head}) is not a fast-forward of main `
      + `(${main}): cut the release from a staging commit that descends `
      + "from main");
  }

  const merge = (await commitsAfter(sh, main, head))
    .find((parents) => parents.length !== 2);

  if (merge) {
    throw refused(`${release} holds the merge commit ${merge[0]}, and a `
      + "release must be a linear descendant of main, never merged");
  }
};

// The activity that leaves staging at a commit: a fast-forward, or the
// force-push of a rebase onto main.
const STAGING_REF = "refs/heads/staging";
const STAGING_MOVES = ["push", "force_push"];

// Throws unless staging was ever pushed to exactly `head`, so the
// release is a commit staging stood at, not one it only passed over or
// one made on the release branch alone.
export const heldOnStaging = async (api, { repo, release, head }) => {
  const activity = await api(`repos/${repo}/activity?ref=${STAGING_REF}`
    + "&per_page=100", { all: true });
  const held = activity.some((a) => a.ref === STAGING_REF
    && STAGING_MOVES.includes(a.activity_type) && a.after === head);

  if (!held) {
    throw refused(`staging never stood at ${head}, the head of ${release}: `
      + "cut the release branch from a commit staging was held at");
  }
};

// Whoever put a label on is a bot by GitHub's own word: its account
// type, a login GitHub gives only apps, or an app acting for someone.
const byBot = (event) => event.actor?.type === "Bot"
  || /\[bot\]$/.test(String(event.actor?.login ?? ""))
  || Boolean(event.performed_via_github_app);

// Throws unless the release pull request `pr` is ready for review and
// its newest `label` event in `timeline` was a person's.
export const releaseApproval = ({ pr, timeline, label }) => {
  if (pr.draft) {
    throw refused(`PR #${pr.number} is a draft: mark it ready for review, `
      + `then label it ${label} again`);
  }

  const newest = timeline.filter((e) => e.event === "labeled"
    && e.label?.name === label)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
    .at(-1);

  if (newest && byBot(newest)) {
    throw refused(`the ${label} label on PR #${pr.number} was put on by a `
      + `bot (${printable(String(newest.actor?.login))}), and only a `
      + "person approves a release");
  }
};

// The move of main, on record the moment main is pushed, before any
// cleanup that could fail or hang.
export const logMove = ({ release, head, before }) => log.info({
  event: "promote.release", by: "cli", target: "main", before,
  after: head, release, releaseHead: head,
});

// The log lines buffered so far, sent to the log store now rather than
// at bin/nff's exit, which a Ctrl-C during the cleanup would never
// reach. Without the store's settings (development, the tests) nothing
// is sent and the lines stay for the exit. -> how many were sent, or
// null when the store is not set up.
export const shipNow = () => (configured() ? shipLog() : null);

// Sends the move's line before the cleanup starts. A send that fails
// stops nothing: main has moved, and the line is printed above.
export const sendMove = async (ship, out) => {
  let sent;

  try {
    sent = await ship();
  } catch (error) {
    sent = error;
  }
  if (sent === null || (Number.isInteger(sent) && sent > 0)) return;
  out("Could not send the log of this move to the log store"
    + `${sent instanceof Error ? ` (${printable(String(sent.message))})`
      : ""}: main has moved, and the line is printed above.`);
};

// The branch on origin, by its full ref, leased on the released commit:
// one pushed to since the fetch is left as it is.
const deleteRemote = async (sh, { release, head, out }) => {
  const ref = `refs/heads/${release}`;

  try {
    await sh(["push", `--force-with-lease=${ref}:${head}`, "origin",
      "--delete", ref]);
    out(`Deleted ${release} on origin.`);

    return true;
  } catch (error) {
    const said = String(error?.message);

    out(/stale info/.test(said)
      ? `Left ${release} on origin: it moved off ${head} after the fetch, `
        + "so it holds work this release did not ship."
      : `Could not delete ${release} on origin (${printable(said
        .split("\n").at(-1))}): delete it once it is checked.`);

    return false;
  }
};

// The local branch, deleted only when it is exactly the released
// commit: one holding more is kept and said.
const deleteLocal = async (sh, { release, head, out }) => {
  const local = await sh(["rev-parse", "--verify", "--quiet",
    `refs/heads/${release}`]).catch(() => "");

  if (!local) return false;
  if (local !== head) {
    out(`Kept the local ${release}: it is at ${local}, not ${head}.`);

    return false;
  }

  const deleted = await succeeds(() => sh(["branch", "-D", release]));

  out(deleted ? `Deleted the local ${release}.`
    : `Could not delete the local ${release}: delete it by hand with `
      + `\`git branch -D ${release}\`.`);

  return deleted;
};

// After main has moved and logMove() has recorded it: the branch goes,
// on origin then locally, and what went is logged. Main has moved, so a
// failure here is said, not thrown. -> { remote, local }, whether each
// was deleted.
export const closeRelease = async (sh, { release, head, out }) => {
  const remote = await deleteRemote(sh, { release, head, out });
  const local = await deleteLocal(sh, { release, head, out });

  if (remote || local) {
    log.info({
      event: "promote.release_deleted", by: "cli", release,
      releaseHead: head, deleted: { remote, local },
    });
  }

  return { remote, local };
};
