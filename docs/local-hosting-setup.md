# Local hosting setup — the mini PC

Client decision, 2026-10-27 (spec.md §13 decision 11): the resort runs
self-hosted on a dedicated mini PC on-site rather than cloud (Netlify +
Supabase). This is a step-by-step setup guide for standing that up —
the mini PC's own launch checklist, parallel to spec.md §11.1's (now
dormant) cloud one.

Who this is for: whoever physically sets up the mini PC. No deep
Node/Postgres/Windows-admin background assumed, but comfort with a
terminal and Windows Services/Task Scheduler is expected.

## 1. Prerequisites on the mini PC

- **Windows** (this guide assumes Windows — the app itself is
  cross-platform, but NSSM and Task Scheduler below are Windows-
  specific; a Linux mini PC would use systemd + cron instead, not
  covered here).
- **Node.js 24** (the version pinned in `.nvmrc`/`package.json`
  `engines`). Install from nodejs.org, or via `nvm-windows` if you
  might ever need multiple Node versions. Verify with `node --version`.
- **PostgreSQL 16**. Install from postgresql.org's Windows installer
  (the EnterpriseDB one). During setup it registers itself as a Windows
  service with **Automatic** startup — leave that as the installer sets
  it; this is what makes Postgres itself come back after a reboot with
  no manual step.
- **Git**, to clone the repo.
- An external USB/network drive for nightly backups (see §5).

## 2. Database setup

