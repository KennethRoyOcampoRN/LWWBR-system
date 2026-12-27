# Cashier page: making it clear to a first-time user

Status: **approved and built on 2026-12-27** (decisions 87 to 90). The left column is
the wording before, the right column what the screen says now. The layout stays as
the client drew it. Rows are
numbered so they can be argued about by number.

## 1. Two totals

Reproduced on the current build with a ₱26,000 room and ₱12,000 paid:

| Case | Amount due | Draft's "Total Amount Due" |
|---|---|---|
| "Apply this credit to this receipt" unticked | ₱14,000 | **₱26,000** |
| A ₱2,000 item added after a receipt was issued with ₱14,000 owing | ₱16,000 | **₱2,000** |

Decision 66 fixed the payment stranded by a voided receipt, but the same two
figures are still one untick away. In the second case the cashier could collect
₱14,000 too little. The two totals also look the same: same grey box, same size,
same weight.

**Label: "This receipt's total".** Under it, small: "Prints as Total Amount Due.
What the guest owes is at the top."

| Considered | Why not |
|---|---|
| Balance on this receipt | "Balance" is already the client's word for the account ("Running Balance") and for a kind of payment. |
| Left to pay on this receipt | Tells the cashier to collect it, which is the mistake. |
| Due on this receipt | Keeps "due", the word that collides. |

**Weight.** Amount due stays the only large figure. The draft gets a dashed
outline, a "Not issued yet" tag, no grey box and a normal-size total.

The printed receipt doesn't change: "TOTAL AMOUNT DUE" is on the client's own
paper.

## 2. Where this booking stands

One strip above the two top cards, with three parts: **Room, Payment, Receipt**.
Each states a fact worked out from the booking. At most one is marked **Next**.

| Part | Done when | Otherwise says |
|---|---|---|
| Room | Every night of every room is charged | Which rooms, or how many nights, are not |
| Payment | Something is charged or paid, and nothing is due | Paid so far and still due, or waiting for a manager |
| Receipt | Every charge is on a receipt, and no receipt is out of date | How much is not on one yet, or which receipt is out of date |

**Next** is the first of these that applies: charge the room, take the payment,
issue the receipt.

- **It blocks nothing.** Clicking a part goes to that place on the page. It never
  charges, records or issues. Every button works in any order, as now.
- **A payment waiting for a manager is never "Next"** when it covers what is due.
  Marking it would invite the cashier to take the money twice.
- **Next is advice.** A receipt can still be issued with a balance owing, as the
  client does.
- **It replaces the yellow "not yet charged" box** (decision 52), which says the
  same thing. "Not final" beside the figure stays.
- If the totals fail to refresh, the strip hides its amounts, as the summary does.
- Cancelled and no-show bookings have no "Next".

**This exposed a real gap.** If a receipt is issued with ₱14,000 owing and the
guest then pays it, no new receipt can be issued: "every posted charge is already
on one". The only way to give the guest a paper showing it paid is to void the
receipt and issue it again. (Now built: decision 90.) This may be what "after accepting payment I don't know
how to issue new receipt" was about. See question 1.

## 3. Panel buttons

There are **five** buttons, not six, and none shows that it is open. The likelier
cause of "nothing happened" is position: on a 1366 × 768 screen the panel's title
starts 758 pixels down, so only its top edge shows.

- The open button is filled, points up, and joins its panel, which gets the same
  outline and a Close link.
- Opening a panel scrolls it into view.
- Screen readers are told which button is open. Today they aren't.
- "Move" and "Change checkout date" on each room get the same treatment.

**Guest details is already gone.** Since decision 69 (2026-12-25) that button is
"Stay dates". If the client still sees "Guest details", their computer is running
an older version.

**Stay dates is still needed, but its name is a trap.** It changes only what the
receipt prints. Someone extending a stay would reasonably open it, change the
date, and bill nothing extra. Proposed name: **"Dates on receipt"**.

## 4. The word list

"Keep" rows are listed so the list is complete. Decision 22 already replaced
"folio" once; it crept back, so a test will fail if it appears on this page again.

### Words that carry a precise meaning

