# Exclusive rate: design

Status: **approved and built 2026-12-27, with the changes in section 9.** Where the two
disagree, section 9 is right, and sections 10 and 11 override both. Built in the four steps of section 7.

A guest takes the whole resort at one price per night. Rooms are recorded
but never priced or printed. Extra guests are charged by bracket, per night.

## Summary

| Question | Proposal |
|---|---|
| Where "exclusive" lives | `RatePlan.kind`, as you expected. Exclusive and room plans must never compete for the same night. |
| Where the nightly price attaches | A new table, `BookingNight`, one row per booking per night. |
| Brackets | An ordered ladder per plan. The last step must say "and above" or "stop here". |
| Capacity changes mid-stay | Past nights never change. From tonight on, a new bracket is proposed with the numbers and needs a confirmation. |
| Switching between room and exclusive billing | Refused while any room or exclusive charge is posted. Free when nothing is. |
| Receipt | One line per distinct nightly rate, and one per bracket. |

Three findings need your attention first.

**1. "One line" and "a price someone configured" can conflict.** A stay over
weekday and weekend nights at two exclusive rates has no single honest unit
price. I propose one line per rate, the rule every other line follows. A
stay at one rate prints exactly one line.

**2. Pre-arrival booking marks rooms Occupied at once, whatever the dates.**
An exclusive booking for next month would lock every room today. Because the
exclusive price doesn't depend on rooms, I propose letting an exclusive
booking be created with no rooms, and assigning them on arrival.

**3. A booking takes at most 10 rooms at once.** That limit has to go for
exclusive bookings, with a "Select all Ready rooms" button.

## 1. The plan

I agree: `RatePlan.kind`, `ROOM` (default) or `EXCLUSIVE`. An exclusive plan
keeps its dates and weekdays and has one price, `exclusiveRate`, on the plan
itself. It has no per-room-type rates.

**The two kinds must be separate pools.** Today the most specific plan for a
date wins for every booking. If an exclusive "July" plan joined that contest
it would win July for ordinary guests too, and each would be refused with
"no rate set for R01". So a room booking only ever looks at room plans, and
an exclusive booking only at exclusive plans. Inside each pool the rules are
unchanged: date range, then weekdays, then newest, with ties shown.

**A booking is exclusive when its own plan is.** No second flag that could
disagree with the plan. For that to be safe, a plan's kind can't be changed
after it is created.

## 2. Where the nightly price attaches

| Option | Verdict |
|---|---|
| Make the room optional on `RoomNight` | No. The unique key (room, date) is what stops a night being charged twice, and Postgres doesn't apply it to rows with no room. Every reader of the table would also need to know about the exception. |
| Attach the price to one "main" room | No. Moving or releasing that room would move or drop the price of the whole resort. |
| **New table, `BookingNight`** | **Yes.** Unique on (booking, date). |

`BookingNight` holds the date, plan, price, whether it was picked or typed,
the reason, and the charge it is on, as `RoomNight` does. It also holds the
bracket: extra guests, capacity that night, band and price.

An exclusive booking has no `RoomNight` rows at all, so nothing can price
its rooms by accident.

**Charges.** A new charge source, `EXCLUSIVE`, on the booking. Reusing `ROOM`
would make existing code look for a room that isn't there. The step that
turns nights into charges is one function today, `syncRoomCharges`. I would
pull its core out and use it for both, not write a second version: it holds
the rules on receipted charges, typed prices and history that took several
rounds to get right.

## 3. Brackets

`RatePlanBracket`: plan, from, to, price per night.

- The ladder is saved as a whole. It must start at 1 and have no gaps or
  overlaps, so there is never a guest count nobody priced by accident.
- **The top is explicit.** The last step has no upper number. The screen
  makes him choose: **"and above"** (the price covers everyone beyond), or
  **"stop here"**. With "stop here", a larger group is refused with the
  highest band named, and the cashier can type a price with a reason.
- A plan with no ladder leaves extra guests unbilled, with a warning, as a
  missing extra-person rate does now.
- Each night uses the ladder of its own plan, so a weekend can charge
  different brackets.

**Guests** are counted for the whole booking, in one field. `Booking.pax`
already exists and is unused. Guest counts per room are ignored.

**Capacity** is the sum of the room types' capacity for the rooms held that
night, the same figure extra-person billing uses. (`Unit` also has its own
capacity column, which billing has never read.)

## 4. When capacity changes mid-stay

Adding, moving or releasing a room changes capacity. The nightly price
doesn't move. The bracket might.

- **Nights before today, and receipted nights, never change.**
- From tonight on, the bracket is worked out again. If it is different,
  nothing is charged until the cashier sees the old and new amounts and
  confirms. If it is the same, the room change just happens.
- **The guest count is asked for in that same step.** When a family checks
  out early, capacity falls, but so does the number of guests. Without
  asking, giving up a room would put the bill up.
- The cashier can keep the current bracket.
- The final check-out has no nights left, so it never triggers this.

## 5. What each existing feature does

