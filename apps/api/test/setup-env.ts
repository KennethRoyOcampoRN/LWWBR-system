import { config } from 'dotenv';
import { resolve } from 'node:path';

// Client review, 2026-12-02 (spec.md §13 decision 51): this file used to
// load the whole of apps/api/.env — developer/deployment configuration —
// into every test process, which meant the suite's result depended on an
// untracked file that differs per machine. On the client's mini PC, .env
// correctly sets LAN_MODE=true (its real, intended production posture)
// and GEOFENCE_CHECK_ENABLED=false (geolocation is unavailable over
// plain HTTP there) — both right for that deployment, both wrong for a
// test suite whose job is to prove forceHttps/LAN_MODE/geofence-flagging
// behavior in the cases *other* than the one the deployment happens to
// be configured for right now. A suite that can never pass on its own
// deployment target teaches everyone to ignore it.
//
// Every flag a test in this suite assumes a specific value for is set
// explicitly, right here, to that value, below — never read from .env,
// never left to whatever happens to be ambient. A run means the same
// thing on the mini PC, a developer's laptop, this container, and CI,
// regardless of what .env on that machine says for any of them.
process.env.NODE_ENV = 'test';
process.env.LAN_MODE = 'false';
process.env.REALTIME_ADAPTER = 'supabase';
process.env.STORAGE_ADAPTER = 'supabase';
process.env.GEOFENCE_CHECK_ENABLED = 'true';
process.env.SERVE_WEB_DIST = 'false';
process.env.JWT_SECRET = 'test-jwt-secret-at-least-32-characters-long-ok';

// DATABASE_URL/DIRECT_URL are the one deliberate exception, per the
// client's own correction: "that's where it has always lived on the
// mini PC and the client's laptop" — a shell export or CI secret is not
// how either machine actually supplies it. Loaded from .env, but only as
// a *fallback*: dotenv's config() never overwrites a key already present
// in process.env, so a real shell/CI value still wins, and nothing else
// in the file is read — every flag above was already set, unconditionally,
// before this call runs. The database is fully mocked in virtually every
// test either way; this exists so a plain `npm test` still works with no
// extra ceremony, on a developer's laptop or the mini PC alike.
config({ path: resolve(import.meta.dirname, '../.env') });

// What this file's own change does NOT fix, and must not be read as
// fixing: @prisma/client's generated runtime still runs its own
// unprompted dotenv.config() against this exact same apps/api/.env the
// first time anything in a test imports the Prisma client — see decision
// 49, where that was first found. This file removes *one* of the two
// readers (its own former whole-file load), not both; .env is still read,
// just by Prisma, on every test that touches it.
//
// What defeats that read is not "nothing reads .env any more" — it still
// does — but that neither dotenv call site (this one, or Prisma's) ever
// overwrites a key already present in process.env; each only fills in a
// key that's currently *absent*. Setting every behavioral flag above
// explicitly, before this line runs, means Prisma's later read has
// nothing left to fill in for any of them. Confirmed by reproduction
// (decision 49/51): deleting one of the flags above and then dynamically
// importing src/app.ts still brings it back from .env, via Prisma, even
// after this change — setting it instead of deleting it is what survives
// that same import untouched. lanMode.test.ts's own comments show this
// same reasoning applied to its two tests.
