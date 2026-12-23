# Recorded fixtures

Each file under `square/`, `resend/` and `paypal/` is a real answer
from the vendor, recorded once and replayed by the tests. A fake that stands in
for a vendor returns these, never an object written by hand (James,
2026-10-26, #471).

## Refreshing them

```
bin/fixtures/record ~/Code/nff/north-foster-farm/.env.staging
```

The env file must say `SQUARE_ENV=sandbox`; the script refuses any
other. It sends the requests our own code builds (`bin/fixtures/request.mjs`
runs `lib/square.mjs` and `lib/mail.mjs` against a stub and prints what
they would send) to Square's sandbox with HTTPie, chains the ids from
one answer into the next, and keeps each raw answer in
`.ignored/fixtures-raw/` (git ignores it). It then runs
`bin/fixtures/scrub`, which writes the files here. The token is never
printed or written. It adds a Resend send to `delivered@resend.dev`
only if the env file holds `RESEND_API_KEY` and `MAIL_FROM`; staging
holds no Resend key by design, so by default it skips that.

`bin/fixtures/scrub` alone redoes the scrubbing from the raw files. It
lists the paths of any strings that no rule covers and that do not look
harmless; add a rule for each, never edit a fixture by hand.

## The 14-day rule

Every fixture's `_source` holds `recorded`, the date of its answer,
and `route`: `record` when `bin/fixtures/record` makes it, or
`hand: <the step or reason>` when a person must. `npm test` runs
`bin/fixtures/pretest` first, which prints one line counting the
fixtures 14 days old or more, those a re-record would refresh, and
the Square fixtures with no recorder case. CI's job summary lists
them all (`recorder-cases.txt`, which the recorder writes, names the
cases). `bin/fixtures/age` lists every fixture with its route
and age (`--json` for a list), and always exits 0. Neither fails for
age, though both refuse a malformed `NFF_FIXTURES_TODAY`.

On the Mac, `NFF_FIXTURES_ENV=<the recorder's env file> npm test`
prints the list and re-records too: any stale `record` fixture means
one full run of the recorder into a scratch folder. The new fixtures
replace the old, and the tests run, only if the recorder passed, every
fixture kept its shape (the same keys and types; values and array
lengths do not count), and the scrub left no string to review. If not,
the run names the fixtures, and each changed shape's field path, never
a value, and stops with no fixture touched. Only the recorder reads
the env file.

The review clears four kinds of string the recorder's fixtures hold
(2026-12-16): a `FIXTURE-` Venmo stand-in as a tender's or payment's
`source_id`, an address at `example.com`, a `metadata.group` that is a
key in `data/groups.json`, and a catalog `variation_name` of one
lowercase word (`each`). Anything else of those kinds is still listed.
The re-record's check also lists any free text, under a key other
than a note's, that holds a note's first or last four words (or the
whole of a shorter note) from any fixture of the same recording: a
typed note come back whole or cut short.

Where a fixture's `_source` was a note (under `github/`, `netlify/`,
`resend/` and `stock/`, `square/inventory-counts-hidden` and
`paypal/refund-422-insufficient-funds`), the note is now `_source.by`
and the date is that of the commit that added the file (2026-12-15).
`netlify/redeploy.json` is shaped, never recorded. PayPal's are routed
by hand (step 1 below).

## What a file holds

```json
{
  "_source": { "service": "square", "environment": "sandbox",
    "recorded": "2026-10-26", "route": "record",
    "squareVersion": "2026-09-16", "by": "..." },
  "status": 200,
  "request": { "method": "POST", "path": "/v2/payments",
    "headers": {}, "body": {} },
  "response": {}
}
```

`response` is the body the vendor sent and `status` its HTTP status.
`request` is what our code sent, so a test can hold the code to it.
Ids, idempotency keys, fingerprints, emails, phone numbers, names and
addresses are placeholders (`ORDER_ID_1`, `customer@example.com`). The
same value has the same placeholder in every file, so the payment in
`payment-card-ok` is the one `order-get-paid` lists as a tender.
`test/recorded.mjs` loads them.

