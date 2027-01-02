import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { format } from 'node:util';

// The server's own record of what went wrong (decision 110). The mini PC has
// no developer at it, and the Windows service only keeps what is printed if
// someone set it up to. So this needs no setting: always apps/api/logs.
const LOG_DIR = resolve(import.meta.dirname, '../../logs');
const MAX_BYTES = 5 * 1024 * 1024;
const OLD_FILES = 9;

const manilaTime = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Manila' });

// Returns what writes one entry. At once and not in the background, because
// the last entry before a crash is the one that matters.
export function openLog(dir = LOG_DIR, maxBytes = MAX_BYTES) {
  const current = join(dir, 'server.log');
  const old = (n: number) => join(dir, `server.${n}.log`);

  function makeRoom() {
    if ((statSync(current, { throwIfNoEntry: false })?.size ?? 0) < maxBytes) return;
    for (let n = OLD_FILES - 1; n >= 1; n--) {
      if (statSync(old(n), { throwIfNoEntry: false })) renameSync(old(n), old(n + 1));
    }
    renameSync(current, old(1));
  }

  // On a full disk, the oldest file goes so that the newest entry fits.
  function dropOldest() {
    for (let n = OLD_FILES; n >= 1; n--) {
      if (statSync(old(n), { throwIfNoEntry: false })) return rmSync(old(n));
    }
  }

  return (entry: string) => {
    const attempt = (work: () => void) => {
      try {
        work();
        return true;
      } catch {
        return false; // A log that can't be written must never stop the server.
      }
    };
    const text = `${manilaTime.format(new Date())} ${entry}\n`;
    const write = () => appendFileSync(current, text);
    // Not `recursive`, which can loop forever on a path it can't make.
    attempt(() => mkdirSync(dir));
    attempt(makeRoom);
    if (!attempt(write) && attempt(dropOldest)) attempt(write);
  };
}

// Everything printed is also kept in the file, and so is whatever stops the
// server, which Node would otherwise only print.
export function keepServerLog(write = openLog()) {
  for (const level of ['log', 'warn', 'error'] as const) {
    // eslint-disable-next-line no-console
    const print = console[level].bind(console);
    // eslint-disable-next-line no-console
    console[level] = (...args: unknown[]) => {
      print(...args);
      write(format(...args));
    };
  }
  process.on('uncaughtException', (error) => {
    console.error('The server stopped:', error);
    process.exit(1);
  });
}
