# Stock movement history: design

Status: **proposed, not built.** Questions are in section 8.

Two uses: finding out why a count looks wrong (one item), and reporting what
was used (all items). Both read `GET /stock-movements`, which nothing calls
today, so its response can change freely.

## 1. What was checked

| Question | Answer |
|---|---|
| Are the movement and the increment in one transaction? | **Yes**, and tested on real Postgres through the app's own audited client. When the increment failed, the movement was not kept. Twenty movements at once left the two in step. A mismatch is therefore an anomaly, not routine noise. |
| Does anything delete or edit a movement? | **No.** No code path updates or removes one, and there is no raw SQL. Deleting an item only hides it. The database itself refuses to remove an item or a user that has movements. A person with direct database access still could, and that would show as a mismatch. |
| Which reasons can occur? | `RECEIVE`, `CONSUME` and `ADJUST`. **`TRANSFER` can't**: the API refuses it and items have no location. The filter uses the same shared list as the form, so it won't offer it. |
| Can the owner read stock? | **Yes**: Owner, Resort Manager and System Admin have `stock:read` by default, and Stock Manager has everything. Grants can be edited on the Roles page, so check the live system there. |
| Do movements carry a work order? | **Never today.** The column exists, but nothing fills it in and the form has no field for it. |
| Do the movements add up to `currentQty`? | **Not for most items.** See section 2. |

## 2. The starting quantity is not a movement

"Add an item" writes "Starting quantity" straight into `currentQty` and records
no movement. An item started at 40, then −3 and +10, holds 47 while its movements
add up to 7. Compared as they stand, every item given a starting quantity would
be flagged, and a real discrepancy would be lost among them.

**Proposal:** add `StockItem.openingQty`, set once at creation and never edited.
The check becomes:

    openingQty + every movement = currentQty

- **Not an opening movement.** Any existing reason would distort the report:
  "Received" would count stock that never arrived in that month.
- **Existing items** are filled in from the audit log, which recorded the
  quantity each item was created with. A one-off script does this and lists any
  item it can't fill in.
- **No audit entry** (an item added directly to the database): `openingQty` stays
  empty and the screen says the starting quantity was never recorded. It is never
  worked out backwards from today's figure, which would hide the very mismatch
  being looked for.

## 3. Endpoint

`GET /stock-movements` (`stock:read`)

| Parameter | Rule |
|---|---|
| `from`, `to` | Manila dates, both included. 23:30 on the 31st belongs to the 31st. |
| `stockItemId` | Kept. |
| `reason` | One of the three real reasons. |
| `actorId` | Who logged it. |
| `limit` | 50 by default, 200 at most. |
| `cursor` | Where the last page ended. |

- **An item or a full date range is required.** Without either it is refused, so
  nothing can ask for everything again.
- **Newest first**, with ties settled by id. Paging continues from the last row
  seen rather than by page number, so a movement logged while someone is reading
  doesn't repeat or skip a row.
- **Returns** the rows, the next cursor and the number of matching movements.
- `GET /stock-movements/people` lists who has logged movements, for the filter.
  Stock readers can't necessarily read the user list.
- **Indexes:** (`stockItemId`, `createdAt`, `id`) replaces the one on
  `stockItemId`, and (`createdAt`, `id`) is added.

`GET /stock-items/:id/reconciliation` returns the starting quantity, the sum of
all movements, the stored quantity and the difference. It reads them in one
statement, so a movement logged at that moment can't look like a mismatch.

**Running balance:** worked out by the database over the item's whole history,
before any filter or paging. A page or a filter changes which rows are shown,
never the balance on them. Only returned when one item is asked for.

## 4. Screen one: an item's history

On the Stock page the item's name becomes a button. It opens a panel over the
list, as opening a room does, so the reader stays where they were.

    Bath soap                                             [Close]
    47 pcs now · reorder at 5

    ✓ The records agree. Started at 40, and the movements since come to +7.
      If the shelf holds a different number, something was taken or
      added without being logged.

    [From] [To] [Reason v] [Who v]

    Date and time         Change  Balance  Reason     Who       Note
    Sat, Dec 26, 3:10 PM    +10      47    Received   M. Cruz   Delivery
    Fri, Dec 25, 9:02 AM     −3      37    Consumed   J. Santos Rooms 4, 5
    Starting quantity                40

    [Show older]

- Opens on all dates, newest first, 50 at a time.
- The work order appears under the note when a movement has one.
- The check always covers the whole history, whatever the filters.

When they don't agree, a warning replaces the first message:

    ⚠ The records don't agree. The history comes to 47 pcs, but the stored
      quantity is 45: 2 fewer than was logged. Every movement logged in the app
      changes both together, so this was changed some other way.

The two cases need different answers. A shelf that differs from the app is
missing stock or an unlogged movement. A mismatch inside the app is not, and
counting the shelf again won't explain it.

## 5. Screen two: the stock log

`/stock/log`, linked from the Stock page. Opens on this month to date.

    [From] [To] [Item v] [Reason v] [Who v]             [Export CSV v]

    Totals for Dec 1 to Dec 27
    Item        Unit   Used   Received   Corrected up   Corrected down   Net
    Bath soap   pcs    120    150        0              4                +26

    Movements (312)
    Date and time | Item | Change | Reason | Who | Note        [Show older]

- **Totals cover every matching movement**, not only the page on screen, and
  follow the filters.
- **Used counts "Consumed" only.** Corrections are shown apart, up and down
  separately, because +5 and −5 would otherwise cancel out to nothing. A large
  "corrected down" can be use that nobody logged, which the owner should see.
- **No total across items**: pieces and bottles don't add up.
- **Deleted items stay in the log**, marked "(deleted)". Their stock was used.
- Item names and units are today's. Renaming an item renames its past rows.

**CSV**, through `downloadCsv`, for the same filters and with no page limit: the
totals or the movements, as two files, since they have different columns. The
range is limited to 366 days. Times are in Manila time.

## 6. What does not change

- How movements are logged, except that creating an item also saves
  `openingQty`.
- Roles and permissions.
- The dashboard's low-stock list.

## 7. Building it

1. `openingQty`, the script and the indexes; the endpoint, totals and check.
2. The item history panel.
3. The stock log and CSV.

Deploying needs `npx prisma db push`, then the script once.

Tests that matter most: a balance that is the same on page two as on page one and
with a filter on; a movement either side of Manila midnight; a mismatch reported
with the right sign; an item with a starting quantity *not* flagged; totals that
include rows beyond the first page. The balance and the check run on real
Postgres.

## 8. Questions

1. **Clearing a mismatch.** An adjustment moves the history and the stored figure
   by the same amount, so nothing in the app can bring them back together.
   Proposed: leave the warning in place for now. A "mark as explained" button
   would be a separate piece of work.
2. **Work orders.** Nothing links a movement to one today. Proposed: show it if
   present, and leave out adding a field to the movement form unless the client
   wants it.
3. **For the client: who may export?** Every other CSV needs `report:export`,
   which the Owner, Resort Manager and System Admin have and the Stock Manager
   doesn't. Proposed: keep to that rule, so a Stock Manager can see the log but
   not export it.
