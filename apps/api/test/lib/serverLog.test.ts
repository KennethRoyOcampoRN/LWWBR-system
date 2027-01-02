import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { openLog } from '../../src/lib/serverLog.js';

describe('the server log file', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'serverlog-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const read = (name: string) => readFileSync(join(dir, 'logs', name), 'utf8');

  it('makes its own folder and writes each entry with the time', () => {
    const write = openLog(join(dir, 'logs'));
    write('first');
    write('second');
    expect(read('server.log')).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d first\n.+ second\n$/);
  });

  it('starts a new file when one is full, and keeps only so many', () => {
    const write = openLog(join(dir, 'logs'), 100);
    for (let n = 0; n < 200; n++) write(`entry ${n} ${'x'.repeat(50)}`);
    const files = readdirSync(join(dir, 'logs'));
    expect(files).toHaveLength(10);
    expect(read('server.log') + read('server.1.log')).toContain('entry 199 ');
    for (const file of files) expect(statSync(join(dir, 'logs', file)).size).toBeLessThan(300);
  });

  it('never stops the server when it cannot be written', () => {
    const write = openLog('/proc/nowhere');
    expect(() => write('x')).not.toThrow();
    expect(existsSync('/proc/nowhere')).toBe(false);
  });
});

describe('an unexpected error, in production', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  const fail: RequestHandler = (req, _res, next) => (req.path === '/boom' ? next(new Error('secret detail')) : next());

  it('is logged in full, and the browser gets only the number that finds it', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('LAN_MODE', 'true');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { status, body } = await request(createApp({ extraRouters: [fail] })).get('/boom?signature=abc');
    expect(status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('secret detail');
    const [, number] = body.error.message.match(/tell the system admin: error ([0-9A-F]{4})\.$/);
    const [where, error] = logged.mock.calls[0]!;
    expect(where).toBe(`Error ${number}: GET /boom, user not signed in\n`);
    expect(error).toMatchObject({ message: 'secret detail' });
  });

  it('does not log what was typed in a request it could not read', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await request(createApp()).post('/api/v1/auth/login').set('Content-Type', 'application/json').send('{"password":"hunter2",');
    expect(logged).toHaveBeenCalledOnce();
    expect(logged.mock.calls[0]!.join(' ')).not.toContain('hunter2');
  });

  it.each(['P1001', 'P1017'])('says the database is down, and logs one line (%s)', async (code) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('LAN_MODE', 'true');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing: RequestHandler = (_req, _res, next) => next(Object.assign(new Error('\nInvalid call\n\nServer has closed the connection.'), { code }));
    const { status, body } = await request(createApp({ extraRouters: [failing] })).get('/boom');
    expect(status).toBe(503);
    expect(body.error.message).toContain('reload the page and check whether it went through');
    expect(logged.mock.calls[0]).toEqual([expect.stringContaining('DATABASE_DOWN: GET /boom'), 'Server has closed the connection.']);
  });
});