Open `psql` (or pgAdmin, whichever you're comfortable with) as the
Postgres superuser and create a dedicated role and database:

```sql
CREATE DATABASE lwwbr;
CREATE USER lwwbr WITH PASSWORD '<pick-a-real-password>';
GRANT ALL PRIVILEGES ON DATABASE lwwbr TO lwwbr;
\c lwwbr
GRANT ALL ON SCHEMA public TO lwwbr;
```

No Supabase-style pooler is needed here — that split (`DATABASE_URL`
on port 6543 with `pgbouncer`, `DIRECT_URL` on 5432) was specifically a
serverless-cold-start workaround for the Netlify path. A single long-
running process talking to a local database doesn't need it;
`DATABASE_URL` and `DIRECT_URL` can be identical.

## 3. Clone and configure

```powershell
git clone <repo-url> C:\LWWBR\app
cd C:\LWWBR\app
npm install
```

Copy `apps/api/.env.example` to `apps/api/.env` and fill in real
values. The example file's *active* (uncommented) block is already
written for this exact deployment — self-hosted, local disk, Socket.IO,
`LAN_MODE=true` — so mostly this means replacing placeholder secrets
with real ones:

- `DATABASE_URL` / `DIRECT_URL` — `postgresql://lwwbr:<password>@localhost:5432/lwwbr`
- `FILE_SIGNING_SECRET`, `JWT_SECRET`, `JOB_SECRET` — generate each with
  `openssl rand -base64 48` (or `node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"`
  if openssl isn't installed). **Never reuse the placeholder values** —
  a weak or shared secret lets anyone forge an access token or a
  signed file link.
- `UPLOADS_DIR` — where photos/selfies land on disk. Point this
  somewhere on the mini PC's main drive (e.g. `C:\LWWBR\uploads`); the
  nightly backup script (§5) copies this directory separately from the
  database dump.
- Leave `RESEND_API_KEY`/`OWNER_DIGEST_FROM_EMAIL` unset unless you're
  specifically testing the (dormant, per spec.md §13 decision 8) owner
  digest — it needs real internet regardless of hosting mode, since
  email always does.

`apps/web/.env` is not needed at all for this deployment — the
frontend talks to the API same-origin, no separate config.

## 4. First-time database schema + seed

```powershell
cd apps/api
npx prisma db push
npm run seed      # only if this is a fresh database with no real data yet
```

`prisma db push` works identically against local Postgres as it did
against Supabase — the schema has no RLS, no Postgres extensions, no
Supabase-specific column types, so nothing here needed to change.

## 5. Build

From the repo root:

```powershell
npm run build
```

This builds `packages/shared`, `apps/api` (to `apps/api/dist`), and
`apps/web` (to `apps/web/dist`). The self-hosted API process serves
`apps/web/dist` directly (see `SERVE_WEB_DIST=true` in `.env`) — there's
no separate Netlify CDN anymore, no separate step to "deploy" the
frontend. A re-build after pulling new code is just `npm run build`
again, then restarting the Windows service (§6).

## 6. Running it as a Windows service — NSSM

The app must come back up automatically after a power outage or a
Windows update, with nobody physically at the machine to start it.

**NSSM (Non-Sucking Service Manager)** wraps the Node process as a real
Windows service: starts before any user logs in, survives reboots,
auto-restarts on crash. This is the recommended choice over PM2 —
PM2 isn't native to Windows (no systemd-equivalent it hooks into; it
needs a community wrapper like `pm2-installer` to become a real
service) — and over a plain Task Scheduler "at startup" trigger — Task
Scheduler doesn't manage process lifecycle (auto-restart on crash)
anywhere near as cleanly as a real service manager does. NSSM is
boring and bulletproof, which is exactly the property "must survive a
3am power cut" needs.

1. Download NSSM from nssm.cc, extract it somewhere permanent (e.g.
   `C:\NSSM`).
2. Open an elevated (Administrator) PowerShell:
   ```powershell
   C:\NSSM\nssm.exe install LWWBR-API
   ```
   This opens a GUI. Set:
   - **Path**: `C:\Program Files\nodejs\node.exe`
   - **Startup directory**: `C:\LWWBR\app\apps\api`
   - **Arguments**: `dist\index.js`
   - On the **Details** tab, set Startup type to **Automatic**.
   Then keep what the service prints, which NSSM otherwise throws away.
   The server keeps its own log as well (see "When something goes wrong"
   below); this catches the little it can't, such as Node itself failing.
   Rotation splits it into 5 MB pieces. NSSM never deletes them, so clear
   out the old ones about once a year:
   ```powershell
   mkdir C:\LWWBR\logs
   C:\NSSM\nssm.exe set LWWBR-API AppStdout C:\LWWBR\logs\service.log
   C:\NSSM\nssm.exe set LWWBR-API AppStderr C:\LWWBR\logs\service.log
   C:\NSSM\nssm.exe set LWWBR-API AppRotateFiles 1
   C:\NSSM\nssm.exe set LWWBR-API AppRotateOnline 1
   C:\NSSM\nssm.exe set LWWBR-API AppRotateBytes 5242880
   ```
3. Start it: `C:\NSSM\nssm.exe start LWWBR-API`, or via
   `services.msc`.
4. Confirm: open a browser on the mini PC itself to
   `http://localhost:3001` — you should see the app's login screen.
   From another device on the same LAN, `http://<mini-pc-LAN-IP>:3001`.

### Coming back after a power cut, with nobody to help

A brownout or a Windows Update restart must end with the cashier signing in
again, without anyone opening PowerShell. Do all of this, also on a mini PC
that is already set up.

1. **The PC turns itself on.** In its BIOS/UEFI settings, set "Restore on AC
   power loss" (the name varies, for example "After power failure") to
   **Power on**. Many PCs stay off by default, and then nothing below matters.
2. **The services start in the right order and restart if they fail.** In
   PowerShell as administrator. The first line must print exactly one name,
   such as `postgresql-x64-16`. If it prints none or several, stop and ask.
   ```powershell
   $pg = (Get-Service postgresql*).Name; $pg
   C:\NSSM\nssm.exe set LWWBR-API DependOnService $pg
   C:\NSSM\nssm.exe set LWWBR-API AppExit Default Restart
   foreach ($name in $pg, 'LWWBR-API') {
     sc.exe config $name start= auto
     sc.exe failure $name reset= 86400 actions= restart/5000/restart/30000/restart/60000
     sc.exe failureflag $name 1
   }
   ```
   NSSM restarts Node when it stops. The `sc.exe` lines cover PostgreSQL, and
   NSSM itself.
3. **A second chance after every start.** If PostgreSQL is slow to repair
   itself after a power cut, Windows can count it as failed. Because of the
   order set above it then doesn't start the app either, and doesn't try
   again. This task tries both every minute for the first half hour:
   ```powershell
   $try = "1..30 | ForEach-Object { Start-Service '$pg','LWWBR-API' -ErrorAction SilentlyContinue; Start-Sleep 60 }"
   Register-ScheduledTask -TaskName 'LWWBR start services' -User SYSTEM -RunLevel Highest `
     -Trigger (New-ScheduledTaskTrigger -AtStartup) `
     -Action (New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -Command `"$try`"") `
     -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries)
   ```
   Don't update the app in the half hour after the PC starts: this task would
   start the service again in the middle of it.
4. **Check it.** `sc.exe qc LWWBR-API` must show the PostgreSQL name under
   DEPENDENCIES and `AUTO_START`. `sc.exe qfailure` with each name must show
   three RESTART lines. Then do the power cut test in the checklist below.

From now on, stopping PostgreSQL also stops the app. After stopping it by
hand, start `LWWBR-API` again too.

To update after a code change: stop the service, `git pull`,
`npm install` (if dependencies changed), `npm run build`, start the
service again.

### When something goes wrong

The server writes every unexpected error, and every start, to
`C:\LWWBR\app\apps\api\logs\server.log`. It needs no setting. At 5 MB it
becomes `server.1.log` and a new one begins; the last nine are kept, 50 MB in
all. Times are Philippine time.

- **Staff read out an error number** ("tell the system admin: error F434"):
  open the file in Notepad and search for it. Below it is what really
  happened, with the page and the user's ID.
- **The app doesn't open at all**: look at the last lines. "The server
  stopped:" says why, also when it never got as far as starting.
- **Sending it to the developer**: copy the whole `logs` folder. It can hold
  guests' names and details, so send it privately.
- **A page says "The system is not working right now"**: the app runs but
  PostgreSQL doesn't, or the PC can't be reached. It opens by itself once
  that is over. If it lasts, restart the PC.
- **"The database closed its connections"** in the file means PostgreSQL
  restarted and the app connected again by itself. Nothing to do.
- **Nobody can sign in, and it lasts more than a few minutes**: restart the
  PC. It starts everything in the right order.
- If the disk is full, this file may miss entries too. Free up space first.

## 7. Scheduled jobs — Windows Task Scheduler

Netlify Scheduled Functions don't exist in this deployment. The jobs
they used to trigger (`amenity-overdue`, `exception-alerts`) are
already plain `JOB_SECRET`-protected HTTP endpoints — built that way
specifically so the trigger mechanism is swappable — so this is Task
Scheduler calling the same endpoints on the same cadence, nothing in
the app itself changed.

For each of the two jobs, create a Task Scheduler task:

- **Trigger**: Daily, repeat every 15 minutes, indefinitely (matches
  the previous `netlify.toml` cadence).
- **Action**: Start a program —
  `powershell.exe -Command "Invoke-RestMethod -Method Post -Uri http://localhost:3001/api/v1/jobs/amenity-overdue -Headers @{'x-job-secret'='<JOB_SECRET value>'}"`
  (swap the URL path for `exception-alerts` on the second task).
- **General tab**: "Run whether user is logged on or not", and check
  "Run with highest privileges" if needed. This is what makes the task
  fire even when nobody is signed into Windows at the time.

Use the exact `JOB_SECRET` value from `apps/api/.env` — a mismatch
401s silently from the task's point of view (Task Scheduler doesn't
surface HTTP error bodies by default; check the API's own log if a job
doesn't seem to be firing).

## 8. Backups — local and cloud

**Nightly local dump, no internet required.** A PowerShell script,
run via Task Scheduler (daily, e.g. 3:00 AM):

```powershell
# backup-local.ps1
$stamp = Get-Date -Format "yyyy-MM-dd_HHmm"
$backupRoot = "E:\LWWBR-Backups"  # the external drive's path
pg_dump -U lwwbr -h localhost lwwbr > "$backupRoot\db-$stamp.sql"
robocopy "C:\LWWBR\uploads" "$backupRoot\uploads-$stamp" /MIR
# Prune anything older than 30 days so the external drive doesn't fill silently.
Get-ChildItem $backupRoot -Filter "db-*.sql" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item
Get-ChildItem $backupRoot -Directory -Filter "uploads-*" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Recurse
```

Register this as a Task Scheduler task the same way as the job pings
above (daily trigger, "run whether user is logged on or not"). This
needs no internet connection at all — it only touches the local
database and the external drive.

**Opportunistic cloud copy, decoupled from a live connection.**
[`rclone`](https://rclone.org) syncs the external drive's backup
folder to a **fresh Backblaze B2 bucket** (client's explicit call —
not Supabase, specifically to avoid keeping a cloud dependency alive
in a system being deliberately taken off the cloud's critical path).
One-time setup:

```powershell
rclone config
# Create a new remote, type "b2", paste in the Backblaze
# applicationKeyId / applicationKey from the B2 dashboard.
```

Then a second Task Scheduler task (e.g. hourly), running:

```powershell
rclone sync E:\LWWBR-Backups lwwbr-b2:lwwbr-backups --log-file=C:\LWWBR\logs\rclone.log
```

`rclone sync` only transfers what's new or changed and simply does
nothing (no error) when there's no connection — the next successful
run picks up wherever it left off. No custom outage-handling logic is
needed; this is exactly the "catches up after outages" behavior rclone
is built for.

## 9. Network — wifi SSID segmentation

This deployment runs plain HTTP (`LAN_MODE=true` in `.env` — see
spec.md §13 decision 11 for why: geofencing was the only real argument
for HTTPS here, and that's dropped anyway per decision 10). Plain HTTP
means login credentials and session cookies are readable to anyone who
can sniff traffic on the same network segment.

**Put the mini PC and staff devices on a separate wifi SSID from the
guest network.** This is a router/access-point configuration change,
not anything in this codebase — removes the sniffing risk without
installing certificates on every staff phone. Worth doing regardless
of anything else in this guide; if the resort's current setup has
staff and guests sharing one SSID, this is the first thing to fix,
before or alongside standing up the app itself.

## 10. TeamViewer — the owner's and client's only route in

Since the mini PC isn't reachable over the public internet, TeamViewer
(or an equivalent remote-desktop tool) is how the owner and client
actually reach the system. For this to work without someone physically
at the resort:

- Install TeamViewer (or the host's chosen equivalent) on the mini PC
  with a **permanent** license/ID, not a session-based one.
- Enable **"Start TeamViewer with Windows"** (its own setting, under
  Extras → Options → General) so it's running before anyone logs into
  Windows — same "survives a reboot with nobody there" requirement as
  the app itself.
- Set up **unattended access**: TeamViewer → Extras → Options →
  Security → "Grant easy access" or set a personal password for
  unattended access, so a connection doesn't need someone on-site to
  click "accept" each time.
- If the mini PC auto-logs-in to a Windows user account on boot (a
  reasonable choice for a single-purpose machine with no one routinely
  sitting at it), confirm TeamViewer's unattended-access service is
  configured to run regardless of whether that user is logged in —
  there's a separate Windows service option for this in TeamViewer's
  settings, distinct from "start with Windows" for the login-session
  app.
- Write down the TeamViewer ID and password somewhere both the owner
  and the client can retrieve it — if that's lost and the mini PC is
  unreachable, there's no outside way back in to this deployment.

## 11. Smoke-test checklist

Before considering the mini PC live:

- [ ] Reboot the mini PC (or `shutdown /r`) and confirm, without
      touching anything, that: Postgres comes back (`pg_isready`),
      the LWWBR-API service shows Running in `services.msc`, and
      `http://localhost:3001` serves the login screen within a minute
      or two of boot.