## Who uses them

- `lib/fake-square.mjs` (SQUARE_ENV=fake) answers every Square call with
  a recording, with the request's ids, amounts and status put in, and
  read by the same code that reads Square's answers. It remembers what
  it was told in this process (`forgetFake()` clears it) and refuses
  what Square refused: a payment off the order's total (over or under;
  there are no part payments), on a paid order, or for nothing; a refund
  over what is left; a payment key reused with another body; a payment
  on a cancelled order; a payment key over 45 characters and an order
  key over 192. It takes what Square took: an order key reused, and a
  refund key of any length. The refusal it throws is the recorded one.
  (2026-10-29: the cancelled order moved to the refusals with
  `payment-order-canceled`.) Its `getOrder` lists the order's own
  discounts and service charges in the shapes of
  `order-get-line-discount` and `order-get-discount-fee-zero`, or of
  the balance recordings for an order store credit or gift card money
  paid some of (2026-12-15), and leaves the key out when there are
  none, as Square does.
- `test/square-replay.test.mjs` serves the recordings to the real
  functions of `lib/square.mjs` and holds what they send to what each
  was recorded with. Change a request and it fails until the recorder
  runs again.
- `test/fake-square.test.mjs` holds the fake to Square's rules.
- `test/fake.test.mjs` and `test/square.test.mjs` take their Square
  bodies from here. `test/recorded.mjs` loads and serves them.
- `test/mail-replay.test.mjs` does the same for Resend, if recorded.

## Square

