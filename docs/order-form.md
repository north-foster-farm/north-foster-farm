# The order form at `/order`

The form takes an order, recomputes every figure on the server, takes
the payment on the page, and only then records the order: a Square
order with its fulfillment and the payment against it. Until the money
is in, the order is a draft in the customer's browser and nothing
else. Cards and the wallets (Apple Pay, Google Pay, Cash App Pay) go
through Square's Web Payments SDK; Venmo goes through PayPal's button
and is recorded on the same Square order as an external tender.

```
/order  (Hugo page, catalog and terms inlined as JSON)
   │  GET  /api/dates            dates and the server clock, on load
   │  GET  /api/checkout/config  the SDK ids for this deploy
   │  POST /api/orders           validate, recompute, take the money,
   ▼                             record the order
netlify/functions/{dates,checkout,orders}.mjs
   ├── lib/checkout.mjs   the two roads to a paid record
   ├── lib/square.mjs     customer → order → payment; refunds
   └── lib/paypal.mjs     PayPal order → capture; refunds; webhooks
```

## Sources of truth

- `data/catalog.json`: prices, SKUs and stock. Read by the page, the
  functions and `bin/stock`.
- `data/delivery.json`: terms, date rules, holidays and the delivery
  area. Read by the page, the functions and the policy page.
- `data/discount-codes.json`: the discount codes, `{ code, label,
  off }` with `off` in whole dollars. Read by the functions; the page
  gets only their SHA-256 hashes.

Pure logic lives in `assets/scripts/order/lib/*.mjs` and is imported by
both the browser bundle and the functions, so a price, a cutoff or a
ZIP rule exists once. `npm test` covers it.

### The catalog

