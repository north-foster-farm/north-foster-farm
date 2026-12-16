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
| In Square | A payment of the "other gift card" kind (step 5, 2026-12-15: an order discount "Gift card", and lower fee charges) | Order discount "Store credit", and lower fee charges (2026-12-15: the discount alone) |

The order page names the sum "balance" since James approved its
mock-up (step 5). Which word the customer reads everywhere else is
open choice A there.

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

**Numbers** continue the certificates issued by hand: `YEAR-NNN`,
counted from 001 each year. `2026-001` is the certificate of
2026-12-12, which the farm enters with `giftcards issue --number`.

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
- by email: the recipient's name and email address, an optional
  message, and the day to send it. The day starts as today, so a
  buyer who leaves it alone never touches a date picker and the card
  goes out as soon as the order is paid
- printed: the name to write on it and an optional message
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
never expire." In it, each ".", "@", ":" and "/" of typed text is
wrapped in an element of its own in the HTML and followed by a
zero-width space in the text, so no mail app makes a link of it. The
farm's notice quotes each card's message the same way, and keeps each
card's typed words on its own lines. A card line is a card and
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
section gives way to one line, "Your gift card goes by email, so
there's nothing to pick up." ("Your gift cards go by email, ..." for
more than one; 2026-12-15: the tests' wording, which replaced "Nothing
to pick up. Your gift card goes by email."), the order is recorded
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
tier, a code, store credit) as line-item discounts split across the
product lines, which sum to the discount checkout works out
(`lib/square-card-lines.mjs`, 2026-12-15). A product-only order
keeps its order-scope discounts. (Step 5, 2026-12-15: gift card money
was among those discounts.) The line is Square's plain `ITEM` kind,
so Square counts the sale as a sale that day. Step 5 says what that
does to the farm's reports.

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
the browser's session storage, never in the link.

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

Nothing applies by itself. Inside the payment box, above the Square
and PayPal buttons, a signed-in customer with a balance sees one
switch, "Use my $23 balance", off at first, and a customer with none
sees nothing. On, the cart shows a "Credit" row and a "Gift card"
row above the total, each only when that kind pays something, and
the request carries `use: { credit: true, giftCard: true }`. Off,
both are false. Step 5 gives the switch. (Step 5, 2026-12-15: one
checkbox in the Place your order pane, "Use credit ($95)", and one
cart row "Credit" for both kinds. Before that, a box and a row for
each balance.)
The server reads each flag as it did.

Store credit comes off first, oldest grant first, then gift card
money. Both cover the same things: the products after discounts,
then the delivery fee, then the outside-area fee, so store credit
pays a fee when it is more than the products. Neither pays for a
gift card in the cart. (2026-12-15: store credit covered the
products alone.)

On the order record, `totals.credit` and `totals.giftCard` hold what
each kind paid, and `totals.creditFee` the part of the store credit
that went to fees, only when above zero (`creditFee` added
2026-12-15). `payments` lists them after the money payment: money,
then `{ via: "giftcard", squarePaymentId }`, then `{ via: "credit" }`.
(Step 5, 2026-12-15: `totals.giftCardFee` held the part of the gift
card money that went to fees, and the gift card payment had no Square
id.) An order the balance covers in full takes no card. The
customer's confirmation and the account's order view show one row
with the sum of both kinds. The farm's notice names each.

Store credit is a discount and gift card money is a payment (James,
2026-12-15, option B). Square gets the store credit's share of the
products as an order discount, "Store credit". Square applies no
discount to a service charge, so store credit spent on fees lowers the
charges Square is sent: the "Delivery fee" charge first, then the
"Outside-area fee" charge, and a charge brought to zero is left off
the order. A note on the order says what store credit paid of the
fees. Gift card money is one payment on the Square order, of Square's
"other gift card" kind, for all it paid, products and fees alike, so
it lowers no charge. Square's total is then the money due plus the
gift card money, and its payments add up to it. Step 5 gives every
mix. (Step 5, 2026-12-15: gift card money was a second discount,
"Gift card", and lowered the fee charges as store credit does, so
Square's total was the money due and the sale's value was taken off
at redemption.) The site's own records hold the full picture:
`giftcards report` lists every sale, every dollar redeemed and what
is still owed.

## Refunds, changes and cancellations

A refund walks an order's payments newest first, as it does today:
store credit goes back first, then gift card money, then the card or
Venmo payment. Each goes back to the ledger entries it came from,
each kind to its own, the part that paid fees included. Gift card
money that went back to the ledger is also refunded on Square, out
of the order's gift card payment, for the same amount, so Square's
books agree. Square moves no money for it. An order recorded before
step 5 has no Square gift card payment, and its gift card money goes
back to the ledger alone. (Step 5, 2026-12-15: no refund of a balance
asked anything of Square.) Step 5 says what the farm sees and what a
refund made in Square's dashboard does. The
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
  and still reaches its recipient on its day. One on its way to the
  deleted customer still goes out on its day, and is scrubbed once it
  has (`scrubOnSend`). A card with no address to send to is never
  marked sent: the jobs log `giftcard.send_failed` and keep it owed.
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
and credit." The farm's order notice lists "Store credit −$10" among
the discounts and the gift card money among the payments, "$25 from
a gift card", and says "from store credit" and "from a gift card".
(Step 5, 2026-12-15: the notice listed "Gift card −$25" as a
discount. Step 5's "Words for James" gives the customer's rows.) The
account page's head shows one line, "Credit: $95", and none while both kinds are zero. An order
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
                        [--square-order <id>] [--number YYYY-NNN]
                        [--sold YYYY-MM-DD] [--no-send] [--dry-run]
bin/nff giftcards redeem <number> --amount N [--square-order <id>]
                        [--note ..]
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
card presented in person: the farm rings the sale with its usual
discounts and takes the card in Square as an "Other gift card"
payment for the same amount. With `--square-order` it first checks
that sale, as step 5's "The register" says. (Step 5, 2026-12-15: the
farm rang the amount as a discount named for the card.) `claim`
moves a card to a customer's account for them.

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

Steps 1 to 4 were four pull requests into `next`, all landed. Step 5
is four more. Each has criteria tests first, then the build, then
review by qa and security. (2026-12-15: this said four pull
requests, before step 5.)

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
9. `mergeLedger` moves entries of both kinds.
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
   alone paid fees. Step 5's 5.1 replaces this criterion for gift
   card money, which becomes a payment.)
8. A full refund returns the store credit, then the gift card money,
   then the money payment, each to where it came from. A partial
   refund takes them in that order.
9. The order page shows one checkbox, "Use credit ($95)", unchecked,
   for a signed-in customer who holds either kind, with both kinds'
   sum and no expiry date. A customer with no credit sees none.
   (2026-12-15: a checkbox for each balance.)
