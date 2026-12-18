# Resumable jobs

Every multi-step operation gift cards touches runs on one base,
`netlify/functions/lib/job-base.mjs`, its API. Beside it,
`job-words.mjs` checks names, keys and options, `job-record.mjs`
holds the record and the claim, `job-run.mjs` a run's steps,
`job-end.mjs` how it ends, `job-recall.mjs` a run from the record
alone, and `job-sweep.mjs` the jobs run's sweep, each under 300
lines. `recordSafe` and `maskText` live in `mask.mjs`. A job names its
key and lists its steps. The base claims each run, records each
step in the jobs store, skips what the record says is done, and parks
and alerts what cannot finish. Each job supplies only its own steps,
and the claim, takeover, resume, failure and alert logic exists once.

The holes it closes are the open boxes of #1044 (Credit ledger: refund
retries and cut-short moves after the gift card kind). The feature
itself is `docs/gift-cards.md`.

## The contract

### A job

A job is a definition, made once at module load:

```js
// lib/job-base.mjs
export const defineJob = ({
  name,         // a word (see Words): the record key's second part
  key,          // (input) -> a key word (see Words)
  subject,      // (input) -> flat object of strings and numbers,
                //   record-safe, fixed when the record is made:
                //   what a rerun must equal. Default {}
  terms,        // (input) -> flat object, record-safe, fixed when
                //   the record is made: what the request asked
                //   beyond its subject (an amount, an edit's key).
                //   Default {}
  matches,      // (record, input) -> boolean: whether an input of
                //   the same subject carries on the record, read
                //   against `record.terms` and, once written,
                //   `state`. Default: the input's terms equal the
                //   record's, so other terms are refused `other`
  adopt,        // async (ctx) -> { out, started, done } | null: work
                //   from before the base, taken on. Default none
  start,        // async (ctx) -> { out, hand }: checks and plan
  steps,        // Step[], or (state) -> Step[] for a plan or a branch
  recall,       // async (stores, record) -> input | null. Default none
  release,      // async (ctx): gives back what the job holds (a
                //   frozen ledger, a hold) when it ends before any
                //   money step started. Default none
  rerun,        // the bin/nff command that runs it again by hand,
                //   required unless `abandon` is given
  abandon,      // { after: ms, run: async (ctx) }: the ending of a
                //   job that is never finished by hand. Default none
  parks = [],   // the reasons the job itself may park with
  tries = 5,    // failures before the job parks
  stuckAfter = 60 * 60_000,
  lateRetry = false, // its own caller's retry passes a `refused-late`
                //   park: only for a job whose money step resends
                //   the same idempotency keys (checkout alone)
  facts,        // async (stores, record) -> flat object, masked:
                //   what every park's alert names (property 34).
                //   Default none
}) => Job;

// A step.
// {
//   name,             // a word, unique within the job
//   run,              // async (ctx) -> { out, hand } or undefined
//   outside = false,  // one write the store cannot read back
//                     // (Square, PayPal, Resend, an email)
//   money = false,    // it moves money or value: once it has
//                     // started, `release` never runs
// }
```

`defineJob` throws when a name, a step name or a reason in `parks` is
not a word or fails `recordSafe`, when two steps share a name, when
neither `rerun` nor `abandon` is given, or when a reason in `parks`
has no guide entry (The alert).

A job's `parks` may not list a generic reason (The alert):
`defineJob` throws. A job may still give its own `GUIDE` entry for
one, such as `job.deletion.tries`, which then comes first.

**A job without steps.** A definition with `steps: []`, which
`defineJob` accepts only with `abandon` given and no `rerun`, `recall`
or `release`. Such a job is a claim and nothing more: `runJob` rejects
it with a `TypeError`, and it is used only through `claimJob`,
`saveJob` and `endJob` (API). It counts tries only in `abandon.run`.
No job uses the form once checkout has steps, and phase 5 removes it
(Build order). (2026-12-15: this said checkout's steps lived in its
caller, which made it this form.)

`release` and `abandon.run` read only `stores`, `state` and the
record, never `input`, so any run, the sweep's included, can finish
one another run began. Each is repeat-safe, and its job's test cuts
it at every write. Each acts only on what its own record holds: every
hold a job takes (a ledger closed, a balance held) carries the
record's `createdAt` as its tag, and the hook gives back only holds
with that tag. A stale run's hook that outlives its record's end mark
then cannot touch the next record's holds. Deletion's close and
checkout's balance holds are the holds this release takes. Rename's
and merge's freezes have no hook and are never given back.

**Nothing restarted does more than was asked.** A record's `subject`
and `terms` are written in the write that makes it, so a cut before
the first save of state keeps the whole request. `recall` rebuilds
the input from domain records and `record.terms`, and the sweep and
`jobs resume` run only an input whose key, subject and terms equal
the record's. A job whose request asks more than its subject names
gives `terms`. Abandoning or telling a record with null state instead
would drop the request on every money path the jobs finish (a hold's
expiry, a customer's cancel), so terms are kept.

**The context.** `ctx` is frozen. It holds `stores`, `input`, `state`,
`record`, `now`, `clock`, `opts`, `by`, `env`, `mail`, `runner`,
`again` and `resumed`:

- `input` is what the caller has in hand (addresses, an order id, a
  card number), in memory only, never written.
- `state` is a deep-frozen copy of the record's state. It changes only
  through `start`'s `out` and each step's `out`, merged into it when
  the base writes them, after both pass `recordSafe`.
- `now` is the business clock (lib/clock.mjs `now`), read when the
  context is made, for the job's own decisions (a card's send day).
- `clock` is the run's real-time clock, a function (Clocks).
- `opts` is the run's own options (`clock`, `now`, `by`, `env`,
  `mail`, `runner`), which a step passes whole when it runs another
  job: `runJob(stores, RENAME, input, ctx.opts)`. The nested job keeps
  the runner and both clocks, under its own claim.
- `again` is true when this step was marked started on an earlier run
  and not done.
- `resumed` is true when the record existed before this run.
- `passed` is true in a run that passed a park (The claim), and false
  in every other run, so the step that parked can tell the farm's
  answer from a retry.

**What a run hands back.** A step or `start` may return `hand`, an
object for the caller that is never saved, logged or checked: an
address, a session, a report, a code to show once. The run's result
carries every `hand` of this run, merged in order. A step skipped as
done hands nothing, so a caller reads a missing field as done on an
earlier run and takes durable facts from `state`.

**Resuming without the caller.** The record holds only the job's
`key`, `subject` and `state`. A job that the jobs run may finish by
itself supplies `recall`, which rebuilds the input from the records
that legitimately hold it (a customer record, a ledger, an order).

### Words

Every name, step name and reason is a word, `[a-z0-9-]{1,40}`. Every
key is `[A-Za-z0-9_-]{1,120}`: an `addressHash` (lib/address-key.mjs),
an order id, a card number, a submission's UUID or a command's hash.
The base checks them before any write, so a key never builds a path
with a dot or a slash in it.

### The record

One record per job, kept until the sweep clears its end mark, in the
`jobs` store under
`job/<name>/<key>`. The jobs store holds the site's own bookkeeping
(health marks, run records), so a job's record never changes what a
criteria test counts as the customer's data.

```json
{
  "v": 1,
  "name": "refund",
  "key": "NFF-2611-K3WM",
  "subject": { "order": "NFF-2611-K3WM" },
  "terms": { "cents": 500, "edit": null, "reason": "", "source": "farm" },
  "state": { "base": "refund-NFF-2611-K3WM-mj4x0n1", "plan": [] },
  "steps": {
    "return-1": { "startedAt": "2026-12-15T15:00:01.000Z",
      "doneAt": "2026-12-15T15:00:02.000Z" },
    "record-1": { "startedAt": "2026-12-15T15:00:02.000Z" }
  },
  "claim": { "run": "6f1c...", "n": 4, "by": "cli",
    "until": "2026-12-15T15:02:02.000Z", "ended": false },
  "tries": 1,
  "errors": [{ "step": "record-1", "at": "...", "error": "..." }],
  "parked": null,
  "toldAt": null,
  "ending": null,
  "end": null,
  "clearing": null,
  "createdAt": "2026-12-15T15:00:00.000Z",
  "updatedAt": "2026-12-15T15:00:02.000Z"
}
```

- `subject` and `terms` are written by the write that makes the
  record and never change.
- `state` is `null` until `start` or `adopt` has written it.
- `steps` holds a step's `startedAt`, written before an `outside` or
  `money` step runs, and `doneAt`.
- `errors` keeps the last three, each through `maskText`, 500
  characters at most.
- `parked` is `{ at, step, reason }` once a person must act.
- `toldAt` is when the farm was told the job is stuck, so it is told
  once.
- `ending` is `{ by, reason, detail, at }`, written before `release`
  or `abandon.run` runs, `by` being `refuse`, `end` or `abandon`.
  Once it is set, no step of the record ever runs again (How a run
  ends).
- `end` is the end mark, `{ status, reason, at }`, and `clearing` the
  sweep's time for its delete (When a record goes).

Every time in the record is real time, from the run's `clock`.
`updatedAt` moves with the run's writes of state, steps, tries and
marks, and never with a claim alone, so the sweep's own claim never
makes a stuck job seem fresh.

### Masking

No full email address, gift card code or secret goes in a record, a
log line or an alert. `recordSafe` guards the key, the subject, the
state and every `out`, and throws on an address or a code. Error text
and alert detail pass `maskText` instead, which masks each address as
`maskEmail` does and replaces each code with `[code]`, so `errors` may
hold a masked address and never a full one. Both live in lib/mask.mjs
and share one rule for each:

- **An address** is a local part and a domain around an `@`, a
  fullwidth `＠` or a `%40` (any case), wherever it sits: inside a
  URL, after `mailto:` or `key=`, or in prose. The local part is the
  letters of any script, digits and `.`, `_`, `%`, `+`, `'` and `-`
  just before the mark, and the domain the letters, digits, dots and
  dashes just after it, whatever it looks like (`localhost`, accented
  or non-Latin letters). Text around the address is not part of it.
  `recordSafe` throws on any of the three marks in any string.
  `maskText` masks the address alone, each part as `maskEmail` masks
  it, and leaves the text around it as it was. Since `recordSafe`
  throws on the mark even in a masked address, a record that keeps a
  masked address keeps its two masked parts apart, `{ local, domain
  }`, and the reader joins them for display: the merge's `shown`
  holds both parties so, and its `facts` joins each for the alert
  (2026-12-16). An address written with
  `%40` or a fullwidth `＠` is masked so that neither of its parts
  survives, and its exact masked form is not fixed (2026-12-15).
- **A code** is 16 characters of the code alphabet (lib/passes.mjs
  `ALPHABET`, which has no I, L, O, 0 or 1), in any case, the way the
  site reads one (`normalCode` in lib/giftcard-records.mjs). Two
  forms are codes, each bounded by characters that are not letters or
  digits, or by the ends of the text:
  - **Shown:** four groups of four alphabet characters joined by
    single spaces or dashes, wherever they sit, inside a hash
    included.
  - **Bare:** one token of 16 alphabet characters, tokens split on
    `-`, `_` and every character that is not a letter or a digit, so
    `card_` or `code:` before it still finds it. A maximal run of
    base64url characters (`[A-Za-z0-9_-]`) exactly 43 long is an
    `addressHash` and is exempt from this form alone.

  A real hash holds the shown form about once in 50 million: of its
  25 places for 19 characters, each needs three dashes (1 in 64 each),
  16 alphabet characters (54 of 64 each, so 0.066 for all) and its
  bounds (`-`, `_` or an end of the hash). Should one do so, the write
  that holds it throws: for a key, the call rejects and
  `function.crashed` tells the farm, and for state, the step fails,
  the job parks at `tries`, and the farm is told.

Three limits follow, each accepted:

- **Gluing.** A job never builds a key or a state value by gluing a
  code or an `addressHash` to other text with `-` or `_`. A bare code
  so glued into a 43-character run would pass as a hash, and a hash
  so glued loses its exemption: about one hash in 200 holds 16
  alphabet characters between its dashes and underscores, so
  `recordSafe` would throw on it. Keys and paths put a hash between
  `/` or `:`, which keeps it a run of its own.
- **Other spacings.** The site also takes a code spaced or dashed
  irregularly (`ABCDEFGH JKMNPQRS`). The rule does not join such
  pieces, since four ordinary words with no I, L or O would join into
  a code, and error text would be masked as one.
- **Prose.** Four four-letter words joined by spaces, such as "that
  very rare swan", read as a shown code. `maskText` hides them, which
  costs only words, and `defineJob` passes every name and reason
  through `recordSafe`, so no job can be defined with one.

Keying job records on a hex form of the hash would need no exemption,
but every job's state names other records by their `addressHash`
(`credit/<hash>`, the customer record), so each would convert back
and forth. One exemption in lib/mask.mjs is smaller.

A seed for codes may be saved: alone it yields no code, since every
code also needs `GIFT_CARD_CODE_SECRET` (`codeFor`), as the closed
ledger's `codeSeed` already does. A seed is 64 hex digits, one token
too long to be a code, as are a UUID's groups and the card sale's
24-digit key.

### The claim

A run claims the job before its first step and holds it until it
ends. `claim.run` is a random id per run and `claim.n` counts that
run's writes, so every value the base writes is unique. A write whose
answer is lost reaches the base as a throw: the base reads its record
back, and its own value there means the write was made. No other
run's value can pass for it.

1. Read the record with `getTagged`.
2. None: write this run's fresh record by `create`. An `end` mark, or
   a `clearing` mark older than `CLEARING_MS`: swap the fresh record
   in on its etag, at once. Lost to another writer: read again, at
   most three times, then `busy`.
3. A `clearing` mark within `CLEARING_MS`: `busy`, `until` its time
   plus `CLEARING_MS`.
4. A subject other than the input's: `refused`, reason `other`,
   nothing written. The subject is fixed when the record is made,
   whether or not its state is written.
5. Parked: `parked`, unless the run passes a park (below), or is its
   job's own caller retrying past `refused-late` (A retry past
   `refused-late`).
6. With no `ending` and `matches(record, input)` false: `refused`,
   reason `other`, nothing written.
7. With `claim.until` after the clock and `claim.ended` false: `busy`
   with `until`. Nothing is written and nothing waits.
8. Otherwise: `swap` in this run's claim on the etag read. A claim not
   let go is a takeover, logged `job.taken_over` with the step it
   stood at. A record with `ending` set is finished as How a run ends
   says, and no step runs.

**Passing a park.** A run passes a park when its caller asks: `bin/nff
jobs resume`, and the job's own `rerun` command given `--resume`,
which every command named as a `rerun` takes. The rerun carries the
input the farm has in hand, so it passes a park for a job with no
`recall` too. The claiming write sets `parked` to null and `tries` to
0 and keeps `errors`, so a park is cleared only when the job then
runs. `tries` is reset only with a park: a `--resume` on a job not
parked changes neither, so a job that keeps failing still parks. A
customer's request passes a park only where its job says so:
checkout's `unrecorded` (criterion 43) and `refused-late` (A retry
past `refused-late`). (2026-12-16: this said a request never passes
one.) The run that passes one has
`ctx.passed` set, and the step that parked reads it as the farm's
word to go on: the card send, parked because its email may have gone
with a code the card no longer holds, sends a new code when passed
and parks again when merely retried.

**Holding it.** Every write by the run is a `swap` on the etag its
last write left, read back with `getTagged` (the store's `swap`
returns no etag) to check that `claim.run` and `claim.n` are its own.
Each write sets `claim.until` to the clock, read at that write, plus
the runner's lease:

| Runner    | Lease  | Why                                              |
|:----------|:-------|:-------------------------------------------------|
| `request` | 12 s   | A function lives 10 s at most (lib/attempts.mjs) |
| `jobs`    | 40 s   | The scheduled run's 30 s (lib/jobs.mjs, #516)    |
| `cli`     | 2 min  | No limit, so renewed at every write              |

Each lease is the runtime's limit plus 2 s for clocks that differ
between instances.

**Losing it.** A run whose write fails or reads back another's claim
has lost the record. It changes nothing more: no step, no `release`,
no alert, no mark. It returns `busy`. Whatever step it had just
finished is left to the new owner, which repeats it. Every ending in
the next sections begins with a write under the claim for this reason.