`data/catalog.json` is price list 2026-v10, its `version`, dated
2026-12-15 by its `date` (James, 6305650920). v10 renames the feet,
below. It holds 37 SKUs in 11 render groups,
every item in one array with an `inStock` flag. The identifier is the
SKU. One sold by weight carries its tier's bounds in tenths of a
pound, two digits each, inclusive: `NFF-CHK-WHL-20-24` is
"2.0 – 2.4 lbs", and an "and up" tier tops out at `99`. Eggs and
sausage carry no bounds (`NFF-CHK-EGG-LG`, `NFF-CHK-SAUMPL`). The
SKUs took this form on 2026-10-21 (#267, #287), and the feet's,
`NFF-CHK-FET-10-14` for "Feet, 1.0 – 1.4 lbs", on 2026-12-15 (James,
#287). Square's variation carries it too. Every SKU sold by weight
now meets the tier rule. `docs/sku-map.csv` lists each old SKU with
its new one and the date, and `test/sku.test.mjs` holds the catalog
to both. Past orders still name the old SKUs, and every reader of a
stored order's lines maps an old one to its new one through
`data/skuAliases.json`, a copy of the map the test keeps equal to it:

- the order page, in a Reorder link (`?add=`), a saved cart, and a
  paid order being changed, whose lines it shows and holds as
  available under their current SKUs (`heldOf`)
- an order's change (`canChange`, `planEdit`, `farmEdit`), which
  saves a renamed line under its new SKU
- the emails about a changed order, which list a line as added or
  removed only when its quantity moved
- the packing slip's revision sheet, the day's pick list and a buying
  group's totals (`linesByCurrent`, `pickList`, `roundSummary`)
- the store's stock counts: a count kept under an old SKU counts for
  the new one, and the next write moves it to the new key
  (`docs/rollback.md` covers a rollback across that move)

(2026-12-15, #287: this said an order holding an old SKU can't be
changed.) A Reorder link's SKU the page can't name gets "Some items
from that order have changed. Please add them again.", never the SKU
itself. An order holding a SKU no rename leads to can't be changed
(`canChange` is false), only cancelled, so a save can never drop and
refund the line. **From 1 January 2027
a SKU never changes** (James, 6305014532): moving a tier boundary is a
new variation with a new SKU, a row in the map, and the old one
`archived`. `squareVariationId` is null
until the catalog is seeded into Square; while it is null the order
handler sends an ad hoc line item with the same name and price, so the
form works before the seed and switches to catalog lines after it.

No price carries a unit word (#267, James, 6305365293): every product
reads name, tier, price, as in "Wings · 1.0 – 1.9 lbs · $10". The
catalog has no `unit` field. An item's `note` follows the price where
it says something the tier doesn't: "Grade A" for eggs, the links per
pack for sausage (6305373706).

A line is named "Group, label" ("Wings, 1.0 – 1.9 lbs") in the cart,
the stored order, the emails and the errors. A group with `"lines":
"name"` uses each item's own `name` instead: Other Items, whose lines
read "Livers, 1.0 – 1.4 lbs" and "Feet, 1.0 – 1.4 lbs" (#267). The same
name is the item's row on the order page and in search, where a cut
shows its tier. `indexCatalog` works out `lineName`, and `row` for
the grouped cart; `order/groups.html` gives the templates `row`.

An item with a `grade` (the eggs, "Grade A"; #300, Rhode Island's
250-RICR-40-20-7) says it before its label wherever a line is named:
"Eggs, Grade A · Large" (#336) in the cart, the stored order and so
the emails, the account page, the pick list, the CLI and search.
Square names a line sent with its variation id, as in production,
from its own catalog, so the egg variations there are named "Eggs,
Grade A · Large", "Eggs, Grade A · Medium" and "Eggs, Grade A ·
Small" (a step in Square, #237); `squareName` only names a line sent
without one, and takes the same line name. The order page's row keeps
"Large" and shows the grade where a note goes. Orders placed before
keep the names they were stored with. The catalog's `grade` is the one
source (`graded` in `lib/catalog.mjs`).

Pack weights (#267, James, 2026-10-20 and 21). The smallest pack sold
is 1.0 lb; anything lighter is a family pack, kept by the farm and
never entered into stock. Whole chickens and sausage are exempt. A
pack's weight rounds to the nearest tenth of a pound (.x5 up) and
matches the tier whose name holds it: 1.25 lbs is 1.3, "1.3 – 1.4
lbs". The names govern, and the SKUs carry the same bounds. No
customer page states the minimum (James, 6305274262).

The Square import CSV is generated from the same table and reads this
file for availability, so the two cannot drift.

### Stock

`bin/stock` walks the catalog one keypress per item, shows a diff,
writes the file, and offers to commit and push. Pushing `main` deploys.
That flag is the coarse switch. On top of it the `stock` store keeps a
count of packs per SKU (`counts`), set by the CLI and moved by orders:
down when an order is paid, back up when it is cancelled. `GET
/api/stock` gives every item's `{ inStock, available }`; the page asks
on load, as the customer adds, changes a quantity or opens the cart,
on return to the tab, once a minute and before paying, never more
than once in 15 seconds and not at all after five minutes without
input (#908, `order/stock.js`). It marks rows out of stock, shows "N
left" at five or fewer, clamps the cart and says so in an alert.
Search reads the same answers: through the page's reader here, and
on every focus of its field elsewhere. The order handler checks the same counts and
answers `422` with `lines.<sku>` errors plus the fresh `stock`.

Square's count wins (#267, James, 6304555099). Every sale, on the
phones at a market or on this site, and all stock live at one Square
location, North Foster Farm, which is `SQUARE_LOCATION_ID`. Square's
`IN_STOCK` counts there (`inventoryCounts` in `lib/square.mjs`, at
most 1.5 s) are what the page and the order check sell by, wherever
Square counts a SKU. Each order and edit check reads them fresh and
logs `stock.checked` with `via: "square"` or `"store"`. `/api/stock`
is public, so it reads them from a snapshot in the store (`square`,
with its time), refreshed at most every 15 s, so that a run of calls
cannot spend the token's rate limit, which the payment calls share;
in production it also answers 429 past 120 calls from one address in
ten minutes.

A SKU Square doesn't count (tracking off at the farm) keeps the flag
and the store's count. So does a variation that tracks inventory but
has no count entered: the farm enters a count for every variation it
tracks. If Square fails or is slow, the read logs
`stock.square_unread` and the store's counts stand, so set them with
`bin/nff stock set` as before. Website orders still move the store's
counts; no SKU is counted twice, since each sells by Square's count or
the store's. The sandbox's item library has its own ids, so staging
and development never ask and go by the store alone.

### Restock types

Every catalog item has a `restock` type (#267, James, 2026-10-20). It
is presentation only: Square stays the database for names, prices
and counts, and the field moves to Supabase with the dashboard later.
It says what an item out of stock shows in place of its quantity:

| `restock` | Out of stock, it says |
|---|---|
| `seasonal` | "Back in spring", the season from `restockSeason` |
| `soon` | "Returning soon" |
| `hiatus` | "On hiatus" |
| `discontinued` | "Not available" |
| `hidden` | Nothing: hidden while out, under either Show choice |
| `archived` | Nothing: hidden everywhere, whatever the stock |

Stock wins over every type but `archived`: an item in stock sells
normally. An item with no type is hidden while it is out, as is a
`hidden` one (#492), which is for the boundary tiers that only sell
the processor's oversized packs. While out it is not on the order
page, under Full catalog, in search or in the page's Product markup;
when Square counts some, it shows and sells. Its SKU and Square item
stay, so the POS, processing-day counts and member pricing still
cover it, and a past order or receipt holding it names it as any
other line. Such an item keeps `inStock: true`, so that Square's
count decides.

Today (James, #274, 6330468558, and #492): large eggs `soon`; medium
and small eggs and both sausages `hiatus`; whole
chickens from 4.5 lbs, boneless breasts of 1.7 lbs and up, bone-in
thighs of 2.0 lbs and up and wings of 3.0 lbs and up `hidden`;
Cornish hens and ground chicken `archived` (2026-v9); every other
item `seasonal` with `restockSeason: "spring"`, feet included, since
until spring nothing but eggs is restocked (2026-11-01, #494: feet
were listed as `soon`; `data/catalog.json` has them `seasonal`).
Outside the off-season a sold-out
whole-bird tier goes back to `soon`, not `discontinued`.
Switching one is a catalog edit and a deploy. The labels live in
`layouts/partials/order/restock-label.html`.

Every type but `archived` describes only the sold-out state, so no
type may hide stock (James, #303 6454589969, 2026-10-27): a `hiatus`
or `discontinued` item with stock sells, as it should. What can still
hide stock is a tier the page won't sell whatever its count, an entry
with `inStock: false` or an `archived` one, that Square counts above
0: packs on hand that nobody can order (#499). The jobs check once a
day from 07:00: each such tier at the farm's location goes on the
run's invariants as `stock.hidden`, with its SKU, why it is hidden
(`inStock false` or `archived`) and its count, and the
`jobs.invariants` alert goes out (`docs/monitoring.md`). A SKU is told
once per count, and marked told only once the alert is sent.
`bin/nff stock hidden` prints every such tier with its count on
demand, read only, and exits 1 when one has stock. Fix the count in
Square, or the entry in `data/catalog.json`.

**Always in stock** (#511, James, 2026-10-28). No item carries this
mark: Large eggs lost it in the #905 hotfix (James, 2026-11-22), since
eggs run out, and are counted from Square like every other item. The
mechanism stays in the code for now. An entry with
`alwaysInStock: true` would sell by its `inStock` flag and nothing
else. Whatever Square or the store counts, 0 or below included,
`/api/stock` would report it `{ inStock: true, available: null }`: the
order page and search show no count and cap no quantity, the cart is
never lowered for it, and checkout and `POST /api/orders` never
refuse it for stock. Square's own "Mark as sold out" is not read:
with inventory tracked, Square sets that same flag by itself when the
count reaches 0.

The order page's **Show** control (`order/restock.js`, James,
6303649455) is a radio group (`role="radiogroup"`, named "Show"
for a screen reader, with no visible label since #274) alone and
centered at the top of the catalog, drawn as the cart's segmented
control, the chosen side
lighter: **"In stock"**, the default, shows only what is in stock;
**"Full catalog"** also shows every out-of-stock item with a type.
The choice is remembered on the device (`localStorage`, key
`nff-order-in-stock-only`; blocked storage leaves "In stock").
Under Full catalog an out-of-stock item is greyed, with its label in
the stock note and no quantity control; its inputs are disabled, so
it cannot be added (`?add=` of one says "Not available"). A
category with nothing showing goes, with its sidebar link, and comes
back when Full catalog shows it. The build marks a row out from the
catalog flag (`data-out`, hidden) and `/api/stock` takes over when
it answers.

Search lists every item but an archived one, whatever Show says:
one out of stock shows its label in place of its price, greyed, and
its Add is off. The build leaves archived items out of the page,
search and `llms.txt`; `/api/stock` reports them out and the
validator refuses them.

**Archived with stock.** Each `/api/stock` read looks for an archived
item stock has on hand (a count above 0, or flagged in stock and not
counted). It emails `FARM_NOTIFICATIONS_EMAIL`, and no one else, once
a product a day ("Hidden but in stock", `stock/archived/<day>` in the
jobs store), and the morning report lists each one until the type is
changed or the count zeroed. `test/restock.test.mjs` holds it. It
overlaps the daily `stock.hidden` invariant above, which covers
archived tiers too, alongside `inStock: false` ones; the two are
separate alerts until James picks one to retire (2026-11-01, #494).
`stock.hidden` is not the `hidden` restock type: that type hides a
tier while it is out, and the invariant flags one hidden with stock.

**Archived in a paid order** (James, 6305650920). An archived item
stays in the catalog, so a paid order that holds one still names it.
Changing that order keeps the line: `validateOrder` takes `held`, what
the order already holds, and lets a line that sold out or was archived
since keep up to that many, never more ("... is not available."
past it). On the page, the product list carries every archived item
in a hidden "Not available" section (`order/archived.html`,
never in the sidebar or search). Edit mode shows the rows the order
holds, labelled "Not available", and caps each at its held
quantity. A cancel needs nothing: it doesn't read the catalog.
`test/edit.test.mjs` and `e2e/archived-edit.spec.mjs` hold it.

## Rules

Money is integer cents, in this order. Client figures are display only.

```
subtotal    = Σ qty × unitPrice
bulk        = highest tier where subtotal >= threshold   (never stacked)
group       = customer's discountGroup percent × subtotal (signed in)
code        = a known discount code's `off`, capped at the subtotal
lock        = Σ qty × (unitPrice - member price), a buying group member
friends     = Σ qty × the item's Friends and Fam amount (friends perk)
family      = subtotal                                    (family perk)
discount    = max(bulk, group, code, lock, friends, family) (never stacked)
baseFee     = delivery && subtotal < 150.00 ? 5.00 : 0    (pre-discount)
areaFee     = delivery && ZIP unlisted (other RI) ? 3.00 : 0 (never waived)
deliveryFee = baseFee + areaFee
total       = subtotal - discount + deliveryFee
minimum     = delivery only: subtotal - discount >= 40.00
```

`money.discountGroups` in `data/delivery.json` names the groups
(`friends` 10%, `wholesale` 20%). A customer's group lives on their
record and is set by the CLI; the order handler reads it from the
session, never from the payload. `totals.discountLabel` names whichever
discount applied and is what every surface shows; `discountTier`,
`discountGroup`, `discountCode` and `discountLock` say which kind it
was.

A customer's perks (#514) live on their record as `perks` and are set
with `bin/nff perks add|list|remove`. The order handler reads those in
force today from the session, never the payload; the farm's own
command reads the record. `free-delivery` waives the delivery fee and
the outside-area fee as a fee pass does (`totals.feeWaived`), and
`minimum-waived` lets a delivery under the minimum through
(`flags.minimumWaived`). A pass is held and used up only for what the
perks leave. `totals.perks` names the perks an order was priced with.
A change to the order keeps only those the customer still holds on
the day of the change: one removed or ended since stops applying, and
one granted since is not gained (security review, 2026-10-29). A perk
past its end day stops applying by itself.

A perk the farm adds is emailed to the customer once its changes rest
(#1099, `lib/perk-notice.mjs`): the grant opens `perkNotice` on the
record, `{ since, changedAt }`, every later add or removal moves
`changedAt`, and the jobs send one email once `PERK_WAIT` (in the
shared `assets/scripts/order/lib/perks.mjs`, read by the help, the
CLI and the staging library) has passed since it, listing the perks
added since `since` that were not removed or ended. A perk that
starts after the day the email goes gives its start day.
`bin/nff perks add --now` sends it at once. A perk gained through an
invite link opens no notice, and one granted before #1099 is never
told.

`friends` and `family` also lift the fee and the minimum, and each
brings a discount that competes with the rest (James, 2026-10-29): the
largest wins. A tie goes, in order, to family, a code, the member
price, Friends and Fam, the tier, then the group. Friends
and Fam is the whole-dollar amount per item in
`money.friendsAndFam.off`, the amounts of Square's own Friends and Fam
discounts, and goes to Square as one line-item discount per item under
Square's name for it. Family is the whole subtotal, sent as one order
discount, so the order is recorded with nothing charged: it is placed
like an order credit covers (`nothingDue`, `payWithCredit`), paid in
Square as a zero order, with no payment on the record.
`totals.discountPerk` says which perk's discount won, `totals.perkLines`
holds the Friends and Fam amounts, and the Square order's metadata
carries `perk`.

A customer the farm knows only from Square gets a perk through an
invite link (#718): `bin/nff invite add <perk>` prints a single-use
link to /invite/, open 14 days or until the perk's `--end` passes,
whichever comes first, which James sends himself. The page
asks for an email address and mails a sign-in link there; following
it puts the perk on that account, new or existing, if the invite is
still open at that moment, and uses it up. The link is the proof, so
a typed address still grants nothing (#521). `--square <id>` puts the
account's address on that Square customer when the invite is used,
so the site's orders find the profile, and keeps the id on the record
as `squareCustomerId`. It reads the customer first and writes only
when Square has no address there or already has the account's: a
forwarded link never takes over someone else's profile, and logs
`invite.square-skipped` instead (security on #733, 2026-11-21).
Invites live in the `invites` store (`lib/invites.mjs`), each with
only a hash of its token; `invite list` and `invite revoke` manage
them, and the list says "used, nothing added" for an invite spent by
someone who already held the perk.

A buying group's member price (#471, `priceLock` in `data/groups.json`)
is not a discount today: the member prices are the retail prices of
the day they were set. A member pays the lower of the member price
and retail, so when retail rises the difference shows as a whole-dollar
"Member price" discount per item, listed in `totals.lockLines` and sent
to Square as one line-item discount each. A SKU the member price list
has no price for is charged at retail. A tie between the member price
and the bulk tier goes to the member price.

Delivery to the group's place, a member's tick that filled the
address from it and posted `delivery.toGroup` (#471), is parked
(#626, 2026-11-18) on `parked/group-delivery`, one commit ahead of
`next`. The page no longer offers it or posts `toGroup`
(`postedDelivery` in `lib/posted.mjs`), and a draft saved ticked
loads as an ordinary delivery with no address. The server still
takes the field, and an edit of an order stored with it keeps it.

A discount code is typed into the cart and sent as `code` on the
payload. The server looks it up in `data/discount-codes.json`
(`findCode` in `lib/validate.mjs`; upper case, letters and digits); a
code it does not know is harmless, the order goes through without one.
The page cannot see the codes, only their hashes (`crypto.SHA256` in
`layouts/partials/order/form.html`), so it can say "Code applied: $5
off" or "We don't know that code" without listing them. `EGGBOI` is a
joke that lives on the page alone: the cart shows a discount growing
by $40 a minute for as long as the page is open, and nothing else
changes, since the server has never heard of it.

Dates are computed at request time in `America/New_York`, holidays
skipped rather than shifted:

- On-farm: every day in the farm's pickup schedule from tomorrow on,
  each with its windows (W11d). The schedule is the only rule: no
  weekday, holiday or horizon test. It lives in the `PICKUP_SCHEDULE`
  environment variable, one date per entry (new lines, `,` or `;`),
  each with its windows: `2026-10-06 09:00-12:00 13:00-17:00`
  (`lib/schedule.mjs`; `#` starts a comment). The functions read it
  on every request (`lib/pickups.mjs`); the page never holds it, and
  gets the windows from `/api/dates`. There is no default: every
  build runs `npm run check:schedule` (`bin/check-schedule.mjs`) and
  fails on a missing, broken or past schedule, or one that doesn't
  reach the week after next, which leaves the last good deploy live.
  `bin/nff schedule check <file>` runs the same check, and
  `bin/nff schedule set <file> --staging|--production` sets the
  variable (then deploy; `PICKUP_SCHEDULE_HOOK`, a build hook in the
  env file, starts one). The morning report warns while the schedule
  runs short.
- Scheduled pickup (#309, #310): the drop site, the markets and the
  pop-ups, all one thing. `data/locations.json` holds the places and
  `data/series.json` what recurs at them over a season (a pop-up is a
  series with one date); each has a generated 4-character code from the
  order-id alphabet, with no meaning, never reused. An occurrence is
  one date of a series and is named by the series code and the date,
  `K4Q7-261101`. `data/registry.json` is the append-only list of
  every code ever used. Nothing is ever deleted: a location or series
  takes `"archived": true` and is never offered, though it still
  resolves. A series may give one date its own location or window
  under `overrides`. `bin/nff events` lists every series with its
  occurrences in the coverage window and their schedule line;
  `bin/nff events new` makes an unused code.
  A location's `name` is the venue line every page, email and the
  schema print, as the venue words it ("Inside of Jordan's Jungle",
  #581). Two optional fields keep what is not customer text apart:
  `listing`, the name the maps apps know it by, for directions and
  map searches, and `slug`, its map card's `#place-…` anchor when
  that must not follow the name. Both default to the name.
  The Pickup days card's Where line on the home page follows one rule
  (`whereLine` in `order/lib/scheduled.mjs`): one location open, its
  `short` address from `data/locations.json` (a series may override
  it with its own `short`); several, "N locations" ("1 location" in
  the singular) linking to the map, with N counted from the live list;
  none open, the drop site as built. The order page's card always
  reads "N locations (map)", N from the live list (the build counts
  the series not ended), and each of its three cards links "(map)" to
  the home page's map in a new tab: `#place-north-foster-farm`,
  `#places` and `#map` (2026-11-11, #534: the order page followed
  `whereLine` too).
  The same `PICKUP_SCHEDULE` decides each occurrence, with a line
  `<date> <code> pickup|attend|skip [HH:MM-HH:MM]`: `pickup` opens it
  for orders (optionally in a narrower window), `attend` means the
  farm goes and takes no orders, `skip` that it does not go. There
  is no default: every in-season date of every live series from
  tomorrow through the coverage window (the horizon, or the day before
  the schedule must reach) needs a line, or `check:schedule` fails
  the deploy. It also fails on an unknown or archived code, a date the
  series lacks, a window outside the series' hours and two lines for
  one occurrence. An occurrence with no line at run time is not
  offered. Pickups run from today through `horizon()` (never more than
  13 days), the cutoff is 11:59 PM the day before, and there is no
  minimum or fee. `/api/dates` lists them as `scheduled`;
  `/api/events` lists every one the farm attends. The old `scituate`
  key stays, derived from the drop site's occurrences, until #312.
  `bin/check-events.mjs` (`npm run check:events`, in the build) fails
  on a duplicate code, a code missing from the registry, a registered
  code that no longer resolves, a series in season at a missing or
  archived location, and a schedule line naming an unknown code. A
  build cannot read the production orders store (docs/monitoring.md),
  so the occurrences real orders name are checked by
  `bin/nff orders occurrences`, which fails on any that is gone.
- Delivery: the next two delivery days whose cutoff, noon the day
  before, has not passed. The cutoff is inclusive. A week's delivery
  day (Monday to Sunday) is its Thursday unless a holiday, or the day
  a delivery line in `PICKUP_SCHEDULE` moves it to (#640), the window
  unchanged. To move Thanksgiving week's to Wednesday, add the line
  to the schedule file

  ```
  2026-11-25 delivery
  ```

  and run `bin/nff schedule check <file>`, then
  `bin/nff schedule set <file> --production` (and deploy). The check
  names each moved week ("delivery moved to Wednesday, November 25")
  and refuses anything after the word, two lines in one week, and a
  line on a holiday; `schedule set` then counts the paid deliveries
  still on each replaced Thursday (a failed count is printed and the
  deploy still starts). Those orders keep their Thursday: the
  customer's own edit, on the order page or in the account, shows it
  marked "(as booked)" and keeps it until its cutoff unless they
  choose another day (#643, `keptDelivery` in `lib/dates.mjs`), and
  after that the order is locked as any other. Nothing moves them, so
  the one step left by hand is the farm's: deliver them on that
  Thursday, or move each with `bin/nff orders change` and tell its
  customer (2026-11-19: this said to move them before the week, while
  the order page still dropped the date). One rule decides a day,
  `isDeliveryDay` in `lib/dates.mjs`, and every reader follows it:
  the dates offered, the server's checks of an order and an edit,
  the page's own check (`DateLists.schedule()`, from `/api/dates`),
  the farm's moves and the next day after a miss, the emails,
  reminders, manifest and slips. A week without a line is as before.

Delivery ZIPs: on the approved list passes; an unlisted `028`/`029` ZIP
passes and flags the order for follow-up; anything else is blocked.

The customer: a first and last name (kept together as `name` as well,
which records from before the split carry alone), an email, a phone
number (required, ten digits or eleven with a leading 1) and whether
they prefer a text or a call (`customer.contact`, `text` or `call`).
The preference and the on-farm window go to Square in the fulfillment
note. On-farm pickup asks only for the day and the window; delivery
asks for the address, the town, the ZIP, where the cooler will be and
optional notes.

The payment rides on the payload as `payment` and `attempt`:

```
{ method: "card" | "applepay" | "googlepay" | "cashapp",
  sourceId, verificationToken? }              one request, paid
{ method: "venmo", stage: "create" }          -> { paypalOrderId }
{ method: "venmo", stage: "capture", paypalOrderId }   paid
```

Server responses the client acts on: `200` paid (or, for Venmo's first
stage, the PayPal order id), `402` declined with `{ code, message }`,
`422` field errors or a total that no longer matches (`errors.total`
plus the recomputed `totals`), `409` a stale date with a fresh list or
a payment that does not belong to this order (`errors.payment`),
`503` transient and retried, `502` permanent, `204` dropped silently
(honeypot or rate limit). The customer authorised the figure on their
screen, so a `claimedTotal` that differs from the recomputed total is
refused rather than charged.

## Recovery without a datastore

1. The whole form autosaves to `localStorage` on every change and is
   restored on return.
2. One submission key is minted per draft and kept across retries,
   with an `attempt` number beside it. Every processor call derives
   its idempotency key from the pair (`attemptKey` in
   `lib/checkout.mjs`: 32 hex characters, then a suffix per step), so
   a retry of one attempt finds what it already made and never
   double-charges. A decline, or a change to the form after the
   processor was asked, bumps the attempt: fresh keys, a fresh Square
   order.
3. The function retries 429, 5xx and network errors three times.
4. A `503` or a lost connection is sent once more, three seconds
   later, under the same keys, while the button still spins its egg
   (a wallet or Venmo shows a "Placing your order" notice instead).
   Nothing retries in the background or on the next visit (#154).
5. If that second send fails too, or on any permanent failure, the
   customer sees the order as selectable text, a prefilled `mailto:`
   and the phone number. Every terminal failure is one structured
   `console.error` in the function log, with the whole order, so
   nothing is lost.
6. A declined card is not a failure: the message shows under the card
   form and the customer tries another card or Venmo. The Square order
   made for the declined attempt is cancelled so the dashboard never
   shows an order nobody paid for.

## The page

`scripts/order/order-form.js` draws on small modules in
`scripts/order/form/` (2026-11-23, #815, the first phase of
`docs/refactors/order-form.md`): `qs`, `all` and `pulse` in
`dom.js`; the phone field's mask in the pure `phone.mjs`, and the
field with its "Prefer text or call?" row in `contact.js` (2026-11-23,
#816); the links into the page, `?method=`, `?series=`, `?add=` and
`?group=`, in `links.js`, with `?add=`'s parsing and notice in the pure
`add-query.mjs` (2026-11-23, #817); the result panels, the order
placed, a checkout that could not complete and a change the server
refused, in `result.js`, with their words and the beacon's record in
the pure `placed.mjs` (2026-11-23, #818); what the page embeds,
read once, in the pure `page-data.mjs`, and the order's state as
one record in the pure `order-state.mjs` (2026-11-23, #819); what
prices the order, the prices of the day, the member price, the money
rules, the totals' arguments, the amount due and the checks' options,
in the pure `pricing.mjs` (2026-11-23, #820); and the section spy,
which names the section on screen in the sidebar's outline, the
phone's bar and the total bar, in
`section-spy.js` (`watchSections`, `keepInRail`), with its choice of
section drawn out into the pure `section-pick.mjs`.

`scripts/order/pay.js` owns the payment section
(`layouts/partials/order/payment.html`), with its parts in
`scripts/order/pay/`: `section.js` writes the section's state,
`scripts.js` loads the SDKs' scripts and `venmo-gate.js` keeps
the Venmo dark launch (2026-11-23, #868), and `card.js` attaches
Square's card form, waits for its fields' word and tokenizes it,
asking the form only through the `checkout` port `pay.js` builds
(2026-11-23, #869), and `wallets.js` holds the payment request and
Apple Pay, Google Pay and Cash App Pay, guards each press and keeps
the request's total current, through the same port (2026-11-23,
#870), and `venmo.js` holds PayPal's Venmo button, its six callbacks
and its restart, through the same port (2026-11-23, #871), and
`loader.js` fetches `/api/checkout/config`, starts the parts and
sets the state the section ends in (2026-11-23, #872). The SDKs load
once the page is usable, after the window's `load` event, or sooner
if the section nears the screen or is focused (2026-12-18, #1115:
this said only near the screen or focused): Square's from
`web.squarecdn.com` (sandbox:
`sandbox.web.squarecdn.com`), PayPal's from `www.paypal.com/sdk/js`
with `enable-funding=venmo`, `disable-funding=paylater,card,credit`
and, in the sandbox, `buyer-country=US`. The card fields are Square's
iframe; Apple Pay, Google Pay and Cash App Pay appear when the browser
and the deploy support them; the Venmo button appears when PayPal is
configured and the SDK says it is eligible. A processor that is not
configured is simply absent, and with neither the section says online
payment is unavailable.

The form validates before any processor is asked (`prepare()`,
synchronous, because Apple Pay must tokenise inside the click), and
checks stock too where it can wait (`prepareAsync()`). A press that
comes before the dates or the first stock answer waits for them
there, the button spinning, rather than checking the order against
nothing and sending nothing (#284); `prepare()` itself, refused while
stock is still unknown, says so by the payment section. The card is
tokenised with the customer's details for the bank's verification
(`card.tokenize(verificationDetails)`; Square's own step, no separate
`verifyBuyer`). The submit button reads "Place your order"; the cart
says the total.
A wallet button pays the whole order in one step. The success card
says what was paid with what, links the receipt, and for an on-farm
pickup says the time is a request.

The content-security policy in `netlify.toml` allows the vendors'
hosts: Square's SDK, PCI and font hosts, Google Pay, Cash App Pay,
`*.paypal.com`, `*.paypalobjects.com` and `*.venmo.com`, with
`style-src 'unsafe-inline'` because Square's SDK needs it. Netlify
does not document how two header rules for one path merge, so the one
policy covers every page. `Cross-Origin-Opener-Policy:
same-origin-allow-popups` is set for Google Pay's popup. Apple Pay
also needs the domain verified: Square's file at
`static/.well-known/apple-developer-merchantid-domain-association`
(James adds it) and the domain registered under the app's Apple Pay
settings in the Square developer dashboard, sandbox and production.

## Square

Environment variables, set in Netlify, never in the repo:

- `SQUARE_ACCESS_TOKEN`: an app token with `CUSTOMERS_READ`,
  `CUSTOMERS_WRITE`, `ORDERS_READ`, `ORDERS_WRITE`, `PAYMENTS_READ`
  and `PAYMENTS_WRITE`, which covers refunds too, and
  `INVENTORY_READ` for the stock counts.
- `SQUARE_LOCATION_ID`: the location orders and payments belong to,
  and whose stock the site sells by. In production, North Foster Farm
  (#267): every sale lives there. An order placed at another location
  before a change is still updated where it was placed.
- `SQUARE_APPLICATION_ID`: the app id the page hands the SDK. Public;
  sandbox and production ids differ, so one value per context.
- `SQUARE_ENV`: `sandbox` (the default), `production`, or `fake` for
  local development (below). Picks the API host, the SDK host and the
  dashboard links.
- `SQUARE_VERSION`: optional, defaults to `2026-09-16`.
- `SQUARE_WEBHOOK_SIGNATURE_KEY` and, if the registered URL is not the
  site's own `/api/square/webhook`, `SQUARE_WEBHOOK_URL`.

**Staging's stock from production (#453).** The sandbox's counts are
not the ones customers see, so staging and deploy previews may read
production's instead. Only where counts are read from changes: orders,
payments, fulfilments and every stock change still go to the sandbox
(`lib/stock-source.mjs`).

- `STOCK_SOURCE`: `production` turns the read on; empty or anything
  else leaves staging's own counts, as before. A plain setting, not a
  secret: the read needs no credential. `.env.staging.sample` and
  `.env.development.sample` both hold `production`, so staging shows
  what customers see before a promote and `npm run start:functions`
  shows production's counts over the fake Square (James, #495,
  2026-10-28).
- `STOCK_OVERRIDES`: James's hand-testing override, optional and
  normally unset (listed empty in `.env.staging.sample` and
  `.env.development.sample`). A few SKUs pinned to a count, `SKU:n`
  comma-separated (`NFF-CHK-WHL-30-34:1,NFF-CHK-WNG-30-99:0`): a tier
  at exactly 1, a sold-out item. A listed SKU wins over every source;
  every other SKU reads as it would without it. A part without a SKU
  or a whole number is skipped. Never the whole catalog. It works with
  the production read off too, and in local development. No test uses
  it (#507, 2026-10-28: it used to be for the browser tests).

**A test's own stock counts (#507).** No test depends on a stock count
it didn't set itself: not the sandbox's, not production's, not the
store's. A spec pins what it needs with the e2e op `stock.pin { scope,
counts: { SKU: n }, ttlSeconds }` and removes it with `stock.unpin {
scope }` (`lib/stock-pins.mjs`), through the Playwright fixture in
`e2e/support/stock.mjs`, which unpins in teardown whatever happened.
The scope is one test's id, sent as the `nff_stock_scope` cookie on
the deploy's host beside the gate cookie, and `liveCounts` lays its
pins over every other source, `STOCK_OVERRIDES` included, for requests
carrying that scope alone: `/api/stock`, the order check and the edit
check. Other tests, James's browsing and parallel shards never see
them. A pin lapses after its TTL (15 minutes unless given, an hour at
most), and `bin/e2e/sweep.mjs` removes lapsed ones. Pins exist only on
staging, deploy previews and local development, never where
`SQUARE_ENV` is production: there the op is refused and the cookie
ignored. A spec reads the page only once it has applied the answer
(`stockApplied` and `searchStockApplied` in `e2e/support/order.mjs`),
not when the response lands: the skeleton holds a slow answer up to
300 ms more, and a read in that gap sees the build's stock, which
looks like a pin that leaked (2026-10-28). `e2e/stock-scope.spec.mjs`
holds two scopes pinning one SKU at once apart.

The read is a GET of production's public
`https://www.northfosterfarm.com/api/stock`, the answer the live order
page uses, never a call to production Square. Sandbox and production
variation ids differ, so production's `available` is mapped onto
staging's catalog by SKU and kept in its own 15 s snapshot
(`square-production` in the stock store), well under production's
limit of 120 reads per address in ten minutes. A SKU production
doesn't answer for or doesn't count sells by staging's own count or
its flag, as before. A 429, a timeout or a production that is down
counts as no production read: staging sells by its own counts, the
failure is logged once (`stock.production_unread`) and kept in the
snapshot, so production isn't asked again for 15 s. With the read on,
an order check's `stock.checked` line says `source: "production"`, or
`"staging"` when production didn't answer. Neither setting
applies outside `branch-deploy`, `deploy-preview` and `dev`
(`SOURCE_CONTEXTS` in `lib/stock-source.mjs`; 2026-11-01, #494: `dev`
was missing here), nor where
`SQUARE_ENV` is `production`, and `bin/nff env check` fails a
production that holds either. A test order on staging moves the
sandbox's count, not production's, so staging never sells out by its
own orders: pin the SKU at 0 for that.

Corrected 2026-10-28: this section used to read through a token
"scoped to `INVENTORY_READ` and `ITEMS_READ`" from "the app #331 and
#361 set up". No such token exists: Square has no scoped personal
access token, an OAuth token with those scopes expires after 30 days,
and nothing ever made one, so the read moved to the public answer
(James, 2026-10-27).

**Which release made an order (#331).** Every Square order the site
creates, and every change order, carries `metadata { site_version,
order_flow: "order-page" }` and a `source.name` of the domain and
the release's major.minor ("northfosterfarm.com v1.0"). The version
is `version` in `package.json`, read once in `lib/square.mjs`
(`SITE_VERSION`, `SOURCE_NAME`, `ORDER_METADATA`); each production
release bumps it. The `reference_id` stays the bare order id, and
there is no custom attribute. Nothing reads `source.name` back: the
left-open sweep (`searchOpenOrders`, `leftOpen`) trusts the metadata,
and a test fails on any read of `source.name` in the functions.

Per card or wallet payment (`payWithSquare` in `lib/checkout.mjs`):
search the customer by email or create one; create the order with a
`PICKUP` or `DELIVERY` fulfillment scheduled for the chosen day, an
order-scope discount and a delivery-fee service charge (two charges
when the outside-area fee applies); create the payment against that
order with the SDK's token, the recomputed total and the customer's
email. A decline (`DECLINE_MESSAGES` in `lib/square.mjs` maps Square's
codes to the customer's words) cancels the order and answers `402`.
The paid order appears in the Square dashboard with its fulfillment.

A Venmo payment is recorded on Square the same way, except the
payment is an external tender: `source_id: "EXTERNAL"` with
`external_details { type: "SOCIAL", source: "Venmo", source_id: <the
PayPal capture id> }`. No money moves through Square for it; the
dashboard, the reports and the refunds keep one shape.

`refundPayment` refunds a Square payment, whole or part;
`cancelFulfillment` closes the fulfillment when an order is cancelled,
on every Square order the record names, once each and in this order:
`square.fulfilmentOrderId`, `square.oldFulfilmentOrderId`,
`square.squareOrderId` (#662). One that fails stops none of the
others and is logged (`square.fulfilment_cancel_failed`); the order
is cancelled all the same, flagged `squareOutOfSync`, and one
`square.cancel_failed` alert names every order that stayed open,
muted per order. A stale holder whose cancel succeeds drops out of
the record. `updateFulfillment` carries a customer's date or detail
change across, to the holder alone: `fulfilmentOrderId`, else
`squareOrderId` (#660);
`completeOrder` sets the fulfillment and the order to `COMPLETED` in
one call when an order is fulfilled (#328), whether by
`bin/nff orders fulfill <id>` or by the close job. Square takes a
`PROPOSED` fulfillment straight to `COMPLETED`, stamps the pickup time
itself and leaves the order `OPEN`, hence both. An order already
complete in Square is no failure. When Square refuses, the record is
still `fulfilled`; it is flagged `squareOutOfSync` and the farm gets
one "Square still open" email (log event `square.complete_failed`) to
complete the order in Square by hand. The order is no longer `paid`,
so neither the webhook nor the 07:00 check (`lib/drift.mjs`) reads
the completion as a change. Ids in Square paths are URL-encoded.
`GET /api/checkout/config` gives the page the application id, the
location and the SDK host (`clientConfig`).

## PayPal

Venmo online is PayPal's. Environment variables, per context:

- `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET`: the PayPal Business
  app's credentials, sandbox and live pairs.
- `PAYPAL_ENV`: `sandbox` (the default), `live`, or `fake` for local
  development (below).
- `PAYPAL_WEBHOOK_ID`: the id of the webhook subscription, which the
  signature check needs.
- `VENMO_HIDDEN`: unset normally. Set to `1`, the button shows only
  in a browser that has opened `/order/?venmo` (it remembers until
  `/order/?venmo=0`), so a live payment can prove Venmo before
  customers see it. Remove it and redeploy to show the button to all.

Without the client id the Venmo button is not rendered. With it, a
Venmo payment is two requests (`startVenmo` and `finishVenmo` in
`lib/checkout.mjs`). The first validates the order, creates the PayPal
order (`POST /v2/checkout/orders`, intent `CAPTURE`, our order id as
`reference_id` and `custom_id`, `NO_SHIPPING`) and keeps the validated
order as a checkout under `checkout/<key>` in the `orders` store,
indexed by the PayPal order id (`by-paypal/<id>`). The customer
approves in the Venmo app. The second request captures the money
(`POST /v2/checkout/orders/<id>/capture`; an order already captured
is read back instead of failing), records it on Square as above, and
writes the record. If Square cannot be reached after the capture the
record is still written, with `square: null`, the farm is alerted
(`square.record_failed`) and the jobs try the Square copy again on
every run until it takes. A captured amount that is not the order's
total is recorded all the same and alerted (`venmo.amount_mismatch`).

### A lost answer never charges twice (#268)

Netlify ends a function at 10 s. If it died after Square or PayPal took
the money and before the record was written, the page saw a failure
and no record existed. Four parts keep the retry from charging again:

- **A short request.** Every outbound call carries a timeout, and the
  calls of one request share a deadline of 8 s (`lib/http.mjs`,
  `ORDER_BUDGET_MS`). A call that moves money (Square's payment,
  PayPal's capture) is not started with under 2 s left, so a late
  request charges nothing rather than leaving a payment nobody can
  answer for. A call that times out is a retryable error, never a
  decline.
- **No mail in the request.** The record is written, then the answer
  goes. The confirmation, the farm's notice and the news welcome
  (`announceNew`) are sent after the answer (`waitUntil`) and, for any
  that did not go, by the jobs: a paid order without
  `emails.orderConfirmed` is announced on the next run.
- **Ask before paying again.** A later attempt (`attempt` over 1) has
  fresh idempotency keys, so Square cannot recognize it. Before paying,
  `square.findPaid` reads the location's orders of the last two days,
  matches `reference_id` to the order id and, for a completed payment,
  records the order from it and answers success: nothing is charged.
  A payment for another amount, or one noted from Venmo, is not
  recorded and not charged again; the farm gets `payment.unreconciled`.
  If Square cannot say, nothing is charged and the page retries. A
  Venmo attempt asks PayPal about the checkouts kept from the attempts
  before it, and finishes one already captured.
- **Keep the attempts.** A new Venmo attempt moves the checkout it
  would overwrite to `checkout/<key>~<attempt>`, still indexed by its
  PayPal order, so the jobs, the webhook and the check above find a
  payment captured for any attempt. The sweep drops them after a day.

`POST /api/paypal/webhook` (`netlify/functions/paypal-webhook.mjs`)
verifies each delivery with PayPal (`verify-webhook-signature`) and
handles two events. `PAYMENT.CAPTURE.COMPLETED` finds the checkout by
the PayPal order id and finishes it if the browser never came back to
do so; when the page already did, it is a no-op.
`PAYMENT.CAPTURE.REFUNDED` notes a refund made in PayPal on the
order. Anything else answers 200 and is ignored. Checkouts nobody
finished are swept by the jobs after `CHECKOUT_TTL` (a day).

## Records

Orders are persisted in Netlify Blobs (`netlify/functions/lib/store.mjs`
is the seam; memory off Netlify) once the money is in, with the Square
ids and the payment, and a customer record is created or touched by
email. `lib/records.mjs` owns the documents and the indexes:
`order/<id>`, `by-email/<hash>/<id>`, `open/<id>` for orders the jobs
still watch (paid), `by-payment/<id>` from the Square payment id and
the PayPal capture id, for the refund webhooks, and `checkout/<key>`
with `by-paypal/<id>` for Venmo payments in flight. Statuses: paid,
unpaid, fulfilled, cancelled. An `unpaid` order is one the farm made
(`bin/nff orders create`, #181) for a customer who pays later; it is
open like a paid one, gets a slip and the account page shows what is
due, from `dueOn` in `lib/records.mjs` (the money is on `payments`,
never the status, so a delivered-first order is `fulfilled` and owes
until the farm records the cash). Records from before the checkout
moved onto the page may still say `submitted` or `abandoned`; nothing
makes those any more and the jobs flag any `submitted` one they find
(`legacy.unpaid`). Square stays the system of record for money.

Every order carries `payments`, a list, oldest first: `{ at, amount,
via, method, squarePaymentId, receiptUrl, brand, last4, wallet }`, and
for Venmo `paypalOrderId`, `paypalCaptureId` and `payer`. An order has
one payment until it is changed after paying (#160), which can add
more. `via` is `square` or `venmo`, or `cash` or `check` for money the
farm took in person (`bin/nff orders pay`, #181: each goes to Square
on the order's own Square order, cash as Square's cash payment, a
check as an EXTERNAL payment of type CHECK, Venmo outside the site as
the SOCIAL tender; the payment keeps `ref`, the Venmo transaction or
check number, and `by: "farm"`); `method` is `card`, `applepay`,
`googlepay`, `cashapp`, `venmo`, `cash` or `check`.
`paymentPhrase(order)` in `lib/templates.mjs`
turns them into "$55 by Visa ending 4242", or "$55 by Visa ending
4242, then $6 by Venmo". Each refund is added to `refunds`: `{ at,
source, amount, payment, total, squareRefundId, paypalRefundId,
status }`, where `payment` names the payment it came out of (its
Square payment id, or for Venmo its PayPal capture id) and `total`
says whether everything paid has now gone back. A record from before
2026-09-25 holds one `payment` and at most one `refund` instead;
`paymentsOf` and `refundsOf` in `lib/records.mjs` read both shapes,
and the first change to its money rewrites it as lists. `meta` keeps
the submission key and the attempt, which the jobs need to retry a
missing Square copy.

Every order is booked by paying (W11d): a pickup time the schedule
offers needs no second yes from the farm, and `fulfilment.state` is
`agreed` on every new order. `fulfilment.onfarm` keeps the window's
id and times, `{ window: "09:00-12:00", from: "09:00", to: "12:00" }`;
records from before keep `window: "morning"` or `"afternoon"` (9 to 12,
1 to 5) and may carry the hours the farm confirmed then,
`onfarm.confirmed = { from, to }` (`pickupTimes` in `lib/schedule.mjs`
reads both, and a confirmed range wins, as in the email). Square's
pickup time is the window's start in New York time (`instant`, so
right on both sides of a DST change), and every change to the date or
window writes it again by the fulfillment's uid (#308). A pickup the
farm can't keep after all is cancelled like any order, with
`bin/nff orders cancel <id> --reason <why>` or `--reason-text`, and
refunded; nothing is denied (T2d). Records from before may carry a
**question** (`order.question = { kind: "window", ... }`) from the
old `orders deny`; the account pages still let such an order be moved
or cancelled past the cutoff.

A time that lapses as the customer pays (the farm dropped it, or a
day closed) answers 409 with the fresh list, and the page raises a
blocking dialog offering what is open now (`order/lapsed.js`, UX's U1
to U3); nothing has been charged, and the customer pays again with
the same button. The pickup-day picker (#540) is not on `next`: it
is parked on the branch `parked/pickup-picker`, one commit ahead and
rebased whenever `next` moves (#617, 2026-11-18), so a scheduled
pickup is a list of radios on the order page and in the dialog, and
a select in the account's Change pickup. The lists also refresh at
the earliest scheduled cutoff, so a pickup leaves the list as it
closes (`date-lists.js` `watchClosing`). A buying group's round,
which comes once from `/api/group`, is dropped at its own cutoff
(`stillOpen`), so a closed round never holds the timer at the past.
The page asks `/api/dates` once more before a card,
wallet or Venmo payment goes out, so the dialog usually comes before
a wallet opens. A Venmo payment the jobs finish after its time left
the schedule stands, and alerts the farm (`pickup.lapsed`).

A customer record (`customer/<hash>`, base64url SHA-256 of its
address, #758) keeps the name, phone, avatar, pricing group,
delivery address and `reminders`, with one reminder email,
`{ delivery }`, as a boolean; a key that is missing means on,
so records from before the setting existed behave as they did
(`REMINDERS` and `reminderPrefs(customer)` in `lib/records.mjs`; a
`payment` key from the unpaid era may still be on a record, and
nothing reads it).

An account's credit is a ledger, `credit/<hash>` in the customers
store (`lib/credit.mjs`, #471): grants, each with its spends. Since
2026-12-15 it holds two balances (#1029). An entry whose `from.kind`
is `"giftcard"` is gift card money, granted once per card by
`grantGiftCard`, with `expiresAt: null`. Every other entry, those
from before included, is store credit, which never expires either
(2026-12-15: it ran to the year's end until then) and is spent
oldest grant first. Each ledger function takes a `kind`, store credit
by default, and touches that kind alone. A void takes store credit
only, and a refund or the stranded sweep puts each kind back where it
came from. `/api/me` reports `giftCard` beside `credit`. A rename, an
email change or a merge moves the ledger to the new address (logged
as `credit.moved`): it freezes the old ledger with `movingTo` and
`movingSince`, so every other write to it is refused and it reads as
empty, copies it, then ends it as a tombstone. A failed write to the
new address leaves it frozen, and a rerun finishes a move cut short.
A freeze no job can finish is finished from the two ledgers by
lib/credit.mjs `finishMove` (2026-12-16: a failed write unfroze it,
and `mergeLedger` moved a ledger outside a job and deleted it). A rename or an
email change is the `rename` job (lib/rename-job.mjs,
docs/resumable-jobs.md), whose freeze names it (`movingBy`) and whose
steps the customer's next link, the farm's rerun or the jobs finish.
The jobs raise `credit.moving_stuck` for a freeze over an hour old
that no job made. Every order whose customer or `creditFrom` named
the old address moves with it, found also through the ledger's own
spends, so a refund lands where the credit now is, and a refund the
ledger cannot return in full fails with nothing recorded. (2026-12-16:
this said a rename marks the new record `renamedFrom`. The job holds
its place instead, and finishes a record so marked before it.)

## Mail

`lib/mail.mjs` sends through Resend when `MAIL_DRIVER=resend`,
`RESEND_API_KEY` and `MAIL_FROM` are set, otherwise to the function
log. `MAIL_DRIVER=file` writes each message as `.html` and `.txt`
under `MAIL_OUT` (default `.ignored/outbox`) instead, so a local
`bin/nff` command, `netlify dev` or a jobs run leaves its emails
where a browser can open them; `MAIL_DRIVER=outbox` (staging) keeps
them in the jobs store. `node .ignored/render-all.mjs --open` renders
every template from the sample order into `.ignored/rendered/` with
an index page. `MAIL_REPLY_TO` and `FARM_NOTIFICATIONS_EMAIL` (comma-separated)
are optional. `lib/templates.mjs` holds every message as a pure
function with tests: order confirmed, pick a new time (a booked time
the farm gave up), delivery reminder, order changed, order cancelled,
address decision, sign-in link, farm-news confirmation, and to the
farm: address review, order placed, pickup moved, the morning report,
the Tomorrow manifest and the alerts. Square sends the card receipt;
Venmo shows its own. Every order is confirmed by paying
(`announcePaid`). The delivery reminder carries
a "Turn off delivery reminders" link to the account page's settings
tab; the jobs run reads the customer's `reminders` before it and
skips, and reports as `muted`, one the customer turned off. The
wording is James's (review of 2026-09-22). Every customer message
ends on a "Your orders | Contact us" row and the farm's on "Admin";
`mailLinks(env)` in `lib/site.mjs` supplies those from
`ACCOUNTS_ENABLED`, `CONTACT_URL` (else the site's `/contact/` page;
2026-11-01, #494: this said the farm's mailbox) and
`ADMIN_URL` (default admin.northfosterfarm.com; the order and customer
pages it links to arrive with the dashboard's order views). A resolved
return sends nothing: James answers those himself. Links point at
`SITE_URL`, else Netlify's `DEPLOY_PRIME_URL`, else `URL`.

The farm's own notice goes to every address in `FARM_NOTIFICATIONS_EMAIL`:
`farmOrderPlaced`, the moment the order is paid, since that is the
moment it exists. It carries the fulfillment sentence, how to reach
the customer, the drop-off details for a delivery, the lines, the
totals, the line `Paid: $55 by Visa ending 4242` and a link to the
order in the Square dashboard. It is recorded under the order's
`emails`, like every other send, so a retried request never sends it
twice; with `FARM_NOTIFICATIONS_EMAIL` unset it is skipped.

## Refunds

Money goes back from the CLI. `bin/nff orders refund <id> [--amount
12.34] [--reason "..."]` refunds whatever has not gone back yet
unless told the amount, out of the newest payment first: a card or
wallet through Square (`POST /v2/refunds`, Square sends its refund
receipt), Venmo through PayPal (`POST
/v2/payments/captures/<id>/refund`, Venmo tells the customer), and
for Venmo the Square copy is noted as refunded too, best effort, so
the books agree. It can be called again for the rest, until
everything is back. `bin/nff orders cancel <id> --reason <why>` (or
`--reason-text "..."`, or `--no-reason`) refunds what is left first,
then cancels: stock back, the fulfillment closed in
Square, the customer emailed "Your refund is on its way" (said only
when money went back just then). Only `--no-refund` cancels without
money back (T1c), and its email says nothing more will be charged.
A customer's cancel from the account page runs the same refund at
once (T1d); if it fails, the order is flagged and the farm told to
run `orders cancel`.

A delivery the farm could not leave (no cooler, nobody reached) keeps
its fee when the customer caused the miss, and waives it when the
farm or the weather did (James, F1 and C1). `bin/nff orders attempted
<id> <cause> [--detail "..."] [--waive "why"]` records the attempt as
`attempted: { at, date, cause, fee, waived, note, detail }` (`date`,
the day missed). The causes
(C6a): `no-cooler`, `no-access` and `no-address` are the customer's
miss; `weather` and `farm` waive the fee. `no-address` counts as the
customer's because the truck can't tell a wrong address from our own
wrong turn; waive it when in doubt (C6b). `fee` is the cents kept, 0
when waived; `note` is the private reason a customer's miss was
waived anyway (C2); `detail` is what the missed-delivery email adds
about where we couldn't get to. The email's reason line states what
we saw, one per cause. Refunds, cancels and emails all read `fee`
through `keptFee(order)`. From then on a refund or a cancel hands
back everything but the kept fee. A refund made in
the Square dashboard or PayPal is not held to it. The dashboard's
delivery routes (nff-dashboard#24) must mark a miss through the
site's `markAttempted`, never by writing the record: the question,
the email and the move below all happen there, and a record written
directly would start none of them.

The jobs close a delivery the morning after its day, so a miss can
be marked until `MARK_LATE_DAYS` (2) days after it: an order the jobs
closed in that time is reopened (`reopened` in its history) and
marked. Later than that, or after the farm closed it itself, the
mark is refused.

What follows the mark depends on whose miss it was (#193). The
customer's, waived or not, opens a `missed` question on the order
and emails missedDelivery, which links to the order. The hold runs
`holdDays` from the day that email goes (`question.until`), never
from a day the customer didn't know about: if the send fails,
`orders attempted` run again resends it, the jobs try each run
(`jobs history` counts `told`), and the hold can't run out until it
has gone. An email sent after the missed day names that day rather
than "today". While the question
is open the jobs neither close the order nor remind, and the account
page keeps Change, Change items and Cancel open past the cutoff.
Another delivery day or a switch on the order page answers it, as
does cancelling; the order page counts what is paid less the kept
fee (`creditOn` in lib/edit.mjs), so another delivery after a kept
fee charges the fee again (C1) and a switch to pickup refunds none of
it. The account page's Change panel moves the day only when the fee
was waived. A reminder sent before the miss was for that trip, so the
new day gets its own, with the date in its mail key. If the customer
hasn't chosen by the end of `until` (C8), the next jobs run cancels
the order (`source: "hold"`): stock back, everything refunded but
the kept fee, and orderCancelled with its held-seven-days line. The
question is answered `expired` only once the cancel has gone through,
so a refund that fails is tried again next run, and `jobs history`
counts each as `held`.

The farm's or the weather's miss asks nothing (C7): the order moves
to the next delivery day (a holiday pushes it a week further), Square's
fulfillment follows, and movedDelivery tells the customer, who can
still change it or cancel for a full refund. `bin/nff orders move
<id> <date>` moves any paid delivery to a later delivery day, past
the cutoff, answers the question and emails orderChanged; it refuses
after the customer's miss kept the fee, since only the customer can
pay the next trip's fee, on the order page.

`bin/nff orders change <id>` makes, for the customer and past the
cutoff, any change they could make themselves, and one they cannot:
the way they receive the order, with its address. Its flags are
`--method onfarm|scheduled|delivery`, `--occurrence` (the
occurrence's id, with `--method scheduled`), `--date`, `--window` (a pickup
time), `--address1`, `--address2`, `--town`, `--zip`, `--cooler`,
`--gate`, `--delivery-notes`, `--phone`, `--contact`, `--notes` and
`--key` (to retry one change safely). A new method or address goes
through `planEdit` and `applyEdit` in `lib/edit.mjs` (`farmEdit`
there), with the customer's validation, schedule and fee rules and
the Square fulfillment move; a date, pickup time, drop-off detail or
note goes through `planChange` and `applyChange` in `lib/account.mjs`,
which the customer's own quick change shares. Both send the customer
`orderChanged` and flag `squareOutOfSync` if Square fails. History
records `farm.changed`, and the farm is not emailed about its own
change. The order keeps its own prices (`planEdit`'s `hold`), so a
catalog price that moved since it was placed, or the prices of a later
day, show no difference; only a fee of the new way can. The CLI moves
no money: a change that adds a fee (the customer must pay it on the
order page) or credits one is refused, and says to make the change on
the order page or refund by hand and run it again. `--notes` goes
alone or with a date, time or drop-off detail, never with `--method`
or an address. `--phone` and `--contact` go alone or with any other
flag. A method or address change prints its idempotency key before it
applies; after a crash, run it again with `--key <key>`. A key whose
change is already done returns success and applies nothing of the new
body. The CLI says so when the change set `squareOutOfSync`. Square's
inventory is read only when a change adds items, so a farm change and
`--dry-run` need no Square. `--dry-run` saves and sends nothing and
prints the email.

A scheduled pickup (#309, #310) is `fulfilment: { method: "scheduled",
occurrence: "K4Q7-261101", date }`: the occurrence is the truth and the
server derives and stores the date from it. A move replaces it and
appends a `fulfilment.moved` history event `{ from, to, by, at }`. The
customer's own change (`planChange`) may move within scheduled pickup to
any occurrence the `scheduled` list offers, never from or to on-farm
pickup or delivery. The farm's `orders change` (`lib/amend.mjs`) reaches
any occurrence of a series that is not archived. `resolveOccurrence`
(`lib/events.mjs`) and `orderOccurrence` (`dates.mjs`) resolve an id,
and `placeOf` (`describe.mjs`) gives its words, so emails, packing
slips, the Square note and the CLI summary read the occurrence. An
occurrence gone from the data reads as "Pickup, <id>" and the account
API marks the order not changeable. Orders stored before the model
(method `scituate`, or `market` with a `site`) read the same way until
`bin/nff migrate scheduled-pickup [--dry-run] [--staging|--production]`
rewrites them: it backs up the orders first, stops and lists any order
it cannot map, is safe to run twice and touches neither Square nor
money. A page or link that still posts `scituate` is mapped to the
drop site's occurrence on that date.

`--no-email` is on every `bin/nff` command. It calls
`withholdCustomerEmail` (`lib/payments.mjs`), after which
`sendForOrder` sends the customer nothing and notes
`emails[key].suppressed` and the history event
`mail.suppressed.<key>` instead, so a job never sends it later; the
address decision skips its email. A perk added under it is marked
`quiet`: it opens no perk notice, no later perk email names it, and
`--now` sends nothing (`lib/perk-notice.mjs`). The farm's own notices
still go.
A send already noted on the order is left as it was. It covers a
customer's transactional email only. The quiet-account notice, the
farm-news welcome and the confirmation link are not covered, so
`jobs run` and `audience import` refuse the flag (`bin/no-email.mjs`),
and `breaker flush` refuses it too (`--dry-run` still works).
`breaker reset` sends no customer mail.
`--no-email=false` is off. A customer editing an order the farm booked
at an occurrence customers cannot choose keeps it, though the days they
are offered are the usual ones. `--occurrence` needs `--method
scheduled`, and `--window` is refused with it.
`--dry-run` with it prints that nothing would be sent. The jobs treat
a scheduled pickup as a drop site order: no reminder, closed the day
after its date, listed in the packing slips and the evening report
under its own heading.

A customer who cancels from the account page is refunded and
cancelled at once (T1d), and the farm is emailed "Canceled: <id> by
<email>" (2026-11-01, #494: this quoted "Cancelled: <id>").
Only if that refund fails is the order flagged `cancelRequested`,
its stock released, and the farm emailed "Refund needed" with the
command; it stays `paid` until the CLI refunds and closes it. A
refund made in the Square dashboard
(`refund.updated`, `POST /api/square/webhook`, signed with
`SQUARE_WEBHOOK_SIGNATURE_KEY`) or in PayPal
(`PAYMENT.CAPTURE.REFUNDED`) reaches the record through the webhooks,
by the `by-payment` index, which holds every payment of an order,
so `refunds` is right however the money went back.

## An order changed in Square

A line, the date, the place or a cancel changed directly in Square
never rewrites the record: it holds the money, and the packing slips
print from it. `order.updated` and `order.fulfillment.updated` (same
webhook), and a daily check from 07:00 in the jobs for what an event
missed, compare each paid order with its Square copy
(`lib/drift.mjs`, #293). On a difference the farm gets one email per
distinct set of differences, saying whether a slip for the order has
already printed (it will not get a revision sheet, since the record
did not change). The farm then makes the change with `bin/nff orders`
or puts Square back. Not compared: notes and instructions, and the
lines of an order the customer changed (their items are spread over
several Square orders). A difference seen within two minutes of the
site's own change is left to the next check.

## Changing a paid order

Until the cutoff, the account page's Change items opens
`/order/?edit=<id>`, which loads the order into its own draft
(`nff-edit-<id>`, never the cart) and prices the change with the same
code as a new order, at today's prices. Under the total it shows what
is paid and the difference. `POST /api/account/orders/<id>/edit`
(`lib/edit.mjs`) takes the order as it should now be; what the page
does not carry (notes, the pickup phone, drop-off details) comes from
the record. More to pay is charged by card, wallet or Venmo (the same
two steps) on a Square order of its own under the same `reference_id`,
listing what was added with one discount for what was taken off, and
recorded as a second payment, with the Square order in
`square.changes`. Less is refunded as above, newest payment first,
with `source: "customer"`. Stock moves by the change alone, and a line
the order already holds may stay after it sells out. A switch between
delivery and pickup puts the fulfillment on a new Square order ($0 and
paid when nothing is owed, named in `square.fulfilmentOrderId`) and
cancels the old one, since Square cannot change a fulfillment's type;
once changed, the fulfillment's note lists the whole order. Square
bumps an order's version when it applies a refund, so a cancel or
update refused with `VERSION_MISMATCH` is tried again from a fresh
read, `VERSION_TRIES` PUTs and `VERSION_WAIT_MS` of waiting at most
(#658). A cancel that still fails leaves the new order in
`square.fulfilmentOrderId`, the old one, still open in Square, in
`square.oldFulfilmentOrderId`, and the order flagged
`squareOutOfSync`. Each edit
has its own idempotency key and a line in `edits`; the customer gets
"Your order is updated" with the money, the farm "Order changed".

## Schedule

`netlify/functions/jobs.mjs` runs every 15 minutes (Netlify scheduled
function) and calls `lib/jobs.mjs`, which decides in
`America/New_York` from the records alone:

| When                                   | What                        |
| -------------------------------------- | --------------------------- |
| every run, a Venmo order without its Square copy | `squareSync`      |
| 18:00 the day before a delivery        | cooler reminder             |
| the day after fulfillment               | `fulfilled`, and complete in Square |
| every run                              | checkouts older than a day swept |
| 8:00 daily, when a vital sign is off or something waits on the farm (#697, 2026-11-21) | "Morning report" |
| 18:00 daily, when an order is due tomorrow | "Tomorrow", the manifest |
| once a day from 5:00                   | farm-news audience sync     |
| every run                              | invariants, ledger, heartbeat |

Sends are noted on the order under `emails`, so a repeat run sends
nothing twice. An order with an open question is not closed. The
daily reports are recorded in the `jobs` store (`report/morning/<date>`,
`report/tomorrow/<date>`, `news/sync/<date>`). Every order's work in a
run is isolated, so one failure does not stop the rest; errors and
invariant violations (`paid.not_closed`, `legacy.unpaid`,
`square.missing`, `order.unreadable`) go on the run's report, into
the ledger (`run/<time>`, two days), to the log, to an alert and to
the heartbeat. `docs/monitoring.md` has the whole picture: the health
endpoint, the alerts and what to do about each, the invariants, the
log, and how to set up the two free accounts.

## Sign-in

Magic links, no passwords. `POST /api/auth/request` mails a
single-use link (15 minutes, three per address per 15 minutes, always
answers 200); `GET /api/auth/verify?token=` consumes it, creates the
customer record if needed, sets the `nff_session` cookie (HttpOnly,
Secure, SameSite=Lax, 30 days) and redirects to a same-site `next`;
`POST /api/auth/signout`; `GET /api/me`. Tokens are stored hashed in
the `auth` store. State-changing posts must come from this site
(`Sec-Fetch-Site` or `Origin`). `lib/auth.mjs` is shared with the
CLI, which mints links and sessions to sign in as a customer. The
page is `/login/`.

The CLI's `login` and `masquerade` mint a link without mailing it
(`send: false`). The page's second form, **Find
my order** (an order number and its email, sent as `{ email, orderId }`),
was removed on 2026-09-25 (#150): a customer signs in with the email
instead. An `orderId` in a request is ignored.

## Account

`/account/` is one page with tabs (Orders, Receipts, Address,
Settings, Help) rendered from `GET /api/me` and
`GET /api/account/orders`. `lib/account.mjs` holds the rules:

- Cancel: refunded and closed at once, as under "Refunds" below;
  only a failed refund leaves it `cancelRequested` for the CLI.
  Allowed until the cutoff (delivery cutoff, or midnight before a
  pickup), or while a question from the farm is open on an older
  record.
- Change: the date (from the offered list), pickup window,
  drop-off cooler, gate and notes, order notes. Square's fulfillment is
  updated; if that fails the order is flagged `squareOutOfSync` and
  the farm is emailed. Items cannot change: cancel and reorder.
- Address: approved at once when the ZIP is on the list; otherwise
  `pending` and the farm gets an address-review email; `denied` is set
  by the CLI. Changing only the drop-off details keeps the decision.
- Returns: a request on a paid or fulfilled order, recorded under
  `order.returns` and emailed to the farm.
- Support: stored under `support/<hash>/<id>` in the customers store
  and emailed to the farm, who replies by email.
- Settings: first and last name (kept in parts, as the order form
  takes them; `name` is rebuilt from them), phone, avatar, the farm
  news opt-in (`marketing`, off unless the customer ticks it, with
  `marketingAt` the date it last changed; the checkout has the same
  box as `customer.marketing` on the payload, and only a ticked box
  changes the record; the checkout hides its box and subheading from
  a customer already on the list, by `data-farm-list-block`) and the
  delivery reminder as a checkbox, saved
  through `PATCH /api/account/profile` as `reminders: { delivery }`.
  The confirmation, the receipt and order changes cannot be turned
  off.
- Receipts: one row per payment, with its amount, what it was paid
  with, its status (paid, delivered, or what of it was refunded) and
  Square's receipt link; a Venmo payment's receipt is in the Venmo
  app. The order card shows "Paid with" under the totals (each
  payment, for an order changed after paying) and, after a refund,
  when and how much in all.
- Add again and Reorder: plain links to `/order/?add=SKU:qty,...`.
  The order page merges the quantities into the cart on load, names
  anything no longer sold, saves the draft, scrolls to the summary
  and clears the query. The live stock check then clamps if needed.

The order card shows a pickup note while a booked pickup time the farm
gave up waits on the customer. Avatars are the six SVG symbols in
`layouts/partials/avatars.html`, keyed by `data/avatars.json`, shown
on the account page and as the header's Account button (#347;
2026-11-12, #565: this said the account page only). The header
(`session.js` in the site bundle) asks `/api/me` once per five
minutes, cached in `sessionStorage`, and shows a Sign in link or an
Account menu. The page draws Sign in, showing from the first paint;
a page with the `nff_signed_in` stamp is marked before the paint by
`session/hint.js`, a small script in `<head>`, and keeps the Account
button's place, unseen, until the answer comes (#565).

## CLI

`bin/nff` is the farm's admin surface; there are no admin pages. It
reads one env file from the repo root, each complete, with the keys
its tracked `.env.<name>.sample` names. `--production` reads
`.env.production`:
`NETLIFY_SITE_ID`, with the Netlify token read from the Keychain,
to reach the site's Blobs stores, the production Square token and
location, the live PayPal pair, the mail variables
(`MAIL_DRIVER=resend`, `RESEND_API_KEY`, `MAIL_FROM`,
`MAIL_REPLY_TO`), `ACCOUNTS_ENABLED=true` and `SITE_URL`, so a
cancel or an address decision sent from here reads as one sent from
the site.
`--staging` and `--preview` both read `.env.staging` (the sandbox
token and its location, `MAIL_DRIVER=outbox`, staging's `SITE_URL`).
There is no `.env.preview`: previews use staging's sandbox. With no
flag it reads `.env`, linked locally
to `.env.development`, and acts on the `dev-` stores: only
`--production` reaches production's records, whatever a file holds.
The commands below act on production when given `--production`.
With no flag and no Netlify pair it runs against memory and says so.
A context flag never does: with no env file for that context, or no
`NETLIFY_SITE_ID` in it, the command stops, names what is missing and
says to run it from the main checkout (#713). Without
a mail driver it logs every email to the terminal instead of sending
it, and says that too. `bin/nff` with no arguments prints the commands:
customers (list, show, set, delete), address (approve, deny), orders
(list with `--open`, `--status`, `--email`; show; cancel `--reason
<why> | --reason-text | --no-reason [--no-refund] [--amount]`, which
says what it refunds; attempted; change `[--method] [--date] ...
[--dry-run]`; refund
`[--amount] [--reason]`; create, the farm's own order for a customer,
unpaid or `--paid cash|venmo|check` for money already in hand, with
`--dry-run`; pay `--cash|--venmo|--check [--ref]`, the one tender
that settles an unpaid order, in Square on the order's own Square
order (`lib/farm-orders.mjs`, #181; money taken by hand is refunded
by hand, and the site lets its customer neither cancel nor change
such an order); fulfill; delete), returns resolve, stock
(list, set), schedule (check, set), login and masquerade (a
single-use sign-in link, opened for you), audience (import, apply,
remove, sync, welcome), jobs (run, history), health, and more: the usage `bin/nff`
prints is the full list (2026-11-01, #494: `audience invite`, retired,
was listed here, and perks, passes, groups, refunds, messages and
others were not).
`--staging` and `--preview` act on that deploy context's stores.
Flags that take a value accept both `--reason "..."` and
`--reason=...`. `lib/admin.mjs` holds the rules with tests.

## Decisions

- **Pay on the page.** Square's Web Payments SDK for cards and the
  wallets, PayPal's button for Venmo, the whole experience on the
  checkout page and nothing recorded until the money is in (James,
  2026-09-23, issue #122). Square stays the system of record: a Venmo
  payment is an external tender on the Square order.
- **Venmo through PayPal**, despite the second processor's fees:
  nearly half of the farm's non-cash payments in 2026 came that way,
  and this keeps the checkout small and conventional. PayPal itself
  is not offered as a way to pay.
- **Card, Apple Pay, Google Pay and Cash App Pay**; no bank transfer.
- **Refunds from the CLI**, Square and PayPal both. A pickup time the
  farm can't keep is cancelled and refunded.
- **No Google Sheet.** Square is the system of record; the function log
  is the fallback record.
- **Catalog version 2026-v10 today, keyed by SKU** (2026-12-15, #287:
  this said 2026-v9, and v10 renames the feet. 2026-11-01, #494: it
  said 2026-v8, and v9 archived the Cornish hens and ground chicken, as
  under the restock types above). The spec's 2026-v5 list of
  31 keyed by `group.item` is superseded. Its 20 in-stock items are the
  same 20; v6 adds Medium and Pullet eggs, Cornish Hens, Ground Chicken
  and splits the sausage flavors. 2026-v7 (#275, 2026-10-20) changes
  labels only: Large and Medium eggs become Farm dozen and Petites, and
  the cuts' tiers get new weight labels. 2026-v8 (#267, 2026-10-20)
  restores the sizes Large, Medium and Small, each noted "Grade A":
  Rhode Island (250-RICR-40-20-7 §7.5) requires eggs offered for sale
  to state grade and size in full. The eggs are self-graded by
  candling, so the site never claims AA, a USDA grade or the shield.
  2026-v9 (#267, 2026-10-21) sets a one-pound minimum pack: each cut's
  smallest tier becomes a range from 1.0 lbs, Livers, Necks and Backs
  carry their ranges in their names, shown where a cut shows its tier
  (6305330408), Feet reads "Feet, 1 lb avg." until real
  weights set its tier (since 2026-10-26: "Feet, 1.0 – 1.4 lbs", named
  like Livers, Necks and Backs, James's pick before go-live; the SKU
  stayed until 2026-v10), and Ground Chicken, never sold, and Cornish
  Hens, discontinued, are archived (6305037316).
  2026-v10 (#287, 2026-12-15) renames the feet's SKU to
  `NFF-CHK-FET-10-14`, its tier, before the SKUs freeze.
- **Stock set as of 17 September 2026** is the 2026-v3 flyer's 20 line
  items. The August home-page update lists Cornish hens and sweet
  Italian sausage as on hand, and the processor receipts show 133 packs
  of sweet Italian received on 24 July, so those flags may be stale.
  `bin/stock` is the tool; the freezer count decides.
- **Fee waiver at `subtotal >= 150`**, copy says "$150 or more". The v4
  PDF's "over $150" would charge $5 on exactly $150.
- **$40 minimum is a hard block** with pickup and the drop site as the
  escape hatch, both without a minimum. The one exception is a pass
  (#182): `bin/nff passes issue [--email x] [--days 14]` prints a code
  that lets one delivery order under the minimum. It is single use,
  expires, and is tied to an email when given. `--standing` (with
  `--email`) makes one for every order from that email: never used
  up, no expiry unless `--days`, ended by `passes revoke`.
  `--waive-fee`, on either kind, takes the delivery fee and the
  outside-area fee to $0 (the fee cell says "$0"; Square gets a $0
  "Delivery fee" service charge and no discount): ride-along customers
  get a standing one. Otherwise a pass changes nothing charged. To the
  customer it is a discount code: the code box takes it; `GET
  /api/pass` tells the page, and `POST /api/orders` checks it again,
  holds a single-use one for 30 minutes while the order is paid, and
  the paid record uses it up (`lib/passes.mjs`). A declined payment
  lets the hold go at once; any other failure keeps it, since money
  may have moved and the same key's retry still holds the pass.
  `passes revoke` refuses a pass while it is held, checked inside the
  same swap that writes, and a pass used up by another order raises a
  `pass.used_twice` alert. The farm's "New order" notice and Square's
  staff note name the code and what it did. Every code refused,
  a discount code or a pass, used, expired or for another email, says
  "That code isn't valid."; `passes list` gives the farm the reason.
  A pass the server refuses at Pay comes off the order, and the words
  go by the code box. Applied, the note says the order can be
  delivered under the minimum, or only "Applied." for a code that
  waives the fee. An order that needs no waiver leaves the pass
  unused, and a change to the order keeps the waiver (`passWaivesFee`
  on the record keeps the fee's).
- **No South County option.** Dropped on 18 September 2026, along with
  the demand vote.
- **Out-of-stock items are hidden by default**, and a category with
  nothing in stock is left out along with its nav pill. Square is the
  database and the default view shows only what is in stock: an item
  out of stock has no row, never a sold-out one, and a rename never
  changes that (James, #267, 2026-10-20). A stock count of 0 is out
  of stock too: the page hides the row once `/api/stock` says so.
  Every SKU stays in Square, including empty tiers. Show "Full
  catalog" shows them with their restock labels, and search always does
  (see Restock types). `order-page.spec.mjs`, `search.spec.mjs` and
  `restock.spec.mjs` hold it.
- **The order page is the product list**, headed "All products" (the
  `heading` front-matter param; the title stays "Order" for the tab
  and the breadcrumb). A "Catalog" sidebar (Bootstrap ScrollSpy)
  becomes an offcanvas drawer below `lg`; the active category's
  heading slides right and a chevron slides in beside it. One section
  per category under its heading; each product a row card with its
  price and an Add button, rightmost, that morphs into
  a stepper. Buttons take their height from padding, never a fixed
  height.
- **The cart.** One component at every width (#477; the spec, the
  study behind it and the layout rules are `docs/cart.md`). It is a
  class of its own, `order/cart/cart.js`, with its view state in
  `cart/state.mjs` (a column from `xl`, inline in its slot in the
  page, or floating fixed at the foot of the screen; one fold, open or
  closed, only while floating) and its layout, keyboard and animations
  in `cart/view.mjs`. The form calls `render()` with `lib/summary.mjs`'s
  summary and hears back when a line is removed, a way picked, a code
  applied or Proceed to checkout pressed; it never reads the form.
  From `xl` the cart is a sticky column to the right of the catalog.
  Below `xl` it floats while its slot is below the screen, closed to
  the total row and the foot on a phone or to its right column on a
  tablet, and settles into its slot, open, when the slot's top rises
  to where the pane's top is; it lifts off closed on the way back up.
  On a screen 500px tall or less nothing floats. It itemises every
  line under its category (remove ×, the pack label, quantity at the
  unit price, the line total, or "0 items"), then subtotal, discount
  and fee ("Free" when waived), the total row (count and total, a
  readout), the badges, the shared row (the way and Add discount), and
  the foot: Expand or Hide, Proceed to checkout, the "Next discount"
  nudge. The badges light at the delivery minimum, the waiver and each
  tier; a handful of chicks hop out of one the moment it lights
  (`celebrate.js`). Everything the cart says comes from
  `lib/summary.mjs`, whose tests pin every sentence and prove the
  nudge's promise against the totals at every cent to $250.
- **Forms are horizontal**: a label column and a field column. A
  signed-in customer's name, email and phone arrive as plain text
  under a "Click to edit" hint; a click makes one a field again.
- **"Pressing the button charges your card and places your order"**
  is the note above the button, set large; the success card's
  headline says the order is placed.
- **Browser support** is set by `:has()`, `inert` and `color-mix()`:
  Safari 16.2, Chrome 111, Firefox 121 and later. Media queries use
  classic min/max-width for Safari before 16.4.
- **Connecticut is eggs only for now.** Chicken cannot be sold there
  yet. A CT ZIP with any non-egg line is rejected, the ZIP field says
  why as it is typed, and `onlyGroups` on the state entry in
  `data/delivery.json` is the switch.
- **The delivery terms are linked, not ticked.** Above the delivery
  fields a live countdown says "Order within N days, N hours, and N
  minutes for delivery on Thursday, November 19.", naming the first
  delivery day on offer by its select label (#627, 2026-11-18: this
  quoted a wording retired long before). For every
  way to get an order, one line directly above the Pay button says
  that placing an order is agreeing to the policy at
  `/delivery-policy` (W8, #196). No drop-off contact name or phone: the
  customer's own name and phone go to Square as the recipient.
- **West Greenwich is ZIP 02817.** The v4 PDF prints 02818, which is
  East Greenwich. Corrected in `data/delivery.json`.
- **The `/venmo` redirect stays** for the PDF and the market signs.
- **`/order-form.pdf` is retired** with the launch (#150); the URL
  redirects to `/order/`.
- **HSTS raised to a year** in the same commit that touched the header
  block for `form-action`, as the audit asked.
- **Order ids** are `NFF-YYMM-XXXXXX` with the tail derived from the
  submission key, so a retry reuses the id. The id is reserved in the
  orders store (`id/<id>`, create-only, holding the submission key)
  before Square or PayPal is called; a draw another submission holds
  is passed over for the next, and a record that is not this
  submission's is never returned (`order.id_collision`, #253). A
  submission already paid is answered with its record before
  anything else, so a new attempt after a lost answer never charges
  again. Ids
  from before had four characters and stay valid: `ORDER_ID` and the
  Square profile's `SITE_REFERENCE` take both lengths, from
  `ID_LENGTH` in `lib/order-id.mjs` (2026-11-23, #937: this said
  nothing parses the tail, but those two did, at four only, so the
  sweep and the drift check missed every six-character id).

## History

From the launch on 2026-09-19 until this change, an order was
recorded at submission as `submitted` and paid later through a Square
invoice emailed to the customer, with payment reminders, abandonment
at the cutoff, an optional bank transfer, and Venmo taken by hand and
matched from Venmo's notification email. All of that is gone, and
issue #112 (the Venmo matching problem) closes with it.

## Local development

`npm run start:functions` runs `netlify dev`, which starts the Hugo
server and proxies the functions at <http://localhost:8888>.

Several can run at once, one per worktree, each on its own `--port`:

```bash
npm run start:functions -- --offline --port 8891
```

The wrapper (`bin/dev-functions.mjs`) gives Hugo a free port from the
system, never 1313, and points `netlify dev` at it; `HUGO_PORT` picks
one instead. It works from a worktree nested in
another checkout (`.claude/worktrees/`). Stopping it, by Ctrl-C or a
signal to `npm`, stops Netlify and Hugo with it and frees both ports.

The wrapper passes `--internal-disable-edge-functions`. The CLI's edge
function registry watches the whole project directory, and on macOS
chokidar holds one file handle per file: about 2,300, plus one for
every file a build leaves in `.ignored/` or `public/`, enough to hit
EMFILE with several worktrees building (#159). With the registry off,
`netlify dev` holds about 290. The access gate is the site's only edge
function and runs on deploys, never locally.

**Fake payments, the default.** The development env file sets
`SITE_CONTEXT=dev`, `SQUARE_ENV=fake` and `PAYPAL_ENV=fake` (#265).
Then no call leaves the machine: `lib/fake-square.mjs` and
`lib/fake-paypal.mjs` answer every call `lib/square.mjs` and
`lib/paypal.mjs` would send, with the same arguments and the same
answers, and `/api/checkout/config` points the page at stub SDKs that
the local Hugo server publishes at `/scripts/fake-square.js` and
`/scripts/fake-paypal.js` (`assets/scripts/fake/`). The card form is
plain fields filled with a test card; 4000 0000 0000 0002 is declined
with Square's `CARD_DECLINED`. The Venmo button approves at once and
the capture follows. Orders, records and emails are otherwise real,
so the whole flow, the account pages and `bin/nff` refunds run with
no vendor account. `e2e/fake-payments.spec.mjs` places a card order
and a Venmo order against `netlify dev`.

A fake works only where the deploy context is `dev` (`lib/fake.mjs`).
Anywhere else, production, staging, a preview or no context at all,
`fake` is refused: every call throws (`FAKE_REFUSED`), the page is
offered no payment, and the failure alerts like any other. No Netlify
build is a Hugo server, so no deploy carries the stub SDKs either.

**A real sandbox, by choice.** To try Square's or PayPal's own forms,
put `SQUARE_ENV=sandbox` with a sandbox token, location and
application id, or `PAYPAL_ENV=sandbox` with a sandbox client id and
secret, in your own `.env`, never in the sample. The webhooks still
cannot reach this machine. The staging deploy (`docs/staging.md`) is
where a real payment is exercised end to end.

## Shipping scope

Sign-in and the account pages were out of the first launch and came
on 2026-09-22, so a customer can find, change and cancel an order:
`params.features.accounts` in `config/_default/hugo.toml` is `true`
(the Sign in link in the header, `/login/` and `/account/` in the
build), and `ACCOUNTS_ENABLED=true` on Netlify lets the emails link to
them. Set `accounts = false` and unset the variable to take them off
again; nothing else changes. The checks to run after that step shipped
are in `docs/qa-fulfilment-a.md`.

What the order flow needs to run in production is Square, and PayPal
for Venmo. Netlify Blobs is part of Netlify and needs no account. Mail
is optional: without it the confirmations and the farm's notices go
to the function log; Square's receipt still reaches the customer.

## Before it ships

The checklist the launch shipped by on 2026-10-26, kept as the record
and for setting up a new environment (2026-11-01, #494).

1. **Netlify variables**, one value per context (production, and the
   sandbox values for `deploy-preview`, `branch-deploy` and `dev`):
   `SQUARE_APPLICATION_ID`; a `SQUARE_ACCESS_TOKEN` whose scopes
   include payments and refunds; `PAYPAL_CLIENT_ID`,
   `PAYPAL_CLIENT_SECRET`, `PAYPAL_ENV` (`live` in production,
   `sandbox` elsewhere) and `PAYPAL_WEBHOOK_ID`;
   `SQUARE_WEBHOOK_SIGNATURE_KEY` for the refund webhook.
2. **Webhooks.** Square: `refund.updated`, `order.updated` and
   `order.fulfillment.updated` at
   `https://www.northfosterfarm.com/api/square/webhook`, the sandbox
   app's at the staging address. PayPal: `PAYMENT.CAPTURE.COMPLETED`
   and `PAYMENT.CAPTURE.REFUNDED` at
   `https://www.northfosterfarm.com/api/paypal/webhook`, and the
   sandbox's at the staging address; each subscription's id is its
   `PAYPAL_WEBHOOK_ID`.
3. **Apple Pay.** Square's domain-association file under
   `static/.well-known/` and the domain registered in the Square
   developer dashboard, sandbox and production.
4. **Nothing left unpaid.** `bin/nff --production orders list
   --status=submitted`
   must print "No orders." before the deploy: the code that would
   have chased those is gone, and the `legacy.unpaid` invariant will
   alert on any that remain. Settle them by hand first.
5. **Venmo payments open across the deploy (#253).** One started
   before it records under its old four-character id. If its page
   then retries a capture that had already finished, the retry looks
   for the new six-character id and answers 409 "Start again". The
   order and the money are safe; the window is minutes.
6. **Prove it on staging.** One card payment, one decline, one Venmo
   payment, a refund from the CLI, both webhooks; the QA guide has
   the steps.
7. **Merge and deploy** per the branch rules, then place one real $7
   egg order on the live site, confirm the receipt and the Square
   order with its fulfillment, and refund it from the CLI.
