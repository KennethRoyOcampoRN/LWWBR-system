# Void reasons and replacing a booking: design

Status: **proposed, not built.** Questions are in section 9.

## 1. What was checked

| Question | Answer |
|---|---|
| How many ways can a receipt be voided? | **Two**: the Void form, and Void and reissue. Both write one text field, `voidReason`. |
| What do reports say about voids? | Only a count, in the summary and by-cashier reports. It is counted on the day the receipt was **issued** and against the person who **issued** it. Nothing shows who voided or why. |
| Does cancelling refuse when a receipt exists? | **No.** It goes through and says nothing, and the receipt stays valid. |
| Can a checked-in booking be cancelled? | **No.** Checked in leads only to checked out. |
| What happens today with a number already in use? | If both are billed per room, **the second is added with no warning** and they share a bill. It is refused only when one is exclusive. |
| Is there an honest reason to use a number twice? | **Yes.** A group can arrive in more than one entry under one number. See section 4. |
| Is creating a booking one step in the database? | **No.** The booking, the room statuses and the charges are saved one after another. Cancelling is the same. Replace needs both rebuilt as one step. |
| Who can void? | System Admin, Resort Manager, Ops Safety Supervisor and Cashier. **Admin Head and Admin Staff can enter and check in bookings but can't void.** |

## 2. The void reasons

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
- The receipts detail report gains Reason and Note columns.
- Same access as the other receipt reports.

## 4. A number already in use: what the popup asks

**There have to be two ways forward, not one.** The second half of a group arriving
under the same number is normal, and today it just works. If the only choices were
Replace and Go back, that cashier would be pushed into cancelling the first half.

    11111 is already in use

    Ana Cruz                                       Checked in
    Entered Dec 27, 9:14 AM by M. Santos
    Rooms       R01, R02, R03
    Dates       Dec 27 to Dec 29
    Charges     ₱27,000.00
    Payments    ₱5,000.00
    Receipt     None

    You are entering: Ana Cruz, R01 and R02, Dec 27 to Dec 29

    [Go back]   [Add to this bill]   [Replace this booking…]

- **Go back** has the focus. Enter and Escape both go back. Nothing typed is lost.
- **Add to this bill** is what happens silently today: both stand, on one bill.
- It also shows meals not billed yet, items on loan, a key deposit and prices agreed by
  hand, when there are any.
- **More than one booking under the number**: each is listed, each with its own Replace.
- It appears on both forms that take a number: pre-arrival on Cashier, and Check in on
  Units.

| What the number already has | What happens |
|---|---|
| Only cancelled bookings or no-shows | No question. It is entered (decision 94). |
| A booking not yet arrived, or checked in | The popup. |
| A stay with any room already checked out | The popup **without Replace**. That stay happened. Add to the bill, or go back and use another number. |
| An exclusive booking, or an exclusive one being entered over rooms | **Refused with an explanation, as now.** To correct an exclusive booking: cancel it, then enter it again. |

## 5. Replacing

**Step 1. Which is it?** Neither is chosen beforehand:

- **Same guest, entered wrong.** Payments, meals and other extras move to the new
  booking. Rooms are priced again.
- **That guest cancelled.** Everything stays behind and the deposit is forfeited, as in
  decision 94.

This matters because of the money. The client's forfeit rule is for a cancellation. A
guest whose number was mistyped hasn't cancelled, and without this question their
₱5,000 would vanish from the bill and be asked for again.

**Step 2. What will happen**, in amounts, above the button:

    Ana Cruz's booking will be cancelled.
    R03 will be released. R01 and R02 go to the new booking.
    ₱27,000.00 of room charges will be removed. The new ones come to ₱18,000.00.
    ₱5,000.00 of payments will move to the new booking.

    [Go back]   [Replace Ana Cruz's booking]

**If the guest names differ**, a line in red says so: "This booking is for **Ana Cruz**.
You are entering **Ben Reyes**." The button stays off until the cashier ticks "Ana Cruz
is not staying under this number". Names are compared ignoring capitals and spaces, so a
spelling correction also asks. That is a small cost for the case this must catch.

## 6. When a receipt has been issued

- The popup shows its number and amount, and **Replace is off**: "Receipt 11111-12272026-01
  must be voided first. The guest may be holding it."
- **Void receipt…** opens the ordinary void form there: take back the copy, choose a
  reason, see what is lost (decision 91). Nothing is chosen for the cashier.
- Then the popup reads the booking again and Replace becomes available. It is a second,
  separate click.
- Stopping in between leaves the receipt void and the booking untouched, and the popup
  says so.
- A receipt that also covers another booking of the group names that booking.
- **Someone who can't void** is told: "Ask a cashier or manager to void it."

## 7. Cancelling, outside the popup

- **Receipt issued**: same rule. Void it first, with a reason, then cancel.
- **After check-in**: becomes possible, as the client asked. It asks whether the rooms were
  used. Used rooms go to Dirty with a housekeeping ticket, unused ones to Ready. Not
  possible once a room of the booking has checked out.
- **The form says what is lost**: "₱5,000.00 of payments will be forfeited." The buttons are
  "Cancel this booking" and "Keep booking".
- **The reason is saved.** The form asks for one today and it is thrown away. It becomes
  the same kind of list, using the four that fit (wrong number, guest cancelled, room
  changed, wrong details) plus Other. The voids report gets a second table, bookings
  cancelled by reason.
- **Afterwards** the page stops asking for payment and offers "Enter 11111 again".

## 8. How it is made safe

- **One database step**: cancel the old, release rooms, create the new, take rooms, post
  charges, move payments. Any failure, such as a room with no price, undoes all of it.
  Notices to other screens go out only once it is saved.
- **Rooms being kept never pass through Ready**, so nobody can take one in between.
- **What was shown is what is replaced.** The server gets the booking's id and a
  fingerprint of what the popup showed. If a payment, charge or receipt was added since,
  nothing happens and the popup asks again with the new figures.
- **The server decides, not the popup.** A receipt still standing, a room checked out or an
  exclusive booking is refused there too.
- **Two people entering one number at once**: the second gets the question.
- **Nothing is deleted.** The old booking is kept as cancelled, with its reason, who
  replaced it, and a link to the new one.

**Database**: a reason on receipts and on bookings, and "replaced by" on bookings. All
empty for existing rows.

**Build order**: (1) void reasons and the report; (2) cancelling; (3) the popup and
Replace. Each can be deployed alone. Reasons first, since history starts the day they do.

**Tests that matter most**, on Postgres: a failure halfway leaves the old booking exactly
as it was; a payment added while the popup is open stops the replace; a standing receipt
stops it even when the popup is skipped; moved payments count once; a group's second half
can still be added; decision 94's tests still pass.

## 9. Questions

For the client:

1. **Is the list of void reasons right?** Anything missing that staff would click often?
2. **When the same guest was entered wrong, does the money already paid move to the new
   booking?** Proposed: yes.
3. **What does "wrong input" usually look like?** If a guest still in the resort was entered
   under someone else's number, neither Replace nor Add is right: what is needed is to
   **change that booking's number**. The app can't do that today. Proposed: ask first, and
   design it separately if it happens.

For the reviewer:

4. **Should Admin Head and Admin Staff be able to void receipts?** They can enter bookings,
   so they will meet this popup. Proposed: no change. They ask a cashier or manager.
5. **Is "Add to this bill" agreed?** The client didn't mention it, but without it a group's
   second half can't be entered.