| Fixture | What our code does |
| --- | --- |
| `locations-list` | `customerOrders` lists the account's locations |
| `customers-search-none`, `-found` | `findOrCreateCustomer` and `customersByEmail` search by email |
| `customers-search-email-refused` | the search for an address Square refuses: 400 INVALID_VALUE on `email` (#678). The recorder keeps the first of its candidates the sandbox refuses; on 2026-11-19 that was two periods in a row before the `@`. Recorded in the sandbox 2026-11-19. |
| `customer-create`, `customer-create-replay` | creates the profile; the same key again |
| `customer-update`, `customer-delete`, `customer-delete-gone` | `renameCustomerEmail`, `deleteCustomer` (404 once gone) |
| `customer-get`, `customer-get-no-email` | an invite reads its Square customer before linking it (#718): the profile with its email address, and one made with none, as a customer known only to Square. The recorder makes and deletes that second profile itself. Recorded in the sandbox 2026-11-21. |
| `customer-update-reference` | `setCustomerReference`: a member's code as the profile's `reference_id` (#131). Recorded in the sandbox 2026-11-12. |
| `order-create-pickup`, `-delivery`, `-external`, `-cash` | `createOrder` (`buildOrder`) |
| `order-create-catalog` | a line by `catalog_object_id`; only if the sandbox has a catalog |
| `order-create-replay`, `order-create-key-reused` | the same key and body; the same key, another body |
| `order-create-zero`, `order-pay-zero`, `order-get-zero-paid` | a $0 change order paid with `PayOrder` and no payment ids (the credit path) |
| `payment-card-ok` | `createPayment` with `cnon:card-nonce-ok` |
| `payment-card-declined`, `-rejected-cvv`, `-rejected-postalcode`, `-rejected-expiration` | the sandbox's decline nonces |
| `payment-external`, `payment-cash` | a Venmo tender recorded on Square; cash taken by the farm |
| `payment-replay`, `payment-key-reused` | the same key; the same key with another amount |
| `payment-already-paid`, `payment-order-canceled` | a payment on an order already paid, and on one cancelled |
| `payment-zero-amount`, `payment-zero-order` | a $0 card payment, alone and against a $0 order |
| `payment-over-total`, `payment-under-total`, `order-get-part-paid` | more than the order total (refused), and part of it |
| `order-create-short` | the order those two pay |
| `payment-get`, `payment-get-refunded` | `getPayment`, before and after a refund |
| `refund-create`, `refund-replay`, `refund-get`, `refund-too-large` | `refundPayment`, `getRefund`, and a refund over what is left |
| `order-get-paid`, `-paid-external`, `-paid-cash` | `getOrder` with its tenders |
| `order-get-open`, `-before-cancel`, `-canceled`, `-after-refund`, `-completed`, `-catalog` | `getOrder` in each state the code reads |
| `order-update-fulfillment` | `updateFulfillment` (a customer's change) |
| `fulfillment-cancel`, `order-update-stale-version` | `cancelFulfillment`; the same version again (VERSION_MISMATCH) |
| `order-create-refunded-card`, `payment-refund-card`, `refund-create-full-card`, `refund-get-full-card`, `order-get-refunded-full-card` | a pickup paid by card and refunded in full in Square (#775) |
| `fulfillment-cancel-refunded-card` | `cancelFulfillment` on that order: Square closes it (#775) |
| `order-create-refunded-external`, `payment-refund-external`, `refund-create-full-external`, `refund-get-full-external`, `order-get-refunded-full-external` | a pickup paid as an external (Venmo) tender, its PayPal refund repeated on Square in full (#775) |
| `fulfillment-cancel-refunded-external` | `cancelFulfillment` on that order: Square closes it too, though production refused one with a 400 on 2026-11-21 (#775) |
| `order-complete` | `completeOrder` |
| `order-cancel-refused` | the order alone, cancelled while its fulfillment is open: 400 INVALID_VALUE |
| `order-cancel-fulfillment`, `order-cancel`, and the same with `-catalog` | `cancelOrder` after a decline: the fulfillment, then the order |
| `orders-search-recent`, `-open`, `-customer` | `findPaid`, `searchOpenOrders`, `customerOrders` |
| `catalog-search` | the recorder's own lookup of a sandbox variation id; no function of ours searches the catalog since staging's stock moved to production's `/api/stock` |
| `inventory-counts` | `inventoryCounts` |
| `order-create-line-discount`, `order-get-line-discount`, `order-cancel-line-discount` | `createOrder` with a LINE_ITEM discount per member-priced item (#514) |
| `order-create-discount-fee-zero`, `order-get-discount-fee-zero`, `order-cancel-discount-fee-zero` | `createOrder` with one ORDER discount and a $0 delivery service charge (#514) |
| `order-create-store-credit`, `order-get-store-credit`, `order-cancel-store-credit` | `createOrder` with more store credit than the products and the fee: the "Store credit" discount capped at the products, no delivery charge, nothing due (#1029; re-recorded 2026-12-15 once store credit paid fees: it held the delivery fee whole). Replaces the hand-recorded `create-order-credit-over-items` of 2026-10-26. Recorded in the sandbox 2026-12-15, as are the rows below. |
| `order-create-store-credit-fee`, `order-get-store-credit-fee`, `order-cancel-store-credit-fee`, `order-cancel-store-credit-fee-fulfillment` | store credit on the products and $3 of the fee: the "Store credit" discount and a $2 delivery charge (#1029, 2026-12-15) |
| `order-create-gift-card-fee`, `order-get-gift-card-fee`, `order-cancel-gift-card-fee` | gift card money on the products and $3 of the fee: the "Gift card" discount and a $2 delivery charge (#1029) |
| `order-create-gift-card-fee-zero`, `order-get-gift-card-fee-zero`, `order-cancel-gift-card-fee-zero` | gift card money over the products and the whole fee: no delivery charge, and the note says what the card paid (#1029) |
| `order-create-both-balances`, `order-get-both-balances`, `payment-both-balances`, `refund-create-both-balances`, `refund-get-both-balances`, `order-get-refunded-both-balances` | store credit, then gift card money, then a card for the rest, refunded in full (#1029) |
| `order-create-split` | step 5, case 1 of the design's "Sandbox recordings" (pull request #1070, gift card money as a payment; bodies written by hand from it, recorded in the sandbox 2026-12-15): a pickup, $60 less a $15 "Store credit" discount, a $45 total that 2 to 7 pay. The rows below to case 15 are step 5's too, recorded before 5.1 is built; `order-create-gift-card-fee`, `-fee-zero` and `-both-balances` above go once 5.1 lands |
| `payment-card-delayed` | case 2: the card's part, `autocomplete: false`, `delay_duration: "PT1H"`: approved and held |
| `payment-gift-card-delayed` | case 3: $8 `EXTERNAL`, `OTHER_GIFT_CARD`, `autocomplete: false`: approved and held, or refused (then 5, 6, 7 and 13 are skipped) |
| `order-get-split-approved` | case 4: the order before PayOrder, as `findPaid` sees an unfinished attempt |
| `order-pay-split`, `order-pay-split-replay` | case 5: PayOrder with both payment ids, then the same key again |
| `order-get-split-paid`, `payment-get-gift-card`, `payment-get-card-split` | case 6: the two tenders, the gift card payment's `external_details`, the card's `receipt_url` after PayOrder |
| `orders-search-split` | case 7: `findPaid`'s search listing the order with both tenders |
| `order-create-split-probe`, `payment-card-delayed-probe`, `payment-gift-card-autocomplete-part` | case 8: a held card payment, then gift card money for the rest with `autocomplete: true`; what it made is cancelled and not kept |
| `order-create-split-cancel`, `payment-card-delayed-cancel`, `payment-gift-card-delayed-cancel`, `payment-cancel-card`, `payment-cancel-by-key-gift-card`, `order-get-split-canceled`, `order-cancel-split-fulfillment`, `order-cancel-split` | case 9: the card cancelled by id, the gift card payment by its key, then the order |
| `order-create-gift-card-only`, `payment-gift-card-full`, `order-get-gift-card-paid` | case 10: a delivery, $30 and a $5 fee, paid by one $35 gift card payment |
| `order-create-credit-gift-card`, `payment-gift-card-rest` | case 11: store credit on $40 of products and $2 of the fee (a $3 charge), $3 of gift card money |
| `order-create-venmo-split`, `payment-venmo-delayed`, `payment-gift-card-venmo-delayed`, `order-pay-venmo-split`, `order-get-venmo-split-paid` | case 12: a held `SOCIAL` payment and a held gift card payment, completed together |
| `refund-gift-card-part`, `refund-gift-card-rest`, `refund-get-gift-card`, `payment-get-gift-card-refunded`, `refund-gift-card-too-large` | case 13: $3, then $5, of the split order's gift card payment, and a refund past what is left |
| `gift-cards-list-before`, `order-create-gift-card-item-type`, `payment-gift-card-item-type`, `order-get-gift-card-item-type`, `gift-cards-list-after` | case 14: a "Gift card No. 2026-901" line of `item_type: "GIFT_CARD"`, no fulfillment, paid by card, and the seller's own gift cards before and after (ids and GANs numbered) |
| `order-create-gift-card-item-type-mixed` | case 15: the same line beside a product with a "Member price" line-item discount |
| `order-get-missing` | `getOrder` for an id no order has: 404 NOT_FOUND |
| `order-create-key-45`, `-46`, `-192`, `-193` | CreateOrder takes a key of 192 characters and refuses 193: 400 VALUE_TOO_LONG |
| `payment-key-45`, `payment-key-46` | CreatePayment takes 45 characters and refuses 46: 400 VALUE_TOO_LONG |
| `refund-key-45`, `-46`, `-192`, `-193` | RefundPayment took all four in the sandbox; production's limit is untested, and `lib/square-key.mjs` holds a refund key to 45 |

## Resend

| Fixture | What our code does |
| --- | --- |
| `resend-send` | `sendMail` with html, Reply-To, a header and an attachment |
| `resend-send-refused` | the same send from a sender the key may not use |
| `resend-send-invalid` | a send Resend rejects with 422 |

## PayPal

James's live $5 Venmo test in production on 2026-11-21, 08:55 to
09:27 UTC (#708), saved by the recorder (`bin/nff record open
--production`, then `record pull`), scrubbed with `bin/fixtures/scrub
--strict`. Each file is named for its time, method and path; look one
up by what it recorded (`test/recorded.mjs`), not by name. Three
orders: `ORDER_ID_1` was approved and declined, `ORDER_ID_2` an older
one left unpaid, and `ORDER_ID_3` the one paid, as `CAPTURE_ID_1`, and
refunded as `REFUND_ID_1`. The first and third both carry our
`CUSTOM_ID_1`. The merchant's own address became
`customer@example.com` with the rest: it is the payee, and the
refund event's `payer`. Two later reads of `ORDER_ID_1` and
`ORDER_ID_2`, identical to the ones kept, were left out. No refund
read (`refunds check`) was recorded.

| Recorded | What our code does |
| --- | --- |
| `POST /v2/checkout/orders` (two, 201) | `createOrder` |
| `GET /v2/checkout/orders/ORDER_ID_1`, `ORDER_ID_2` | `getOrder`: approved with its payer, and never approved |
| `POST .../ORDER_ID_1/capture` (422) | `captureOrder` declined: INSTRUMENT_DECLINED |
| `POST .../ORDER_ID_3/capture` (201) | `captureOrder` paid |
| `POST /v2/payments/captures/CAPTURE_ID_1/refund` (201) | `refundCapture` |
| `POST /api/paypal/webhook`, PAYMENT.CAPTURE.COMPLETED and .REFUNDED | the deliveries as our webhook got them, with its reply |
| `POST /v1/notifications/verify-webhook-signature` (two) | `verifyWebhook` for each delivery: SUCCESS |
| `refund-422-insufficient-funds` | a refused Venmo refund; posted by James on 2026-10-27 for #490 |

## GitHub

Recorded with `gh api` and scrubbed of author names, emails and the
actor's login. Each JSON file's `_source` names its requests and date.

| Fixture | What it stands in for |
| --- | --- |
| `github/e2e-staging-runs.json` | the full staging runs `bin/promote.mjs` reads |
| `github/e2e-dispatch.json`, `-failed.txt`, `-gate.txt` | a dispatch of `e2e.yml`, a queued, a passed and a failed run, their jobs and the failed jobs' logs, for `bin/nff e2e` (#610) |
| `github/e2e-exempt.json`, `e2e-exempt-*.txt` | the two full staging runs of 2026-11-18 and three `e2e.yml` runs, their jobs and shard logs, and staging's pushes, for the staging exemption (#654); the failed `e2e.yml` run's log is `e2e-verdict-escapes.txt` |
| `github/e2e-flaky-issues.json` | the open milestones, open issues of Next release, an issue and a comment, for filing flaky tests (#693) |
| `github/e2e-retry.json`, `e2e-retry-*.txt` | two staging-workflow and two `e2e.yml` runs with Playwright's retries on, from a scratch branch, one holding only a flaky test and one also a test failing every try, their jobs and logs (#693; how they were made is in `test/promote-retry.criteria.mjs`'s header) |

## Still to record by hand

These need a person; none is scripted. (2026-11-21: PayPal, the
first item here, was recorded; see "PayPal" above.)

1. **PayPal again, when its shapes change.** The recorder saves calls
   as they happen: `bin/nff record open --production` (or `--staging`
   for the sandbox), pay with Venmo on the order page, refund with
   `bin/nff orders refund <id> --record --production`, check it with
   `bin/nff refunds check --record --production`, wait for both
   webhooks, then `bin/nff record pull --production` and
   `bin/fixtures/scrub --strict`, which fails while any string in a
   request or a response is still to review. Pull writes
   `.ignored/fixtures-raw/` in the envelope shape above,
   `service: "paypal"`; records never pulled are deleted after 7
   days.
2. **Square webhooks (R4).** One real `refund.updated`, one
   `order.updated` and one `payment.updated` delivery, with the
   `x-square-hmacsha256-signature` header and the notification URL it
   was signed for. Point a sandbox subscription at a request catcher,
   run a payment and a refund, copy the three bodies.
3. **Resend 429.** A real rate-limit answer cannot be asked for; copy
   one from a log if it ever happens.