10. Checking the box redraws the cart with one "Credit" row and a
    lower total. Unchecking it restores them. (2026-12-15: a row for
    each balance. Step 5's 5.3 replaces 9 and 10 with the switch.)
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
   where it goes, and can be edited and removed.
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

### 5. Gift card money is a payment

James, 2026-12-15, option B: "Gift card money becomes a payment, and
store credit stays a discount in Square." To the farm, list price is
the expected value, so a discount reads as money given away. A gift
card is a currency that only works at the farm: selling one converts
dollars into it, and spending one is paying in it. And "using a gift
card must never cost a customer another discount."

What a customer pays does not change. The spend order stays: store
credit first, then gift card money, each over the products after
discounts, then the delivery fee, then the outside-area fee. Only
what Square and the farm are told changes.

#### The record

- **Store credit** stays the "Store credit" order discount on the
  products, and on the fees it lowers the charges, as built ("Store
  credit on fees" below). A buying group host's or member's reward is
  store credit, never a gift card, so in Square it stays a discount
  (James, 2026-12-15, about 22:20 ET).
- **Gift card money** is one payment on the Square order:
  `source_id: "EXTERNAL"`, `external_details: { type:
  "OTHER_GIFT_CARD", source: "North Foster Farm gift card" }`, for
  `totals.giftCard`, products and fees alike. It makes no "Gift card"
  discount and lowers no fee charge. `totals.giftCardFee` is no
  longer written.
- **Square's total** is `totals.total` plus `totals.giftCard`, and
  the Square order's payments add up to it. `totals.total` stays the
  money due, as every reader of it takes it now.
- **The order's `payments`** keep their order: the money payment,
  then `{ via: "giftcard", method: "giftcard", amount,
  squarePaymentId }`, then `{ via: "credit", method: "credit",
  amount }`. The money payment and its `via` (`square` or `venmo`)
  are as today. An order the balance covers in full is recorded
  `via: "giftcard"` when gift card money paid any of it, else
  `via: "credit"`, as today.

Readers that change: `buildOrder`, `feeCharges` and `feeNotes`
(`lib/square-shapes.mjs`), `balancesUsed` and `balanceFields`
(`giftCardFee` goes), `createPayment`, `payZeroOrder` (it becomes
`payOrder` with a list of ids), `findPaid`, `recordFound`,
`payWithSquare`, `payWithCredit`, `recordOnSquare` and `syncSquare`
(`lib/checkout.mjs`), `refundPayments` (`lib/admin.mjs`),
`applyRefundEvent` (`lib/payments.mjs`), the farm's totals block and
payment phrase (`lib/templates.mjs`), and the fake
(`lib/fake-square.mjs`). The packing slip, the account page,
`paidWith`, `refundPlan`, `wentBack` and every edit read the payments
list as they do now and change only in their words (open choice A).

#### Checkout, every mix

Square takes more than one payment on an order only when each is
created with `autocomplete: false` and `PayOrder` completes them
together. A payment with `autocomplete: true` must equal the order's
total: the sandbox refused a part payment with `ORDER_TOTAL_MISMATCH`
and voided it (`payment-under-total`, recorded 2026-12-15). The site
has never put two payments on one Square order.

Each attempt's keys come from `attemptKey` (32 characters), as now:
`<k>-order` for CreateOrder, `<k>-payment` for the money payment,
`<k>-giftcard` for the gift card payment (new, 41 characters), and
`<k>-pay` for PayOrder, which `payZeroOrder` already uses. An order
is paid either at zero or in parts, never both, so the two uses of
`-pay` never meet.

The ledger holds come off before any money moves, and the order
record is written once the money is in, both as today. What runs in
between, for each mix:

1. **Store credit alone, covering the order.** As today: CreateOrder,
   PayOrder with no payment ids, the record `via: "credit"`.
2. **Gift card money covering what store credit leaves,** on a pickup
   or a delivery with fees: CreateOrder, one gift card payment for
   the Square order's whole total with `autocomplete: true`, the
   record. A failure Square may retry keeps the holds and answers
   503, as today. Any other cancels the Square order and gives the
   holds back.
3. **Gift card money and a card or a wallet** (Apple Pay, Google
   Pay): CreateOrder, the card payment with `autocomplete: false` and
   `delay_duration: "PT1H"`, the gift card payment with
   `autocomplete: false`, PayOrder with both ids, the record. A
   declined card is handled as today: the Square order is cancelled,
   the holds go back, and no gift card payment was made. After
   PayOrder the site reads the card payment again (GetPayment) for
   its receipt link: an approval never has one, and PayOrder answers
   with the order, not its payments (recording 6). (2026-12-15: this
   read the link after PayOrder only when the approval had none.)
4. **Gift card money and Venmo.** PayPal captures first, after the
   holds, as today. Then `recordOnSquare` makes the Square order, the
   Venmo payment (`SOCIAL`) and the gift card payment, each with
   `autocomplete: false`, and PayOrder. The money is in at PayPal, so
   a Square failure still records the order with `square: null`,
   alerts the farm as today, and leaves the jobs' `syncSquare` to
   make all of it again under the same keys. A held external payment
   carries no `delay_action`, so Square never voids one, and a late
   `syncSquare` finds its held payments still there (recordings 3 and
   12).
5. **Gift card money and Cash App Pay.** As a card, if Square takes a
   Cash App Pay payment with `autocomplete: false`, which is
   unverified. Until a staging check says so, the order page offers no
   Cash App Pay while the switch is on and gift card money leaves
   money due.

Store credit adds its discount to any of these and lowers the fee
charges by its share of the fees. Gift card money pays whatever store
credit leaves, fees included, inside its one payment.

**When the second payment fails after the first is in.** On the card
path the first is an approval, not a charge. A gift card payment
cannot be declined, so it, or PayOrder, fails only when Square can't
be reached or answers wrong. The request retries until its deadline,
as now. Then it cancels what it made: the gift card payment by its
key (`CancelPaymentByIdempotencyKey`, since its answer may be lost),
the card payment (`CancelPayment`), then the fulfillment and the
Square order, as `cancelOrder` does now. Cancelling by key answers 200
with an empty body, so the site confirms it by reading the order: a
cancelled gift card payment leaves the order's tenders, and a
cancelled card stays among them with `card_details.status:
"VOIDED"` (recording 9). Only once the order shows both does it give
the holds back and answer 503, so the page's retry starts afresh.
(2026-12-15: this took Square's answers to the cancels as the
confirmation.) When Square cannot confirm, the holds stay, the answer
is 503, and the next attempt finishes the earlier one: `findPaid`
finds its Square order, the approved card payment is never charged
again, the attempt makes any missing gift card payment under its own
keys, and PayOrder completes both. Square itself voids a card
approval no PayOrder reached after an hour (`delay_action:
"CANCEL"`, `delayed_until` an hour on, recording 2). It never voids a
held gift card payment, which has no delay at all (recording 3), so
the checkout's abandon, a day on, must cancel by key every approval
still standing, the gift card's above all, before it gives the holds
back. (2026-12-15: this said Square voided any approval after the
hour.) On the Venmo path the money is in at PayPal and nothing is
undone: Square's copy is the farm's books, finished by `syncSquare`.

**`findPaid`** reads every tender on an order with the attempt's
`reference_id`, then each tender's payment (GetPayment, as it does
now for the first), and sorts them by the payment, never the tender.
The tender cannot tell them apart: a gift card payment and Venmo's
are both `type: "OTHER"`, Venmo's with `other_details.source:
"Venmo"` and the gift card's with no `other_details` at all
(recordings 6 and 12). The payment's `source_type` and
`external_details.type` (`SOCIAL` or `OTHER_GIFT_CARD`) sort money
from gift card money. An unfinished attempt shows its approvals as
tenders already, the card's with `card_details.status:
"AUTHORIZED"`, while `net_amount_due_money` still holds the whole
total and the payments read `APPROVED` (recording 4). After PayOrder
the same order has `net_amount_due_money` 0, the card `CAPTURED` and
the payments `COMPLETED`, and its state stays `OPEN` for its
fulfillment (recordings 5 and 6). So a found payment that is
`APPROVED` on an order still owing is unfinished, never paid: today
`findPaid` takes `APPROVED` as paid, which under step 5 would record
an order whose gift card payment was never completed. (2026-12-15:
this sorted by tender and took any completed or approved payment as
found.) A later attempt records the order when the money matches
`totals.total` and the gift card money `totals.giftCard`, running
PayOrder first on payments still approved. SearchOrders lists a
split order with both tenders (recording 7). A Venmo payment found
by a card attempt is refused as
unreconciled, as today. Today `findPaid` reads only an order's first
payment, so it misses an order whose first payment was voided and a
later one completed, and under step 5 it would read the gift card
payment as Venmo.

**On the resumable jobs base.** Checkout stays a job without steps
(`docs/resumable-jobs.md`, "Checkout"): the claim lets one attempt at
a time touch the submission, and the two payments are calls inside
that attempt, not steps, since every attempt brings its own token and
keys. Two things are added. The attempt saves its number
(`state.split: { attempt }`) with `saveJob` before its card payment,
so a later attempt and the abandon know whose keys to finish or
cancel. The abandon cancels by key the approvals of the attempt it
names before it gives the holds back. Phase 5 (checkout on the base)
lands first, and 5.1 builds on it.

#### The discount is untouched

"Using a gift card or credit never changes which discount an order
gets, or its amount." Every threshold is computed before either kind
of balance, in `computeTotals`, and step 5 changes none of them:

- the bulk tier, on the products' list price total
- the group discount and a code, on the same total
- the member price and Friends and family, per item
- family, the whole of the products
- free delivery, the products' list price total against
  `feeWaivedAt`
- a pass or a perk that waives the fee, which reads no balance
- the delivery minimum, the products less the winning discount

Both kinds come off after the winning discount, so a customer pays
what they pay today in every case. On the site no case was found
where today's math costs a customer a discount. At the register one
may: a card rung as a discount sits among the sale's discounts, so
whether it shrinks another or keeps one from applying depends on how
the farm rings the sale, which nobody has checked. Taking the card as
a payment ends the question.

#### Store credit on fees

It stays. Store credit is money the farm gives, so a discount is the
true record of it, and Square applies no discount to a fee. Store
credit spent on fees keeps lowering the fee charges, with the note
saying how much, and the customer pays the same.

#### Refunds, edits and cancellations

A refund still walks the payments newest first: store credit, then
gift card money, then money (James's standing rule). For each part,
`refundPayments` in `lib/admin.mjs` does this:

- **Store credit** goes back on the ledger, as now. Square is asked
  nothing, since it was a discount.
- **Gift card money** goes back on the ledger first, as now, with the
  refund's key as its `refundId`. Then `RefundPayment` on the order's
  gift card payment for the same amount, under the same key. Square
  refunds an external payment through the API and moves no money:
  the gift card payment's own refunds, $3 and then $5 of $8, each
  answered `PENDING`, then `COMPLETED` with `destination_type:
  "EXTERNAL"`, the payment then reads `refunded_money` $8, and a
  refund past what is left is refused with `REFUND_AMOUNT_INVALID`
  (recording 13, which confirms what `refund-create-full-external`
  showed for a Venmo payment). The refund entry keeps
  `via: "giftcard"` and gains Square's refund id. A gift card payment
  with no Square id, from before step 5, is refunded on the ledger
  alone.
- **Money** goes back as now.

When Square's copy fails, the ledger already holds the money and the
refund is recorded with no Square id. The farm is alerted
(`square.refund_copy_failed`) with the order and the command,
`bin/nff orders refund <id>`, which run again under the same key
finds the ledger's lines and makes only Square's refund. On the
resumable jobs base (phase 7), a gift card item takes a third step
after `return-<i>`: `copy-<i>`, an outside step under the same key.
`docs/resumable-jobs.md`, "Refunds", needs that line before phase 7
is built.

A lowered order returns money by the same rule. A raised order is
paid in money on a change order, as now. A cancel is a full refund.

Until per-item refunds ship next release (#1069, Per-item refund
requests, with a refund window), a new refund asked for while an
earlier refund of the same order is unfinished is refused with an
error, and nothing changes. The farm handles it by hand. Finishing
the same refund, `bin/nff orders refund <id>` with no amount, is not
a new one (James, 2026-12-15, about 22:20 ET). Nothing here designs
per-item requests.

**Refunds made in Square's dashboard.** The farm refunds through both
the site's command and Square's dashboard, likely until there is a
point-of-sale app (James, 2026-12-15, about 22:20 ET). Square refunds
per payment: the dashboard returns money to the card, and for an
"other gift card" payment it records the refund and moves no money,
as it does for Venmo's external payment. Store credit is a discount,
not a payment, so the dashboard has nothing to return it from.
Unverified, and checked by hand in the sandbox's dashboard: on a sale
with two payments, whether the dashboard lets the farm choose which
one a refund comes out of, or splits it by a rule of its own.

The webhook gets one `refund.*` event per payment refunded, with the
payment's id and the amount, so the site always knows where a refund
went:

- **Out of the card:** recorded as money, as now.
- **Out of the gift card payment:** the amount goes back on the
  account's ledger once, keyed on Square's refund id, and is recorded
  as credit back with `via: "giftcard"`, never as money. The farm's
  notice says so. Such a refund never counts toward the value of
  cards the order bought.
- **The site's own refund,** made by the command, is known by its
  Square id, or by the live refund claim while the command's write is
  still to land, as a Venmo refund's Square copy is now, and changes
  nothing.

A dashboard refund made while the command's refund of the same order
is unfinished cannot be stopped. The webhook records it and the farm
is alerted. The command's rerun then meets a payment holding less
than its plan, Square refuses the excess, the refund stops there, and
the farm finishes it by hand, as the rule above says.

**A dashboard refund of everything.** Square's dashboard can return
the card money and the gift card money, never the store credit,
which Square holds as a discount. When the dashboard has refunded
every payment Square holds for an order in full, the site puts the
order's store credit back on the customer's account too, keyed on
the last Square refund's id so it goes back once, closes the order
as its own cancel would, and tells the farm (James, 2026-12-15, about
22:58 ET, open choice C, option a). A partial dashboard refund never
returns store credit. (2026-12-15: this case was open, and the store
credit stayed spent with the site's order left open.)

Two cases the site cannot put right by itself, each named in the
farm's notice:

1. **The refund order breaks.** The farm may refund the card while
   the store credit and gift card money stay spent, so the customer
   gets money where James's rule would have returned balance first.
   The site records what happened and cannot take a card refund back.
   The cost is money out that the rule would have kept as balance.
2. **An order store credit alone covered** has no payment in Square,
   so the dashboard can refund nothing on it. The farm uses the
   command.

The dashboard adds one branch to the webhook and the full-refund
rule. It does not complicate the design much.

The CLI prints each part ("$15 back as store credit, $8 back as gift
card money, $49 refunded to Visa ending 4242"). Square shows the
card's refund and a refund of the same $8 to "Other gift card". The
farm's notice names each.

#### The card sale in the farm's reports

With gift card money a payment, Square's total collected exceeds
deposits by the gift card money spent, as it already does by Venmo
and checks. That part is expected. The trouble is the sale. The
card's line is Square's plain `ITEM` kind today
(`order-get-paid-gift-card-line`), so Square counts it a sale the day
it is sold, and counts the same dollars again when the card pays for
an order. Under the discount the second count was taken off.

Square's order line has a kind, `item_type`: `ITEM`, `CUSTOM_AMOUNT`
or `GIFT_CARD`, the last naming a gift card sale. The sandbox settled
the API's side (recordings 14 and 15). Square took `item_type:
"GIFT_CARD"` on a plain line with no Square gift card behind it, and
echoed it back. Paid by card, the order went to `state: "COMPLETED"`
like any order with nothing to deliver, so Square neither held it
open nor asked for an activation. Square's list of its own gift cards
was empty before and after, so it made none. The line carried no tax
and no discount, and beside a product with a line-item discount the
discount stayed on the product alone. Two things the API cannot
show. Square still reports the line's `gross_sales_money` as $25, so
whether its Sales Summary keeps the sale out of net sales is a hand
check in the sandbox's Seller Dashboard. And no recording sent an
order-scope discount beside a `GIFT_CARD` line, which the site never
does (it splits every discount over the products), so whether Square
would spread one onto the line is unknown and does not matter here.
Open choice B is James's. (2026-12-15: this listed all of it as
unknown until the recordings answered.)

A card sale rung at the register keeps whatever kind the register
gives it, likely a custom amount, which nobody has checked. Only
sales the site writes to Square, from the order page and from
`giftcards issue` and `activate` with `--paid cash`, `venmo` or
`check`, carry the gift card kind.

#### Sandbox recordings

The coordinator records these as recorder cases in
`bin/fixtures/record` before 5.1 is built, first from request bodies
written by hand to settle the design, then again from the code's own
requests before 5.1 lands. Amounts are examples. Each proves what
follows its colon.

1. `order-create-split`: a pickup, $60 of products, a $15 "Store
   credit" discount, Square total $45. The order 2 to 7 pay.
2. `payment-card-delayed`: $37 by `cnon:card-nonce-ok`,
   `autocomplete: false`, `delay_duration: "PT1H"`. Square approves a
   part payment held for completion, and says when it voids it.
3. `payment-gift-card-delayed`: $8, `EXTERNAL`, type
   `OTHER_GIFT_CARD`, `autocomplete: false`. Square approves a held
   external payment, or refuses it, which stops the build for a new
   design.
4. `order-get-split-approved`: the order before PayOrder. What
   `findPaid` sees of an unfinished attempt: its state, whether
   approvals show as tenders, and `net_amount_due_money`.
5. `order-pay-split`, `order-pay-split-replay`: PayOrder with both
   ids, then the same key again. Square completes both together, and
   a repeat changes nothing.
6. `order-get-split-paid`, `payment-get-gift-card`,
   `payment-get-card-split`: the order's two tenders and their kinds,
   the gift card payment's `external_details`, and whether the card's
   `receipt_url` arrives only after PayOrder.
7. `orders-search-split`: SearchOrders lists the order with both
   tenders, as `findPaid` reads it.
8. `order-create-split-probe`, `payment-gift-card-autocomplete-part`:
   a held card payment, then an external one for the rest with
   `autocomplete: true`. Whether the held path is the only one.
9. `order-create-split-cancel`, its two held payments,
   `payment-cancel-card`, `payment-cancel-by-key-gift-card`,
   `order-get-split-canceled`, `order-cancel-split`: a held card
   payment cancelled by id, a held gift card payment by its key, then
   the order. The undo after a failed second payment works.
10. `order-create-gift-card-only`, `payment-gift-card-full`,
    `order-get-gift-card-paid`: a delivery, $30 of products and a $5
    fee, paid by one $35 gift card payment with `autocomplete: true`.
    Gift card money alone, fees included.
11. `order-create-credit-gift-card`, `payment-gift-card-rest`: $40 of
    products paid by store credit, $2 of the $5 fee too (a $3
    delivery charge), and $3 of gift card money. The whole mix of a
    discount, a lowered charge and an external payment.
12. `order-create-venmo-split`, `payment-venmo-delayed`,
    `payment-gift-card-venmo-delayed`, `order-pay-venmo-split`,
    `order-get-venmo-split-paid`: a held `SOCIAL` payment and a held
    gift card payment completed together. Venmo's mix.
13. `refund-gift-card-part`, `refund-gift-card-rest`,
    `refund-get-gift-card`, `payment-get-gift-card-refunded`,
    `refund-gift-card-too-large`: $3, then $5, of the split order's
    $8 gift card payment, Square's word on each, and a refund past
    what is left (a 400). Square refunds gift card money in part and
    in whole.
14. `gift-cards-list-before`, `order-create-gift-card-item-type`,
    `payment-gift-card-item-type`, `order-get-gift-card-item-type`,
    `gift-cards-list-after`: a line "Gift card No. 2026-901", $25,
    `item_type: "GIFT_CARD"`, no fulfillment, paid by card, with
    Square's list of its own gift cards read before and after.
    Whether Square takes the kind without a Square gift card, and
    makes none.
15. `order-create-gift-card-item-type-mixed`: the same line beside a
    product with a line-item discount. Discounts stay off a
    `GIFT_CARD` line.

No request can show three things, so they are checked by hand:
Square's Sales Summary in the sandbox's Seller Dashboard on the day
of 14 and 15 (where the sale, the store credit discount and the
"other gift card" payments land), a refund from the sandbox's
dashboard of the split order in 5 (what it offers on two payments,
and the `refund.*` deliveries it sends, kept for the webhook's
tests), and a Cash App Pay payment with gift card money on the
staging order page. `test/fixtures/README.md` gains a row for
each case. The rows and files of `order-create-gift-card-fee`,
`-gift-card-fee-zero` and `-both-balances`, which record gift card
money as a discount, go.

#### What the recordings say

The coordinator recorded all 15 at about 22:55 ET on 2026-12-15
(their `_source` dates them 2026-12-16, in UTC), from bodies written
by hand. They are in the `lanes/pay-recordings` worktree's
`test/fixtures/square/`. The design holds. Four answers differ from
what it assumed (3, 6, 8 and 9), and the sections above now follow
them.

1. Square took the order, `state: "OPEN"`, `total_money` $45, the
   $15 "Store credit" applied to the line. As designed.
2. `status: "APPROVED"`, `card_details.status: "AUTHORIZED"`,
   `delay_action: "CANCEL"`, `delayed_until` an hour on, and no
   `receipt_url`. Square holds a part card payment and voids it
   itself after the hour.
3. `status: "APPROVED"`, `external_details.type: "OTHER_GIFT_CARD"`,
   and no `delay_duration` or `delay_action`. The held external
   payment works, but Square never voids one, so the abandon must.
4. `state: "OPEN"`, both approvals already listed as tenders, and
   `net_amount_due_money` still $45. An approval on an order is not
   payment, and only the amount due says whether PayOrder ran.
5. PayOrder answered with `net_amount_due_money` 0, the card
   `CAPTURED` and the state still `OPEN` for its fulfillment, and the
   replay under the same key answered the same. Completing together
   works, and a repeat is safe.
6. Both payments read `COMPLETED` and now carry a `receipt_url`. The
   order's tenders are `CARD` and `OTHER`, and the gift card's has no
   `other_details`, so only its payment names it a gift card.
7. SearchOrders listed the split order with both tenders, as
   `findPaid`'s search reads it now.
8. Refused with `ORDER_TOTAL_MISMATCH`, and Square kept a `CANCELED`
   payment for the refusal, while the probe's held card stayed
   `APPROVED`. The held path is the only one, as assumed, and a
   refusal still leaves a record in Square.
9. The card cancel answered `status: "CANCELED"`, `card_details.status:
   "VOIDED"`. The cancel by key answered 200 with an empty body, after
   which the order listed only the voided card, and the fulfillment
   and then the order cancelled (`state: "CANCELED"`). The undo works,
   but is confirmed by reading the order.
10. One $35 payment `COMPLETED` with `autocomplete: true`, one `OTHER`
    tender, and the $5 "Delivery fee" charge kept. As designed.
11. The $40 "Store credit" discount spread over both product lines,
    the delivery charge stayed $3, and the $3 gift card payment
    `COMPLETED` the order. As designed.
12. Both held payments `APPROVED`, PayOrder completed them, and the
    order shows two `OTHER` tenders, Venmo's with
    `other_details.source: "Venmo"` and `status: "CAPTURED"`. The held
    Venmo payment has no delay either.
13. $3 and $5 refunds each answered `PENDING`, the read `COMPLETED`
    with `destination_type: "EXTERNAL"`, the payment `refunded_money`
    $8, and a further $1 `REFUND_AMOUNT_INVALID`. As designed.
14. Square echoed `item_type: "GIFT_CARD"`, the card payment
    `COMPLETED`, the order went to `state: "COMPLETED"`, and Square's
    gift card list was empty before and after. Square takes the kind
    with no Square gift card and makes none.
15. The "Member price" line-item discount stayed on the product, and
    the gift card line shows `total_discount_money` and
    `total_tax_money` 0. No order-scope discount was tried beside it.

#### The register

The farm rings the sale with its usual discounts, taps Charge, and,
when the card covers only part, Split. It chooses "Other gift card"
for the card's amount and takes the rest as usual. Then it runs
`bin/nff giftcards redeem <number> --amount N --square-order <id>`.

Unverified: whether "Other gift card" shows among the register's
payment types or must be switched on in Square's settings, whether a
split sale takes it, and whether Square's API reads that payment as
`EXTERNAL` with type `OTHER_GIFT_CARD`. `redeem` is tested against
orders made through the API with that payment, and the first real
register sale taken that way is recorded once it happens (James,
2026-12-15, about 22:20 ET).

`redeem` takes the amount off an unclaimed card, as now. With
`--square-order` it first reads the order and refuses unless it is
paid and its "other gift card" payments cover this amount and every
earlier `redeem` against the same order. It then records the order's
id as the spend's `ref` and logs it. Until a real register sale has
been recorded the flag is optional, and `redeem` without it works as
now.

#### The switch at checkout

James approved the mock-up on 2026-12-15 (the scratch worktree
`lanes/mock-balance`), then changed its math at about 22:20 ET the
same day: "the math beside the toggle should match the cart.
Subtotal, then Credit (only if applied), then Gift card, then Total.
No 'Order' row, no single 'Balance' row." (2026-12-15: the math read
"Order", "Balance" and "Total", and the cart had one "Balance" row.)
He will comment on the rest of the interface once the design under
it is right, so this part stays short and open.

One `role="switch"` checkbox sits inside the payment box, above the
Square and PayPal buttons, and the old "Use credit" checkbox in the
Place your order pane goes. It reads "Use my $23 balance", with the
split in small print under it, and starts off. It is hidden for a
customer signed out, for one with no balance, and while a paid order
is being changed. A buying group member's store credit is part of the
balance and never applies by itself.

The math beside the switch is the cart's rows from Subtotal down, in
the cart's order, so both add up the same way:

- **Off:** the cart shows Subtotal, any "Gift cards" bought, any
  discount, any "Delivery fee", and Total, as today. The math beside
  the switch is hidden and keeps its room, so the buttons never move.
- **On:** the cart and the math both add "Credit −$15" and "Gift card
  −$8" between the fee and the Total, each only when that kind pays
  something. A customer holding one kind sees only its row. An order
  of $60 with a $5 bulk discount and a $5 fee reads "Subtotal $60",
  "Bulk discount −$5", "Delivery fee +$5", "Credit −$15", "Gift card
  −$8", "Total $37".
- **On, covering the order:** the rows stop at "Total $0", the card,
  wallet and Venmo buttons step aside, and Place your order places
  the order with nothing to charge, as now.

The two kinds' rows are the same in every place the sum is shown, and
neither covers a "Gift cards" row. "Gift cards" (cards bought) and
"Gift card" (money spent) sit near each other, which James may want
to word apart when he comments. The switch's accessible name is its
label, and the small print describes it. The note under Payment, "$15
of your credit comes off. $49 to pay.", goes.

#### What already exists

- **Staging orders made the old way** carry a "Gift card" discount in
  Square and `totals.giftCardFee`, and their gift card payment has no
  Square id. They stay as they are. A refund of one returns its gift
  card money to the ledger and asks Square nothing, as now.
  Production has none.
- **Fixtures:** the recordings of gift card money as a discount go
  (above). The store credit ones stay.
- **Tests that expect a "Gift card" discount,** among them
  `test/square-balances.test.mjs`, `test/one-credit.test.mjs` and the
  e2e specs that read a Square order's discounts, hold expectations
  the ruling changes. An agent that does not build 5.1 changes them.
- **Emails, slips and pages:** the customer's confirmation and the
  account's order view show the cart's two rows, "Credit" and "Gift
  card", among their totals, and one line for the sum in the word
  open choice A settles. The farm's order notice keeps
  "Store credit −$10" among the discounts, and gift card money leaves
  them for its payment line, "$49 by Visa ending 4242 and $8 from a
  gift card". The farm's refund notice names each kind.

#### Words for James

Every customer string step 5 adds or changes. The order page's came
with the mock-up James approved. The rest wait for open choice A and
are shown as its option (a) would have them. All are drafts.

The order page:

- The switch: "Use my $23 balance" (was "Use credit ($23)")
- Its small print: "$15 credit and $8 gift card. Credit is used
  first.", "$15 credit", "$8 gift card"
- The cart's rows, and the same beside the switch: "Credit" for store
  credit and "Gift card" for gift card money, each only when it pays
  something (was one "Credit" row for both, and in the mock-up one
  "Balance" row and the math "Order", "Balance", "Total")

Everywhere else, under A(a):

- "Sign in to use your credit." becomes "Sign in to use your
  balance."
- "Choose whether to use your credit." becomes "Choose whether to use
  your balance."
- "Your credit changed since this page loaded." becomes "Your balance
  changed since this page loaded.", with the rest as is
- "We're moving your credit to your new email address" becomes "We're
  moving your balance to your new email address", with the rest as is
- The account head "Credit: $95" becomes "Balance: $95"
- "Your credit is now $95." becomes "Your balance is now $95."
- "Add it once you've used enough of your credit to make room."
  becomes "Add it once you've used enough of your balance to make
  room."
- The confirmation's totals show "Credit −$15" and "Gift card −$8"
  as the cart does, in place of one "Credit −$23"
- The confirmation's "Credit: $35" becomes "Balance: $35", and "Your
  credit covers this order: $55, nothing to pay." becomes "Your
  balance covers this order: $55, nothing to pay."
- The packing slip's "Paid by card and credit." becomes "Paid by card
  and your balance."
- "We put $35 back on your account as credit." becomes "We put $35
  back on your account."
- "Credit pays for products and delivery fees, not a gift card."
  becomes "Your balance pays for products and delivery fees, not a
  gift card."
- The deletion dialog's "of your credit" becomes "of your balance",
  and "$45 of your credit will be deleted with your account." becomes
  "$45 of credit will be deleted with your account."

#### Open choices for James

A. **What the customer calls the two together.** The checkout now
   says "balance" for the sum, and its rows say "Credit" for the part
   the farm gave and "Gift card" for the rest.
   (a) "Balance" everywhere a customer sees the sum: the account
   page, emails, packing slips and errors, with "credit" only for the
   farm's part. (b) "Balance" on the order page only, and "credit"
   for the sum everywhere else, as now. Recommended: (a). With (b),
   one order uses "credit" for two different amounts.

B. **Gift card sales in Square's reports.** Now that spending a gift
   card is a payment, Square would count a card's dollars as a sale
   twice: once when the card is sold, and again when it pays for an
   order. Square has a way to mark a line "this is a gift card sale",
   and the sandbox showed it works for the farm's own cards: Square
   took the mark, made none of its own gift cards, finished the order
   normally, and kept tax and discounts off the card. (a) Mark every
   card the site sells this way. (b) Leave card sales as ordinary
   sales, and subtract gift card spending by hand from the site's
   gift card report at tax time. Recommended: (a). Two checks come
   first. In the sandbox's Square Dashboard, the Sales Summary must
   show a marked sale outside sales and a gift card payment as a
   payment. Then the accountant must agree to book a card as owed to
   its holder until spent. A card sold at the register keeps whatever
   the register makes it, so (a) covers only sales the site writes to
   Square. (2026-12-15: this offered a third option, a "Gift cards"
   catalog category, which the recordings made unnecessary.)

C, how the site handles a dashboard refund of everything on an
order, was decided by James on 2026-12-15 ("Decided").

#### Rolling back step 5

The record changes only by adding: a gift card payment gains
`squarePaymentId`, a card's spend may gain a Square order `ref`, and
`totals.giftCardFee` is no longer written. Code from before step 5
reads a new order safely for money. Its refund returns gift card
money to the ledger but never refunds the gift card payment on
Square, and its `findPaid` takes a split order for Venmo and refuses
it as unreconciled, so nothing is charged twice. Each refund made
under the old code leaves Square's gift card payment unrefunded, and
the farm refunds it in Square's dashboard by the amount the record
shows. No maintenance mode is needed.

#### Build steps

Four pull requests, in this order, after resumable jobs phase 5
(checkout on the base). The coordinator's recordings come first. 5.1
and 5.2 ship in the same release, since an order 5.1 makes needs
5.2's refund. 5.3 touches only the page and may land beside 5.1. 5.4
waits for open choice B and the sandbox's answer.

**5.1. Checkout pays with gift card money**

1. An order that uses gift card money carries no "Gift card"
   discount in Square: the gift card money is one external payment
   on the Square order, of the kind `OTHER_GIFT_CARD`, for exactly
   what the order's totals say was spent of it.
2. An order that uses store credit carries the "Store credit"
   discount and the lowered fee charges exactly as before this step.
3. A Square order's total is the money due plus the gift card money,
   and its payments add up to that total.
4. An order that gift card money covers, alone or after store credit,
   is paid by one gift card payment for the Square order's whole
   total, with no card.
5. An order paid by a card or a wallet with gift card money is
   completed in Square only once both payments exist, and both read
   completed after.
6. An order paid by Venmo with gift card money holds both payments on
   one Square order, and when Square can't be reached the order is
   still recorded and the jobs later make both payments, once each.
7. A declined card leaves no gift card payment, cancels the Square
   order, and gives both kinds back to the ledger.
8. When the gift card payment or the completion fails after the card
   was approved, the card is never charged without the gift card
   payment: the approval is cancelled and the balances given back, or
   a retry of the same submission finishes the same Square order
   without a second card payment.
9. A retry under the same submission never makes a second gift card
   payment or a second card payment, in any mix.
10. A paid order's record lists the money payment, then the gift card
    payment with its Square payment id, then store credit, each with
    its amount, and has no `totals.giftCardFee`.
11. A customer pays the same as before this step for every mix of
    store credit, gift card money, both and neither, on a pickup and
    on a delivery with the delivery fee and the outside-area fee.
12. Using a gift card or credit never changes which discount an order
    gets, or its amount: the bulk tier.
13. Using a gift card or credit never changes which discount an order
    gets, or its amount: the group discount.
14. Using a gift card or credit never changes which discount an order
    gets, or its amount: a discount code.
15. Using a gift card or credit never changes which discount an order
    gets, or its amount: the member price.
16. Using a gift card or credit never changes which discount an order
    gets, or its amount: Friends and family.
17. Using a gift card or credit never changes which discount an order
    gets, or its amount: family.
18. Using a gift card or credit never changes which discount an order
    gets, or its amount: free delivery over the threshold.
19. Using a gift card or credit never changes which discount an order
    gets, or its amount: a pass or a perk that waives the fee.
20. Using a gift card or credit never changes which discount an order
    gets, or its amount: the delivery minimum is met or missed as it
    is without them.
21. A later attempt that finds an earlier attempt's Square order paid
    or approved, in any mix, records the order from it without
    charging again, and a Venmo payment found by a card attempt is
    still refused as unreconciled.
22. A checkout abandoned with an approval standing, a gift card
    payment's included, cancels it before its balances go back.
23. Each gift card payment, completion and cancel writes one log line
    naming the order, the amount and the Square payment, with no
    address.
24. The fake answers every call 5.1 adds from the recordings, and
    refuses what Square refused there.
25. A found payment that is approved on a Square order still owing is
    never taken as paid: the order is recorded only once PayOrder has
    completed it, and gift card money is told from Venmo by the
    payment, never by the order's tender.
26. An undo after a failed second payment gives the balances back only
    once reading the Square order shows the gift card payment gone and
    the card voided.

Added 2026-12-15 from the recordings: 25 and 26, and the gift card
payment in 22.

**5.2. Refunds and the register**

1. A full refund or cancel of an order paid partly by gift card money
   puts store credit back on the ledger, then gift card money back on
   the ledger with a Square refund of the gift card payment for the
   same amount, then refunds the rest to the card or Venmo.
2. A partial refund takes the parts in that order, each up to what it
   still holds, and Square's refund of the gift card payment equals
   what went back of it.
3. A lowered order returns gift card money the same way, and a raised
   one is paid in money.
4. A refund whose Square copy fails still puts the gift card money
   back once, records the refund, and alerts the farm with the
   command, and that command run again makes Square's refund without
   putting the money back twice.
5. A refund made in Square's dashboard out of an order's gift card
   payment puts that amount back on the account once, is recorded as
   credit back and never as money, counts toward no card the order
   bought, and the farm's notice says so.
6. Square's webhook for a refund the site made of a gift card payment
   changes nothing, even when it arrives before the site's own write.
7. A refund of an order recorded before this step puts its gift card
   money back on the ledger and asks Square nothing.
8. The farm's order notice lists store credit among the discounts and
   gift card money among the payments, and its refund notice names
   what went back of each.
9. `giftcards redeem <number> --amount N --square-order <id>` takes
   the amount off the card only when the Square order is paid and its
   "other gift card" payments cover it and every earlier redeem
   against that order, records the order on the spend, and logs it.
   Without `--square-order` it works as before.
10. `giftcards redeem` and the farm's guide say to take a card in
    Square as an "Other gift card" payment, never as a discount.
11. A new refund asked for while an earlier refund of the same order
    is unfinished is refused with an error and changes nothing, and
    finishing the same refund is still allowed.
12. A refund made in Square's dashboard out of an order's card payment
    is recorded as money, and the farm's notice says when it went back
    ahead of the store credit or gift card money the order still
    holds.
13. A refund made in Square's dashboard while the site's refund of
    the same order is unfinished is recorded, alerts the farm, and the
    site's refund never returns more than what is left.
14. When Square's dashboard has refunded every payment on an order in
    full, the site puts the order's store credit back on the account
    once, closes the order, and the farm's notice says so. A partial
    dashboard refund returns no store credit.

**5.3. The switch**

1. A signed-in customer with a balance above zero sees one switch
   inside the payment box, above the buttons, off at first, labeled
   with the balance, and no other balance control on the page. A
   customer signed out or with no balance sees none.
2. The small print under the switch gives each kind above zero,
   credit first, in the approved words.
3. With the switch on, the cart and the math beside the switch show
   the same rows in the same order, Subtotal, any gift cards bought,
   any discount, any delivery fee, "Credit" and "Gift card" each only
   when that kind pays something, and Total, and in both places the
   rows add up to the Total.
4. With the switch off, the cart shows no Credit or Gift card row,
   and the math beside the switch is hidden and keeps its room.
5. On sends both kinds as chosen and off sends neither, and the total
   the page shows equals the server's.
6. When the balance covers the order, the card, wallet and Venmo
   buttons step aside, the total reads $0, and the order places with
   nothing to charge.
7. The switch's accessible name is its label, and the small print
   describes it.
8. While a paid order is being changed, the switch is hidden and
   counts nothing.
9. The "Use credit" checkbox in the Place your order pane is gone.
10. Every customer string matches "Words for James" as James approved
    it.

5.3's criteria cover only what James has settled. He comments on the
rest of the interface once 5.1 and 5.2 are right, and criteria follow
his comments.

**5.4. The card sale in Square** (after open choice B)

1. Under B(a), each card sale the site writes to Square, from the
   order page and from `giftcards issue` and `activate`, is a line
   with `item_type: "GIFT_CARD"`, untaxed and outside every discount.
   Under B(b) it stays an `ITEM` line, as now. (2026-12-15: this said
   only "marked as choice B says".)
2. No sale or spend makes one of Square's own gift cards.
3. `giftcards report` totals, for a year, the cards sold, the gift
   card money spent at checkout, the value spent at the register, and
   what is outstanding.

## Names the code uses

| Thing | Name |
| --- | --- |
| Ledger kinds | `"credit"` (the default) and `"giftcard"` |
| Gift card grant | `grantGiftCard(stores, email, { amount, card, now, reissued })`, entry `giftcard/<card number>`. `from.card` is the number, never the code |
| Totals | `computeTotals({ ..., credit, giftCard, use })`, result `credit`, `creditFee`, `giftCard`, `total` (step 5, 2026-12-15: also `giftCardFee`) |
| Order request | `use: { credit, giftCard }`, both set by the page's one switch (step 5, 2026-12-15: one box) |
| Gift card money in Square (step 5) | `createPayment({ ..., autocomplete })` with source `{ external: { type: "OTHER_GIFT_CARD", source: GIFT_CARD_SOURCE } }`, `GIFT_CARD_SOURCE` "North Foster Farm gift card", key `<k>-giftcard`; `payOrder(squareOrderId, paymentIds, key)`, which `payZeroOrder` becomes; `cancelPayment(id)`, `cancelPaymentByKey(key)`; `findPaid` -> `{ money, giftCard }`; checkout job `state.split: { attempt }`; alert `square.refund_copy_failed`; log events `payment.split_approved`, `payment.split_paid`, `payment.split_cancelled` |
| Refusal with no session | 422, `errors.payment`: "Sign in to use your credit." (2026-12-15: "your balance") |
| A balance changed since the page loaded | 422, `errors.total`: "Your credit changed since this page loaded. Check the new total, then place your order again." (2026-12-15: it named the kind) |
| The account's credit | `/api/me` `creditTotal`, beside each kind's `credit` and `giftCard` (added 2026-12-15) |
| Payments on the record | `{ via: "giftcard", squarePaymentId }`, `{ via: "credit" }` (step 5, 2026-12-15: the gift card payment had no Square id) |
| A covered order's `payment.via` | `"giftcard"` if gift card money paid any part, else `"credit"` |
| The order answer's `payment` | The money payment when there is one |
| Paid with | `paidWith` in `assets/scripts/order/lib/paid-with.mjs`: "Credit" for both kinds (2026-12-15: "Gift card", "Store credit") |
| Customer words | `assets/scripts/order/lib/balance-words.mjs`: `useCreditLabel` ("Use my $23 balance"), `splitWords`, `creditHead`, `deletionCredit` (step 5, 2026-12-15: `balanceNote` goes with the note under Payment) |
| Gift card money on fees | None since step 5: gift card money pays fees inside its one payment (2026-12-15: `totals.giftCardFee`, only when above zero) |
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
| Page hooks | `[data-use-credit]` (a switch since step 5), `[data-balance-split]`, `[data-balance-math]` (step 5), `[data-cart-credit]`, a gift card row beside it (step 5), `[data-credit-balance]`, `[data-gift-card-balance]` (a card's own balance, on the redeem page), `[data-gift-code]`, `[data-gift-add]`, `[data-gift-result]`, `[data-gift-card-number]`, `[data-gift-cards]`, `#delete-credit` (2026-12-15: `[data-use-gift-card]` and `[data-cart-gift-card]` went with the second box and row). The cart's cards (2026-12-15): `[data-buy-gift-card]`, `[data-gift-dialog]`, `[data-gift-amount]`, `[data-gift-preset]`, `[data-gift-by]`, `[data-gift-anonymous]`, `[data-gift-to]`, `[data-gift-email]`, `[data-gift-message]`, `[data-gift-on]`, `[data-gift-save]`, `[data-gift-error]`, `[data-cart-gift-line]`, `[data-gift-edit]`, `[data-gift-remove]` (each with an `aria-label` naming the card), `[data-gift-stale]`, `[data-no-pickup]`, `[data-total-row="gift-cards"]`, `[data-total-row="subtotal"]`, `#err-gift-card` (`data-error-for="giftCard"`), `#gift-error` |
| Plain words | `assets/scripts/order/lib/gift-plain.mjs`: `plainText`, `plainMessage`, `linked`, `multiline`, `farmNamed`, `mixedName`, `recipientError`, `giverError`, `MESSAGE_LINKED`, `MESSAGE_BROKEN`; `readGiftLine` answers `{ error, field }`; the card email's `typed` and `unmarked` in `lib/giftcard-mail.mjs`; the farm notice's `typedFlat` in `lib/templates.mjs` (2026-12-15) |
| Cards to one inbox | `netlify/functions/lib/giftcard-limit.mjs`: `inboxOf`, `sentKey`, `takeSend(stores, email, { card, now })` -> `{ sent, first }`, `forgetSent` (the jobs' `giftcardCounts` step), `PER_ADDRESS` (5), record `giftcard-sent/<hash of the inbox>` `{ sends: [{ card, at }], heldOn }`; `lib/giftcard-held.mjs` `mayEmail`, `heldCards`, `alertHeld` (the jobs' `giftcardsHeld` step), records `giftcard-held/<number>` `{ at }` and `giftcard-alerted/held` `{ at }`; `countOrderCards` and `heldOf` in `lib/giftcard-cart.mjs`; a held card's `held: { at }`; `bin/nff giftcards list --held`; `sendHeld` in `lib/giftcard-cart.mjs` and `bin/nff giftcards send <number>`; log events `giftcard.sent_count`, `giftcard.count_full`, `giftcard.held`, `giftcard.send`, `giftcard.sent_forgotten`, `giftcard.held_alerted`, `giftcard.held_cleared`; alert `giftcard.held` (2026-12-15) |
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

A rollback past step 5 needs no maintenance mode. Step 5 only adds to
the record: a gift card payment's `squarePaymentId` and a card
spend's Square order `ref`, and it stops writing
`totals.giftCardFee`. Older code refunds a new order's gift card
money to the ledger without refunding its Square payment, which the
farm then refunds in Square's dashboard, and takes a split order
found on a retry for Venmo and refuses it, so nothing is charged
twice ("Rolling back step 5"). `docs/rollback.md` gains that
paragraph with step 5. (2026-12-15: this section covered step 1
alone.)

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
- Option B (later the same day): gift card money is a payment on the
  Square order and store credit stays a discount. "Using a gift card
  must never cost a customer another discount." Step 5 builds it.
- The checkout's balance switch, as mocked up (later the same day),
  with the math beside it matching the cart's rows (about 22:20 ET).
- Buying group rewards are store credit, never gift cards, and stay a
  discount in Square (about 22:20 ET).
- The farm refunds through the site's command and Square's dashboard
  both, likely until there is a point-of-sale app (about 22:20 ET).
- Until per-item refunds ship (#1069, Per-item refund requests), a
  new refund on an order with an unfinished one is refused, and the
  farm handles it by hand (about 22:20 ET).
- The register path is tested against orders made through the API,
  and a real register sale is recorded after the first one (about
  22:20 ET).
- When Square's dashboard refunds every payment on an order in full,
  the site also puts the order's store credit back on the customer's
  account, closes the order, and tells the farm (about 22:58 ET, step
  5's open choice C, option a: "I would go to your recommendation of
  A").

Open, for the accountant: whether a card's sale belongs on the books
as a sale or as a liability. With gift card money a payment, a sale
left as an ordinary sale counts the card's dollars twice in Square,
once sold and once spent, so step 5's open choice B asks how to
carve it out. The site's records support either. (2026-12-15: this
said the value was taken off at redemption, as built before step 5.)

## Not in this build

Cards mailed by a print service, a farm page for the stall, and
cash-outs. The reminder before store credit expires went with the
expiry.
