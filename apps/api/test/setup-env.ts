// Client review, 2026-12-02 (spec.md §13 decision 51): this file used to
// load apps/api/.env — developer/deployment configuration — into every
// test process, which meant the suite's result depended on an untracked
// file that differs per machine. On the client's mini PC, .env correctly
// sets LAN_MODE=true (its real, intended production posture) and
// GEOFENCE_CHECK_ENABLED=false (geolocation is unavailable over plain
// HTTP there) — both right for that deployment, both wrong for a test
// suite whose job is to prove forceHttps/LAN_MODE/geofence-flagging
// behavior in the cases *other* than the one the deployment happens to
// be configured for right now. A suite that can never pass on its own
// deployment target teaches everyone to ignore it.
//
// Every flag a test in this suite assumes a specific value for is set
// explicitly, right here, to that value — never read from .env, never
// left to whatever happens to be ambient. A run means the same thing on
// the mini PC, a developer's laptop, this container, and CI.
//
// DATABASE_URL/DIRECT_URL are the deliberate exception: left untouched,
// to come from the real environment (CI secrets, a developer's shell,
// or the host's own exported configuration) exactly because they
// genuinely are machine-specific, unlike every flag below. Prisma is
// fully mocked in virtually every test in this suite, so no test
// connects through them for real — they exist only to satisfy
// envSchema.parse's "non-empty string" requirement on the rare path
// that calls getEnv() — but the suite doesn't get to invent a fake
// value for them anyway, on principle: a test file that genuinely needs
// one sets its own (see lanMode.test.ts), same as it always has.
//
// @prisma/client's generated runtime does its own unprompted
// `dotenv.config()` the first time anything in a test imports it — see
// decision 49 — which would otherwise refill any of these keys the
// moment a test deletes or never sets one, straight out of .env again.
// Setting every key explicitly here, up front, is what defeats that:
// both dotenv call sites (this one, formerly, and Prisma's) only ever
// fill in a key that's currently *absent* — they never overwrite one
// that's already set. Confirmed with the same reproduction used to
// diagnose decision 49: deleting one of these after this file has run,
// then dynamically importing src/app.ts (which pulls in the Prisma
// client), no longer brings the deleted value back, because .env is
// simply never read at all now — there's nothing left to refill it
// from.
process.env.NODE_ENV = 'test';
process.env.LAN_MODE = 'false';
process.env.REALTIME_ADAPTER = 'supabase';
process.env.STORAGE_ADAPTER = 'supabase';
process.env.GEOFENCE_CHECK_ENABLED = 'true';
process.env.SERVE_WEB_DIST = 'false';
process.env.JWT_SECRET = 'test-jwt-secret-at-least-32-characters-long-ok';
