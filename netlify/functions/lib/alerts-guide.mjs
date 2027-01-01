// What each alert means and what to do about it, in the words the
// alert email carries and docs/monitoring.md repeats (a test keeps the
// two in step). `kind` is the alert's dotted name.

export const RUNBOOK_URL = "https://github.com/north-foster-farm/" +
  "north-foster-farm/blob/main/docs/monitoring.md";

export const RUNBOOK_ALERTS = `${RUNBOOK_URL}#the-alerts-and-what-to-do`;

export const GUIDE = {
  "order.create_failed": {
    means: "POST /api/orders could not create the Square order or " +
      "take the payment after retries, or a processor rejected it " +
      "outright. A declined card is not this: the customer just sees " +
      "the decline. The customer saw the failure card with your email " +
      "and phone.",
    action: "Check Square or PayPal status and the log (event " +
      "order.failed; the detail is the processor's answer). A retryable " +
      "failure is the processor or the network; a permanent one is " +
      "usually a bad token or application id.",
  },
  "order.after_paid_failed": {
    means: "The payment went through and the order was recorded, but a " +
      "step after that failed: the customer record or the stock " +
      "counts. The customer saw their confirmation; the store was the " +
      "problem. The emails are not part of this: they go after the " +
      "answer, and the jobs send any that did not.",
    action: "Open the order (bin/nff orders show <id>) and check what is " +
      "missing: its lines against the stock counts (stock set puts one " +
      "right), and the customer's record.",
  },
  "order.id_collision": {
    means: "A customer's order turned up under another customer's " +
      "order id. Nothing of the other order went back to them; they " +
      "saw the failure card. Each id is reserved before the charge, so " +
      "this should never happen. The stage says when it was caught: " +
      "recording (the payment went through and the order could not be " +
      "written), venmo (finishing a Venmo payment) or answer (just " +
      "before the reply to the page). A squarePaymentId or " +
      "paypalCaptureId in the alert is this customer's money, taken " +
      "with no order recorded for it.",
    action: "With a payment id: find it in Square (or the capture in " +
      "PayPal), then refund it, or ask the customer what they ordered " +
      "and record it by hand. Without one, nothing was charged. Either " +
      "way tell the developers: a reservation failed (#253).",
  },
  "payment.unreconciled": {
    means: "Money was taken for an order that could not be settled on " +
      "its own, and the customer was not charged again. Either a " +
      "payment turned up in Square for an order id whose record was " +
      "never written, but for another amount than the order now " +
      "totals (the customer changed the cart between tries), or " +
      "PayPal captured a Venmo payment for an order that was already " +
      "recorded as paid another way, or a customer changed the cart " +
      "after a Venmo payment that was recorded as it was paid. The " +
      "alert says which. A lost answer that is reconciled cleanly " +
      "raises no alert, only the log event payment.reconciled; the " +
      "first one in production, check by hand (the order, the one " +
      "Square payment, no second charge): Square's order search " +
      "cannot be tested against a payment seconds old.",
    action: "Find the order id in Square (the order's reference id) " +
      "and the payment in Square or PayPal. If the payment is good " +
      "and the order should stand, record the order by hand; if the " +
      "customer paid twice, refund the extra payment (in Square or " +
      "PayPal; bin/nff orders refund works on a recorded order) and " +
      "write to them.",
  },
  "order.reserve_failed": {
    means: "POST /api/orders could not reserve an order id in the " +
      "orders store, so it stopped before any payment. Nothing was " +
      "charged; the customer's page says to try again and retries.",
    action: "Check Netlify status (Blobs). One alone is a blip. " +
      "Several mean nobody can pay: look at the log (event " +
      "order.reserve_failed) for the store's error.",
  },
  "client.checkout_failed": {
    means: "The order page itself gave up: retries exhausted or a " +
      "permanent error. It carries the message the customer saw and the " +
      "method. Expect it beside order.create_failed; alone, it means the " +
      "page could not reach the site at all.",
    action: "If the site is up, look at the log for the same minute. If " +
      "many arrive, check Netlify status.",
  },
  "order.edit_failed": {
    means: "A customer's change to a paid order failed for a reason " +
      "other than a decline: Square or PayPal would not take or refund " +
      "the difference, or the record could not be written. The customer " +
      "was told to try again in a minute. The edit's key was written " +
      "first, so a retry finishes the same edit and never charges or " +
      "refunds twice.",
    action: "Check Square or PayPal status and the log (event " +
      "order.edit_failed; the detail is the processor's answer). " +
      "bin/nff orders show <id> shows whether the edit is still pending. " +
      "If the customer does not retry, finish or undo it with them.",
  },
  "order.pay_failed": {
    means: "A customer paying later for an order the farm made (#181) " +
      "failed for a reason other than a decline: Square would not take " +
      "the payment on the order's own Square order, or could not be " +
      "reached. The customer was told to try again in a minute. Nothing " +
      "was recorded, and a retry carries the same key, so Square never " +
      "takes it twice.",
    action: "Check Square status and the log (event order.pay_failed; " +
      "the detail is Square's answer). bin/nff orders show <id> shows " +
      "what is still due. If the customer does not retry, take the money " +
      "another way and record it with bin/nff orders pay.",
  },
  "order.paid_twice": {
    means: "Money reached Square for an order the farm made (#181) " +
      "that would not take it: the order was already settled (two " +
      "payments crossed in the last moment, one from the customer's " +
      "page or the farm's tender), or it was cancelled while the money " +
      "was being taken. The record is left as it was, so the " +
      "squarePaymentId in the alert is money Square holds that no " +
      "record answers for; status says which case.",
    action: "Refund that payment in Square's dashboard (the alert names " +
      "its id and amount), and tell the customer if it was their card. " +
      "bin/nff orders show <id> shows what the record kept.",
  },
  "client.payment_unavailable": {
    means: "A customer's order page could not take a card, or could " +
      "not offer any way to pay and told them to email the order " +
      "instead. A page load alerts once. The where field says why: " +
      "checkout.config (/api/checkout/config failed or named no " +
      "processor), checkout.init (the loading threw, or the card never " +
      "answered in 20 s: the message names what was silent), square.load " +
      "(Square's script would not load or start), or sdks.gone " +
      "(neither the card nor Venmo came up). The square and paypal " +
      "fields give each one's state and load time. A wallet that " +
      "never answers is client.error, never this.",
    action: "Open /order/ yourself. If it pays, it was the customer's " +
      "network or a blocker: one alone needs nothing. If it does not, " +
      "check Square status, then the log for the same minute and " +
      "GET /api/checkout/config. bin/nff errors show maps the stack.",
  },
  "client.error": {
    means: "Not an alert: logged at warn only, never emailed. Something " +
      "on the order page threw or failed where the customer could " +
      "carry on: the card field would not attach, PayPal would not load " +
      "or render, a wallet would not tokenize, or an uncaught error. " +
      "The where field names the place.",
    action: "Query the log (event client.error) for a pattern: the same " +
      "where from many browsers is ours to fix, one browser alone " +
      "rarely is. bin/nff errors show maps the stack to the source " +
      "line.",
  },
  "giftcard.held": {
    means: "A gift card bought on the site was not emailed: its " +
      "recipient's inbox has had 5 cards in the last 24 hours, the " +
      "most the site sends to one. The card is paid for and good, and " +
      "stays held until you send it. This alert comes once a day for " +
      "each inbox as cards are held, and once a day, with how many, " +
      "while any card has been held more than a day.",
    action: "Make sure the cards are wanted, then send each one.",
    steps: [
      "Run bin/nff giftcards list --held. It shows every held card: " +
        "its number, value, send day, how long it has waited, and its " +
        "order.",
      "Open each card's order with bin/nff orders show <order> and see " +
        "who bought the cards and for whom.",
      "If they look genuine, send each card the list shows with " +
        "bin/nff giftcards send <number>. It emails the card now, " +
        "counts nothing, and finishes an order of cards alone.",
      "If they look like abuse, leave them held and refund the " +
        "order with bin/nff orders refund, which voids the cards.",
    ],
  },
  "job.checkout.refused-late": {
    means: "A checkout stopped a day after it began, its payment begun, " +
      "so money may have moved: Square or PayPal may hold a payment for " +
      "an order that was never recorded. Money is never undone by " +
      "guesswork, so the job stopped there. The store credit and gift " +
      "card money it held went back to the customer's account a day " +
      "after the checkout began. If the order is recorded later, that " +
      "money is spent again, and if the customer spent it meanwhile, a " +
      "credit.unspent alert follows. The alert names the order, its " +
      "total, the part paid from the account, and the payment when one " +
      "is known.",
    action: "Look for the payment, then finish the checkout or drop it.",
    steps: [
      "Run bin/nff jobs stuck. It lists the checkout under checkout, by " +
        "its key.",
      "Look in Square, or in PayPal for Venmo, for a payment for the " +
        "order the alert names.",
      "If there is one, run bin/nff jobs resume checkout <key>. It " +
        "records the order and spends the account's money again.",
      "If there is none, run bin/nff jobs drop checkout <key>. Nothing " +
        "was charged, and the account's money is already back.",
    ],
  },
  "job.checkout.unrecorded": {
    means: "Square or PayPal took the customer's payment for an order " +
      "the site could not record. The customer has paid, and the " +
      "account's store credit and gift card money stay held for the " +
      "order. The site tries again every quarter hour.",
    action: "Record the order, or refund the payment.",
    steps: [
      "Run bin/nff jobs stuck: it lists the checkout by key.",
      "Find the payment this alert names in Square, or in PayPal for " +
        "Venmo, and check its amount against the order.",
      "If it matches, run bin/nff jobs resume checkout <key> to record " +
        "it now.",
      "If it does not match, refund it in Square or PayPal, then run " +
        "bin/nff jobs drop checkout <key>. The held money goes back with " +
        "the next jobs run, and the customer can order again.",
    ],
  },
  "job.giftcard-send.no-secret": {
    means: "A gift card is due to be emailed, and the site has no secret to " +
      "make its code from: neither GIFT_CARD_CODE_SECRET nor " +
      "MAINTENANCE_SECRET is set. Nothing was sent. The card is paid " +
      "for and good, and waits until the secret is set. Each card due " +
      "meanwhile raises this alert.",
    action: "Set the secret, then send each card.",
    steps: [
      "Set GIFT_CARD_CODE_SECRET for the site in Netlify, and wait for the " +
        "site to redeploy.",
      "Run bin/nff jobs stuck. It lists each card send waiting this way, " +
        "under giftcard-send, by card number.",
      "Send each card with bin/nff giftcards send <number> --resume. It " +
        "emails the card, and finishes an order of cards alone.",
    ],
  },
  "job.giftcard-send.no-address": {
    means: "A gift card is due to be emailed, and it has no address to go " +
      "to: its recipient's and its buyer's are both gone. Nothing was " +
      "sent. The card is paid for and good, and waits for you. The alert " +
      "names the card and, for one bought on the site, its order.",
    action: "Find the address it should go to, then send it there.",
    steps: [
      "Run bin/nff orders show <order> for the order the alert names. Its " +
        "gift card line holds the address the card was bought for, and " +
        "the order the buyer's email address and phone, unless an account " +
        "deletion cleared them.",
      "If the order has no address for the card, reach the buyer by the " +
        "phone it gives and ask where the card should go. With no order, " +
        "or nobody to reach, leave the card waiting: it stays good, this " +
        "alert does not come again, and bin/nff jobs stuck keeps it listed.",
      "Once you have an address, send the card with bin/nff giftcards send " +
        "<number> --to <email> --resume. It emails the card to that " +
        "address, and finishes an order of cards alone. On production it " +
        "asks you to type the card's number first.",
    ],
  },
  "job.giftcard-send.maybe-sent": {
    means: "A gift card's email was begun by the site before this version, " +
      "and may have gone out with a code the site cannot make again. A " +
      "new code would stop that one, so the site stopped and sent " +
      "nothing. The card is paid for and good.",
    action: "Send the card once more, with a new code.",
    steps: [
      "Run bin/nff jobs stuck. It lists each card send waiting this way, " +
        "under giftcard-send, by card number.",
      "Send the card with bin/nff giftcards send <number> --resume. It makes " +
        "the card a new code and emails it, so the recipient's newest email " +
        "holds the card's one good code and any earlier one stops working.",
    ],
  },
  "job.giftcard-send.secret-changed": {
    means: "A gift card's email may have gone out, its answer lost, and the " +
      "site's code secret has changed since, so the site cannot make " +
      "that email's code again. A new code would stop the one that may " +
      "have gone, so the site stopped and sent nothing. The card is " +
      "paid for and good.",
    action: "Put the secret back if it changed by mistake. If not, send the " +
      "card once more with a new code.",
    steps: [
      "Run bin/nff jobs stuck. It lists each card send waiting this way, " +
        "under giftcard-send, by card number.",
      "If GIFT_CARD_CODE_SECRET was changed by mistake, set it back in " +
        "Netlify, and once the site has redeployed run bin/nff jobs resume " +
        "giftcard-send <number>. The email goes again with the code it may " +
        "already hold.",
      "If it was changed on purpose, run bin/nff giftcards send <number> " +
        "--resume instead. It makes the card a new code and emails it, so " +
        "the recipient's newest email holds the card's one good code and " +
        "any earlier one stops working.",
    ],
  },
  "job.rename.stuck": {
    means: "A customer's email change, or a rename from the CLI, stopped " +
      "partway longer ago than its time allows, and nothing on record " +
      "lets the site finish it by itself. What its steps did stays done, " +
      "and the old address stays closed to sign-in until the job ends.",
    action: "See where it stopped, then run it again.",
    steps: [
      "Run bin/nff jobs stuck to see the rename, its step and its last " +
        "error.",
      "Run bin/nff jobs resume rename <key>, with the key this alert " +
        "names. It goes on from that step.",
      "If that cannot be done, run bin/nff jobs drop rename <key>, which " +
        "lists what its steps did and undoes none of it.",
    ],
  },
  "job.rename.tries": {
    means: "A customer's email change, or a rename from the CLI, failed " +
      "on every try the site allows it, so the site stopped trying. What " +
      "its earlier steps did stays done, and the old address stays closed " +
      "to sign-in until the job ends.",
    action: "Fix the cause, then run it again.",
    steps: [
      "Run bin/nff jobs stuck to see the step and its last error.",
      "Fix the cause the error names: a service down, or a record in a " +
        "state the step did not expect.",
      "Run bin/nff jobs resume rename <key>, with the key this alert " +
        "names. It goes on from that step.",
      "If the rename should not finish, run bin/nff jobs drop rename " +
        "<key>, which lists what its steps did and undoes none of it.",
    ],
  },
  "job.rename.move-refused": {
    means: "A customer's email change, or a rename from the CLI, stopped " +
      "before moving the account's credit: another move or a deletion " +
      "holds one of the two ledgers. The new customer record is written " +
      "and the old one stays, with the credit, orders and links still " +
      "at the old address. Nothing is lost. The old address stays closed " +
      "to sign-in until the job ends.",
    action: "Finish the other move first, then resume the rename.",
    steps: [
      "Run bin/nff jobs stuck and finish the other job it lists for " +
        "either address.",
      "Run bin/nff jobs resume rename <key>, with the key this alert " +
        "names. It moves the rest of the account to the new address.",
    ],
  },
  "job.merge.move-refused": {
    means: "A merge from the CLI stopped before moving the source's " +
      "credit: another move or a deletion holds one of the two ledgers. " +
      "Both accounts are as they were. Nothing is lost.",
    action: "Finish the other move first, then resume the merge. The " +
      "losing address stays closed to sign-in until this merge ends.",
    steps: [
      "Run bin/nff jobs stuck and finish the other job it lists for " +
        "either address.",
      "Run bin/nff jobs resume merge <key>, with the key this alert " +
        "names. It moves the source's account onto the target.",
    ],
  },
  "job.merge.tries": {
    means: "A merge from the CLI failed on every try the site allows it, " +
      "so the site stopped trying. What its earlier steps did stays " +
      "done, and the losing address stays closed to sign-in until the " +
      "merge ends. Once it has frozen both ledgers it cannot be dropped, " +
      "only finished.",
    action: "Fix the cause, then run it again.",
    steps: [
      "Run bin/nff jobs stuck to see the step and its last error.",
      "Fix the cause the error names: a service down, or a record in a " +
        "state the step did not expect.",
      "Run bin/nff jobs resume merge <key>, with the key this alert " +
        "names. It goes on from that step.",
    ],
  },
  "job.merge.source-missing": {
    means: "The account at a merge's source was removed outside the " +
      "merge while it ran. The merge has ended: finished at the target " +
      "if it had begun, or with nothing moved if it had not. The note " +
      "says which, and what was not carried.",
    action: "Nothing more to run, and nothing waits on the farm.",
    steps: [
      "A Resend contact not carried stays as its person left it, and a " +
        "withdrawal there already holds at the target.",
      "A Square customer not carried keeps its payments, so a refund of " +
        "an order now at the target still finds its payment. When the " +
        "note names the source's Square customer, merging it into the " +
        "target's in Square is optional.",
    ],
  },
  "job.deletion.merged-away": {
    means: "The farm merged this account into the target this alert " +
      "names before its deletion could run. Nothing was deleted, the " +
      "customer has had no email, and the address stays closed to " +
      "sign-in until the deletion ends.",
    action: "Ask the customer whether to delete the merged account.",
    steps: [
      "Ask the customer whether to delete the merged account.",
      "If so, run bin/nff customers forget <target> --apply, which sends " +
        "the final email.",
      "Either way, run bin/nff jobs drop deletion <key>, and if the " +
        "merged account stays, tell the customer by hand.",
    ],
  },
  "job.deletion.no-secret": {
    means: "An account's deletion needs new gift cards for the account's " +
      "gift card money, and neither GIFT_CARD_CODE_SECRET nor " +
      "MAINTENANCE_SECRET is set, so the site cannot make them. Nothing " +
      "was deleted, and the address stays closed to sign-in until the " +
      "deletion ends.",
    action: "Set the secret, then run the deletion again.",
    steps: [
      "Set GIFT_CARD_CODE_SECRET as docs/secrets.md says, and wait for " +
        "the site to redeploy.",
      "Run bin/nff jobs resume deletion <key>, with the key this alert " +
        "names.",
    ],
  },
  "job.deletion.secret-changed": {
    means: "The code secret changed after this deletion may have emailed " +
      "its codes, so the site stopped rather than replace them. The " +
      "cards are good, and the address stays closed to sign-in until the " +
      "deletion ends.",
    action: "Put the secret back if it changed by mistake, then run the " +
      "deletion again.",
    steps: [
      "Run bin/nff jobs stuck. It lists this deletion under deletion, by " +
        "key.",
      "If GIFT_CARD_CODE_SECRET changed by mistake, set it back in " +
        "Netlify and wait for the redeploy.",
      "Run bin/nff jobs resume deletion <key>. With the secret set back, " +
        "the email goes again with the same codes. Otherwise the " +
        "deletion stops each card's old code, makes a new one and emails " +
        "the new codes once.",
    ],
  },
  "job.deletion.stuck": {
    means: "This deletion stopped before it closed the account's ledger, " +
      "and no record holds its address, so the jobs cannot finish it.",
    action: "See where it stopped, then run it again with the address.",
    steps: [
      "Run bin/nff jobs stuck for its step and last error.",
      "Run bin/nff customers forget <email> --apply --resume with the " +
        "address you asked to delete.",
      "If it should not finish, run bin/nff jobs drop deletion <key>.",
    ],
  },
  "job.deletion.host-cleared": {
    means: "A buying group's host deleted their account, so <group> has " +
      "no host. Its round rewards wait until it has one.",
    action: "Set a new host for the group.",
    steps: [
      "Run `bin/nff groups set <group> host=<email>` with the new host's " +
        "email address.",
      "The next jobs run settles any reward that waited.",
    ],
  },
  "job.deletion.tries": {
    means: "An account's deletion failed on every try the site allows it, " +
      "so the site stopped trying. What its earlier steps did stays " +
      "done, and the address stays closed to sign-in until the deletion " +
      "ends.",
    action: "Fix the cause, then run it again.",
    steps: [
      "Run bin/nff jobs stuck to see the step and its last error.",
      "Fix the cause the error names: a service down, or a record in a " +
        "state the step did not expect.",
      "Run bin/nff jobs resume deletion <key>, with the key this alert " +
        "names. It goes on from that step.",
      "If the deletion should not finish, run bin/nff jobs drop deletion " +
        "<key>, which lists what its steps did and undoes none of it.",
    ],
  },
  "job.rename.stale-mark": {
    means: "A rename cut short before the base left its new account " +
      "marked, and the old address now holds another account or none. " +
      "Or a stopped run of a rename the farm dropped wrote the new " +
      "account as it was dropped, and both addresses hold one. Nothing " +
      "was moved, and the mark is cleared. The old address's " +
      "newsletter contact and Square customer were never moved.",
    action: "Check whose the old address is now, and finish the rename " +
      "by hand only for the same person.",
    steps: [
      "Run bin/nff customers list and find the accounts whose addresses " +
        "match the two this alert masks (their first and last three " +
        "characters).",
      "If an account at the old address is the same person's, finish " +
        "with bin/nff customers merge <old> <new> --apply.",
      "Change the old address to the new one in Resend and in Square " +
        "only where the contact is this person's.",
      "If bin/nff jobs stuck still lists a rename under the key this " +
        "alert names, run bin/nff jobs drop rename <key>. A rename the " +
        "farm dropped already needs nothing more.",
    ],
  },
  "rounds.no_host": {
    means: "A round's reward for <group> is due, and the group has no " +
      "host on record, so the reward waits. Nothing was granted or lost.",
    action: "Set the group's host.",
    steps: [
      "Run `bin/nff groups set <group> host=<email>` with the host's " +
        "email address.",
      "The next jobs run settles the reward.",
    ],
  },
  "rename.mark_cleared": {
    means: "A rename cut short before the base left its new account " +
      "marked, and the old account is gone. The mark is cleared and " +
      "nothing else was moved. The old address's newsletter contact and " +
      "Square customer were never moved.",
    action: "Set the newsletter contact and Square customer right by " +
      "hand, only where they are this person's.",
    steps: [
      "Run bin/nff customers list and find the account whose address " +
        "matches the one this alert masks (its first and last three " +
        "characters).",
      "Change the old address to that one in Resend and in Square only " +
        "where the contact is this person's.",
    ],
  },
  "giftcard.notice_failed": {
    means: "The farm's notice of a new order did not send, and it " +
      "carried the PDF of each printed gift card to pack with the " +
      "order. The order is paid and its cards are good, but the farm " +
      "has nothing to print.",
    action: "Run the command the alert gives for each card: it makes the " +
      "card a new code and emails its PDF to the farm. Print it and pack " +
      "it with the order named.",
  },
  "giftcard.refund_used": {
    means: "A refund made in Square's dashboard or PayPal gave back " +
      "money for a " +
      "gift card someone had already used: added to an account or spent " +
      "at the stall. The card stays good, so its value went out twice.",
    action: "The alert names the card and the amount to recover. Settle " +
      "it with the buyer, or void what is left of the card with bin/nff " +
      "giftcards void if that is fair. Refund gift card orders with " +
      "bin/nff orders refund, which keeps a used card's value back.",
  },
  "mail.failed": {
    means: "An email could not be sent: to a customer or the farm about " +
      "an order, or a contact-form message to the farm. Any order and " +
      "its record are fine; the email is not. A contact message is kept " +
      "(messages/<id> in the customers store), and its writer was told " +
      "it did not send.",
    action: "Check Resend status and the daily quota (100 on the free " +
      "plan). The failing send is logged with the template name and the " +
      "order or message id. Resend an order's email with bin/nff or from " +
      "the order page once mail works; for a contact message, write back " +
      "to its sender.",
  },
  "square.record_failed": {
    means: "A Venmo payment was captured but its Square order and " +
      "external tender could not be made: for a new order, or for the " +
      "difference a customer paid by Venmo when changing one. The order " +
      "is recorded and the customer is fine; the Square dashboard does " +
      "not show that payment yet.",
    action: "For a new order the jobs try again every run (squareSynced " +
      "in the report); if square.missing shows up in the invariants a " +
      "day later, check SQUARE_ACCESS_TOKEN and Square status. For a " +
      "change, nothing retries: record the difference in Square by hand.",
  },
  "square.edit_failed": {
    means: "A customer's change to a paid order went through and is " +
      "recorded, but Square's fulfillment could not follow it, so what " +
      "Square shows to pack or where is out of date. The order is " +
      "flagged squareOutOfSync.",
    action: "Pack from bin/nff orders show <id>, not from Square. Check " +
      "Square status and the log (event square.update_failed), then fix " +
      "the fulfillment in the Square dashboard by hand. When the step " +
      "is cancel, the new order already holds the change and the " +
      "record's square.oldFulfilmentOrderId names the order whose " +
      "fulfillment is still open: cancel that one.",
  },
  "square.complete_failed": {
    means: "An order was fulfilled and the record says so, but Square " +
      "could not be told, so the order stays open there. The order is " +
      "flagged squareOutOfSync and the farm has its own email.",
    action: "Complete the order in the Square dashboard by hand. The " +
      "log (event square.complete_failed) has Square's answer.",
  },
  "square.cancel_failed": {
    means: "An order was cancelled and its money is back, but Square " +
      "refused to cancel the fulfillment on the Square orders the alert " +
      "names, so Square still shows them open to pack. The order is " +
      "flagged squareOutOfSync.",
    action: "Do not pack it. Cancel the fulfillment on each Square order " +
      "the alert names in the Square dashboard by hand. The log (event " +
      "square.fulfilment_cancel_failed) has Square's answer for each.",
  },
  "square.refund_failed": {
    means: "A refund made in PayPal could not be repeated on the Square " +
      "copy of the Venmo payment. The customer has the money back and " +
      "the order records the refund; only Square's books disagree.",
    action: "In the Square dashboard, refund the same amount on that " +
      "Venmo payment so Square agrees with PayPal. Its tender is " +
      "external, so no money moves. The alert names the order and the " +
      "PayPal refund.",
  },
  "venmo.amount_mismatch": {
    means: "PayPal captured a different amount than was asked: the " +
      "order's total, or for a change to an order, the difference. The " +
      "order is recorded as paid all the same.",
    action: "bin/nff orders show <id>, compare with the capture in " +
      "PayPal, and refund or charge the difference by hand.",
  },
  "pass.used_twice": {
    means: "A paid order came in with a single-use pass that another " +
      "order had already used up, so one code covered two orders under " +
      "the delivery minimum or with no fee. Both are recorded as paid.",
    action: "bin/nff orders show <id> for both orders, then bin/nff " +
      "passes list for the code; charge the second order's fee or " +
      "cancel it by hand if the farm did not mean to allow it, and " +
      "revoke the code.",
  },
  "credit.moving_stuck": {
    means: "A customer's store credit and gift card money have been " +
      "frozen for more than an hour: a move that stopped after its " +
      "credit was copied, named by its job and key, or a move frozen " +
      "before the resumable jobs base. A merge, an email change or a " +
      "rename otherwise finishes itself on the base and raises its own " +
      "job.merge.* or job.rename.* alerts. Nothing is lost, but the " +
      "customer cannot spend it. Once per move, the alert names the " +
      "target, masked, with the job and the key for a copied move, " +
      "or both addresses, masked, for one frozen before the base.",
    action: "For an alert that names a job and a key, run bin/nff jobs " +
      "heal <job> <key>, which finishes the move from the two ledgers " +
      "alone. For one that names neither, bin/nff groups credit <email> " +
      "shows the ledger as moving: run the move again, bin/nff " +
      "customers merge <from> <into> --apply for a merge or bin/nff " +
      "customers rename <old> <new> --apply for a rename.",
  },
  "credit.unspent": {
    means: "A buying group member's order (#471) was recorded with a " +
      "credit tender, but the member's ledger held less than that by " +
      "the time the money was in (an order the jobs finished, or an " +
      "earlier attempt found paid): the credit is on the order and not " +
      "off the ledger. The order is recorded as paid all the same.",
    action: "bin/nff groups credit <email> and bin/nff orders show <id>; " +
      "if the member spent that credit on another order too, charge " +
      "or refund the difference by hand.",
  },
  "refund.failed": {
    means: "Square reports a refund FAILED or REJECTED, or PayPal a " +
      "Venmo refund FAILED or CANCELLED: the customer did not get that " +
      "money back. A refund from bin/nff is marked so on the order and " +
      "no longer counts as refunded; one made in the Square dashboard " +
      "was never recorded. The webhook raises it as it happens; the " +
      "daily refund check raises what the webhooks missed.",
    action: "Look up the refund in Square or PayPal for the reason " +
      "(often a card or account that has closed). Refund again with " +
      "bin/nff orders refund <id>, or pay the customer another way and " +
      "tell them.",
  },
  "refund.unrecorded": {
    means: "Square or PayPal took a refund and the order's record " +
      "could not be written to say so (the store failed, or the record " +
      "was changing too fast to save). The money is back with the " +
      "customer, but the order still shows it owed. The processor's " +
      "webhook records it in the end.",
    action: "Do not refund it again. Look the order up with bin/nff " +
      "orders show <id> in a few minutes: once the webhook has recorded " +
      "the refund it shows it. If it never does, look the refund up in " +
      "Square or PayPal by the id in the alert and note it on the " +
      "order.",
  },
  "refund.stalled": {
    means: "A refund made five or more days ago has still not " +
      "settled, or has no Square or PayPal id to check it by. The " +
      "customer was told it takes a few days. Raised once per refund.",
    action: "Look up the refund in Square or PayPal. If it is still " +
      "pending there, ask their support why. If it is not there at " +
      "all, refund again with bin/nff orders refund <id>. " +
      "bin/nff refunds check lists every refund still waiting.",
  },
  "webhook.rejected": {
    means: "Square, PayPal or Resend sent a webhook this site refused: " +
      "its secret is not set here (unconfigured), its timestamp is too " +
      "old (stale, Resend only), or it was signed and the signature did " +
      "not verify (mismatch). Scanners send no signature, so a signed " +
      "delivery that fails means a wrong secret, and the refunds, " +
      "payment updates or unsubscribes it carried were dropped. An " +
      "unsigned POST is only logged.",
    action: "Check the provider's secret on Netlify for this context: " +
      "Square, SQUARE_WEBHOOK_SIGNATURE_KEY (and SQUARE_WEBHOOK_URL, the " +
      "URL Square signs with); PayPal, PAYPAL_WEBHOOK_ID and the client " +
      "id and secret; Resend, RESEND_WEBHOOK_SECRET. Compare it with the " +
      "provider's webhook settings, set it, redeploy, then resend a " +
      "test event from the provider. The log (event webhook.rejected) " +
      "has every refusal.",
  },
  "pickup.lapsed": {
    means: "A Venmo payment approved on the order page was finished by " +
      "the jobs after its pickup time had left the schedule. The order " +
      "is paid and booked for that time.",
    action: "Keep the time if you can be there. If not, cancel it with " +
      "bin/nff orders cancel <id> --reason <why> (or --reason-text " +
      "\"...\"), which refunds it.",
  },
  "jobs.errors": {
    means: "An order's work in the 15-minute run threw. The rest of the " +
      "run finished. The report lists the order and the step.",
    action: "bin/nff orders show <id>; the error names the step. Fix the " +
      "record or the code.",
  },
  "jobs.invariants": {
    means: "The run finished but the records are not in the state a " +
      "healthy run leaves them. Each violation names its rule and its " +
      "order, or for stock.hidden a SKU Square counts above 0 that the " +
      "order page won't sell (archived or inStock false), with why and " +
      "the count (told once per SKU and count).",
    action: "Read the rule in the runbook; each names what should have " +
      "happened to that order. For stock.hidden, correct the count in " +
      "Square or the entry in data/catalog.json; bin/nff stock hidden " +
      "shows them all.",
  },
  "member.square_refused": {
    means: "Square refused for good to set a member code as the " +
      "reference_id of the member's Square profile: a bad token, or a " +
      "request it will not take. The jobs won't try that code again. " +
      "The alert names the code and Square's error, once per code.",
    action: "bin/nff members show <code> names the member and the " +
      "entry. Fix the cause, then bin/nff members mint <email> sets it " +
      "and ends the entry.",
  },
  "member.square_retrying": {
    means: "A member code minted on the site has failed to reach Square " +
      "four times or more (Square or the network was down), or the jobs " +
      "run's member codes step itself threw. It runs after the " +
      "heartbeat, so this is not jobs.errors. The jobs keep trying, " +
      "waiting up to a day between tries.",
    action: "Check Square's status. bin/nff members show <code> names " +
      "the last error, and bin/nff members mint <email> tries now.",
  },
  "jobs.crashed": {
    means: "The run itself threw before it could do its work. This is " +
      "the one that also stops the heartbeat.",
    action: "The log has the stack (event jobs.crashed). Fix and " +
      "redeploy; the next run catches up.",
  },
  "backup.failed": {
    means: "The nightly backup export did not reach the R2 bucket: a " +
      "BACKUP_ variable is unset or wrong, the store could not be " +
      "read, or R2 refused the upload. The Backup check pushes too. " +
      "Last night's copy is still in the bucket; tonight's is missing.",
    action: "The error names the cause (and the log, event " +
      "backup.failed). Fix the variable or the token, then take a copy " +
      "now with bin/nff --production export. A Backup check that goes " +
      "down with no alert means the run never started: check the " +
      "function's schedule in Netlify.",
  },
  "alert.test": {
    means: "Someone ran bin/nff alert test. Nothing is wrong. It went " +
      "through the same path as a real alert, past the hourly limit, " +
      "so this email and a down-then-up push on the phone prove both " +
      "channels work.",
    action: "Nothing, if the phone buzzed too. If it did not, check the " +
      "Alerts check's integrations in Healthchecks.",
  },
  "function.crashed": {
    means: "A site function threw an exception nothing in it caught, " +
      "so whoever called it got Netlify's bare 500. The alert names " +
      "the function, the path and the error, with the top of the stack. " +
      "One is sent an hour for each function.",
    action: "Read the stack in the alert or the log (event " +
      "function.crashed, by function). If it is the order or payment " +
      "path, check bin/nff orders list for an order that half happened. " +
      "Fix and redeploy; a POST to /api/staging/throw on staging raises " +
      "one on purpose.",
  },
};
