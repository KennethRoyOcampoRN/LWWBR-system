# Void reasons and replacing a booking: design

Status: **built**: void reasons and their report (spec.md §13 decision 95), and deleting a
booking or a payment with the log and its report (decision 96). **Not built**: the popup and
Replace, sections 6 and 7.

## 1. What was checked, before any of this was built

| Question | Answer |
|---|---|
| How many ways can a receipt be voided? | **Two**: the Void form, and Void and reissue. Both write one text field, `voidReason`. |
| What do reports say about voids? | Only a count, in the summary and by-cashier reports. It is counted on the day the receipt was **issued** and against the person who **issued** it. Nothing shows who voided or why. |
| Does cancelling refuse when a receipt exists? | **No.** It goes through and says nothing, and the receipt stays valid. |
| Can a checked-in booking be cancelled? | **No.** Checked in leads only to checked out. |
| What happens today with a number already in use? | If both are billed per room, **the second is added with no warning** and they share a bill. It is refused only when one is exclusive. |
| Is there an honest reason to use a number twice? | **Yes.** A group can arrive in more than one entry under one number. See section 6. |
| Is creating a booking one step in the database? | **No.** The booking, the room statuses and the charges are saved one after another. Cancelling is the same. Replace needs both rebuilt as one step. |
| Who can void? | System Admin, Resort Manager, Ops Safety Supervisor and Cashier. **Admin Head and Admin Staff can enter and check in bookings but can't void.** |

## 2. The void reasons (approved by the client)

| Shown to the cashier | Stored as | When |
|---|---|---|
| Wrong booking number | `WRONG_BOOKING_NUMBER` | The number was typed wrong. |
| Guest cancelled | `GUEST_CANCELLED` | The whole booking is off. |
| Room cancelled or changed | `ROOMS_CHANGED` | Three rooms booked, two came. |
| Wrong price or charge | `WRONG_CHARGE` | A rate, quantity or item was wrong. |
| Wrong or missing discount | `WRONG_DISCOUNT` | Such as a senior discount left off. |
| Wrong payment | `WRONG_PAYMENT` | A payment can't be rejected while a receipt shows it, so this void is required today. |
| Wrong name, dates or details | `WRONG_DETAILS` | The money is right, the print is not. |
| Other | `OTHER` | **The note is required.** |
| *Reissued to show payment* | `REISSUED_FOR_PAYMENT` | **Recorded automatically** by Void and reissue. Not offered to click, so it always means that button was used. |

- **One click, nothing chosen beforehand.** A default would become the most common
  reason.
- **The note is optional**, except for Other. It is kept in the existing `voidReason`
  field. For a reissue it still says "Reissued as …".
- **Adding a reason later is safe. Changing what one means is not**, because old voids
  would change meaning with it. A reason no longer wanted is hidden from the form and
  kept in reports.
- **Existing voids keep their text and get no reason.** Reports show them as "Before
  reasons were recorded", never guessed from the wording.

## 3. What reports show

A new report, **Receipts: voids**, for a range of dates:

    Voids by reason, Dec 1 to Dec 31
    Reason                         Voids    Amount voided
    Wrong price or charge             6        ₱84,000.00
    Room cancelled or changed         3        ₱51,000.00
    Reissued to show payment          9       ₱162,000.00
    Before reasons were recorded      4        ₱40,000.00

    By person who voided        (the same two columns)

    Voided at | Receipt | Guest | Amount | Reason | Note | Voided by | Issued at | Issued by

- **Counted on the day of the void**, by the person who voided. The existing reports
  count by issue date, so the numbers can differ. Each will say which it uses.
- "Amount voided" is what the receipts were for, not money lost: most are issued again.
- The client filters in Excel, so the CSV has every column above, plus the booking number.
- The receipts detail report gains Reason and Note columns.
- Same access as the other receipt reports.

## 4. The deletion log

This is the control that replaces everything stricter. A cashier can take ₱5,000, record it,
delete the booking and keep the cash. The client has accepted that, and wants managers to
see it.

### What is written

One row per deletion, in its own table, saved in the same step as the deletion. There is no
deletion without a row. The app has no way to change or remove one.