- [ ] Open `C:\LWWBR\app\apps\api\logs\server.log` and find "api
      listening" with the time of that reboot. No file means nothing that
      goes wrong later will leave a trace, so don't go live without it.
- [ ] **Power cut.** This is the first real test of the Windows settings in
      §6: they were written without a Windows PC to try them on, and only the
      app's own part was tested, on Linux. So don't skip it. Run the nightly
      backup first. Check in a test booking,
      start a second one, and pull the plug just after pressing "Create
      booking". Plug it back in and touch nothing on the PC. From a tablet,
      within about five minutes: the cashier can sign in, the first booking
      is there and checked in, and the second is either complete or not there
      at all. Then delete the test bookings. Don't go live until this passes.
- [ ] Log in from a second device on the same LAN (confirms the
      service is actually reachable over the network, not just
      `localhost`).
- [ ] Clock in with a selfie on a phone — confirms the camera capture
      (`capture="user"`), the file upload, and the local-disk storage
      round-trip all work.
- [ ] Open the Units page on two devices at once, change a unit's
      status on one, and confirm the other updates live within a
      couple of seconds — confirms Socket.IO is actually connected,
      not silently falling back to the 60-second poll the whole time.
- [ ] Manually trigger each scheduled job once
      (`Invoke-RestMethod` as in §7, or right-click → Run in Task
      Scheduler) and confirm a `200`, not a `401` (wrong `JOB_SECRET`)
      or connection error.
