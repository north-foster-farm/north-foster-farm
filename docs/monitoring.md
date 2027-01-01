# Monitoring

What watches the order path, what each signal means, and what to do
when one fires. Everything here degrades to nothing when its variable
is unset, so a preview or a local run monitors nothing and alerts
nobody.

Two services page the phone, and they watch from opposite sides.
UptimeRobot looks at the site from outside: it fetches pages and
functions and pushes when one stops answering as it should.
Healthchecks only receives: the site pings it, and it pushes when a
ping is a failure or stops coming. Neither can see what the other
sees, so a dead page and a silent failure both reach the phone.

## The pieces

- **Health endpoint.** `GET /api/health`
  (`netlify/functions/health.mjs`): the last hour from the records,
  200 or 503. Needs nothing.
- **Outside monitors.** UptimeRobot, free plan, on production `www`:
  the home page, the order page and three functions, each fetched
  every five or fifteen minutes and checked for a keyword (the table
  below). Its app pushes "down" and "up". Needs the account; no
  variable.
- **Jobs heartbeat.** The 15-minute run pings a healthchecks check
  when it ends well, and its `/fail` URL with the report when it does
  not. `HEALTHCHECKS_JOBS_URL`.
- **Alerts.** `alert()` in `lib/health.mjs`: a developer email per
  failure kind per hour, and a `/fail` ping to a second check followed
  at once by a success ping, so every alert pushes "down" then "up" and
  the next one pushes again. `DEV_NOTIFICATIONS_EMAIL`,
  `HEALTHCHECKS_ALERT_URL`.
  `bin/nff alert test` proves both channels.
- **Backup heartbeat.** The nightly backup export (`docs/backup.md`)
  pings a third check when its copy lands in R2, and `/fail` with
  `backup.failed` when it does not. `HEALTHCHECKS_BACKUP_URL`.
- **Packing slips heartbeat.** The 6:00 packing run (#292, #694,
  `lib/packing.mjs`) pings a fourth check once, however many groups'
  late slips it sent, a morning with none late included, and its
  `/fail` with the error when any group's email could not be built or
  sent; the 15:00 run pings only `/fail` (2026-11-20). Production
  only, and required there:
  `check:env` fails a production build without
  `HEALTHCHECKS_PACKING_URL`, and a run that sends through Resend
  without it is a jobs error. A staging run never pings it.
- **Production audit heartbeat.** A daily workflow (`prod-audit.yml`)
  audits the deployed lockfile for known vulnerabilities and pings a
  check per repository: a plain ping when clean, `/fail` with the
  findings in the body when not. Set the check to a period of one day
  and a grace of three hours. `PROD_AUDIT_PING_URL`, an Actions secret.
  The log is public and holds counts (`docs/security.md`).