| Written on the row | Example |
|---|---|
| What was deleted | Booking, one payment, or marked no-show (see "The ways around it") |
| Booking number, guest | 11111, Ana Cruz |
| State, and stay | Booked, not arrived. Dec 27 to Dec 29 |
| Rooms | R01, R02, R03 |
| Entered by, and when | M. Santos, Dec 27, 9:14 AM |
| Every charge | Overnight R01, ₱9,000.00, and so on |
| **Total charged** | ₱27,000.00 |
| **Every payment** | ₱5,000.00, Cash, Downpayment, recorded by J. Santos, Dec 27, 8:40 PM |
| **Total paid, and how much was cash** | ₱5,000.00, of which cash ₱5,000.00 |
| Receipts already voided | 11111-12272026-01, ₱27,000.00 |
| Meals not billed, items on loan, key deposit | None |
| **Reason, note** | Wrong booking number |
| **Deleted by, and when** | J. Santos, Dec 27, 9:14 PM |

- **Copied, not linked.** Names, rooms and amounts are written as they were. Renaming a guest,
  a room or a member of staff later changes nothing here.
- **A refund counts against the total paid.** A rejected payment is listed but not counted.
- **Soft delete.** The booking is marked deleted and disappears from every cashier screen, and
  its payments leave the manager's pending list. Its charges and payments stay in the database
  exactly as they were.
- **The reason is from the same list as voids**, without "Reissued". Other needs a note.

### What the manager sees

A report, **Deleted bookings and payments**, next to the voids report and with the same access:

    Deleted bookings, Dec 1 to Dec 31        By the date of deletion, and who deleted

    WITH PAYMENTS: 2 deletions, ₱8,000.00 paid, ₱8,000.00 of it cash

      ₱5,000.00 cash     deleted by J. Santos, Dec 27, 9:14 PM
      11111, Ana Cruz    R01, R02, R03    charged ₱27,000.00
      Wrong booking number
      ENTERED AGAIN      no booking 11111 since

      ₱3,000.00 cash     deleted by M. Santos, Dec 20, 2:05 PM
      22222, Ben Reyes   R05              charged ₱4,500.00
      Room cancelled or changed
      Entered again      ₱3,000.00 paid on 22222 since

    By person     Deletions with payments     Paid     Of it cash

    NO PAYMENTS: 6 deletions                                          (one line each)

- **Deletions with payments come first**, in their own section, with the amount in red as the
  largest thing on the row. Empty ones are a plain list below.
- **"Entered again" is what separates a correction from missing money.** Both look the same
  when deleted: a payment disappears. A correction is followed by the same number with the
  payment recorded again. It is looked up when the report is opened, never stored on the row,
  and it is a hint: a number typed wrong comes back under a different one.
- **In the CSV**, one row per deletion: Deleted at, Deleted by, What, Booking number,
  Guest, State, Rooms, Arrival, Departure, Total charged, Total paid, Cash, Other methods, Each
  payment, Reason, Note, Entered at, Entered by, Receipts, Entered again, and what was paid on
  the number since.

### The ways around it

A log of deleted bookings alone would miss the first two.

| Route | Before | Now (approved, built) |
|---|---|---|
| **Delete only the payment**, then the now empty booking | Payment history has a Delete button for cashiers. It asks for no reason. The only trace is a raw line in the audit extract. | **The same log**, with a reason, as "one payment", in the With payments section. The booking's own row also lists payments deleted from it earlier. |
| **Cancel or mark no-show** instead of deleting | The booking leaves the cashier's list with its payment. No report shows it. | **Delete replaces Cancel booking**, so there is one action to learn and one log. **No-show is logged too**, and stays a no-show. |
| Record a refund that never happened | Listed for a manager to verify, like any payment. | No change. |
| Never record the payment | Nothing in any system shows it. | Can't be solved here. |

## 5. Deleting a booking

Where Cancel booking is now, at the top of the bill, before or after check-in:

    Delete booking 11111, Ana Cruz?

    R01, R02 and R03 will be released.
    ₱27,000.00 of charges and ₱5,000.00 of payments (cash) will leave your screens.
    This is recorded with your name for the manager.

    Why?   [the reasons]      Note (optional)

    [Keep booking]   [Delete booking]

- **A receipt still standing stops it.** It must be voided first, with a reason.
  "Void receipt…" is offered there. Someone who can't void is told: "Ask a cashier or manager
  to void it."
