# Gift cards

The design for #1029 (Gift cards and one account balance beside farm
credit). James approves it in this file's pull request. Each numbered
criterion under "Build order" becomes one test, written before the
code by an agent that does not write the code.

## What it does

A customer adds a gift card to the cart on the order page, for a
whole-dollar amount, and pays for it with the rest of the order. A
card goes to its recipient by email on the day the buyer picks, or
the farm prints it and packs it with the order. The buyer gets a
numbered receipt. The card is a code. Whoever holds the code adds it
to an account, and its value joins that account's credit. At
checkout the customer chooses whether to use the credit. Credit
never expires, and gift card money carries no fee. (2026-12-15:
this said the value became a gift card balance, chosen at checkout
apart from the store credit.)

The farm issues, looks up, redeems, replaces and voids cards from
`bin/nff giftcards`, prints blank cards to hand out at a market, and
reads a register of every card sold, spent and outstanding.

## One balance for the customer, two kinds in the ledger

The customer reads one amount, "credit": the store credit and the
gift card money added together, on every page, email and PDF they
get. "Gift card" names only the card itself. The ledger, the farm's
commands, the farm's notice, the gift card report and Square keep
the two kinds apart (James, 2026-12-15: until then the customer read
two balances, "Gift card balance" and "Store credit").

| | Gift card money | Store credit |
| --- | --- | --- |
| Comes from | A card someone paid for | A grant from the farm |
| Expires | Never | Never |
| Ledger entry | `from.kind: "giftcard"`, `expiresAt: null` | Any other `from.kind`, `expiresAt: null` |
| Covers | Products, then the delivery fee, then the outside-area fee | The same, and first (2026-12-15: products only) |
| Voided for abuse | Never | `groups credit --void` |
| On account deletion | Reissued as a new card | Given up |
| In Square | Order discount "Gift card", and lower fee charges | Order discount "Store credit", and lower fee charges (2026-12-15: the discount alone) |

Both live in the ledger `lib/credit.mjs` already keeps, one record
per account under `credit/<address hash>` in the customers store. An
entry written before this change has no gift card kind, so it reads
as store credit, and nothing migrates.

James dropped the store credit expiry on 2026-12-15. Until then a
grant ran to the end of the year it was made. A grant from before
counts until spent or voided, whatever `expiresAt` it recorded, and
store credit is spent oldest grant first.

The ledger keeps its functions and their meaning. `balanceOf`,
`creditBalance`, `heldBy`, `spendCredit` and `restoreCredit` take a
`kind` of `"credit"` (the default) or `"giftcard"` and touch only
entries of that kind. `grantGiftCard(stores, email, { amount, card,
now, reissued })` adds the gift card entry `giftcard/<card number>`,
once per card, in whole dollars, or with cents for a card reissued at
a deletion (`reissued`). It refuses a grant past the account's cap
(`OverCap`) on the very ledger it writes, inside the
compare-and-swap, so two grants at once cannot pass the cap together.

A ledger has two frozen states. One moving to another address
(`movingTo`) refuses every change but the move's own. One closed for
its account's deletion (`closing`, set by `closeLedger`) refuses
every change but the deletion's, and a move of it either way
(`LedgerClosing`). Both read as holding nothing.

## Cards

A card is one record in the orders store, which the nightly backup
already covers whole.

| Key | Holds |
| --- | --- |
| `giftcard/<number>` | The card: its sale, its value, where the value went |
| `giftcard-code/<sha256 of code>` | `{ number }`, the only way from a code to its card |
| `giftcard-seq/<year>` | `{ last, held }`: the last number given out that year, and the number each keyed card took, by key |
| `giftcard-open/<number>` | A marker while the jobs still owe the card something |
| `giftcard-sale/<Square order id>` | `{ key, number, at }`: the claim on a sale rung up at the register, its `key` dropped once its card is done |

A keyed card (`issueCard` with `key`) takes its number in the same
compare-and-swap that counts it, and the card records its `key`, so
a rerun after a failure at any step finds the card its first run
made. (2026-12-15: this was a `giftcard-key/<key>` record written
after the card, which a failure between the two writes lost.) The
farm's `issue` lets its key go once the command has finished, so the
same sale typed again is a new card.

```js
{
  number: "2026-002",            // the card's ID number, YEAR-NNN
                                 // (YEAR-NNNN from 2027)
  receipt: "GC-2026-002",        // the numbered receipt, and Square's
                                 // reference_id
  amount: 5000,                  // cents, a whole number of dollars
  soldAt, state: "RI",           // the record Rhode Island asks for
  origin: "site" | "farm" | "print" | "reissue",
  order: "NFF-2612-ABCD" | null, // the order that bought it
  by: "email" | "print",         // how it travels
  status: "blank" | "pending" | "active" | "void",
  buyer: { name, email },
  recipient: { name, email }, message, deliverOn,   // a date
  codeHash, codeSetAt, codes,    // codes: how many have been minted
  delivery: { sentAt, n } | null,
  square: { orderId, paymentId, customerId } | null,
  payment: { via, method, brand, last4, receiptUrl } | null,
  spent: [{ at, amount, ref, note, by }],   // the farm redeems in person
  claimed: { at, email, amount, grantedAt } | null,
  voided: { at, amount, reason, refunded } | null,
  emails: {},                    // which emails have gone, as on an order
  key: null,                     // a keyed card's key, for its rerun
}
```

A card's balance is `amount` less its `spent`, `claimed` and `voided`
amounts.