- [ ] Run the nightly backup script once by hand and confirm a new
      `.sql` dump and an `uploads-*` folder actually appear on the
      external drive.
- [ ] Run the rclone sync once by hand and confirm the files actually
      appear in the Backblaze B2 bucket.
- [ ] Confirm TeamViewer unattended access actually works from a
      network *other* than the resort's own (e.g. a phone on mobile
      data) — this is the real test of "the owner's and client's only
      route in."
- [ ] Confirm staff phones are on the separate wifi SSID (§9), not the
      guest network.

## Known pre-existing gaps, unrelated to this migration

Two things noticed while building this, worth flagging rather than
quietly working around:

- **`StorageAdapter`'s own doc comment claims every file read goes
  through an authenticated `/files/:id` route — that route was never
  actually built.** `getSignedUrl()`'s result (Supabase's own signed
  URL in the cloud path; `GET /api/v1/files/signed` here) is handed
  directly to the browser as a raw `<a href>`/`<img src>`, bypassing
  session auth entirely — the signature and expiry *are* the
  credential. This local-disk signed-URL route deliberately replicates
  that actual behavior (short-lived, unguessable, not session-gated),
  not the stricter spec'd-but-never-built one — fixing that gap was
  judged out of scope for this migration, not an oversight.
- **A real bug caught only by manual end-to-end verification, not by
  any mocked test**: `LocalDiskStorageAdapter.getSignedUrl()` originally
  minted a link at `/files/signed`, missing the `/api/v1` prefix the
  route is actually mounted under (`app.ts`:
  `app.use('/api/v1', filesRouter)`). The link silently resolved to the
  SPA's own `index.html` fallback instead of the file — in a real
  browser, a selfie photo would have just shown nothing, with no error
  anywhere. Fixed, and now covered by both a unit test (asserting the
  URL's prefix) and a real supertest-against-the-actual-route test —
  but worth remembering that an adapter's own unit tests passing is not
  the same guarantee as the route it's wired into actually working.