- **A completed stay can't be deleted**, by the client's decision: the guest stayed and money
  changed hands. That includes a booking with one room already checked out. The message says so
  and points at Void, which is how its bill is corrected.
- **After check-in it asks if the rooms need cleaning.** Yes makes them Dirty with a
  housekeeping ticket, no makes them Ready.
- **Meals not billed and items on loan are named**, because nothing will bill or chase them
  afterwards.
- **Other bookings under the number are not touched**, and are named.
- Afterwards the page offers "Enter 11111 again".

## 6. A number already in use: the popup

    11111 is already in use

    Ana Cruz                                       Checked in
    Entered Dec 27, 9:14 AM by M. Santos
    Rooms       R01, R02, R03
    Dates       Dec 27 to Dec 29
    Charges     ₱27,000.00
    Payments    ₱5,000.00, cash
    Receipt     None

    You are entering: Ben Reyes, R01 and R02, Mar 3 to Mar 5

    ! Different guest: this booking is for Ana Cruz. You are entering Ben Reyes.
    ! Different dates: Dec 27 to Dec 29, and Mar 3 to Mar 5. This number may have been
      used before for someone else.

    [Go back]   [Add to this bill]   [Replace this booking…]

- **The warnings inform. They don't block.** No tick box, and no button is turned off by one.
- **Names** are compared ignoring capitals and spaces. **Dates** warn when the two stays don't
  touch: one ending the day the other starts counts as together.
- **Go back** has the focus. Enter and Escape both go back. Nothing typed is lost.
- **Add to this bill** is what happens silently today: both stand, on one bill.
- **Replace** opens section 5's confirmation, with the reason and what will be lost, and what is
  being entered below it. One more click does both.
- More than one booking under the number: each is listed, each with its own Replace.
- It appears on both forms that take a number: pre-arrival on Cashier, and Check in on Units.

| What the number already has | Add to this bill | Replace |
|---|---|---|
| Only deleted, cancelled or no-show bookings | No popup. It is entered (decision 94). | |
| A booking, checked in or not | Yes | Yes |
| A stay with a room checked out | Yes, with the dates warning | **Refused**: the stay is completed (section 5) |
| Any of these, with a receipt standing | Yes | **After the receipt is voided** |
| Exclusive on either side | **Refused with the explanation, as now.** The two can't share a bill. | Yes, if nothing else is under the number: only one booking is left. |

## 7. Replacing

**Replace is delete and enter, in one step.** It writes the same log row, marked as replaced,
then creates the new booking. Both happen or neither.

**Nothing is carried over.** No payment, deposit or charge moves. The cashier enters again
whatever applies, and the confirmation says so: "₱5,000.00 of payments will not be moved.
Record again what still applies."

## 8. How it is made safe

- **One database step** each for delete and replace: write the log, mark the old one deleted,
  release rooms, and for replace create the new booking, take its rooms and post its charges.
  Any failure undoes all of it. Notices to other screens go out only once it is saved.
- **In a replace, a room being kept never passes through Ready**, so nobody can take it in
  between. With a separate delete, rooms are free until the booking is entered again.
- **What was shown is what is deleted.** The server gets the booking's id and a fingerprint of
  what was on screen. If a payment, charge or receipt was added since, nothing happens and it
  asks again with the new figures.
- **The server decides, not the popup.** A standing receipt is refused there too, and a number
  in use can't be entered without an answer to the question.
- **Two people entering one number at once**: the second gets the question.

**Build order**: (1) void reasons and the voids report, built; (2) delete, with the log and its
report, built; (3) the popup, using the same delete. Then stop.

**Tests that matter most**, on Postgres: no deletion without its row, and no row when the
deletion fails; the row unchanged after the guest, room and staff are renamed; a payment
deleted by itself is logged; a payment added while the popup is open stops it; a standing
receipt stops it even when the popup is skipped; a replace that fails halfway leaves the old
booking exactly as it was; a warning never blocks; decision 94's tests still pass.

## 9. Answered

1. The log's shape: approved.
2. Deleting a single payment: same log, with a reason.
3. Delete replaces Cancel booking. No-show stays a status, because it is an outcome and not a
   mistake, and is logged.