| Feature | For an exclusive booking |
|---|---|
| Uncharged-room notice (decision 52) | Never lists rooms. It counts nights not charged on the booking. Rooms read "Included in the exclusive rate". |
| `findPostedRoomCharge` | No longer exists; decision 58 replaced it with `loadRoomFolios`. That reads charges by room, so it finds none here, correctly. |
| Moving a guest | No split. The room changes, and section 4 applies. |
| Assigning another room | No room charge is posted. Section 4 applies. |
| Changing the checkout date | One date for the whole booking, moving every room together. Same confirmation as now. The per-room button is hidden. |
| One room leaving early | Check that room out. Section 4 applies. |
| Changing one night | Same choices: another exclusive plan, a typed price with a reason, or automatic. |
| Override, plan price, revert, delete | Work as now, on the exclusive line or the bracket line. |
| Discount for an unavailable room | Existing discount, no change. It is saved when the receipt is issued, not before, so the cashier adds it at that point. |
| Restaurant, amenities, payments, refunds | No change. |

**Switching plans.** Exclusive to exclusive re-prices, as room plans do now.
Between room and exclusive billing I would refuse while anything is charged:

> Take the room charges off first, then switch to an exclusive rate.

Converting would have to discard typed prices, picked nights and agreed
rates across every room, which is the silent money change we have been
removing. With receipts issued, they are voided first. To keep it practical
for ten rooms, one "Take all room charges off" button, with a confirmation.

**Late arrivals under the same booking number.** A second check-in makes a
separate booking, which today would be charged per room and print on the
same receipt. I would refuse it and point the cashier to "Assign another
room" on the exclusive booking.

## 6. The receipt

Three weekday nights, 14 guests over capacity:

| Items | Price | Quantity/Days | Total |
|---|---|---|---|
| Exclusive use — Weekdays | 80,000.00 | 3 | ₱240,000.00 |
| Extra guests, 11–20 | 9,000.00 | 3 | ₱27,000.00 |

Amounts are examples. Every unit price is one he configured. The band is
named; the open top prints as "Extra guests, 21 and above".

Check-in, check-out and nights come from the booking's own dates and nights,
not from its rooms, so a room released early can't shorten the stay or
print a "no room held" note.

## 7. Building it

1. Plan kind, price and ladder, with the setup screen. Pools separated.
   Nothing can be booked on it yet.
2. `BookingNight` and charging: create, one night, checkout date, revert.
3. Room changes and brackets, plan switching, late arrivals.
4. Billing screen, booking form, receipt.

New tables and columns only; no existing row changes meaning, and room
bookings bill exactly as they do now. Each step runs the existing room
tests unchanged, plus the money scenarios on real Postgres.

## 8. Questions for the client (answered, see section 9)

1. **Two rates in one stay:** is one line per rate right, for example
   "Weekdays × 2" and "Weekends × 1"?
2. **The top of the ladder:** does his highest band cover everyone above it,
   or should a larger group be refused?
3. **Do children count** as extra guests?
4. **Do cottages count** toward capacity? They are bookable, but nobody
   sleeps in them.
5. **Booking ahead with no rooms assigned** until arrival: does that match
   how he takes these bookings?
6. **Exclusive day tours:** wanted? This design covers overnight only and
   refuses day tours.

## 9. Changes on approval

**Client's answers.** One line per rate. The top of each ladder is his choice
per plan. Children count like adults. Cottages add no capacity but are part
of the exclusive booking. Booking ahead with no rooms is right. Overnight
only: an exclusive day tour is refused by name.

**The guest count has its own column,** `Booking.exclusiveGuests`, not the old
`Booking.pax`. A booking has a whole-booking count or per-room counts, never
both:

- An exclusive booking is refused if per-room counts are sent with it, and a
  room's count can't be set on one later.
- Switching a room booking to exclusive moves the counts into the one field
  and clears them on the rooms.
- Switching back clears the one field, and the rooms' counts are entered again.

**No rooms means no capacity, not zero capacity.** Until a room is assigned,
the nightly price is charged and extra guests are not, and the screen says
so. Otherwise every guest of a booking made ahead would be "extra". Rooms are
assigned together in one step for the same reason.

**Other bookings on the same nights are not checked.** An earlier version
warned about rooms held by others and refused two exclusive bookings on one
night. Both were removed (spec.md §13 decision 82): the resort's website owns
availability, and the cashier checks it before giving out a room.

**The nightly price and the extra-guest step are separate charges,** not a
charge with a line under it. If the step hung off the nightly price, a step
that changed mid-stay would print "Exclusive use" twice at the same price.
It also means extra guests can still be billed on arrival when the nightly
price is already on a receipt.

**The guest count is asked for whenever capacity changes,** even if the
bracket would come out the same on the old count. The old count is what makes
it look the same.

## 10. Correction: the plan includes a number of guests

The client: "for exclusive the default number of pax is 100 pax. That is the
base number of pax for the exclusive rate." (spec.md §13 decision 84)

Extra guests are those above the plan's `includedGuests`, each night against
the plan pricing that night. Rooms are occupancy only. This replaces
"Capacity" in section 3, all of section 4, and in section 9 the paragraphs on
no rooms meaning no capacity and on asking for the guest count when capacity
changes. Whether cottages add capacity no longer matters to anything.

## 11. Correction: the steps add up

The client: "109 pax will charge extra 5000 since it falls under 1–10, but 111
pax will charge 10000 since it fills under 1–10 5000 and 11–20 5000." (spec.md
§13 decision 86)

A group pays every step from the first to the one it reaches, each at its own
price and on its own line. Wherever this document speaks of "the bracket" of a
night, read all the steps reached. Each is stored in `BookingNightBand` with its
own charge, and is priced by hand or deleted on its own.