| # | Now | Proposed | Why |
|---|---|---|---|
| 1 | Revert | **Remove charge** | It sits beside "Charged — ₱26,000.00", so the two read as one thought. What it does and doesn't do is in its confirmation (row 82). |
| 2 | Take all room charges off | Keep | Matches row 1. |
| 3 | Void (receipt) | Keep | The receipt stays on record and its number is never reused. "Delete" would be false. |
| 4 | Delete (charge, payment) | Keep | It is gone from the bill. |
| 5 | Remove (discount) | Keep | Nothing was saved yet. |
| 6 | Override amount | **Change price** | The box changes the price of one, not the amount. The label is wrong today. |
| 7 | Assign room, Assign rooms | Keep | It was once "Add room", which the client read as adding the cost. |
| 8 | Charge room to folio | **Charge this room** | |
| 9 | Rate plan | Keep | The client's own word. |
| 10 | Amount due | Keep | The account, and only the account. |

### Top of the page

| # | Now | Proposed |
|---|---|---|
| 11 | Bill guest; Back to Cashier | Keep |
| 12 | Builds an Acknowledgement Receipt from this booking's running folio. | Charges, payments and receipts for this booking. |
| 13 | Resolve this pre-arrival booking | Has this guest arrived? |
| 14 | Guest checked in | Check in guest |
| 15 | Cancel booking; Mark no-show; Confirm; Cancel | Keep |
| 16 | Reason (optional) for cancelling / marking no-show | Keep |
| 17 | Address; Contact No.; Email; Saving details…; Details saved | Keep |
| 18 | No rooms held; No rooms assigned yet; Whole resort, N guests | Keep |
| 19 | Suggested: …; Switching plan…; no rate for … | Keep |
| 20 | Prices 2 of 3 nights. The rest follow plans for their own dates, or a plan picked for that night. | This plan prices 2 of 3 nights. The others use the plan for their own dates, or one picked by hand. |
| 21 | Use this plan for all nights; Switch to exclusive | Keep |
| 22 | Re-priced under WEEKDAYS | New prices from WEEKDAYS |
| 23 | Charged under WEEKDAYS | Charged at WEEKDAYS prices |
| 24 | Rate plan set to …. No room charges changed.; Total unchanged at … | Keep |
| 25 | Dismiss | Close |
| 26 | Guest credit | Keep (printed on the receipt) |
| 27 | Paid ahead: the guest owes nothing yet, and this comes off the bill as charges are posted. | Paid ahead: the guest owes nothing yet. This comes off the bill as charges are added. |
| 28 | Not final — 1 room not yet charged | Keep |
| 29 | Go to Manage rooms (yellow box) | Replaced by the strip |
| 30 | Charges; Less payments; Less discounts; Plus refunds given | Keep |
| 31 | Plus refunds given, awaiting verification | Plus refunds given, waiting for a manager to verify |
| 32 | … more was paid but isn't counted yet: a manager needs to verify it. | Keep |
| 33 | Discounts of … aren't counted until this receipt has enough charges. | Keep |
| 34 | Amount due is out of date (and its text); Refresh totals | Keep |

### Take Payment

| # | Now | Proposed |
|---|---|---|
| 35 | Take Payment; Amount; Method; Reference No. (optional) | Keep |
| 36 | Kind | Payment for |
| 37 | Downpayment; Balance; Full payment; Refund; Money going back to the guest | Keep |
| 38 | Record payment; Record refund; Refund anyway | Keep |
| 39 | … Cash recorded. It counts now. (and the other results) | Keep |

### Buttons

| # | Now | Proposed |
|---|---|---|
| 40 | Add charge; Add discount; Manage rooms; Payment history | Keep |
| 41 | Stay dates | Dates on receipt |

### Add charge

| # | Now | Proposed |
|---|---|---|
| 42 | Source | Type |
| 43 | Description; Quantity/Days; Price | Keep |
| 44 | Food & beverage; Amenity; Deposit; Damage; Penalty; Other | Keep |
| 45 | Post charge; Posting… | Add to bill; Adding… |
| 46 | Restaurant charges not yet on the folio | Restaurant orders not on the bill yet |
| 47 | Nothing unsettled. | None. |
| 48 | Add to folio | Add to bill |
| 49 | Order … added to the folio: … | Order … added to the bill: … |
| 50 | Could not add this order to the folio. | Could not add this order to the bill. |

### Add discount

| # | Now | Proposed |
|---|---|---|
| 51 | Deduction (column); No deductions. | Discount; No discounts. |
| 52 | Add deduction | Add discount |
| 53 | Label | What the receipt will say |
| 54 | Type; Amount; Edit; Save; Cancel | Keep |
| 55 | Discount (promo), (senior citizen), (PWD) | Keep |
| 56 | Refund / correction | Correction. It lowers the bill and pays nothing out. "Refund" now means only the payment that hands money back. **The Reports column changes too.** Issued receipts keep the wording they were printed with. |
| 57 | Automatic — from a recorded payment, not editable | Payment already recorded |
| 58 | Reason (when editing a discount) | Remove. It is required and then thrown away: nothing saves it. |
| 59 | … off this receipt. It is saved when the receipt is issued. | Keep |