**A retry past `refused-late`.** A job that declares `lateRetry` lets
its own caller's retry pass a `refused-late` park: a run with runner
`request` whose input's terms equal the record's, so its money step
resends the same idempotency keys and the processor deduplicates
whatever the first run sent. The claiming write sets `parked` to null
and `tries` to 0, keeps `errors` and the time the farm was told, and
sets `latePassed`. The money step then runs with `again`. A record
with `latePassed` is never parked `refused-late` again and never told
again: the farm's one alert stands, and once the run ends, by its end
mark, `jobs stuck` no longer lists it. A run with other terms, the
sweep and every other runner meet the park as before. `defineJob`
throws for `lateRetry` on a job with no `money` step. Only checkout
declares it, since no other job's money step resends its caller's
own keys (2026-12-15, the coordinator's ruling on phase 5).

**Clocks.** A run takes two: `clock`, real time, for leases, every
time the record holds, the sweep's ages and its budget, read anew at
each use, default `() => new Date()`, and `now`, the business clock
for `ctx.now`, default lib/clock.mjs `now`. Both are functions. The
staging toolbar's clock and the jobs run's "as of" move only `now`, so
they move no claim and age no record, and a test moves all of it by
injecting `clock`.

### Steps

For each step in order, the base:

1. skips it when `steps[name].doneAt` is set
2. writes `startedAt` first when it is `outside` or `money` and has
   none
3. runs it, with `again` true when `startedAt` was already there
4. writes `doneAt`, the step's `out` merged into `state`

What a step may do:

- **One write outside the job's record.** A domain record (a ledger,
  an order, a card) or one outside call. Repeated after a cut at any
  point, it converges: the write is conditional or checked against
  what is stored (a ledger's `refundId` lines, a card's `codeHash`, an
  order's refund `key`), and an outside call carries an idempotency
  key built from the record (`createdAt`, `state`), never from the
  clock of the run.
- **Several writes, only when a rerun from any cut converges.** The
  step's comment names its cut points, and its job's test cuts each
  one (Testing). `issueCard` and `reissueCode` are such steps today.
- **Read `again` and choose.** An outside step that may have happened
  and cannot be checked either repeats under the same idempotency key
  or throws `Park`. Sending a code is the case: the same code goes
  again, and when the code would differ, the job parks.

What a step may not do: change `ctx.state` (it is frozen), read the
clock to build a key, save an address or a code, call another job's
steps directly (it runs that job through `runJob`, under that job's
claim), or catch and swallow its own failure. One outcome is not a
swallowed failure: an outside service the job's section says it
finishes without (rename's Resend contact and Square customer). The
step catches only that service's refusal or timeout, returns it in
`out` (`state.missed`), logs it, and is done. Every other error it
meets is thrown.

### How a run ends

Three classes end a job on purpose, each with a reason that is a
word:

- **`Refuse(reason, detail)`:** the job should not run. The result is
  `refused`, nothing is alerted, and the caller words it. Once a
  `money` step has started, a refusal parks instead, reason
  `refused-late`: `release` does not run, and the record and the money
  stay.
- **`End(reason, detail)`:** the job stops by design with what it has
  done, and the result is `ended`. `start` throws `End("already")`
  when the work was done before the record went. After a `money` step
  has started, `End` gives nothing back and is allowed only to a job
  whose `start` plans from what the outside world already holds (the
  order's recorded refunds, a ledger's lines, a card), never from the
  request alone, since a retry after it makes a fresh record under new
  keys. Checkout ends after money (Checkout): its keys come from the
  request and its look from what Square or PayPal hold. That rule is
  for a job's author and the job's own tests: the base does not check
  it (2026-12-15: this said no job in this release ends after money).
- **`Park(reason, detail)`:** a person must act. The reason is one of
  the job's `parks`. The record stays with `parked` and the farm gets
  one alert.

**The fence.** A `Refuse` or `End` before any `money` step has
started, and an abandon, first write `ending` under the claim. Only
then does `release` run (for `Refuse` and `End`, when the job has
one) or `abandon.run`, and then the end mark is written. From the
`ending` write on, no run ever runs a step of that record: a run that
claims it, by takeover, a retry or the sweep, runs the same hook
again and writes the end mark, with the result the ending names
(`refused`, `ended`, or the sweep's `abandoned`). A hook that fails
is a transient failure, step `release` or `abandon`: it counts a try,
and at `tries` the job parks, reason `tries`, with `ending` kept, so
a resumed run runs the hook again and never a step. A run that lost
its claim mid-hook finishes the hook it began, which is repeat-safe,
and writes nothing more.

`detail` passes `recordSafe` and holds facts, never prose: an order id,
card numbers, an amount. The caller turns `refused` and `ended` into
words. A `Refuse`, `Park` or `End` whose detail fails `recordSafe`
keeps its reason and drops the detail, with one log line saying a
detail was dropped and none of its content.

Every other error is transient. The run writes, under the claim,
`tries` plus one and the error kept, and lets the claim go. The next
run, the caller's retry or the jobs run, resumes at the same step. At
`tries` failures the job parks, reason `tries`. A reason that is not a
word, or a `Park` whose reason the job does not list, is a fault in the
job and counts as a transient failure whose kept error names the
fault, so it ends parked at `tries` with the generic guide. A reason
that is not a word is a `TypeError` where the `Park`, `Refuse` or
`End` is constructed, and thrown inside a step it is an ordinary
failure, a try and a park at `tries` (2026-12-15).

A parked or failed job is never rolled back. Money that moved stays
where it went, and the alert says where. `release` is the one way
back, and it runs only on a `Refuse` or `End` before any `money` step
started, so nothing is undone by guesswork.

**What returns and what throws.** `runJob` and `claimJob` reject only
with a `TypeError` for a fault in the call, found before any write: a
key, subject or reason that is not a word or not record-safe, an
unknown runner, a job not made by `defineJob`. Everything else
returns a result. A store that fails before a claim is held returns
`failed`, step `claim`, `tries` null. A failure whose own recording
write fails returns `failed` with `recorded: false`. `resumeStalled`
never rejects: each record's fault goes in its report.

### The alert

Each alert is of kind `job.<name>.<reason>`. Its entry is the job's
own in lib/alerts-guide.mjs `GUIDE`, else the generic one for its
reason in lib/job-guide.mjs. Each has `means`, which is the cause in
words, and an `action` of numbered steps whose every command is a
real `bin/nff` one and whose last step always gets the farm out. The
alert's detail is the job's name and key, the step, the job's
`rerun`, and the park's `detail`, all through `maskText`. It carries
no error text: the masked last error is in the record, and
`bin/nff jobs stuck` prints it. docs/monitoring.md repeats every entry,
which test/job-base-extra.test.mjs keeps in step.

Every step that runs the job again is one of two, which together get
any job out: `bin/nff jobs resume <name> <key>`, and where resume
says it cannot rebuild the input, the rerun the alert names, given
`--resume` and the addresses or ids it needs (Passing a park). A job
with neither `recall` nor `rerun` has `abandon`, and `jobs resume`
needs no input for a record with `ending` set. The generic reasons
are:

- **`stuck`:** stopped partway longer than `stuckAfter`, and nothing
  on record lets the jobs finish it. Steps: 1. `bin/nff jobs stuck` to
  see the job, its step and its last error. 2. Run the job again as
  above. 3. If that cannot be done, `bin/nff jobs drop <name> <key>`,
  which lists what its steps did and undoes none of it.
- **`tries`:** failed on every try. Steps: 1. `jobs stuck` for the
  error. 2. Fix the cause it names. 3. Run the job again as above.
  4. If the job should not finish, `jobs drop <name> <key>`.
- **`refused-late`:** stopped once its money may have moved, because it
  found it should not go on or was due to be given up unfinished
  (reason `abandoned`). Steps: 1. `jobs stuck`. 2. Check the money the
  alert names and set it right by hand if it should not have moved.
  3. If the job should still finish, as one given up after a failed
  step may, run it again as above once the cause is gone. 4. If it
  should not, `jobs drop <name> <key>`. These four are
  lib/job-guide.mjs's.
- **`recall-mismatch`:** the records the jobs rebuilt its input from
  now name another job. Steps: 1. `jobs stuck`. 2. Run the rerun the
  alert names with `--resume` and the right addresses or ids, since
  resume would rebuild the same wrong input. 3. Else
  `jobs drop <name> <key>`.
- **`unknown-job`:** a record of a job this version of the site does
  not define (renamed or rolled back). Steps: 1. `jobs stuck`.
  2. Deploy a version that defines it, then run the job again as
  above. 3. Else `jobs drop <name> <key>`.

An alert goes through lib/health.mjs `alert` with
`mute: "job.<name>.<reason>/<key>"`, so the hour's hold is per kind
and key: two jobs parked in one hour are two alerts, and the email's
footer says that further alerts for this job and key are held for an
hour. Its email's idempotency key is a hash of that mute.

### When a record goes

A run never deletes. A done, ended, refused, abandoned or dropped job
ends by its end mark alone: a `swap` under the claim (on the etag
read, for a drop) that sets `end` and `claim.ended`. The store has no
guarded delete, so a delete is safe only where no writer can come,
and only the sweep deletes, in two steps:

1. An end mark over an hour old is swapped, on its etag, for a
   `clearing` mark holding the clock's time.
2. The record is deleted.

For `CLEARING_MS` after that time a claim answers `busy`, so the
delete, however late it lands, removes only the mark. Blobs' client
retries a delete 5 times, 5 s apart or longer under a rate limit
(`MAX_RETRY`, `DEFAULT_RETRY_DELAY`, @netlify/blobs 11.1.12, whose 5 s
lib/store.mjs's `watchedFetch` notes), which alone can run past 25 s.
So the sweep deletes through a fetch, lib/store-deadline.mjs's, which
lib/store.mjs gives each store's Blobs client, that caps each attempt
at 10 s and sends none after the sweep's 10 s budget,
which began before the mark was written. Every attempt is sent within
10 s of the mark and answered or cut by 20 s. `CLEARING_MS`, in
lib/job-words.mjs, is one minute: those 20 s, clocks 2 s apart, and
a request Blobs received as its attempt was cut.

A `clearing` mark older than `CLEARING_MS` is a lost delete: a claim
swaps over it, and the sweep swaps in a fresh `clearing` time before
trying the delete again. `busy` during clearing is rare and short:
only a key whose last job ended over an hour ago, during the sweep's
two calls, under a second, or up to a minute when the delete's
answer is lost. A request answers it as it does any `busy` (checkout's
503 and the page's retry), the CLI prints the time, and the jobs run
meets the key on its next run.

What each reader does with each mark:

| Reader       | End mark                  | `clearing` mark           |
|:-------------|:--------------------------|:--------------------------|
| A claim      | swaps a fresh record in   | `busy`, then swaps over   |
| `readJob`    | null                      | null                      |
| `jobs stuck` | skips it                  | skips it                  |
| resume, drop | "No unfinished ..."       | "No unfinished ..."       |
| The sweep    | `clearing` after an hour  | deletes again when old    |

Resume and drop print "No unfinished <name> job has the key <key>."
and write nothing.

Other records:

- **Parked:** kept until a run passes the park or
  `bin/nff jobs drop <name> <key>` ends it.
- **Due for abandon after a `money` step started:** never abandoned.
  It parks `refused-late` and is kept as any park is.
- **Failed:** kept for the next run.
- **With `ending`:** kept until the hook has run (The fence).

A rerun after the end starts afresh, under a new `createdAt` and so
new idempotency keys, which would repeat every outside call. Each
job's `start` therefore checks the domain records and refuses, or
ends `already`, when the work is done.

### Taking on work from before the base

`adopt` runs before `start` whenever the record's state is null: on a
fresh record, and on one cut before `start` or `adopt` wrote state.
The record's subject was fixed when it was made, so `adopt` takes on
work for that subject alone. Given the input, it looks for the work
an older mechanism left (a closed ledger, a `renamedFrom` mark, an
`attempt/` record) and
returns `{ out, started, done }`: the state, and the names of the
steps to mark started and done. The base writes them in one write
under the claim, `start` is skipped, and the steps run from there.
`null` means nothing to take on, and `start` runs.

`adopt` marks done only a step whose work the legacy record proves
done, and marks started any `outside` step that may have happened. It
never marks a `money` step done: the base refuses such an `adopt` as
a fault in the job (a try, then the park at `tries`), since a money
step wrongly done is money never moved and never alerted. Marking
one started is the safe way, which keeps `release` from running. Only
rename's `adopt` marks a step done, its `record` step, which the
`renamedFrom` mark proves. Each `adopt` goes
when its legacy records are gone (Records already written). Finding
such work with no record to sweep is the job's own legacy finder in
`runJobs`, which calls `runJob` for each, for one release.

### The jobs run

`resumeStalled(stores, jobs, { clock, now, by, env, mail })` is a step
of `runJobs` (lib/jobs.mjs), every 15 minutes. It lists `job/` in the
jobs store and, for each record:

- an end mark over an hour old, or a `clearing` mark older than
  `CLEARING_MS`: cleared (When a record goes)
- a name no job in `jobs` has: reported as `unknown` and told once
  (`unknown-job`)
- a live claim: skipped
- `abandon` given and `createdAt` older than `abandon.after`, parked
  or not, its state written or not: claimed, `ending` written with
  `by: "abandon"`, then abandoned. Once a `money` step has started it
  is never abandoned: claimed, it parks `refused-late` (detail
  `refused: "abandoned"`) and the farm is told once, with no
  `abandon` run, nothing given back and the record kept. A record
  parked `refused-late`, or past one with `latePassed`, is not due
  again, and the second goes on to `recall` below. A job with `abandon` is
  never told stuck. A claim lost to another run counts the record in
  `left`, never in `resumed` or `abandoned`
- parked: skipped
- `ending` set: claimed (runner `jobs`), and its hook run (The fence)
- `recall` given: claimed and run through `recallFor` (below)
- otherwise, or when `recall` gives null: when `updatedAt` is older
  than `stuckAfter` and nothing was told, one `stuck` alert

Telling (`stuck`, `unknown-job`) takes no claim: the sweep swaps
`toldAt` in on the etag it read and alerts only once that swap took,
so a job a run has just claimed is not told. An alert that fails then
is in the sweep's errors, which `jobs.errors` reports.

**One recall rule.** `recallFor(stores, job, record)` is the only way
an input is rebuilt, used by the sweep and by `jobs resume` alike,
after the run has claimed. `recall` is given the record, `terms`
included. An input whose key, subject or terms are not the record's
parks the job, reason `recall-mismatch`, and nothing runs. A
`recall` that throws counts as a try, step `recall`. A null is no
input. An input that fits runs on under the same claim.

It starts no record after 10 s by `clock`, so the run stays inside its
30 s, and the next run takes the rest. Clearing comes last, and its
deletes send nothing after that budget. Its report,
`{ resumed, abandoned, told, unknown, errors, left }`, becomes
`report.jobs` in `runJobs`, and each of its errors is added to
`report.errors` as `{ id: "<name>/<key>", step: "jobs", error }`, so
`summarize` counts them and `jobs.errors` alerts them. `runJobs`
passes `clock` advancing from its `realNow`, never its `now`.

### The farm's commands

`bin/jobs.mjs` exports `jobsCommand(action, rest, { stores, flags,
out, now, clock, by, env, mail, jobs, confirm })`, `jobs` the
definitions, and joins `jobs run`, `jobs history`, `jobs customers`
and `jobs square` in `bin/nff`:

- **`jobs stuck`:** every record without a mark: name, key, the step it
  stands at, its age, why it waits (parked and why, running until,
  failed n tries, waiting), its last masked error, and each step
  marked started and not done.
- **`jobs resume <name> <key>`:** passes a park and runs the job
  (runner `cli`). A record with `ending` needs no input: its hook
  runs. Otherwise the input comes from `recallFor`, a mismatch
  parking the job as the sweep would. With no `recall`, or one that
  gives null, it changes nothing, prints the job's `rerun` with
  `--resume`, and `jobs drop`, as the two ways on, and exits with an
  error.
- **`jobs drop <name> <key>`:** refuses a live record. It prints every
  step with its marks, saying for each `money` or `outside` step
  started that what it did stays where it went, and the state. It asks
  for the job's key to be typed back, on every context, writes the
  end mark (`dropped`) on the etag it read, refusing if the record
  changed, and logs `job.dropped` with who acted, the steps and the
  state. The sweep deletes it later.
- **A rerun given `--resume`:** each command named as a `rerun`
  passes `resume: true` to `runJob`, and so passes a park.

### API

```js
// -> { status: "done", state, hand, resumed }
//  | { status: "ended", reason, detail, state, hand, resumed }
//  | { status: "refused", reason, detail, hand }
//  | { status: "busy", until }
//  | { status: "parked", reason, step }
//  | { status: "failed", step, error, tries, recorded }
export const runJob = (stores, job, input, {
  clock, now, by, env, mail, runner = "request", resume = false,
}) => Promise<Result>;

// The claim alone, for a job with no steps. `adopt` runs
// while state is null. -> { held, state } or the result above for
// busy, refused, parked or failed.
export const claimJob = (stores, job, input, opts) => Promise;
// `out` merged into `state` under the claim, after `recordSafe`.
// -> the held claim, or null when it was lost.
export const saveJob = (held, out) => Promise;
// The claim let go, the record kept (`keep`) or given its end mark.
export const endJob = (held, { keep = false } = {}) => Promise;

// null for no record and for either mark.
export const readJob = (stores, name, key) => Promise<Record | null>;
export const resumeStalled = (stores, jobs, opts) => Promise<Report>;
// The input rebuilt for a claimed record: -> { input } (null for
// none), { mismatch: true } to park, or { error } to count a try.
export const recallFor = (stores, job, record) => Promise;
// `jobs resume`: the record, as read, claimed past its park (runner
// `cli`) and run on. -> a result, { status: "none" } with the park put
// back when there is no input, or { status: "gone" } once it ended.
export const resumeJob = (stores, job, record, opts) => Promise;
// The end mark `dropped`, on the etag read; refuses a live record.
export const dropJob = (stores, name, key, { by, clock }) => Promise;
// The step a record stands at, and whether a run holds it, for
// bin/nff jobs stuck.
export const standsAt = (record, job = null) => string;
export const live = (record, clock) => boolean;

export class Refuse extends Error {}  // (reason, detail)
export class End extends Error {}     // (reason, detail)
export class Park extends Error {}    // (reason, detail)
export const recordSafe = (value) => value;  // or throws
```

`saveJob` and `endJob` ship with the base in phase 1 (2026-12-15).

### What each job uses

Each job by key, runners, `recall`, `rerun`, and the other hooks:

- **giftcard-send:** the card number, `jobs`, `request` and `cli`,
  the number with its terms, `giftcards send`, with `terms` (who
  sends), `matches`, steps by state (sent or held), `adopt`,
  `ctx.passed`, and parks `no-secret`, `maybe-sent` and
  `secret-changed`
- **rename:** the old address's hash, `request`, `cli` and `jobs`,
  both customer records, `customers rename`, with `terms`, `adopt`,
  `hand`, `End` (`already`) and the park `move-refused`
- **merge:** the source's hash, `cli` and `jobs`, both customer
  records and the plan in `state`, `customers merge`, with `hand`,
  `End` (`already`) and the park `move-refused` (2026-12-16: both
  said `hand` and `End` alone, with no park and no `jobs`)
- **checkout:** the submission's key, `request` and `jobs`,
  `placing/<key>` or `checkout/<key>`, no `rerun`, with `terms`,
  `matches`, `adopt`, `release`, `abandon`, `End` after money and
  `lateRetry` (2026-12-15: this said no `recall`, `steps: []`, the
  claim alone with `adopt` and `abandon`)
- **deletion:** the address's hash, `request`, `cli` and `jobs`, the
  customer record then the ledger, `customers forget`, with `adopt`,
  `release`, `hand`, steps by state (deleted or kept), `ctx.opts` for
  the moves it runs, `ctx.passed`, and parks `no-secret` and
  `secret-changed`
- **giftcard-issue:** the command's hash, `cli`, no `recall`, the same
  `giftcards issue` with `--resume`, with `hand` for the code
- **refund:** the order id, `cli`, `request` and `jobs`, the order id
  with its terms, `orders refund`, with `terms` (the amount and the
  key base), `matches` (the same refund carries on, another is
  refused), steps by the plan, `hand` and the park
  `processor-refused` (2026-12-16: this said the order id alone)

### Example: a card's send

One job sends a card, whoever asks. `terms.via` says who: `due` for
the jobs run on the card's day, `order` for the send at payment,
`count` for the count taken at payment without a send, and `farm` for
`bin/nff giftcards send`. Its steps are a function of state: the count
first, then a card held or a card sent.

```js
// lib/giftcard-send.mjs
export const SEND = defineJob({
  name: "giftcard-send",
  key: ({ number }) => number,
  subject: ({ number }) => ({ card: number }),
  terms: ({ via }) => ({ via }),
  // Any send meets an unfinished send of the card under the record's
  // own terms. A count meets only a count.
  matches: (record, input) =>
    (record.terms.via === "count") === (input.via === "count"),
  recall: async (stores, record) => ({ number: record.key,
    ...record.terms }),
  adopt: adoptLegacySend,
  rerun: "bin/nff giftcards send <key>",
  parks: ["no-secret", "no-address", "maybe-sent", "secret-changed"],
  start: checkSend,
  steps: (state) => [
    { name: "count", run: count },
    ...(state.held ? HOLD : state.via === "count" ? [] : SENT),
  ],
});

const HOLD = [
  { name: "hold", run: markHeld },        // the card active and held
  { name: "list", run: listHeld },        // giftcard-held/<number>
  { name: "unmark", run: dropOpenMark },  // giftcard-open/<number>
  { name: "tell", outside: true, run: tellHeld },
];

const SENT = [
  { name: "code", run: setCode },
  { name: "email", outside: true, run: emailCard },
  { name: "sent", run: markSent },        // delivery, active, not held
  { name: "unhold", run: dropHeldEntry }, // giftcard-held/<number>
  { name: "scrub", run: scrubAfterSend },
  { name: "unmark", run: dropOpenMark },
  { name: "close", run: closeOrder },     // closeWhenSent
];

// Who may send, today's checks for each, and the seed for the code.
const checkSend = async ({ stores, input, now, env }) => {
  const card = await getCard(stores, input.number);
  const day = input.via === "due" ? deliveryDue(card, now)
    : input.via === "farm" ? deliveryOwed(card) : dueBy(card, now);

  if (!day) throw new Refuse("not-due");
  if (card.held && input.via !== "farm") throw new Refuse("held");
  if (!addressOf(card)) {
    log.error({ event: "giftcard.send_failed", card: input.number,
      error: "The card has no address to send it to." });
    throw new Park("no-address", { card: input.number });
  }
  if (input.via !== "count" && !codeSecretSet(env)) {
    throw new Park("no-secret", { card: input.number });
  }

  return { out: { via: input.via, held: false, first: false,
    wasHeld: !!card.held, seed: randomBytes(32).toString("hex") } };
};

// The inbox's count, one conditional write (takeSend), which finds a
// card counted at payment and counts it once. The farm's send counts
// nothing. A card sold at the stall or from the CLI has no order and
// is never counted.
const count = async ({ stores, input, state, now }) => {
  const card = await getCard(stores, input.number);

  if (state.via === "farm" || !card.order) return {};

  const taken = await takeSend(stores, addressOf(card),
    { card: input.number, now });

  return { out: { held: !taken.sent, first: taken.first } };
};

// The card's code, from the seed and the secret, the same on every
// run. One the card holds already changes nothing, and `codes` moves
// only with a new code.
const setCode = async ({ stores, input, state, env, now }) => {
  await setCardCode(stores, input.number,
    codeFor(state.seed, input.number, { env }), { now });
};

// Sent under today's key, `giftcard-<number>-giftCard-<codes>`, so
// the same code goes under the same key on any rerun. A card whose
// code is no longer this run's means another code may have gone: the
// job parks, and goes on with a new code only when the farm passes
// the park.
const emailCard = async ({ stores, input, state, env, mail, again,
  passed, now }) => {
  const code = codeFor(state.seed, input.number, { env });
  let card = await getCard(stores, input.number);

  if (card.codeHash !== hashCode(code)) {
    if (again && !passed) {
      throw new Park(state.legacy ? "maybe-sent" : "secret-changed",
        { card: input.number });
    }
    card = await setCardCode(stores, input.number, code, { now });
  }
  await mailCard(card, code, {
    key: `giftcard-${input.number}-giftCard-${card.codes}`, env, mail,
  });
};
```

The callers:

- **The jobs run** (`sendDueCards`): for each `giftcard-open/` mark,
  `runJob(stores, SEND, { number, via: "due" }, opts)`, runner
  `jobs`. The sweep finishes any send cut short by `recall`.
- **Payment** (`countOrderCards`, before the answer): `via: "count"`
  for each card due today, runner `request`, and the card is held
  when `result.state.held`. `sendOrderCards` (`announceNew`, after the
  answer): `via: "order"` for each card due today, whatever the hour,
  runner `request`, or `jobs` when the jobs run makes the announcement.
- **The farm** (`sendHeld`, `bin/nff giftcards send <number>`):
  `via: "farm"`, runner `cli`. `--resume` passes a park.

`setCardCode` is `reissueCode` with the code given (`mintCode` takes
a fixed code already), and leaves a card that holds that code as it
is. `mailCard` is today's `sendWith` without its record write, which
`markSent` makes, logging `giftcard.sent`, and `giftcard.send` with
`held` before and after for the farm's send. `markHeld` logs
`giftcard.held`. Each of those writes is a compare-and-swap that
changes nothing when the card already shows it, and logs only a
change.

## What the store gives, and what it cannot

The store is lib/store.mjs over `@netlify/blobs` 11.1.12. It has
`get`, `set`, `create` (Blobs' `onlyIfNew`), `getTagged`, `swap`
(Blobs' `onlyIfMatch`), an unconditional `delete` and `list` by
prefix. `stores()` asks for `consistency: "strong"` on every store,
which the client sends to the uncached edge for each call, `list`
included. There are no transactions across keys, no conditional
delete and no expiry.

The base guarantees, each on what it rests on:

- **At most one run holds a live claim.** Rests on `create` and
  `swap` being decided by the Blobs server, and on every written
  value being unique, so a lost answer is read back correctly.
- **A run that lost its claim changes nothing more.** Rests on every
  ending starting with a write under the claim.
- **A dead run is taken over with no wait.** Rests on Netlify ending a
  function at its limit, so a run past its lease is dead, and on
  instance clocks agreeing within 2 s. A run that only steps back
  costs one read.
- **A rerun never repeats a step marked done.** Rests on strong reads:
  a run that claims after the done mark was written reads it.
- **A rerun repeats at most the one step that was in flight.** Rests
  on the step being repeat-safe, which each job proves, not on the
  base.

What it cannot do:

- **Make a step's write and its done mark one write.** They are two,
  so a cut between them repeats the step. Every step is written to be
  repeated.
- **Rule out overlap with a live run past its lease.** A CLI run that
  stalls inside one step, or a step that hangs, can be taken over
  while it still runs. Calls out are capped (`timedFetch`,
  lib/http.mjs), the lease outlasts them, and a stale owner stops at
  its next write. An overlap repeats a step and never skips one.
- **Delete only its own record.** A delete is unconditional and Blobs
  retries it, so it can land well after it was sent. A run never
  deletes, and the sweep deletes only behind a `clearing` mark that
  holds claims off longer than its delete can take (When a record
  goes). That rests on the capped fetch, and on Blobs applying a
  request it received within the attempt that sent it.
- **Make an outside call exactly once.** That rests on Square's and
  PayPal's idempotency keys and Resend's, which holds for a day. A
  send resumed more than a day later can go twice, with the same
  code.
- **Find its own records by listing.** It never does: a claim is read
  by key. Only the jobs run lists, and a record it misses is found
  on its next run.
- **Guard writes made outside a job.** A grant, a spend or a card
  change from another path keeps its own compare-and-swap
  (`swapLedger`, `swapCard`, `amendOrder`), and a move's freeze keeps
  those writers off a ledger mid-move.

## The jobs, one by one

### Email change and the farm's rename

`rename`, keyed on `addressHash(from)`, subject `{ from, to }` as
hashes. `finishEmailChange` (the customer, runner `request`) and
`customers rename --apply` (runner `cli`) both run it, so one claim
covers both, and `landMoves` (lib/giftcard-reissue.mjs) runs it for a
deletion, in place of its direct `mergeLedger`. The dry run stays
outside the job, reads only, as today. (2026-12-16: redrawn against
`renameCustomer` as it stands. This said `freeze` and `copyInto` were
exported writes, that `drop-ledger` had no other caller, that any
error from Resend or Square failed its step, and that following the
old link resumed the job.)

**Where it lives.** (2026-12-16: these seams were left to the build.)

- The job is `JOBS`' entry named `rename` in lib/jobs.mjs, its record
  `job/rename/<addressHash(from)>` in the jobs store, and its input
  `{ from, to, notify }`.
- `renameCustomer` keeps its signature and report, and takes
  `runner` (`cli` from the command, `request` from
  `finishEmailChange`), `resume` (the command's `--resume`) and
  `mail` (for a park's alert).
- A rerun that meets a live claim throws, and the command prints:
  "This rename is busy in another run. Nothing changed. Run it again
  in a minute." The customer's link meeting one is answered as a
  rename cut short is (choice I, Open choices), since the other run
  finishes it.
- A park's alert is the base's: "Site alert: job.rename.<reason>" to
  DEV_NOTIFICATIONS_EMAIL, through the run's `mail`.

- **Terms:** `{ notify }`, true for the customer's change, so a
  rename the farm began and the jobs finish never emails the old
  address.
- **`start`:** today's refusals, read only, with today's words: no
  record at the old address ("No such customer."), an account at the
  new one, a Venmo payment from the old one under way (`refuseVenmo`),
  and the freeze's own checks read ahead (the new ledger closing or
  frozen, the old one frozen toward another address). It ends
  `already` when the old record is gone and the new one exists, where
  today a rerun throws "No such customer.". It hands back today's
  report. Its `out` holds `hosted`, the keys of the groups whose
  `host` is the old address, fixed before anything moves, as the
  merge's plan is. (2026-12-16: added with the `hosts` step.)
- **Steps:**
  1. `record`: the new customer record, the old one's with the new
     address, written by `create`, which succeeds only where no
     record stands, so of two renames into one address exactly one
     wins (2026-12-16: this was a read, then a plain set, so both
     could write). One there already that this job wrote (equal but for
     its time) is the rerun, and any other refuses (`taken`), before
     anything has moved. A tombstone there is no record: the record
     is written over it by a swap on its etag (base property 38).
     (2026-12-16: a deleted account's tombstone would have refused
     the rename as `taken`.) Its `out` is `state.base`: for each field of
     the old record it copied, the field's name and a short hash of
     its value, which criterion 32's carry-over compares against. A
     hash holds no address. (2026-12-16: added.)
  2. `freeze`: the old ledger frozen toward the new address by
     compare-and-swap, with `movingBy: "rename"`, or for an empty
     ledger today's `credit-moved/<hash>` mark, written once. The
     new address's ledger is marked `movingFrom` the old address's
     hash in the same step, and `drop-ledger` clears that mark
     (criterion 30). A freeze that refuses here, after `start` read
     it clear, parks the job (`move-refused`). The old ledger's
     `movingTo` holds the whole new address, as today's freeze writes
     it, on purpose: a lookup at the old address resolves through it
     (`followLedger`), the ledger already holds its own address, and
     the mark goes with the ledger at `drop-ledger`. Only `movingFrom`,
     on the ledger that stays, is a hash. Criterion 18 covers the
     job's records, not ledgers.
     (2026-12-16: was unstated.)
  3. `copy`: the grants added to the new ledger, each marked
     `mergedFrom` and `mergedRun` (the merge's criterion 35,
     2026-12-16), by compare-and-swap. A failure resumes, and the
     freeze is never thawed.
  4. `drop-ledger`: the old ledger ended by a swap to a tombstone,
     its old forms deleted (base property 38). (2026-12-16: this
     deleted it.)
     The claim keeps a second run of this job out, and the freeze
     keeps out every other writer, `landMoves` included, since it now
     runs this job.
  5. `orders`: each order re-addressed and its old index entry
     deleted (`readdressOrders`), `creditFrom` with it.
  6. `hosts`: each group in `hosted` given the new address as its
     host (`setGroupHost`), then its `host.set` audit line, each
     checked on its own, as the merge's `hosts` step does
     (criterion 36), and only where the host is still the old
     address.
  7. `support`, 8. `auth`, 9. `limits` (the email-change limit), 10.
     `cart`: as today, but the old cart ends as a tombstone by a swap
     (base property 38, 2026-12-16: it was deleted). The old limit is
     still deleted (base property 38's rate keys).
  11. `resend`, 12. `square` (outside): today's calls. Any error is
      the step's outcome, `"not reached: ..."` in the report and in
      `state.missed`, as today, and the rename goes on.
     `moveContact` keeps a withdrawal: when the new address already
     has a contact and the old one's is unsubscribed, the new one is
     set unsubscribed too, where today it is left as it was
     (criterion 34).
  13. `notify` (outside, only when `terms.notify`): the old address
      told under `email-changed-<createdAt>`. A failure is logged
      `email.change_notice_failed` and is the step's outcome, as
      today.
  14. `drop-record`: the old record ended by a swap to a tombstone, any cart
      left the same way (base property 38). Its member code moves with the
      account: `record`'s write ran `indexMemberId`, so the same
      `member-id/<id>` entry stands, `{ email }` naming the new address, and no
      code is tombstoned. Only an entry still naming the old address ends as a
      tombstone. (2026-12-16: this was `deleteCustomer`, and then said the index
      ended as a tombstone.) The address is closed (The old address in the
      window, below), so nothing was made there since the steps before it ran,
      and it reads nothing afresh. (2026-12-16: the final pass this held is
      gone.)
- **The money step:** none.
- **Parks:** `move-refused`, and `stale-mark` (A stale mark, below).
  `move-refused`'s guide: "Another move or a deletion holds
  one of the two ledgers. 1. Run `bin/nff jobs stuck` and finish the
  other job it lists for either address. 2. Run `bin/nff jobs resume
  rename <key>`, with the key this alert names." (2026-12-16: this
  sent the farm to `customers rename <old> <new>`, whose addresses
  the alert masks.)
- **`recall`:** both customer records, which hold the addresses from
  `record` to `drop-record`, with the record's terms. A rename cut
  before `record` has moved nothing, and `recall` answers
  `{ end: "unstarted" }` for it (criterion 22). (2026-12-16: this
  said it recalled nothing and waited for the customer or the farm.)
- **`adopt`:** a new record marked `renamedFrom` with `refOf(old)` is
  a rename cut short under today's order (ledger, orders, record), so
  `adopt` marks `record`, `freeze`, `copy`, `drop-ledger` and `orders`
  done, and `drop-record` clears the mark.
- **What the customer sees:** today's words. `requestEmailChange`
  reads `readJob("rename", addressHash(from))`, and a new address held
  by such a record whose `subject.to` is that address's hash is the
  account's own: the new link goes, where today it answers that the
  address exists. A rename cut short is finished by the jobs within
  15 minutes, so the answer to the link that was cut waits on choice
  I (Open choices).
- **Removes:** the `renamedFrom` mark and `unmark`, `resuming` in
  `renameCustomer`, `thaw` in `mergeLedger`, the
  `email-changed-${now.getTime()}` key, `landMoves`'s direct
  `mergeLedger`, and, for every freeze a job made, `tellStuckMoves`
  with its `health/credit.moving/<hash>` marks and the
  `credit.moving_stuck` alert. test/giftcards-ledger-moves.test.mjs
  test 21 expects a failed copy to thaw the old ledger. Its tests'
  author changes that expectation to "resumes, frozen".

**Phase 3's criteria.**

1. The existing rename and email-change tests (test/rename.test.mjs,
   test/email-change.test.mjs, the rename tests of
   test/giftcards-ledger-extra.test.mjs and -moves.test.mjs) pass
   with no expectation changed but test 21's thaw.
2. Each endpoint answer of the change (`POST /api/account/email`, `POST
   /api/auth/verify`) is today's, status and body.
3. A customer's change moves the record, the ledger, every order and
   its `creditFrom`, the help messages, links, limit and cart to the
   new address, ends the old sessions, emails the old address once,
   and ends the job `done`.
4. A farm rename does the same and emails no one, and the jobs
   finishing it email no one.
5. Cut at every write and run again, by the customer's next link,
   the farm's rerun or the jobs, a rename ends as an uncut one does:
   one record at the new address, none at the old, every grant once,
   every order once, at most one notice.
6. The jobs finish a rename cut short at any write after `record`
   within one run, with no one acting.
7. A second rerun while the first holds the claim answers busy and
   changes nothing.
8. A rename and a merge of the same address, or a deletion landing
   it, never both move it: the second is refused, or parks
   `move-refused` once the first froze it, and the ledger ends whole
   at one address.
9. A freeze refused after `record` parks `move-refused` with one
   alert carrying the guide, and the rerun with `--resume` finishes
   once the other move is done.
10. A failed copy leaves the old ledger frozen and the rerun copies
    and deletes it.
11. An empty ledger writes one `credit-moved/` mark, and a rerun
    writes no second one.
12. Resend or Square failing leaves the rename `done` with
    `"not reached"` in the report, as today.
13. A new link asked for while a rename of the account is unfinished
    goes, and following it finishes that rename.
14. A rename finished is answered `already` on a rerun, with nothing
    written, only while nothing stands at the old address: no customer
    record, no ledger and no order under it. A new account there meets
    criterion 19. A ledger or an order there with no record gets
    today's words for no account, never `already`, so nothing made
    since is passed over in silence. (2026-12-16: `already` was
    answered whenever the old record was gone, as in the merge's hole
    from QA's first look at pull request #1081, Move the merge onto
    the job base.)
15. A record marked `renamedFrom` is adopted: the rerun or the jobs
    finish it, and no record keeps the mark.
16. A freeze with no job record (`movingTo`, no `movingBy`) is still
    told stuck once by `tellStuckMoves`, whose mark goes once the
    ledger is no longer frozen.
17. `landMoves` finishes a move frozen into or out of an address
    through the move's own job.
18. No record, log line or alert of the job holds an address.
19. After a rename has finished, a new account at the old address is
    never renamed into the account it went to: a rerun is refused
    with today's words for an account at the new address, and both
    accounts are left as they were. (2026-12-16: held by a staged
    test of the `renamedFrom` mark, which the job removes.)
20. A `renamedFrom` mark is adopted only when the record at the old
    address equals the marked copy but for its address, consent log
    and mark, as `record` compares them. A record there that differs
    is never moved: the job clears the mark, parks `stale-mark` with
    nothing else written, and the farm is told once. A mark whose old
    record is gone has no job and no key: the jobs clear it and raise
    one `rename.mark_cleared` alert, whose guide needs no key, and
    Resend and Square are never asked to move the old address. A
    legacy mark carries no job's tag (criterion 32), so the compare
    stays its only test: an old record written to since only parks
    `stale-mark` for the farm, which merges it if it is one person's,
    and is never swallowed. (2026-12-16: the cleared mark's alert was
    the park's, which named no key.)
21. Two renames of different accounts into one new address, run at
    once and cut at every write, end with exactly one renamed and the
    other refused with today's words for an address taken, its
    record, ledger, orders and sessions whole at its own address.
22. A rename record cut before its `record` step wrote anything, so
    with nothing moved, is ended `unstarted` by the first jobs run
    after its last write is 10 minutes old (`PAGE_GRACE`), and no
    alert of any kind, `job.rename.stuck` included, is sent for it
    before, at or after that end: a record `recall` answers
    `{ end }` for is never told stuck. A later rename of the account
    to any address then runs as a first one does. Before then, the
    same change asked again carries the record on, and a change to
    another address is answered with today's `change-failed` words.
23. The old address is closed from the moment the new record stands
    until the job ends: a live rename record keyed on the address,
    its `record` step started, and a customer record at its
    `subject.to`. Before that the address is open and the account
    whole there. A record that ends, `unstarted` (criterion 22),
    refused or done, opens the address again, and a parked one keeps
    it closed. (2026-12-16: this said a session or link made after
    `auth` was moved to the new address by `drop-record`, which gave
    a lost old inbox the renamed account.)
24. While the address is closed, nothing new is made there. A
    sign-in or sign-up link asked for it gets today's answer to any
    link request, and nothing is sent. An earlier link to it signs no
    one in and answers in today's words for where it stands: before
    `auth`, while it still exists, "That sign-in link expired. Ask
    for a new one below.", and after `auth` has deleted it, as today,
    "That sign-in link was already used or isn't valid. Ask for a new
    one below." (2026-12-16: this said the expired answer alone, as
    the merge's 23 now reads.) A session for it is answered
    as signed out, as `auth` leaves one today. Only the session of
    the request that followed the change's link, which proved the
    new inbox, is moved to the new address when `record` is written.
    (2026-12-16: this was a final pass in `drop-record` that moved
    what was made at the old address after its step ran, which swept
    in a stranger's sign-up.)
25. Each park's alert, and the base's `job.rename.stuck` and
    `job.rename.tries`, names the job's key and both addresses, each
    masked exactly once in the standard form (its first and last
    three characters), and its guide's commands need nothing else:
    `stuck` and `tries` give `bin/nff jobs resume rename <key>`,
    never `customers rename <old> <new>`. The addresses come from the
    customer records, and with one gone the alert names the key and
    the one it can read, which is enough, since every command takes
    the key alone. That is the cut of criterion 28, which the next
    jobs run ends `finished` before it can be told stuck. `move-refused` gives
    `bin/nff jobs stuck` and `bin/nff jobs resume rename <key>`, and
    `stale-mark` gives `bin/nff customers list` to find the two
    accounts by their masked addresses, `customers merge` only when
    they are one person's, and `bin/nff jobs drop rename <key>`.
    `move-refused`'s guide adds that the old address stays closed to
    sign-in until the job ends.
26. Every lookup that names a closed address resolves to the current
    one, and nothing is left at a closed address when the job ends.
    Criterion 35's table is the full list of what writes a customer
    record, each with its answer, and the cases below are those that
    resolve (2026-12-16: the list read as complete and missed the
    unsubscribe link and Resend's webhook):
    - a guest order placed with the old address is recorded at the
      new one, at the write of its record. The answer to the request
      names only the address it typed, so no one who typed the old
      address learns the new one or that the account moved.
      A guest order placed with a closed address is recorded on the
      account it resolves to, but its receipt and every email about
      it go to the address the guest typed, as today, and neither
      their text nor their headers name the account's current
      address. (2026-12-16: this sent the receipt to the new
      address.)
    - a gift card bought with the old address as its buyer or as its
      recipient is recorded with the new one, at the sale and again
      at its send, so it is emailed to the new inbox and claimed
      into the new account
    - a gift card claim, a help message, a buying group invite, and
      a Square or Resend webhook naming the old address land at the
      new one. Resend's webhook resolves the contact's address before
      `resendLeft` reads a record (2026-12-16: it passed the address
      as given)
    - a round's reward or a farm grant to the old address, the host
      of a group the `hosts` step has not yet reached included, is
      granted at the new address (criterion 36)
    - a claim or spend after `drop-ledger` reads the new address's
      ledger, and a session at the old address never re-creates an
      account there (criteria 24 and 29)
    (2026-12-16: a guest order in the window was recorded at the old
    address.)
27. While the address is closed, each way an account could come to
    exist at it, or be renamed into it, is answered in today's words:
    - a sign-in link asked for it, which is how a new account is
      made: today's answer to any link request, and nothing sent
      (criterion 24)
    - an earlier link to it, a buying group join included: the
      answer criterion 24 gives, by whether `auth` has run
    - another customer's email change into it: "That email address
      already exists. For additional support, contact us."
    - the farm's `customers rename` into it: today's "<address>
      already has an account. Nothing changed."
    - the farm's `customers merge` into it, which has no refusal for
      an address with an account: today's words for a ledger mid-move
      (lib/credit.mjs, `LedgerMoving`), "The credit of <address> is
      moving to another address. Finish that move first. Nothing
      changed." (2026-12-16: both were "today's refusal for an
      address with an account".)
    - any other farm `customers` command naming it: the rename's busy
      words, "This rename is busy in another run. Nothing changed.
      Run it again in a minute."
    - a Farm News signup with it: today's answer to the form, with
      nothing written and nothing sent
    - a guest order or a gift card: not refused, but resolved to the
      new address (criterion 26)
    (2026-12-16: this said a sign-up was refused as taken.)
28. A rename whose old record's swap to a tombstone landed with its
    answer lost is ended by the next jobs run with nothing more done:
    `recall` answers `{ end: "finished" }` when `drop-record` has
    started, the old record reads as absent (a tombstone, base
    property 38) and the new one stands, so no record made at the old
    address is ever touched by the job. (2026-12-16: this said the
    record was deleted.)
29. Once the job ends, the old address is an ordinary free address:
    a sign-up there makes a new, empty account, and criterion 19
    holds.
30. A balance spend or a gift card claim at either address, from
    `freeze` starting until `drop-ledger` is done, while the old
    ledger is frozen and the new one marked `movingFrom`, is
    answered with today's `MOVING` words ("We're moving your credit
    to your new email address, so we couldn't use it just now. Try
    again in a minute.", and the card's own form), and nothing waits.
    Between `record` and `freeze` a spend uses only the new address's
    own balance, since the old ledger is closed and not yet moved.
    After `drop-ledger`, every spend and claim reads the new ledger
    whole. In the window a claim's cap check counts the balance of
    both ledgers of the move, so no claim lands that the cap would
    have refused at the account as it will stand when the job ends.
    A move itself is never refused or trimmed by the cap, and a
    merge of two accounts may exceed it, as today. (2026-12-16: a
    claim between `record` and `freeze` checked the new ledger's own
    balance alone.)
    What the account page and checkout show follows what a spend can
    do in each band, as today's `balanceOf` reads a frozen ledger as
    $0: from `freeze` until `drop-ledger` is done, $0 at both
    addresses, the `movingFrom` mark included, between `record` and
    `freeze` the new address's own balance, and after `drop-ledger`
    the new ledger whole. No balance is offered that a spend then
    refuses with the moving words. (2026-12-16: was unstated, and
    the build showed a frozen ledger's $10.)
    Readers that are not pages, in the band from `freeze` until
    `drop-ledger` is done (2026-12-16: was unstated):
    - the card-added email (`tellAdded`): reachable only from a claim
      that landed before `freeze` and whose email goes after it, since
      a claim in the band is refused. It states the balance its own
      claim left on the ledger, passed from that write, and never
      re-reads in the band
    - `credit grant` and `groups credit --void`: refused in the band
      with `LedgerMoving`'s words and nothing written, so neither
      writes its log or audit line there. Outside the band a grant
      resolves as criterion 26 says
    - `groups credit <email>` without `--void`: a read, which runs.
      It prints each kind's true total of the ledger it names, the
      old one's with today's `moving to <address>` line and the new
      one's with `moving here from another address`, where today a
      frozen ledger printed $0
    - every log and audit line records true amounts, the ledger's
      own total and never the $0 a page shows
    The pages' $0 is `creditBalance`'s answer, and the farm's views,
    logs and audits read the entries' total.
31. Venmo, gift cards and the cart in the window:
    - a Venmo checkout made at the old address before the window
      refuses the rename at `start`, as today. One that slipped past
      that check and is captured in the window is recorded at the
      new address, and its balance part meets criterion 30
    - a gift card the renaming customer buys in the window is bought
      from the session at the new address, with the new address as
      its buyer
    - a gift card someone else buys for the old address is recorded
      and sent to the new address (criterion 26)
    - a cart saved from a second device signed in at the old address
      is answered signed out, as that session is (criterion 24), and
      the cart the `cart` step moved is the account's
32. `record` tags the new record with its job (`renamedBy`, the job
    record's `createdAt`), and a new record carrying this job's tag
    is its own on every rerun, whatever the old record holds now.
    Only an untagged record, or one tagged by another job, refuses
    `taken`. `drop-record` clears the tag. Under the closed rule
    nothing writes to the old record once the new one stands, but a
    write already in flight at that moment may land on it, and a path
    the table of criterion 35 misses would too. `drop-record` reads
    the old record once more before it deletes it and carries over
    every field it changed since `record` copied it, by
    `state.base`'s hashes:
    - `lastOrderAt` and `interaction` when the old one's is later,
      and `phone` when it came with that later order, as before
    - consent by criterion 34: a withdrawal carried with its consent
      log event and `resendLeftAt`, and a subscription never
    - any other field the old record changed and the new one did not,
      taking the old one's value. Where both changed, the new
      record's stands
    Each carried field is named, without its value, in one
    `rename.carried` log line. (2026-12-16: this carried three named
    fields, so an unsubscribe landing on the old record was lost, and
    before that a rerun read its own record as a stranger's.)
33. A gift card whose send day is set, naming the closed address as
    recipient or buyer, goes to the current address whenever it is
    sent. One scheduled before the window is re-addressed by the
    `orders` step with the account's orders, and one scheduled in the
    window is recorded with the new address (criterion 26), so a send
    day inside the window or after the job ends both reach the new
    inbox. A buyer's own order keeps the recipient address the buyer
    typed, so no buyer is shown the new one.
34. A withdrawal of consent made in the window, by any path (the
    unsubscribe link, the one-click header, Resend's webhook, the
    account page, the farm's command), holds at the new address when
    the job ends, and a subscription never comes back because of the
    move. A withdrawal resolves to the new record where the table of
    criterion 35 says so, and one that lands on the old record anyway
    is carried by `drop-record` (criterion 32). Where the two records
    disagree at the carry-over, opted out wins, whichever is later.
    The opposite way, a subscription made for the closed address in
    the window is applied nowhere: the Farm News form gets today's
    answer with nothing written (criterion 27), a confirm link from
    an earlier email redirects to today's `?news=expired` and writes
    nothing, an order's Farm News box ticked by someone who typed the
    old address subscribes no one, and one that lands on the old
    record is never carried. After the job ends the old address is
    free (criterion 29), and its confirm link works as any does.
    Resend's `contact.deleted` for the old address once the `resend`
    step has started is the move's own delete and changes nothing.
    Each writer is tested in a window cut before `auth` and after it.
    (2026-12-16, from security's third look: an unsubscribe in 59 of
    88 windows left the new record subscribed.)
35. Every function that writes a customer record, found by grepping
    for `saveCustomer`, `createCustomer`, `swapCustomer`,
    `touchCustomer` and `deleteCustomer`, has one answer at the
    closed address. `resolved` writes the new record, `skipped`
    leaves the closed address alone until the job ends, `busy` is
    the rename's busy words, and `signed out` or `link` is the answer
    of criterion 24. A new writer is added here with its test.

    | Writer (lib)              | Reached by                | Answer   |
    |---------------------------|---------------------------|----------|
    | `unsubscribe` (news)      | the list email's link and | resolved |
    |                           | its one-click POST        |          |
    | `resendLeft` (news)       | Resend's webhook          | resolved |
    | `touchCustomer` (records) | checkout, Venmo's return, | resolved |
    |                           | PayPal's rescue, the jobs | (34)     |
    | `createFarmOrder`         | `orders create`,          | resolved |
    |                           | `groups walkin`           |          |
    | `syncAudience` (news)     | the jobs, `audience sync` | skipped  |
    | `quietAccounts`           | the jobs                  | skipped  |
    | `sendOwedWelcomes` (news) | `audience welcome`        | skipped  |
    | `syncMembers`             | `members mint`            | skipped  |
    | `confirmSubscribe` (news) | the confirm link          | (34)     |
    | `optIn` from the form     | the Farm News form        | (27)     |
    | `importSubscribers`,      | `audience import`,        | busy     |
    | `removeImported`,         | `audience remove`,        |          |
    | `applyAudience`           | `audience apply`          |          |
    | `setCustomer`, `setNames` | `customers set`           | busy     |
    | `decideAddress`           | `address approve`, `deny` | busy     |
    | `removeCustomer`,         | `customers delete`,       | busy     |
    | `forgetCustomer`          | `customers forget`        |          |
    | `mergeCustomer`           | `customers merge`         | (27)     |
    | `addPerk`, `removePerk`   | `perks add`, `remove`     | busy     |
    | `setGroupHost` (groups)   | `groups set <key> host=`  | busy     |
    | `removeMember`            | the host's group page,    | resolved |
    | (membership)              | `groups remove`           |          |
    | `joinGroup` (groups)      | an order with a group's   | (below)  |
    |                           | code, `orders create`     |          |
    | `sweepMadeCustomers`      | the jobs                  | skipped  |
    | `syncSquareReference`     | the jobs' `member-square/`| resolved |
    | (member-id)               | queue                     |          |
    | `addPerk`, `linkSquare`   | an invite's use           | link     |
    | `ensureCustomer`, `fillIn`| a sign-in or join link    | link     |
    | `updateProfile`,          | the account page, its     | signed   |
    | `saveAddress`, `leaving`, | member tab and group page | out      |
    | `noteInteraction`,        |                           |          |
    | `memberCode`, `joinGroup`,|                           |          |
    | `leaveGroup`, deletion    |                           |          |
    | the rename's own steps    | this job                  | itself   |
    | e2e `OPS`                 | staging's test hooks      | not on   |
    |                           |                           | prod     |

    `touchCustomer` for an order that typed the closed address, a
    guest's above all, stamps only `lastOrderAt` on the account at
    the new address. It fills no empty name or phone from what was
    typed, subscribes no one (criterion 34), and joins no group
    (`joinGroup`), since the owner has just told us that address is
    no longer theirs. The order keeps what was typed, its group
    included. (2026-12-16: "resolved" let a guest's typed name and
    phone fill the account's.)

    The rows added on 2026-12-16, from security's fourth look:
    - `groups set <key> host=` with the closed address answers the
      rename's busy words and writes nothing, since the farm typed an
      address mid-change. Where it was taken as given, `host=OLD`
      outlived the job and sent the next reward to the old address.
    - `removeMember` resolves the typed address to the new record,
      from the host's page and from `groups remove` alike, and
      removes the member there, with its `member.remove` line naming
      the new address. The host's roster lists the member once, at
      the new address, since lists skip the closed address. Where it
      wrote the old record, the write was carried over but the
      command answered "not in group" after `drop-record`.
    - `sweepMadeCustomers`, which deletes a record a failed checkout
      made, leaves the closed address alone until the job ends.
    - `syncSquareReference` finds its customer by member id, which
      the record carries to the new address, never by the queued
      address.
    How the table was made and missed these (2026-12-16): the first
    pass grepped the direct callers of the customer store's five
    writers, so it missed a writer one call away (`removeMember`,
    through `leaveGroup`) and a record outside that store that holds
    an address (a group's `host`). This pass follows callers two
    levels from those writers and from every writer of an
    address-holding record (`setGroupHost`, `swapRound`, `putAuth`,
    `saveCart`, `saveCheckout`, `queueSquareReference`), up to the
    handlers and `bin/nff` cases, and every path found is a row here
    or a criterion: ledgers (30), links and sessions (24), carts and
    Venmo checkouts (31), rounds through the grant rule (26).

    A list that reads every record (`allCustomers`: the member list,
    `perks list`, the quiet-account count) skips the closed address,
    so no one is listed twice. (2026-12-16: added, by enumeration of
    the record's writers, after the third review in a row found a
    missed path.)
36. A group whose `host` is the old address names the new one once
    the job ends: `start` fixes `hosted`, and the `hosts` step sets
    each and writes one `host.set` line per group, a rerun writing
    none twice. It moves a group's host only while it still names the old
    address: the step reads each group record afresh and sets it only then, and
    a host the farm changed since `record` (to another person, since `groups
    set` refuses the closed address) stands. The audit line records the host
    that was really there, and a group whose host changed gets none.
    (2026-12-16: the step reset any host to the new address and logged the old
    one as the host it replaced.) A reward settled before `hosts` has run is
    granted at the new address (criterion 26). A member's group is a field of
    the customer record (`memberGroup`), so it moves with `record`, and the join
    log holds the address only hashed. (2026-12-16: a rename left the host at
    the old address, so a later round's reward went to whoever next signed up
    there. This gap predates the job.)
37. One move at a time per address: the merge's criterion 27, its
    rule, matrix and race, holds for the rename too, and `start`
    calls the same party check in place of `merging`. (2026-12-16:
    `merging` found a merge of the old address or into it, but not a
    move into or out of the new one.)
38. A rename whose tagged new record stands cannot be dropped, as the
    merge's criterion 32 has it (base property 37): `jobs drop rename
    <key>` prints "This rename has started moving the account, and
    dropping it would leave it half moved. Nothing changed. Run bin/nff
    jobs resume rename <key> to finish it." (a draft for James) and
    writes nothing. Undoing `record` was weighed and refused: from its
    write the old address is closed and its writers resolve to the new
    record (criterion 26), so a session, an order or an unsubscribe may
    already stand there, and deleting it, by any swap, would lose them.
    The rename had the hole twice: a drop after `record` left the tagged
    new record holding the new address with no job to finish or clear
    it, and a drop after `freeze` left the old ledger marked `movingTo`
    and the new one `movingFrom`, both shown as $0, and nothing ever
    thawed them. (2026-12-16: this drew the line at `freeze`, from the
    tests' author.) Its parks are `move-refused`, raised at `freeze`
    with the old ledger thawed, and `stale-mark`, raised by `adopt`
    before any step of the job runs, so the drop its guide names is
    never refused: this job froze nothing. Only the base's `tries` could
    stop a rename past `freeze`, and resume is its way on. (2026-12-16,
    carried in pull request #1081, Move the merge onto the job base.)
    Before the tagged record stands, a drop is clean, and a resume ends
    the rename `unstarted` with the money whole at the old address
    (criterion 22), since nothing yet holds the new one. (2026-12-16:
    the line was `record`'s start mark, which refused the drop of a
    rename cut before its `create` landed and sent the farm to a
    resume that could only end it.)
    A stale run's `create` that lands after such a drop leaves a
    tagged new record with no job behind it. `adoptRenames` meets it
    as a stale mark: it clears the tag and raises the stale-mark alert
    (A stale mark, below), whose guide has the farm find both accounts
    by their masked addresses and merge them only when they are one
    person's. It neither finishes the rename, which the farm dropped,
    nor deletes the record: from its write the new address was open,
    so a sign-in, an order or a claim may have made it someone's
    account, and the store keeps no history and has no conditional
    delete that could prove otherwise. So this one case is told, not
    healed, as criterion 36 of the merge allows. (2026-12-16, from the
    rename tests' author: 37 said such a write could land, not what
    became of it.)
39. A finished rename leaves the old address in no live record. Its
    `cards` step moves every field of a gift card that names it: the
    buyer's and the recipient's `email`, as before, and `claimed.email`,
    so a claim still owed is granted at the new address and a later
    deletion there scrubs it. A pass tied to the old address
    (`pass.email`, lib/passes.mjs) is moved by the same step, or a pass
    would answer `email` to its owner's next order. Kept on purpose, as
    history or as hashes: a round record's `members` and
    `settled.shares` (amounts for the books, and a deletion scrubs
    them), the group and join logs (hashed refs), `merge-log/` and job
    records (masked or hashed), `credit-moved/` and `credit-closed/`
    marks (hashed keys, the first holding the target). Transient and
    deleted by their own jobs: `made-customer/<id>`, `breaker/unsent/`
    and `checkout/<key>`, none of which a closed address can gain. The
    Square reference queue (`member-square/<id>`) is found by member id
    first. (2026-12-16, from the deletion tests' author: after a rename,
    a card's `claimed.email` kept the old address, and the followed
    deletion's scrub at the new one could not find it.)

QA's second look at round 2 is otherwise covered: claims and spends
at the old address after `drop-ledger` (criteria 26 and 30), the cut
inside `drop-record` after the delete (criterion 28), and a session
at the old address re-creating an empty account (criteria 24 and
29).

**The old address in the window** (criteria 23 to 29, 2026-12-16,
from security's second look at pull request #1079). One rule: from
the moment the new record stands until the job ends, the old address
is closed, and every lookup that names it resolves to the new one.
Nothing can be made there to strand or sweep, so no step re-reads,
and a lost old inbox gains nothing. The check is one read of
`job/rename/<addressHash(address)>`, then one of the customer record
at its `subject.to`, on sign-in, link, session, sign-up, change,
checkout, claim and help-message paths. What the customer sees, in
today's words:

- their own change, cut after `record`: the answer waits on choice I
  (Open choices). Today's "Continue using your current email
  address" is wrong once the old address is closed, so this cannot
  land until James answers it. Cut before `record`, nothing moved and
  those words are true
- a session at the old address, the farm's rename of an owner
  mid-session included: signed out, as after today's change, and a
  sign-in at the new address opens the account, its orders listed
  in full once the jobs finish
- a link asked for the old address: today's answer, and nothing sent
- an order paid in the window, or a Venmo payment captured in it:
  recorded at the new address. A Venmo payment under way before the
  change refuses the rename at `start`, as today
- an email already sent to the old inbox, a receipt included, is
  where it went, as today

The account page at the new address may list fewer orders until the
jobs finish, within 25 minutes. Nothing in it needs new words. A
rename cut in its first writes, before the new record stands, never
closes the address. One that loses the race of criterion 21 closes
its own address only until its refusal, which follows at once, or
which the next jobs run makes when it was cut in between.

**A stale mark** (criterion 20). Before the base, a rename deleted
the old record and then cleared the mark, so a cut between the two
left the mark with no old record, after every step but Resend,
Square and the notice had run. Anyone who later takes the old
address is a stranger to that rename. So `adopt` compares before it
takes anything on, and with no match the jobs clear the mark and
tell the farm, moving nothing. Guide for `job.rename.stale-mark`:
"A rename cut short before the base left its new account marked,
and the old address now holds another account or none. Nothing was
moved, and the mark is cleared. The old address's newsletter contact
and Square customer were never moved. 1. Run `bin/nff customers list`
and find the accounts whose addresses match the two this alert masks
(their first and last three characters). 2. If an account at the old
address is the same person's, finish with `bin/nff customers merge
<old> <new> --apply`. 3. Change the old address to the new one in
Resend and in Square only where the contact is this person's. 4.
Run `bin/nff jobs drop rename <key>`, with the key this alert
names." (2026-12-16: step 1 used `customers show`, which needs the
full address.) Needs property: none, since
`adopt` may throw `Park` as any step may. A mark whose old record is
gone raises `rename.mark_cleared` instead, with no job behind it, and
its guide is steps 1 and 3 of this one: find the account by its
masked address, and set Resend and Square right by hand where they
are this person's (2026-12-16).

**A record cut before it began** (criterion 22). The record step is
the first write outside the job's own record, so a record without it
has moved nothing, and `recall` cannot rebuild its input, since only
the hash of the new address is held. Needs property: `recall` may
answer `{ end: reason }` for a record no step has written for, and
the sweep then ends it under the claim as `End(reason)` does, with
no alert, and the end mark is `{ status: "ended",
reason, at }`, here `reason` `unstarted` (`jobs drop` writes
`dropped` for both instead). (2026-12-16: such a record was told stuck once
and refused every later rename of the account until the farm dropped
it.) `release` does not run: nothing has moved for such a record, so
there is nothing to release, and with no input there is nothing to
give it (2026-12-16: this said `release` runs).

What the job's tests no longer hold, and why nothing is lost
(2026-12-16):

- the farm's alert for a cut-short change: the jobs finish it
  (criterion 6), and the farm hears only from a park or the base's
  `tries` (criterion 9)
- the conditional delete of the old ledger: the claim keeps out a
  second run (criterion 7), and the freeze keeps out every other
  writer (criterion 8)
- test 21 of test/giftcards-ledger-moves.test.mjs now expects a
  failed copy to leave the old ledger frozen and the rerun to finish
  the move, as criterion 10 has it

### Merge

`merge`, keyed on `addressHash(from)`, subject `{ from, into }` as
hashes, from `customers merge --apply` (runner `cli`), `rerun` that
command, and from `landMoves` for a deletion. The dry run stays
outside the job, as today. (2026-12-16: redrawn against
`mergeCustomer` as it stands. This kept today's order, perks and
groups first with the freeze after them, so a freeze refused after
the perks had moved, and a rerun after the first write recomputed the
group from the target and lost its `member.add` line.)

**Where it lives.** (2026-12-16: these seams were left to the build.)

- `mergeCustomer` with `apply: true` runs the job, and its dry run
  stays outside it. The job is `JOBS`' entry named `merge`, its record
  `job/merge/<addressHash(from)>` in the jobs store.
- A claim is taken over once its `until` has passed (property 3), so
  a test ages one by moving `until` and `updatedAt` back.
- A rerun that meets a live claim hands back the base's
  `{ status: "busy", until }`, and the command prints `bin/nff jobs`'
  words: "Running elsewhere until <until>. Try again after that."
  Only a live claim gives those words, its `until` in the future. A
  rerun that meets a parked merge prints no time: "This merge is
  parked (<reason>). Nothing changed. Run bin/nff jobs stuck, then
  bin/nff jobs resume merge <key>." (a draft for James). (2026-12-16:
  a parked merge printed the busy words with a past time.) A record
  neither parked nor under a live claim, its lease lapsed because
  the run that held it stopped, prints no time either: "This merge
  stopped partway and waits for the next jobs run. Nothing changed.
  To finish it now, run bin/nff jobs resume merge <key>." (a draft
  for James). These three answers hold for every farm command that
  meets a merge's closed source (`refuseClosed`), not only a rerun.
  (2026-12-16, from security's second look at pull request #1081: a
  lapsed lease printed "Running elsewhere until" a time already
  past.)
- A park is the record's `parked.reason`, as the base writes it.

- **Terms:** none.
- **`start`:** today's refusals and words (the same address, no
  source record, no account to merge into, a Venmo payment under way,
  and the freeze's checks read ahead). It ends `already` only while
  nothing stands at the source to move: no customer record, no
  ledger and no order under it, with the target holding grants
  marked with the source's `refOf`. An ended record keyed on the
  source never answers `already` by itself: when anything stands at
  the source, the request is a new merge, which replaces the ended
  record and starts afresh (criterion 28). (2026-12-16: an ended
  `finished` record answered `already` to a new merge of an account
  made at the source since, and moved nothing.) Its `out` is the plan,
  fixed before anything moves: the perks to move, `group`, `dropped` and
  the groups the source hosts, so a rerun never works them out again
  from a target it has already changed. It hands back today's report.
  The plan also holds `shown`, both addresses masked by lib/mask.mjs
  (the house rule: the first three and last three characters of each
  part), fixed here and never the whole address, so every alert of
  the merge names both parties from `start` to its end, whatever
  records still stand (criterion 30). Each is kept as its two masked
  parts (Masking). (2026-12-16: `facts` read the source from its
  ledger, and from `drop-ledger` on an alert showed `from: null`.)
- **Steps:**
  1. `freeze`: as in the rename, with `movingBy: "merge"`, first, so
     a refused freeze leaves both accounts as they were. Refused here
     after `start` read it clear, it parks (`move-refused`).
  2. `perks`, 3. `clear-perks`: the plan's perks onto the target
     marked `mergedFrom`, then off the source.
  4. `group`: the target's group and the audit lines, each of
     `member.remove` and `member.add` written only when that line is
     not yet in the log.
  5. `hosts`: each hosted group's host, then its `host.set` line, each
     checked on its own. As in the rename's criterion 36, it moves a
     group's host only while it still names the source: the step
     reads each group record afresh and sets it only then, and a host
     the farm changed since `freeze` (to another person, since `groups
     set` refuses the closed source) stands. The audit line records the
     host that was really there, and a group whose host changed gets
     none. (2026-12-16: the step reset any host to the new address
     and logged the old one as the host it replaced.)
  6. `copy`, 7. `drop-ledger`: as in the rename.
  8. `orders`: every order `ordersFor(source)` finds and every order
     the moved grants were spent on (`spentOn`), `customer.email` and
     `creditFrom` each moved where it names the source.
  9. `support`, 10. `auth`, 11. `cart`, as today, but the source's
     cart ends as a tombstone by a swap (base property 38,
     2026-12-16: it was deleted).
     `cards` follows `orders` (criterion 37, 2026-12-16).
  12. `resend`, 13. `square` (outside): any error is the step's
      outcome, `"not reached: ..."`, as today.
  14. `log`: the one masked `customer.merged` line, while both
      records still stand, so a rerun can rebuild its input. It
      carries today's fields, each from the step that learned it:
      `by`, `record` and `target` masked, `orders`, `perks`, `credit`,
      `supportMessages`, `sessionsEnded`, `signInLinksVoided`,
      `linksRepointed`, `group`, `groupDropped`, `hostOf`, `cart`,
      and `resend` and `square`, the outside steps' outcomes, which
      those steps keep in `state` for it (2026-12-16: the build read
      them from `state` while the steps put them in `hand`, so the
      line dropped them). It also carries `id`, the job's key with
      the record's `createdAt`. The line is a record keyed by the
      job, as the group's audit lines are (`group-log/<key>/<stamp>`
      in lib/group-log.mjs): `merge-log/<key>/<createdAt>` in the
      orders store, append-only, masked with `refs` as `masked` writes
      a group log so a deletion can scrub it (its step 11), and
      written with the store's `create` (Blobs' `onlyIfNew`) on the
      line itself. A rerun's create of the same key is refused, so
      there is one record per merge, and a cut before it lands leaves
      the step undone, so the next run writes it. The shipped copy
      (`log.info`) goes out when the create made the record, or, when
      its answer was lost, when a read-back finds the record holds
      this run's `run`. A process killed between the record and the
      shipped copy loses only the copy, never the audit line.
      (2026-12-16: this wrote a told mark before the line, so a crash
      between the two lost the line.)
  15. `drop-record`: the source record and its member-id index ended
      by a swap to a tombstone, any cart left the same way, the last step
      (base property 38). (2026-12-16: this was `deleteCustomer`.)
  (2026-12-16: `log` came after `drop-record`, where a cut left a
  live record whose input no `recall` could rebuild, the source
  closed and the line never written.)
- **The money step:** none.
- **Parks:** `move-refused` only. A source record gone while the merge
  runs is no park: the merge finishes without it (criterion 33).
  Criterion 26 closes the source to every writer and a deletion lands
  the merge first, so only a store fault or a hand edit removes it.
  (2026-12-16, from QA's third look at pull request #1081: this parked
  `source-gone` from `group` on, and its guide's `jobs drop` left the
  target's ledger marked `movingFrom` for good, its credit shown as $0
  and every later merge into it refused, and the source's credit at a
  gone address. Before that, from security's probe `m7`, `group` threw
  on a null source.) `move-refused`'s alert names the job's key and both
  addresses masked. Guide: "Another move or a deletion holds one of the
  two ledgers. The losing address stays closed to sign-in until this
  merge ends. 1. Run `bin/nff jobs stuck` and finish the other job it
  lists for either address. 2. Run `bin/nff jobs resume merge <key>`,
  with the key this alert names." (2026-12-16: this pointed at the
  rename's guide and `customers merge`, whose addresses the alert
  masks.)
- **`recall`:** both customer records and the plan in `state`, or
  `{ end: "finished" }` when `drop-record` has started, the source's
  record is gone and the target's stands (2026-12-16: a delete whose
  answer was lost left nothing to recall). With the source record
  gone before that, the source's whole address comes from the first
  record that still holds it: its frozen ledger's `email` (from
  `freeze` until `drop-ledger`), then an order indexed under the
  source's hash. With none, `from` is null, and every step works
  from the key, the source's hash, but `resend` and `square`, which
  need the whole address (criterion 33). (2026-12-16: a source record
  gone past a step left `recall` nothing, so `resume` could not go
  on.)
- **`adopt`:** none. A merge cut short under today's code is finished
  by the farm's rerun, which starts the job: each step finds its own
  work done by today's marks (`mergedFrom` on perks and grants, the
  audit lines, the host, the moved orders). Today's code may have
  saved the target with the source's group before it was cut, so
  `start` reads a target holding perks marked `mergedFrom` the source
  as having taken its group from the source, and `group` writes the
  `member.add` line today's rerun loses.

The ledger and the orders move in one job, so no refund meets a
ledger that is gone. An order the source paid while the merge ran is
written afterward naming the source, and its refund finds the ledger
at the customer's current address (James, 2026-12-15, until #1060,
Key orders by a customer ID, not an email address, replaces email
keys).

That lookup is one function, `resolveLedger(stores, order)` in
lib/credit.mjs, used by every refund, every cancel and every give
back of a never-recorded order (`giveBackBalances`), in place of
`creditFrom || customer.email`:

1. `creditFrom`'s ledger, when it holds a spend line for the order
2. else `followLedger(creditFrom, order.submittedAt)`, when that
   ledger holds one
3. else the one ledger, found by `listLatest`, holding a spend line
   for the order (a merge before #1042, Gift cards 1, set no
   `mergedAt`)
4. else null, and the refund of the balance part refuses with nothing
   asked of any processor

Orders an earlier merge stranded are repaired by
`bin/nff migrate stranded-credit` (lib/migrate.mjs, new): a dry run
by default, and with `--apply` each order whose `creditFrom` differs
from `resolveLedger`'s answer is amended to it, with a masked
`order.readdressed` line, before and after. One write per order,
idempotent, so it needs no job.

It is `migrateStrandedCredit(stores, { apply, by, now })`, beside
`migrateScheduledPickup`, and answers `{ changes: [{ id, from, to }],
unresolved: [{ id, from }], moving: [{ id }] }` (`moving`, 2026-12-16:
criterion 22). An order whose spend no ledger holds
(`resolveLedger` answers null) is never guessed at: it goes in
`unresolved`, never in `changes`, and neither run writes to it. The
command prints, masking each address:

- for each change: `<id>  <from>  ->  <to>`
- for each unresolved order: `NO LEDGER  <id>: no ledger holds this
  order's spend. Left as it is.`
- then, on a dry run: `<n> order(s) would change. Run again with
  --apply to change them.`, and with `--apply`: `<n> order(s)
  changed.`
- then, when any are unresolved: `<k> order(s) where no ledger holds
  the spend were left as they are, for the farm to look at.`

The command's lines come from `migrateCommand(action, rest, {
stores, flags, out, by, now })` in bin/migrate.mjs (new), modeled on
`giftcardsCommand` in bin/giftcards.mjs and `jobsCommand` in
bin/jobs.mjs: no stores of its own, so a test calls it in process
with `action` `stranded-credit` and reads what `out` was given, and
`bin/nff` calls it as it calls those. `migrate scheduled-pickup`
stays in `bin/nff`.

(2026-12-16: this left an order no ledger holds unsaid, and named no
in-process entry for the command.)

- **Removes:** `mergeCustomer`'s body as the resume driver, the
  recomputed `group` and `dropped`, `thaw`, and `landMoves`'s direct
  `mergeLedger` (with the rename).

**Phase 4's criteria.**

1. The existing merge tests (test/merge.test.mjs,
   test/merge-edges.test.mjs, test/merge-perk-rerun.test.mjs and the
   merge cases of the ledger tests) pass with no expectation changed.
2. The CLI's report, prompt and every refusal's words are today's.
3. A merge moves perks, group, hosts, ledger, orders, help messages,
   unsubscribe and news links and cart onto the target, ends the
   source's sessions and sign-in links as today's `moveAuth` does,
   deletes the source, and logs one `customer.merged` line with the
   fields step 14 names, as one record per merge, cut or not. (2026-12-16:
   this said links, as if sign-in links moved too. QA found two lines
   in 27 of 3,818 cut worlds.)
4. A refused freeze changes neither account.
5. Cut at every write and rerun, a merge ends as an uncut one does,
   with each audit line once, `member.add` included.
6. A merge cut short under today's code after its perks moved is
   finished by the rerun with its `member.add` line written.
7. Every order whose balance came from the source's ledger names the
   target in `creditFrom` after the merge, and its refund puts the
   balance back on the target's ledger and refunds the card part.
8. An order whose checkout began at the source, or at the old address
   of an email change, and was recorded while the move ran, carries
   the address it moved to (criterion 17), and is refunded and
   cancelled from the ledger at that address. (2026-12-16: this named
   the merge alone, and then said the order kept naming the old
   address. The email change's case is staged test R7.)
9. An order whose `creditFrom` names a ledger an earlier merge
   deleted is refunded through `resolveLedger`, and with no ledger
   holding its spend the balance part is refused and no processor is
   asked.
10. `migrate stranded-credit` lists each stranded order on a dry run
    and changes nothing, and with `--apply` amends each once, with
    one masked line before and after, a second run changing nothing.
    An order whose spend no ledger holds is listed in `unresolved`
    with the `NO LEDGER` line on both runs, is never amended or
    logged, and is counted in the last line. Each amend is a guarded
    swap (`getTagged`, then `swap` on its etag): a write that lands
    on the order meanwhile changes the etag, so the amend rereads
    the order, checks again that it is stranded, and retries, never
    overwriting that write. (2026-12-16: this did not say how an
    amend meets a write in flight.)
11. A merge and a rename of one source, run at once, leave the
    ledger whole at one address and the second refused or parked.
12. A second rerun while the first holds the claim answers busy and
    changes nothing. With criterion 11 (the freeze), it replaces the
    conditional delete of staged moves test 5.
13. Resend or Square failing leaves the merge `done` with
    `"not reached"`.
14. No record, log line or alert of the job holds an address. A
    masked form by the house rule is no address: the plan's `shown`
    and the alerts carry one. (2026-12-16: added with `shown`.)
15. The source's address is closed from the moment `freeze` starts
    until the job ends: a live merge record keyed on it, its
    `freeze` step started. Before that it is open and both accounts
    are whole. A record that ends, refused or done, opens it again,
    and a parked one keeps it closed.
16. While the source is closed, nothing new is made there. A
    sign-in or sign-up link asked for it gets today's answer to any
    link request, and nothing is sent. An earlier link to it is
    answered as today's expired link, and a session for it as signed
    out. No session or link of the source ever becomes one of the
    target's. The target's own sessions are untouched.
17. Every lookup that names a closed source resolves to the target:
    an order recorded in the window carries the target's address and
    spends from its ledger, and a gift card claim, a help message or
    a farm command naming the source lands at the target. No value is
    left at the source when the job ends. The answer to a request
    with no session for the source, a guest order above all, names
    only the address it typed, so it learns neither the target nor
    that the account moved (2026-12-16). A guest order placed with a
    closed address is recorded on the account it resolves to, but
    its receipt and every email about it go to the address the guest
    typed, as today, and neither their text nor their headers name
    the account's current address. (2026-12-16: this left the
    receipt's inbox unsaid.)
18. Each way an account could come to exist at a closed source, or
    be moved into it, is answered as the rename's 27, with these
    differences (2026-12-16: this said only "a change to, or a
    sign-up at"):
    - a rename or a merge naming the source, from or into: criterion
      27's matrix, row "merge from", which alone gives the words
      (2026-12-16: this restated two of its cells)
    - any other farm `customers` command naming it: the merge's busy
      words, "Running elsewhere until <until>. Try again after that."
    - an earlier sign-in link, or a buying group join link: criterion
      23
    - a guest order, a gift card sent to it, or one scheduled for it:
      not refused, but resolved to the target (criterion 17), the
      scheduled card re-addressed by `orders` as the rename's 33 has
      it
    The link request, another customer's change into it and Farm
    News are answered exactly as the rename's 27.
19. A merge whose source record's delete landed with its answer lost
    is ended by the next jobs run with nothing more done (`recall`
    answers `{ end: "finished" }`), and the job never deletes or
    moves a record made at the source after the window. A cut at
    `log` is not that cut: both records stand, the source is still
    closed, and the next run writes the line and then deletes the
    record. (2026-12-16: the tests' author read a cut at `log` as
    opening no window, which held only while `log` came last.)
20. Once the job ends, the source is an ordinary free address: a
    sign-up there makes a new, empty account.
21. `move-refused` is reached only by a race: `start` reads the
    freezes and the parties (criterion 27) ahead, so no farm command
    run alone meets it, and only a move that freezes a shared ledger
    between this merge's `start` and its `freeze` parks it. Its test
    makes that race. (2026-12-16: this did not say how it is reached.)
    `move-refused`'s alert names the key and both addresses masked,
    and its guide says the source stays closed and gives only
    `bin/nff jobs stuck` and `bin/nff jobs resume merge <key>`. Every
    alert of the job follows the rename's criterion 25: its commands
    take the key alone, and no line of it, the base's `rerun` line
    included, gives `customers merge <from> <into>`, which no one can
    type from masked addresses. (2026-12-16: the alert printed that
    rerun, from security's first look at pull request #1081, Move the
    merge onto the job base.)
22. `migrate stranded-credit` never amends an order whose account is
    closed by a live rename or merge: it prints `MOVING  <id>: its
    account is being moved. Left as it is.` on both runs, lists the
    order in `moving`, and the move's own `orders` step settles it.
23. An earlier sign-in link to the source answers in today's words
    for where it stands: before `auth`, while it still exists, "That
    sign-in link expired. Ask for a new one below.", and after `auth`
    has deleted it, as today, "That sign-in link was already used or
    isn't valid. Ask for a new one below." Neither signs anyone in.
    The rename's 24 reads the same way.
24. A gift card claim or a farm grant at the source or the target,
    from `freeze` starting until `drop-ledger` is done, is refused
    with today's moving words (the card's "We're moving your credit
    to your new email address, so we couldn't add the card just
    now. Try again in a minute.", and the farm's `LedgerMoving`
    words), with nothing written, and the same claim or grant tried
    again after `drop-ledger` lands at the target. Before `freeze`
    the source is open and both accounts whole. `freeze` marks the
    target's ledger `movingFrom` and `drop-ledger` clears it, as in
    the rename's 30. The account page and checkout show $0 at both
    addresses from `freeze` until `drop-ledger` is done and the
    target's ledger whole after, so no balance is offered that a
    spend then refuses (2026-12-16: was unstated). Readers that are
    not pages follow the rename's criterion 30, with the source for
    the old address and the target for the new (2026-12-16). A
    round's reward
    for a group the source hosts, settled before the `hosts` step has
    run, is such a grant: refused until `drop-ledger`, then granted
    at the target. (2026-12-16: added, from security's third look at
    the rename.) This holds for a job's own freeze, a ledger marked
    `movingBy` or `movingFrom`. A legacy freeze (`movingTo` with no
    `movingBy`, written before the job base) is no job's, and a claim
    at it keeps the landed behavior: it follows the mark and is
    granted at the address the mark names, or answers 409 when the
    marks point at each other, as the rename's round 2 notes have it.
    The jobs do not clear such a mark. It stands, told stuck once by
    `tellStuckMoves`, until the farm's rerun of `customers rename` or
    `merge` takes it into a job, or a deletion lands it (Records
    already written). (2026-12-16: this did not say which marks it
    meant.)
25. A withdrawal of consent made in the window, by any path (the
    unsubscribe link, the one-click header, Resend's webhook, the
    farm's command), holds at the target when the job ends, and a
    subscription never comes to the target because of the merge.
    Each writer answers as the rename's criterion 34 has it, with the
    source for the old address and the target for the new. A
    withdrawal that lands on the source record anyway is carried by
    `drop-record`, which reads the source once more before it deletes
    it: an opt-out event in its consent log dated after the job
    record's `createdAt` sets the target opted out, with that event
    and `resendLeftAt`, and an opt-in there is never carried. Opted
    out wins, whichever is later, though the two addresses may be two
    people in one household. `lastOrderAt` and `interaction` are
    carried when the source's is later. No other source field is kept
    by a merge today, so nothing else is carried. Resend's
    `contact.deleted` for the source once the `resend` step has
    started is the move's own delete and changes nothing, and that
    step sets an existing target contact unsubscribed when the
    source's is. (2026-12-16, from security's third look at the
    rename: a withdrawal at the source was deleted with its record.)
    The farm's command here is `audience remove`, refused at the
    closed source with the busy words (criterion 26). `audience sync`
    in the window skips the source's record and its contact and
    writes nothing for either. A source opted out has the target
    opted out when the job ends, by `drop-record` and the `resend`
    step, not by a later sync, and the next sync finds the record and
    the contact agreeing and changes nothing. (2026-12-16: this did
    not name the sync.)
26. Every writer of a customer record answers at a closed source as
    the rename's criterion 35 lists it, with the target for the new
    address and criterion 18's words for `busy`, its rows of
    2026-12-16 included (`groups set` refused, `removeMember`
    resolved, a typed source joining no group). `syncSquareReference`
    is skipped at a closed source and its entry then dropped: a merge
    keeps the target's member id, the source's goes with its record
    (its `member-id/<id>` entry ends as a tombstone at `drop-record`,
    base property 38, 2026-12-16),
    and today's drain drops a code no record holds. (2026-12-16: the
    rename's row said "resolved", which a merge has no member id
    for.) `mergeCustomer` is
    this job, and the farm's `customers merge` from or into the
    source answers as criterion 18 says. A list that reads every
    record skips the source. (2026-12-16: added, by the same
    enumeration.)
27. One move at a time per address. An address that is a party to a
    live move (the source or the target of a rename, a merge or a
    deletion, from the job's first write until its end mark, parked
    included) cannot become a party to another move, in either role.
    The second move is refused at `start`, before anything is
    written, with the words below naming what is running, and a
    ledger marked `movingFrom` counts as blocked exactly as one
    marked `movingTo` or `closing` does, in `start`'s read and in
    the freeze's compare-and-swap. A deletion is the one second move
    never refused: its `land` step finishes the live move through
    that move's own job, then goes on. The party check is one
    function for all three jobs: the live records keyed on the
    address (`job/rename/`, `job/merge/`, `job/deletion/`), every live
    rename or merge record whose `subject.to` or `subject.into` is
    its hash, then its ledger's marks for a freeze from before the
    base. In the matrix, the row is the address's role in the live
    move and the column its role in the new one:

    | Live \ new  | rename from | rename to | merge from | merge into | delete |
    |-------------|-------------|-----------|------------|------------|--------|
    | rename from | same job    | taken     | busy       | moving     | lands  |
    | rename to   | running     | taken     | running    | running    | lands  |
    | merge from  | running     | taken     | same job   | moving     | lands  |
    | merge into  | running     | taken     | running    | running    | lands  |
    | deleting    | closing     | closing   | closing    | closing    | same   |

    - running: for the farm, "<address> is part of a <rename or
      merge> that is still running. Finish it first: bin/nff jobs
      stuck lists it. Nothing changed." (a draft for James), and for
      a customer's email change today's `change-failed` words, "We
      couldn't change your email address. Continue using your current
      email address, or contact us for additional support."
    - taken: an account stands at the address, so today's words for
      one come first: "<address> already has an account. Nothing
      changed." for the farm, `change-taken` for a customer. Once
      the record is gone at a closed address, the rename's 27 gives
      the same words. A rename into a merge's source gets these words
      in every state of the merge, running, stopped or parked, since
      the source's account stands until `drop-record` (2026-12-16)
    - moving: `LedgerMoving`, "The credit of <address> is moving to
      another address. Finish that move first. Nothing changed.", as
      the rename's criterion 27 and this criterion 18 have it, since
      a source's ledger is moving
    - busy: the rename's busy words, "This rename is busy in another
      run. Nothing changed. Run it again in a minute.", as the
      rename's criterion 27 gives any farm command naming its old
      address
    (2026-12-16: the cells for a merge into a live merge's source
    and a merge from a live rename's old address said "running",
    against criterion 18 and the rename's 27.)
    - closing: `LedgerClosing`, "The credit of <address> is closing
      with its account. Nothing changed.", and `change-failed` for a
      customer
    - same job: the record's own key. The same input carries on, and
      another answers the job's busy or `change-failed` words
    - lands: the deletion's `land` step (Account deletion, step 1),
      which finishes the move and then, by the address's role:
      deleting a rename's old address follows the account to the new
      one, a rename's new address is deleted with what the rename
      brought, a merge's source parks `merged-away` with nothing
      deleted, and a merge's target is deleted with what the merge
      brought (Account deletion, criterion 29, 2026-12-16)
    - same: "Your account is already being deleted." (criterion 8 of
      Account deletion), the farm's rerun being the same job

    Too strong only where waiting costs little: a merge into a target
    that is receiving another merge waits for it (minutes, the farm's
    own commands), and a customer changing the email address of an
    account the farm is merging into is told `change-failed` and
    tries again once it ends.

    The party lock decides who holds an address, by the store and
    never by clocks. Each move's `start`, before any write of its own
    past the job record, takes a party record for each address it
    names, `move-party/<hash>` in the jobs store, with the store's
    `create` (Blobs' `onlyIfNew`), holding the job's path, its
    `createdAt` and its role. Two addresses are taken in the order of
    their hashes, and a move that wins the first and loses the second
    deletes the first and is refused. Exactly one move holds an
    address, whatever two machines' clocks say. A create that loses
    reads the holder: its own record (the same path and `createdAt`)
    carries on, a live holder is refused with the matrix's words, and
    a holder whose record has an end mark, or no record or another
    `createdAt` under that path, has finished, so the lock is taken
    over by a compare-and-swap (`getTagged`, then `swap`). A move's
    last step deletes its locks, and so does `release` when the farm
    drops it, and so does `recall` before it answers `{ end:
    "unstarted" }`, deleting only a lock that holds its own path and
    `createdAt`. No one takes over a live holder's lock, so that
    delete races no one (criterion 31). A lock left by a cut after the
    end is the stale holder above, taken over by the next `start`.
    No sweep deletes one: the store has no conditional delete, so a
    sweep could delete a lock a new `start` had just taken. What a
    cut leaves is one small record per address, holding its hash and
    a job's path, and a deletion takes its address's lock and its
    last step deletes it, so no lock outlives an account's deletion.
    (2026-12-16: an `unstarted` end left its locks, deleted by no
    one.) A deletion that meets a lock held
    by a rename or a merge lands that move through its own job, as
    the matrix's `lands` says, then takes the lock. The rename, the
    merge and the deletion all take it, from lib/move-party.mjs.
    This changes no property of the base: the lock is the jobs' own
    record, written and read in their `start` and last steps. It is a
    new stored key, so its commit carries a `Record-shape:` trailer.
    (2026-12-16, from security's second look at pull request #1081,
    probe `m7`: the tie between two starts was broken by `createdAt`,
    two machines' clocks, and with no source ledger to swap both
    passed, the rename finished whole, and the merge threw at
    `group`.)

    What the lock promises about time: no comparison of two moves'
    clocks decides who holds an address. Whether a holder still runs is
    the base's lease, as for every claim (Holding it): 12 s for
    `request`, 40 s for `jobs`, 2 min for `cli`, each the runtime's
    limit plus 2 s, so the bound is 2 s of skew between instances. A
    holder counts as live while its lease lasts, while it is parked, and
    from the moment its `start` is saved under its claim, with
    `state.party` naming the locks it took, until its end. A saved
    `start` holds whatever its lease says, as a begun step does, and a
    dead one is resumed by the jobs run or ended by its `recall`. Only a
    holder still inside its `start`, its lease lapsed by the taker's
    clock, may be taken over, and the taker first ends that record
    `unstarted` by a swap on the etag it read, then swaps the lock. The
    holder's own save of `start` is a swap under its claim, so it fails,
    and the holder has lost its record and writes nothing more (Losing
    it). Its `start` wrote only the lock, which is now the taker's. No
    world then has both moves past `start`, whatever the clocks say. One
    saved `start` still gives way: a rename into an address whose
    `record` step has not written, with no run on it, to another rename
    into it, as before the lock. Its taker too ends that record by swap
    before it takes the lock, so the rename's `start` changes in one way
    only: it saves `state.party`. (2026-12-16, from the deletion tests'
    author: as built, a holder past `start` but short of its first
    step's `startedAt` (a rename's `record` or a merge's `freeze`, each
    `outside`) counted as begun nothing, so a taker whose clock ran
    ahead by more than the lease, or a `cli` run stalled past 2 min,
    took the lock while the holder went on, and without ledgers to swap
    both moves ran.) The world, at 827b22894, needs two farm commands at
    once. 1. T, a merge of OTHER into INTO, reads ahead
    (lib/admin.mjs:325, `refuseMerge`, running `start` with no record)
    and finds no live move. 2. H, a merge of FROM into INTO, does the
    same. 3. H's `claimJob` writes its record, `claim.until` its clock
    plus 2 min. 4. T's writes its own. 5. H's `start` takes both locks
    (lib/merge-job.mjs:201, `underParty`), passes its `partyOf`
    (merge-job.mjs:183, `self` H, so T, begun nothing, does not count),
    then stalls in `mergePlan` past its lease, or T's clock runs ahead
    of it by more than 2 min. 6. T's `start` meets H's lock on INTO
    (lib/move-party.mjs:132, `takeOne`), reads H's record in `holding`
    (move-party.mjs:121): live, `claimed` (move-party.mjs:116) false by
    T's clock, no `startedAt`, so it swaps the lock, passes its own
    `partyOf` (H has begun nothing) and saves its `start`. 7. H wakes
    and saves its `start`, a swap on its own etag, which T never
    touched, so it succeeds, and H begins `freeze`. With no balance on
    either source, no ledger swap stops either, and both merges write
    INTO at once. A test that starts T after H's record exists never
    reaches it: T's read-ahead in step 1 then counts H's live record,
    with no `self`, and refuses T. The round 4 build closes it as above:
    a holder still inside `start`, its lease lapsed, is ended
    `unstarted` by a swap on its etag before the lock is swapped, logged
    `job.ended` with the key alone, so H's save in step 7 fails and H
    writes nothing more. (2026-12-16, the interleaving asked for by the
    round 4 tests' author.)

    The ledgers are the second line, for a move the lock cannot see,
    such as a freeze from before the base, which took no lock. Of two
    moves on one ledger, exactly one wins at the first ledger write, the
    freeze's compare-and-swap of both ledgers (the deletion's `close`),
    each refusing a ledger marked `movingTo`, `movingFrom` or `closing`:
    of two moves sharing an address only one swaps the shared ledger,
    and the other parks `move-refused` with nothing copied, as criterion
    11 has it. A rename's `record` step needs no more, since no merge
    can name the new address before that record exists and the rename's
    job record, made first, is then found by `start`. (2026-12-16, from
    security's first look at pull request #1081: `start` checked only
    renames from either address, so a merge could start from an address
    a live move was still filling and leave the money at two addresses.)
28. A merge asked again after one from the same source finished:
    - With nothing at the source (no customer record, no ledger, no
      order under it) and the same target, it answers `already` and
      changes nothing. Naming another target, it answers today's "No
      such customer." for the source, as any merge from an address
      with no account does.
    - With a customer record there, made since the first one ended,
      it is a new merge: its record replaces the ended one under a
      new `createdAt`, and it moves what stands there as any merge
      does, its `customer.merged` line under its own `id`.
    - With no customer record but a ledger or an order there, `start`
      refuses with "No such customer.", never `already`.
    The rename's criterion 14 had the last hole and now says the
    same. (2026-12-16, from QA's first look at pull request #1081.
    The same day this said "an account, a ledger or an order" made a
    new merge, against its own refusal, and that the rename had no
    such hole.)
29. A farm write naming a merge's source after the merge has ended,
    while the source has no customer record and no ledger, is refused
    with nothing written. Today `credit grant` at an address with no
    account opens a new ledger there, money no one can see or spend,
    and a merge's source was most likely the target's own person.
    The words for each act, drafts for James:
    - `credit grant`: "<source> was merged into <target> on <date> and
      has no account. Nothing was granted. Run it again with <target>
      to grant to that account, or add --new-address to grant at
      <source>."
    - `giftcards claim --to`: "<source> was merged into <target> on
      <date> and has no account. Card <number> was not claimed, and
      its code still works. Run it again with --to <target> to add it
      to that account, or add --new-address to add it at <source>."
    `--new-address` applies to both: a card given to an address with
    no account yet is a gift its owner may sign up for, and the farm
    may mean it. (2026-12-16, from QA's second look at pull request
    #1081: one sentence said "Nothing was granted" for a claim too.)
    The farm's own terminal shows both addresses whole, the target
    read from its customer record. The check reads
    `merge-log/<hash of the source>/`, the merge's keyed audit records
    (step 14), so it holds for as long as they are kept. It covers
    `credit grant` and the farm's `giftcards claim --to`. Once the
    source has an account or a ledger, a farm write there lands there
    as today, since a new sign-up is its own account (criterion 20).
    A record whose target a deletion has scrubbed names no target, and
    a grant at its source lands as today.
    Lookups that follow a finished merge to its target:
    - a refund of an order whose `creditFrom` names the source
      (criterion 9, `resolveLedger`)
    - a gift card claim begun before the move at an empty source
      ledger (the `credit-moved/` mark, kept 7 days)
    - a gift card whose claim the source made, by its `claimed.email`,
      moved by the merge's `cards` step (criterion 37)
    Nothing else follows, and no customer path reaches the source
    without a new account there. A rename's old address stays free
    once it ends (its criterion 29): the customer chose the new one.
    (2026-12-16, from security's probe `m6`: a grant refused in the
    band and tried again after the end opened a ledger at the source,
    12 rows.)
30. Every alert of a merge, the `source-missing` notice and
    `move-refused` included, names both addresses masked, from the
    plan's `shown`, at every step from `start` to its end. A deletion of
    either party lands the merge first (Account deletion, step 1), and
    the ended record goes with its end mark an hour later, so the masked
    form outlives no deletion by more than that hour. (2026-12-16, from
    the round 3 build: `source-gone` showed `from: null` once the
    source's ledger was gone.)
31. A merge that `recall` ends `unstarted` leaves no
    `move-party/<hash>` lock of its own behind, and a cut there leaves
    at most one per address, which the next `start` on that address
    takes over. (2026-12-16, from the round 3 build.) A source record
    gone before `freeze` has started is this case: nothing is frozen
    or moved, so `recall` ends the merge `unstarted` and the farm gets
    the one `job.merge.source-missing` notice, saying nothing moved.
    `recall` reads "started" as any step's `startedAt`, never only a
    `doneAt`, since a `freeze` begun may have frozen a ledger, and
    from that mark criterion 33 holds instead. (2026-12-16, from the
    round 4 tests: which of 31 and 33 a source gone before `freeze`
    meets.)
32. A merge whose `freeze` has written a ledger (the source frozen
    `movingBy: "merge"`, the target marked `movingFrom`, or an empty
    source's `credit-moved/` mark) cannot be dropped: its only way out
    is forward (base property 37). A `freeze` start mark with nothing
    written is droppable, and a resume there finishes, since both
    customer records still hold the addresses `recall` needs.
    (2026-12-16: this drew the line at `freeze`'s start mark.) Before it
    the merge has written only its own record, `shown` in its state
    included, and its party locks. The `merge-log` record comes later,
    at `log`. `bin/nff jobs drop merge <key>` past that line prints
    "This merge has started moving one account into another, and
    dropping it would leave it half done. Nothing changed. Run bin/nff
    jobs resume merge <key> to finish it." (a draft for James) and
    writes nothing. (2026-12-16, from QA's fourth look: the words said
    both ledgers were frozen, untrue past `drop-ledger`.) A drop that
    passes the line check ends the record by swap first, then reads the
    store again: a write a stale run landed in between is a mark whose
    job is over, and the drop heals it at once (criterion 36) and prints
    what it healed: "A run of this merge that had stopped wrote to
    <address masked> as it was dropped. That change is taken back: <the
    ledger thawed, or the target's mark cleared>. Nothing else changed."
    (a draft for James), logged `credit.mark_healed` with the key, the
    job, the mark and `by: "drop"`, beside the drop's own `job.dropped`.
    A copied ledger is not healed here: the drop is refused past the
    line, so no copy can come after it. A read that fails refuses the
    drop with nothing written, never counting as nothing landed.
    (2026-12-16, from security's fourth look, probes `m11` and the
    `frozeHere` catch.) Before `freeze` a drop is clean: no ledger is
    touched, and the lock it leaves is taken over by the next `start`
    (criterion 27). Putting the work back was weighed and refused: after
    `copy` it means taking copied grants and perks off the target, and
    after `drop-ledger` the source ledger is gone. Going forward is
    always possible, since no step needs the source record (33) and
    every failure past `freeze` is an outside step's, retried. This
    needs the base's property 37. (2026-12-16, from QA's third look at
    pull request #1081.)
33. A merge whose source record vanishes once `freeze` has started
    finishes (before that, criterion 31). (2026-12-16: this said
    "after `start`".) Each
    step works without it:
    - `perks`, `group`, `hosts`: from the plan `start` fixed
    - `clear-perks`: nothing left to clear, done
    - `copy`, `drop-ledger`: the ledgers alone, so the money always
      lands at the target
    - `orders`, `support`, `auth`, `cart`: keyed on the source's hash
    - `log`: from the plan's `shown`
    - `drop-record`: nothing to delete, done
    - `resend`, `square`: only with the whole address from `recall`.
      Without it the outcome is `"not reached: the source address is
      no longer held"`. Nothing then needs doing in either. The
      Resend contact at the source stays as its person left it, and
      a withdrawal there already holds at the target (criterion 25).
      The Square customer at the source keeps its payments, and the
      orders now at the target name it by its Square customer id
      (`square.customerId`), so a refund still finds the payment.
      The farm may merge the two Square customers by that id, which
      the notice lists, but nothing waits on it. (2026-12-16, from
      QA's fourth look: this asked the farm to find them from a
      masked address.)
    The `customer.merged` line carries `sourceMissing: true` and
    `notCarried`, the steps that did nothing for want of the record,
    and the farm gets one `job.merge.source-missing` notice, outside
    the parks, naming the key and both addresses masked: "The account
    at this merge's source was gone before the merge finished. The
    credit, orders and groups moved to the target. Not carried: <list>.
    Nothing more to run." (a draft for James). Criterion 28 holds: the
    source then holds nothing, so a merge asked again answers
    `already` or "No such customer." (2026-12-16, replacing the
    `source-gone` park.)
34. Every farm command that meets a live merge, `customers rename` from
    its source, `customers show` and `customers set` included, gives one
    of the three answers set out above for a rerun that meets a live
    claim, read by the command's own `clock`: the busy words with a time
    only under a live claim, the parked words with no time, or the
    stopped-partway words with no time. A park's own message and its
    guide name the same next command. (2026-12-16, from QA's third look:
    `customers rename` said "still running" of a stopped or parked
    merge, `customers show` read the wall clock, and the `source-gone`
    message said `jobs resume` while its guide said `jobs drop`.)
35. A run whose lease lapsed, waking after the job or the farm moved
    on, writes nothing that undoes or outruns what came after it (base
    property 38). Its base write already fails (Losing it), so what
    is left is the rest of the one step it was in, and each such
    write is fenced:
    - Ledgers. A freeze writes `movingBy` and `movingRun`, the job
      record's `createdAt`, on the source, and `markTarget` writes the
      same two beside `movingFrom` on the target, by a swap whose
      precondition is the source still frozen toward this target with
      this job's `movingRun`. `copy` swaps only while the target holds
      this job's mark, and `drop-ledger` clears only this job's mark
      and ends only a source frozen by it, by a swap to a tombstone
      (base property 38). A writer that finds otherwise stops and
      writes nothing. (Security's `m12`: a stalled
      `markTarget` landed after the rerun's `drop-ledger` and left the
      target `movingFrom` a source that no longer existed.)
    - Copies. Each entry a move copies carries `mergedRun`, the `movingRun` of
      the freeze that copied it, beside `mergedFrom` and `mergedId`: a new field
      on a ledger entry. A copy is this move's only when all three match the
      frozen source, so `copiedOnto` counts, and `copyInto` skips, only this
      move's copies. A copy from an earlier move off the same address is neither
      counted nor skipped. A freeze from before the base has no `movingRun`: its
      copies are stamped with its `movingSince`, and it takes as its own a copy
      with that stamp, or one with no `mergedRun` whose `mergedAt` is not before
      its `movingSince`, which is what the code before the base left. Production
      holds no ledger yet, so only staging can hold such a copy. (2026-12-16,
      security's seventh look at pull request #1081 and the implementer's
      sibling: an earlier finished merge's copy made an over job with nothing
      copied read as copied, and finished where it should heal, and a new
      account's entry with the id of an earlier copy was skipped, then lost when
      the source ended.)
    - Customer records. `perks`, `clear-perks` and `group` change only
      entries named by the plan, by id, and `hosts` only a host that
      still names the source. `drop-record` never deletes the source: it swaps
      it to a tombstone on the etag read before the fence, only while its
      `createdAt` is the one `start` read, so a new account made there since is
      never touched, and ends any cart under the source's hash the same way
      (base property 38). The rename's `record` is a `create`, or a swap
      over a tombstone, and its `drop-record` compares `renamedEtag` and the
      record's birth before its swap to a tombstone. (2026-12-16, security's
      `m14`: this deleted the record after the swap.)
    - Orders, help messages, sign-ins, cart: the lists `freeze` fixed
      in state, since the source is closed from then, never the lists
      read later.
    - The deletion: `close` already swaps with its `createdAt` as
      `closing`. Each scrub touches only what was made before its
      `createdAt`, and `drop-record` and `drop-ledger` end the record
      and the ledger by a swap to a tombstone, as above.
    - Outside services (Resend, Square, mail) cannot be fenced. A step
      reads its own record just before each call and makes no call
      when the record has an end mark or its claim's `run` and `n` are
      no longer its own. That is the observable promise, testable at
      each outside call of each step: a run whose claim was taken or
      whose record was ended before the read sends nothing. A run that
      loses its claim between the read and the call can still send
      one call, so each call is safe to repeat on the service's side:
      Resend's contact create answers an existing contact as done and
      its delete a missing one as done, keyed by the address in the
      audience. Square's customer delete answers a deleted id as done,
      keyed by the customer id. Mail carries an `Idempotency-Key`, the
      job's key and step, which Resend holds for a day and lib/mail.mjs
      keeps in its outbox. A stale call can still reach a person who
      signed up at the source after the job ended only inside that one
      instant, the one exposure the base accepts.
    - The first write of a job to a record it has not yet marked (a
      `freeze`'s write to the source ledger, the rename's `create` of
      the new record) has no mark of its own to check. It is covered
      the same way: the record read just before it, and healing after
      (criterion 36). A stale `freeze` landing after a drop leaves a
      ledger frozen by a job that is over, which its next reader thaws.
    The rename at 8cb03fe81 has the same hole, since it shares
    `freezeLedger`, `copyLedger` and `dropMovedLedger` (security's
    `m12`, 1 of 69 worlds), and its fix rides in this pull request.
    (2026-12-16, from security's fourth look at pull request #1081:
    the base fenced only the job's own record.)
36. A mark whose job is over heals or is told, never left at $0. A
    ledger's `movingTo` or `movingFrom` whose `movingBy` record, at
    the source's hash, has an end mark, is gone, or is live under
    another `createdAt` than `movingRun`, is over. Any reader of the
    ledger (a balance, a spend, a claim, the jobs run) heals it by a
    guarded swap whose precondition is that same mark:
    - a target's `movingFrom` is cleared
    - a source's `movingTo` whose entries the target holds no copy of
      (no entry this move copied, by `mergedFrom` and `mergedRun`,
      criterion 35) is thawed
    - a source's `movingTo` whose entries the target does hold is the
      one case not healed alone, since thawing would leave the money
      at both addresses. The jobs run tells the farm at once with
      `credit.moving_stuck`, from the key alone: "A move into
      <target masked> stopped after its credit was copied. Nothing is
      lost, but both balances show $0. Run bin/nff jobs heal <job>
      <key>, with the key this alert names." `jobs heal` (a draft for
      James) finishes `drop-ledger` from the ledgers alone through
      `finishMove` (criterion 38): it copies any entry not yet at the target,
      ends the source as a tombstone, never deleting it (base property 38),
      clears the target's mark, and logs `credit.healed`. (2026-12-16: this
      deleted the source, and then acted only once every entry was there.)
    Each heal logs `credit.mark_healed` with the key, the job and the
    mark. `stuckMoves` (lib/credit.mjs) reads `movingFrom` as well as
    `movingTo`, and a freeze with no `movingRun`, from before the
    base, is told as today. (2026-12-16, from security's fourth look:
    `stuckMoves` read only `movingTo`, and its guide asked for
    `customers merge`, whose addresses the alert masks.)
37. A merge leaves the source in no live record that is the account's
    own. A `cards` step, after `orders`, moves each gift card's
    `buyer.email` and `claimed.email` that name the source to the
    target, by a swap per card as the rename's does. A card's
    `recipient.email` stays as typed: a merge may join two people of
    one household, and the gift goes to the inbox its buyer chose.
    The same step moves each minimum pass tied to the source
    (`pass.email`, lib/passes.mjs, a `pass/<code>` record, not a card)
    to the target, by a swap per pass: the pass is the account's own,
    and left at the source it would answer `email` to the target's next
    order. The report counts both, `cards` and `passes`. Kept on
    purpose, as the rename's criterion 39 lists. (2026-12-16: "a pass
    moves too" left the record and the report field unsaid. Before
    that, the merge moved no card, and the list of lookups above said
    the `orders` step re-addressed them, which it does not.)
38. `landMove` (lib/account-move.mjs), which a deletion's `land` calls for each
    ledger frozen into or out of its address, never copies or deletes outside
    the guarded paths. `mergeLedger`, its only other path, is removed with its
    unconditional delete. By what `landMove` reads on the frozen source:
    - a live job (`movingBy` names a job whose record stands with no end, its
      `createdAt` equal to `movingRun`): run on through its own job, as now
    - a job that is over (`overAt`: its record gone, ended, or under another
      `createdAt`) with none of the source's entries at the target: healed by
      `healMarks`, which thaws the source, so the money stays where it was and
      nothing is copied
    - a job that is over with any entry at the target: finished from the ledgers
      by `finishMove` (lib/credit.mjs), which `healMove` also calls. It reads
      the source and its etag, copies the entries not yet at the target by the
      target's swap (`copyInto` skips only this move's copies, by
      `mergedFrom`, `mergedId` and `mergedRun`, criterion 35), then
      ends the source as a tombstone on the etag first read, only while it is
      still frozen toward that target with that `movingRun`, and clears the
      target's mark. `healMarks` never thaws a source with any entry copied
      (`copiedOnto`), and a frozen source refuses every other write, so no spend
      comes between the read and the end. `jobs heal` thus completes a partial
      copy too, where it told the farm
    - a freeze from before the base (no `movingBy` or no `movingRun`): no job
      ever held it, and `healMarks` never thaws one (`overAt` answers false
      without both), so it is followed through the same `finishMove`, its check
      being that the source is still frozen toward that target with no
      `movingBy`. An empty one writes the `credit-moved/` mark by `create`, as
      `mergeLedger` did
    Production holds no ledger yet (Records already written: gift cards are
    unreleased there), so no freeze from before the base can stand in
    production. Staging may hold some, and this path covers them.
    Other pre-base paths that copy or delete a ledger or customer record outside
    the guarded ones, each to go:
    - `deleteLedger` (lib/credit.mjs): the pre-base `forgetCustomer`
      (lib/forget.mjs), which the deletion job replaces, and the deletion's
      `drop-ledger` in the deletion tree, which becomes `endLedger` (its
      criterion 30). The staging back office's `creditClear` (lib/e2e.mjs, POST
      /api/staging/e2e only) may keep it
    - `deleteCustomer` (lib/records.mjs): the pre-base `forgetCustomer`, the
      farm's `customers delete` (`removeCustomer`, lib/admin.mjs), and
      `audience remove` of an imported record (lib/news.mjs). The last two read,
      then delete, so a sign-in between them is lost. Each calls `endCustomer`
      with the etag it read, and `deleteCustomer` goes
    (2026-12-16, from security's sixth look at pull request #1081, Move the
    merge onto the job base, `m16`: a source frozen by a merge that was over
    fell through to `mergeLedger`, which copied from its read while `healMarks`
    thawed the source for a spend, then deleted the ledger, and 2000 became 3000
    with the spend's record gone.)

**A merge's window** (criteria 15 to 22, 2026-12-16). The rename's
rule holds: from its first write outside the job until the job ends,
the losing address is closed, and every lookup that names it
resolves to the winning one. A merge differs in three ways. It
closes at `freeze`, its first step, since the target already
exists. The farm runs it and no customer follows a link, so every
session of the source ends, as today's `moveAuth` ends them, and none
is moved. And the two addresses may be two people in one household:
the source's person is signed out and, once the job ends, may sign up
afresh, which is today's merge, until households come. Nothing here
needs new words, and choice I does not apply.

### Checkout

`checkout`, keyed on the submission's idempotency key (a UUID the page
makes), runners `request` and `jobs`. It is a job with steps, so a
checkout cut short finishes by itself, and every answer the customer
gets is the one today's code gives, byte for byte (James, 2026-12-15:
reusing checkout's retry pattern is fine, changing it is not). Whatever
`place` checks before it reserves the order id stays in `orders.mjs`
and answers as now, with no record made: the payment switch,
maintenance, the rate limit, the key, the form, stock, a changed total,
a balance moved since the page priced it, a pass or group code refused,
a closed date. The job begins where `awaitAttempt` stands now.
(2026-12-15: this said checkout was a job without steps, built on
`claimJob`, `saveJob` and `endJob`, that a busy claim answered at once,
that a request meeting `ending` answered as busy, and that only the
abandon, a day on, settled a checkout cut short.)

- **Subject and terms:** subject `{}`. Terms `{ attempt, stage }`, the
  page's attempt number and `pay` (a card, a wallet, Cash App, store
  credit or a family order) or Venmo's `create` or `capture`. Each
  attempt brings its own token and its keys come from the request
  (`attemptKey(key, attempt)`), never from the record, so a fresh
  record for the same attempt sends Square and PayPal what the last one
  sent, and they deduplicate it.
- **`matches`:** always true. A request for any attempt or stage of the
  submission carries on the record, and supersedes one that was kept
  (below).
- **`start`:** the plan, `out` `{ attempt, stage, via, orderId }`, the
  id `reserveOrderId` gave.
- **Steps, by `state.stage`:** `holder`, `ready`, then `pay` (`money`),
  or at `create`, `venmo` (`outside`).
  - `holder`: an order already recorded under the id ends the job,
    `End("already")`, its record handed back. An adopted legacy
    record is deleted, and when its holder is another account's,
    that ledger's holds for the order go back (`releaseHolds`).
    Then `out` `{ holder }`, the signed-in account's `addressHash` or
    null.
  - `ready`: today's work between the lock and the money, in today's
    order. The pass is held (`Refuse("pass-held")`), the cards
    numbered, and the order written to `placing/<key>` in the orders
    store with its attempt and method. Then the balances are spent
    when today's code spends them (not at Venmo's `create`), each hold
    tagged with the record's `createdAt`: `Refuse("closing")`,
    `Refuse("moving")` and `Refuse("changed")`, the last ending a
    Venmo checkout at capture first. Then the method checks today
    makes after the spend: `Refuse` `choose`, `no-paypal-order`,
    `venmo-stage` and `no-card`.
  - `pay`: `payWithSquare`, `payWithCredit` or `finishVenmo`, reading
    the order from `placing/<key>` and the token from the input, and
    `placing/<key>` deleted once the order is recorded (the jobs
    sweep leftovers after `CHECKOUT_TTL`, as for `checkout/`). Run with
    `again`, or with no token (the sweep), it first looks: Square's
    `findPaid` by the order id, or PayPal's status of the attempt's
    `checkout/<key>`. Found, the payment is recorded through
    `recordFound` or `finishVenmo` (`captured` for a completed one),
    and nothing is charged.
  - `venmo`: `startVenmo`, handing back the PayPal order id, or the
    record of an earlier attempt PayPal shows paid.
- **`release`:** each balance hold tagged with the record's
  `createdAt` goes back (`giveBackBalances`), unless the order is
  recorded. It runs on every `Refuse` and `End` before `pay` started,
  as today's `giveBack` does, and leaves the pass held, as today. A
  hold made before the base carries no tag, so `release` never gives
  it back: `holder` gives one on another account's ledger back by
  order id, the next record's `ready` levels and tags one on this
  account's, and `sweepStrandedCredit` gives back any left a day on.
- **Ending after money.** `pay` ends the job itself, with `End` after
  money, and gives back what certainly took no money before it does,
  as today's catch does: `declined` (the holds, and the pass back on
  offer), `checkout` (a `CheckoutError`), `email` (Square refused the
  address), `failed` (below), `unpaid` (the look found nothing and no
  token came), and `superseded`. `collided` gives nothing back, as
  today. The base's rule for `End` after money holds: the keys come
  from the request and the look plans from what Square or PayPal
  hold, never from the record.
- **Any other failure in `pay`,** by where the run stood. `pay` marks,
  in memory, when its payment request leaves (Square's payment, or
  PayPal's capture, or for a covered or family order the order's
  write) and when the answer is in hand with the payment's id. Store
  errors count as the site's own.
  - A processor's final error (a `SquareError` or `PayPalError` not
    retryable, or `retryable: false`): no money moved. The holds go
    back, `End("failed")`, 502 with today's words.
  - A processor's retryable error, its timeouts included: the base's
    transient failure, below, 503 with today's words.
  - The site's own error before the request left: no money moved. The
    holds go back, `End("failed")`, 502 with today's words, as today.
  - The site's own error after the answer came with a payment: the
    money moved. The holds stay, the answer is today's 502, and the
    record is kept, so the page's retry or the sweep records the
    order through the look. A run that cannot record it parks, as
    round 2's R2-3 has it.
  - The site's own error while the request was out or its answer
    unread: the run looks at once. Found, it is recorded and answered
    200 with today's body. Found nothing, or unable to look, the holds
    stay and the record is kept, answered 503 with the words for an
    unreachable processor, so the page's retry resends the same keys
    and Square or PayPal answer with the first request's payment or
    make the one. A look that finds nothing while a request may still
    land proves nothing, so this is the one case whose answer differs
    from today's 502, which gave the holds back.

  The customer's next submission, under a new key, is paid as today
  after a processor's final error or the site's own error before the
  request left, since the holds are back. After the others it meets
  today's 422 for a balance that moved, with fresh totals, until the
  record settles: the page's retry or the sweep records the order
  (the balance spent) or, finding no payment once no request can
  land, gives the holds back. (2026-12-16: `failed`
  was "an error not retryable", which promised the holds back after
  the site's own error even once the money had moved.)
- **Transient:** a retryable error from Square or PayPal is the base's
  transient failure. The record is kept with one try, the holds stay,
  and the claim goes. `tries` is 96, a day of quarter-hour runs, so a
  checkout reaches its day before `tries` parks it.
- **The fence for a takeover.** A takeover's look is trusted only
  because no earlier run's payment request can still land. Each
  payment request leaves only right after `ctx.renew()` (property 33)
  has renewed the run's claim, and only while the lease left exceeds
  the request's cap (`PAYMENT_MS` or `CAPTURE_MS`, 6 s) by 2 s. Less
  left, or a lost claim, and the run sends nothing and stops, as a
  run that lost its claim does. The request lib/square.mjs or
  lib/paypal.mjs sends is aborted at its cap, so it ends at least 6 s
  before the 12 s lease, and `jobs resume`'s 2 minutes, run out, with
  no platform limit needed. A takeover at a later attempt therefore
  looks only after the first run's request has ended, and its new
  keys charge only when the look found nothing. The second click
  waits no longer than now (criterion 11). A longer lease for `pay`
  alone was weighed and left: it would hold that click past its
  budget into `IN_FLIGHT`, and a run stalled longer than any lease
  would still outlive it. (2026-12-16: the section relied on the
  platform's 10 s limit and the 6 s cap, which `jobs resume` on the
  farm's Mac does not have.)
- **Parks:** one of its own, `unrecorded`: Square or PayPal hold a
  payment for the order, found by any look on any attempt or taken by
  this run, and the order's record cannot be written, or the payment
  does not match the order. The customer has paid. It is described
  under "An unrecorded payment" below. (2026-12-16: this said none of
  its own, before round 2 of pull request #1078 added it.) Beside
  it, the base's: a record past `pay` and a day old parks
  `refused-late` (property 29), and the farm is told once. Checkout
  declares `lateRetry` (A retry past `refused-late`, property 32), so
  the customer's own retry of that attempt passes the park and runs
  `pay` again under the same keys, as today's retry would, and the
  farm may also finish it with `jobs resume checkout <key>`. A request
  under a later attempt, or one meeting a park at `tries`, is answered
  with the words for an unreachable processor and changes nothing.
  (2026-12-15: this said no customer's request passed the park, so a
  customer back after a day waited for the farm.) Every park's alert
  names, from checkout's `facts` (property 34): the order id, the
  order's total and the part paid by balance, the Square payment id
  or PayPal capture id when the record or the look knows one, and the
  account's address masked. A record parked `refused-late` or at
  `tries` has its holds given back by `sweepStrandedCredit` a day
  after the checkout began, as today (`unrecorded` keeps them):
  recorded later, the order spends them again, or raises
  `credit.unspent` if the customer spent them meanwhile. Holding
  them longer would show the customer a smaller balance, and 422 for
  a balance that moved, until the farm acted. (2026-12-16: the
  alerts named no order, amount or payment.)
- **`recall`:** the input from `placing/<key>`, or for a Venmo capture
  from `checkout/<key>`, with no token and no session. It gives null
  until the record's last write is `PAGE_GRACE` old (ten minutes), so
  the sweep never races the page's own retries.
- **`abandon`:** after `STRANDED_MS`, a day from `createdAt`, for a
  record `pay` never started (parked at `tries` in `holder` or
  `ready`): the tagged holds back unless the order is recorded. No
  `rerun`, since nobody finishes a checkout by hand.
- **`adopt`:** a legacy `attempt/<key>` record (Records already
  written).

**A request.** `place` runs the job with runner `request`, inside
today's wait: while the result is `busy`, it asks again every 100 ms
by the real timer until `deadline - PAY_BUDGET_MS`, and then answers
503 `{ retryable: true, message: IN_FLIGHT }`, logged `order.in_flight`,
as `awaitAttempt` does now. The input carries the session, the token
and an `answer` callback, in memory only. Each step that decides an
answer hands it through `answer` before it ends or throws, the raw
error included, so the caller's log line, alert, status and body,
sandbox `detail` too, are today's. A result its own run did not answer
(another run's `ending` finished, a kept record superseded) runs the
job again at once, within the same wait.

**A kept record.** A record is kept only when a request was cut short
or failed transiently. The next request of the submission, any attempt
or stage, claims it once its lease has lapsed, 12 s after the last
write, and its next step settles it:

- `holder` or `ready` not done: `End("superseded")`, and `release`
  gives the holds back. A retry from another session gives the first
  account's holds back this way and spends only its own (James's
  decision 4 on #1044, the resumable jobs base).
- `pay` not started: `End("superseded")`, the holds given back first.
- `pay` started: the look. Found, the payment is recorded and
  answered as today's later attempt answers it, by `recordFound`
  against this request's order: 200, or 409 when the amounts differ.
  Not found, the holds go back and `End("superseded")`. A look that
  cannot reach the processor is a transient failure, answered as one.

The request then runs on a fresh record, which is today's request
exactly, its keys the same for the same attempt.

**The sweep.** `resumeStalled` finishes a record no request comes back
for, through `recall`, with runner `jobs`. Its next step runs as above
with no token. Before `pay`, it ends `unpaid` with the holds back. At
`pay`, it looks: a payment found is recorded, and otherwise the holds
go back and it ends `unpaid`. An order it records gets today's late
confirmation from `announceNew` and, for a pickup time the farm has
dropped since, the `pickup.lapsed` alert the Venmo rescue raises. The
page shows nothing new: a customer who comes back is answered from the
record by `orderForSubmission`, as an order already paid is now.
`rescueCheckout` runs a Venmo checkout the customer approved and never
returned to through the same job, runner `jobs`, in place of
`lockAttempt`.

Replaces lib/attempts.mjs (`lockAttempt`, `awaitAttempt`'s lock,
`unlockAttempt`, `ATTEMPT_STALE_MS`), its `attempt/<key>` records,
which held a full address, and `handle`'s `scope.release`.
`sweepAttempts` stays one release for leftovers, and the wait loop
stays, now around `runJob`.

**Where it lives and what it runs on** (2026-12-16, settled for the
build, where the section had left each open):

- **The file:** lib/checkout-job.mjs holds `CHECKOUT` (the
  definition, in `JOBS` in lib/jobs.mjs), its steps, `recall` and
  `adopt`, and the legacy reader's sweep: `sweepAttempts` moves there
  from lib/attempts.mjs, still a step of `runJobs` (`attemptsSwept`),
  and goes with `adopt` one release on. The same step deletes
  `placing/` records older than `CHECKOUT_TTL`.
- **The record:** `job/checkout/<key>` in the jobs store, as for any
  job. `End("already")` and every other ending show on its end mark
  as `end.reason`: `{ status: "ended", reason: "already" }`.
- **Clocks:** a request runs the job on the base's default `clock`,
  real time, and `now` is the request's business clock as today. The
  handler takes no `clock` option, so a test ages a record by moving
  its claim's `until` and its `updatedAt` back.
- **Drivers:** the run's options gain `drivers`, `{ square, paypal,
  fetchImpl }`, held in memory, never written, passed on in
  `ctx.opts` and read by checkout's steps as `ctx.drivers`, each
  defaulting to lib/square.mjs, lib/paypal.mjs and `fetch`. This is
  the one change phase 5 makes to the base's options, since
  `options()` keeps only the names it knows. `place` passes its own,
  `runJobs` passes its `square`, `paypal` and `fetchImpl` to
  `resumeStalled` and `rescueCheckout`, and `jobs resume` passes none,
  so it reaches Square and PayPal as the farm's CLI does, the fakes
  under `SQUARE_ENV` and `PAYPAL_ENV` `fake`. The fake's `findPaid`
  still answers nothing paid, as test/attempts.test.mjs expects, so a
  test that needs the look to find a payment injects its own.

**Venmo's captured read.** Three criteria cases (the Venmo parts of
15, 20 and 31) wait on a recording of PayPal's read of a captured
order (GET `/v2/checkout/orders/{id}`, status `COMPLETED`), which
needs a person to approve a sandbox Venmo payment. The landing does
not wait for them: the path is today's code (`startVenmo`'s and
`rescueCheckout`'s read, then `finishVenmo` with `captured`), moved
into `pay`'s look unchanged. Nothing else covers it: a mutant that
reads `APPROVED` as captured (an order recorded paid with nothing
captured) and one that swallows every PayPal error both pass every
test today. The release waits on the recording, and the change that
adds it turns the three on. (2026-12-16: this said
test/attempts.test.mjs and the approved-order cases covered the
path.)

**What 5.1 adds to the same job** (docs/gift-cards.md, step 5). A card
or Venmo payment beside gift card money:

- `ready` adds `split: { attempt }` to its `out`, before any payment
- `steps(state)` adds `close` (`money`), PayOrder with both payment
  ids, after `pay` when `state.split` is set
- `pay` makes both payments with `autocomplete: false`, and on a
  decline undoes them by key, confirmed by reading the order, before
  it gives the holds back
- the look reads an approved payment on an order still owing as
  unfinished: both approved, `close` runs, and otherwise the undo,
  then `End("unpaid")`.

The sweep then cancels a held gift card payment within `PAGE_GRACE`,
well inside the hour Square holds a card approval, and the abandon
never meets one, since a record past `pay` is never abandoned. 5.1's
criterion 22, written for the abandon, then reads as the sweep's, a
rewording for its tests' author.
Phase 5 leaves `findPaid` as it is: reading every payment of an order,
not its first, is 5.1's.

**Phase 5's criteria.** One test per criterion. Answers compare status
and body byte for byte with today's, and cut tests run through
`everyCut` with the fake processors.

1. The existing order tests (test/orders*.test.mjs, the checkout tests
   of test/giftcards-attempts-extra.test.mjs other than "the attempt
   lock", and the checkout e2e specs) pass with no expectation
   changed.
2. A paid card, wallet, Cash App, covered, family and Venmo order each
   answers 200 with today's body, leaves one record, the balances spent
   once, the stock moved once and the pass used once, and ends the
   job's record `done`.
3. A declined payment answers 402 with today's words for its code,
   leaves the balances whole and the pass on offer, and makes no
   order.
4. A total or balance changed before the claim, a closed date and a
   refused pass answer as today and make no job record.
5. A balance short, closing or moving at the spend answers 422 with
   today's words and, when short, fresh totals, and leaves the ledger
   whole and a Venmo checkout at capture ended.
6. "Choose how to pay.", "Missing the PayPal order.", "The Venmo
   payment didn't come through. Start it again." and "Enter your card
   details." each answer 422 and leave the ledger whole.
7. A processor that cannot be reached answers 503 with today's words,
   keeps the holds, raises `order.create_failed` once, and keeps the
   record with one try. A processor's final error answers 502 with
   the holds back and ends the record `failed`. (2026-12-16: the
   second sentence said any failure not retryable, which 37 to 39
   now divide.)
8. A request while another holds the claim waits, and is served once
   the other ends within its budget, or answers 503 with `IN_FLIGHT`
   and writes nothing.
9. A submission already recorded answers 200 with its record and
   charges nothing, whether it is found before the claim or by
   `holder`.
10. Venmo's `create` answers 200 with the order id and PayPal order id,
    spends nothing, and ends its record `done`. Its capture runs on a
    fresh record.
11. A request 20 s after a crashed attempt's last write is served
    without waiting out its budget (A10).
12. `state.holder` is `addressHash` of the account, written before any
    balance is held, and no record or log line holds an address (A9).
13. A retry under the key from another session, or none, gives the
    first account's holds back and spends only its own (A8).
14. A later attempt meeting a kept record whose payment Square holds
    records it and answers 200, or 409 with today's words when the
    amounts differ, and charges nothing.
15. Cut once at every write of a card, a covered and a Venmo capture
    checkout, the page's retry under the same key and attempt answers
    as an uncut run does.
16. Cut at one write, cut again on the retry at every later write,
    then run a third time, each case ends as an uncut run does.
17. A run that loses its claim to a takeover stops at its next write,
    gives nothing back and charges nothing, and the run that took over
    finishes it.
18. A card checkout cut after Square took the payment, with no retry,
    is recorded by the sweep once `PAGE_GRACE` has passed, its
    confirmation sent by the jobs, and `pickup.lapsed` raised when its
    time was dropped.
19. A checkout cut before any payment, with no retry, has its holds
    given back by the sweep and its record ended `unpaid`, with no
    order.
20. A Venmo capture cut after PayPal captured is recorded by the sweep,
    and an approved checkout the customer never returned to is
    captured and recorded through the job.
21. The sweep leaves a record alone until its last write is
    `PAGE_GRACE` old.
22. Never charged twice: in every cut test the fake processors hold at
    most one completed payment per order id and one capture per PayPal
    order.
23. Never a paid order unrecorded: in every cut test, once the retry or
    the sweep has run, each payment the fakes hold has its record.
24. Never a balance spent without an order: in every cut test, once
    the answer, the retry or the sweep has settled it, an order id
    with no record holds nothing on any ledger.
25. A record past `pay` and a day old is not abandoned: it parks
    `refused-late`, and the farm is told once. Its holds go back by
    `sweepStrandedCredit` a day after the checkout began, as today,
    and an order recorded later spends them again. (2026-12-16: this
    said the park kept its holds.)
26. A record parked at `tries` before `pay` has its holds given back a
    day after `createdAt`, and none of a recorded order's.
27. A request under a later attempt meeting a record parked
    `refused-late`, and any request meeting one parked at `tries`,
    answers 503 with the words for an unreachable processor and
    changes nothing.
28. A busy `attempt/<key>` under 12 s old is waited for. One older, or
    not busy, is adopted: `state.holder` is the hash of its `from`,
    `holder` deletes it, and the order is placed as any retry is.
29. A hold made before the base, with no `createdAt` tag, is given back
    to another account's retry by `holder`, levelled and tagged by the
    next record's `ready`, and otherwise given back by
    `sweepStrandedCredit` a day on.
30. No code writes an `attempt/` record, and `sweepAttempts` deletes
    only those left from before phase 5.
31. The customer's retry of the same attempt and stage of a checkout
    parked `refused-late` passes the park and runs `pay` again under
    the same keys: a payment Square or PayPal holds is recorded and
    answered 200 with today's body, and with none it answers as a
    fresh run of that attempt does, charging once.
32. After that retry the record holds no `parked`, `tries` 0, its
    `errors` and `latePassed`. The farm's `job.checkout.refused-late`
    alert was raised once and is not raised again, and once the run
    ends, `jobs stuck` no longer lists the record.
33. The retry cut at every write, then retried again, ends as an uncut
    retry does: one charge, one record, the balances spent once. A
    retry taken over stops at its next write and charges nothing.
34. A retry that passed the park and then failed transiently is
    retried by the next request or finished by the sweep through
    `recall`, and the sweep never parks it `refused-late` again.
35. Two sessions retrying the same parked attempt at once: one passes
    the park and runs, the other waits and is answered 200 from the
    record, or 503 with `IN_FLIGHT`, and the processor holds one
    payment.
36. The sweep changes nothing on a record parked `refused-late`, and
    `jobs resume checkout <key>` passes it for the farm as it does any
    park.
37. The site's own error in `pay` before the payment request left
    answers 502 with today's words, gives the holds back, ends the
    record `failed`, and the customer's next submission under a new
    key is paid as today.
38. The site's own error after Square or PayPal answered with a
    payment answers 502 with today's words, keeps the holds and the
    record, and the page's retry or the sweep records the order once,
    with no second charge. A new key's submission meanwhile answers
    422 for a balance that moved, with fresh totals.
39. The site's own error while the payment request was out, or its
    answer unread, is followed by a look in the same run: a payment
    found is recorded and answered 200 with today's body, and none
    found, or no look possible, answers 503 with the words for an
    unreachable processor, keeps the holds, and the page's retry under
    the same keys charges once.
40. A takeover at a later attempt while the first run's payment
    request is out, its run stalled inside the request or before it,
    never charges twice: the request ends before the first run's
    lease does, a first run with less than its request's cap and 2 s
    of lease left, or without its claim, sends nothing, and the
    takeover's look records any payment the first request made. The
    same holds for `jobs resume`.
41. Every checkout park's alert (`refused-late`, `tries`, and R2-3's)
    names the order id, the order's total and its balance part, the
    Square payment id or PayPal capture id when one is known, and the
    account's address masked, and holds no full address.
42. A payment any look finds, on any attempt, is money that has
    moved: no failure after it gives the holds back or ends the job
    `failed`. A run of the jobs or the farm that cannot record it
    parks `unrecorded`, and a customer's request that cannot answers
    criterion 38's 502 with today's words and keeps the record for
    the next run.
43. Any run of the submission's key meets an `unrecorded` park the
    same way: the customer's retry under any attempt, with a session
    or none, each jobs run, and `jobs resume checkout <key>` all pass
    it and try the record again with the payment the park names,
    charging nothing. Recorded, a request is answered 200 with the
    record, as an order already paid is, and the job ends `done`.
    Failing again, a request answers 502 with today's words and a
    run of the jobs or the farm parks it again, with no second alert.
    A new key's submission meanwhile answers 422 for a balance that
    moved, with fresh totals. No second alert holds for every alert a
    pass can raise, `payment.unreconciled` included: one per park per
    cause, however many runs pass it. A cause is the alert's kind and
    the payment or capture id it names, so only a different payment
    found for the order alerts again, once. (2026-12-16: each jobs
    run's pass sent `payment.unreconciled` again.)
44. The `job.checkout.unrecorded` alert says the customer has paid
    and names the order id, the Square payment id or PayPal capture
    id, its amount, and the account's address masked. Its guide's
    commands are `bin/nff jobs stuck`, `bin/nff jobs resume checkout
    <key>` and `bin/nff jobs drop checkout <key>`, and nothing else
    is needed. `jobs drop` asks for the key typed back, as it does on
    every context, and for a checkout parked `unrecorded` prints,
    before it asks: "This checkout holds the customer's payment
    <id> of $<amount>. Dropping it leaves that payment taken with no
    order until you refund it in Square or PayPal, and the held store
    credit and gift card money go back to the account on the next
    jobs run." Once dropped, in place of "Nothing it did was undone.":
    "Dropped the checkout job <key>. The payment <id> of $<amount>
    stays taken until you refund it in Square or PayPal. The held
    balance goes back to the account on the next jobs run." (A draft
    for James, 2026-12-16.)
45. While a record is parked `unrecorded`, its holds stay for as long
    as it is parked, and `sweepStrandedCredit` never gives them back.
    They are spent by the order once it is recorded, or go back by
    the next jobs run after the farm drops the job.

**An unrecorded payment** (2026-12-16, from rounds 2 and 3 of pull
request #1078). One rule meets the park, whoever comes (criterion
43): the run passes it and records the order with the payment the
park's detail names, read from Square or PayPal by its id. It never
charges, whatever token the request brings, since the money is
already in. A request needs no session for this: a recorded order is
answered to any request that brings its key, and the record is
written from the placing copy, not from the request. `place`,
meeting a record parked `unrecorded`, runs the job with `resume`,
as the farm's rerun does, and each jobs run passes every such park
once, from the same step that lists them for the stranded-credit
sweep (`heldForPayment`). A second failure parks again and is not
told again. (Security saw 503 for a request with the key and no
session, with nothing changed: that is overturned, and the request
tries the record.)

The holds stay while the park stands (criterion 45). The sweep knows
by `heldForPayment`: the order ids of checkout records parked
`unrecorded` and not ended, whose holds `sweepStrandedCredit` skips.
Its one-day rule still applies to every other hold, `refused-late`'s
included, since there no payment is known.

The guide: "Square or PayPal took the customer's payment for an
order the site could not record. The customer has paid, and the
account's store credit and gift card money stay held for the order.
The site tries again every quarter hour. Record the order, or refund
the payment. 1. Run `bin/nff jobs stuck`: it lists the checkout by
key. 2. Find the payment this alert names in
Square, or in PayPal for Venmo, and check its amount against the
order. 3. If it matches, run `bin/nff jobs resume checkout <key>` to
record it now. 4. If it does not match, refund it in Square or
PayPal, then run `bin/nff jobs drop checkout <key>`. The held money
goes back with the next jobs run, and the customer can order again."

The lock tests of test/giftcards-attempts-extra.test.mjs ("the attempt
lock") call lib/attempts.mjs, which goes. Criteria 8, 11 and 28 take
their place, and retiring them is the tests' author's.

**Left for 5.1 to 5.4.** 5.1: the split payment, `close`, the undo,
and `findPaid` reading every payment. 5.2: refunds of a split order,
on the refund job. 5.3: the switch, on the page alone. 5.4: the card
sale's line in Square. None of them changes `holder`, the claim, the
wait or an answer above.

### Account deletion and its gift cards

`deletion`, keyed on `addressHash(email)`, from the account page
(runner `request`), `customers forget --apply` (`cli`) and the jobs.
It is `JOBS`' entry named `deletion`, beside `giftcard-send`, and its
input is `{ email, by }`. `forgetCustomer` stays the one way in: it
takes `runner` (`request` by default, `cli` from the command) and
`resume` (the command's `--resume`), and passes on the `mail` it is
given, so the account endpoint's `mail` reaches the job's `ctx.mail`.
(2026-12-16: these four seams were left to the build.)
`recall` reads the address off the customer record, then off the
closed ledger, which is the last record removed, as now. `rerun` is
`bin/nff customers forget <email> --apply`. The run hands back the
report (the cards, the amount) for the CLI and the account page.
(2026-12-16: redrawn against `forgetCustomer` as it stands. This had
`land` run move jobs that did not exist yet, left the customer's
answers unsaid, and left a failure in the cards or the email holding
the ledger closed until the jobs dropped it.)

- **Terms:** `{ by }`, `customer` from the account page and `farm`
  from the CLI and the legacy finder. The dry run stays outside the
  job.
- **`start`:** today's waits, read only, with today's words (`WAIT`:
  an open order, a return, a Venmo payment). With gift card money to
  put on new cards and neither `GIFT_CARD_CODE_SECRET` nor
  `MAINTENANCE_SECRET` set, it parks (`no-secret`) before anything
  is written.
- **Steps:**
  1. `land`: each move into or out of the address finished through
     its own `rename` or `merge` job (phases 3 and 4), recalled from
     the frozen ledger's `movingBy` and run with `ctx.opts`. A move
     that is `busy` fails this step, which resumes. A freeze with no
     `movingBy`, from before the base, is followed through
     `finishMove`. Every ledger `land` meets, in `landSaved` and
     `landAway` alike, goes through `landMove` as the merge's
     criterion 38 has it, and never through `mergeLedger`, which is
     removed. (2026-12-16: the freeze from before the base landed
     through `mergeLedger`, which security's `m16` showed could copy
     money a spend had taken.) A live move is found by
     lib/move-party.mjs
     (`liveMoves`), not by a frozen ledger alone, so one past its
     `start` but not yet at `freeze` is found too. A move holds its
     place once its `start` has passed, frozen yet or not, and `land`
     runs it to its end through its own job with `ctx.opts.landing`
     naming this deletion. No step of a move so run, and no rerun of
     it while this deletion is live, refuses it `closing` for this
     deletion: its party checks and `closedBy` pass over the deletion
     that lands it. A move whose `start` has not passed holds no
     place: `land` leaves it, and its own `start` refuses it `closing`
     (criterion 23). With the merge's party lock (its criterion 27),
     holding a place is holding `move-party/<hash>`: a deletion whose
     `start` meets a move's lock lands that move, then takes the lock,
     and a move whose `start` meets the deletion's lock is refused.
     (2026-12-16: `land` found moves by `movingBy` alone, and a merge
     past `start` but short of `freeze` was refused `closing` and
     never landed.) It is first, before anything outward or
     destructive, because a landed move changes what the address
     holds: a rename's old address or a merge's source gives its
     orders, ledger, groups and contact to the account the customer
     goes on using, and a merge's target or a rename's new address
     takes them in. It then checks the secret again: gift card money
     at the address now, with neither secret set, parks `no-secret`
     before anything of the deletion's own is written.
     A live move whose `recall` answers `{ end }` (a merge whose
     source delete landed with its answer lost) is ended by `land`
     through the base, as the jobs run would end it, and that end
     frees the move's lock (the merge's criterion 31). `land` is done
     only when no move at the address is live, by step or by recall,
     and the deletion holds `move-party/<hash>`. Until then it fails
     and resumes, and no later step runs. (2026-12-16: a move ended
     only by its recall was skipped and kept its lock, and `land` went
     on without the deletion's.)
     A move record whose `start` never saved, its run dead (no live
     claim by the deletion's clock, no park), holds no place and is
     not landed: nothing of it exists but its record and its locks.
     `land` ends it `unstarted` by a swap on its etag, as criterion 27
     of the merge's takes over such a holder, logged `job.ended` with
     the key alone, and takes its locks. One whose `start` is still
     live is left to refuse itself: its own `partyOf` meets this
     deletion and answers `closing`. A move whose `start` saved is
     landed, frozen yet or not (criterion 5's merge not yet frozen is
     one). (2026-12-16: as built, `land` landed a dead move that had
     never saved its `start`, against "holds no place" above.)
     When the move `land` finishes took the account away (criterion
     29), `land` answers that case before any later step runs.
  2. `square-profiles` (outside): the Square customers named by the
     orders at the address after `land` are deleted, one already gone
     counting as done. It stays before every write of the deletion's
     own, so with Square unreachable nothing of the account is
     deleted yet (criterion 6), as `forgetCustomer` has it today. The
     only write before it is the landed move, which is the other
     job's and was going to finish anyway.
  (2026-12-16: `square-profiles` came first and read the orders
  before `land`, so a deletion naming a rename's old address or a
  merge's source deleted the Square profiles of orders that `land`
  then moved to the account the customer keeps.)

  `start` fixes only what no move can change: the address, `by`, and
  its waits and secret check as a first answer with nothing written.
  Every list a step acts on is read after `land`, by that step: the
  orders and their Square profiles, the grants owed, the ledger and
  its cards, the open orders, returns and Venmo payments (`recheck`
  reads them again, so an open order a merge brought in drops the
  deletion), the hosted groups and round records (`groups` fixes
  `state.hosted` then), the member id, the messages, sign-ins and
  passes, the group and merge logs, the cards to scrub and the
  Resend contact. The final email goes to the address the input
  names. No step reads a list `start` read. (2026-12-16: this was
  unsaid.)
  3. `owed`: grants owed to the account made (`finishOwedFor`).
  4. `close`: the ledger closed by compare-and-swap with `closing`
     set to the record's `createdAt`, which is the tag `release`
     reads and the time the cards' keys are made from (`keyOf`). A
     ledger already closed under another `closing` is a close from
     before the base: it stays closed, its own `closing` kept for the
     keys, and `release` never reopens it.
  5. `settle`: claims settled against it (`settleClosed`). An
     unrecorded order's hold refuses (`order`), and `release` reopens
     the ledger.
  6. `seed`: the ledger's `codeSeed`, made once.
  7. `numbers` (money): the cards' numbers held and put on the ledger
     (`reissued`).
  8. `cards` (money): each card made or found by its key. A card whose
     code no longer matches its hash is left as it is and set right
     only by `email`.
  9. `recheck`, run only while `email` has not started: an open order,
     return or Venmo payment found now sets `state.outcome` to `drop`,
     logged `credit.closed_refused` with `wait`, as now.
  10. `email` (outside): the codes, from the seed and the secret, in
      one email (`sendBalance`). A code that no longer matches its
      card parks the job (`secret-changed`) when the email may have
      gone (`again`), and is set again when it cannot have. Run past
      that park (`ctx.passed`), it sends the same codes when every
      code matches again (the secret set back). Otherwise it stops
      each card's old code and makes a new one (`reissueCode`, as
      `giftcards resend` does for one card), then sends the new codes
      in the one email. With no cards, it sends the confirming email
      below, or nothing. (2026-12-16: a passed park with codes still
      mismatched marked itself done with nothing sent, leaving the
      farm to send new codes by hand.)
  11. `orders`, `messages`, `auth`, `passes`, `group-logs`: the scrubs
      of `forgetCustomer`, in its order. `group-logs` scrubs the
      merge's audit records (`merge-log/<key>/<createdAt>`) as it does
      the group logs: `namingKeys` lists the `merge-log/` prefix too
      and finds a record by its `refs`, not its key, so it finds one
      whether the deleted account was the merge's target or a source
      made again since. `scrubbed` blanks the masked address and drops
      its ref, and the record keeps the act, its date, its counts and
      the other party, marked `forgotten`. Its key keeps the source's
      hash, as a job record's key does. (2026-12-16: added with the
      merge's keyed audit line.) Then `groups` (criterion 28):
      the address taken off every group record and round, and off the
      jobs' Square reference queue and the empty-ledger move marks.
      It runs before `drop-ledger`, so a rerun still recalls the
      address from the closed ledger and finds what is left by it.
      (2026-12-16: added.)
  12. `card-scrub`: `scrubFor`. A card the account bought that is not
      yet sent is made anonymous at once (`anonymous: true`, the buyer
      gone), so its email names "an anonymous gifter" where today's
      `forDeleted` leaves the byline empty. It keeps its message and
      its day, and the send job clears the message when it sends
      (phase 2). A card sent to the address is scrubbed now.
  13. `resend` (outside), `drop-record`, `closed-mark`, `drop-ledger`.

  With `outcome` `drop`, steps 11 to 13 give way to `kept-email`
  (outside, `sendKept`) and `reopen` (`dropClosing`). The steps are a
  function of `state`, so the branch is part of the record.
- **The money steps:** `numbers` and `cards`. A record past them is
  never given back by `release`. The job has no `abandon`, so the
  sweep never gives a deletion up, before its money or after: it
  resumes it or the record parks. (2026-12-16: this cited property
  29, which binds only a job with `abandon`, and an abandon would
  drop a deletion James's final message promises to finish.)
- **`release`:** on a `Refuse` or `End` before `numbers`, the ledger
  reopened when its `closing` is this record's `createdAt`.
- **Parks,** each with its own guide entry that says what happened,
  why, and the numbered steps to fix it:
  - `merged-away`: criterion 29 gives its guide (2026-12-16).
  - `no-secret`: "Neither GIFT_CARD_CODE_SECRET nor MAINTENANCE_SECRET
    is set, so the site cannot make the new gift cards this deletion
    needs. 1. Set GIFT_CARD_CODE_SECRET as docs/secrets.md says. 2.
    Run `bin/nff jobs resume deletion <key>`, with the key this alert
    names." (2026-12-16: step 2 was `customers forget <email>`, whose
    address the alert masks.)
  - `secret-changed`: "The code secret changed after this deletion
    may have emailed its codes, so the site stopped rather than
    replace them. The cards are good. 1. Run `bin/nff jobs stuck`: it
    lists this deletion under `deletion` by key. 2. If
    GIFT_CARD_CODE_SECRET changed by mistake, set it back in Netlify
    and wait for the redeploy. 3. Run `bin/nff jobs resume deletion
    <key>`. With the secret set back, the email goes again with the
    same codes. Otherwise the deletion stops each card's old code,
    makes a new one and emails the new codes once." No command on
    `next` does this card by card: `giftcards void` stops the whole
    card, and `giftcards resend` needs `--to`, since a card made for a
    deletion holds no address and the alert names none. So the phase
    builds it into the passed `email` step, and the build checks each
    command against `bin/nff` as it stands, as the send job's guide
    does. (2026-12-16: this told the farm to void each card with
    `giftcards void`, which stops the card, and to resend it.)
- **What the customer sees** (James, 2026-12-15):
  - a wait: today's 409 and words
  - done: today's 200
  - a deletion the job holds unfinished, by a park or a failure,
    where today's words were "try again in a few minutes" for Square
    and the gift cards: 409 with the final message, exactly as
    written and never edited: "There was a problem deleting your
    account. The NFF team has been notified, and your request will be
    handled as soon as possible. You'll receive one final email from
    us confirming that your account has been deleted. If you have
    questions in the meantime, get in touch." The jobs then finish
    it, or the farm hears from its park.
  - a second request while the job runs, or while it is parked: 409,
    "Your account is already being deleted."
- **`adopt`:** a closed ledger with no deletion record (Records
  already written).
- **Removes:** `forgetCustomer`'s early returns and its ordering as
  the resume driver, `finishDeletions`, `finishOne`, `REFUSALS`, the
  entry of `dropDeletion` (its body becomes the drop steps),
  `reopenLedger` in `closed`, `GIFT_CARD_DOWN` and `SQUARE_DOWN`'s
  "try again", and `reissueCode`'s silent swap of a mismatched code in
  `cardsFor`. docs/secrets.md drops "Nothing else reads it", which the
  send job made stale.

One email goes in every ordering because the customer's retry and the
jobs share one key: whichever claims first finishes or drops the
deletion, and the other steps back.

**Who gets a confirming email.** James's final message promises one
only to the customer who reads it, the customer whose deletion did
not finish on the first try. So:

- every deletion with gift card money sends its codes in one email,
  which says the account was deleted, whoever began it and whichever
  run finishes it
- a customer's deletion with no gift card money, finished by any run
  after the first (the customer's own retry, the jobs, or the farm's
  `--resume`), sends one confirming email, worded by choice H (Open
  choices)
- a customer's deletion finished by its first run sends none: the
  page says it is done, as today
- a deletion the farm began, with no gift card money, sends none, as
  today

(2026-12-16: this rule was only in the `email` step.)

**Phase 6's criteria.**

1. The existing deletion tests (test/forget.test.mjs, the deletion
   tests of test/giftcards-cards.test.mjs and -extra.test.mjs) pass,
   with the answers for a Square or gift card failure changed to the
   final message by their tests' author.
2. Each wait answers 409 with today's words and writes nothing.
3. A deletion with no gift card money deletes every record naming
   the address and answers 200.
4. A deletion with gift card money sends one email with each code,
   the codes working, and the ledger, record and marks gone.
5. With neither secret set, a deletion that must make cards parks
   `no-secret` with nothing of its own written, raises one alert with
   the guide, and answers with the final message, with no "try
   again". The money `land` brings in counts: a move it finished
   stands, and the park comes before `square-profiles`. (2026-12-16:
   this said "nothing written", from before `land` came first.) The
   park comes where the need first shows. `start` counts the gift
   card money it can see: the address's own ledger, unless a live
   move is taking it away (a rename's old address, a merge's source),
   and every ledger a live move is bringing in, frozen with
   `movingTo` the address, which the party check finds. Money it
   sees parks at `start`, with nothing written. `land` checks again
   against the ledger as it stands after the move and parks there
   for money only the move showed. Both parks are `no-secret` with
   the same alert, and the test derives from its world which one
   comes, rather than accepting both. (2026-12-16, asked by the
   tests' author: this did not say what `start` counts.)
6. Square unreachable at `square-profiles` answers with the final
   message, and the jobs finish the deletion once Square answers.
7. A deletion cut at every write and run again, by the customer, the
   farm or the jobs, ends as an uncut one does: one email, the same
   codes, every record gone.
8. A second request while the job runs or is parked answers 409, "Your
   account is already being deleted.", and changes nothing.
9. The jobs dropping a deletion while the customer asks again send
   one email, the deletion's or the kept account's, never both, in
   every ordering.
10. A code secret changed after `email` may have gone parks
    `secret-changed` with one alert carrying the guide, the emailed
    code left working, and no second email.
11. A `secret-changed` park passed with the secret set back sends the
    same codes once more, and passed with the secret still changed
    stops each old code and sends one email with the new codes.
    (2026-12-16: the second half said a park passed after the farm
    sent new codes finishes with no email.)
12a. A code secret changed before `email` started sets the codes from
    the new secret, and the one email carries those.
12b. A refusal after `close` and before `numbers` (an unrecorded
    order's hold) reopens the ledger this record closed and leaves
    the account as it was.
13. A ledger closed before the base is never reopened by `release`,
    and its cards keep the keys its own `closing` made.
14. A deletion past `cards` is never given up: one failing at every
    try parks `tries`, the farm is told once, and its cards keep the
    money with the ledger closed, however old the record grows.
    (2026-12-16: this said a day-old one parks `refused-late`, which
    takes an `abandon` the job does not have.)
15. An open order found by `recheck` takes the drop branch: one kept
    email, the ledger reopened, the cards left working.
16. A card the account bought, not yet sent, has no buyer at once,
    goes on its day from "an anonymous gifter", and keeps its message
    until the send job sends it, then has none.
17. A card sent to the address is scrubbed by the deletion.
18. A move frozen into or out of the address is landed through its
    own job before the close.
19. A closed ledger with no deletion record is adopted and finished by
    the jobs, `email` treated as started when any of its cards exists.
20. No record, log line or alert of the job holds an address or a
    code.
21. A customer's deletion with no gift card money, finished by a run
    after the first, sends one confirming email, and one finished by
    its first run, or begun by the farm, sends none.

22. The address is closed from the moment `start`'s waits pass until the
    job ends: a live deletion record keyed on it whose `start` has
    passed, `land` running included, or parked `no-secret` by `start`
    after its waits. Before that it is open and the account whole. A run
    carrying `landing` for this deletion passes over it: `land` runs
    each move inside an async context naming the deletion's path (Node's
    `AsyncLocalStorage`, built in), and `closedBy` reads it, so every
    writer deep in the move's code passes over this deletion and no call
    threads `skip` by hand. Every other way in meets the closed address
    while `land` runs: a checkout or a claim gets criterion 23's words,
    a farm grant `LedgerClosing`, and a new move is refused `closing` at
    its `start`. (2026-12-16: the address closed only once a step wrote
    its start mark, and `land` writes none, so while it ran a checkout,
    a claim or a grant was held off only by a ledger the move had
    frozen, and a new move only by the landed move's lock, with a gap
    between that lock's release and the deletion's.) The drop branch's
    end opens it with the account kept, a parked record keeps it closed,
    and once the job ends otherwise the address is free. A `no-secret`
    park closes it although nothing is deleted yet, since the customer
    has asked and been told the account is going. Until the farm resumes
    it, the account takes no order, sign-in or change, the customer can
    still write to the farm (a help message, below), and a second
    request gets "Your account is already being deleted." Resumed,
    `start` reads its waits again, and one found then ends the job with
    the account kept. (2026-12-16: this closed the address only once a
    step had started, leaving a `no-secret` park open.)
23. While the address is closed, nothing new is made there, and each
    way in is answered in today's words:
    - a second deletion request, the one request a session at the
      address is still read for (a second tab, a repeat press): "Your
      account is already being deleted." (James's line), and only
      there
    - a session at the address: answered as signed out, as the
      `auth` scrub leaves it at the end
    - a sign-in link asked for it: today's answer to any link
      request, and nothing sent
    - an earlier link to it, a buying group join link included: "That
      sign-in link expired. Ask for a new one below." while it
      exists, and "That sign-in link was already used or isn't
      valid. Ask for a new one below." once the `auth` scrub has
      deleted it, as the rename's 24
    - a checkout from a session signed in as the address, which only
      a request already in flight can be: "Your account is being
      deleted, so we couldn't take this order. Nothing was charged."
      (`CLOSING` in lib/balance-spend.mjs, a draft)
    - a checkout naming the address with no session for it, a guest
      order or another account's session typing it: an answer that
      says nothing of an account, today's 503 for an order it cannot
      take just now (orders.mjs, when no order id can be reserved),
      `{ retryable: true, message: "We couldn't reach our payment
      system. Nothing was charged. Please try again in a moment." }`,
      with nothing charged, nothing recorded and no customer record
      made. Once the job ends the same checkout is taken as any is.
      (2026-12-16: this gave every checkout `CLOSING`, which told
      whoever typed the address that its account was being deleted.)
    - the farm's `giftcards claim` to it, or any farm `customers`
      command naming it but `show` and the deletion's own rerun: "The
      credit of <address> is closing with its account. Nothing
      changed." (`LedgerClosing`)
    - a Farm News signup with it: today's answer to the form, with
      nothing written and nothing sent
    - a rename or a merge naming it, from or into: refused at that
      job's `start` with `LedgerClosing` (the merge's criterion 27).
      A deletion of an address already in a live move is never
      refused: `land` finishes that move first (2026-12-16)
    - an unsubscribe, by the list email's link, its one-click header
      or Resend's webhook: written to the customer record as today.
      The deletion deletes that record and the Resend contact, and
      the drop branch keeps the record the withdrawal landed on, so
      none is lost and no carry-over is needed. Resend's
      `contact.deleted` from the deletion's own `resend` step finds
      the record gone or about to go, and changes nothing that stays
    - `groups set <key> host=` naming it: "The credit of <address>
      is closing with its account. Nothing changed." (`LedgerClosing`),
      with nothing written, so no host is set to an address the
      deletion is about to clear (2026-12-16, from security's fourth
      look at the rename)
    - `removeMember`, from the host's page or `groups remove`: today's
      answer, run on the record while it stands, which the deletion
      then deletes
    - the jobs' audience sync, the quiet-account notice and `members
      mint`: they skip the address until the job ends, so none makes
      its Resend contact again or emails it (2026-12-16, from
      security's third look at the rename)
    - an invite link the farm made (lib/invites.mjs) or a buying
      group's join link, followed with the address typed in: today's
      200 `{ ok: true }` to POST /api/invite/request or
      /api/join/request, with nothing sent and the invite left unused
      (2026-12-16: this said "a host's invite", which no request
      makes: a host shares the join link, and the person who follows
      it types the address)

    A request that proves nothing about owning the address learns
    nothing about the account: every other answer in this list is one
    today's site gives the same request.
    A help message from the address, and a gift card someone else
    buys for it, are not an account: each is kept as any new one is,
    the card sent to that inbox on its day, its address the buyer's
    to keep with the order, as today.
    Each check of criteria 22 and 23 is one `closedBy` call
    (lib/closed-address.mjs), which reads `job/deletion/<hash>`,
    `job/rename/<hash>` and `job/merge/<hash>` together (`Promise.all`), so a
    check costs one round trip, where it cost three in turn. No check is dropped
    or cached: a deletion can start between two steps of one request, and a
    cached answer would let the later write land at a closed address. The count
    is accepted. The test holds a flow's reads at its count with the rename
    and the merge alone (`c46ce370c`), plus one read per `closedBy` call made
    there, plus three per call the deletion adds: a card checkout 58 + 6 + 3
    = 67, a gift card checkout 66 + 6 + 6 = 78, a card send 130 + 2 = 132.
    For an issue: one record per hash naming the job
    that closes it, written at each job's `start` and ended with the job, would
    make a check one read. (2026-12-16: the three reads ran one after another,
    and the cost was unsaid.)
24. Money in the window, as today's `forgetCustomer` handles it:
    - a card payment Square took for a checkout already in flight as
      the window opened is recorded as an order, since the money is
      in. Before `email` has started, `recheck` takes the drop branch
      (criterion 15). After, the order stands for the farm to fulfil,
      like any order kept for its seven years, and the deletion goes
      on
    - a Venmo payment begun before the window wrote its `checkout/`
      record then, so `start` waits on it (`WAIT.checkout`) and only
      one whose record landed after `start` read can meet the window.
      Its capture is the site's to make, at the browser's return or
      the PayPal webhook's rescue, and none is made while the address
      is closed: the return gets the checkout's answer in criterion
      23, with nothing charged and nothing recorded. Before `email`
      has started, `recheck` finds the record and takes the drop
      branch, and the next return or rescue captures and records the
      order as today. After, the `orders` scrub deletes the address's
      `checkout/` records, so the approval is never captured and no
      money moves
    - a refund of the account's order sends its card or Venmo part
      back to the card or Venmo account, as today. Made by the farm's
      `orders refund`, its balance part meets the closing ledger,
      which Refunds' criterion 20 counts as a transient failure:
      nothing goes back for that part and the jobs try again. The
      drop branch reopens the ledger and the part goes back there.
      Once the deletion ends, the ledger is gone and that part is
      refused before it moves, as Refunds' criterion 20 words it
      (where the money should go is a question for James). A refund
      made in Square's or PayPal's dashboard moves no balance: its
      webhook records it on the order, scrubbed or not, as today, and
      closes nothing, since `start`'s wait left the account no open
      order (2026-12-16: this recorded every Venmo capture as an order
      and left a refund's balance part to the Refunds section alone)
    - a gift card the customer bought and scheduled is sent on its
      day from "an anonymous gifter" (criterion 16)
    - the balance at the address: its gift card money is put on new
      cards emailed with their codes, and its store credit ends with
      the account (#1029), unchanged
25. A deletion whose last removal, `drop-ledger`, landed with its
    answer lost is ended by the next jobs run with nothing more done:
    `recall` answers `{ end: "finished" }` when `drop-ledger` has
    started and neither the record nor the ledger stands (each reads
    as absent, a tombstone, criterion 30), so the job never touches
    anything made at the address after it ends. (2026-12-16: this
    said "never deletes".)
26. Every alert of the job, its parks and the base's `stuck` and
    `tries`, names the key and the address masked exactly once in the
    standard form, gives money in dollars, is raised once per park
    per cause, and gives only commands that exist, each taking the
    key alone: `bin/nff jobs stuck`, `bin/nff jobs resume deletion
    <key>` and `bin/nff jobs drop deletion <key>`. `tries` gives those
    three in that order, with fixing the cause its error names
    between the first two. `stuck` is the one exception. It fires
    only where `recall` finds no address: `close` makes a closed
    ledger for an address with none, and the account page asks from
    a session whose customer record stands, so only a deletion the
    farm began for an address with no customer record and no ledger,
    stopped before `close` and untouched for `stuckAfter`, is told
    stuck. Its alert names the key and the step, and no address,
    since none is on record. Its guide: "This deletion stopped before
    it closed the account's ledger, and no record holds its address,
    so the jobs cannot finish it. 1. Run `bin/nff jobs stuck` for its
    step and last error. 2. Run `bin/nff customers forget <email>
    --apply --resume` with the address you asked to delete. 3. If it
    should not finish, run `bin/nff jobs drop deletion <key>`."
    (2026-12-16: this listed `refused-late`, which takes the
    `abandon` criterion 14 no longer has, and said nothing of when
    `stuck` fires.)
27. Once the job ends, a sign-up at the address makes a new, empty
    account. No link or session from before opens it, since the
    `auth` scrub deleted every link and session and nothing could
    be made while the address was closed.
28. A deletion leaves the address in no group record: each group whose
    `host` it is has no host, and the farm gets one
    `job.deletion.host-cleared` alert per group, a notice outside
    criterion 26, since its command takes the group. The `groups` step
    first fixes `state.hosted`, the keys of the groups the address
    hosts, then for each sets `host` to null with a `host.set` audit
    line (the address hashed, as the group log holds it) and sends the
    alert, marking it told in `state`, so a rerun after any cut clears
    and tells each group once. The alert names the job's key, the group
    and the address masked once in the standard form, and its guide
    reads: "A buying group's host deleted their account, so <group> has
    no host. Its round rewards wait until it has one. 1. Run `bin/nff
    groups set <group> host=<email>` with the new host's email
    address. 2. The next jobs run settles any reward that waited."
    The same step empties the address's entries in every round record
    of every group
    (`members` and `settled.shares`: the email address and name gone,
    the amounts kept for the books), deletes the account's
    `member-square/<memberId>` entry, and deletes each `credit-moved/`
    mark whose `to` is the address. A reward settled for a group with no
    host is neither granted nor lost, as today: `settleReward` lets its
    claim go wholly, and every later run tries again, so the reward
    waits, the host's choice still open, until a host is set. The farm
    is told once per cause, as a park is: the cause is the group
    record's `hostSetAt` when its host became null, and the group record
    keeps `noHostTold`, the `hostSetAt` it was told for. The deletion's
    alert is that telling for the host it cleared, and the `groups` step
    writes `noHostTold` with the null host. A waiting settlement whose
    cause is already told goes in the rounds report as `waiting`, an
    entry `{ group, round }` beside `settled` and `errors`, and not in
    `errors`, so `jobs.errors` does not repeat it. One with a cause not
    yet told (a host set to `none` by the farm, or set and cleared
    again) raises one `rounds.no_host` alert naming the group and the
    reward in dollars, with today's words and command, "The host of
    <group> has no email address on record: bin/nff groups set <group>
    host=<email>", then writes `noHostTold`. This is the rounds' own
    mark, since a settlement is no job, so it needs nothing from the
    base. (2026-12-16: a deletion left the address as the host, keeping
    data the customer asked us to remove and paying a later reward to
    whoever signed up there, and a waiting reward's error then repeated
    on every jobs report.)
29. A deletion naming an address in a live rename or merge acts only
    on what stands at the address once `land` has finished that move.
    Naming a merge's target or a rename's new address, it deletes
    what the move brought in with the rest. (2026-12-16:
    `square-profiles` ran before `land` and deleted the kept
    account's Square profiles.) When the move took the account away,
    the request follows the person who made it:
    - A rename out of the address: the account is the same person's
      at the new one, so the deletion goes there. `land` knows the
      new address from the rename it ran, starts the deletion of it
      with the same `by` (a new record keyed on the new address, its
      `start` read afresh), and ends this one `moved`, sending
      nothing. The new deletion sends the one final email, or the
      kept-account email, never both. The person who pressed delete
      gets the followed deletion's answer: done when it finishes in
      the same request, otherwise James's final message, word for
      word, since it promises the one final email the followed
      deletion sends. The farm's `customers forget` prints "Followed the account
      to <new address masked>, where it was renamed." and then that deletion's
      own result, by where it stands when the request ends:
      - done: the report an unfollowed `customers forget` prints
      - refused, or dropped by `recheck`: `{ ok: false, wait, message }`, as an
        unfollowed one prints it
      - parked: "That deletion is parked (<park>). Its alert says what to do,
        and bin/nff jobs stuck lists it."
      - already being deleted, its claim held by another run: "That deletion is
        running elsewhere until <until>. Try again after that."
      - live with no run on it: "That deletion stopped partway. The next jobs
        run finishes it."
      (2026-12-16: the answer was the moved record's, which read as unfinished,
      and then the second line had no form.)
    - A merge from the address: the account now lives inside another,
      and deleting that one would delete more than was asked. The
      deletion parks `merged-away` with nothing of its own written,
      the address closed, and sends nothing. Its alert names the key
      and both addresses masked. Guide (a draft for James): "The farm
      merged this account into <target> before its deletion could
      run. Nothing was deleted, and the customer has had no email. 1.
      Ask the customer whether to delete the merged account. 2. If
      so, run `bin/nff customers forget <target> --apply`, which sends
      the final email. 3. Either way, run `bin/nff jobs drop deletion
      <key>`, and if the merged account stays, tell the customer by
      hand." The one email James's message promises then comes from
      the farm's own choice.
    (2026-12-16, replacing the build's own call: `recall` answered
    `{ end: "finished" }` before `land` was done, so the customer got
    no final email and nothing was deleted.)
    Both cases are reached on a rerun too. `start` saves, with its
    `out`, `moves`: each live move it found, as `{ job, key,
    createdAt, role }`, the key a hash, and `shown`, the address
    masked as two parts (Masking). With the lock no move can join
    after `start`, so the list is whole. A deletion cut inside `land`
    after the move took the account finds no customer record and no
    ledger at its address, and its `recall` then answers its input
    with `email` null, so `land` runs again and decides from `moves`:
    a rename that finished gives the new address from the customer
    record at its target's hash, and the deletion follows, and a merge
    that finished parks `merged-away`. `facts` reads the address from
    `shown` and the target's masked form from its customer record. No
    later step runs with `email` null. (2026-12-16: a cut there left
    nothing to recall, and the jobs run told it `stuck`.)
    `facts` reads `shown` only when a saved move went out of the address, the
    two cases above. Criterion 26's `stuck`, for an address nothing ever held,
    names none. (2026-12-16, the build's reading, confirmed: this was unsaid.)
30. A deletion run whose lease lapsed, waking after another run or
    the farm moved on, writes nothing stale and destroys nothing (base
    property 38, the merge's 35). Its next write to its own record
    fails, so only the rest of the one step it was in can land, and
    each write of each step is guarded. `C` below is the record's
    `createdAt`, which `close` writes on the ledger as `closing`, and
    `start` also saves the customer record's own `createdAt` and its
    member id. A writer that finds a guard false stops and writes
    nothing.
    - `land`: the moves it runs are fenced by their own jobs (the
      merge's 35).
    - `owed`: each grant is the card's own, by the card's swap that
      sets `claimed.grantedAt` once, so a repeat grants nothing.
    - `close`: the ledger swapped only when it carries no `closing`,
      and holds no entry granted after `C`, so a new account's ledger
      made since is never closed.
    - `settle`, `seed`, `numbers`, `reopen`: a swap of the ledger whose
      precondition is `closing` equal to `C`.
    - `cards` (money): each card made by `create` under keys derived
      from `C` (`keyOf`), so a repeat finds its own card and makes no
      second, and only from the `reissued` numbers on a ledger still
      closed with `C`.
    - `orders`, `messages`, `auth`, `passes`, `group-logs`,
      `card-scrub`: each record scrubbed by a swap whose precondition
      is that it still names the address and was made before `C`, so
      nothing of an account made there since is touched.
    - `groups`: a host cleared only while `host` is the address and
      `hostSetAt` is before `C`, a round entry only in a round begun
      before `C`, the `member-square/` entry only under the member id
      `start` saved, a `credit-moved/` mark only one written before `C` whose
      `to` is the address. A host whose `hostSetAt` is after `C` is left alone,
      and its `host.set` line is written by `create` under a key from `C`, so a
      repeat writes none. (2026-12-16, the build's reading, confirmed: the
      line's write was unsaid.)
    - `closed-mark`: `credit-closed/<hash>` by `create`, holding `C`,
      only while the ledger still carries `closing` equal to `C`, read
      just before. That read and the create are two keys, so the bound
      is the claim read and the mark's own hour, after which it is gone:
      `swapLedger`'s `guard` takes `now` and reads a mark older than `CLOSED_MS`
      as none, so a new account made after the hour takes its grant whether or
      not a jobs run has cleared the mark. (2026-12-16, the build's reading,
      confirmed: who reads the hour was unsaid.)
    - Ends, never deletes. `drop-record` and `drop-ledger` never delete the
      customer record or the ledger. Each reads it, checks that it is the one
      `start` saw (the record's `createdAt` as `start` saved it, the ledger's
      `closing` equal to `C`), reads its own record (the fence), and swaps it on
      the first read's etag to a tombstone, `{ tombstone: true, at, by }`, which
      every reader takes for no account and nothing ever deletes (base property
      38 as revised in the merge's lane, 2026-12-16). A miss at the check or the
      swap stops the step with nothing changed, so an account made at the
      address since is never touched. A new account there writes over the
      tombstone by its ordinary write, `saveCustomer`'s `set` unchanged.
      `swapLedger` reads a tombstoned ledger as none, so its `guard` still
      refuses a grant at an address marked closed. The member-id index and the
      cart end the same way. The old forms of each key and the rate keys
      under the address, named by the address in full, are deleted after
      the fence, as base property 38 lists them (2026-12-16: the cart was
      a delete, and for a while the rate keys a swap). (2026-12-16:
      this said a stale destroy in the store was impossible,
      and then that a swap to a tombstone followed by its delete left one
      window, accepted for this release. A run that sleeps after its read could
      sit in that window, so none is accepted now.)
    - Order index entries (`by-email/<hash>/<order id>`). A move's `orders`
      step, stalled after its fence, can create the entry under the new address
      after this deletion scrubbed the order and deleted the entry
      (`job-deletion-7`, an account renamed away while `land` runs). The entry
      and the order are two keys with no transaction, so the move's create
      cannot be made conditional on the order. A tombstone at the entry was
      weighed and left: its key holds the same hash and order id, and it would
      stand after every deletion, where a dangling entry stands only after a
      stale create lands late, so it keeps more of that link, not less. Instead
      the index proves nothing alone: `ordersFor` and every other reader of the
      index keep only orders that still name the address, which costs no read,
      since each order is read to list it, and a job that lists the index (this
      deletion's `orders` scrub, a move's `orders` step) deletes, after its
      fence, each entry whose order no longer names the address. The
      write-then-recheck in `readdressOrders` may stay as a narrowing. What is
      left is a dangling entry under a deleted address's hash, shown to no one,
      and removed by the next job that lists the index there. For an issue: the
      index becomes a column of the order when orders move to Postgres, and the
      entry goes with it. (2026-12-16: unsaid, and the build's `ordersFor`
      listed an order by its entry alone.)
    - `follow`: before it runs the new address's deletion, it creates
      `deletion-followed/<key>/<C>` (hashes only) with `create`, holding
      `{ run, at }`. Only the run whose create made it, or whose lost answer
      reads back its own `run`, goes on. The followed deletion's terms carry the
      marker's key and that `run`. Its `start` goes on only while the marker
      holds that `run`, else it ends `unstarted`, and once its checks pass it
      swaps `started: true` onto the marker, keeping the `run`, so its own rerun
      passes too. A run that finds another run's marker:
      - with the followed deletion's record standing, carries it on through
        `runJob` on its key
      - with `started` and no record, ends `moved`: that deletion ran and its
        record has gone
      - with neither, takes the marker over: its maker was a run of this record
        that lost its claim, since only one claim is live, so this run swaps its
        own `{ run, at }` onto the marker on the etag it read, then starts the
        followed deletion. A lost swap reads the marker again and chooses again.
      So a maker waking late starts nothing that runs: a followed deletion it
      makes after the takeover finds another `run` on the marker and ends
      `unstarted`, and one it made before is the one the takeover carries on.
      The mark is kept as `forgotten/` marks are. (2026-12-16, correcting the
      build's reading, which threw on a marker with no followed deletion. A
      maker that crashed between the two left the account undeleted until the
      farm acted, and a maker waking late could still start a second deletion
      after the first had ended and its record had gone.)
    - Outward calls: Square's profile deletes, the codes email, the
      kept-account email and the Resend contact. Each is preceded by a
      read of the deletion's own record, and no call goes when it has
      an end mark or a claim not its own. Square's list is the one
      `square-profiles` fixed in state after `land`, and a deleted id
      answers as done. The emails carry an `Idempotency-Key`, the
      key, `C` and the step, which Resend holds for a day. Resend's
      contact removal is the one outward destroy no precondition can
      guard: it is bounded by that read, since a new subscription at
      the address needs the rerun to claim the record, finish the
      deletion and the person to sign up, all between the read and
      the call.
    (2026-12-16, from the deletion tests' author: on the build, a
    stalled run landed stale writes at 40 of 171 stall points, called
    Resend again, and its `drop-record` deleted an account made at
    the address since.)

**Where the address is held, and what the deletion does with it**
(2026-12-16, by grep of every `stores.<name>.set`, `create` and
`swap` and of `putAuth`, beside the records named above):

| Record (store)                     | Holds           | Deletion        |
|------------------------------------|-----------------|-----------------|
| `customer/`, cart, `member-id/`    | the address     | today           |
| `credit/`, the ledger              | the address     | today           |
| `support/`, `messages/`            | the address     | today           |
| sessions, `token/`, `unsub/`,      | the address     | today, by the   |
| `news/`, `by-email/`, `rate/`      |                 | auth index      |
| orders and their `by-email/` index | the address     | today: scrubbed |
|                                    |                 | and kept for    |
|                                    |                 | the books       |
| passes                             | the address     | today           |
| gift cards                         | buyer, recipient| today, `scrubFor`|
| group and join logs                | hashed refs     | today           |
| `merge-log/` (orders), the merge's | masked, hashed  | this phase:     |
| audit line                         | refs            | `group-logs`    |
| Square customers, Resend contact   | outside         | today           |
| a group's `host`                   | the address     | this phase (28) |
| `round/`: `members`,               | address, name   | this phase (28) |
| `settled.shares`                   |                 |                 |
| `member-square/<id>` (jobs)        | the address     | this phase (28) |
| `credit-moved/<hash>` `to`         | the address     | this phase (28) |
| `checkout/<key>`                   | the address     | this phase (24) |
| `made-customer/<id>`               | the address     | kept: the jobs  |
|                                    |                 | delete it with  |
|                                    |                 | its Square      |
|                                    |                 | profile         |
| `breaker/unsent/` (jobs)           | a whole email   | kept: it may be |
|                                    |                 | the deletion's  |
|                                    |                 | own, sent once  |
|                                    |                 | Resend is back  |
| an invite's `usedBy`               | masked          | kept: masked    |
| an invite's `note`                 | the farm's words| kept: the farm's|
|                                    |                 | own reminder    |
| `credit-closed/`, `forgotten/`     | hashed          | kept: each ends |
|                                    |                 | a part of it    |
| job records, alerts sent, logs     | hashed, masked  | kept            |

For the build: criterion 18's case of a rename or merge freeze is a
todo until phases 3 and 4 exist, and criteria 9, 12a and 15 fail
today on their setup alone, since nothing can stop a deletion between
`cards` and `email` until the steps exist. (2026-12-16, from the
criteria tests' author.)

### A card's send, its count and its hold

`giftcard-send`, keyed on the card number, subject `{ card }`, terms
`{ via }`, written out above. Every send of a card's own email runs
it: the jobs run's (`deliverDue`'s loop body), the one at payment
(`sendOrderCards`), and the farm's (`sendHeld`), and so does the
count taken at payment (`countOrderCards`). So one claim covers each
card, whoever sends it, and every write of the count, the hold, the
send, the scrub and the order's close is a step under it. Today's
words, log lines, alerts and limits are unchanged: who is told what,
and when, stays as step 4 of #1029 (Gift cards) has it.

- **Who sends.** `start` makes each caller's own check: the card's
  day and 8 AM for the jobs (`deliveryDue`), its day at any hour for
  the payment (today's `dueBy`, for a card), owed at all for the farm
  (`deliveryOwed`). A held card is refused to all but the farm. No
  address parks `no-address` after today's `giftcard.send_failed`
  line, and the card stays owed (2026-12-15, round 2: this refused,
  and nobody was told). The farm's CLI words each refusal as `sendHeld`
  does now.
- **The count.** `count` is `takeSend`, one conditional write, which
  finds a card counted at payment and does not count it again. The
  farm's send, and a card with no order, count nothing.
- **The hold.** A card over the count takes the `held` branch, one
  write a step: `hold` (the card active and `held: { at }`), `list`
  (`giftcard-held/<number>`), `unmark` (its `giftcard-open/` mark),
  and `tell` (`giftcard.held`, only for the inbox's first card held
  that day). `tell` is an outside step that is not repeated once
  started: an alert lost in a cut goes out with the jobs' daily
  reminder (`alertHeld`). The job is then done, with `state.held`,
  and the card waits for the farm with no record. A cut between the
  count's write and its done mark can lose the "first" mark, so that
  inbox's alert also waits for the reminder.
- **The send.** `code`, `email`, `sent` (delivery noted, a pending
  card active, `held` cleared), `unhold` (the card's
  `giftcard-held/` entry, for a held card the farm sends), `scrub`
  (`scrubSent`), `unmark` (the open mark, unless a claimed grant is
  owed, as `deliverCard` has it), and `close` (`closeWhenSent` for
  the card's order, which closes an order of emailed cards alone once
  the last is sent). `sendOrderCards` and `sendDueCards` no longer
  close orders themselves: each card's job closes its order when it
  is the last.
- **The code.** From a seed saved by `start` and the code secret
  (`codeFor`), so a rerun sends the same code under the same key.
  With neither `GIFT_CARD_CODE_SECRET` nor `MAINTENANCE_SECRET` set,
  `start` parks `no-secret` and nothing is counted or sent. Today a
  send needs no secret, so this is the one thing the farm could newly
  see, and only on a site with neither set.
- **Parks.** `no-secret`, `secret-changed` (the code secret changed
  after the email may have gone) and `maybe-sent` (a send begun
  before the base, below), each with its own guide entry. The way out
  of the last two is the same: `bin/nff giftcards send <number>
  --resume`, which passes the park, sets a new code, and sends it
  under a new key (`codes` moved), so the recipient's newest email
  holds the card's one good code.

**Taking on a send begun before the base.** `deliverDue` set a new
code (`reissueCode`, `codes` up by one) before each email and noted
the send after it, so a card owed its email whose `codes` is above
one and that has no job record may have been emailed with a code the
site cannot make again. `adopt` finds exactly that and returns the
state with `legacy: true`, the count step done when the inbox's count
already holds the card (no count is taken twice), and `email` marked
started. The run then parks `maybe-sent` at `email`, since another
email may hold the card's live code and a new one would kill it. The
farm's answer is the `--resume` above. A card with `codes` of one has
never had a send begun, and is sent as any other. A job dropped after
its `code` step leaves the same mark and is taken on the same way, as
does a card whose code the farm replaced before its first send, which
costs that card one `--resume`.

Replaces `deliverCard` and `mayEmail` as the send's driver (their
parts become the steps), `deliverDue`'s loop body, `reissueCode` per
send, `scrubSent` as a separate call, and the order closes in
`sendOrderCards`, `sendDueCards` and `sendHeld`. `takeSend`,
`closeWhenSent`, `alertHeld` and `forgetSent` stay as they are.

As built (2026-12-15): the jobs run sweeps before the sends, so a
send that fails in one run is tried again by the next, 15 minutes on,
and not at once by the same run's sweep. A deletion marks a pending
card its buyer bought `messageOnSend`, which `scrub` reads as it reads
`scrubOnSend`, and the leftover sweep (`scrubLeftovers`) runs right
after the jobs' own sweep. A held card is skipped by every caller but
the farm before any record is written, so its count's record keeps
`state.held`.

Round 2 (2026-12-15), after the first reviews of pull request #1072
(Move the gift card send onto the job base):

- **No address parks.** A card owed its email with no address left
  parks `no-address` at `start`, still logging `giftcard.send_failed`,
  and the farm is told once. Its guide sends it with
  `bin/nff giftcards send <number> --to <email> --resume`: `--to` sets
  the recipient's address first, logged `giftcard.readdressed`,
  masked. The alert names the card's order, whose line holds the
  address the card was bought for.
- **A deletion keeps a card's destination.** A card still owed whose
  email goes to the deleted address, its recipient's or, with no
  recipient's, its buyer's, keeps that address and is marked
  `scrubOnSend`. A deleted buyer's card to someone else loses the
  buyer and is marked `messageOnSend`.
- **A void card is never emailed.** `start` refuses `void`, and
  `code` and `email` read the card again first: one voided meanwhile
  ends the job, `End("void")`, with nothing sent, on any path. The
  farm's send then says the card is void and was not sent.
- **One try a run.** The jobs' due sends start only a card with no
  unfinished send record: the sweep alone goes on with one, so one
  jobs run tries a card's email once.
- **Leases on real time.** A send's claim runs on real time: the jobs
  run gives its `realNow` clock to its sends, and payment and the CLI
  use the wall clock. The business clock only decides what is due.
- **The order's line.** A deletion clears the message and the
  recipient's name and address from the gift card lines of a card
  that has gone. For a card still to go, the send's `scrub-line` step,
  before `scrub`, clears its line once it has (`forgetLine`, logged
  `order.gift_line_scrubbed`). `scrubLeftovers` does the same.
- **The no-secret guide** no longer says nothing was counted: at
  payment the count is taken before the send parks.
- **Invariants:** an open order of emailed cards alone has no day, so
  the `paid.not_closed` rule skips it rather than reading it as
  `order.unreadable` on every run.

Round 3 (2026-12-16), after the second reviews of pull request #1072:

- **`--to` only where there is no address.** `giftcards send --to`
  writes only to a card owed its email with no address left. A card
  that has one (due, later, held, or the same address), a sent card
  and a void card are refused, unchanged, with a sentence naming the
  card. On production it asks first, naming the card and the address
  masked (`bin/confirm.mjs`, `giftcards send` with `--to`).
- **A deleted recipient leaves the buyer's order.** When a recipient's
  account is deleted after the card went, `scrubFor` clears the
  recipient's name and address from the buyer's order line, before it
  scrubs the card, so a rerun finds it. The buyer's message stays. A
  card still to go keeps its line until the send's `scrub-line` step,
  which clears the message too only when the deleted account was the
  buyer's.
- **Accepted:** a card voided in the instant between the send's last
  check and its email still gets that email. The code in it is dead,
  since the void stops the card, and nothing else follows from it.

It closes the box on a crash between a send and its scrub, and the
message box (the message is cleared by `scrub` once the card has gone,
for a buyer whose account is deleted). It also closes a hole #1044
does not list: today a crash after the email and before the sent mark
sends a second email on the next run with a new code, under a new key
(`card.codes` is in it), and the first email's code dies. On the
base, the rerun sends the same code under the same key, and a send
begun before the base parks for the farm instead.

### The card sale

`giftcard-issue`, keyed on the command's key (`farm-<saleKey>`, a
hash of the flags), runner `cli`, from `bin/nff giftcards issue`,
`rerun` the same command with the same flags. Steps: `number`
(`holdNumber`), `sale` (create `giftcard-sale/<order id>` naming the
job's key), `square` (`recordSale`, when no Square order was given),
`card` (`issueCard` by key), `deliver` (outside), `finish` (the sale
record keeps the number, for good). `deliver` hands back the code for
`--no-send` to show once, never saved. The sale record stays the
one-card-per-sale fact. The job's claim replaces its `key`, the
`CLAIM_MS` lapse (`saleHolder`, `lapsed`) and the re-read before the
card is written (`saleTaken`). Its box is already ticked, so this job
closes nothing new and is the last phase.

### Refunds

`refund`, keyed on the order id, subject `{ order }`, so one refund of
an order runs at a time. Every refund path but the webhooks reaches
it through `refundOrder`: the farm's refund and cancel, the
customer's cancel (lib/account.mjs), a lowered order (lib/edit.mjs,
with the edit's key), the jobs' hold expiry after a missed delivery
(lib/jobs.mjs), and lib/e2e.mjs. `rerun` is
`bin/nff orders refund <id>`. The run hands back the order as saved.
(2026-12-16: redrawn against `refundOrder` as it stands. This had
`applyRefundEvent` read `refunding/<id>`, which only `closeRefunded`
reads, left out PayPal's refund webhook and the cancel that follows a
cancel's refund, and keyed every refund by its `createdAt` where three
paths key by fixed names today.)

- **Terms:** the request's own, written when the record is made:
  `cents` (null for all that is left), `base` (the key base:
  `refund-cancel-<id>` for the customer's cancel, `refund-hold-<id>`
  for a hold's, `edit-<k>` for a lowered order, as today, and
  otherwise `refund-<id>-<createdAt>` in place of today's per-run
  `stamp`), `edit`, `reason`, `source` and `cancel` (true from
  `cancelOrder`). A reason that fails `recordSafe` is refused before
  any write, and the CLI asks for one without an address or a code.
- **`matches`:** the same `base` and edit, and no amount or the
  record's own `cents`, carry on the record: the retry finishes that
  refund under its keys, with `resumed` set. Any other is a new refund
  while one is unfinished (James, 2026-12-15): `refused`, reason
  `other`, nothing written, and the caller raises an error that says
  a refund of the order is unfinished and nothing changed. The farm
  handles that one by hand until per-item refunds ship.
- **`start`:** today's checks and words (an order refunded in full,
  the kept delivery fee, `refundFits`), then the plan in `state`: one
  item per payment it refunds, newest first, each with `i`, `via`,
  `take` and its key `<base>-<i>`. Before planning, each line on the
  ledger with a `refundId` no refund entry carries (a balance put back
  and never recorded) becomes a record-only item under that key.
- **Steps:**
  1. `void-cards`: the unused gift cards a refund of all that is left
     voids first (`cardsKept`), as today, each found voided on a
     repeat.
  2. For each item, `return-<i>` (money): back where it came from,
     re-reading the order first and taking at most what its payment
     still holds, so a dashboard refund made meanwhile is never
     returned twice. Store credit and gift card money go to
     `resolveLedger`'s ledger by `restoreCredit` with `refundId` the
     item's key (a repeat finds its lines), Square and PayPal by
     today's idempotency keys from the item's key, a hand payment by
     nothing.
  3. Then `record-<i>`: `recordRefund` stores the item's key on the
     entry and treats an entry with that key as the same refund, as
     it does a processor's refund id now.
  4. `close`: `closeRefunded`, as today.
  5. `cancel`, only with `terms.cancel`: `cancelOrder`'s work after
     its refund (the status, the stock, the email). The email's
     amount is every item this record returned, so a cancel finished
     after a partial failure states the whole refund. A cancel the
     customer asked for and already told (`cancelRequested`) sends no
     second email, as today.
- **The money steps:** each `return-<i>`.
- **Parks:**
  - `processor-refused` (any runner, the item in `detail`): "Square or
    PayPal refused to refund part of this order (a closed card, a
    refund window passed). The parts already returned stay recorded.
    1. Return the rest by hand, then `bin/nff jobs drop refund
    <id>`. 2. Or, once the processor takes it, run `bin/nff orders
    refund <id> --resume`." It parks rather than ends because the
    plan comes from the request's amount, and a retry after an end
    would plan afresh under new keys.
  - `tries`, the base's, for a store or processor that keeps failing.
- **`recall`:** the order id with the record's terms, so the jobs run
  finishes a refund cut short, even before its plan was saved, for the
  amount and under the base it was asked for, never for all that is
  left.
- **`adopt`:** none. `refunding/<id>` is ignored and swept (Records
  already written), and a refund cut short under today's code is
  finished by its record-only items.
- **What a person sees:** the CLI's lines and every email are
  today's, but for the cancel email's amount above. A refund failing
  inside a customer's cancel keeps today's answer and its "credit
  later" email. The farm's `farmRefundNeeded` notice goes only when
  the refund is refused (another unfinished, or `processor-refused`),
  since a job kept for the jobs finishes itself and the farm hears
  only when it cannot (James, 2026-12-15).
- **The guide:** `refund.unrecorded` says, for every kind of money,
  that nothing more goes back, that the jobs record it within 15
  minutes, and that `bin/nff orders refund <id>` run again finishes
  the same refund and returns nothing twice. Its webhook line goes,
  since none comes for store credit, gift card money or a hand
  payment.
- **Removes:** `refunding/<id>`, `REFUNDING_MS`, `refunding()`,
  `refundMarked` with its marker and `finally`, and the per-run
  `stamp`. `closeRefunded` asks `readJob("refund", id)` for a live
  claim where it reads the marker now.

The webhooks stay off the base. Square's `refund.*` (`applyRefundEvent`)
and PayPal's `PAYMENT.CAPTURE.REFUNDED` record a refund made in the
dashboard, Square or PayPal deliver again on a failure, and the entry
is deduplicated by `squareRefundId` or `paypalRefundId`. That
redelivery is their resume, and it covers the card or Venmo part of
each mix.

**What 5.2 adds** (docs/gift-cards.md, step 5). Gift card money paid
as an "other gift card" payment in Square:

- the plan's order becomes store credit, then gift card money, then
  card or Venmo
- a gift card item's `return-<i>` puts the money back on the ledger,
  and a following `square-<i>` (outside) makes Square's refund of the
  gift card payment, under `<base>-<i>-square`, so a failed Square
  copy is retried without the money going back twice
- the webhooks learn the gift card payment (5.2's criteria 5, 6 and
  12 to 14)

Phase 7 leaves the seam: items carry `via`, the steps are a function
of the plan, and `return-<i>` already reads what each payment still
holds.

**Phase 7's criteria.** The mixes are card, Venmo, store credit, gift
card money, each pair, and all four. The paths are the farm's refund,
the farm's cancel, the customer's cancel, a lowered order, a hold's
cancel after a missed delivery, and a webhook noting a refund made
elsewhere.

1. The existing refund tests (test/admin.test.mjs,
   test/refund-close-races.test.mjs, test/order-writes.test.mjs,
   test/payments.test.mjs, test/credit-refund-id.test.mjs and the
   refund tests named in Testing) pass with no expectation changed
   but the cancel email's amount after a partial failure.
2. For each path and each mix, one test: a refund whose record write
   fails raises `refund.unrecorded`, and the retry, the jobs or the
   caller's, records it, returns nothing twice and asks no processor
   twice. The webhook's tests cover the mixes with a card or a Venmo
   payment, by redelivery.
3. The CLI's lines for a refund and a cancel are today's.
4. A refund cut at every write and run again ends as an uncut one
   does: each payment returned once, each entry once.
5. A refund of $5, and a lowered order's refund, cut before the plan
   was saved, are finished by the jobs for $5 and under the edit's
   key, and the caller's retry is answered as finished.
6. A new refund asked for while one is unfinished raises an error,
   changes nothing, and the farm gets `farmRefundNeeded` when a
   customer's cancel asked it.
7. Finishing the same refund (the same base, no amount) is allowed
   and returns nothing twice.
8. A processor's refusal parks `processor-refused` with one alert
   carrying the guide, the parts already returned recorded, and the
   rerun with `--resume` returns only what is left.
9. A dashboard refund recorded by the webhook while the site's refund
   is unfinished is never returned again by the site.
10. A cancel whose refund failed partway, finished later, sends one
    email naming the whole refund, and none when the customer was
    already told.
11. A customer's cancel whose refund fails answers as today and sends
    today's "credit later" email, and the jobs finish the refund and
    the cancel with no further email.
12. A hold's cancel retried by the next jobs run finishes the same
    refund under `refund-hold-<id>`.
13. A balance put back and never recorded is recorded once by the
    next refund of the order, and not returned again.
14. The kept delivery fee is never refunded, and an order with only
    the fee left refuses with today's words.
15. `refund.unrecorded`'s guide names no webhook for store credit,
    gift card money or a hand payment.
16. `closeRefunded` leaves an order open while its refund job holds a
    live claim.
17. A refund past a `return-<i>` and a day old is not abandoned: it
    parks `refused-late` and the farm is told once.
18. No record, log line or alert of the job holds an address or a
    code, and a reason holding one is refused before any write.

## Records already written

Staging holds records in today's shapes. Production has no ledger yet
(gift cards are unreleased there), so it needs one read: the dry run
of `bin/nff migrate stranded-credit --production`, which reports
every order whose `creditFrom` ledger holds none of its spends. The
release waits on it reporting none, or on its `--apply` and the
farm's look at each order it leaves under `NO LEDGER` (2026-12-16:
this said its `--apply` alone, which leaves those untouched).

On staging, each shape is read as follows, and each reader is removed
one release later (Open choices):

- **`attempt/<key>`** (orders store, `{ token, at, busy, from }`):
  checkout's `adopt`. Busy and under 12 s old, the request's wait reads
  it as busy. Otherwise `adopt` returns the plan with `holder`, the
  hash of `from`, and the `holder` step deletes it, giving that
  ledger's holds for the order back when the request is another
  account's. A payment today's code took and never recorded has no
  `placing/` copy, so it is recorded only by the page's retry under
  the same keys, as now. `sweepAttempts` stays for the leftovers.
  (2026-12-15: this said `adopt` deleted the old record itself.)
- **A balance hold with no `createdAt` tag:** never given back by a
  job's `release`, which takes only holds tagged with its own
  record's `createdAt`. Checkout's `holder` gives one on another
  account's ledger back by order id, the next checkout record's
  `ready` levels and tags one on this account's, and
  `sweepStrandedCredit` gives back any left a day on, as now. A
  deletion's `settle` meets one as an unrecorded order's hold and
  refuses (`order`), which reopens the ledger the deletion closed and
  leaves the hold for those three. (2026-12-16: the deletion's part
  was only in the Changes log.)
- **A frozen ledger with no job record** (`movingTo`, `movingSince`,
  no `movingBy`): the farm's rerun of `customers rename` or `merge`
  starts the job, and `freeze` finds the ledger frozen toward the
  same address and goes on. A deletion's `land` follows it through
  `finishMove` (the merge's criterion 38, 2026-12-16: this was
  `mergeLedger`). `tellStuckMoves` stays for these alone, and
  deletes its `health/credit.moving/<hash>` mark once the ledger is
  no longer frozen.
- **`renamedFrom` on a customer record:** `rename`'s `adopt`, which
  marks `record`, `freeze`, `copy`, `drop-ledger` and `orders` done,
  since today's code wrote the record after the ledger and orders
  moved.
- **A merge cut short** (perks marked `mergedFrom`, the source record
  still there): no reader. The farm's rerun starts the job, each step
  finds its work by today's marks, and `group` writes the
  `member.add` line today's rerun loses.
- **A closed ledger with no deletion record** (`closing`, `codeSeed`,
  `reissued`): the deletion's legacy finder in `runJobs` runs the job
  for each one over `CLOSED_MS` old, with the address off the ledger,
  in place of `finishDeletions`. `adopt` returns no steps done and
  `email` started when any of its cards exists, since that email may
  have gone. Every step finds its work done by its own check, and a
  changed secret parks the job. Its `closing` is not the record's
  `createdAt`, so `close` keeps it and `release` never reopens it
  (2026-12-16: this left the tag unsaid).
- **`credit-closed/` and `credit-moved/` marks:** unchanged, dropped
  by `dropClosedMarks`.
- **`refunding/<id>`:** ignored, and deleted by the jobs once older
  than `REFUNDING_MS`. A refund it marked and cut short has no job
  record: the webhooks record its card and Venmo parts, as today, and
  the row below its balance part.
- **A balance put back and never recorded** (lines on the ledger with
  a `refundId` no refund entry carries): the refund's `start` adds a
  record-only item for each, with that `refundId` as its key, before
  planning what is left.
- **A `creditFrom` that names a moved or deleted ledger:**
  `resolveLedger` at every refund, and the migration for the record.
- **`giftcard-sale/<order id>` with a `key`:** read under today's
  `CLAIM_MS` lapse when no job record holds it.
- **A card left mid-send by `deliverDue`** (owed its email, `codes`
  above one, no job record): `giftcard-send`'s `adopt`, which parks it
  `maybe-sent` for the farm rather than send a second code (A card's
  send). The jobs run reaches it through its `giftcard-open/` mark,
  so it needs no finder of its own.
- **A held card** (`held`, `giftcard-held/<number>`, no open mark):
  unchanged, since a held card has no job record by design. The
  farm's send runs the job.
- **A card counted at payment and not yet sent** (its number in the
  inbox's `giftcard-sent/` count): `count` finds it there and counts
  nothing more.
- **A card sent to a deleted address and not scrubbed**
  (`scrubOnSend`, no delivery owed, no job): one `scrubWhere` sweep
  per jobs run.

## Testing

The base is tested once, in `test/job-base.test.mjs`,
`test/job-base-2.test.mjs`, `test/job-base-3.test.mjs` and
`test/job-base-4.test.mjs`, on the toy
jobs of `test/job-toy.mjs`, with `testStores()`, an injected `clock`
and `now`, and
`test/job-kit.mjs`: `faultyStore(store, when)` throws, or loses the
answer after storing the value, at any write `when(method, key, n)`
picks, and `everyCut(job, setup, check)` runs a job once per write,
cut there, then again. `test/job-base-extra.test.mjs` keeps the guide
and docs/monitoring.md in step, and `test/job-base-guards.test.mjs`
holds the guards no property reaches. A run's end state is its domain
records and its record: an end mark compared by `end.status` alone,
or no record once the sweep has cleared it. One test per property:

1. A first run creates the record with its claim.
2. A second run while the claim is live returns `busy`, writes
   nothing and waits no real time.
3. A run after `until` takes over, and the dead run, at its next
   write, stops and changes nothing more: no step, no `release`, no
   alert, no mark.
4. A long run's lease is renewed from the clock at every write.
5. A rerun runs only what is not done, and an `outside` or `money`
   step started and not done runs with `again`.
6. A write whose answer is lost counts as made, once.
7. A transient failure lets the claim go and counts a try. At `tries`
   the job parks. `runJob` returns, never rejects, for a store that
   fails, and rejects with a `TypeError` for a bad key.
8. `Refuse` writes `ending`, runs `release`, and writes the end mark.
   After a `money` step has started, it parks `refused-late` and
   `release` does not run.
9. `End` before a `money` step has started does as `Refuse` does,
   result `ended`. After one, it writes the end mark and gives
   nothing back.
10. A park raises one `job.<name>.<reason>` alert with the guide's
    numbered steps and the job's `rerun`, and no error text. Two keys
    parked in one hour are two alerts.
11. No record, log line or alert holds an address or a code in any of
    the forms Masking lists, and `recordSafe` throws on each, while an
    `addressHash` (those with alphabet runs between dashes included),
    a UUID, a hex seed and an order id pass.
12. A step that changes `ctx.state` throws, and changes nothing.
13. `hand` reaches the result and never the record.
14. Another subject refuses with reason `other`, nothing written,
    whether or not the record's state is written, and `matches` false
    does the same once it is.
15. `adopt` runs while state is null, writes its marks and state in
    one write, and `start` does not run.
16. An end mark reads as gone, and a claim swaps a fresh record over
    it at once. The sweep clears an hour-old mark through `clearing`,
    a claim within `CLEARING_MS` of that is `busy`, a delete that
    lands late removes only the mark, and a `clearing` mark older
    than `CLEARING_MS` is swapped over.
17. `resumeStalled` resumes by `recall`, parks a mismatched recall,
    counts a throwing one, tells an unknown job once, claims and
    writes `ending` before an abandon and never tells it stuck, tells
    a job with no input once, skips a live one and keeps to its
    budget by `clock`.
18. The sweep's errors reach `runJobs`'s `report.errors`.
19. `jobs resume` parks a mismatched recall as the sweep does, and
    with no input changes nothing and names the rerun with
    `--resume`. A rerun given `--resume` passes a park with its own
    input, and clearing a park sets `tries` to 0. On a job not
    parked, `--resume` leaves `tries` as it was. `jobs drop` refuses
    a live job, lists its started steps and writes the end mark.
20. A name, key or reason that is not a word is refused before any
    write.
21. Cut at every write in turn and run again, a toy job ends as an
    unbroken run ends.
22. Once `ending` is written, no run runs a step of the record: a
    takeover mid-`release` or mid-abandon runs the hook again and
    writes the end mark, and a hook that fails at every try parks
    with `ending` kept.
23. A job without steps is refused by `runJob` with a `TypeError` and
    runs through `claimJob`, `saveJob` and `endJob`.
24. A job run from a step with `ctx.opts` runs on the outer run's
    `clock` and `now`.
25. A toy money job with `terms` `{ cents }`, asked for 5 and cut
    after the write that made its record and before its first state
    write, is finished by the sweep and by `jobs resume` for 5 alone:
    `recall` is given the record's terms, an input whose terms differ
    parks `recall-mismatch` with nothing run, and a retry asking 5
    meets the record and finishes it.
26. A job with `abandon` whose record is parked at `tries` with null
    state is abandoned by the sweep once `abandon.after` has passed:
    claimed, `ending` written, `abandon.run` run, the end mark
    written. A claim lost to another run counts the record in `left`.
27. An `adopt` that marks a `money` step done is refused as a fault:
    no step is marked, the try is counted, and at `tries` the job
    parks.
28. `release` and `abandon.run` given a record act only on holds
    tagged with its `createdAt`: a stale run's hook, finishing after
    a newer record took the key, leaves the newer record's holds in
    place. Tested on a toy hold.
29. A record whose money step has started is never abandoned. When
    such a record is due for abandon, parked or not, the sweep does
    not call `abandon`, gives no hold back and does not end the
    record. It parks the record `refused-late` and the farm is told
    once, as for any park. A record no money step has started on is
    abandoned when due, as property 26 has it.
30. Terms are held to the record's rules: a job whose `terms` returns
    an address, a code or a nested value is refused when the record
    is created, with nothing written, as the same value in state
    would be.
31. `ctx.passed` is true for every step of the run that passed a
    park, by `jobs resume` or a rerun given `--resume`, and false in
    every other run: a toy step that parks when `again` and not
    `passed` parks again on a plain retry and goes on when the park
    is passed.
32. A toy money job with `lateRetry`, parked `refused-late`, is passed
    by a `request` run whose terms equal the record's: the park
    cleared, `tries` 0, `errors` kept, `latePassed` set, the money
    step run with `again`, no second alert, and no listing in
    `jobs stuck` once it ends. A run with other terms, a `jobs` or
    `cli` run, and any run of a job without `lateRetry` meet the park
    and change nothing. A record with `latePassed` due for abandon is
    not parked again. `defineJob` throws for `lateRetry` on a job with
    no `money` step.
33. `ctx.renew()` writes the claim alone, renewing the lease from the
    clock, and answers the milliseconds the lease has left. A run
    that has lost its claim stops there, as at any write (property 3),
    so a toy money step that renews before its call never calls after
    a takeover. (2026-12-16, for checkout's fence.)
34. A job's `facts(stores, record)` is read for every park's alert,
    the sweep's `refused-late` included, and its flat answer appears
    in the alert and never in the record. An answer holding an
    unmasked address or a code is dropped, as is one that throws, and
    the alert goes without it, noting why. (2026-12-16, for
    checkout's alerts.)
35. A step that throws `Yield` steps back: its run lets the claim go
    and writes nothing else, the record left as it stood for the
    caller's next run, and the result is `{ status: "yielded" }`.
    (2026-12-16, round 3 of pull request #1078, for checkout's
    request that finds a payment under other terms before it is
    checked.)
36. A run that passed a park and parks again for the same reason
    tells no one: the farm was told when the job first parked there.
    A run passed by `resumeJob` takes its `runner` from the caller,
    `cli` by default, and `ctx.passedFrom` names the park a run
    passed (null for none). (2026-12-16, round 3 of pull request #1078, for
    checkout's `unrecorded`, which every run of the key passes.)
37. A job may give `undroppable(record)`, words or null. When it gives
    words, `jobs drop` prints them and writes nothing, so a job whose
    work cannot be left half done is finished, never dropped. The line
    is what a drop would leave: a drop is clean only while the job has
    written nothing of its own outside its record. So `undroppable`
    reads the store, never a start mark alone: a job gives words once
    its first outside write has landed, or a later step has begun or
    been marked done by `adopt`, until its end. A start mark with
    nothing landed is droppable, and a resume there either finishes or
    ends `unstarted`, by what `recall` can rebuild. The rename's line is
    its tagged new record standing, and the merge's a ledger its
    `freeze` has written (criteria 38 and 32). A drop under a live claim
    is refused already, by the lease (`dropJob`). A run past its lease
    that lands the first write just after a drop read the store leaves
    what a cut would, a write whose job has ended, and each job's stale
    check finds it: the rename's tagged record with no live job is a
    stale mark (`adoptRenames`), told and never healed (the rename's
    criterion 38), and a ledger frozen by a merge whose record has ended
    or is gone is a mark whose job is over, which its readers heal
    (property 38, the merge's 36). (2026-12-16: this sent the farm to
    rerun `customers merge`, whose addresses the alert masks.)
    (2026-12-16: the line was the first outside step's `startedAt`,
    which refused a drop of a rename cut before its `create` landed,
    whose resume could only end it `unstarted`. `tellStuckMoves` told
    only freezes with no `movingBy`.) Before the line, a drop leaves
    only the job's party locks, which the next `start` on the address
    takes over and a deletion deletes (the merge's criteria 27 and 31).
    (2026-12-16, from QA's third look at pull request #1081. The same
    day this said "from the start of `freeze`", which let a rename be
    dropped after `record` and leave its tagged new record holding the
    new address with no job to finish or clear it.)
38. In a job that takes the fence (`defineJob({ fence: true })`: the rename, the
    merge and the deletion, and refunds as phase 7 decides), a step's writes to
    records the job does not own are fenced, so a run that lost its claim and
    wakes after the job or the farm moved on writes nothing, as its next write
    to its own record already fails. A mark the job wrote carries its name and
    its record's `createdAt` (`movingBy`, `movingRun`), and the next write
    checks it. The fenced store (lib/job-fence.mjs) holds every write to this
    order:
    - **Read, fence, swap.** A write reads the record and its etag, then the
      job's own record (the fence), then swaps on the etag of the first read. A
      takeover claims before it writes, and its claim lands after this run's
      fence read, or the fence would have failed. So the takeover's write lands
      after the first read, the etag no longer matches, and the stale swap lands
      nothing. Both reads are strong (What the store gives). A `set` is this
      swap, or a `create` where the read found nothing. A swap that loses reads,
      fences and swaps again, up to `SWAPS` times (5, exported from
      lib/job-fence.mjs for the tests, as lib/credit.mjs's loop has
      it), then fails the step, and a
      re-read that finds the value it meant to write is done. Nothing falls back
      to a plain `set`. A caller's own `swap` already holds this order, its etag
      read before the fence. (Security's `m15`: the fenced `set` fenced, then
      read, and swapped over a takeover's write, which undid an opt-out and a
      name change in 2 of 41 cuts, against the merge's criterion 25.)
    - **No delete of a record another writer can make again.** The store has no
      conditional delete, so a read, a fence and a delete leave a stale run a
      window, and so does a swap to a tombstone followed by its delete (`m14`: a
      stale `drop-record` deleted the account a new person had made at the freed
      source address, in 1 of 6 cuts). A job ends such a record by a swap to a
      tombstone, as above, and never deletes the tombstone. Four kinds are kept
      this way: a customer record (`customer/<hash>`), a ledger
      (`credit/<hash>`), a cart (`cart/<hash>`), which a new account at the
      address saves under the same key, and a member code's index
      (`member-id/<id>`, keyed by the code itself, which is printed on the
      member's tag and names no one, holding `{ email }`), which a move points
      at its target, where a stale delete would lose the code until the target's
      next save. The fenced store's `delete` throws on any key of these four
      kinds (`customer/`, `credit/` and `cart/` under a hash, `member-id/` under
      any code), so a missed caller fails its tests. (2026-12-16, from
      `job-rename-15`: a cart was a delete after the fence, which a stale run
      could land on a new account's cart.)
    - **A tombstoned member code** belongs to no one. `customerByMemberId`
      (lib/records.mjs) reads it through `isTombstone` and answers null, so a
      scanned tag finds no member. `indexMemberId`, run by `saveCustomer`,
      `createCustomer` and `swapCustomer` after each write, writes `{ email }`
      over it only for a record that holds that code, as it would over a missing
      entry, so a merge's target that took the code points it at itself again.
      `ensureMemberId`'s create-only claim fails on it, so a code once ended is
      never drawn for anyone else. (2026-12-16: the key and its readers were
      unsaid.)
    - **A tombstone** is exactly `{ tombstone: true, at, by }`, `at` its ISO
      time and `by` the job's name, under the key it ends. It holds no address,
      no id and nothing personal. `isTombstone(value)`, true only when
      `value?.tombstone === true`, reads it as absent, and every read of the
      three kinds goes through it: `findAddressed`, which then returns null
      without trying the old keys, `listLatest`, which skips it, and every raw
      `get` or `getTagged` of those keys, the backup's count included. A writer
      that meets one acts as on no record and writes over it: `saveCustomer` by
      its `set`, unchanged, and `swapLedger`, `createCustomer` and each caller
      of `swapCustomer` by a swap on the tombstone's etag where it would have
      created. A tombstone replaces only a record that stood: where no
      customer record, ledger or code entry stands, a job writes nothing
      there. The deletion's `close` makes a closed ledger at an address
      with none, and that ledger ends as a tombstone like any other.
      (2026-12-16: unsaid.) A cart's tombstone reads as no cart through
      `findAddressed` (`getCartOf`), the merge's raw read of `cart/<fromKey>`
      through the predicate, and `saveCart`'s `set` writes over it unchanged. An
      empty cart was weighed and left: `saveCartFor` keeps a stored cart whose
      `savedAt` is not older than the one sent, so an empty cart stamped with
      the job's time would beat a new account's carried guest draft, and one
      stamped 0 would read as a cart to the carry steps. No sweep or expiry
      touches carts. No other key holds the shape. Tombstones are
      never swept, since a sweep's delete would open the same window. Each is
      one small key per address a job ended, under the hash that the
      `forgotten/`, `deletion-followed/` and `merge-log/` marks already keep, so
      it tells nothing they do not.
    - **Deletes after the fence,** each harmless when stale:
      - old forms of a key (#758, hashed keys): nothing has written one since
        the hashed keys came
      - a key named by its own id (`support/<hash>/<id>`, `messages/<id>`, an
        order's or a checkout's index entry, a session or sign-in link and its
        index entry, keyed by token): the job lists before it fences, so a stale
        delete takes only keys that stood before the takeover, and a new
        account's are new ids. A stale `create` can make an order's index entry
        again after its delete, over an order since re-addressed or scrubbed, so
        an index entry proves nothing alone: see the deletion's criterion 30,
        order index entries (2026-12-16)
      - a rate key under the address (`change-rate/<address>`,
        `rate/giftcard/<address>`): a new account there writes under the same
        key, but the worst a stale delete does is lift that account's limit
        early once, and nothing of anyone's is lost. The key is named by the
        address in full, so it must not outlive the job, which rules out a swap
        to an empty value. Hashing the rate keys would allow that swap, and is
        left for a later change. (2026-12-16: the same day this ended a rate key
        as `{ times: [] }` by a swap, which kept the address as a key for good.)
      - the jobs store: the job's record, its party locks and its marks, which
        the base and lib/move-party.mjs guard
      (2026-12-16: carts were listed here, and a stale delete could reach a new
      account's cart.)
    - **What slips through.** An outside service cannot be fenced, so a read of
      the claim just before each call narrows it. A stale swap lands only where
      nobody wrote since its read, so the worst it leaves is a mark whose job is
      over, which its readers heal (the merge's criteria 35 and 36). A drop ends
      the record by swap before its last read of the store.
    - **A call that cannot be undone is always recorded.** A run fenced between
      an outside call's success and its record must lose nothing a rerun cannot
      rebuild. In the fenced jobs every call is repeated under a key from the
      job's record, and its repeat is answered as done, so the takeover repeats
      it and records it: the rename's `resend`, `square` and `notify`, the
      merge's `resend` and `square` (a Square customer delete answers a deleted
      id as done), and the deletion's `square-profiles`, `email` (the same codes
      from the seed and the secret, under the same `Idempotency-Key`, with
      `again` and `secret-changed` as written), `kept-email` and `resend`. None
      moves money: the deletion's money steps, `numbers` and `cards`, are store
      writes keyed on `C`, which the takeover makes itself. A call that takes
      money or makes what no repeat can read back (a payment, a capture) must
      stay recordable by the run that made it, so its job does not take the
      fence. A new outside call in a fenced job that fails this is a change to
      this property, its test first.
    - **Checkout and the card send do not take the fence.** Their takeover was
      designed, tested and reviewed in their own phases (checkout's "The fence
      for a takeover" and its criteria 16, 17 and 40, the send's hold and
      count), and they run exactly as before the fence, the reference being
      round 4 (`1b471d6c6`), which already holds the rename's and the
      merge's closed-address checks in checkout (rename 35, merge 17 and
      35). A test says so: their store reads and writes for one flow, and
      their takeover worlds, equal round 4's, as the tests' author measures
      them there (the implementer's counts: 58 reads and 32 writes for a
      card checkout, 66 and 34 for a gift card checkout, 130 and 32 for a
      card send, the 66 as the tests' author measured it). (2026-12-16: this
      gave 67 for a gift card checkout, the count before the heal check
      shared the spend's read, and before that said "byte for byte as
      landed" and gave counts from `origin/next`, which has neither the
      rename nor the merge.) No stale-run hole in either is known. One
      found becomes its own piece of work, tests first. (QA's `qa-ctake`:
      fenced, a checkout's first run, held past its lease after the money
      was taken while its takeover was cut, recorded no order, in 109 bad
      worlds against today's 96.)
    - **The cost is accepted,** since the fenced jobs run on a farm command a
      few times a year, and no cheaper bound keeps the proof: a skipped fence
      leaves the stall it guards. A fenced write costs at most two reads beyond
      itself (its record read and the fence), an outside call one, and a lost
      swap one more of each. The tests hold that as the ceiling: one flow's
      reads, fenced, are at most the same flow's reads with `fence: false`, plus
      twice its writes outside the jobs store, plus its outside calls, plus
      twice its lost swaps. (QA's counts at `d450cfb47`: a merge 215 reads and
      65 writes, a rename 173 and 62.) The unfenced flow is the same job
      rebuilt as `defineJob({ ...job, fence: false })`, the one supported
      way to measure it. (2026-12-16: unsaid.)
    (2026-12-16, from security's fifth look at pull request #1081, Move the
    merge onto the job base: the fenced `set` fenced before it read, which let
    `m15` through, a delete was a guarded swap and then a delete, which let
    `m14` through, and a job's first write to a record it had not marked was
    said to be beyond any guard. From QA's fifth look: the fence wrapped every
    job, checkout and the card send included, which `qa-ctake` broke, and named
    no rule for calls or cost. From the fourth look the same day: "Losing it"
    fenced only the job's own record.)

Each job then tests only its own steps: that `start` refuses or ends
what it should, that `recall` and `adopt` rebuild what they should,
and that each step repeated after a cut converges, through
`everyCut`, so a job's test is its setup and its `check`. That leaves:

- **rename:** its 19 criteria (Email change and the farm's rename).
- **merge:** its 14 criteria (Merge).
- **checkout:** its 41 criteria (Checkout), and round 2's R2-1 to
  R2-5 (test/job-checkout-3.test.mjs). (2026-12-15: this said the
  holder saved before the spend, and another account's hold given
  back, which criteria 12 and 13 now hold. 2026-12-16: this said 36.)
  Owed, blocking the release and not the landing: a recording of
  PayPal's GET `/v2/checkout/orders/{id}` after a capture, status
  `COMPLETED`, which turns on the Venmo parts of criteria 15, 20 and
  31 (Venmo's captured read).
- **deletion:** its 21 criteria (Account deletion and its gift
  cards).
- **giftcard-send:** for each `via`, after every cut: one email, the
  same code under the same key, one count, the scrub, the open mark
  and the order's close. A sixth card to one inbox takes the hold
  branch with one `giftcard.held` alert, and the farm's send of it
  counts nothing. The legacy mid-send card parks `maybe-sent`, and a
  passed park sends one new code.
- **giftcard-issue:** one card per sale after every cut.
- **refund:** its 18 criteria (Refunds), criterion 2 one test per
  path and payment mix.

(2026-12-16: these four lines named a few cases each, and the
criteria in each section now hold them.)

The 23 criteria tests staged in `lanes/ledger-followups` for #1044,
by phase. Files: refunds (R), moves (M), attempts (A), deletion (D),
and the single files named. Rewording goes to a tests' author, never
the implementer.

- **Phase 2, giftcard-send:** D19 and D21c stay. Every test of step 4
  of #1029 on the send, the count, the hold, the farm's send and the
  order's close stays as it is: the job changes no word, log line,
  alert or limit they check. New tests, each named for its behavior:
  - each of the four callers runs the job with its `via` and its own
    check: the jobs at 8 AM, payment at any hour, the farm on a held
    card, and the count without a send
  - each, cut at every write and run again, ends with one email, one
    count, the same code under the same key, and the order closed
    once
  - a held card's branch writes its four parts and alerts once
  - the legacy mid-send card parks `maybe-sent`, and
    `giftcards send --resume` sends one new code
  - a site with no code secret parks `no-secret` and counts nothing

  In test/alerts-guide.test.mjs, "has no entry for a kind nothing
  raises" rejects the `GUIDE` entry `defineJob` requires for each of
  a job's `parks`, which no literal `alert(` call raises. The tests'
  author changes that expectation with phase 2's tests, so it counts
  the kinds each job's `parks` can raise.
- **Phase 3, rename:** M3 stays, and M6 while the legacy reader
  stays. M4 is reworded: a rename cut at any write leaves no mark and
  no record once run again, the re-signup refusal kept. M5 is
  replaced by the claim: the second rerun steps back and changes
  nothing, and every grant ends at the new address once. Test 21 of
  test/giftcards-ledger-moves.test.mjs expects a failed copy to thaw,
  and its author changes it to "stays frozen and resumes".
- **Phase 4, merge:** R2 is replaced (the orders move with the ledger,
  strays repaired), and R7 stays (`resolveLedger`). The merge
  criteria 7 to 10 hold R2's replacement.
- **Phase 5, checkout:** A8 stays, and A10 through the legacy
  `attempt/` reader. A9 is reworded (`state.holder` is
  `addressHash(PAT)`), and A11 reworded to name no kind of balance.
- **Phase 6, deletion:** D14 to D18, D20 and D21a stay. D21b is
  checked: a missing secret now parks the job and answers with the
  final message. The tests in test/forget.test.mjs that expect "try
  again" for Square or the gift cards go to their author, who changes
  them to the final message.
- **Phase 7, refund:** R1 widens into criterion 2, one test per path
  and payment mix, and criteria 5 to 8 hold the rest it named. R12
  stays. A test expecting a cancel's email to name only the part
  refunded before a failure goes to its author, for criterion 10.
- **Any phase:** 13, 22 and 23 (the fake, no expiry, the ledger) stay,
  off the base.

## Build order

Each phase lands alone with the suite green and removes the
hand-rolled code it replaces, so no job runs two mechanisms.

1. **The base:** lib/job-base.mjs and its six files, `maskText` and
   `recordSafe`, the test kit, the `resumeStalled` step,
   `bin/nff jobs stuck|resume|drop`, and the base tests. No job yet.
   Revised on 2026-12-15 by this contract (Changes).
2. **giftcard-send.** No money moves, and it has every kind of step
   (a seed, an outside step, a branch, a park, an `adopt`). It is no
   longer the jobs run's alone: it reaches checkout through the count
   before the answer and the send after it. A fault there delays an
   answer or an email and moves no money, which still leaves it the
   least at stake. Rename, next, moves ledgers.
3. **rename,** with the email change's re-ask, its `adopt`, the step
   pieces of lib/credit.mjs (`freeze`, `copyInto`, the swap) exported
   for the job, `movingBy` on the freeze, and `landMoves` running the
   move's job. It removes `thaw`, the `renamedFrom` mark and
   `tellStuckMoves` for job freezes.
4. **merge,** with `resolveLedger` and `migrate stranded-credit`.
   Refunds and deletions both build on it. It removes
   `mergeCustomer`'s order as the resume driver.
5. **checkout,** with its steps, `recall`, `adopt`, `placing/<key>`
   and today's wait around `runJob`, and with `rescueCheckout` on the
   job. Independent of 3 and 4, so it may land beside them. It leaves
   the base's form without steps unused, so the phase removes it
   (`claimJob`, `saveJob`, `endJob`, property 23) and the lines that
   name checkout as that form. (2026-12-15: this said checkout was
   built on `saveJob` and `endJob`.) The removal of those three and
   property 23 waits for the base's own tests, which call them, to be
   revised by their author (2026-12-16: this said phase 5 removed
   them).
6. **deletion,** which runs move jobs in `land` and so comes after
   3 and 4. It removes `finishDeletions` and the "try again" answers.
7. **refund,** the riskiest money path, last: it returns money on
   every path, has the most combinations to test, and uses
   `resolveLedger`. By then the base has run four jobs on staging. It
   removes `refunding/<id>` and the per-run stamp, and leaves the
   seam for gift cards step 5.2 (Refunds). (2026-12-16: items 3, 4, 6
   and 7 named no removals.)
8. **giftcard-issue,** optional for this release.

## Jobs outside this release

From a sweep of `netlify/functions/` on 2026-12-15, line numbers
approximate, for one issue. Each is a multi-step job that should move
onto the base.

Money:

- **Order edits** (lib/edit.mjs `applyEdit`, about 470): two edits at
  once both charge, and a crash after the payment leaves stock, Square
  and the email undone.
- **A round's reward** (lib/rounds.mjs `settleReward`, about 256): its
  `settled.pending` claim never expires, so a crash leaves the reward
  ungranted or unrecorded for good.
- **A refund made elsewhere, then the close** (square-webhook.mjs and
  paypal-webhook.mjs into `closeRefunded`): a crash between the record
  and the close leaves a refunded order open, and redelivery is
  `repeat`, which skips the close.
- **The customer's cancel fallback** (lib/account.mjs `cancelOrder`,
  about 288): no guard, so two at once restock twice and a crash
  leaves the farm untold that a refund is owed.

Customer-visible:

- **A cancel after its refund** (lib/admin.mjs `cancelOrder` and
  `closeRefunded`, after `moveStatus`): a crash leaves stock, the
  Square fulfillment and the customer's email undone, and no job
  looks again.
- **A farm order** (lib/farm-orders.mjs `createFarmOrder`, about 371):
  a retry after the save skips stock, the customer and the group join.
- **An order's indexes** (lib/records.mjs `indexOrder` and
  `deleteOrder`): a cut leaves an open order off `open/` or an
  account's list.
- **A missed delivery's move** (lib/admin.mjs `markAttempted` into
  `moveDelivery`): a crash after the mark never moves the delivery or
  updates Square.
- **A round's change to an order** (lib/account.mjs `applyChange`):
  a crash leaves Square stale, and a retry emails twice.
- **A round's rollover** (lib/rounds.mjs `closeRound`, about 175): a
  crash mid-loop strands the remaining orders.
- **An amend** (lib/amend.mjs `applyAmend`, about 424): Square changed
  and the record not, with no out-of-sync flag.
- **An invite** (lib/invites.mjs `finishInvite`, about 285): the
  invite spent and no perk granted.
- **A sign-in** (auth.mjs verify, about 158): the token deleted before
  the session, cart, invite or join, which a crash loses.
- **A Farm News sign-up** (lib/news.mjs `confirmSubscribe`, about
  365): a crash after the token's delete loses it, one after the
  opt-in loses the welcome.
- **A member code** (lib/member-id.mjs `ensureMemberId`, about 74):
  a crash after the swap never queues it for Square.
- **A drift notice** (lib/drift.mjs `checkOrder`, about 248): the
  signature claimed and the farm never told.
- **An alert** (lib/health.mjs `raise`, about 151): the hour's mute is
  written before the send, so a crash mutes it unsent.
- **A send and its ledger** (lib/mail.mjs `sendMail`, breaker `trip`):
  a crash after Resend accepts trips the breaker and stops all mail.
- **The jobs run itself** (lib/jobs.mjs `runJobs`): the scheduled run,
  the staging toolbar's and the CLI's can overlap and do daily work
  twice. One claim per run would end it.

Tidy-up:

- **Audience sync** (lib/news.mjs `syncAudience`, about 861): a
  `forgotten/` marker outlives its delete.
- **An invite's link** (lib/invites.mjs `addInvite`, about 122): an
  invite with no link.
- **The breaker's flush** (lib/breaker.mjs `flush`, about 520): a
  crash resends.
- **Closing in Square** (`fulfillOrder`, the jobs' close): the Square
  order left open and unflagged.
- **Membership logs** (`joinGroup`, `setCustomer`, `removeMember`):
  the change saved and its log line lost.

Five more need a compare-and-swap, not a job: stock `adjust` and
`setCount` (lib/stock.mjs, about 185), the plain-set customer
writers, `requestReturn`, maintenance `setState` and `rotate`, and the
health counters.

## Open choices

Answered by James on 2026-12-15, in the body of #1044 (Resumable jobs
follow-ups). (2026-12-16: A, B and C were asked here, and D was the
coordinator's.)

- **A. Work cut short finishes itself:** yes. The farm hears only when
  it cannot finish, and no customer is told a new story about a retry.
- **B. The customer's lines for a deletion:** his final message for a
  deletion the site holds unfinished, exactly as written, and "Your
  account is already being deleted." for a second request.
- **C. A new refund while one is unfinished:** an error, nothing
  happens, and the farm handles it by hand until per-item refunds
  ship.
- **D. Checkout steps back at once:** overtaken by phase 5, which
  keeps today's wait.

For the owner:

- **H. The deletion email his final message promises.** A deletion
  with no gift card money sends no email today. When one cut short is
  finished later, the job sends: subject "Your North Foster Farm
  account was deleted", body "We deleted your account, as you asked.
  If you have questions, get in touch." (a) Approve this wording, (b)
  give other wording. Recommended: (a).
- **I. An email change cut short after the new address is reserved.**
  The jobs finish it within 15 minutes, but today's answer, "We
  couldn't change your email address. Continue using your current
  email address...", would tell the customer the opposite. (a) Answer
  as changed once the new record is written, (b) keep today's words.
  Recommended: (a), since every later step resumes and the account
  page shows the new address.

For the coordinator:

- **E. The card sale this release.** Phase 8 closes nothing new.
  (a) Build it now, (b) list it for later. Recommended: (b) if the
  release is waiting, else (a).
- **F. Legacy readers.** Remove each one release after this one, once
  staging's jobs report none of its records. Recommended: yes.
- **G. Typing the key back for `jobs drop` on every context.** The
  confirmation asks for the job's key on staging and development too,
  since a drop leaves money where it went. Recommended: yes.

## Changes

- 2026-12-15, phase 1: the base split into `job-record.mjs`,
  `job-run.mjs` and `job-sweep.mjs`, each under 300 lines.
  `recordSafe` guards the key, subject, state and `out`, and
  `maskText` the error text and alert detail. Generic guide entries
  live in lib/job-guide.mjs. `standsAt` and `live` exported for
  `jobs stuck`.
- 2026-12-15, the coordinator's rulings on the base's tests, now in
  the body: the `jobsCommand` seam and an injectable clock for the
  sweep's budget, a lost answer as a throw settled by reading back,
  `refused-late` and `tries` parks, `release` on a refusal from
  `start`, and guide entries by job, then by reason.
- 2026-12-15, after the reviews of pull request #1064 (Add a shared
  base for resumable jobs): `matches`, `adopt`, `hand`, `End`, `rerun`
  and `parks` added. Every ending writes under the claim first, and a
  record ends by a terminal mark before its delete. `clock` and `now`
  are functions, read at each use, and the sweep's ages run on
  `clock`. A money step is marked started before it runs. `ctx.state`
  is frozen. Words checked before any write. The code rule, by the
  coordinator's later ruling, skips 43-character base64url runs as
  hashes and catches any case, a shown code and a code after a
  separator, which replaces the case-sensitive, standing-alone check
  of ruling 4. The address rule
  catches `%40`, a fullwidth `＠` and any domain. A recall that
  mismatches parks, one that throws counts a try, and an unknown job
  is told once. `jobs drop` lists what stays and asks for the key, and
  `jobs resume` clears a park only by running. The sweep's report
  reaches `runJobs`'s summary. Alerts carry the guide's cause and no
  error text. A job with `abandon` is never told stuck. The refund
  maps a second amount to `other` and a processor's refusal from the
  CLI to `End`.
- 2026-12-15, the second round on pull request #1064 (Add a shared
  base for resumable jobs): the base's words, its three classes and a
  run's options moved to `job-words.mjs`, a fourth file, so each file
  stays under 300 lines, and `recordSafe` to lib/mask.mjs beside
  `maskText`. A `Refuse` drops a detail that fails `recordSafe` as
  `Park` and `End` do, since a late refusal parks with it. The sweep
  renews an ended record's mark before its delete, so no claim
  replaces the record in between, and a claim alone keeps `updatedAt`,
  so the sweep's own look never makes a stuck job seem fresh.
- 2026-12-15, the second reviews of pull request #1064 (Add a shared
  base for resumable jobs), security's and QA's:
  - A run never deletes. A record ends by its end mark, which the
    next claim swaps over at once, and only the sweep deletes, behind
    a `clearing` mark that holds claims off for `CLEARING_MS`, one
    minute, its deletes capped in time. This replaces the 10 s wait
    and the sweep's renewed mark. `jobs drop` writes the mark.
  - The fence: `ending` is written before `release` or an abandon
    runs, and no step runs after it.
  - `End` before money runs `release`. `End` after money is only for
    a job that plans from the outside world, so the refund now parks
    `processor-refused` on every runner.
  - A shown code is a code inside a hash too.
  - One recall rule, `recallFor`, for the sweep and `jobs resume`.
  - The subject is fixed when the record is made.
  - A rerun given `--resume` passes a park, which sets `tries` to 0,
    and every guide step that runs a job again names it.
  - `ctx` gains `clock` and `opts`, for a job run from a step.
  - A job without steps is checkout's form. `adopt` runs while state
    is null. A job's `parks` lists no generic reason. A step may
    return an outside service's refusal as its outcome only where its
    job's section allows it. The address rule masks the address alone.
- 2026-12-15, the coordinator's rulings on the second reviews, in the
  body: `saveJob` and `endJob` ship with the base in phase 1. An
  `End` after money planning from outside records is a rule for a
  job's author and its own tests, which the base does not check. An
  address written with `%40` or a fullwidth `＠` is masked so that
  neither part survives, its exact form not fixed. The base's run
  split again, into `job-end.mjs` (how a run ends) and
  `job-recall.mjs` (a run from the record alone, with `resumeJob` for
  `jobs resume`), and the capped delete is lib/store-deadline.mjs's.
- 2026-12-15, the third reviews of pull request #1064 (Add a shared
  base for resumable jobs): `terms`, the request's own asks beyond its
  subject, are written when the record is made, and nothing restarted
  from `recall` does more than they say. The refund keeps its amount,
  edit key, reason and source there, and the rename whether to notify.
  `release` and `abandon` act only on holds tagged with their
  record's `createdAt`. Checkout fences its own request path.
  `adopt` may not mark a money step done. A due abandon runs on a
  parked record. A lost claim counts in `left`, and `--resume` resets
  `tries` only with a park.
- 2026-12-15, the fourth reviews of pull request #1064 (Add a shared
  base for resumable jobs): a record past its money is never
  abandoned. Due for abandon, it parks `refused-late` and the farm is
  told once, and the guide entry says what to do. Terms are held to
  the record's rules. Holds made before the base carry no tag, and
  the checkout and deletion phases say how they are given back.
- 2026-12-15, phase 2 drawn against step 4 of #1029 (Gift cards) as
  landed: `giftcard-send` carries all four callers (the jobs run, the
  count and the send at payment, the farm's send) by `terms.via`, with
  the count, the hold as a branch of steps, the scrub, the open mark
  and the order's close as steps. Its key is today's, by `codes`. An
  `adopt` parks a send begun before the base `maybe-sent`. The base
  gains `ctx.passed`, so a step can tell a passed park from a retry.
- 2026-12-16, phase 5 as built (checkout on the job base):
  - A step may name `before`, which the base runs on its first run
    only, before it marks an outside or money step started. Checkout
    settles a kept record there, so a superseded record never marks
    `pay` started.
  - A job's `recallAfter` holds the sweep's recall until the record's
    last write is that old. Checkout's is `PAGE_GRACE`.
  - A spend writes the record's `createdAt` as `tag` on every ledger
    line of the order, levelling and tagging an untagged hold, and a
    give-back restores only lines that carry it (`giveBackTagged`).
    The tags are dropped once the order is recorded, so a recorded
    order's lines keep today's shape.
  - `placing/<key>` in the orders store holds the order `ready`
    drafted, for `pay` and the sweep's `recall`. It goes when the
    order is recorded, and the jobs delete one past `CHECKOUT_TTL`
    only once its job has ended.
  - A request meets its submission's job before its own checks when
    the job is kept and its order recorded, its `pay` started, or it
    is parked, whatever the session: the order is answered, `pay`
    settles, or the park answers 503. A run that would start afresh
    goes back to today's checks. `pay` that finds its order recorded
    on a rerun ends `already`.
  - A covered order has no processor payment to look for. Unless its
    order is recorded, a rerun finds nothing and settles, and a
    request then spends and records it afresh.
  - `claimJob`, `saveJob` and `endJob` stay, with property 23:
    the base's own criteria tests call them, so build order item 5
    waits for those tests to move.
- 2026-12-16, round 2 of pull request #1078 (Checkout on the job
  base), as built:
  - Checkout parks `unrecorded` when Square or PayPal holds a payment
    the site cannot record: a found payment whose record cannot be
    written, on a run of the jobs or the farm's, or one that does not
    match the order. The holds stay. The stranded-credit sweep skips
    the orders of these parks (`heldForPayment`), and the sweep never
    abandons a record parked for one of its job's own `parks`.
  - A checkout's `placing/<key>` goes the moment its job ends, by any
    road, and the jobs keep a Venmo checkout while its job is kept.
  - `pay` keeps in memory where it stands (before its request left,
    out, answered, or begun by an earlier run), which decides the
    site's own failures (criteria 37 to 39). Square's payment and
    PayPal's capture each leave only after `ctx.renew()` answers more
    than their cap and 2 s. A request stopped there answers 503 as for
    an unreachable processor and does not run again.
  - `facts` reads the placing copy or the Venmo checkout, and a
    recorded order for its payment. An alert's values keep a masked
    address's stars: bold is two stars with no third beside them.
  - The fake Square's payment ids carry 20 characters, so none reads
    as a gift card code and is hidden in an alert.
- 2026-12-16, round 3 of pull request #1078 (Checkout on the job
  base), as built:
  - A payment a later attempt's own look finds (`payWithSquare`, and
    `startVenmo` for an earlier Venmo capture) marks `pay` answered,
    as one its own request brought back. A failure after that keeps
    the holds: a request answers criterion 38's 502 and the record
    stays, and a run of the jobs or the farm parks `unrecorded`.
  - A request that finds a payment under other terms never ends the
    record. Before it is checked it yields (property 35). Its full
    run carries the record on: it prepares the request's order as
    `ready` does, then pays under the request's keys, whose look
    finds the payment against that order. What `prepare` refuses
    there parks `unrecorded`, since the payment is in. (Round 2 ended
    the record `superseded` for a fresh one, and a cut between the
    two left a paid order with no record or with no `placing` copy.)
  - Every run with the key passes an `unrecorded` park: `place` runs
    the job once more with `resume`, and the jobs run passes each
    such park before the stranded-credit sweep lists the rest
    (`passUnrecorded`). The run records against the order the park
    kept, read again from Square or PayPal by that order, not from
    the park's detail. A request that fails there answers 502 and
    parks the record again, so its holds stay skipped. A run that
    passes it and finds no payment parks it again too, the holds kept
    until the farm drops the job.
  - The alert's amounts read as dollars, as the farm's order notice
    writes them. A value set into an email's words (an alert's detail,
    the out-of-area address) has its stars kept apart from the bold
    marks, so a bold span is bold whatever it holds and a masked value
    elsewhere shows its stars as typed.
  - A recorded order's hold tags go after its answer. A failure there
    is a try of the job, and whatever finishes it (the retry, the
    sweep, `jobs resume`) meets the order recorded and clears the
    tags before it ends `already`.
- 2026-12-16, phase 3 as built (email change and the farm's rename):
  - lib/account-move.mjs holds what the rename shares with the merge:
    `refuseVenmo`, `readdressOrders`, `moveSupport`, `moveAuth`, the
    ledger's three steps by `ledgerSteps(movingBy, ends)`, the
    `orders`, `support`, `auth` and `cart` steps, `outsideStep` for
    Resend and Square, and `landMove`, which `landMoves` calls for
    each move it lands.
  - lib/credit.mjs exports `checkFreeze` (the freeze's checks, read
    only), `freezeLedger`, `copyLedger` and `dropMovedLedger`, and
    `finishMove` for a freeze no job finishes. (2026-12-16: this named
    `mergeLedger`, built from the same pieces, which the merge's
    criterion 38 removes.)
  - An outside step's error words go to the report and, masked, to
    the log. The state keeps only "not reached", since a record may
    hold no address, masked or not.
  - `orders` writes the new address's index entry on every run: a
    run cut between an order's change and its index finds the order
    changed, which writes nothing.
  - The base sweeps records only, so the jobs run adopts a record
    marked `renamedFrom` itself (`renamesAdopted`, before
    `resumeStalled`).
  - `tellStuckMoves` leaves a job's freeze (`movingBy`) to its job,
    and drops a told freeze's mark once its ledger is no longer
    frozen.
  - `renameCustomer` also takes `notify` and `clock`, and maps the
    job's refusals to today's words by reason (`no-customer`,
    `taken`, `venmo`, `frozen`). A finished rename logs one masked
    `customer.renamed` line.
  - A run cut after `drop-record` deleted the old record, before its
    done mark, cannot be recalled: the old address is gone from both
    records. The base tells it stuck, and the farm's rerun ends it.
  - Until choice I is answered, the customer's link cut short or
    busy is answered "change-failed", today's words.
- 2026-12-16, round 2 of pull request #1079 (Email change and rename
  on the job base), as built:
  - `record` writes through `createCustomer` (lib/records.mjs), the
    store's `create`. A create that loses reads the winner, and only
    this job's own copy carries on.
  - `adopt` compares the marked copy with the record at the old
    address before it takes anything on. With no match it clears the
    mark and throws `Park("stale-mark")`. A mark with no old record
    is cleared by `adoptRenames`, which raises the same alert under a
    mute for the new address, since no job can be keyed without the
    old address.
  - `recall` answers `{ end: "unstarted" }` for a record whose
    `record` step is not done, after `recallAfter` (10 minutes). The
    base writes the end mark under its claim with no alert, and does
    not run `release`: no step is done, and there is no input to give
    it.
  - `drop-record` is marked `outside`, so its start is written first.
    It moves the cart unless the new address has one, then deletes
    the old record. (2026-12-16: this said it then ran `finalPass`
    for what was made at the old address since. Round 3 removed it
    for the closed-address rule.)
  - Each park's alert carries the job's `facts`: both addresses,
    masked, where a customer record still holds each.
  - A customer's gift card claim at an address whose own ledger a job
    holds frozen (`movingBy`) answers today's `MOVING` words (409)
    before anything is claimed, as a spend does (criterion 24). The
    card is added at the new address once the job has moved the
    ledger. A freeze no job holds, from before the base, is followed
    as before, and so is the farm's `giftcards claim`.
- 2026-12-16, round 3 of pull request #1079, as built:
  - lib/closed-address.mjs holds the closed-address rule: `closedBy`,
    `currentAddress`, `movingInto` and `refuseClosed` (the busy
    words). It imports only lib/address-key.mjs, so lib/records.mjs
    and lib/news.mjs can use it.
  - `record` moves only the session that followed the change's link.
    `finalPass` is gone.
  - From `freeze` until `drop-ledger` the target ledger carries
    `movingFrom`, and a spend or claim at either address gets the
    moving words.
- 2026-12-16, round 4 of pull request #1079, as built:
  - `movingFrom` holds the old address's hash. `balanceOf` is 0 on a
    ledger marked `movingTo`, `movingFrom` or `closing`, and
    /api/me shows no ledger at an address a job is moving into, so
    the account page shows $0 at both addresses in the moving band.
    (2026-12-16, round 5: this said "a page", which the group page
    and a claim's answer were not, since they read `creditBalance`.)
  - `bin/credit-grant.mjs` and a round's reward grant at
    `currentAddress`, so a grant in the moving band lands at the new
    address.
  - A `hosts` step after `cards` sets a group's host to the new
    address and writes one `host.set` line, found again by the audit
    log on a rerun.
  - Every park's alert names `bin/nff jobs resume rename <key>` as
    its rerun, never `customers rename`.
  - `record` writes `renamedBase` on the new record with it: a hash
    of each field it copied. The doc's `state.base` lives there, so
    the hashes and the copy land in one write. `drop-record` carries
    a field only the old record changed by those hashes, a
    withdrawal by criterion 34, and clears `renamedBase` with the
    other marks.
  - `drop-record` moves the cart before it writes `renamedEtag`. A
    delete that fails with the old record still there takes
    `renamedEtag` off first, so the rerun reads the old record as
    Pat's. A write whose answer is lost is read back and counts as
    made, but for the delete, which stops the step for `recall`.
    A record at the old address with another etag is Pat's only when
    its birth (`createdAt` and first consent event) matches the new
    record's.
  - `auth` moves a Farm News confirm link marked `spent`, and
    `confirmSubscribe` answers `expired` for a spent link or a
    closed address, before it spends the token.
  - The writers of criterion 35 resolve or refuse a closed address:
    `unsubscribe`, `resendLeft` and Resend's webhook withdraw at the
    current address, and `createFarmOrder` writes there. An order
    typed with a closed address (`customer.typed`) has
    `touchCustomer` stamp only `lastOrderAt` on the account at the
    new address, filling no name or phone, and its Farm News box
    subscribes no one. `allCustomers`, the audience sync's leftover
    contacts, `sendOwedWelcomes` and `syncMembers` skip it. The
    import, `audience remove`, `audience apply`, `customers set`,
    the address decision and both perk commands refuse it with the
    busy words.
- 2026-12-16, round 5 of pull request #1079, as built:
  - `creditBalance` is what a page states: 0 for a ledger marked
    `movingTo`, `movingFrom` or `closing`, and for one a rename's
    frozen source moves into (`movingInto`). /api/me, the group page
    and a claim's answer read it, so each shows $0 at both addresses
    in the moving band. `heldBalance` is the entries' true total, for
    the farm's grant and void lines, and `groups credit` prints true
    totals, with `moving here from another address` on a target.
    `credit grant` and `groups credit --void` call `refuseMoving`
    first, refused in the band with `LedgerMoving`'s words. The
    card-added email states the balance its claim's grant left,
    passed from that write. A claim's cap check reads `capBalance`:
    the account's gift card money and, in a rename's window, the old
    ledger's (`renameInto`, the job its tagged record names).
  - `setGroupHost` refuses a closed address with the busy words.
    `removeMember` resolves one to the new record. An order that
    typed one (`customer.typed`, or a farm order whose address
    resolved) joins no group. `sweepMadeCustomers` skips one. The
    Square reference queue finds its record by member id
    (`customerByMemberId`), then the current address.
  - lib/move-party.mjs holds the party check of the merge's
    criterion 27 for all three jobs: the live records keyed on the
    address, then every live rename or merge whose target is its
    hash, a record still in its own `start` and younger than the
    asker's aside. The rename's `start` refuses an old address that
    is a party with `running`, and a new one held by a merge with
    `taken` or by a deletion with `closing`. A new address another
    rename holds is left to `record`'s create.
  - `record`'s tag names its job as well, `renamedJob` (the
    record's key), since two renames started in one millisecond
    share a `createdAt`.
  - The freeze's mark on the target ledger is a compare-and-swap
    that refuses a ledger marked `movingTo`, `closing` or another
    source's `movingFrom`, and a refused mark thaws the source. A
    source marked `movingFrom` is blocked as a frozen one is.
  - `hosts` moves a host only while it is still the old address,
    so one the farm set in the window stands. A host already the new
    address is its own write whose line was lost, and gets the line.
  - A job may give a park's alert its own rerun row (`reruns`), or
    none: `stale-mark`'s alert offers no `jobs resume`, as its guide
    drops the job.
- 2026-12-16, round 6 of pull request #1079, as built:
  - Today's `customers merge` asks lib/move-party.mjs about both
    addresses before anything else, in the matrix's words: a
    deletion's address the closing words, a target moving out the
    moving words, a source a live rename moves from the rename's busy
    words, and any other party the running words.
  - Criterion 14: a rename whose old address holds a ledger or an
    order and no record answers "No such customer." in place of
    `already`.
  - `forgetCustomer` (lib/forget.mjs) asks no party check: its job's
    `land` step finishes the live move first (criterion 23. 2026-12-16:
    this said phase 6 would add one).
- 2026-12-16, pull request #1081 (Move the merge onto the job base),
  for the build:
  - `merge-log/<key>/<createdAt>` is a new stored record. List it
    where the orders store's log records are listed (the header of
    lib/group-log.mjs and the deletion's table of where the address
    is held), and give its commit this trailer:
    `Record-shape: merge-log/<key>/<createdAt>, the merge's audit line`.
- 2026-12-16, round 2 of pull request #1081, as built:
  - `customers merge` asks lib/move-party.mjs about both addresses
    before anything else, in the matrix's words, passing the merge's
    own live record as `self` so its rerun goes on. The job's
    `start` asks the same with its record.
  - `log` makes `merge-log/<key>/<createdAt>` with the store's
    `create`, masked by group-log's `masked`, with `perks` the
    count the run that made it moved and `resend` and `square`
    from `state`, kept there by the outside steps. A lost answer to
    the create is read back by the run's id. Its log line goes out
    only when the run made the record.
  - A parked merge's words name the park and the key, with no time.
  - `hosts` moves a host only while it names the source.
  - Criterion 28: `already` only with no record, ledger or order at
    the source and the same target. A record there starts a new
    merge, and a ledger or an order alone gets "No such customer."
  - The resend step opts the target out (`resendLeft`) when the
    source withdrew and no sync ran. The Square reference queue skips
    a code a merge's closed source holds.
  - Criterion 29: `refuseMergedAway` (lib/merge-job.mjs), called by
    `credit grant` and `giftcards claim --to` before anything is
    written, reads `merge-log/<hash>/` for an address with no record
    and no ledger, and finds the target by the record's ref among the
    customer records, so a scrubbed record names none.
    `--new-address` passes it.
- 2026-12-16, round 3 of pull request #1081, as built:
  - The party lock is lib/move-party.mjs `takeParty`, called first in
    the merge's and the rename's `start` under the job's record.
    `move-party/<hash>` holds `path` and `createdAt` of the record that
    took it, `job` its name and `role`, "from" or "to". A lost swap
    reads the holder once more, then is refused `running`. `start`
    reads its inputs only once it holds both locks. The read ahead,
    with no record, takes none. `freeParty` lets go in each job's last
    step (`drop-record`), in its `release`, and in `bin/nff jobs drop`.
    The read of live records counts, for a `start`, only a record that
    has begun a step: the tie by `createdAt` is gone.
  - A holder keeps its lock while a run holds its claim, or once it
    has begun a step. One that began nothing, with no run on it,
    moved nothing, and the next start takes its lock over. A rename
    into an address whose `record` step has not written, with no run
    on it, gives way to another rename into that address, whose own
    `record` step then makes the record or is refused `taken`, as
    before the lock. A `start` that throws after taking a lock lets
    go of what it took.
  - A source gone parks `source-gone` at every step from `group` on,
    an outside step checking before its start is written. Its alert
    offers no rerun. (2026-12-16: replaced by criterion 33, a merge
    that finishes without the source record.)
  - The plan's `shown` keeps each address masked as its two parts,
    since `recordSafe` throws on any `@` (Masking), and `facts` joins
    them, so every alert names both parties to the end (criterion 30).
    A record from before `shown` reads them as it did.
  - `recall` deletes its own locks before it answers `{ end:
    "unstarted" }` (criterion 31).
  - lib/closed-address.mjs `refuseClosed` takes the command's `now`:
    the busy words with a time only under a live claim, the parked
    words for a park, and the stopped words for a lapsed lease or a
    claim its run let go. Every farm command that meets one takes
    `now`, `customers set`, `set first= last=` and `delete` included,
    and the CLI's real time is its default.
  - Criterion 29's claim has its own words, naming the card.
- 2026-12-16, round 4 of pull request #1081, as built:
  - Base property 37 is `defineJob`'s `undroppable(record, stores)`.
    `bin/nff jobs drop` asks it after its live check and, given
    words, prints them alone and writes nothing. The merge gives
    criterion 32's words once `freeze` is done or a later step has
    begun, or, at `freeze`'s start mark, once the source ledger under
    its hashed key is frozen `movingBy: merge` toward the target,
    the target's is marked `movingFrom` the key, or
    `credit-moved/<key>` names the target. The rename gives criterion
    38's once a step after `record` has begun or `record` is done,
    or, at `record`'s start mark, once `customer/<subject.to>` holds
    its `renamedBy` and `renamedJob`. lib/credit.mjs `stuckMoves`
    now also lists a job's freeze whose record has ended or is gone,
    so `tellStuckMoves` tells one a drop or a late run left.
  - The `source-gone` park is gone. `start` keeps, beside the plan,
    the source's planned perks (one holding an address or a code left
    out as null) and its membership, so `perks` and `group` need no
    record. `hosts` finds the source by its hash. Every step from
    `freeze` to `cart` has a form for a source no longer held, keyed
    on its hash: the ledger steps do nothing but clear the target's
    `movingFrom` (lib/credit.mjs `dropMovedLedger` takes a null
    source), and `support`, `auth` and `cart` read
    `support/<hash>/`, the sign-in index and `cart/<hash>`, each
    sign-in record kept only while it names an address of that hash.
    `resend` and `square` answer `"not reached: the source address is
    no longer held"` without a call.
  - `recall` gives `{ from, into, fromKey }` once any step has begun
    and the source record is gone: `from` the frozen ledger's
    `email`, else an indexed order's customer address, each only when
    it hashes to the key, else null. The job's key and subject read
    `fromKey` first, so the rebuilt input fits the record.
  - `log` marks its line `sourceMissing` with `notCarried` when the
    source record is gone, the line naming the source masked from
    `shown` with its ref from the key once the address is no longer
    held. The run that made the line raises the one
    `job.merge.source-missing` notice, outside the parks, with the
    base's new `noticeOf`, which gives a park's alert its detail and
    options, and the kind written out, so the guide's scan sees it. Its
    `note` is the criterion's words with "the Resend contact" and "the
    Square customer" for the steps not carried, or "nothing".
  - A source gone before `freeze` began ends the merge `unstarted`
    with one notice saying nothing moved, by `recall` for the jobs
    run and `jobs resume`, and by `freeze`'s `before` for the farm's
    rerun (criterion 31). `recall` reads "begun" as any step's
    `startedAt` or `doneAt`, and the base gives it the run's `env`,
    `mail` and `clock` beside `resume`. Any end `recall` gives lets
    go of the locks first.
  - The jobs' credit notice waits, besides a move in its window, for
    a live merge whose `start` is saved, so a source gone before
    `freeze` leaves both ledgers as they were (criterion 31).
  - Criterion 34: `customers show` and `customers set` read a live
    merge by the command's `clock`, else its `now`, and `customers
    rename` from a live merge's source gets the merge's own busy,
    parked or stopped words by its clock.
  - `job.merge.tries` has its own guide, ending in `bin/nff jobs
    resume merge <key>`, since a merge past `freeze` cannot be
    dropped. `job.merge.source-missing` replaces `job.merge.source-gone`
    in lib/alerts-guide.mjs and docs/monitoring.md.
  - Criterion 27's hole: lib/move-party.mjs `takeOver` ends a holder
    still inside its `start`, its lease lapsed, `unstarted` by a swap
    on the etag it read, logs `job.ended` with the key alone, frees
    its other locks, then swaps the lock. A holder holds while its
    lease lasts, while it is parked, and once its `start` is saved,
    whatever its lease says. `underParty` reads its own record after
    `read`, and one ended meanwhile throws and frees its locks.
- 2026-12-16, round 5 of pull request #1081, as built:
  - Base property 38 is lib/job-fence.mjs. `contextOf` gives a job's
    functions every store but the jobs' fenced, its drivers' `fetchImpl`
    (globalThis's when none is given) and its `mail`. The fence reads
    the job's own record and throws `ClaimLost` once it has an end mark
    or its claim's `run` is another's. It compares `run` and not `n`:
    the run's own renew and step marks move `n` on while the context
    it gave a step still holds the claim it began with, and each claim
    gets a new `run`, so a `run` still the run's own is its claim. A
    `set` becomes a read and a swap on the etag read, or a `create`
    when the key is unwritten, and falls back to a plain `set` only
    after a second fence passes. A `create` or a `swap` that comes back
    false reads the fence again before the job tries anew.
  - `jobs drop` reads `undroppable` first, and one that throws refuses
    the drop with "The store could not be read, so the job was not
    dropped. Nothing changed. Try again in a minute." (a draft for
    James). After the end it asks `undroppable` again, the record now
    ended, and prints what it returns. The merge's answer for an ended
    record is the drop's heal: each of the two ledgers healed by
    lib/credit.mjs `healMarks`, logged `credit.mark_healed` with
    `by: "drop"`, and the criterion's words, "the ledger thawed" or
    "the target's mark cleared" for what each heal took back.
    `frozeHere` no longer catches a failed read.
  - Ledgers: `freeze` writes `movingRun`, the record's `createdAt`.
    `markTarget` reads the source, swaps the target's `movingFrom`,
    `movingBy` and `movingRun` in, and reads the source again. The two
    ledgers cannot be swapped as one, so a mark made as another run
    thawed or dropped the source is taken back by a swap guarded on
    that same mark, and the run stops. A crash between the swap and
    the take-back leaves a mark whose job is over, which its readers
    heal. `copyLedger` copies only while the source is frozen with this
    `movingRun` and the target holds this mark, and `dropMovedLedger`
    clears only this mark and deletes the source only after a swap of
    it, as read frozen by this run, comes back true. A ledger from
    before `movingRun` is matched as before. A freeze that finds the
    source frozen toward the same target by an earlier record of the
    job takes it over with its own `movingRun`.
  - `healMarks(stores, email, { by })` heals a ledger's marks whose job
    is over (its `movingBy` record gone, ended, or live under another
    `createdAt`): a target's `movingFrom` cleared unless the source is
    still frozen toward it with its entries copied there, and a
    source's `movingTo` thawed unless the target holds a copy. Each is
    a swap whose change is null once the mark is not the one read.
    `creditBalance`, `spendCredit` and lib/giftcard-claims.mjs
    `claimCard` heal a marked ledger first (`healIfMarked`), and
    `stuckMoves`, which the jobs run reads, heals every marked ledger
    before it lists the copied ones and the freezes from before the
    base. `getLedger` heals nothing.
  - `credit.moving_stuck` for a copied move carries `what`, the
    criterion's words with the job and the key, and `job` and `key`
    rows. `bin/nff jobs heal <job> <key>` is lib/credit.mjs
    `healMove` on `finishMove`, as a deletion's `landMove` is: with
    any entry at the target, the rest is copied, the source ends as a
    tombstone and the target's mark is cleared, logged
    `credit.healed`; with none, the marks are healed and the money
    stays at the source. A source closing with its account is refused.
    (2026-12-16: this acted only once every entry was there.)
  - Group lines the merge writes take a key from the record's key,
    `createdAt`, group and action (lib/group-log.mjs `audit`'s
    `once`), written by `create`, so a stale run's line lands on the
    taker's and adds none.
  - The `auth` step deletes the source's index keys whose record is
    already moved or gone, so a run cut inside it reruns to what an
    uncut run leaves. The rename's `recall`, ending a run cut between
    the old record's delete and the new one's unmark, clears that tag
    on the farm's `jobs resume`, so a stalled run's own unmark lands
    on a record already written. The jobs run does nothing more there
    (criterion 28), and the tag it leaves stays on the finished
    rename. Any end `recall` gives lets go of the party locks, as the
    merge's does.
  - Merge criterion 37 is the `cards` step after `orders`, in
    lib/account-cards.mjs `moveCards`: each card's `buyer` and
    `claimed` naming the source's hash, and each `pass/<code>` whose
    `email` does, moved by one swap each. A recipient stays as typed.
    The step keeps `cardsMoved: { cards, passes, run }`, and the
    `customer.merged` line has `cards` and `passes`, counted as `perks`
    is, for the run that moved them. The doc named no field: `cards`
    is the tests' author's name, and `passes` is beside it.
  - Rename criterion 39: its `cards` step is the same function by the
    old address as typed, the recipient included.
  - Rename criterion 38: `adoptRenames` meets a tagged record with no
    `renamedFrom` whose job record is gone, ended other than
    `finished`, or another's, while an account stands at the old
    address, clears `renamedBy` by a swap, and raises
    `job.rename.stale-mark` for the job's key with both addresses
    masked. Nothing else is written, and with the tag gone it is told
    once.
  - Merge criterion 33: the `source-missing` note lists the Square
    customer ids the orders now at the target name. The guide asks
    nothing by hand.
  - Merge criterion 35's outside calls: the fence reads the record
    before each fetch and each mail. The notice's mail carries the
    `Idempotency-Key` `job-merge-<key>-<createdAt>-<step>` (`freeze`
    for a source gone before it, `log` after), which lib/health.mjs
    `raise` takes as `idempotencyKey`.
- 2026-12-16, phase 6 (Account deletion), as built on the merge:
  - `land` finishes each live rename or merge the address is a party
    to, as lib/move-party.mjs `liveMoves` finds them, through that
    move's own job, before anything is deleted. `forgetCustomer` asks
    no party check of its own.
  - lib/closed-address.mjs `closedBy` finds a live deletion first, its
    `to` null. `refuseClosed` answers it with the `LedgerClosing`
    words (but for `show`), and the rename's and merge's `start` take
    the matrix's closing cells from lib/move-party.mjs.
  - The deletion scrubs `merge-log/` records by their `refs`, and
    criterion 29's `refuseMergedAway` reads past a record marked
    `forgotten`, so a deleted source is never refused as merged away.
  - `land` is step 1, an outside step since the 12:13 rulings (its
    start written first, so a park there shows it begun), and
    `square-profiles` step 2.
    `start` keeps no list: `land` reads the orders, the account and
    the hosted groups once the moves have landed. `land` runs each
    live move at the address with the deletion's drivers through
    lib/job-base.mjs `recallJob`, a claim of the record and the jobs
    run's own path (`recall`, then its steps, or the end its `recall`
    answers), so a move ended by its recall is ended by the base and
    its `recall` lets go of its locks first (the rename's and the
    merge's, for every end). One whose `recall` gives no input runs
    on the deletion's address as before. `land` throws, a try, while
    a run holds a move, when one stops short, and while any move at
    the address is still live, and it is done only once the deletion
    holds `move-party/<hash>`.
  - Passing over the deletion (criterion 22): `land` runs the moves
    inside lib/closed-address.mjs `whileLanding`, Node's
    `AsyncLocalStorage` holding the deletion's record path, as the
    designer named. `closedBy`, `liveMove` and the lock's `takeOne`
    read it (`landingNow`), so no call threads it. Built in place of
    the `landing` option and `skip` argument of the first build, which
    reached only the moves' `start`.
  - Criterion 22's window: `closedBy` counts a live deletion whose
    `start` is saved (its `state` written), so the address is closed
    while `land` runs. `liveMove` reads a live deletion before a
    rename or a merge keyed on the address, so a new move meets the
    closing words, and `bin/nff credit grant` answers an address a
    deletion closes with `LedgerClosing`.
  - `no-secret`: `start` counts the address's own ledger unless a live
    move is keyed on it, and every ledger frozen toward it. `land`
    checks again once the moves have landed.
  - The party lock: `start` takes `move-party/<hash>` for the address
    under its record, and leaves one a live move holds to that move.
    A holder holds while its lease lasts, while it is parked, and once
    its `start` is saved, whatever its lease says. A holder still
    inside its `start` with its lease lapsed by the taker's clock is
    ended `unstarted` by a swap on its record's etag (logged
    `job.ended`), then its lock is swapped over and its other locks
    deleted. A move's `start` checks after its read ahead that its
    record is still its own, and lets go of its locks when it is not.
    `drop-ledger`, `reopen`, `release`, a `recall` that ends and
    `bin/nff jobs drop` let the deletion's lock go.
  - Criterion 29, as ruled at 12:13: once its moves have landed and
    it holds the lock, `land` reads whether a rename or merge keyed on
    the address finished with no account left here and the account
    standing at its target. A merge's parks the deletion
    `merged-away` at `land`, its lock held, nothing written or sent.
    Its alert names the key and, through the deletion's `facts`, the
    two addresses as the merge's `start` masked them (a park's detail
    is held to the record's rules, which allow no `@`). A rename's
    makes `land` done with `follows`, the new address's key, and the
    steps become `land` and `follow`, an outside step that runs the
    deletion of the new address through `runJob` with the same
    `terms.by` (one already there carries on) and ends this one
    `moved`. `follow` comes after `land`'s done mark, so criterion
    22's window, from `start` to that mark, holds for a rename from
    the address.
  - `start` saves `held`, whether a record or a live move held the
    address. `recall` for a record whose address no record holds
    finishes `follow` when `follows` is set. One cut inside `land`
    after a rename took the account away follows and ends `moved`,
    one a merge took away has no address to run on and is told
    `stuck`, and one whose account went by other means ends
    `finished`. Criterion 26's `stuck` stays for an address nothing
    ever held.
  - A dead move whose `start` never saved, with no run on it and not
    parked, is ended `unstarted` by `land` through lib/move-party.mjs
    `endUnstarted`, the taker's swap on its etag, its locks let go,
    and never landed. One a run holds inside its `start` is left to
    that run, and `land` tries again.
- 2026-12-16, rulings on three calls in round 5 of pull request #1081
  (Move the merge onto the job base), as built at d450cfb47:
  - Base property 38's fence compares the claim's `run` alone, and
    that is enough. Every claim gets its own `run`, a `randomUUID()`
    (lib/job-record.mjs `claimOf`), and a run that loses its claim
    never gets it back: a later claim, by the same caller or another,
    gets a new `run`. So two claims never share one, and `run` names
    the claim. `n` only orders one run's own writes and moves with
    each renew, so a fence that compared it stopped checkout's own
    payment after its renew.
  - A rename cut between deleting the old record and clearing the new
    record's tag: the next run's `recall` answers `{ end: "finished" }`
    and, first, clears the tag by a guarded swap whose precondition is
    the tag still naming this job (`renamedJob` its key, `renamedBy`
    its `createdAt`), as the merge's `recall` frees its locks before
    it ends. A tag left would not stay harmless: once the job's end
    mark goes, an hour on, the orphan check could no longer tell it
    from a dropped rename's, and a sign-up at the old address would
    then raise a false stale-mark alert and clear it. The stalled run's
    own clear then finds no tag and writes nothing. The rename's
    criterion 28 changes with it: the jobs run ends the job and clears
    its own tag, and nothing more. That is a change to what 28's test
    expects, so it goes to the tests' author.
  - A `freeze` that finds the source frozen toward the same target by
    an earlier record of the job may adopt it, writing its own
    `movingRun` on both ledgers by a guarded swap whose precondition
    is the earlier `movingRun` and that run's job over (an end mark,
    no record, or another `createdAt`). The result is the one a heal
    (criterion 36 of the merge) and a fresh freeze would leave,
    without a window where the source is open. It never adopts a
    freeze whose job is live, and never one whose target holds copies
    (`mergedFrom` the source), which only a job past its line can make
    and the drop refuses.