- **Log.** Every JSON line the functions write, shipped per invocation
  to Axiom (`lib/log.mjs`). `AXIOM_TOKEN`, `AXIOM_DATASET`. Every
  line is scrubbed first: fields that hold contact details (the
  customer, addresses, phone, notes, mail text) are removed, an email
  address in any string becomes `[email:<hash>]` (one address, one
  hash), and a phone number becomes `[phone]`. Lines name an order by
  id. A line that has to name a customer (a removal, deletion, forget
  or name change from `bin/nff`) carries the address masked by `lib/mask.mjs`, never in
  full (#496). `bin/nff` ships its lines too, at the end of each run
  on staging or production, marked `source: cli`; a `--dry-run` ships
  none (`bin/ship-log.mjs`, 2026-10-27). The alert pings to Healthchecks are scrubbed the same way.
  `test/log-privacy.test.mjs` fails when a failed order logs any of
  it. A name typed into free text cannot be found by pattern. Shipped
  lines keep a fixed set of fields and put the rest in one map field,
  `data` (see "The log in Axiom").
- **Run ledger.** Each jobs run's report in the jobs store, two days
  kept; `bin/nff jobs history`. Needs nothing.
- **Morning report.** 8:00 daily, only when a vital sign is outside
  its healthy limits or something waits on the farm: the last day in
  numbers, a warning if the pickup schedule runs short, then pickups
  waiting on the customer. No email on a calm morning (2026-11-21,
  #697: it went every morning before). `FARM_NOTIFICATIONS_EMAIL`.
- **Tomorrow.** 18:00 daily: every order due tomorrow by method,
  with what to pack and where to leave it, and no email when nothing
  is due (2026-11-20, #697: it went every day before).
  `FARM_NOTIFICATIONS_EMAIL`.
- **Dated rebuild.** On the day a money change takes effect (`money.
  changes` in `data/delivery.json`, 1 February 2027 for the first), the
  first run posts the build hook once so the pages Hugo rendered catch
  up; `rebuilt` in that run's report, `rebuild/<day>` in the jobs
  store. It needs `PICKUP_SCHEDULE_HOOK` on Netlify, which `bin/nff env
  push` sets from the env file (2026-12-15: this said `netlify
  env:set`); unset, nothing is posted. A hook that fails is tried
  again each run and shows as a `rebuild` error, for a week.
- **Refund check.** 07:00 daily: every refund not yet settled is asked
  of Square, or of PayPal for Venmo; one that failed or stalled raises
  an alert (#215). `bin/nff refunds check` runs it on demand. Needs
  nothing.
- **Checkout beacon.** The order page posts to `/api/health` when a
  checkout cannot complete; it becomes the `client.checkout_failed`
  alert. Needs nothing.
- **Deploy failures.** Netlify's "Deploy failed" email notification.
  Email only, not the phone, for now (step 4). Set in the Netlify UI,
  no code.
- **Error reporter.** The order page reports its own errors to
  `/api/health` (`assets/scripts/report.js`): `client.error` to the
  log, `client.payment_unavailable` as an alert. Needs nothing; see
  "Browser error reports" below.
- **Deploy failures.** Netlify → Site configuration → Notifications:
  "Deploy failed" by email. Set in the Netlify UI.

## Setting it up

1. **UptimeRobot**, free plan, and its phone app. Monitors on
   `https://www.northfosterfarm.com` (the apex answers 301, so it is
   never the URL):

   | URL | Type | Keyword (must exist) | Every |
   |---|---|---|---|
   | `/` | HTTP(s), status 200 | none | 5 min |
   | `/order/` | Keyword | `id="order-form"` | 5 min |
   | `/api/dates` | Keyword | `"onfarm":[` | 5 min |
   | `/api/health` | Keyword | `"ok":true` | 15 min |
   | `/api/checkout/config` | Keyword | `"applicationId":"sq0idp-` | 5 min |

   - `id="order-form"` is the form in
     `layouts/partials/order/form.html`; a comment there says a
     monitor keys on it.
   - `"onfarm":[` is in every `/api/dates` answer, in season or out
     (`allDates` in `assets/scripts/order/lib/dates.mjs`), so it fails
     only when the function or the schedule does.
   - `/api/health` answers 503 with `"ok":false` when jobs are stale
     or mail keeps failing; the keyword catches both.
   - `"applicationId":"sq0idp-` is Square's production application id
     prefix, so the config monitor also catches a sandbox id in
     production (`sandbox-sq0idb-`). It goes on at the release, when
     the in-page checkout reaches production.

   Only the last three run a function, about 20,000 invocations a
   month; the CDN serves `/` and `/order/`. Alert contact: the app's
   push. Staging gets no monitors, so it never reaches the phone.
2. **healthchecks.io**, free plan. It makes no HTTP checks of its own
   and its free plan sends no SMS; it only receives pings. Two checks
   per site, production's and staging's kept apart, and production's
   *Backup*:
   - *Jobs*: period 15 minutes, grace 30 minutes. Its ping URL goes
     to Netlify as `HEALTHCHECKS_JOBS_URL`.
   - *Alerts*: period 1 day, grace 2 hours. Its ping URL goes to
     Netlify as `HEALTHCHECKS_ALERT_URL`. The 8:00 jobs run pings it
     well once a day, whether the morning report went or the morning
     was calm and none did; every alert posts to its `/fail` and then
     pings it well. So it pages on every alert, and also if the 8:00
     run itself stops or its report fails to send (2026-11-21, #697:
     the ping rode on the report going out, which went every day).
   - *Backup*: period 1 day, grace 2 hours. Its ping URL goes to
     Netlify as `HEALTHCHECKS_BACKUP_URL`, production only, since
     the nightly run is production's alone.
   - *Packing slips*: schedule type Cron, `0 6 * * *`, time zone
     America/New_York, grace 30 minutes. The jobs run sends the late
     slips, or pings with none late, between 6:00 and 6:15, and tries
     again every 15 minutes after a failure, so 30 minutes covers one
     retry. Its ping URL goes in
     `.env.production` as `HEALTHCHECKS_PACKING_URL`, then
     `bin/nff env push --production`. Production only: staging has no
     packing check. After the release, the next 6:00 run's ping turns
     it green; until then it waits as "new".
   Attach a push integration (Pushover, ntfy, Telegram or Signal) to
   production's four checks only, besides email. Staging's checks get
   email at most, never a phone.
3. **Axiom**, free plan, one dataset per environment, each with its
   own ingest token: `northfosterfarm.com` for production and
   `dev-northfosterfarm.com` for staging (the `AXIOM_DATASET` line in
   `.env.production.sample` and `.env.staging.sample`). Deploy
   previews, Netlify's `dev` context and development have no Axiom
   keys and ship nothing. Then `bin/nff env push` for each. Retention
   on the free plan is 30 days. Give each dataset its `data` map field
   (see "The log in Axiom" below) before its first line arrives.

   Axiom's 2026-11-12 field-limit warning was for staging's
   `dev-northfosterfarm.com` (2026-11-12, #571: the names here are the
   ones Netlify holds; this step had said `nff-site`, a name no
   environment used). The dataset name is configuration, not a
   secret.
4. **Netlify**: Site configuration → Notifications → Deploy
   notifications → *Email notification*, event "Deploy failed", to the
   farm's address. Check one arrives on the Starter plan.

   Netlify's deploy notifications have no branch or context filter:
   each fires for every deploy of the site, staging's and previews'
   included. So for launch the failed deploy goes by email only, and
   nothing posts to Healthchecks. An HTTP POST to the *Alerts* check's
   `/fail` would push James's phone for a failed staging deploy, and a
   success ping on every deploy would satisfy the check's one-day
   period and hide an 8:00 run that stopped.

   What that gives up: a failed production deploy does not buzz the
   phone. It is not an outage, since a failed build publishes nothing
   and the live site stays as it was, but the fix waits until the
   email is read. If that proves too slow (not built as of 2026-11-01,
   #494; this said "after launch"): a small function
   that receives Netlify's deploy webhook (JWS-signed), drops any
   deploy whose `context` is not `production`, and posts `/fail` and
   then the success ping to `HEALTHCHECKS_ALERT_URL`, as `alert()`
   does. That gets a phone push for a failed production deploy only,
   with staging kept off the phone and the 8:00 run's watch intact.
5. Redeploy. `bin/nff health`, or a GET to `/api/health`, shows which
   pieces are configured under `log` and `heartbeat`.
6. Prove the phone: `bin/nff --production alert test` (below), and
   break the `/order/` keyword for a minute (edit the monitor to
   look for a word that is not there): the app pushes "down", then
   "up" once it is put back.

## Proving the developer address works

`bin/nff mail test-dev [--production|--staging]` sends one real
message to `DEV_NOTIFICATIONS_EMAIL` (dev@), through the same sender
the deploy-failed, alert and rotation notices use, and says whether it
went. Run it once when the address is created, and again after any
change to it or to the mail setup. Nothing falls back to the farm's
address: a dev@ that does not work must not hide behind the farm's
inbox.

```
Developer mail test on production (MAIL_DRIVER resend).
  Sent to DEV_NOTIFICATIONS_EMAIL (1 address). Check the inbox.
```

It prints variable names and a count, never an address. It exits 1,
with the reason, when the variable is unset, when the mail service
refuses the send (the line gives its HTTP status), or when
`MAIL_DRIVER` is not `resend` or `outbox`, which only write the
message where nobody reads it. "Sent" means the mail service accepted
it. Open dev@ in Fastmail and confirm it arrived. With `--staging` the
message goes to the staging outbox (`/api/staging/outbox`), not to a
mailbox.

## Proving an alert reaches the phone

`bin/nff alert test [--production|--staging]` raises one real alert,
kind `alert.test`, through `alert()` itself: the developer email by
`MAIL_DRIVER`, then `/fail` and the success ping to
`HEALTHCHECKS_ALERT_URL`. It skips the hourly limit, so it can be run
again at once, and leaves no mute behind. It refuses when
`HEALTHCHECKS_ALERT_URL` or `DEV_NOTIFICATIONS_EMAIL` is unset, since
an alert there would reach nobody, and prints what it reached:

```
Alert test (alert.test) on production.
  Email: sent to dev@... (MAIL_DRIVER resend).
  Phone: /fail accepted by hc-ping.com; re-arm accepted.
  A down push, then an up push, should reach the phone within a minute.
```

It exits 1 when either channel was not accepted. A driver other than
`resend` or `outbox` (`log`, `file`, or none) only writes the email
where nobody reads it, so the line says "logged only, not sent" and
the exit is 1. With `--production`
the phone gets a "down" and an "up" push within a minute, and a
second run in the same hour pushes again. With `--staging` the email
goes to the staging outbox and staging's checks have no phone
attached, so nothing buzzes.

## Reading the health endpoint

`GET /api/health` answers 200 or 503 with:

```
ok, problems[]
jobs:    lastRunAt, minutesAgo, runsLastDay, errorsLastRun,
         invariantsLastRun
mail:    driver, lastOkAt, lastFailAt, failuresLastHour
webhook: lastAt
orders:  open, lastCreatedAt, lastPaidAt
log, heartbeat  (configured or not)
```

It is 503 when the last jobs run is more than 45 minutes old (or
none is recorded in a day), when the last run had errors, or when
mail has failed three or more times in the last hour with no success
since. Everything else is information. `webhook.lastAt` is the last
signed delivery from Square, PayPal or Resend, whatever it carried.

## The alerts, and what to do

Each alert is one email per kind per hour (later ones of the same
kind are counted, not sent) and one `/fail` ping, then a success ping.
Healthchecks pushes only when a check changes state, so without the
second ping the *Alerts* check would stay down after the first alert
of the day, and every later one would reach email only. The subject is
`Site alert: <kind>`, and the body carries this section's entry for
the kind, from `lib/alerts-guide.mjs`, with a button to this page.

**Who hears what.** Three addresses, one job each:

- `FARM_NOTIFICATIONS_EMAIL` (`sales@northfosterfarm.com`): the farm's
  notice of each new order, the contact-form messages (reply-to the
  writer), the morning report and the tomorrow email. No alert goes
  here.
- `DEV_NOTIFICATIONS_EMAIL` (`dev@northfosterfarm.com`): every alert,
  the maintenance flips and the maintenance bypass admin, the yearly
  rotation reminder (below) and the session-end notice. There is no
  fallback: unset, nobody is told, and the production build and
  `bin/nff env check` fail.
- `ESCALATED_NOTIFICATIONS_EMAIL` (`office@northfosterfarm.com`): one
  emergency, below, and nothing else.

`alertRecipients` in `lib/health.mjs` returns the developer's address
for every kind, so a new alert needs no entry. The farm used to hear
`pickup.lapsed` and the order and money alerts; they now read as
alerts in the developer's inbox, and the farm learns of a problem
from James.

**The escalation.** "Orders not recorded" is the one alert that can
call for a rollback (`docs/rollback.md`). The detector raises the kind
`orders.not_recorded` (the detector itself is not built yet; the
escalation waits for it). The developer gets it like any alert. Left
unacknowledged for an hour, the scheduled jobs email
`ESCALATED_NOTIFICATIONS_EMAIL` a plain message: James hasn't
responded, switch on maintenance mode, here is the signed ON link. It
repeats every hour while the alert is open, and `acknowledge` in
`lib/health.mjs` stops it. `escalate` is the only code that reads
that address, and `test/rotation.test.mjs` raises every kind to prove
nothing else reaches it.

**`order.create_failed`.** `POST /api/orders` could not create the
Square order or take the payment after retries, or a processor
rejected it outright. A declined card is not this: the customer just
sees the decline. The customer saw the failure card with your email
and phone. Check Square or PayPal status and the log (`event:
order.failed`; the `detail` is the processor's answer). A `retryable`
failure is the processor or the network; a permanent one is usually a
bad token or application id.

**`order.after_paid_failed`.** The payment went through and the order
was recorded, but a step after that failed: the customer record or the
stock counts. The customer saw their confirmation; the store was the
problem. The emails are not part of this: they go after the answer,
and the jobs send any that did not. Open the order (`bin/nff orders
show <id>`) and check what is missing: its lines against the stock
counts (`stock set` puts one right), and the customer's record.

**`order.id_collision`.** A customer's order turned up under another
customer's order id. Nothing of the other order went back to them;
they saw the failure card. Each id is reserved before the charge, so
this should never happen. The `stage` says when it was caught:
`recording` (the payment went through and the order could not be
written), `venmo` (finishing a Venmo payment) or `answer` (just
before the reply to the page). A `squarePaymentId` or
`paypalCaptureId` in the alert is this customer's money, taken with
no order recorded for it. With a payment id: find it in Square (or
the capture in PayPal), then refund it, or ask the customer what they
ordered and record it by hand. Without one, nothing was charged.
Either way tell the developers: a reservation failed (#253).

**`payment.unreconciled`.** Money was taken for an order that could
not be settled on its own, and the customer was not charged again.
Either a payment turned up in Square for an order id whose record was
never written, but for another amount than the order now totals (the
customer changed the cart between tries), or PayPal captured a Venmo
payment for an order that was already recorded as paid another way,
or a customer changed the cart after a Venmo payment that was recorded
as it was paid. The alert says which.

Order emails go once: each carries a stable key per order and
template, which Resend (its `Idempotency-Key` header, kept 24 h) and
the staging outbox answer without sending again. Two writers noting
`emails` on one order at the same moment can still drop one note
(`amendOrder` reads, then writes); the next run then resends, and the
key makes that harmless within a day.

A lost answer that is reconciled cleanly raises no alert, only the log
event `payment.reconciled`. The first one in production, check by
hand: the order is recorded, Square holds the one payment and no
second charge exists. Square's order search cannot be tested against
a payment seconds old, so the first real case is the test. Find the order id in Square (the order's
reference id) and the payment in Square or PayPal. If the payment is
good and the order should stand, record the order by hand; if the
customer paid twice, refund the extra payment (in Square or PayPal;
`bin/nff orders refund` works on a recorded order) and write to them.

**A payment taken with no order record.** The customer paid and saw
the failure card (a platform 502, a timeout) and nothing is recorded.
Square or PayPal shows the payment; `bin/nff orders show <id>` finds
no order. Usually nothing needs doing: the customer's next try asks
Square (or PayPal) first, records the order from the payment it finds
and answers with success (log `payment.reconciled`), and the jobs
rescue a Venmo capture the page never finished. If the customer does
not try again, record it by hand or refund it. In Square the order's
reference id is the order id (`NFF-YYMM-XXXXXX`). Find the payment
there, then either write to the customer and refund it in Square's or
PayPal's dashboard (`bin/nff orders refund` needs a recorded order),
or ask what they ordered and enter the order. `bin/nff
orders show <id>` should answer afterwards, and the payment must
appear on exactly one order.

**`order.reserve_failed`.** `POST /api/orders` could not reserve an
order id in the orders store, so it stopped before any payment.
Nothing was charged; the customer's page says to try again and
retries. Check Netlify status (Blobs). One alone is a blip. Several
mean nobody can pay: look at the log (`event: order.reserve_failed`)
for the store's error.

**`client.checkout_failed`.** The order page itself gave up: retries
exhausted or a permanent error. It carries the message the customer
saw and the method. Expect it beside `order.create_failed`; alone, it
means the page could not reach the site at all. If the site is up,
look at the log for the same minute. If many arrive, check Netlify
status.

**`order.edit_failed`.** A customer's change to a paid order failed
for a reason other than a decline: Square or PayPal would not take or
refund the difference, or the record could not be written. The
customer was told to try again in a minute. The edit's key was
written first, so a retry finishes the same edit and never charges or
refunds twice. Check Square or PayPal status and the log (`event:
order.edit_failed`; the `detail` is the processor's answer). `bin/nff
orders show <id>` shows whether the edit is still pending. If the
customer does not retry, finish or undo it with them.

**`order.pay_failed`.** A customer paying later for an order the farm
made (#181) failed for a reason other than a decline: Square would
not take the payment on the order's own Square order, or could not be
reached. The customer was told to try again in a minute. Nothing was
recorded, and a retry carries the same key, so Square never takes it
twice. Check Square status and the log (`event: order.pay_failed`;
the `detail` is Square's answer). `bin/nff orders show <id>` shows
what is still due. If the customer does not retry, take the money
another way and record it with `bin/nff orders pay`.

**`order.paid_twice`.** Money reached Square for an order the farm
made (#181) that would not take it: the order was already settled
(two payments crossed in the last moment, one from the customer's
page or the farm's tender), or it was cancelled while the money was
being taken. The record is left as it was, so the `squarePaymentId`
in the alert is money Square holds that no record answers for;
`status` says which case. Refund that payment in Square's dashboard
(the alert names its id and amount), and tell the customer if it was
their card. `bin/nff orders show <id>` shows what the record kept.

**`giftcard.held`.** A gift card bought on the site was not
emailed: its recipient's inbox has had 5 cards in the last 24
hours, the most the site sends to one. The card is paid for and
good, and stays held until you send it. This alert comes once a day
for each inbox as cards are held, and once a day, with how many,
while any card has been held more than a day. Make sure the cards
are wanted, then send each one:

1. Run `bin/nff giftcards list --held`. It shows every held card:
   its number, value, send day, how long it has waited, and its
   order.
2. Open each card's order with `bin/nff orders show <order>` and
   see who bought the cards and for whom.
3. If they look genuine, send each card the list shows with
   `bin/nff giftcards send <number>`. It emails the card now,
   counts nothing, and finishes an order of cards alone.
4. If they look like abuse, leave them held and refund the order
   with `bin/nff orders refund`, which voids the cards.

**`giftcard.notice_failed`.** The farm's notice of a new order did
not send, and it carried the PDF of each printed gift card to pack
with the order. The order is paid and its cards are good, but the
farm has nothing to print. Run the command the alert gives for each
card: it makes the card a new code and emails its PDF to the farm.
Print it and pack it with the order named.

**`giftcard.refund_used`.** A refund made in Square's dashboard or
PayPal gave back money for a gift card someone had already used:
added to an account or spent at the stall. The card stays good, so
its value went out twice. The alert names the card and the amount
to recover. Settle it with the buyer, or void what is left of the
card with `bin/nff giftcards void` if that is fair. Refund gift card
orders with `bin/nff orders refund`, which keeps a used card's value
back.

**`mail.failed`.** An email could not be sent: to a customer or the
farm about an order, or a contact-form message to the farm. Any order
and its record are fine; the email is not. A contact message is kept
(`messages/<id>` in the customers store), and its writer was told it
did not send. Check Resend status and the daily quota (100 on the
free plan). The failing send is logged with the template name and the
order or message id. Resend an order's email with `bin/nff` or from
the order page once mail works; for a contact message, write back to
its sender.
**`client.payment_unavailable`.** A customer's order page could not
take a card, or could not offer any way to pay and told them to email
the order instead. A page load alerts once (2026-12-18, #1112: a
second cause on the same page is logged as `client.error` beside it.
Before, each cause alerted). The `where` field says why:
`checkout.config` (`/api/checkout/config` failed or named no
processor), `checkout.init` (the loading threw, or the card never
answered in 20 s: the message names what was silent), `square.load` (Square's
script would not load or start), or `sdks.gone` (neither the card nor
Venmo came up). The `square` and `paypal` fields give each one's
state and load time. A wallet that never answers is `client.error`,
never this: the crumbs name each wallet that did answer
(`applepay.ready` or `applepay.absent`, and the same for `googlepay`
and `cashapp`), so the silent one is the gap, and after 20 s its
`client.error` at `wallets.attach` names it. Open `/order/` yourself.
If it pays, it was the customer's network or a blocker: one alone
needs nothing. If it does not, check Square status, then the log for
the same minute and `GET /api/checkout/config`. `bin/nff errors show`
maps the stack.

**`client.error`.** Not an alert: logged at `warn` only, never
emailed. Something on the order page threw or failed where the
customer could carry on: the card field would not attach, PayPal
would not load or render, a wallet would not tokenize, or an uncaught
error. The `where` field names the place. Query the log (`event:
client.error`) for a pattern: the same `where` from many browsers is
ours to fix, one browser alone rarely is. `bin/nff errors show` maps
the stack to the source line.

**`square.record_failed`.** A Venmo payment was captured but its
Square order and external tender could not be made: for a new order,
or for the difference a customer paid by Venmo when changing one. The
order is recorded and the customer is fine; the Square dashboard does
not show that payment yet. For a new order the jobs try again every
run (`squareSynced` in the report); if `square.missing` shows up in
the invariants a day later, check `SQUARE_ACCESS_TOKEN` and Square
status. For a change, nothing retries: record the difference in
Square by hand.

**`square.edit_failed`.** A customer's change to a paid order went
through and is recorded, but Square's fulfillment could not follow it,
so what Square shows to pack or where is out of date. The order is
flagged `squareOutOfSync`. Pack from `bin/nff orders show <id>`, not
from Square. Check Square status and the log (`event:
square.update_failed`, with the `step` that failed and Square's
`code`), then fix the fulfillment in the Square dashboard by hand.
When the step is `cancel`, the new order already holds the change and
the record's `square.oldFulfilmentOrderId` names the order whose
fulfillment is still open: cancel that one. A cancel of the whole
order (`bin/nff orders cancel`, or the customer's own) cancels it too
and drops the field; if that cancel fails, the field stays and
`square.cancel_failed` names it (#662).

**`square.complete_failed`.** An order was fulfilled, from the CLI or
by the close job, and the site's record says so, but Square could not
be told, so the order stays open there (#328). The order is flagged
`squareOutOfSync` and the farm gets one "Square still open" email.
Complete the order in the Square dashboard by hand; the log
(`event: square.complete_failed`) has Square's answer.

**`square.cancel_failed`.** An order was cancelled, from the CLI or
by the customer, and its money is back, but Square refused to cancel
the fulfillment on the Square orders the alert's `holders` names, so
Square still shows them open to pack (#662). The order is flagged
`squareOutOfSync`; the daily drift check compares paid orders only,
so this alert is the one notice, and it mutes per order, not per
kind: each order whose cancel fails sends its own. Do not pack it. Cancel the
fulfillment on each of those Square orders in the Square dashboard by
hand; the log (`event: square.fulfilment_cancel_failed`, one per
order, with Square's `code`) has Square's answer for each.

**`square.refund_failed`.** A refund made in PayPal could not be
repeated on the Square copy of the Venmo payment. The customer has
the money back and the order records the refund; only Square's books
disagree. In the Square dashboard, refund the same amount on that
Venmo payment so Square agrees with PayPal. Its tender is external,
so no money moves. The alert names the order and the PayPal refund.

**Square orders left open (#241).** A card payment that fails for any
reason but a decline leaves its Square order OPEN. Once a day, the
first run from 7:00, the jobs list the site's orders (metadata
`site_version`, an `NFF-` reference) that are a day old with no
tender, no record and no Venmo checkout waiting: `squareOpen` in that
run's report, `open` in `bin/nff jobs history`, a "Square sweep"
section in the 8:00 morning report, and `bin/nff jobs square` on
demand. The jobs cancel them unless the Square deletion kill switch
is set; `bin/nff jobs square --apply` cancels them once. Orders made
before the tag was set are never listed.

**Square profiles a failed checkout made (#236).** Pressing Pay makes
a Square customer profile when the email is new to the farm, before
the charge, and notes it. Once a day, the first run from 7:00, the
jobs weigh each note a day old: they keep the profile when the order
was recorded, the customer has another order here, or Square shows a
paid order for it at any of the account's locations (the market
included); they wait when Square shows an order for it made in the
last day. The rest are `customersMade` in that run's report,
`profiles` in `bin/nff jobs history`, a "Square sweep" section in
the morning report, and `bin/nff jobs customers` on demand. The jobs
delete them unless the Square deletion kill switch (below) is set;
`bin/nff jobs customers --apply` deletes them once. While the switch
is set, a note (it holds the customer's email) is dropped after 30
days and the profile stays. A profile that already existed is never
touched.

**The Square deletion kill switch.** The automatic Square cleanups
run unless it is set: this sweep's cancelling, and the deletion of the
customer profiles a failed checkout made (#236). It is set by either
of two things. `bin/nff square deletions pause` (with `--staging` or
`--production`) sets a flag in the jobs store that the next run reads,
so it stops both at once, with no deploy; `resume` clears it and
`status` says where both stand. `SQUARE_DELETION_KILL_SWITCH`, any
non-blank value, also pauses them, on Netlify from the next deploy
and in `bin/nff` from the env file it reads; it is optional in every
env sample, so `bin/nff env push` carries it. While either is set,
the cleanups only report: the morning report, `bin/nff jobs square`
and `bin/nff jobs customers` say so, and `--apply` refuses. A flag
that cannot be read counts as set. Each cleanup changes at most 25
records a run; the rest wait for the next day's run. Any code that
deletes or cancels records in Square on its own must check it
(`deletionsPaused` in `netlify/functions/lib/square-pause.mjs`). A deletion
a customer asks for is not a cleanup and does not.

**`venmo.amount_mismatch`.** PayPal captured a different amount than
was asked: the order's total, or for a change to an order, the
difference. The order is recorded as paid all the same. `bin/nff
orders show <id>`, compare with the capture in PayPal, and refund or
charge the difference by hand.

**`pass.used_twice`.** A paid order came in with a single-use pass
that another order had already used up, so one code covered two orders
under the delivery minimum or with no fee. Both are recorded as paid.
`bin/nff orders show <id>` for both orders, then `bin/nff passes list`
for the code; charge the second order's fee or cancel it by hand if
the farm did not mean to allow it, and revoke the code.

**`credit.moving_stuck`.** A customer's store credit and gift card
money have been frozen for more than an hour: a move that stopped
after its credit was copied, named by its job and key, or a move
frozen before the resumable jobs base. A merge, an email change or a
rename otherwise finishes itself on the base and raises its own
`job.merge.*` or `job.rename.*` alerts (2026-12-16: this said a merge
was off the base). Nothing is lost, but the customer cannot spend it.
Once per move, the alert names the target, masked, with the job and
the key for a copied move, or both addresses, masked, for one frozen
before the base (2026-12-16: this said every alert names both). For
an alert that names a job and a key, run `bin/nff jobs heal <job> <key>`, which
finishes the move from the two ledgers alone (2026-12-16: added with
the merge's criterion 36). For one that names neither, `bin/nff groups
credit <email>` shows the ledger as moving: run the move again,
`bin/nff customers merge <from> <into> --apply` for a merge or
`bin/nff customers rename <old> <new> --apply` for a rename.

**`credit.unspent`.** A buying group member's order (#471) was
recorded with a credit tender, but the member's ledger held less than
that by the time the money was in (an order the jobs finished, or an
earlier attempt found paid): the credit is on the order and not off
the ledger. The order is recorded as paid all the same. `bin/nff
groups credit <email>` and `bin/nff orders show <id>`; if the member
spent that credit on another order too, charge or refund the
difference by hand.

**`refund.failed`.** Square reports a refund FAILED or REJECTED, or
PayPal a Venmo refund FAILED or CANCELLED: the customer did not get
that money back. A refund from `bin/nff` is marked so on the order
and no longer counts as refunded; one made in the Square dashboard was
never recorded. The Square webhook raises it as it happens; the daily
refund check (07:00, `lib/settle.mjs`) raises what the webhooks
missed. Look up the refund in Square or PayPal for the reason (often a
card or account that has closed). Refund again with `bin/nff orders
refund <id>`, or pay the customer another way and tell them.

**`refund.unrecorded`.** Square or PayPal took a refund and the
order's record could not be written to say so: the store failed, or
the record was changing too fast to save. The customer has the money
back, but the order still shows it owed. Do not refund it again. Run
`bin/nff orders show <id>` in a few minutes: once the processor's
webhook has recorded the refund it shows it. If it never does, look
the refund up in Square or PayPal by the id in the alert and note it
on the order.

**`refund.stalled`.** The daily refund check found a refund made five
or more days ago that has still not settled, or one with no Square or
PayPal id to check it by. The customer was told it takes a few days.
Raised once per refund. Look it up in Square or PayPal: if it is still
pending there, ask their support why; if it is not there at all,
refund again with `bin/nff orders refund <id>`. `bin/nff refunds
check` lists every refund still waiting.

**`webhook.rejected`.** Square, PayPal or Resend sent a webhook this
site refused: its secret is not set here (`unconfigured`), its
timestamp is too old (`stale`, Resend only), or it was signed and the
signature did not verify (`mismatch`). Scanners send no signature, so
a signed delivery that fails means a wrong secret, and the refunds,
payment updates or unsubscribes it carried were dropped. An
`unsigned` POST is only logged. Check the provider's secret on
Netlify for this context: Square, `SQUARE_WEBHOOK_SIGNATURE_KEY` (and
`SQUARE_WEBHOOK_URL`, the URL Square signs with); PayPal,
`PAYPAL_WEBHOOK_ID` and the client id and secret; Resend,
`RESEND_WEBHOOK_SECRET`. Compare it with the provider's webhook
settings, set it, redeploy, then resend a test event from the
provider. The alert reaches the developer's address and the phone like
any other, and each provider mutes on its own for an hour, so a bad
Square key never hides a bad PayPal one. The log
(`event: webhook.rejected`) has every refusal, with
the provider, the reason, the body's size and the delivery id, never
the body.

**`pickup.lapsed`.** A Venmo payment approved on the order page was
finished by the jobs after its pickup time had left the schedule
(W11d). The order is paid and booked for that time. Keep the time if
you can be there. If not, cancel it with `bin/nff orders cancel <id>
--reason <why>` (or `--reason-text "..."`), which refunds it.

**`jobs.errors`.** An order's work in the 15-minute run threw. The
rest of the run finished. The report lists the order and the step.
`bin/nff orders show <id>`; fix the record or the code.

**`jobs.invariants`.** The run finished but the records are not in
the state a healthy run leaves them (below). Each violation names its
rule and its order.

**`jobs.crashed`.** The run itself threw before it could do its work.
The log has the stack. This is the one that also stops the heartbeat.

**`member.square_refused`.** Square refused for good to set a member
code (#131) as the reference_id of the member's profile: a bad token,
or a request it will not take. The jobs won't try that code again. The
alert names the code and Square's error, once per code.
`bin/nff members show <code>` names the member and the entry; fix the
cause, then `bin/nff members mint <email>` sets it and ends the entry.

**`member.square_retrying`.** A member code minted on the site has
failed to reach Square four times or more (Square or the network was
down), or the jobs run's member codes step itself threw. It runs after
the heartbeat, so this is not a `jobs.errors`. The jobs keep trying,
waiting up to a day between tries. Check Square's status; `bin/nff
members show <code>` names the last error, and `members mint <email>`
tries now.

**`backup.failed`.** The nightly backup export did not reach the R2
bucket: a `BACKUP_` variable is unset or wrong, the store could not
be read, or R2 refused the upload. The *Backup* check pushes too.
Last night's copy is still in the bucket; tonight's is missing. The
error names the cause (and the log, `event: backup.failed`). Fix the
variable or the token, then take a copy now with
`bin/nff --production export`. A *Backup* check that goes down with
no alert means the run never started: check the function's schedule
in Netlify. `docs/backup.md` has the rest.

**`alert.test`.** Someone ran `bin/nff alert test`. Nothing is
wrong. It went through the same path as a real alert, past the hourly
limit, so this email and a down-then-up push on the phone prove both
channels work. Nothing to do, if the phone buzzed too. If it did not,
check the *Alerts* check's integrations in Healthchecks.

**`function.crashed`.** A site function threw an exception nothing in
it caught, so whoever called it got Netlify's bare 500. The alert
names the function, the path and the error, with the top of the
stack. One is sent an hour for each function. Read the stack
in the alert or the log (`event: function.crashed`, by `function`).
If it is the order or payment path, check `bin/nff orders list` for
an order that half happened. Fix and redeploy; a `POST` to
`/api/staging/throw` on staging raises one on purpose. The jobs run
catches its own and raises `jobs.crashed` instead, never both.

**`function.slow`, `gate.next_slow`, `gate.next_failed`.** Log lines,
no alert (#507). A function that answered in 5 s or more, or with a
5xx, logs `function.slow` with its path, status and time. On staging
and previews the access gate logs a hand-off to a function that took
5 s or more (`gate.next_slow`) or never came back (`gate.next_failed`,
answered 502: Netlify lost its own connection to the function). Each
carries `test`, the e2e test's stock scope, when the suite sent it,
so a failed staging run finds its own lines. After a failed full run,
`node bin/e2e/logs.mjs <run-id>` on the Mac pulls every staging
function's and the gate's lines for the run's window through
`bin/nff netlify` and prints the failed tests, these lines and any
silent gaps; the raw lines stay in `.ignored/e2e-logs/`, never on
GitHub. `blobs.retryable` (#516) is a Blobs call answered with a 429
or a 5xx, or not at all: its client sleeps 5 s before trying again
(1 s or more when a 429 says when to). The line has the store, the
method and the status, never the key. A `function.slow` near 5.5 s
beside one is Blobs, not the site.

A resumable job (`lib/job-base.mjs`, `docs/resumable-jobs.md`) that
must wait for a person raises `job.<name>.<reason>`, held an hour for
that job and key alone, so two jobs parked in one hour are two
alerts. Its detail names the job, its key, the step and the command
that runs it again, with any address masked, and never an error's text:
`bin/nff jobs stuck` prints the last error, masked.
The job's own entry in `lib/alerts-guide.mjs` answers its kind, and
any other kind takes the entry below for its reason
(`lib/job-guide.mjs`).

**`job.<name>.stuck`.** A job that works in steps stopped partway longer
ago than its time allows, and nothing on record lets the site finish it
by itself. What its steps did stays done. The alert names the job, its
key, the step and the command that runs it again. 1. Run
`bin/nff jobs stuck` to see the job, its step and its last error. 2. To
run it again, run `bin/nff jobs resume <name> <key>`, or, where it says
it cannot rebuild what the job needs, the rerun the alert names with
--resume and the addresses or ids it needs. 3. If that cannot be done,
run `bin/nff jobs drop <name> <key>`, which lists what its steps did and
undoes none of it.

**`job.<name>.tries`.** A job that works in steps failed on every try
the site allows it, so the site stopped trying. What its earlier steps
did stays done, and nothing was undone. The alert names the job, its key
and the step, and its last error is on record. 1. Run
`bin/nff jobs stuck` to see the step and its last error. 2. Fix the
cause the error names: a service down, or a record in a state the step
did not expect. 3. To go on from that step, run
`bin/nff jobs resume <name> <key>`, or, where it says it cannot rebuild
what the job needs, the rerun the alert names with --resume and the
addresses or ids it needs. 4. If the job should not finish, run
`bin/nff jobs drop <name> <key>`, which lists what its steps did and
undoes none of it.

**`job.<name>.refused-late`.** A job stopped after its money step began,
so its money may have moved: it found it should not go on, or it was due
to be given up unfinished. Money is never undone by guesswork, so the job
stopped there: whatever moved stays where it went, nothing was given
back, and the alert gives the
reason (abandoned for one due to be given up) and what the job names. 1.
Run `bin/nff jobs stuck` to see the job and the step. 2. Check the money
the alert names and set it right by hand if it should not have moved. 3.
If the job should still finish, as one given up after a failed step may,
once the cause is gone run `bin/nff jobs resume <name> <key>`, or, where
it says it cannot rebuild what the job needs, the rerun the alert names
with --resume and the addresses or ids it needs. 4. If it should not,
run `bin/nff jobs drop <name> <key>`, which lists what its steps did and
undoes none of it.

**`job.<name>.recall-mismatch`.** The jobs run went to finish a job cut
short, and the records it rebuilds the job's input from now name another
job, by its key or by what it acts on. It stopped rather than run the
wrong one. What the job's steps did stays done. 1. Run
`bin/nff jobs stuck` to see the job and the step. 2. Run the rerun the
alert names with --resume and the right addresses or ids, since resume
would rebuild the same wrong input. 3. If that cannot be done, run
`bin/nff jobs drop <name> <key>`, which lists what its steps did and
undoes none of it.

**`job.<name>.unknown-job`.** The jobs store holds the record of a job
this version of the site does not define, so nothing can finish it: the
job was renamed, or the site went back to a version from before it. What
its steps did stays done. 1. Run `bin/nff jobs stuck` to see the job and
the step. 2. Deploy a version of the site that defines the job, then run
`bin/nff jobs resume <name> <key>`, or, where it says it cannot rebuild
what the job needs, the rerun the alert names with --resume and the
addresses or ids it needs. 3. If that cannot be done, run
`bin/nff jobs drop <name> <key>`, which lists what its steps did and
undoes none of it.

**`job.checkout.refused-late`.** A checkout stopped a day after it
began, its payment begun, so money may have moved: Square or PayPal may
hold a payment for an order that was never recorded. Money is never
undone by guesswork, so the job stopped there. The store credit and gift
card money it held went back to the customer's account a day after the
checkout began. If the order is recorded later, that money is spent
again, and if the customer spent it meanwhile, a credit.unspent alert
follows. The alert names the order, its total, the part paid from the
account, and the payment when one is known. Look for the payment, then
finish the checkout or drop it:

1. Run `bin/nff jobs stuck`. It lists the checkout under checkout, by
   its key.
2. Look in Square, or in PayPal for Venmo, for a payment for the order
   the alert names.
3. If there is one, run `bin/nff jobs resume checkout <key>`. It records
   the order and spends the account's money again.
4. If there is none, run `bin/nff jobs drop checkout <key>`. Nothing was
   charged, and the account's money is already back.

**`job.checkout.unrecorded`.** Square or PayPal took the customer's
payment for an order the site could not record. The customer has paid,
and the account's store credit and gift card money stay held for the
order. The site tries again every quarter hour. Record the order, or
refund the payment:

1. Run `bin/nff jobs stuck`: it lists the checkout by key.
2. Find the payment this alert names in Square, or in PayPal for
   Venmo, and check its amount against the order.
3. If it matches, run `bin/nff jobs resume checkout <key>` to record
   it now.
4. If it does not match, refund it in Square or PayPal, then run
   `bin/nff jobs drop checkout <key>`. The held money goes back with
   the next jobs run, and the customer can order again.

**`job.giftcard-send.no-secret`.** A gift card is due to be emailed, and
the site has no secret to make its code from: neither
GIFT_CARD_CODE_SECRET nor MAINTENANCE_SECRET is set. Nothing was sent.
The card is paid for and good, and waits until the secret is set. Each
card due meanwhile raises this alert. Set the secret, then send each
card:

1. Set GIFT_CARD_CODE_SECRET for the site in Netlify, and wait for the
   site to redeploy.
2. Run `bin/nff jobs stuck`. It lists each card send waiting this way,
   under giftcard-send, by card number.
3. Send each card with `bin/nff giftcards send <number> --resume`. It
   emails the card, and finishes an order of cards alone.

**`job.giftcard-send.no-address`.** A gift card is due to be emailed,
and it has no address to go to: its recipient's and its buyer's are
both gone. Nothing was sent. The card is paid for and good, and waits
for you. The alert names the card and, for one bought on the site, its
order. Find the address it should go to, then send it there:

1. Run `bin/nff orders show <order>` for the order the alert names. Its
   gift card line holds the address the card was bought for, and the
   order the buyer's email address and phone, unless an account
   deletion cleared them.
2. If the order has no address for the card, reach the buyer by the
   phone it gives and ask where the card should go. With no order, or
   nobody to reach, leave the card waiting: it stays good, this alert
   does not come again, and `bin/nff jobs stuck` keeps it listed.
3. Once you have an address, send the card with
   `bin/nff giftcards send <number> --to <email> --resume`. It emails
   the card to that address, and finishes an order of cards alone. On
   production it asks you to type the card's number first.

(2026-12-15: the no-address alert added, and "nothing was counted"
dropped from the no-secret entry, since payment counts a card before
its send parks. 2026-12-16: the no-address steps no longer send the
farm to a buyer whose address may be the one gone, and `--to` takes
only a card with no address.)

**`job.giftcard-send.maybe-sent`.** A gift card's email was begun by the
site before this version, and may have gone out with a code the site
cannot make again. A new code would stop that one, so the site stopped
and sent nothing. The card is paid for and good. Send the card once
more, with a new code:

1. Run `bin/nff jobs stuck`. It lists each card send waiting this way,
   under giftcard-send, by card number.
2. Send the card with `bin/nff giftcards send <number> --resume`. It
   makes the card a new code and emails it, so the recipient's newest
   email holds the card's one good code and any earlier one stops
   working.

**`job.giftcard-send.secret-changed`.** A gift card's email may have
gone out, its answer lost, and the site's code secret has changed since,
so the site cannot make that email's code again. A new code would stop
the one that may have gone, so the site stopped and sent nothing. The
card is paid for and good. Put the secret back if it changed by mistake.
If not, send the card once more with a new code:

1. Run `bin/nff jobs stuck`. It lists each card send waiting this way,
   under giftcard-send, by card number.
2. If GIFT_CARD_CODE_SECRET was changed by mistake, set it back in
   Netlify, and once the site has redeployed run `bin/nff jobs resume
   giftcard-send <number>`. The email goes again with the code it may
   already hold.
3. If it was changed on purpose, run `bin/nff giftcards send <number>
   --resume` instead. It makes the card a new code and emails it, so the
   recipient's newest email holds the card's one good code and any
   earlier one stops working.

**`job.rename.stuck`.** A customer's email change, or a rename from
the CLI, stopped partway longer ago than its time allows, and nothing
on record lets the site finish it by itself. What its steps did stays
done, and the old address stays closed to sign-in until the job ends.
See where it stopped, then run it again:

1. Run `bin/nff jobs stuck` to see the rename, its step and its last
   error.
2. Run `bin/nff jobs resume rename <key>`, with the key this alert
   names. It goes on from that step.
3. If that cannot be done, run `bin/nff jobs drop rename <key>`, which
   lists what its steps did and undoes none of it.

**`job.rename.tries`.** A customer's email change, or a rename from
the CLI, failed on every try the site allows it, so the site stopped
trying. What its earlier steps did stays done, and the old address
stays closed to sign-in until the job ends. Fix the cause, then run it
again:

1. Run `bin/nff jobs stuck` to see the step and its last error.
2. Fix the cause the error names: a service down, or a record in a
   state the step did not expect.
3. Run `bin/nff jobs resume rename <key>`, with the key this alert
   names. It goes on from that step.
4. If the rename should not finish, run `bin/nff jobs drop rename
   <key>`, which lists what its steps did and undoes none of it.

**`job.rename.move-refused`.** A customer's email change, or a rename
from the CLI, stopped before moving the account's credit: another move
or a deletion holds one of the two ledgers. The new customer record is
written and the old one stays, with the credit, orders and links still
at the old address. Nothing is lost. The old address stays closed to
sign-in until the job ends. Finish the other move first, then resume
the rename:

1. Run `bin/nff jobs stuck` and finish the other job it lists for
   either address.
2. Run `bin/nff jobs resume rename <key>`, with the key this alert
   names. It moves the rest of the account to the new address.

**`job.merge.move-refused`.** A merge from the CLI stopped before
moving the source's credit: another move or a deletion holds one of the
two ledgers. Both accounts are as they were. Nothing is lost. Finish
the other move first, then resume the merge. The losing address stays
closed to sign-in until this merge ends:

1. Run `bin/nff jobs stuck` and finish the other job it lists for
   either address.
2. Run `bin/nff jobs resume merge <key>`, with the key this alert
   names. It moves the source's account onto the target.

**`job.merge.tries`.** A merge from the CLI failed on every try the
site allows it, so the site stopped trying. What its earlier steps did
stays done, and the losing address stays closed to sign-in until the
merge ends. Once it has frozen both ledgers it cannot be dropped, only
finished. Fix the cause, then run it again:

1. Run `bin/nff jobs stuck` to see the step and its last error.
2. Fix the cause the error names: a service down, or a record in a
   state the step did not expect.
3. Run `bin/nff jobs resume merge <key>`, with the key this alert
   names. It goes on from that step.

**`job.merge.source-missing`.** The account at a merge's source was
removed outside the merge while it ran. The merge has ended: finished
at the target if it had begun, or with nothing moved if it had not. The
note says which, and what was not carried. Nothing more to run, and
nothing waits on the farm:

1. A Resend contact not carried stays as its person left it, and a
   withdrawal there already holds at the target.
2. A Square customer not carried keeps its payments, so a refund of an
   order now at the target still finds its payment. When the note names
   the source's Square customer, merging it into the target's in Square
   is optional (2026-12-16: this cited an id the note gives only when an
   order names one).

(2026-12-16: this entry replaced `job.merge.source-gone`, a park that
sent the farm to `jobs drop`, now refused once `freeze` has begun. Its
steps asked the farm to find both customers from masked addresses, and
now list the Square customer's id instead, after QA's fourth look.)

**`job.deletion.merged-away`.** The farm merged this account into the
target this alert names before its deletion could run. Nothing was
deleted, the customer has had no email, and the address stays closed to
sign-in until the deletion ends. Ask the customer whether to delete the
merged account:

1. Ask the customer whether to delete the merged account.
2. If so, run `bin/nff customers forget <target> --apply`, which sends
   the final email.
3. Either way, run `bin/nff jobs drop deletion <key>`, and if the merged
   account stays, tell the customer by hand.

**`job.deletion.no-secret`.** An account's deletion needs new gift cards
for the account's gift card money, and neither GIFT_CARD_CODE_SECRET nor
MAINTENANCE_SECRET is set, so the site cannot make them. Nothing was
deleted, and the address stays closed to sign-in until the deletion
ends. Set the secret, then run the deletion again:

1. Set `GIFT_CARD_CODE_SECRET` as `docs/secrets.md` says, and wait for
   the site to redeploy.
2. Run `bin/nff jobs resume deletion <key>`, with the key this alert
   names.

**`job.deletion.secret-changed`.** The code secret changed after this
deletion may have emailed its codes, so the site stopped rather than
replace them. The cards are good, and the address stays closed to
sign-in until the deletion ends. Put the secret back if it changed by
mistake, then run the deletion again:

1. Run `bin/nff jobs stuck`. It lists this deletion under deletion, by
   key.
2. If `GIFT_CARD_CODE_SECRET` changed by mistake, set it back in Netlify
   and wait for the redeploy.
3. Run `bin/nff jobs resume deletion <key>`. With the secret set back,
   the email goes again with the same codes. Otherwise the deletion
   stops each card's old code, makes a new one and emails the new codes
   once.

**`job.deletion.stuck`.** This deletion stopped before it closed the
account's ledger, and no record holds its address, so the jobs cannot
finish it. See where it stopped, then run it again with the address:

1. Run `bin/nff jobs stuck` for its step and last error.
2. Run `bin/nff customers forget <email> --apply --resume` with the
   address you asked to delete.
3. If it should not finish, run `bin/nff jobs drop deletion <key>`.

**`job.deletion.host-cleared`.** A buying group's host deleted their
account, so the group this alert names has no host. Its round rewards
wait until it has one. Set a new host for the group:

1. Run `bin/nff groups set <group> host=<email>` with the new host's
   email address.
2. The next jobs run settles any reward that waited.

**`job.deletion.tries`.** An account's deletion failed on every try the
site allows it, so the site stopped trying. What its earlier steps did
stays done, and the address stays closed to sign-in until the deletion
ends. Fix the cause, then run it again:

1. Run `bin/nff jobs stuck` to see the step and its last error.
2. Fix the cause the error names: a service down, or a record in a state
   the step did not expect.
3. Run `bin/nff jobs resume deletion <key>`, with the key this alert
   names. It goes on from that step.
4. If the deletion should not finish, run
   `bin/nff jobs drop deletion <key>`, which lists what its steps did
   and undoes none of it.

**`job.rename.stale-mark`.** A rename cut short before the base left its
new account marked, and the old address now holds another account or
none. Or a stopped run of a rename the farm dropped wrote the new
account as it was dropped, and both addresses hold one (2026-12-16:
added with the rename's criterion 38). Nothing was moved, and the mark
is cleared. The old address's newsletter contact and Square customer
were never moved. Check whose
the old address is now, and finish the rename by hand only for the
same person:

1. Run `bin/nff customers list` and find the accounts whose addresses
   match the two this alert masks (their first and last three
   characters).
2. If an account at the old address is the same person's, finish with
   `bin/nff customers merge <old> <new> --apply`.
3. Change the old address to the new one in Resend and in Square only
   where the contact is this person's.
4. If `bin/nff jobs stuck` still lists a rename under the key this
   alert names, run `bin/nff jobs drop rename <key>`. A rename the farm
   dropped already needs nothing more (2026-12-16: this dropped it
   again).

**`rounds.no_host`.** A round's reward for the group this alert names
is due, and the group has no host on record, so the reward waits.
Nothing was granted or lost. Set the group's host:

1. Run `bin/nff groups set <group> host=<email>` with the host's email
   address.
2. The next jobs run settles the reward.

**`rename.mark_cleared`.** A rename cut short before the base left its
new account marked, and the old account is gone. The mark is cleared
and nothing else was moved. The old address's newsletter contact and
Square customer were never moved. Set them right by hand, only where
they are this person's:

1. Run `bin/nff customers list` and find the account whose address
   matches the one this alert masks (its first and last three
   characters).
2. Change the old address to that one in Resend and in Square only
   where the contact is this person's.

## The invariants

Checked at the end of every run against every open order. Each is a
statement that must be true after a healthy run; a violation means
the job is not doing its job even though it ran.

- `paid.not_closed`: no paid order is two or more days past its date
  without an open question.
- `legacy.unpaid`: no order is `submitted`. Nothing makes one any
  more; one still open is from before the checkout moved onto the
  page and needs a person.
- `square.missing`: no paid Venmo order has gone a day without its
  Square copy (`square: null`). The jobs retry it every run; this
  fires when the retries keep failing.
- `order.unreadable`: the rules could not even read the record.
- `stock.hidden` (#499): no tier the order page won't sell, archived
  or `inStock: false` in `data/catalog.json`, has stock above 0 in
  Square at the farm's location. A hiatus or discontinued tier with
  stock sells, and is not one. Checked once a day from 07:00, not
  against the orders; it names the SKU, why the page hides it and the
  count, once per SKU and count, and its alert is never held by the
  hourly mute. Fix the count in Square or the entry in the catalog;
  `bin/nff stock hidden` lists them all. It overlaps the "Hidden but
  in stock" email for archived items (`docs/order-form.md`, "Archived
  with stock"); both stand until James retires one (2026-11-01,
  #494).

## The jobs heartbeat and partial failures

Each order's work in the run is isolated: one order throwing does not
stop the others. Errors and invariant violations go on the run's
report, into the ledger, to the log, and to the alert. The heartbeat
pings the *Jobs* check well only when both lists are empty; otherwise
it posts the report to `/fail`. So healthchecks pages you for a run
that stopped, a run that crashed, and a run that ran but failed part
of its work, through the same channel.

`bin/nff jobs history` prints the last runs, newest first, with the
counts and any errors or violations, from the ledger in the jobs
store (`run/<time>`, two days kept). It needs the Netlify Blobs
variables in `.env.production` and the `--production` flag.

Each run also looks at every resumable job cut short
(`docs/resumable-jobs.md`, "The jobs run"): one nobody is running is
finished when its record can rebuild what it needs or was already
ending, ended by its own rule when it is never finished by hand, and
told once as `job.<name>.stuck` when neither holds. A fault reading
one record is an error of the run. `bin/nff jobs stuck` lists every
unfinished one with the step it stands at, its age, why it waits, its
last error and the steps started and not done. `bin/nff jobs resume <name> <key>`
runs one on from that step, a parked one included, and asks on
production. `bin/nff jobs drop <name> <key>` lists what its steps did,
ends its record, which the run clears an hour later, and undoes
nothing, and asks on every context.
Both ask for the job's key typed back and are logged with who acted.

## The daily emails

**Rotation reminder**, 8:00 on Dec 1 and on each following Dec 8, 15,
22 and 29, to `DEV_NOTIFICATIONS_EMAIL`: the secrets still due. It is
a step of the 15-minute jobs (`lib/rotation.mjs`, the `rotation` entry
of the run report), not a separate schedule. Every secret rotates
between Dec 1 and Jan 1 (`docs/secrets.md`, "Schedule"); the email
lists each name and environment in `docs/rotation-log.md` whose latest
rotation is dated before Dec 1, and the file is bundled into the
function by `included_files` in `netlify.toml`. It also lists the old
credentials still to revoke: each `schedule` rotation since Dec 1 with
no later `revoked` line, and the day to revoke it by. The Dec 1 email
always goes. Later ones, through January (Jan 1, 8, 15, 22 and 29),
go only while the log still shows something due or something to
revoke, and the Dec 29 one, in the last week of December, is titled
FINAL REMINDER. A run that missed a day sends it at the next. The log's line
format is name, date (YYYY-MM-DD), environment, reason, who, split by
`|` or `,`; a line without a date second is skipped. A missing log
makes the email say so. Each send is recorded in the jobs store under
`rotation/<date>`, so a repeat run sends nothing.

**Morning report**, 8:00, only on a morning when a vital sign is
outside its healthy limits or something below waits on the farm
(`morningReportNeeded` in `lib/templates.mjs`; 2026-11-21, #697: it
went every morning before, and a calm morning now sends nothing): the
site's vital signs for the last 24 hours, each with the range a healthy day falls in (orders placed,
paid by card or a wallet, paid by Venmo, payments declined,
cancellations, refunds, open orders paid and not yet fulfilled, mail
failures, jobs runs, errors and violations); a warning, with the
command, when `PICKUP_SCHEDULE` doesn't reach the week after next
(the next deploy would fail on it); then the on-farm pickups within
two days whose time the farm gave up and the customer hasn't
re-picked (W11d); then every message to the farm, from the contact
page or the account page's help form, not yet marked answered, oldest
first, with its age (#167). A message stays on the report every
morning until `bin/nff messages done <id>`; `bin/nff messages` lists
the same. The 8:00 run pings the *Alerts* check well whether or not
the email went, and not when the email failed to send.

**Tomorrow**, 18:00: every order due the next day, grouped delivery,
drop site, on-farm, each with customer and phone, and for a
delivery the address, cooler, gate code and notes, and for every
order what to pack. Not sent when nothing is due (2026-11-20, #697:
it went every day before, saying "Nothing due"), so a quiet evening
is no alarm by itself. On a day with an order due, if it has not
arrived by 18:15, something is wrong; the heartbeat will already
have said so.

**Packing slips**, just in time (#292, #515, #694, `lib/packing.mjs`;
rewritten 2026-11-20 for #694, which ended the Sunday week and the
slips for later days, and again that night for James's revision), to
`FARM_NOTIFICATIONS_EMAIL`: one email per kind of fulfillment, each
with one PDF to print whole. The kinds are on-farm pickups,
market/drop site pickups (the drop site, each market and each pop-up,
together) and deliveries. A kind with nothing to print gets no email,
so a day with nothing at all sends none. Each PDF's cover is that
kind's pick list, each product and tier with its total across its
slips; then its slips by type, place and pickup time. The email lists
each place under the kind with its count, and each order as the
customer's name and its number: "North Scituate drop site: 2 slips",
then "Lee Marchetti (NFF-2611-DS7A)".

- **15:00 the day before:** every slip for the next day and only that
  day: new, revised, a reprint of one printed earlier, or a CANCELED
  sheet for one printed and since cancelled. Subjects: "Packing slips:
  on-farm pickups for Saturday, 11/21", "Packing slips: market/drop
  site pickups for Saturday, 11/21", "Packing slips: deliveries for
  Saturday, 11/21". It is started by 21:00 or not at all, and
  `packing/eve/<day>` keeps it sent with its `cutoff`, the time of the
  run that fixed the packet. A send that fails is retried by every
  15-minute run until it goes, past midnight if need be, and what
  goes is the on-time email: the same orders, words and PDF. It stops
  at the 6:00 run and is never sent after (James, 2026-11-21): a copy
  after 6:00 would mean the farm's email is failing, the bigger
  problem.
- **6:00 the day itself:** only what came in, changed or was cancelled
  after the 15:00 packet read the orders, each order marked "(new)",
  "(changed)" or "(canceled)", under "Packing slips — new since
  yesterday: market/drop site pickups for Saturday, 11/21" and the
  same for the other kinds; nothing for a kind with none late. It
  compares with what was printed, not with the time. A 15:00 packet
  that never went counts as printed, so there is no catch-up email,
  and the run pings the *Packing slips* check's /fail and fails in
  the jobs run's errors. `packing/sent/<day>` stops a second run.

An order moved off its day after its slip was printed goes, with its
revision sheet, to the kind and place its old slip is in. What each
order's slip showed is kept in the jobs store
(`packing/printed/<id>`, contact details and address only as a hash,
30 days past its date), and a reprint comes from comparing the order
with it. After the 6:00 run, an order due that day that changes
anyway (the CLI, a refund noted from Square or PayPal) is mailed at
once as "Changed after printing", with its sheets. The 6:00 run pings
the *Packing slips* check once; a 15:00 success does not ping, so the
check's 6:00 schedule stands, and after a 15:00 failure the check
stays down until the 6:00 run goes.
The staging toolbar's email library previews the emails and a PDF.
Staging's own jobs runs put the emails in the outbox, never in a
mailbox, and a run with `reset` lets the day's 6:00 run go again.

## The log

Every function writes one JSON line per event to the console (as
before) and ships the invocation's lines to Axiom when it returns,
with a 1.5-second cap; a failure to ship is swallowed. Query by
`event` (`order.paid`, `payment.declined`, `order.failed`,
`mail.failed`, `square.webhook`, `paypal.webhook`, `resend.webhook`,
`webhook.rejected`, `jobs.run`, `alert`, `health.checked`, ...), by
`id` for one order, or by `level: error`. The jobs run's full report
is one `jobs.run` line every 15 minutes, so "when did it start" is a
query for the first run whose `data.errors` is not empty. Before it,
each step of the run logs one `jobs.step` line with its `step` name
and `ms` (in `data`), so a sweep growing toward the function's 30 s
limit shows by name (#516). Deploy id and
context ride on every line. Every function is wrapped in
`withLog(name, handler)`, so an exception no handler caught is one
`function.crashed` line with the function's name and the top of its
stack, and an alert, before Netlify answers 500 as it always did.

### The log in Axiom

Axiom makes a field of every key path a dataset is sent, nested keys
included, keeps it until the dataset is vacuumed, and the free plan
stops at 256 fields per dataset. Past that it rejects any line that
would add one, which drops exactly the new errors and events. So a
shipped line has a fixed set of top-level fields and one **map
field**, `data`, that Axiom stores as a single field whatever keys sit
inside it (#571, 2026-11-12). `shape()` in `lib/log.mjs` splits each
line inside `flush`, after the scrub, so every call site follows,
`bin/nff`'s too; the console keeps the flat line.
`test/log-fields.test.mjs` holds the shape for any record.

The fixed fields, each a plain value (string, number, true or false,
or null):

| Field | Holds |
|---|---|
| `_time` | when the line was written |
| `level` | `info`, `warn` or `error` |
| `event` | what happened, such as `order.paid` |
| `message` | the text of a line logged as plain text |
| `error` | the error's text, when it is one |
| `id` | the order's id, on a line about one order |
| `function` | the function, on `withLog`'s own lines |
| `test` | the e2e test a request came from (staging) |
| `source` | `site` for a function, `cli` for `bin/nff` |
| `deploy` | the deploy id, or the context |

Everything else goes in `data`, nesting kept. A fixed key holding an
object or a list (an `error` that is an Error, say) goes in `data`
too, so the top level never grows. A new top-level field is a change
to `FIXED` and to this table.

The map field has to exist on the dataset before a line arrives:
Axiom makes `data` a map field only when told to, and until then
flattens it into fields as before. Create it on each dataset, named
`data`, from the dataset's field list in Axiom's UI or through its
API, then vacuum the dataset's fields to drop the ones no line uses
any more (Axiom's "Map fields" and "Vacuum fields" docs give the
current labels; written from memory on 2026-11-12, #571, since the
cloud run that wrote this could not reach them: correct this line
once checked).

In APL, read a key in the map with a dot or brackets:

```
['northfosterfarm.com']
| where event == "jobs.run" and array_length(data.errors) > 0
| project _time, deploy, data.errors

['northfosterfarm.com']
| where event == "function.slow"
| project _time, function, ms = toint(data["ms"]), path = data.path
```

A key with a dot or a space in its name needs the brackets:
`data["a.b"]`. Values in a map come back as dynamic, so cast them
(`toint`, `tostring`) to compare or sum. For staging, query
`['dev-northfosterfarm.com']`.

## Browser error reports

`assets/scripts/report.js` is built on its own and loaded in the
order page's `<head>`, before the order bundle, so a crash in the
bundle is still caught. It hooks `window.onerror` and
`unhandledrejection`, and `pay.js` reports each failure in its catch
blocks under a fixed `where` name. A report goes by `sendBeacon` to
`POST /api/health` and carries the `where`, the message, the first
frames of the stack, the build's commit, the page's path, the last 20
steps by name (`pay.load`, `square.ready`, `card.attach_failed`,
`pay.press`, ...) and each SDK's state and load time. The server adds
the browser's family and major version from the user agent and keeps
nothing else of it. A page sends five reports at most, and each once.

**What a report may carry** is defined in one place,
`assets/scripts/report/fields.mjs` (#258): the fields the browser
sends, the fields the server keeps, the breadcrumb names and the
scrubber. The reporter builds its body from that list, and the
handler (`lib/client-report.mjs`) drops any key not on it, so a field
cannot leave the browser by accident or be stored by the server. A
thrown error can quote what the customer typed, so both sides replace
anything shaped like an email address or a phone number in the
message and the stack with `[email]` or `[phone]`. A report never
carries a name, contact details or an order;
`e2e/report-privacy.spec.mjs` forces every failure with a fake
customer filled in and fails if any of it reaches `/api/health`. A new
field goes in `fields.mjs` and nowhere else.

A stock check that fails shuts the order page (#333) and reports
`stock.unavailable` (the first load, after its 2, 5 and 15 second
retries) or `stock.final_check` (the look right before a submission),
both `client.error`, so the farm sees how often customers meet the
notice. `/api/stock` itself alerts through the crash handler
(`function.crashed`) whenever it throws; a Square that does not
answer is not a failure, the page then sells from the store's counts.
The farm's archived-stock email goes after the answer, never in it.

What fails decides the kind. Config, init, Square's script, a card
that never answers and both ways gone are
`client.payment_unavailable`, an alert, once for a page load;
everything else (the card field, PayPal, a wallet that fails or never
answers, an uncaught error) is `client.error`, logged at `warn`.

**Source maps.** A production build minifies the scripts and writes
each bundle's map beside it. After the build and before the upload,
the local build plugin `plugins/source-maps` (`bin/maps/stash.mjs`)
moves every map out of `public/` into that deploy's own `maps` Blobs
store (`deploy:<id>:maps`, keyed `scripts/order/main.js.map`), so no
map is ever served. It is a plugin because only plugins get the Blobs
context, and a deploy store because a build may write to no other
(Netlify answers 401 for a site-wide store). The deploy log says what
it did: `[maps] N found, N removed from the site, N kept for <sha>`,
then, if any map was not kept, why. The same line is the plugin's
status (`GET /api/v1/sites/<site>/plugin_runs/latest?packages[]=
./plugins/source-maps`, its `summary`), and a JSON line before it
(`"event":"maps.env"`, also the status's `text`) says whether the
build had a Blobs context and a commit, never a value. Nothing in it
can fail a deploy: a store that will not take the maps, or a minute
gone by, costs the maps only, and every map is removed regardless.

To read a stack, save the report's log line (the JSON from Axiom) to
a file and run

```
bin/nff --production errors show report.json
bin/nff --staging errors show stack.txt --sha <commit>
bin/nff --production errors show report.json --deploy <deploy id>
```

It finds the newest ready deploy of the report's commit on the
context's branch (`main` for `--production`, `staging` for
`--staging`; any branch with neither flag) through the Netlify API,
reads that deploy's maps with the env file's `NETLIFY_SITE_ID` and
the Keychain's Netlify token, and prints each frame as the original file,
line and column, with the line of source. `--deploy` skips the
lookup; `-` reads the report from standard input.

The maps live as long as their deploy. The published deploy keeps
them; Netlify deletes an unpublished deploy, and its stores with it,
after its retention (30 days on the Starter plan). So a report from a
build more than 30 days old that is no longer live cannot be mapped:
`errors show` says no ready deploy built it.

## What is deliberately not here

- A synthetic daily checkout. It would charge a real card every day.
  The QA guide's occasional $1 order does the job.
- A hosted error tracker (Sentry). The log has the events, the
  errors' messages and, for an exception no handler caught, the top
  of its stack, and the order page reports its own errors to it with
  private source maps; add one if that proves too thin.
- Monitors scripted from `bin/nff`. The five are made by hand in
  UptimeRobot for now; scripting them through its API comes after
  launch.
- Anything on the dashboard's side. When the delivery route batch
  exists there, it should report to the same healthchecks account with
  the same shape: a heartbeat, a count of stops, and a fallback that
  publishes the manifest unsorted rather than nothing.