### Manage rooms

| # | Now | Proposed |
|---|---|---|
| 60 | Move a room, assign another, or charge that room's own stay to the folio. | Move the guest, add a room, or charge a room. |
| 61 | Charged to folio (₱…) | Charged — ₱… |
| 62 | 2 of 3 nights charged; Charge remaining nights; Charge the stay | Keep |
| 63 | On an issued receipt — void that receipt to correct it. | On a receipt. Void that receipt to change it. |
| 64 | Overnight / Day tour | Keep |
| 65 | Checkout date (walk-up — not on file) | Checkout date (not given yet) |
| 66 | Guests (for extra-person billing) | Guests in this room |
| 67 | Pick a rate plan above before charging this room.; Enter a checkout date above to see the price. | Keep |
| 68 | Pricing… | Working out the price… |
| 69 | Move; Move to (Ready only); Move guest; Confirm move; Checks out … | Keep |
| 70 | Move without correcting the charge | Move and leave the bill as it is |
| 71 | This move changes the bill (and its lines) | Keep |
| 72 | Change checkout date; New checkout date; Change date; Confirm new date | Keep |
| 73 | Nothing is charged yet, so there was nothing to re-price. | Nothing is charged yet, so no price changed. |
| 74 | Receipted (night) | On a receipt |
| 75 | Charged; Not charged; No plan; (picked); plan price … | Keep |
| 76 | Change; Use this plan; Or type a price; Reason; Set price | Keep |
| 77 | Use automatic rate; back to its automatic rate | Use the plan's price; back to the plan's price |
| 78 | Assign another room to this booking (Ready only); Charge added room as | Keep; Charge it as |
| 79 | No rooms are currently Ready… | Keep |
| 80 | … is charged to the folio. | … is charged. |
| 81 | …'s charges are off the folio.; Room charges are off the folio… | …'s charge is removed. The room is still on this booking.; Room charges removed… |
| 82 | Remove this room's charges from the folio? | Remove …'s charges that are not on a receipt yet? The room stays on this booking. *Only when a price was typed by hand, it adds:* A price typed by hand stays typed: charging the room again uses it. *Or, for a day tour:* The price typed by hand is lost: charging the room again uses the rate plan. |
| 83 | Take every room's charges off the folio? | Remove every room's charges that are not on a receipt yet? The rooms stay on this booking. (The button: Remove all room charges) |
| 84 | Whole-resort panel: Save guests; Guests in total, children included; Included in the exclusive rate; guest count questions | Keep |
| 85 | Whole-resort panel: Charged to folio; … to the folio; … off the folio | Same changes as 1, 61 and 80 to 82 |

### Dates on receipt, Payment history

| # | Now | Proposed |
|---|---|---|
| 86 | Printed on the receipt. Filled in from the booking, so change them only if the receipt should say something else. | Only changes what the receipt prints. To extend or shorten the stay, use Manage rooms, Change checkout date. |
| 87 | Check-in date; Check-out date; No. of nights of stay | Keep |
| 88 | Amount; Method; When; Recorded by | Keep |
| 89 | Kind | Payment for |
| 90 | Balance effect | Counted? |
| 91 | Effective immediately (cash); Effective (verified) | Yes, cash; Yes, verified |
| 92 | Awaiting verification — not yet applied | Not yet, waiting for a manager |
| 93 | Already counted — awaiting verification | Yes, waiting for a manager |
| 94 | Rejected — no effect | No, rejected |
| 95 | Cash counts toward the balance immediately; … | Cash counts right away. Other payments count once a manager verifies them. Refunds count right away unless a manager rejects them. |

### The draft