**Numbers** are the year and a count that starts at 1 each year:
`YEAR-NNN` through 2026 (`2026-001`) and `YEAR-NNNN` from 2027
(`2027-0001`, #1106). A count past its width only grows longer.
`giftcards issue --number` enters a card sold on paper under its own
number, in its year's form. The site's `2026-001` is the first card
sold on production. The paper certificate of 2026-12-12 with the same
number stays out of the records and is honored by hand (James,
2026-12-17. This said the farm enters it with `--number`).

**Codes** are 16 characters from the 31-letter alphabet the passes
use (no 0, O, 1, I or L), shown as `XXXX-XXXX-XXXX-XXXX`: 79 bits.
Only the hash is stored. A code exists in plain text in the one email
that carries it. Any resend mints a new code and the old one stops
working. A code is never logged.

**Wrong codes** count against a limit kept in the auth store, in the
shape of `auth.hit`: five misses an hour per address and per
signed-in account, on the add and balance endpoints together. Each
try is counted by compare-and-swap before its code is looked up, and
a right code gives its count back, so a hundred tries sent at once
reach at most five lookups. Requests with no address share one bucket,
`rate/giftcard-ip/none`. The refusal says
what was tried: "You've tried too many gift card codes. Wait an
hour, then try again." (2026-12-15: this read "Too many gift card
codes tried", the wording before the copy deck.)

## Buying a card

A gift card is an item on the order page, in a section of its own
above the products. Choosing it opens a dialog, because a card needs
more than a quantity:

- the amount: preset buttons and a typed amount, any whole dollar
  from $1 to $500
- how it travels: "Email it" or "Print it and pack it with my order"
- by email: the recipient's name and email address, both optional,
  an optional message, and the day to send it. With no address the
  card goes to the buyer's own, and its email names no giver. With no
  name the card says who it is for nowhere (James, 2026-12-16: this
  said both were required). The day starts as today, so a
  buyer who leaves it alone never touches a date picker and the card
  goes out as soon as the order is paid
- printed: an optional name to write on it and an optional message.
  With no name its buyer can hand it to anyone (James, 2026-12-16:
  this said the name was required)
- sent anonymously: a box that changes only who the card is from. It
  goes by email or is printed as any card, and a message stays
  optional. The email and the printed card name the giver "an
  anonymous gifter", and the card's record holds nothing of the
  buyer: no name, address, Square customer, card digits or receipt
  link. The order keeps all of that, and the card's `order` traces it
  (2026-12-15, James's ruling)

Each card is its own line in the cart, with its amount and where it
goes ("Gift card, $50, to Sam by email on December 24"), an Edit
link that reopens the dialog, and Remove. A second card is a second
line. A long line wraps and keeps its send day and "from an
anonymous gifter" whole. Edit and Remove are named for the card's
recipient ("Edit gift card for Sam Lee", "Remove gift card for Sam
Lee from your cart"). After Edit the focus is back on that card's
Edit, and after Remove on the next card's, or on Buy a gift card. A
send day half a year or more ahead, or in another year, is written
with its year, in the cart and in every email ("on Friday, January 8,
2027"). A saved cart whose send day has passed says "Its send day has
passed. Edit the card to choose another." on the card's line. The
cart shows a "Gift cards" row with the cards' sum while it holds any,
and no Subtotal for cards alone. The dialog refuses a 21st card
itself ("An order holds up to 20 gift cards."), and its error is tied
to the field it is about (`aria-invalid` and `aria-describedby`). A
refusal from the server, `errors.giftCard`, shows under Buy a gift
card. (2026-12-15, the reviews' fix round.)

**Plain words.** A card goes out in the farm's own email, so nobody
can use one to send someone else's scam. Typed text is judged in its
plain form (NFKC, with no invisible format character), and that form
is what is kept, shown and emailed. A message, the recipient's name,
and the buyer's checkout name when the buyer is the giver hold no
link, email address or phone number, judged with every dash read as
"-" and every digit, in any script, as its ASCII one. A link is
`http:`, `https:` or `www.` at a word's start, four numbers joined
by dots, an "@" followed by a letter or digit, "dot" spelled out
before "com", "net" or "org", or a word, a dot ("." "。" "[.]" "(.)")
and an ending. The endings "com", "net", "org", "io", "biz", "ly" and
"xyz" always count. Those that are ordinary words ("me", "us", "co",
"info", "top", "link", "click", "shop", "app") count only when a slash
follows. A sentence joined without its space ("Feliz Natal.Com amor")
is no link. A phone number is judged by the digit groups of a run,
whatever separates them: one group of 10 digits or 11 beginning with
1, groups of 3, 3 and 4 with or without a leading 1, "+" and 8 to 15
digits in all, or 3 and 4 ("555-0199") standing alone. A list of
separate numbers ("Ages 1, 2, 3", "1985-2025, 40 years") is none. No
name poses as the farm. Read with
accents dropped, small capitals and look-alike letters as plain
Latin, and everything but letters removed, a name holding
"fosterfarm" is refused for the farm's name, and a word mixing
scripts ("Pаt" with a Cyrillic "а") is refused, with words of its
own. "The North Fosters" passes, and a message may name the farm. A
name holds no control or line-separating character, and a message
only line feeds. The order is refused, 422
`errors.giftCard`, naming the field
(`assets/scripts/order/lib/gift-plain.mjs`). The recipient's email
sets the message apart as the giver's words, on the line that names
them or, over several lines, each marked "> ", and carries the farm's
own line "North Foster Farm gift cards never need activating and
never expire." In it, typed text is broken where a mail app would
make a link or a phone number of it: each dot (".", and the
ideographic and full- and half-width dots), "@", ":" and "/", the
last separator between two digits (a space, "-", "(", ")" or ","),
and every fourth digit of a longer unbroken run is wrapped in an
element of its own in the HTML and followed by a zero-width space in
the text. The buyer's confirmation, the email that resends a card,
and the farm's notice (each card's recipient and message) break it
the same way, and the notice keeps each card's typed words on its own
lines. The breaker's mark is a run of private-use characters drawn
when the server starts, and every private-use character a customer
types is dropped from the email, so nothing typed can pass for the
mark or split a tag (`lib/typed-text.mjs`; 2026-12-16, #1066: digit
runs, the other dots, the resend and the notice added, and the mark
made one nobody can type). A card line is a card and
nothing else: one with a `sku` is refused, and `amount` is a whole
number from 1 to 500, as a number or a string of digits.

**Five a day to one inbox.** At most five cards bought on the site
are emailed to one inbox in any 24 hours, across all buyers and
orders. The count is taken at the send, in the same conditional write
(`lib/giftcard-limit.mjs`), so checkout never refuses for it and
answers the same for any address. One inbox folds case, a "+tag", and
Gmail's dots and its two domains. A card whose send day is today is
counted as its order is paid, so the order page, the confirmation and
the farm's notice already know it is held. A card over the count is
held: it stays good, waits as `active` with no email and
`held: { at }`, is listed under `giftcard-held/<number>`, and the
jobs leave it. It counts toward no limit. The buyer reads that the
farm will send it after a quick check, never "today", and the farm's
notice lists it under "Held cards". The farm is alerted
(`giftcard.held`) once a day for the inbox as cards are held, and
the jobs alert again, once a day, with the count, while any card has
been held more than a day. The steps run `bin/nff giftcards list
--held` (number, value, send day, how long held, the address masked,
no code) and `bin/nff giftcards send <number>` for each card it
shows, which emails it, counts nothing, clears the mark, and finishes
an order of cards alone. `list` and `show` say "held". Cards the
farm issues from the CLI are not counted. The count is `giftcard-sent/<hash of
the inbox>`, holding no address, and the jobs remove it 48 hours
after its last send. (2026-12-15, the reviews' fix rounds. The words
are drafts.)

A card line adds its amount to what is due and touches nothing else.
No discount, tier, member price, perk or code applies to it. It does
not count toward the delivery minimum or free delivery. It holds no
stock. A balance never pays for it: store credit and gift card money
come off the products and the fee only.

**Pickup or delivery.** A printed card travels with the order, so
the order needs a pickup or a delivery like any other, and the
delivery minimum is met by products alone. An order holding only
emailed cards has nothing to hand over: the Pickup or delivery
section gives way to one line, "All items in your cart will be sent
by email." (James, 2026-12-16, for one card or several: this said
"Your gift card goes by email, so there's nothing to pick up."), and
the order's emails say "All items in your order will be sent by
email." The order is recorded
with `fulfilment.method: "email"`, and it closes itself once its cards
are sent. Square's order for it has no fulfillment, so the payment
completes it. An order
with products and an emailed card is an ordinary order whose card
goes by email.

**Payment** is the order's own: card, the wallets or Venmo. Each card
line takes its number at checkout, before Square hears of the order,
held in the year's count under the submission's key and the card's
place in the cart, so every attempt names the same cards (2026-12-15).
A checkout that is never paid leaves its numbers unused, and the
gap stays: a number may already be on Square's order for that
checkout, so giving it to another card would name two sales with one
number. When the
payment is in, each line becomes a card under its number: its
receipt number, its value, the date and the state. A decline makes
none. A retry under the same key makes each once. An emailed card
waits as `pending` until its email goes, then is `active`; a printed
card is `active` at once.

Square gets one custom line for each card, "Gift card No. 2026-002",
untaxed and outside every discount, with the note "Sold in Rhode
Island. No expiration." Square applies an order-scope discount to
every line, so an order with a card line sends each discount (the
tier, a code, store credit, gift card money) as line-item discounts
split across the product lines, which sum to the discount checkout
works out (`lib/square-card-lines.mjs`, 2026-12-15). A product-only
order keeps its order-scope discounts.

**What goes out.** The buyer's confirmation lists each card by
number and attaches one numbered receipt PDF per card, in the
packing slip's style, from the script James used for 2026-001:
receipt number, card number, value, date and state of sale, how it
was paid, and the line "This gift card has no expiration date and
carries no fees. Any balance left after a purchase stays available
for later use." Every sale gets one, which covers the Rhode Island
rule for cards over $50. The receipt is `receipt-GC-<number>.pdf`,
the card `gift-card-<number>.pdf` (2026-12-15).

An emailed card goes to its recipient at the jobs' first run after
8:00 AM on its send day, or at once when the day is today. The email
names the giver by the buyer's full name, or "an anonymous gifter",
the value and the message, shows the code, and
links to `/gift-cards/redeem/#<code>`. The code rides in the
fragment, so it never reaches the server's request log. A PDF of the
card is attached, with the same link as a QR code. A card with no
message, anonymous or not, says in its place that a North Foster Farm
gift card was received and how to add it (2026-12-15).

**How the PDFs look** (James, 2026-12-16). The card's page opens with
the certificate the farm issued by hand as No. 2026-001, redrawn: the
hen in its arc, the wordmark, the heading in Montserrat Black Italic,
"REDEEMABLE FOR:", the value in green, the rule for a signature and
"NO. <number>". Each part sits where it sat on that certificate
(`lib/giftcard-pdf.mjs`). Under it are who the card is for, the
message, the code, where to add it, the QR code and the no-expiry
line, in a panel joined to the certificate, so one cut from the
letter page takes both. The heading says "GIFT CARD", the site's one
term. The owner's signature is drawn over its rule from
`assets/images/gift-card-signature.jpg`, which James said to
include. After changing that file or a font, run
`node bin/card-assets.mjs`.
Montserrat is embedded from `static/fonts/montserrat-*.woff`, cut
down to basic Latin, under the SIL Open Font License
(`montserrat-license.txt`). The receipt is drawn on the packing
slip's page, from the slip's own parts (`lib/slip-parts.mjs`). The
market sheet of blank cards keeps the slips' look for now.

**Across devices.** An account's cart follows its customer to other
devices, without its gift cards for now: the copy sent up keeps only
lines with a SKU, so no device gets a card line half-formed, and a
newer copy taken from the account keeps the cards the browser already
holds (`withLocalCards` in `lib/cart-sync.mjs`, 2026-12-15). A card
set up on one device is bought from that device.

A printed card's PDF is attached to the farm's order notice, and the
packing slip lists the card by number, so whoever packs the order
prints it and puts it in.

**Changes and refunds.** Change items leaves a paid order's card
lines alone, and a change that would leave only cards is refused
before any money moves, as one that removes every item is ("Add at
least one item."). A refund never returns the value of a card that
still works. A full refund or cancel voids each card nobody has used
and returns its value. A card already added or spent stays good, its
value is kept back, and the answer says so (`kept: [{ card, cents
}]`, also from `admin.refundPreview(stores, id)`, which `bin/nff
orders cancel` and `orders refund` print). A refund of an amount that
would reach a card that still works is refused, naming the card and
`bin/nff giftcards void <number> --refunded`. No refund voids a card
added to an account: the check and the void are one conditional
write. A refund made in Square's dashboard or in PayPal that reaches
the cards' value voids each unused card and the farm's notice names
it, partial refunds included, and for a used card the farm is alerted
(`giftcard.refund_used`) with the card and the amount to recover
(`lib/giftcard-refunded.mjs`). When such a refund returned less than
a voided card's value, the notice says how much its holder is short
and gives the command that issues a card for it, `bin/nff giftcards
issue --amount <dollars> --to <address>`. The missed and moved
delivery emails state the refund a cancel would make as
`admin.refundPreview` gives it, a used card's value kept back. A
failed farm notice carrying a printed card's PDF alerts the farm
(`giftcard.notice_failed`) with the order, the card and the command
that sends it again. (2026-12-15, the reviews' fix rounds.)

## Cards for a market

The farm prints a batch ahead: `giftcards print --count 25` makes 25
blank cards, each with a number and a code and no value, and one PDF
sheet to print and cut. At the stall James writes the value on a
card and hands it over. Afterward `giftcards activate <number>
--amount N --paid cash` gives the card its value and its sale date.
Until then its code is refused like any code that isn't valid. A
blank card left over is voided or kept for the next market.

## Adding a card to an account

`/gift-cards/redeem/` reads a code from the fragment or a typed
field and shows the card's number and balance. Signed in, one button
adds it. Signed out, the page asks for an email address and sends the
sign-in link. The link returns to this page, with the code kept in
the browser, never in the link.

The code waits in local storage under `nff-gift-code`
(`assets/scripts/gift-cards/kept.mjs`), where a link opened in a new
tab finds it. It lasts as long as a sign-in link (`signInLinkMinutes`
in `data/accounts.json`), counted afresh when the visitor asks for
one. Whichever comes first drops it:

- the card is added;
- its time runs out, and the redeem page next looks for it;
- the customer signs out or deletes the account;
- a page finds the order draft tagged for an account that isn't
  signed in here, as after a session that ended.

The last two go through `forgetCustomer` in
`assets/scripts/order/draft.js`. A session that ended with no order
draft leaves no tag, so the code stays until its time runs out.
(2026-12-22: this said session storage, which a new tab can't read.)

`POST /api/gift-cards/redeem` needs a session. It moves the card's
whole balance to the account (`lib/giftcard-claims.mjs`): the card
record is swapped to `claimed` first, then the ledger takes the
grant. The grant goes where the claiming address's ledger is now
(`followLedger`): an email change that moved the ledger before the
grant landed takes the claim with it, and a retry from the new
address answers that the card is on the account. An address that
held no ledger when its email changed leaves a mark,
`credit-moved/<hashed email>` `{ to, at }` in the customers store,
kept a week (`MOVED_MS`), so an account's first card follows it too. A grant the ledger
refuses, past the cap or into a ledger closed for deletion, lets the
claim go, so the card keeps its value and stays claimable. A grant
that fails any other way is finished by the account's retry, the
jobs or the deletion. A card already claimed by this account answers
as done: of several adds at once, one answers added and writes the
one `giftcard.add` line, and the rest answer already. `void` refuses
a card whose grant is owed until the claim has finished. Any other state
answers "That code isn't valid. Check it against the card and try
again." (2026-12-15: the copy deck added the second sentence.)

`POST /api/gift-cards/balance` needs no session and answers a valid
code with the card's number and balance.

The account page shows the credit and the same add field. After a
card is added, the field says how much was added and the account's
new credit: "We added $50 from gift card No. 2026-001. Your credit
is now $95." When the page can't read the account, it says only how
much was added. (2026-12-15: the page showed both balances, and the
answer the new gift card balance.) The refusal at the cap names gift
cards alone: "An account can hold up to $500 from gift cards, and
this card would go past that. The card keeps its value. Add it once
you've used enough of your credit to make room."

## Paying with credit

The order page's Place your order pane shows a signed-in customer
with credit one checkbox, "Use credit ($95)", for both kinds
together, checked when it first shows (James, 2026-12-16: it was
unchecked, "nothing applies by itself"), and none to a customer with
no credit. The customer's uncheck stays. Checked, the cart shows one row, "Credit",
above the total, and the request carries `use: { credit: true,
giftCard: true }`. Unchecked, both are false. (2026-12-15: a box and
a row for each balance, "Use gift card balance ($50)" and "Use store
credit ($12)".) The server reads each flag as it did.

Store credit comes off first, oldest grant first, then gift card
money. Both cover the same things: the products after discounts,
then the delivery fee, then the outside-area fee, so store credit
pays a fee when it is more than the products. Neither pays for a
gift card in the cart. (2026-12-15: store credit covered the
products alone.)

On the order record, `totals.credit` and `totals.giftCard` hold what
each kind paid, `totals.giftCardFee` the part of the gift card money
that went to fees, and `totals.creditFee` the part of the store
credit that did, each fee field only when above zero (`creditFee`
added 2026-12-15). `payments` lists them after the money payment:
money, then `{ via: "giftcard" }`, then `{ via: "credit" }`. An order
that credit covers in full takes no card. The customer's
confirmation and the account's order view show one row, "Credit",
with the sum of both kinds. The farm's notice names each.

Square gets each kind's share of the products as a named order
discount, "Store credit" and "Gift card". Square applies no discount
to a service charge, so credit of either kind spent on fees lowers
the charges Square is sent: the "Delivery fee" charge first, then the
"Outside-area fee" charge, and a charge brought to zero is left off
the order. A note on the order says what each kind paid of the fees. Square's
total then equals the money due. The sale of the card was already
counted as a sale in Square, so taking the value off at redemption
keeps the money from being counted twice, as James worked out for
2026-001. The site's
own records hold the full picture: `giftcards report` lists every
sale, every dollar redeemed and what is still owed.

## Refunds, changes and cancellations

A refund walks an order's payments newest first, as it does today:
store credit goes back first, then gift card money, then the card or
Venmo payment. Each goes back to the ledger entries it came from,
each kind to its own, the part that paid fees included. The
customer's cancel email names all of it credit: "We put $35 back on
your account as credit." and, for the money, "A refund of $25 is on
its way." (2026-12-15: one refund line for both.) A change to a paid
order counts no balance: more to pay is paid in money.

One function, `refundPlan` in `lib/records.mjs`, decides what a
refund sends back and where, and `refundOrder` and every email about
it use it, so they cannot drift (2026-12-15). Every email that says
what goes back (a missed or moved delivery, a change, a cancel) names
money to a card or Venmo a refund and money to the account credit,
on lines of their own, and works from what the order cost, never
from the money due after credit. A missed delivery with the fee kept
on an order credit paid reads "Cancel it, and we'll put $55 back on
your account as credit for your items". A change that lowers it
reads "Total $60 (was $90)" and "We put $30 back on your account
as credit.", and "Most refunds arrive within a few business days."
only beside a refund of money. A kept fee is explained whatever went
back. The missed and moved emails state what a cancel returns after
any earlier refund or change, and an order nothing paid for is
offered the cancel with no amount. (2026-12-15: these worked from the
money due, "refund -$5", then from what the order cost.)

A card bought on the site is refunded with its order, as "Buying a
card" says. `giftcards void <number>` stops any card.

## When an account changes

- **Email change and rename:** the ledger moves with the account.
  Today it is left behind.
- **Merge:** as today, every entry moves.
- **Deletion:** store credit is given up and the ledger is deleted.
  Gift card money is reissued first on new cards, emailed to the
  address before the account goes, so nothing paid for is lost. The
  deletion dialog says so before the customer confirms, naming only
  the parts above zero: "We'll email you a gift card for $50 of your
  credit. The other $45 will be deleted with your account.", or "$45
  of your credit will be deleted with your account." with no gift
  card money (2026-12-15: added). The steps
  (`lib/giftcard-reissue.mjs`), so that no money is made or lost:
  1. A move into the address still under way lands, and one out of it
     goes where it was going.
  2. Every grant owed to the account is made.
  3. The ledger is closed by compare-and-swap (`closing`). An email
     change's move, a spend or a grant that meets it is refused. A
     checkout that meets it is refused with nothing charged: "Your
     account is being deleted, so we couldn't take this order. Nothing
     was charged." (a draft). If an order not yet recorded holds some
     of the ledger, its payment still under way, the ledger opens
     again and the deletion waits: "An order of yours is still being
     paid for, so your account is still here. Please try again
     later." (a draft). That order's give-back may land on the closed
     ledger, so the money is where it was either way. A hold whose
     function died waits for the stranded-hold sweep, a day on. An
     order a refund names counts as recorded.
  4. A claim that came in meanwhile is marked granted if the closed
     ledger holds it, and let go if not.
  5. The gift card money goes on as many cards as it takes, none over
     $500, cents and all, keyed on the closed ledger's grants and
     closing date and numbered in the year the ledger closed, so a
     rerun on any day finds them. Their codes are drawn from the
     server's `GIFT_CARD_CODE_SECRET` (`MAINTENANCE_SECRET` until it is
     set, docs/secrets.md) and a seed on the closed ledger
     (`codeSeed`), so every retry sends the same codes, an email that
     may not have gone goes again, and nothing stored yields a code
     alone. With neither secret, a deletion that must make cards is
     refused before anything changes. Their numbers go on the ledger
     (`reissued`) before any card is written, and the report counts
     each piece once: on the ledger until its card is written, then on
     the card. A run cut short after a card's code record and before
     its card finishes that card. One email (A4) carries every code:
     for several cards, one button to the add page and each code as
     text.
  6. The orders are scrubbed and the rest of the account goes, the
     customer record last. Then the address is marked
     `credit-closed/<hashed email>` in the customers store, and the
     ledger is deleted, the deletion's last step: until then the closed
     ledger brings the jobs back to any step that failed. For an hour
     (`CLOSED_MS`) a grant still in flight to the address is refused
     and its claim let go; the jobs then delete the mark.
  A failure before any card is tried opens the ledger again. One after
  leaves it closed, and the deletion run again finishes from there
  without a second card. A ledger closed over an hour ago is finished
  by the jobs (`finishDeletions` in `lib/forget.mjs`), which run the
  same deletion again whole: the account is left as an unbroken
  deletion leaves it, with the same codes. (2026-12-15: the jobs
  finished only the gift card part, and the rest of the account
  waited for the customer's retry.) A ledger closed for a deletion
  is told no grant. When something now refuses the deletion, an
  order still open, a return, a Venmo payment or an order's hold still
  settling, the jobs drop it, once (`dropDeletion`): the
  cards already made go in an email that keeps the account, and the
  ledger is in use again with its store credit and no gift card
  money. Money put on cards for a deletion never returns to the
  ledger, and those cards are never voided, so no run of failed
  emails, added cards and orders leaves more money than there was.
  Nothing more is tried until the customer asks again, and a later
  deletion makes new cards for the balance held then. (2026-12-15:
  an undo voided the unsent cards and gave the ledger its balance
  back, which a lost send mark could double.)
- **Someone else's card:** a deletion never loses one. A card the
  deleted customer bought that has not gone out yet loses the buyer
  and still reaches its recipient on its day, and its message is
  cleared once it has (`messageOnSend`). One on its way to the
  deleted customer, as its recipient or as a buyer with no recipient's
  address, still goes out on its day, and is scrubbed once it has
  (`scrubOnSend`). Once a card has gone, its order's line keeps no
  recipient's name or address, and no message unless only the
  recipient was deleted, since the message is the buyer's. A deleted
  buyer is known by their own orders too, so a card they sent
  anonymously, which names no buyer, is treated the same (2026-12-16,
  #1066). A card with no address
  to send to is never marked sent: the jobs log `giftcard.send_failed`,
  keep it owed and alert the farm (`job.giftcard-send.no-address`;
  2026-12-15, round 2 of pull request #1072).
- **Retention:** a card's buyer and recipient addresses are scrubbed
  on the customer records' schedule. The sale record stays: number,
  value, date, state.

## Email

Every word is a draft for James, shown in the staging library.

| Email | To | When |
| --- | --- | --- |
| Your gift card | Recipient | On the send day, card PDF attached |
| Gift card added | Account | When a card is added to it |
| We added credit to your account | Account | When a store credit grant lands, with its amount |
| Your credit on a new gift card | Account | At deletion, with the reissued card ("on new gift cards" for several) |
| Your credit on a gift card | Account | When the jobs drop a stopped deletion, with its cards ("on gift cards" for several): "We couldn't delete your account because an order is in progress. The credit that came from gift cards is on the card below. Your account is still here. You can ask again once the order is done." "The cards below" for several. For a return: "because a return is in progress", "once the return is settled". For a payment still settling: "because a payment is still settling", "once the payment has settled". (a draft) |

(2026-12-15: the last three were "Store credit granted", "Your gift
card balance" and "Your gift card balance (kept)", and the last said
"Your gift card balance is on the card below".)

A card's sale rides on the order's own email: the confirmation lists
each card and carries its receipt, and the farm's notice lists each
card and carries a printed card's PDF.

The order confirmation and the packing slip gain one line for the
credit used, both kinds together: "Credit: $35" and "Paid by card
and credit." The farm's order notice gains a line for each kind,
"Store credit −$10" and "Gift card −$25", and says "from store
credit" and "from a gift card". The account page's head shows one
line, "Credit: $95", and none while both kinds are zero. An order
credit covers in full reads "Your credit covers this order: $55,
nothing to pay." "Your payment of $0 came through" goes. (2026-12-15:
the customer read a line for each balance, "Store credit: $45" and
"Gift card: $50", and "Your balance covers this order".)

## The farm's commands

```
bin/nff giftcards list [--outstanding] [--year YYYY]
bin/nff giftcards show <number>
bin/nff giftcards issue --amount N --buyer <email> [--buyer-name ..]
                        [--to <email> --to-name .. --message ..]
                        [--on YYYY-MM-DD]
                        [--paid cash|venmo|check|card]
                        [--square-order <id>]
                        [--number YYYY-NNN|YYYY-NNNN]
                        [--sold YYYY-MM-DD] [--no-send] [--dry-run]
bin/nff giftcards redeem <number> --amount N [--note ..]
bin/nff giftcards claim <number> --to <email>
bin/nff giftcards resend <number> [--to <email>]
bin/nff giftcards void <number> --reason ..
bin/nff giftcards print --count N --out <file.pdf> [--dry-run]
bin/nff giftcards activate <number> --amount N
                        --paid cash|venmo|check|card
                        [--buyer <email> --buyer-name ..]
                        [--square-order <id>] [--dry-run]
bin/nff giftcards report [--year YYYY]
bin/nff credit grant <email> --amount N --reason late|mistake|short|thanks
                        | --reason-text ".."
```

`issue` records a sale made by hand or at a market, and `activate` a
blank card sold at one. With `--paid cash`, `venmo` or `check` each
writes the sale to Square as James did by hand for 2026-001
(`bin/giftcard-sale.mjs`): the Square customer (the buyer, or none
for a market sale with no `--buyer`), an order
with one line "Gift card No. <number>" for the amount and no
fulfillment, and the payment that closes it, cash as Square's cash
payment and a check or Venmo as an external one, and records their
ids on the card's `square`. Each call is keyed on the card's number
and its sale, with no date, so a rerun after a failure on any day
finds what the last run made. The key, `gc-<number>-<hash>`
(`squareSaleKey`), fits Square's 45 characters with each call's
suffix on it. With `--square-order <id>`
nothing is written to Square: the order, rung up at the register, is
read and its id recorded, and it is refused, before anything is
written and on a dry run too, when another card of any status holds
it, when it is not paid in full, refunded or cancelled, or when its
total is not the card's amount. The sale is claimed
(`giftcard-sale/<id>`, written only if absent) before the card is
written, so of two commands at once on one sale one makes the card
and the other is refused (#1044). The claim holds the command's key
until the card is done, so the same command run again after a
failure finishes that card. A claim whose card never took the sale
lets go after an hour. `--paid card` needs `--square-order`, and records
`via: "square"`. `--dry-run` on `issue`, `print` and
`activate` says what would happen and changes nothing: no card, no
file, no Square write, no email, no log line. `print` writes its
sheet for its owner alone (mode 0600), never over a file, and makes
no card when the sheet cannot be written. `redeem` takes value off a
card presented in person: the farm rings the same amount in Square
as a discount named for the card. `claim` moves a card to a customer's account for them.

Every command that changes a production record writes a log line:
who, the action, the card's number, the amounts before and after,
addresses masked. `void`, `redeem`, `claim` and `credit grant` ask
for the typed confirmation on production.

## Caps

Set in `data/gift-cards.json`, so a change is a data change.

| Cap | Value |
| --- | --- |
| One card | $1 to $500, whole dollars |
| Preset amounts | $25, $50, $75, $100 |
| Gift card money on one account | $500 (store credit is not counted) |

A card that would take an account past its cap is refused, and the
card keeps its value. Both sit far under FinCEN's $2,000 a day.
There is no cap on what one buyer spends in a day (James,
2026-12-15).

## The law, point by point

| Rule | Where it is met |
| --- | --- |
| No expiry, no wording that suggests one | Gift card entries have no expiry. The receipt, the card and the page say so |
| No fees | None exist in the code |
| A record of each sale: date, value, ID number, state | The card record, and the Square order |
| A numbered receipt over $50 | Every sale gets one |
| Leftover value reissued | It stays on the card or the account. Sales are whole dollars. A deleted account's balance is reissued to the cent, which a partial refund can leave (2026-12-15: this said balances are whole dollars) |
| Promotional credit disclosed in writing when given | Store credit never expires, so there is no expiry to disclose. The grant email states the amount |

## Build order

Four pull requests into `next`. Each has criteria tests first, then
the build, then review by qa and security.

### 1. Two balances on the ledger

1. A ledger entry whose `from.kind` is `"giftcard"` is gift card
   money. Every other entry, one written before this change
   included, is store credit.
2. `grantGiftCard` adds an entry with `expiresAt: null` and the id
   `giftcard/<card>`, refuses an amount that is not a whole number of
   dollars in cents above zero, and adds nothing the second time for
   the same card.
3. A gift card entry is live at any date, a year-end and ten years
   on included.
4. `balanceOf` and `creditBalance` report store credit by default and
   gift card money with `kind: "giftcard"`. Neither includes the
   other.
5. `spendCredit` with a `kind` spends only entries of that kind and
   throws when that kind's balance is short, whatever the other
   holds.
6. `heldBy` and `restoreCredit` with a `kind` read and restore only
   that kind. A restore of gift card money returns to the gift card
   entries the order spent.
7. `voidCredit` voids store credit and leaves every gift card entry
   as it was.
8. `sweepStrandedCredit` returns a day-old hold of either kind whose
   order never appeared.
9. A ledger's move takes entries of both kinds (2026-12-16: this
   named `mergeLedger`, now removed).
10. A customer's email change and the farm's rename move the ledger
    to the new address, with both kinds, and leave none at the old.
11. `/api/me` reports `giftCard` (cents) beside `credit`. A member's
    is on `member` as today's `credit` is. (2026-12-15:
    `creditExpires` is gone.)
12. `bin/nff groups credit <email>` prints each entry's kind and
    both balances.
13. A write to a ledger while it is being moved is never discarded:
    a spend, a restore or a grant that lands on the old address
    between the move's read and its end either shows in the new
    address's ledger afterward or was refused with nothing taken.
14. After a move the old address holds no ledger, and a spend against
    it is refused.
15. A refund made after a customer's email change, after the farm's
    rename and after a customer merge restores to the ledger at the
    customer's current address, in the kind the order spent.
16. A ledger move writes its log line even when a read after the move
    fails, and a rerun of a finished move moves nothing and loses
    nothing.
17. Every ledger function that takes a `kind` throws on a value that
    is neither `"credit"` nor `"giftcard"`.

### 2. Checkout chooses

1. `computeTotals` applies store credit only when `use.credit` is
   true and gift card money only when `use.giftCard` is true. With
   neither, the total is the same as for a customer with no balance.
2. With both, store credit comes off first, then gift card money,
   and each covers the products after discounts, then the delivery
   fee, then the area fee. The total never goes below zero.
   (2026-12-15: store credit covered products only.)
3. `POST /api/orders` refuses `use` without a session with "Sign in
   to use your credit." and applies nothing for a session whose
   request has no `use`. (2026-12-15: "your balance".)
4. A paid order records `totals.credit` and `totals.giftCard`, and
   its payments in the order money, gift card, store credit, each with
   its amount.
5. An order both balances cover in full is paid with no card, and
   the ledger holds exactly what the order's totals say of each kind.
6. A decline, a refusal or a failure that is not retried returns
   both kinds in full. A retry under the same key spends neither
   twice.
7. The Square order carries an order discount named "Store credit"
   for the store credit and one named "Gift card" for the gift card
   money spent on products. Either kind spent on fees lowers the
   delivery charge, then the outside-area charge, by that amount, and
   Square's total equals the money due. (2026-12-15: gift card money
   alone paid fees.)
8. A full refund returns the store credit, then the gift card money,
   then the money payment, each to where it came from. A partial
   refund takes them in that order.
9. The order page shows one checkbox, "Use credit ($95)", checked at
   first (James, 2026-12-16: it was unchecked), for a signed-in
   customer who holds either kind, with both kinds'
   sum and no expiry date. A customer with no credit sees none.
   (2026-12-15: a checkbox for each balance.)
10. Checking the box redraws the cart with one "Credit" row and a
    lower total. Unchecking it restores them. (2026-12-15: a row for
    each balance.)
11. The account page shows one line, "Credit: $95", both kinds
    together, with no expiry date, and none while both are zero.
    (2026-12-15: the gift card balance and the store credit as two
    lines.)
12. One `paidWith`, shared by the order page and the account page,
    names a gift card payment and a store credit payment, and says
    nothing about a card for an order with no card payment (#732,
    Credit and family orders read "paid with Card").
13. The order confirmation shows one "Credit" line for both kinds,
    the farm's order notice lists each kind used, and no email says a
    payment of $0 came through. (2026-12-15: the confirmation listed
    each balance.)
14. A store credit grant sends its account one email that states the
    amount. A grant already told sends none. (2026-12-15: it names no
    expiry.)
15. `bin/nff credit grant` adds a store credit grant, logs it, and
    sends that email.

### 3. Cards

1. `issueCard` gives the year's next number, writes the card and
   its `giftcard-code` record, and returns the plain code once. Two
   cards issued at the same moment get different numbers.
2. A code has 16 characters from the passes' alphabet. The card
   record and every log line hold no plain code.
3. Redeeming a valid code with a session moves the card's whole
   balance to that account's gift card balance, once. The same
   account's second try answers as done and moves nothing.
4. A redeem whose grant fails after the claim is finished by a retry
   and by the jobs, and the balance arrives once.
5. An unknown code, a void card, a pending card, an empty card and a
   card another account claimed all get the same answer and move
   nothing.
6. The sixth wrong code in an hour from one address or one account
   is refused with the limit's message, and a right code is refused
   too until the hour passes.
7. A redeem that would take the account past its cap is refused, and
   the card keeps its balance.
8. The balance endpoint answers a valid code with the number and
   balance, and nothing that names the buyer or recipient.
9. `giftcards redeem` takes an amount off an unclaimed card and
   refuses more than its balance. `claim` moves a card to an account.
   `void` stops a card. `resend` mints a new code, sends it, and the
   old code stops working. Each writes its log line with addresses
   masked.
10. `giftcards issue --number 2026-001 --sold 2026-12-12 --no-send`
    enters a card with that number and date, sends nothing, and the
    next card issued in 2026 is `2026-002`.
11. `giftcards report` lists each card with its sale date, value,
    amount spent, amount claimed and balance, and totals what is
    outstanding.
12. Deleting an account with a gift card balance issues a new card
    for the balance, emails it to the address, and leaves no ledger.
    Deleting one with only store credit leaves no ledger.
13. Retention scrubs a card's buyer and recipient and keeps its
    number, value, sale date and state.
14. The redeem page adds a card for a signed-in customer, and takes
    a signed-out one through sign-in and back with the code kept.
15. The account page's add field adds a card and shows the new
    balance.
16. `lib/giftcards.mjs` is on the record-shape check's list.
17. `giftcards print --count N` makes N blank cards, each with a
    number and a code and no value, and one PDF sheet of them. A
    blank card's code gets the answer an unknown code gets.
18. `giftcards activate <number> --amount N --paid ..` gives a blank
    card its value and sale date and makes it active, once, logs it,
    and refuses an amount outside the card's caps.

### 4. Cards in the cart

1. The order page offers a gift card. Choosing it opens a dialog
   that takes a whole-dollar amount within the caps, by preset or
   typed, and how the card travels: by email (a name, an email
   address, an optional message of 300 characters or fewer, a send
   day from today to one year out) or printed (a name, an optional
   message). The send day starts as today, and a card set up without
   touching it is sent when the order is paid.
2. Each card set up is its own cart line, showing its amount and
   who it is for, and can be edited and removed. The line reads "Gift
   card, to Robin Example", with no email address and no delivery
   method (James, 2026-12-16: this said "where it goes"). In the
   dialog a refused field takes the focus, is outlined and scrolled
   into view, with the reason under it, and the labels read "Delivery
   method", "Recipient name" and "Recipient email address".
3. A card line adds its amount to the total and to nothing else: no
   discount, tier, member price, perk or code applies to it, it does
   not count toward the delivery minimum or free delivery, and it
   holds no stock.
4. Store credit and gift card money never pay for a card line.
5. An order holding only emailed cards asks for no pickup or
   delivery, is recorded with `fulfilment.method: "email"`, and
   closes itself once its cards are sent.
6. An order with a printed card needs a pickup or delivery, and its
   delivery minimum is met by products alone.
7. A paid order issues one card for each card line, with its number,
   receipt number, value, date, state and the order's id, and Square's
   order holds one untaxed line for each, named for its number and
   outside every discount.
8. A declined payment issues no card. A retry under the same key
   issues each card once.
9. The buyer's confirmation lists each card by number and attaches a
   numbered receipt PDF for each, naming the receipt number, card
   number, value, date and state of sale, and the no-expiry line.
10. An emailed card reaches its recipient once, with a working code:
    at once when its send day is today, otherwise on its day and not
    before.
11. A printed card's PDF goes to the farm with the order notice, and
    the packing slip lists the card by number.
12. Refunding an order voids each of its cards that is unspent and
    not added to an account, and refunds its amount. A card added or
    spent stays good and is left out of the refund.
13. Change items leaves a paid order's card lines as they were.
14. No page, email or PDF gives a gift card an expiry date or a fee.
15. A buyer can send a gift card anonymously. The dialog has a choice
    to send it anonymously. With it chosen, the recipient's email and
    the printed card name the giver as "an anonymous gifter", and
    neither they nor the card's record hold the buyer's name, email
    address or any other detail of the buyer. A message stays
    optional, as for any card, and an anonymous card with a message
    carries it. A card with no message, anonymous or not, says in its
    place that they have received a North Foster Farm gift card and
    how to redeem it. The buyer's own receipt and order are unchanged,
    and the farm can still trace the card to its order. (Added
    2026-12-15, James's ruling; corrected the same day: anonymous
    changes only who the card is from.)

Added 2026-12-15, from the reviews of the pull request that built the
above:

- To 2: a long card line wraps and never cuts off its send day or
  "from an anonymous gifter", and focus stays on a sensible control
  after Edit and after Remove.

16. The farm's email cannot be made to carry someone else's scam. A
    message, a recipient's name, or the buyer's checkout name when it
    is the giver cannot hold a link or an email address, and no name
    can contain the farm's name: the order is refused, 422
    `errors.giftCard`, naming the field. The recipient's email sets
    the message apart as the giver's own words and carries a fixed
    line from the farm that a gift card never needs activating and
    never expires. At most 5 cards go to one email address in any 24
    hours, across all buyers and orders, refused before any payment.
    Cards the farm issues from the CLI are not counted.
17. A refund never returns the value of a card that still works.
    Whatever the path, money returned never exceeds what was paid less
    the value of the order's cards that are not void. A full refund
    or cancel voids each unused card first and returns its value. A
    used card keeps its value back, and the result says which cards
    kept how much. A refund with an amount that would reach into an
    unvoided card's value is refused, naming the card and the command
    that voids it. A card added to an account can never be voided,
    and that check and the void are one conditional write. (The
    farm's own `giftcards void` of such a card, with nothing left on
    it, still stands, as step 3's criterion 25 holds. Only a refund's
    void is refused.) A refund made in Square's dashboard that reaches into an unvoided
    card's value voids the unused cards and the farm's notice names
    them, and when a card was already used the farm is alerted with
    the card number and the amount to recover.
18. A card line is a card and nothing else, and its fields are plain.
    A line with both `sku` and `giftCard` is refused. `amount` is a
    whole number from 1 to 500 as a number or a string of digits.
    Names are single-line. A message may hold line breaks, and the
    farm's notice shows it so that no line of it can pass for the
    farm's own.
19. What the customer and the farm are told about an order with cards
    is right: a change email never lists a kept card as removed, a
    send day in another year is written with its year, the account
    page shows a card line with no "order again" link and no return
    checkbox, the cart shows a "Gift cards" row when it holds a card,
    and a failed farm notice carrying a printed card's PDF alerts the
    farm with the order, the card number and the command that resends
    it.
20. Every refusal about a card reaches the customer, on the field it
    is about: the page shows `errors.giftCard`, the dialog refuses a
    21st card itself, a saved cart whose send day has passed says so
    and offers the fix, the dialog's error is tied to its field, and
    each card line's Edit and Remove buttons say which card.
21. An edit never moves money and then fails. An edit that would
    leave an order holding gift cards with no product is refused
    before any money moves, in the same way and words as an edit that
    removes every line of an ordinary order, and the order, its cards
    and its payments are unchanged.

Added 2026-12-15, from the second look of both reviews. Criterion 16's
limit moved to criterion 26, its words gone, and criterion 18 gained
that the refusal of a 21st card carries only its own error.

22. Typed text is judged in its plain form: NFKC, invisible format
    characters removed, and that form is judged, stored, shown and
    emailed. Refused: a link (only `http:`, `https:`, `www.` at a
    word's start, or a word, a dot in any spelling and a listed
    ending, with a sentence joined without its space let through, or
    four numbers joined by dots), an email address, a phone number (7
    or more digits in one run of digits, spaces, dashes, dots and
    parentheses), and any control or line-separating character (a
    message alone may hold line feeds).
23. A name cannot pose as the farm. Mixed-script words and look-alike
    spellings of the farm's name are refused in a name. A message may
    name the farm. "The North Fosters" passes. The initials "NFF" are
    not checked.
24. One card, one line, in the farm's notice, at the door and in the
    template.
25. A refund noted from PayPal follows the cards as one from Square
    does.
26. The limit moves from checkout to the send. Checkout never refuses
    for it and answers the same for any address. The count and the
    send are one step. A card over the limit is held: active, no
    email, one `giftcard.held` alert per inbox per day with numbered
    steps and the command `bin/nff giftcards send <number>`, which
    sends without counting. One inbox folds case, plus-tags, and
    Gmail's dots and two domains. The `giftcard-sent/` records hold no
    address and the jobs run removes each 48 hours after its last
    send.
27. Typed text never becomes a link in the email: each dot, "@", ":"
    and "/" from typed text wrapped in its own element in the HTML
    part, followed by a zero-width space in the text part.
28. An account with a card order can read its orders, and a fulfilled
    order of cards alone offers no reorder.
29. Every stated refund is the refund that comes: each template
    naming a refund amount uses what `admin.refundPreview` gives.
30. A card voided by a refund made elsewhere leaves nobody short
    without the farm knowing: the farm's notice says what the refund
    did not return and gives the command that issues a replacement
    for it. The notice goes out for a partial refund too.
31. Every held card can be found and sent. A held card stays marked
    held until sent. `bin/nff giftcards list --held` lists every one
    (number, amount, send day, how long held, no code, the address
    masked), and `list` and `show` say "held". The `giftcard.held`
    alert's steps run that list and send each card it shows. While
    any card has been held longer than 24 hours the jobs raise the
    alert again, once a day, with the count. `giftcards send` clears
    the mark, is refused for a card already sent, and leaves the
    order as a sent card's order would be.
32. Nobody is told a held card went today. The buyer's confirmation
    email and page say the farm will send it after a quick check, and
    the farm's notice for the order says which cards are held. A card
    that is not held reads as before.
33. The phone and link rules, narrowed again, as "Plain words" gives
    them.
34. A name cannot pose as the farm, however it is lettered. The
    farm-name refusal and the mixed-alphabet refusal are two
    different messages.
35. The account's view of a card order says what was bought: each
    card line shows whom it is to and its send day, or that it was
    sent and when (`giftCard.sentAt`, read from the card), never its
    code. For an order of cards alone the problem form does not ask
    "which items".
36. The account page tells the truth about a held card: its line is
    marked `held: true`, as the paid answer marks it, and reads in
    the confirmation's words, "to Robin Example (robin@example.com),
    which we'll send by email after a quick check", never a send day
    or its code. Once sent, it reads as any sent card. (#1066)
37. A list of separate numbers is not a phone number: only digit
    groups with a phone's shape are refused, as "Plain words" gives
    them. (#1066)

## Names the code uses

| Thing | Name |
| --- | --- |
| Ledger kinds | `"credit"` (the default) and `"giftcard"` |
| Gift card grant | `grantGiftCard(stores, email, { amount, card, now, reissued })`, entry `giftcard/<card number>`. `from.card` is the number, never the code |
| Totals | `computeTotals({ ..., credit, giftCard, use })`, result `credit`, `creditFee`, `giftCard`, `giftCardFee`, `total` |
| Order request | `use: { credit, giftCard }`, both set by the page's one box |
| Refusal with no session | 422, `errors.payment`: "Sign in to use your credit." (2026-12-15: "your balance") |
| A balance changed since the page loaded | 422, `errors.total`: "Your credit changed since this page loaded. Check the new total, then place your order again." (2026-12-15: it named the kind) |
| The account's credit | `/api/me` `creditTotal`, beside each kind's `credit` and `giftCard` (added 2026-12-15) |
| Payments on the record | `{ via: "giftcard" }`, `{ via: "credit" }` |
| A covered order's `payment.via` | `"giftcard"` if gift card money paid any part, else `"credit"` |
| The order answer's `payment` | The money payment when there is one |
| Paid with | `paidWith` in `assets/scripts/order/lib/paid-with.mjs`: "Credit" for both kinds (2026-12-15: "Gift card", "Store credit") |
| Customer words | `assets/scripts/order/lib/balance-words.mjs`: `useCreditLabel`, `creditHead`, `balanceNote`, `deletionCredit` |
| Gift card money on fees | `totals.giftCardFee`, only when above zero |
| Store credit on fees | `totals.creditFee`, only when above zero (added 2026-12-15) |
| A card in the cart | a line `{ giftCard: { amount, by, to, email, message, on } }`, with `anonymous: true` beside them for a card sent anonymously, which changes only who it is from; amount in dollars as posted, cents as stored; `fulfilment.method: "email"` for an order of emailed cards only |
| A card line as stored | `{ giftCard, card, name: "Gift card No. <number>", label, qty: 1, unitPrice, lineTotal }`; `line.card` is the number; the order's `totals.subtotal` is products only and `totals.giftCards` the cards, in cents (2026-12-15) |
| A change refused for its cards | 422, `errors.giftCard`: "Gift cards on an order can't be changed. Call or email us for help with one." The change sends the card lines back as stored |
| The giver | `giverOf(card)` in `lib/giftcard-mail.mjs`: the buyer's full name, or "an anonymous gifter" (`ANONYMOUS`) |
| Cart cards | `netlify/functions/lib/giftcard-cart.mjs`: `numberCards`, `issueOrderCards`, `sendOrderCards`, `sendDueCards(stores, { now, mail })` (also exported from `giftcards.mjs`), `closeWhenSent`, `cardsKept(stores, order, { voiding, voidCard, now, by, dry })` -> `{ kept, held }`, `centsIn`; log events `giftcard.issue`, `giftcard.sent`, `giftcard.code`, `giftcard.refund_kept`, `order.fulfilled` |
| Grant email | `creditGranted`, sent by `tellGrants` in `lib/credit-notice.mjs`, entry marked `toldAt` |
| Farm grant | `from: { kind: "farm", reason }`, log event `credit.grant` |
| Cards | `netlify/functions/lib/giftcards.mjs`: `issueCard`, `getCard`, `cardBalance`, `findByCode`, `redeemCard`, `finishClaims`, `spendCard`, `claimCard`, `voidCard`, `reissueCode`, `reportCards`, `scrubCards`, `printCards(stores, { count, now })` -> `{ cards, codes }`, `activateCard(stores, number, { amount, paid, now })` |
| Redeem answers | `added`, `already`, `invalid`, `over_cap`, `moving`, `closing` |
| Ledger states | `movingTo`, `closing`, `reissued`, `codeSeed`; `closeLedger`, `reopenLedger`, `seedLedger`, `dropClosing`, `markReissued`, `followLedger`, `markClosed`, `dropClosedMarks`; errors `LedgerMoving`, `LedgerClosing`, `OverCap` |
| Endpoints | `netlify/functions/gift-cards.mjs`: `POST /api/gift-cards/redeem` (401 with no session), `POST /api/gift-cards/balance`, 422 `errors.code` for a bad code, 429 at the limit |
| CLI | `bin/giftcards.mjs`, log events `giftcard.issue`, `.redeem`, `.claim`, `.resend`, `.void`, `.activate`, `.print`; a customer's own add logs `giftcard.add`; a claim let go logs `giftcard.released`, a deletion's cards `giftcard.reissue` |
| Emails | `giftCard`, `giftCardAdded`, `giftCardReissued` (A3), `giftCardBalance` (A4), `giftCardKept` (A4 dropped). The sale rides on the order's own confirmation and farm notice |
| Caps | `data/gift-cards.json`: `min`, `max`, `presets`, `accountMax`, in dollars |
| Page hooks | `[data-use-credit]`, `[data-cart-credit]`, `[data-credit-balance]`, `[data-gift-card-balance]` (a card's own balance, on the redeem page), `[data-gift-code]`, `[data-gift-add]`, `[data-gift-result]`, `[data-gift-card-number]`, `[data-gift-cards]`, `#delete-credit` (2026-12-15: `[data-use-gift-card]` and `[data-cart-gift-card]` went with the second box and row). The cart's cards (2026-12-15): `[data-buy-gift-card]`, `[data-gift-dialog]`, `[data-gift-amount]`, `[data-gift-preset]`, `[data-gift-by]`, `[data-gift-anonymous]`, `[data-gift-to]`, `[data-gift-email]`, `[data-gift-message]`, `[data-gift-on]`, `[data-gift-save]`, `[data-gift-error]`, `[data-cart-gift-line]`, `[data-gift-edit]`, `[data-gift-remove]` (each with an `aria-label` naming the card), `[data-gift-stale]`, `[data-no-pickup]`, `[data-total-row="gift-cards"]`, `[data-total-row="subtotal"]`, `#err-gift-card` (`data-error-for="giftCard"`), `#gift-error` |
| Plain words | `assets/scripts/order/lib/gift-plain.mjs`: `plainText`, `plainMessage`, `linked`, `multiline`, `farmNamed`, `mixedName`, `recipientError`, `giverError`, `MESSAGE_LINKED`, `MESSAGE_BROKEN`; `readGiftLine` answers `{ error, field }`; `typed`, `unmarked` and `subjectOf` in `lib/typed-text.mjs`, for every email carrying a buyer's typed text (2026-12-16); the farm notice's `typedFlat` in `lib/templates.mjs` (2026-12-15) |
| Cards to one inbox | `netlify/functions/lib/giftcard-limit.mjs`: `inboxOf`, `sentKey`, `takeSend(stores, email, { card, now })` -> `{ sent, first }`, `forgetSent` (the jobs' `giftcardCounts` step), `PER_ADDRESS` (5), record `giftcard-sent/<hash of the inbox>` `{ sends: [{ card, at }], heldOn }`; `lib/giftcard-held.mjs` `markHeld`, `listHeld`, `tellHeld` (steps of `giftcard-send`, lib/giftcard-send.mjs), `heldCards`, `alertHeld` (the jobs' `giftcardsHeld` step), records `giftcard-held/<number>` `{ at }` and `giftcard-alerted/held` `{ at }`; `countOrderCards` and `heldOf` in `lib/giftcard-cart.mjs`; a held card's `held: { at }`; `bin/nff giftcards list --held`; `sendHeld` in `lib/giftcard-cart.mjs` and `bin/nff giftcards send <number>`; log events `giftcard.sent_count`, `giftcard.count_full`, `giftcard.held`, `giftcard.send`, `giftcard.sent_forgotten`, `giftcard.held_alerted`, `giftcard.held_cleared`; alert `giftcard.held` (2026-12-15) |
| Refund previews | `admin.refundPreview(stores, id, { amount })` -> `{ cents, left, kept, held }`; `refundOrder` and `cancelOrder` answer an order holding cards with `kept: [{ card, cents }]` beside it (2026-12-15) |
| Refunds made in Square or PayPal | `netlify/functions/lib/giftcard-refunded.mjs`: `cardsRefunded` -> `{ voided: [{ card, cents, short, to }], owed }`, `noteVoided`, from both webhooks; email `farmCardsVoided`; alerts `giftcard.refund_used`, `giftcard.notice_failed`; `missedDelivery` and `movedDelivery` take `cents`, the preview's (2026-12-15) |
| The farm's line | `NEVER_ACTIVATED` in `lib/giftcard-mail.mjs`: "North Foster Farm gift cards never need activating and never expire." Draft |
| Test seeding | `giftCardGrant { email, amount, card }`, `giftCardIssue { amount }`, `giftCardDelete { number }` |

The card's own record is what makes a grant happen once: the ledger
alone would let one card reach two accounts. A card reissued when an
account is deleted stores no address. Scrubbing follows
`SCRUB_AFTER_YEARS` in `lib/forget.mjs`.

## Rolling back

Code from before step 1 reads a gift card entry as expired, and its
spend sort throws on the entry's missing expiry, which breaks farm
credit at checkout for that account. Once any card has been added to
an account, a rollback past step 1 needs maintenance mode until the
site rolls forward again. Older code also reads a store credit grant
made from 2026-12-15 on (`expiresAt: null`) as expired.
`docs/rollback.md` says so.

## Decided

James, 2026-12-15, in chat and on this document's pull request:

- A gift card is bought in the cart, with a dialog to set it up, and
  travels by email or printed with the order.
- Using a card needs an account.
- Gift card money can pay the delivery fee, and so can store credit
  (later the same day: store credit could not).
- Refund order: store credit, then gift card money, then money.
- Caps: a card is any whole dollar from $1 to $500, an account's
  gift card balance tops out at $500, and there is none per buyer
  per day.
- The send day always starts as today, so buying a card needs no
  date chosen.
- At a market the farm hands out pre-printed cards and activates
  them afterward.
- A lost card that was never added to an account is replaced with a
  new code.
- The promotional balance is called store credit in the ledger, the
  farm's commands and Square (later the same day: on the site and in
  email too).
- Store credit never expires, like gift card money (later the same
  day).
- The customer sees one balance, called credit, the two kinds added
  together, with one choice at checkout. The back end keeps the two
  kinds apart (later the same day).
- Gift cards ship with the release now waiting.

Open, for the accountant: whether a card's sale belongs on the books
as a sale, with its value taken off at redemption as built, or as a
liability. The site's records support either.

## Not in this build

Cards mailed by a print service, a farm page for the stall, and
cash-outs. The reminder before store credit expires went with the
expiry.
