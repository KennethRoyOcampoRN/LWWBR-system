import { parse } from 'dotenv';
import { existsSync, readFileSync } from 'node:fs';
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
process.env.JOB_SECRET = 'test-job-secret';

// DATABASE_URL/DIRECT_URL are the one deliberate exception, per the
// client's own correction: "that's where it has always lived on the
// mini PC and the client's laptop" — a shell export or CI secret is not
// how either machine actually supplies it. Read from .env as a
// *fallback*, but — second correction, same review — never via dotenv's
// own `config()`: that call is unqualified and would land every key in
// the file into process.env, not just these two. envSchema currently
// has 20 keys; this file pins 7 of them above, and `config()` would
// silently let the other 13 (SUPABASE_URL, FILE_SIGNING_SECRET,
// RESEND_API_KEY, the mini PC's real uploads path, and so on) leak in
// from .env too — degrading, not closing, the exact defect this
// decision exists to fix, and leaking it silently: a test that happens
// to exercise file storage or the owner digest on the mini PC would be
// pointed at live resources, which is worse than a red suite, and
// nothing would fail to give it away. The next key added to envSchema
// would leak from day one too, with nothing here to remind anyone to
// pin it.
//
// `parse()` instead of `config()`: reads and decodes the file's
// contents into a plain object with no side effect on process.env at
// all, so the two keys actually wanted can be copied across by name,
// explicitly, leaving every other key in the file untouched.
const envPath = resolve(import.meta.dirname, '../.env');
const parsedEnvFile = existsSync(envPath) ? parse(readFileSync(envPath, 'utf8')) : {};
// Plain `??=` would assign the literal string "undefined" when a key is
// missing from both process.env and the file — `process.env.X = undefined`
// stringifies rather than staying unset. The `in` check keeps a genuinely
// absent key genuinely absent.
if (process.env.DATABASE_URL === undefined && 'DATABASE_URL' in parsedEnvFile) {
  process.env.DATABASE_URL = parsedEnvFile.DATABASE_URL;
}
if (process.env.DIRECT_URL === undefined && 'DIRECT_URL' in parsedEnvFile) {
  process.env.DIRECT_URL = parsedEnvFile.DIRECT_URL;
}

// What this file's own change does NOT fix, and must not be read as
// fixing: @prisma/client's generated runtime still runs its own
// unprompted dotenv.config() against this exact same apps/api/.env the
// first time anything in a test imports the Prisma client — see decision
// 49, where that was first found. This file reads .env too now (for the
// fallback above, narrowed to two named keys), so .env has, if anything,
// more readers than before, not fewer — the fix was never making .env
// unread, and the comment that used to claim that was wrong.
//
// What actually defeats the refill is that neither dotenv call site
// (Prisma's `config()`, or this file's own `parse()`) overwrites a key
// already present in process.env; `config()` only fills in a key that's
// currently *absent*, and this file's `??=` does the same thing
// explicitly for the two it touches. Setting every behavioral flag
// above unconditionally, before Prisma's own import-time read ever
// runs, means that later read has nothing left to fill in for any of
// them. Confirmed by reproduction (decision 49/51): deleting one of the
// flags above and then dynamically importing src/app.ts still brings it
// back from .env, via Prisma, even after this change — setting it
// instead of deleting it is what survives that same import untouched.
// Every `delete process.env.<a pinned flag>` left in this suite is the
// same latent bug, whether or not it currently fails — see
// lanMode.test.ts and dtr/service.test.ts's own comments on the two
// that passed only because their particular import chain happened not
// to reach the Prisma client.
