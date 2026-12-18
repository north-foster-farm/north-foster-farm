# Rollback

The launch release is fixed forward. Rolling back to the invoice
checkout (`ff6270c`) is not an option (James, 2026-10-18). If the
release misbehaves, maintenance mode stops orders and account changes
while the fix is built, and the fix goes out the normal way.

This page covers that, then the rollback that exists from the second
production release on: publishing the previous deploy of the new site.

## Fix forward

(Titled "At launch: fix forward" until 2026-11-01, #494; it holds
for every release.)

1. **Stop the damage.** Turn maintenance mode on for production:
   `bin/nff --production maintenance on`, or from a phone the signed
   ON link that `bin/nff maintenance links` prints
   (`docs/maintenance.md`). It blocks ordering, checkout, the account
   area, sign-in, sign-up and farm-news sign-ups, on the server, and
   it shows customers one message. Webhooks, Venmo capture, the
   scheduled jobs and admin access keep running, so money already in
   flight still settles. A signed-in admin still gets through, to
   prove the fix.
2. **Look at what is in flight.** Venmo checkouts waiting for capture
   live under `checkout/` in the `orders` store, and capture goes on
   during maintenance.
   ```
   bin/nff netlify blobs:list orders --prefix checkout/
   ```
   Note each key. Also look in Square and PayPal for a payment with no
   order record, as in the daily payments check
   (`docs/daily-check.md`), and refund each where it was taken.
3. **Fix on `next`**, let it reach `staging`, check it there, then the
   coordinator releases it to `main` after James's go, by "Releasing
   to `main`" below: the fix's commit is the cut, and `bin/nff
   promote main release/<name>` fast-forwards `main` to it. The usual
   path applies, including `lint-and-test` (2026-12-15, #902: the
   release branch was a merge commit until linear history reached
   `main`). Whether a fix ships by it or by "Hotfix" in
   `docs/cloud-lanes.md` falls under the open question on the hotfix
   path (entry 7 of "Where the current flow conflicts" there).
4. **Check production** with the live checks on #237 (the launch
   guide's, which is no longer a file),
   then turn maintenance off (`bin/nff --production maintenance off`)
   and confirm an order page loads.
5. **Write down what happened** in the gitignored `incidents/`
   directory at the repo root: what broke, the times, the deploy ids,
   the orders affected. The repository is public for good, so the
   report is written on disk and never pushed. A public issue says only
   that an incident happened, with no customer or order detail
   (`docs/security.md`).

Step 2 is manual on purpose for launch: it needs the Mac, and looking
in Square and PayPal for a payment with no order is done by hand, with
James at his desk for the whole launch. Catching "payment
taken, no order" early belongs to the planned detector (below, #375);
until it lands James runs the same look every morning
(`docs/daily-check.md`). The order page's health relies on the
telemetry already decided. Hardening is post-launch work, not a
blocker.

A wrong word or a layout fault needs no maintenance mode; fix it
forward and say nothing.

## Releasing to `main`

This runbook is written by hand until #904 (Generate the release
runbook from the promote script, checked in CI) is built. From then
the steps are declared once in the promote script, this section is
generated from them, and CI fails when the two differ.

A release is cut on `staging` (James, 2026-11-22, on pull requests
#729, "Release: order page refresh, quieter inbox, guard", and #889,
"Document the hand-rolled release process"): `staging` is held at a
cut until the full e2e run has passed there and a release branch has
been put at that commit, after James has looked, and
`bin/nff promote` moves `main` to it on his go (James, 2026-11-23:
"Really the release is blocked until a release branch exists and the
full e2e suite passes."). `main` is never pushed by hand. The rule is
"Releasing to `main`" in `docs/cloud-lanes.md`. The coordinator runs
these steps.

Step 8's tag needs a tool that is not built ("Not built yet" in
`docs/cloud-lanes.md`; 2026-12-15: this named the rebase step 1 may
call for too, which `bin/nff rebase-staging` now does). Where a
step says so, the coordinator stops there and tells James. No
by-hand command stands in for a missing tool. Step 2's plain push of
`staging` to a cut below `next`'s head is the one move by hand, by
design, and bounded ("Not built yet" in `docs/cloud-lanes.md`).

`<cut>` is the release commit's full SHA, `<name>` the release
branch's short name (a lowercase letter or digit, then lowercase
letters, digits and hyphens) and `<version>` the release's version
("Versions" below). `gh` fills `{owner}` and `{repo}` itself in a
checkout of this repository, so each command runs as written.

1. **See that `staging` holds `main`.**
   ```
   git fetch origin
   git merge-base --is-ancestor origin/main origin/staging; echo $?
   ```
   Pass: `0`. On `1`, `main` is ahead: "When `main` is ahead of
   `staging`" below, then start again here.
2. **Put `staging` at the cut and hold it.** The cut is a landing
   boundary: a commit that was `next`'s head once a landing finished,
   so it carries its own checks. When it is `next`'s head, `bin/nff
   promote staging`. When it lies below, a plain fast-forward of
   `staging`:
   ```
   gh api 'repos/{owner}/{repo}/commits/<cut>/check-runs' \
     --paginate --jq '.check_runs[]
     | select(.conclusion == "success") | .name' | sort -u
   git push origin <cut>:refs/heads/staging
   ```
   Pass: before the push, the first command lists `lint-and-test`,
   `supply-chain`, `codeql`, `build` and `record-shape`, the five
   `promote staging` requires; after it,
   `curl -s https://staging--north-foster-farm.netlify.app/version.json`
   names `<cut>`. Until step 6 nothing else is pushed to `staging`:
   landings go to `next` only. James is not asked to look yet.
3. **Run the full suite on the cut.**
   ```
   git push origin <cut>:refs/heads/e2e/staging-full --force
   gh run list --workflow e2e-staging.yml --branch e2e/staging-full \
     --commit <cut>
   gh run view <run> --json jobs --jq '.jobs[]
     | select(.name == "e2e-staging") | .steps[]
     | select(.name == "Run") | .conclusion'
   ```
   Pass: the run ended in success and the last command prints
   `success`. A run that stood down because `staging` had moved also
   ends green, with `Run` skipped, and does not count. Whether a run
   whose every failure is exempt under point 7 of "Promoting to
   staging and e2e" in `docs/cloud-lanes.md` counts as passed is not
   settled: it is James's open question. `promote` counts it so
   today.

   On a failure, without asking James: classify it, fix it through
   `next`, move the cut up to a landing boundary that includes the
   fix (step 2 again), and run the suite on the new cut (point 5
   there). Pause landings on `next` only if it moves too fast for
   `staging` to settle. Tell James only if the run still fails after
   a couple of tries.