| # | Now | Proposed |
|---|---|---|
| 96 | Current charges | **Next receipt** |
| 97 | Charges not yet on an issued receipt — this is exactly what the next receipt would cover. | Charges that are not on a receipt yet. |
| 98 | 2 charge(s) ready to receipt. | 2 charges |
| 99 | Nothing to bill yet.; No charges posted yet. | No charges waiting for a receipt. (once; both lines said the same) |
| 100 | Billing No. … | Will be No. … |
| 101 | Items; Price; Quantity/Days; Total; Actions | Keep (the receipt's own words) |
| 102 | Source | Type |
| 103 | Overridden (was ₱26,000.00) | Price changed (total was ₱26,000.00). The figure is the old total, shown beside the price of one. |
| 104 | Overriding …; New price; Confirm override | Change the price of …; New price; Save price |
| 105 | Required — this is what the audit trail records. | Required. It is saved with your name. |
| 106 | Use plan price | Use the plan's price |
| 107 | Remove the manual price and charge the rate plan's price instead? | Drop the typed price and use the rate plan's price? |
| 108 | Delete this charge from the folio? | Delete this charge from the bill? |
| 109 | Unapplied payment credit available | The guest has paid this, and it isn't on a receipt yet |
| 110 | Apply this credit to this receipt | Take it off this receipt (hidden when there is nothing to take it off) |
| 111 | Totals for this receipt | Remove (the heading already says it) |
| 112 | Grand Total | Charges on this receipt |
| 113 | Deductions | Less payments and discounts |
| 114 | Total Amount Due | **This receipt's total** |
| 115 | This receipt is fully covered, but the account still has an outstanding balance of … from other charges or receipts. | This receipt is fully paid, but the guest still owes … for other charges. |
| 116 | Update preview | Refresh totals |
| 117 | Prepared by; Issue receipt; Issuing… | Keep |

### Receipts, and the printed receipt

| # | Now | Proposed |
|---|---|---|
| 118 | Receipts; View; Voided; Confirm void; Grand Total | Keep |
| 119 | No receipts issued yet. | Keep |
| 120 | Voided. Its charges are back in Current charges, and its payments can be used again. | Voided. Its charges are back under Next receipt, and its payments can be used again. |
| 121 | Receipt issued; Print | Keep |
| 122 | Bill another receipt; Back to billing | Back to the bill (both) |
| 123 | Everything on the printed receipt | Keep. It is the client's own paper. |

### Messages sent by the server and shown here

| # | Now | Proposed |
|---|---|---|
| 124 | A receipt can't be issued yet: every posted charge is already on one. | Every charge is already on a receipt. |
| 125 | A receipt can't be issued yet: no charges have been posted. | Nothing is charged yet, so there is nothing to put on a receipt. |
| 126 | … Post the missing charges or lower the discount. | … Add the missing charges or lower the discount. |
| 127 | … is already charged. Revert that charge first. (three messages) | … is already charged. Remove that charge first. |
| 128 | … has no charge that can be reverted. A receipted charge needs its receipt voided first. | … has no charge that can be removed. If it is on a receipt, void that receipt first. |
| 129 | … is already receipted while still in-house — switch refused… | … is already on a receipt, so the plan was not changed. Void that receipt first, or check the room out. |
| 130 | … is already receipted for …; … is still receipted for … | … is already on a receipt for …; … is still on a receipt for … |
| 131 | … Switch refused. | … The plan was not changed. |
| 132 | Manual price of … kept…; Manual extra-person price… | Typed price of … kept…; Typed extra-person price… |
| 133 | Press "Use plan price"… | Press "Use the plan's price"… |
| 134 | Guest count for this room isn't on file — extra-person billing wasn't checked. | No guest count for this room, so extra guests were not charged. |
| 135 | This room has no checkout date on file (a walk-up booking never collects one) — supply one to price this charge. | This room has no checkout date. Enter one to charge it. |
| 136 | Delete the extra charge under Current charges first. | Delete the extra charge under Next receipt first. |
| 137 | A voided charge cannot be overridden / re-priced. | This charge was voided, so its price can't change. |
| 138 | … already on an issued receipt. Void that receipt first. | Keep |

Messages not listed name a date, amount or room in plain words already and stay.

### New wording for an out-of-date receipt (decision 90)

| # | Where | Says |
|---|---|---|
| 139 | On the receipt | This receipt is out of date. The guest has paid ₱14,000.00 that it doesn't show. |
| 140 | On the receipt, after a refund | It shows ₱5,000.00 as paid that has been refunded. |
| 141 | Its button | Void and reissue |
| 142 | The confirmation | Take back the guest's copy of …-01 first. It will be void and shows the wrong amount paid. …-02 replaces it and will say: *charges, discounts, payments, balance left* |
| 143 | Its button | I have the old copy, reissue |
| 144 | Above the new receipt, not printed | This replaces …-01, which is now void. Take back the guest's copy of …-01 before giving them this one. |
| 145 | The ordinary Void form | Take back the guest's copy. Once voided it is no longer good. |

## 5. Questions, answered

1. **A guest pays the balance after the receipt was issued:** void it and issue it
   again showing the full amount paid. Built as decision 90.
2. **Row 1:** "Remove charge".
3. **Row 56:** yes, in Reports too.