4. **Ask James for his visual checks,** only once step 3 has passed.
   Pass: his word that the cut is fit to ship.
5. **Create the release branch and its pull request.**
   ```
   git push origin <cut>:refs/heads/release/<name>
   gh pr create --base main --head release/<name> \
     --title "Release <version>: <what ships>" --body-file <file>
   ```
   It is the only pull request into `main`. The body lists, as `#N`
   with its title, every pull request at or below the cut that `main`
   lacks, then the steps to run after the deploy. Request James's
   review, with a comment that says what he is approving. Pass: `git
   rev-parse origin/release/<name>` prints `<cut>`, and `gh pr checks
   <pr>` shows `release-audit` green.
6. **Let `staging` move on.** The branch now holds the cut, so
   `bin/nff promote staging` takes the landings that waited. Pass:
   `git merge-base --is-ancestor <cut> origin/staging; echo $?`
   prints `0`.
7. **On James's go, promote moves `main`.** His go is the `LGTM`
   label on the release pull request and his word that production
   may take it.
   ```
   bin/nff promote main release/<name> --dry-run
   bin/nff promote main release/<name>
   ```
   It moves `main` whether `staging` still stands at the cut or has
   moved on, and refuses unless, on `<cut>`:
   - `main` can fast-forward to it with no merge commit between;
   - `staging` was once pushed or force-pushed to exactly `<cut>`;
   - `lint-and-test`, `supply-chain`, `codeql`, `build` and
     `release-audit` are green;
   - the release pull request is open and ready for review, its head
     is `<cut>`, and its `LGTM` is still on, newer than the branch's
     last push and put on by a person, not a bot;
   - the full run of step 3 passed while `<cut>` was `staging`'s
     head, or every failure is exempt, or James listed each under
     `## Failing tests shipped past` in the pull request's body
     before he labeled it (point 7 of "Promoting to staging and
     e2e").

   Without a release pull request it opens one and stops. It runs the
   dependency audit again on `<cut>` and reports it without blocking
   on it. Its guards and logs are "A release branch
   to `main`" in `docs/security.md`. When a failed run ships, it logs
   `promote.exemptions` or `promote.override`: say which in a comment
   on the release pull request too, with the run and each test.

   Pass: `git rev-parse origin/main` prints `<cut>`, GitHub shows the
   release pull request as merged, and once Netlify has built,
   `curl -s https://www.northfosterfarm.com/version.json` names
   `<cut>`.
8. **Tag and finish.** Once `main` has moved, promote files each
   flaky test of the full run in the open "Next release" milestone,
   as `Flaky e2e test: <spec> › <title>`, or comments on the open
   issue there that names it. Then it deletes `release/<name>` on
   origin, only while the branch still stands at `<cut>`, and the
   local branch when it is at `<cut>`, and says what it left. The
   tag on `<cut>` keeps the commit and marks what shipped for the
   ranges "Rolling back" reads. **Not built: #903** (Tag every
   release with a CalVer version): until it lands, no tag is made by
   hand, and from `2027.1` on the coordinator tells James. Then run
   the after-deploy steps the pull request lists and the live checks
   on #237 (the post-deploy checklist). Pass: `git ls-remote --heads origin
   release/<name>` prints nothing, every after-deploy step and live
   check is ticked where it is listed, every flaky test has an open
   issue, and, once #903 is built, `git ls-remote --tags origin
   <version>` prints `<cut>`.

### Versions

Every release is tagged CalVer, `YYYY.MINOR.MICRO` (James,
2026-11-22): `2027.1`, then `2027.2`. Micro is left off until
needed: a hotfix on `2027.5` is `2027.5.1`. The count resets each
January. The tag is on the released commit and never moves.

The scheme starts in 2027 (James, 2026-12-15): the first tag is
`2027.1`, the release waiting in December 2026 ships untagged, and no
past release is tagged. With no version to name it, that release's
branch takes a name that is not one, `release/2026-12`, and its pull
request's title names the branch in place of `<version>`.

### When `main` is ahead of `staging`

`bin/nff hotfix` leaves `next`, `staging` and `main` at one commit,
so this arises only when `main` took a commit some other way. Then
`staging` is rebased onto `main` and force-pushed, `next` and the
lanes with it, and every check and the full run start again on the
new commits.

The coordinator does this with `bin/nff rebase-staging` and does not
wait for James's okay: it stops landings on `next`, runs the command
and tells James (James, 2026-11-22). The window is never opened by
hand. The command takes two runs, `next` first, since the "required
checks" ruleset lets `staging` take only a commit whose checks
passed, and those run on a push to `next`.

1. **Plan it.**
   ```
   bin/nff rebase-staging --dry-run
   ```
   It prints how many commits each branch replays onto `main`, the
   checks `staging` waits for and the lanes that must rebase, and
   changes nothing. It refuses while the working tree is dirty or
   `staging` already holds `main`. Pass: the plan names `main`'s
   commit.
2. **Rebuild both branches and push `next`.**
   ```
   bin/nff rebase-staging
   ```
   It rebases `staging` onto `main`, then `next`'s own commits onto
   the rebuilt `staging`, in a scratch worktree that moves no branch
   of the checkout and runs no hook. It pushes nothing when the
   rebuild is not clean: a conflict, a merge commit among the commits
   it replays, or a rebuilt branch whose tree differs from its old
   self merged with `main`. It records the commits it found and built
   in `nff-rebase-staging-record.json` in the git common directory,
   written whole and linked into place, never over another record, so
   it refuses while one is there. The record names the process that
   wrote it, and while that run is under way every other run leaves
   the record alone and refuses (2026-12-15, #1049). It names the
   process by number, start time and command line, so a number that
   another program has since been given reads as a run that ended
   (2026-12-15, #1056). Then, inside a
   window on the "no force-push or
   deletion" ruleset (25361439), force-pushes `next` to the rebuilt
   `staging` and keeps the rebuilt `next` as `rebase-staging/next` and
   the old one as `rebase-staging/was-next`. Pass: `git rev-parse
   origin/next` prints the rebuilt `staging`'s SHA the command named,
   and `origin/staging` has not moved.
3. **Wait for the checks on `next`:** `lint-and-test`,
   `supply-chain`, `codeql`, `build` and `record-shape`, the five
   `promote staging` requires. Pass: all five are green on that
   commit.
4. **Run it again,** on the same machine, since it moves only what
   the record holds.
   ```
   bin/nff rebase-staging
   ```
   It refuses unless `main`, `staging`, `next` and both spare
   branches on origin are exactly as the record has them, naming any
   that differs, and pushes nothing from a record whose rebuilt `next`
   is not built on its rebuilt `staging`, or whose rebuilt `staging`
   is not built on its `main`. Then, in a second window, it forces
   `staging` to
   that commit and `next` to the rebuilt `next`, and deletes both
   spare branches and the record. While a check is still running it
   refuses and says to run it again. A check that ended any other way
   than green, a landing on `next`, a moved `main` or a moved spare
   branch gets a refusal that names it and says to abort. A push
   that reached origin but reported a failure (a dropped connection,
   Ctrl-C, a failed restore of the ruleset) is never undone: run it
   again, and it moves `next` on if it has not moved, deletes what is
   left of the spare branches and the record, and says the rebase is
   done. A record left by a second run that finished but died before
   removing it, with `staging` promoted since, is no dead end: a
   plain run sees no spare branch and origin's `staging` and `next`
   built on the rebuilt commits, removes the record, says so and
   stops, and a new rebase can start (2026-12-15, #1049). Pass:
   `git merge-base --is-ancestor origin/main
   origin/staging; echo $?` and
   the same for `origin/staging` and `origin/next` each print `0`,
   and `git ls-remote --heads origin 'rebase-staging/*'` prints
   nothing.
5. **Or undo the first run,** when step 4 says to abort.
   ```
   bin/nff rebase-staging --abort --dry-run
   bin/nff rebase-staging --abort
   ```
   It trusts the record, not origin's spare branches. Inside a window
   it puts `next` back at the commit the first run found it at, keeps
   any commits that landed on `next` since as `rebase-staging/landed`,
   lists them with the git commands that bring them back, and deletes
   the other spare branches and the record. It refuses, pushing
   nothing, when this machine has no record, when the record's
   rebuilt `next` is not built on its rebuilt `staging` or that on its
   `main`, as step 4 refuses (2026-12-15, #1056), once `staging` is not
   where the record has it (a second run that reached origin is
   finished by step 4, never undone), when `next` is neither the
   commit the first run pushed nor built on it, and when it would
   keep a landing while `rebase-staging/landed` is already on origin.
   An abort that reached origin but reported a failure leaves only
   the record, which the next run of either form deletes, saying what
   it found and starting nothing. When that abort kept a landing, the
   run first prints the commands that bring it back, base commit
   included, since the record that holds the base goes next
   (2026-12-15, #1049). Pass:
   `git rev-parse origin/next` prints the old `next` the command
   named, and `git ls-remote --heads origin 'rebase-staging/*'`
   prints only `rebase-staging/landed`, if anything landed. Then
   start again at step 1 of this list, and once step 4 has passed,
   bring the landed commits back with the commands it printed:
   `git switch -c landed origin/rebase-staging/landed`, then
   `git rebase --onto origin/next <rebuilt staging>`, landed on
   `next` as any change lands. `<rebuilt staging>` is the old one,
   which the landing was built on, not the one the fresh run made:
   the SHA the abort printed or, when the abort reported a failure,
   the one the next run printed in its `git rebase --onto` line before
   it deleted the record (2026-12-15, #1056: this named only the
   abort). Delete `rebase-staging/landed` after.
6. **Tell the lanes it names to rebase,** once step 4 has passed,
   each with `git rebase --onto origin/next <old next>`, the SHA it
   prints, then open landings on `next` again and start the release
   at step 1 of "Releasing to `main`", since every commit id has
   changed. Pass: for each named lane, `git merge-base --is-ancestor
   origin/next origin/<lane>; echo $?` prints `0`.

Around each force-push it uses `window()` and the preflight in
`bin/hotfix.mjs`. It refuses unless the live ruleset covers exactly
`next`, `staging` and `main`, with its no force-push and no deletion
rules, and unless no saved copy is left from an earlier run. It
saves its copy without overwriting one, in the git common directory
under hotfix's own filename (`nff-hotfix-ruleset-25361439.json`), so
a later `bin/nff hotfix` refuses while the file is there. It restores
the ruleset on exit and on INT, TERM and HUP, and reads the whole
ruleset back, every guarded field, before it deletes the saved copy.
Each `gh` call and `git push` inside a window times out after
`NFF_WINDOW_TIMEOUT_MS` milliseconds, five minutes when unset: the
hung process is killed, the ruleset restored and read back, and the
command exits non-zero with a refusal that says the call timed out
and the ruleset is restored. A read of the ruleset that times out
before the window narrows it says the ruleset was never changed, and
a narrowing that times out says nothing was pushed. A push that timed
out may have reached origin all the same, so the first run keeps its
record, marked: the next run carries on from a push that landed after
all, and makes again one origin holds nothing of. Every other run
keeps its record after a timeout too, and its next run reads origin
and carries on (2026-12-15, #1056: this said to run it again with
`--dry-run` to see where things stand). A value of
`NFF_WINDOW_TIMEOUT_MS` that is not a whole number from 1 to
2147483647, the most a timer holds, is refused before anything
changes. `staging` takes the rebuilt commit by promote's gate, which
counts a check only from the CI workflow's own run for the commit
("Fast-forward only" in `docs/security.md`). A record that cannot be
read is refused, never trusted, with its file named and what to do.
Each push logs `rebase-staging.push` with the branch and its commits
before and after: a line sent to the log store before the push
starts, and one with its outcome after. It never pushes `main` and
rebases no lane itself.

Only the coordinator runs it, and that is a rule, not a lock. What
guards the ruleset is the admin scope of the `gh` token, and every
local agent on this Mac shares that token.

Some failures surface only at the next run of this command or of
`bin/nff hotfix`: a `kill -9` or a laptop that sleeps inside a window
leaves the ruleset narrowed and the saved copy in place until the
next run refuses on it. (2026-12-15: this section said the command
was not built and listed what it must do. Later that day, #1049,
Release tools: check gate by app and latest run, hotfix's spare
branch, window timeouts, took a hung `gh` call or push off this
list, since both now time out.)

### When a release tool needs a person

A refusal of `bin/nff rebase-staging` or `bin/nff hotfix finish` that
needs a person names one of the sections below (2026-12-15, #1056).
Every other refusal says in its own words what to run. In these
steps, `f` is the rebase-staging record:

```
f="$(git rev-parse --path-format=absolute --git-common-dir)"
f="$f/nff-rebase-staging-record.json"
```

#### A rebase-staging record held by a run that ended

A run refuses while the process its record names is alive, by number,
start time and command line. A record written before 2026-12-15
names only the number, so any live process with that number holds
it.

1. `cat "$f"`, and note `owner.pid`.
2. `ps -o lstart=,args= -p <pid>`. If that is a run of
   `bin/nff rebase-staging`, wait for it to end, then run
   `bin/nff rebase-staging --dry-run`.
3. If it is anything else, take the owner out of the record and
   keep the rest:
   ```
   node -e '
     const fs = require("node:fs");
     const [file] = process.argv.slice(1);
     const r = JSON.parse(fs.readFileSync(file, "utf8"));
     delete r.owner;
     fs.writeFileSync(file, `${JSON.stringify(r, null, 2)}\n`);
   ' "$f"
   ```
4. `bin/nff rebase-staging --dry-run`. Pass: it prints a plan, not
   this refusal.

#### A lost or unreadable rebase-staging record

Run two and `--abort` trust only the record, on the machine that ran
the first run. When that machine is gone, or the record is torn or
not one line, write it again from origin, which holds every commit it
named while both spare branches are there.

1. Move a record that is there aside: `mv "$f" "$f.bad"`.
2. Check that the branches are as the first run left them:
   ```
   git fetch origin
   git merge-base --is-ancestor origin/main origin/next; echo $?
   git merge-base --is-ancestor origin/next \
     origin/rebase-staging/next; echo $?
   git range-diff origin/staging..origin/rebase-staging/was-next \
     origin/next..origin/rebase-staging/next
   ```
   Pass: both print `0`, and the range-diff pairs each commit `next`
   had of its own with its rebuilt copy.
3. Write the record:
   ```
   set -- $(git rev-parse origin/main origin/staging \
     origin/rebase-staging/was-next origin/next \
     origin/rebase-staging/next)
   printf '{"main":"%s","staging":"%s","next":"%s",'\
   '"rebuiltStaging":"%s","rebuiltNext":"%s"}\n' "$@" > "$f"
   ```
   When step 2 fails for `rebase-staging/next`, give `rebuiltNext`
   the same SHA as `rebuiltStaging` (`origin/next`), so that only
   `--abort` can use the record: it puts `next` back and deletes the
   spare branches.
4. `bin/nff rebase-staging --dry-run` (or `--abort --dry-run`), then
   go on at step 4 or 5 above. Pass: the plan names the SHAs written.

#### Staging moved during a rebase

The first run left `staging` where it found it, and something moved
it since. Neither the second run nor `--abort` moves a `staging` it
did not find, so `staging` goes back by hand. That push needs the "no
force-push or deletion" ruleset (25361439) off, which only James does,
as when CI is down ("Fast-forward only" in `docs/security.md`).

1. See what moved it: `git fetch origin`, then
   `git log --oneline <staging>..origin/staging`, where `<staging>`
   is the record's `staging` (`cat "$f"`).
2. Save it: `git branch staging-moved origin/staging`.
3. James turns ruleset 25361439 off (Settings, Rules, Rulesets),
   pushes
   `git push --force-with-lease=refs/heads/staging:$(git rev-parse
   staging-moved) origin <staging>:refs/heads/staging`, turns it on
   again and writes it up in `incidents/`.
4. `bin/nff rebase-staging --abort`, which now finds `staging` where
   the record has it and puts `next` back.
5. Bring the saved commits onto `next`:
   `git rebase --onto origin/next <staging> staging-moved`, landed by
   pull request, then start again at step 1 above. Pass:
   `git ls-remote --heads origin 'rebase-staging/*'` prints nothing
   once step 4 is done.

#### A rebase-staging finish that cannot account for a branch

`staging` holds the rebuilt `staging`, so the second run reached
origin, but a spare branch moved, or `next` is neither the rebuilt
`staging` nor built on the rebuilt `next`. What is left to finish:
`next` on to the rebuilt `next`, the spare branches deleted, and the
record removed.

1. `git fetch origin`, and save each spare branch the refusal names:
   `git branch <name>-moved origin/<name>`, then delete it on origin:
   `git push origin --delete <name>`.
2. If `next` is the problem, save it too
   (`git branch next-moved origin/next`), and James puts it at the
   record's `rebuiltNext` with the ruleset off, as in step 3 of
   "Staging moved during a rebase".
3. `bin/nff rebase-staging`, which moves `next` on if it has not
   moved, deletes what is left and removes the record. Pass: it says
   the rebase is done.
4. Land what was saved on `next` by pull request.

#### A rebase that stops on a conflict

The first run resolves no conflict, and pushed nothing. The rebuild
is then done by hand, and pushed by James with the ruleset off, as in
step 3 of "Staging moved during a rebase".

1. Rebuild `staging`: `git fetch origin`,
   `git switch -c rebuilt-staging origin/staging`,
   `git rebase origin/main`, resolving each stop with `git add` and
   `git rebase --continue`.
2. Rebuild `next`: `git switch -c rebuilt-next origin/next`,
   `git rebase --onto rebuilt-staging origin/staging`, resolving
   likewise.
3. James pushes `rebuilt-staging` to `next`, leased on `origin/next`,
   with the ruleset off. Once `promote staging` would pass on it, he
   pushes it to `staging` and `rebuilt-next` to `next` the same way.
4. Tell the lanes to rebase, as in step 6 above.

#### A second hotfix finish without its record

The first `bin/nff hotfix finish` writes the commit it pushes to
`hotfix/rebuilt` to `nff-hotfix-rebuilt` in the git common directory.
The second moves nothing unless `hotfix/rebuilt` on origin is that
commit.

1. Run the second finish on the machine that ran the first, if it is
   still there. If not:
2. Check `hotfix/rebuilt` against the commit the first finish named
   ("the rebuilt next waits as hotfix/rebuilt"), and that it holds
   only `hotfix/next`'s own commits on `next`:
   ```
   git fetch origin
   git range-diff origin/hotfix/staging..origin/hotfix/next \
     origin/next..origin/hotfix/rebuilt
   ```
3. Write it:
   ```
   git rev-parse origin/hotfix/rebuilt > "$(git rev-parse \
     --path-format=absolute --git-common-dir)/nff-hotfix-rebuilt"
   ```
4. `bin/nff hotfix finish --dry-run`, then `bin/nff hotfix finish`.

#### A hotfix/rebuilt that moved

Something was pushed to `hotfix/rebuilt` after the first finish. The
second refuses, since it would move `next` to a commit no finish
checked. The refusal prints both SHAs: `<moved>`, where the branch is
now, and `<kept>`, where the first finish left it.

1. Save what was added first:
   `git fetch origin && git branch hotfix-added <moved>`.
2. Then put the branch back. `hotfix/rebuilt` is not a protected
   branch, so this needs no window:
   `git push --force-with-lease=refs/heads/hotfix/rebuilt:<moved>
   origin <kept>:refs/heads/hotfix/rebuilt`.
3. `bin/nff hotfix finish`.
4. Once the hotfix is done, bring the saved commits onto `next`
   (`git rebase --onto origin/next <kept> hotfix-added`) and land
   them by pull request.

## A bad dependency: two cases

An exploited dependency calls for opposite moves depending on how it
got here (James, 2026-10-18; the policy is in `docs/security.md`).

**Case A: a bad release we adopted** (a hijacked or malicious
version).

1. Roll back, to a deploy built before the bad version entered the
   lockfile. The "Rolling back" steps below apply; with the rule for
   key changes, this is the deploy that also predates any key change.
2. Revert the lockfile on `next` and pin away from the bad version.
3. **Treat it as a leak.** Every secret the code could reach, at build
   time or at run time, is rotated under the leak procedure in
   `docs/secrets.md`: revoke at once, no overlap. That makes the
   rolled-back deploy's keys dead, so it is a target only until the
   new keys are live; then fix forward or revert on `next` and
   promote.
4. Write it up in `incidents/`.

**Case B: an actively exploited flaw in a version we have had for a
while.** Rolling back does not help, because earlier versions carry
the flaw too.

1. **Fix forward.** Adopt the patched release at once. The 7-day
   cooldown is waived for that one package and version, with
   `bin/nff supply waive <package> <version> --advisory GHSA-...
   --reason "..."`, which records it and prints the line for the pull
   request. The signature check still applies.
2. **Contain the exposure** until the patch is live: maintenance mode
   (`bin/nff --production maintenance on`), or switch off just the
   affected feature if that is enough.
3. The pull request to `main` still needs James's approval, and the
   waiver is recorded in it and in `incidents/`.

## From the second release: two ways back

From the second production release, production has a previous release
of the new site to go back to. The one-tap rollback (next section)
automates the publish path below; until it is built, these are the
manual steps.

| | Publish a previous deploy | Revert on `next` and promote |
| --- | --- | --- |
| What happens | Netlify serves an older atomic deploy: its HTML, its functions, its schedule | A new commit on `next` undoes the release; it goes to `staging` and is released to `main`, and Netlify builds and publishes it |
| Live in | Seconds once the call is made (Netlify: "instantaneous") | Green checks on `next`, the full e2e suite on `staging`, James's approval, the release steps and a build: a few minutes once he approves and the suite has passed (#502, 2026-10-28) |
| Env vars | The values set when that deploy was built (see below) | The values set now |
| Survives the next push | Only if auto publishing is locked | Yes |
| Needs | The deploy still to exist (30 days on this plan) | git, and GitHub Actions up |
| Undo | Publish the release deploy again | Revert the revert |

Publish a previous deploy first. It is the fast path, it touches
nothing in git and no branch rule applies to it. Revert on `next` and
promote (or unlock) once the rollback has been live 24 hours with no
fix ready, or as soon as anything else must reach production,
whichever comes first: the lock blocks every publish from `main`.
Revert earlier when the old deploy has been deleted or was built
before a key whose old credential is revoked.

Two words, kept apart. A **redeploy** runs a new build, with today's
env values. **Republishing** an old deploy (`restoreSiteDeploy`) runs
no build and serves what was built then.

Netlify's word on env vars: "Each deploy ... uses the environment
variable values that were set at the time of deployment"
(docs.netlify.com/build/functions/environment-variables). So a
republished deploy should carry its own snapshot, not today's values.
This is inferred for a restored deploy; the docs do not say it
outright. The env-snapshot test (see "The rehearsals") proves it on
staging before the second production release. Until its result is recorded on #267 and here, the rule below
stands.

**The rule for key changes.** Netlify applies an env change only to a
new build. After a production key changes, the previous deploy, the
instant rollback target, still holds the old key. Whether that key
still works depends on why it changed (`docs/secrets.md`, rule 6):

- **After a routine rotation, a deploy built before it works for the
  31 days of the overlap,** or until the old credential's own Jan 31
  expiry, whichever is first. Within that window the previous deploy
  is a safe target. The window and its end date are in the rotation
  log, which has a `revoked` line once the old credential is gone.
- **After a leak, or once the old credential is revoked, it holds a
  dead key.** Never publish a deploy built before that change. Roll
  back past one by reverting on `next` and promoting, which builds
  with current values, or fix forward. A secret we generate ourselves
  (`STAGING_TOKEN`, `MAINTENANCE_SECRET`) has no overlap, so any
  deploy built before its change is already past the floor.

The deploy built after a key change is the new rollback floor, and
the floor moves up to it the day the old credential is revoked.

## The one-tap rollback (designed 2026-10-18, not built)

James's direction on #267 (comment 6246673085). It is post-launch work,
built before the second production release, when production first has
a previous release of the new site to go back to. Design first, with
James's approval before anything is built; the exact signed-link
design is the open item. What he has decided:

- **Rollbacks don't wait for a human.** James is told, at
  `DEV_NOTIFICATIONS_EMAIL`, as early as possible, and no stage has a
  human bottleneck except the one tap that starts it.
- **James starts it, with one tap** from an email or the admin
  dashboard. Jim does not get the option unless a reason comes up.
  The tap is bound to James's identity: a bare emailed link is not
  enough. The expected shape is a signed, single-use, short-lived link
  that opens a dashboard page behind his existing sign-in, with one
  "Roll back now" button.
- **Everything after the tap is automatic, and James is told at
  each step:** (1) snapshot the work in flight, meaning Venmo
  checkouts awaiting capture and any payment Square or PayPal
  confirmed with no matching order; (2) re-publish the target; (3)
  lock auto publishing; (4) verify the target is live (health,
  checkout config and the order page); (5) email affected customers
  from sales@ with a template James approves in advance, and email
  James the same list with what to do about each order (refund, fill
  in, or re-order); (6) write the incident record, in the gitignored
  `incidents/` folder and, once the dashboard pages exist, there,
  never on a public issue. If any step fails, alert loudly and stop;
  never retry a publish in a loop.
- **No automatic detection starts a rollback.** Healthchecks,
  UptimeRobot and Axiom alerts stay as they are. The one exception is
  a dedicated detector for "orders not being recorded", a payment
  confirmed by Square or PayPal with no matching order record. It
  never starts a rollback; it pushes James's phone (ntfy), emails
  `DEV_NOTIFICATIONS_EMAIL` and the alerts check, and repeats until
  acknowledged, with the payment ids, the rollback link and the
  incident page in every alert. The design proposes the reconciliation
  window and how to handle false positives.
- **Incident pages in the admin dashboard.** General pages for a bad
  deploy with an unknown cause: what a rollback does and doesn't undo;
  plain answers to "Do card payments work right now?", "Venmo?",
  "Are emails going out?", "Can customers sign in?"; step-by-step
  recovery; how to roll forward. Scenario pages for the likeliest and
  worst cases (agents propose the list; start from orders not
  recorded, card payments failing, Venmo failing, the order page
  down, emails not sending, a bad price or stock count, the scheduled
  jobs stopped). Every alert and rollback email carries the relevant
  information or a link to the right page.

- **If James is unreachable, Jim switches on maintenance mode** and
  waits for James. Jim never rolls back.
- **A second address, the escape valve.** The env var
  `ESCALATED_NOTIFICATIONS_EMAIL` holds `office@northfosterfarm.com`.
  It is separate from `DEV_NOTIFICATIONS_EMAIL` (`dev@`), which takes
  every other alert, the full technical stream, for James alone. The
  escalation address receives exactly one kind of message, for the
  "orders not recorded" emergency only, in plain, non-technical
  language: James has not responded, switch on maintenance mode, here
  is the signed ON link. Jim is a non-technical partner and gets
  nothing else from the system, since more would make a bad situation
  worse. A test proves that no alert except this escalation can reach
  the address (`test/rotation.test.mjs`, "never lets an alert reach
  the escalation address").
- **Trigger.** The alert is `orders.not_recorded` (a payment taken,
  no order). The escalation sends its message an hour after the alert
  is raised, and again every hour while it is unacknowledged. The
  variable is in `docs/secrets.md`, the env samples and `env check`,
  and is required in production; staging has its own value, never
  production's.
- **Not built yet.** The detector that raises `orders.not_recorded`
  does not exist (#375), so the escalation has nothing to watch; the
  daily payments check (`docs/daily-check.md`) stands in until then. The
  acknowledgement is `acknowledge` in `lib/health.mjs`, but no CLI
  command or dashboard button calls it. Build one with the detector,
  or the escalation cannot be stopped short of the next alert after
  a restart. This is an open item for the rollback design.
- **Wording.** The message is a draft, `escalation` in
  `lib/templates.mjs`: "James hasn't responded to an urgent problem
  with online orders", with a "Switch on maintenance mode" button.
  James approves the words before it ships (2026-11-01, #494: this
  said "before launch", which passed with the draft unapproved).
- **Hard gate.** The one-tap rollback must be built and rehearsed
  before the second production release. It is a blocking step in the
  launch guide and in the post-deploy checklist (#237): that release
  cannot ship without it.

Nothing here is written down elsewhere yet beyond the issue comment;
the design document is the first deliverable.

## Rolling back

The site id is in `.netlify/state.json` of a linked checkout.
`netlify api` takes path parameters in `--data`.

1. **Decide.** Roll back for a broken order path that a fix cannot
   reach production within the hour: payments failing, orders not
   recorded, the order page not loading. A wrong word or a layout
   fault is fixed forward. Put maintenance mode on first if
   customers could be hurt while you decide
   (`bin/nff --production maintenance on`).
2. **Look at what is in flight**, as in "Fix forward" step 2.
3. **Search the release's commits for `Record-shape:`**
   (`git log --grep 'Record-shape:' <previous release>..<release>`).
   If any commit carries a trailer other than `Record-shape: none`,
   the release changed a stored record: switch maintenance mode on
   before publishing the older deploy, so old code never writes
   beside new-shaped records, and leave it on until the checks pass.
4. **Pick the target**: the previous release's deploy, built after the
   last key change. Its id is on the release's issue.
   ```
   bin/nff netlify api listSiteDeploys \
     --data '{"site_id":"<id>","branch":"main","per_page":5}' \
     | jq -r '.[] | [.id, .commit_ref[0:7], .published_at] | @tsv'
   ```
5. **Publish it.**
   ```
   bin/nff netlify api restoreSiteDeploy \
     --data '{"site_id":"<id>","deploy_id":"<target id>"}'
   ```
   Or, in the UI: Deploys, open the deploy, Publish deploy.
6. **Lock auto publishing**, so the next push to `main` builds but does
   not publish. Netlify's docs imply that publishing an old deploy
   does not lock by itself.
   ```
   bin/nff netlify api lockDeploy --data '{"deploy_id":"<target id>"}'
   ```
   Or Deploys, Lock to stop auto publishing.
7. **Confirm the target is live**: `/api/health` answers 200,
   `/api/checkout/config` shows the production application id
   (`sq0idp-`), and `/order/` loads. Do not place an order.
8. **Write it down** in the gitignored `incidents/` directory: what
   broke, the time, the deploy ids. A public issue says only that an
   incident happened.
9. **Watch the clock.** Once the rollback has been live 24 hours with
   no fix ready, or as soon as anything else must reach production,
   unlock, or revert on `next` and promote (below). The lock blocks every publish
   from `main`.

## What a rollback does not undo

A rollback swaps code. Everything the release wrote or registered
outside the deploy stays.

- **Blobs.** The stores are site-wide: both versions read and write
  the same `orders`, `customers`, `auth`, `stock` and `jobs`. A
  release that changed a record's shape leaves records the older code
  must still read. Any commit that changes the shape of a stored
  record (Blobs keys, record fields, a data migration) carries a
  trailer, `Record-shape: <what changed>`, or `Record-shape: none`
  where the commit touches the store code but changes no shape. The
  trailer needs a value, so the check cannot be met by accident.
  Before publishing an older deploy, search the release's commits for
  it (Rolling back, step 3); maintenance mode goes on first when a
  trailer says anything but `none`. See "The record-shape check".
- **Gift card money on a credit ledger** (2026-12-15, #1029). Code
  from before gift cards reads a gift card entry (`from.kind`
  `"giftcard"`, `expiresAt: null`) as expired, and its spend sort
  throws on the missing expiry, so store credit breaks at checkout for
  that account. Nothing writes such an entry until the card step
  ships in the same release, so this applies from the first card
  added to an account: rolling back past it then needs maintenance
  mode until the site rolls forward. Older code also ignores
  `movingTo`, `movingSince` and `movingBy`, the marks that freeze a
  ledger while it moves to a new address, and a rename's job record
  (2026-12-16: this named a record's `renamedFrom`, which renames no
  longer write), so roll back only with no rename, merge or email
  change under way
  (`bin/nff groups credit <email>` shows a ledger still moving).
- **Store credit that never expires** (2026-12-15). Every new store
  credit grant stores `expiresAt: null`. Code at 0cd9049b8, on `next`
  just before the change, reads such a grant as expired: it counts
  for nothing in the balance, on `/api/me` and at checkout, `groups
  credit --void` skips it, `groups credit` lists it as "expired", and
  its grant email waits. Code on `main` before gift cards also reads
  it as expired, and its spend sort throws a TypeError ("Cannot read
  properties of null") once the null grant follows another entry on
  the ledger, as a new grant does, so any checkout using that
  account's store credit fails. Either way the grant stays on the
  ledger untouched: a balance looks gone after a rollback, yet nothing
  is lost, and rolling forward counts it again. A grant whose recorded
  `expiresAt` has passed reads as expired on older code too.
- **Balances chosen at checkout** (2026-12-15, #1029, step 2). An
  order paid partly or wholly by gift card money holds
  `totals.giftCard` and `totals.giftCardFee`, a payment with `via`
  `"giftcard"` and, once refunded, a refund with `via` `"giftcard"`.
  Older code ignores the gift card fields, so it reads such an order
  as owing what the gift card paid, finds no reference for its
  payment (`paymentRef` gives null) and skips it in a refund, and
  words it "by giftcard" in emails. A store credit grant carries
  `toldAt` (null until its email goes) and `noticeKey` (the key
  its email goes under), which older code ignores, and a farm grant has `from.kind` `"farm"` with no group, which
  older code's `groups credit --void` logs to a group named
  `undefined`. Square orders name the discount "Store credit", where
  older code wrote "Group credit". Roll back past this with no gift
  card order still open, or refund those orders by hand. The orders
  store gains `attempt/<key>` records, one attempt of a submission
  at a time (`lib/attempts.mjs`): older code never reads them, and
  the jobs delete them a day on, a step older code lacks, so after a
  rollback they stay until deleted by hand.
- **Store credit on fees** (2026-12-15). An order whose store credit
  paid part of a fee holds `totals.creditFee`, the part of
  `totals.credit` that went to the fees, and its Square order has the
  fee charges lowered by it. Older code ignores the field: it reads
  `totals.credit` whole as the "Store credit" discount and charges the
  fees whole, so any Square order it builds from such a record owes
  more than the customer was charged. Refunds
  and the ledger are unaffected, as `totals.credit` is still what
  store credit paid. Roll back with no such order still open, or
  change those orders by hand.
- **Gift cards** (2026-12-15, #1029). The orders store gains
  `giftcard/<number>`, `giftcard-code/<sha256>`, `giftcard-seq/<year>`,
  `giftcard-open/<number>` and `giftcard-sale/<Square order id>`, the
  auth store `rate/giftcard/<email>`,
  `rate/giftcard-ip/<sha256>` and `rate/giftcard-ip/none`, and the
  customers store `credit-closed/<hashed email>`, an hour's mark on a
  deleted account's address, and `credit-moved/<hashed email>`, a
  week's mark of where an address with no ledger moved. Code from before gift cards reads none of
  them (the backup copies them as it copies every key), so they sit
  unread through a rollback, and a card claimed whose grant had not
  landed waits for the jobs until the site rolls forward. A card holds
  its `key` and, for a sale by hand, the Square ids of its order,
  payment and customer (`square`), which older code carries unread. A
  ledger closed for a deletion (`closing`) is one older code reads and
  writes as open: roll back only with no deletion under way, and finish
  one that failed first (`bin/nff customers forget` run again). Such
  a ledger's `reissued` and `codeSeed` and a merged grant's
  `mergedAt` are unread by older code and harmless, and a dropped
  deletion's `voided` line (reason `reissued`) reads there as a void.
  A card's `scrubOnSend`, on one bound for a deleted address, is unread
  too: older code sends it on its day and leaves it named until the
  seven-year scrub. So is `messageOnSend`, on a card whose buyer was
  deleted, which older code sends with its message kept. The records
  of a card's send (`job/giftcard-send/<number>`, jobs store) are
  unread by older code, which sends each owed card with a new code as
  before: a send the newer code left mid-email may then reach the
  recipient twice, and only the newer email's code works.
  Older code has no `/api/gift-cards/` endpoints,
  so a code cannot be added or checked meanwhile, and its account
  deletion removes no ledger and reissues no gift card balance: delete
  no account with a gift card balance until the site rolls forward.
- **Webhooks.** PayPal, Square and Resend keep sending to the same
  URLs. An endpoint the older code lacks answers 404; PayPal retries,
  and Resend may disable an endpoint that keeps failing. After
  rolling forward, check each is still enabled.
- **Env vars.** Variables a release added stay set, and unsetting one
  changes nothing until the next deploy.
- **Scheduled functions.** The published deploy's schedule is the one
  that runs.
- **Emails already sent.** They cannot be recalled, and their links
  keep pointing at the live site.
- **Open tabs.** HTML revalidates on every load (`netlify.toml`), so a
  fresh page is the older one at once. A tab already open may call an
  endpoint the older code lacks.
- **Square and PayPal.** Payments, Square customers and Square orders
  stay. Refund them with `bin/nff` from a checkout of `next`.

## The record-shape check

`bin/check-record-shape.mjs` is the rule. If the commits in
the checked range touch any of these paths (`SHAPE_PATHS` in the
script; change them there), at least one commit in the range must
carry the trailer:

- `netlify/functions/lib/store.mjs` (stores and keys)
- `netlify/functions/lib/records.mjs` (order and customer records and
  their indexes)
- `netlify/functions/lib/auth-records.mjs` (the auth store's index of
  sign-in records by customer, #508). Code from before it writes
  sessions and links with no index key, so after rolling back past it
  and forward again, run `bin/nff auth backfill-index --apply`
- `netlify/functions/lib/checkout.mjs`, `edit.mjs`, `account.mjs`,
  `admin.mjs`, `forget.mjs`, `backup.mjs` and `stock.mjs` (the code
  that writes, rewrites, restores or removes them)
- `netlify/functions/lib/giftcards.mjs`, `giftcard-claims.mjs`,
  `giftcard-records.mjs`, `giftcard-scrub.mjs`, `giftcard-cart.mjs`,
  `giftcard-limit.mjs` and `giftcard-held.mjs` (gift cards and their
  codes, #1029; the cart's cards, the count of cards emailed to an
  inbox and a held card added 2026-12-15)
- `netlify/migrations/` and `bin/migrations/` (neither exists yet)

A malformed trailer (`Record shape: none`, an empty `Record-shape:`)
fails whatever the range touches. It runs in three places, all strict
(James, 2026-10-20, #283):

- **The pre-push hook** (`.githooks/pre-push`, set up by `npm
  install`) checks the commits the remote branch lacks, or, for a new
  or rebased branch, those since `origin/next`. It refuses the push,
  so the agent who wrote the commit fixes it before anything lands.
- **CI's `record-shape` check** runs on every push and pull request,
  `next` included: a pull request checks its own commits, merge
  commits skipped; a push checks the commits it added. A commit that
  skipped the hook shows red on its own push and is fixed forward.
  It is the check `staging` requires; `main` takes only what
  `staging` has.
- **A run with no usable base** (dispatched, a new branch, a
  force-push whose old tip is gone) checks against `origin/main`.

The release that first puts these files on `main` needs a trailer in
its range: cut it with an empty commit that says `Record-shape: none`
when no shape changed, or what changed when one did. James or the
coordinator makes that statement, not a lane. `--warn` reports
without failing, for an early look.

To read the trailers a release carries, before an older deploy goes
up:

```
git log --grep '^Record-shape:' <old>..<new>
```

## Rolling forward

1. Every order from the rollback window is settled.
2. Publish the release deploy (`restoreSiteDeploy` with its id), or
   the fix's deploy if one was built while locked.
3. **Unlock auto publishing**:
   `bin/nff netlify api unlockDeploy --data '{"deploy_id":"<id>"}'`.
4. **Check each webhook is still enabled**: PayPal, Square and
   Resend. A failing endpoint may have been disabled while the older
   code answered 404.
5. Check `/api/health`, and run one card order in the style of the
   launch guide's live checks.
6. **Rolled back past #787** (address records keyed by a hash)? The
   older code wrote records at address keys, so run
   `bin/nff --production customers rekey`, read its report, then
   again with `--apply` (2026-11-22, #794). It is the same step the
   release that first ships #787 runs right after its deploy, on
   staging and then production.
7. **Rolled back past the feet's rename** (#287, 2026-12-15)? Once
   any stock write has moved the feet's count to `NFF-CHK-FET-10-14`,
   code from before the rename finds no count under
   `NFF-CHK-FET-0075-0125`, so while Square doesn't answer it sells
   the feet by their `inStock` flag alone. Rolled forward, a count
   that code wrote under the old key loses to the one under the new
   key. Read the feet's count with `bin/nff --production stock list`
   and, if it is wrong, set it with `bin/nff --production stock set
   NFF-CHK-FET-10-14 <count>`.

Republishing an older release deploy brings back its env snapshot.
If an env var changed after it was built, redeploy (a new build, with
today's values) instead.

## Reverting on `next` and promoting instead

For a rollback that has to last, when the deploy is gone, or when it
was built before a key change. Ask James before promoting to `main`;
it auto-deploys.

Switch maintenance mode on first when the release carries a
`Record-shape:` trailer (other than `none`), and for any data
migration: the revert builds in minutes, and old code must not write
records beside the new shape meanwhile
(`bin/nff --production maintenance on`, off after the checks).

`next`, `staging` and `main` take only fast-forwards, with linear
history and no bypass (`docs/security.md`). A revert committed on
`main` would leave it holding a commit `staging` lacks, and the next
release would first have to rebase `staging` onto it. So the revert
lands on `next` and is released like any other: the same CI, the same
required checks and James's approval for `main`, nothing skipped. A
revert that touches a lockfile must also pass the `supply-chain`
cooldown, so pinning back to an older version does.

Revert the release on a branch off `next`. If `next` also holds work
that must not ship yet, revert it in the same range by ending the
range at `origin/next` instead, and restore it after the release:

```
git -C <site> fetch origin
git -C <site> switch -c revert-release origin/next
git -C <site> revert --no-edit <first release commit>^..origin/main
git -C <site> push origin revert-release:next
```

The push to `next` starts CI. Once `lint-and-test`, `supply-chain`,
`codeql`, `build` and `record-shape` are green on it, release it by
"Releasing to `main`" above, with the revert's commit as the cut.
`main` moves only after the full e2e suite has passed against
`staging` on that commit and James's `LGTM` is on the release pull
request.

**A release, a revert included, goes from a release branch, never a
merge** (2026-12-15, #902; 2026-11-22: this said every release since
the launch goes as a merge commit). The first three releases were
such merges. Linear history has covered `main` since 2026-11-18,
`staging` now holds those merges, and `main` is again an ancestor of
`staging`. To undo the launch itself, put one commit on `next` that
restores the tree `main` held before the launch merge (`ff6270cf`),
carry it through `staging`, and release it that way. Resetting
`main` to `ff6270cf` instead needs the `no force-push` ruleset off,
which only James can do, and it republishes the invoice checkout
beside records the new code wrote, which the fix-forward rule above
exists to avoid.

If auto publishing is locked, the promotion to `main` builds but does
not publish: unlock, or publish the new deploy. To go forward again,
revert the revert the same way.

If the check cannot pass (GitHub Actions down), nobody can push around
it. Only James can switch the ruleset off in the repository's
settings, push, switch it on again and write it up in `incidents/`.
Publishing the previous deploy needs none of this.

A one-command revert, `bin/nff rollback revert` (branch, revert
range, push to `next`, watch CI, promote twice, stopping on any
failure and asking James for his go before `main`), is planned and
not built: `bin/nff` has no `rollback` command (checked 2026-11-01,
#494). Until it is, run the steps above. It is tracked under After
launch and does not block anything.

## The rehearsals

The rehearsals are three. They were planned for before the launch
(the third before the second production release at the latest), and
none is recorded here as done, so each stays open until its result is
written down (2026-11-01, #494: the launch shipped on 2026-10-26):

- **Maintenance mode, on staging** (a launch guide step): the open-tab
  case, a payment made just before the switch is flipped, and a
  webhook arriving while it is on. The checkout lane's tests cover
  every blocked and allowed path.
- **The webhook registrations, in the sandbox** (agent work, below).
- **The env-snapshot test, on staging** (a launch guide step; it needs
  Netlify access, so it is James or a tool run he allows). Set a
  harmless staging env value and build a deploy. Change the value.
  Republish the older deploy with `restoreSiteDeploy`, which runs no
  build. Check which value its functions see, and whether the
  republish locks auto publishing. Then redeploy and check that the
  new value shows, the other half of the redeploy versus republish
  distinction. Record the result on #267 and here, and remove the
  first "Not verified" item. The rule for key changes stays until
  then.

The drill that rehearsed rolling back to the invoice checkout is
retired: its parts A (publish a deploy of `ff6270c` on production),
B (revert to `ff6270c`, on staging), and C (old code over new
records) existed only for that rollback. Part D stays. The webhook
commands are needed whichever way a problem is fixed, and
an incident needs them known in advance.

### D. The webhooks, in the sandbox

List the registrations the runbook names, so the commands are known
before they are needed: Square's subscriptions
(`GET /v2/webhooks/subscriptions`), PayPal's webhooks
(`GET /v1/notifications/webhooks`), Resend's endpoints in its
dashboard. Expect the staging URLs from `docs/staging.md`. Record the
result on #244.

## Not verified

These were to be settled by the retired drill. They stay open until
the one-tap rollback is built and rehearsed on the new site, before
the second production release. The first is settled sooner, by the
env-snapshot test above:

- That a restored deploy's functions use their build-time env, and
  that `restoreSiteDeploy` does not lock (the env-snapshot test).
- How long a publish takes, call to first good `curl`.
- PayPal's and Resend's retry and disable rules for a failing
  endpoint.
- What an open tab of the order page shows after a rollback.
- That a revert commit passes `lint-and-test`.
