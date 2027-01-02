import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Form } from '../components/Form.js';
import { useAuth } from '../context/AuthContext.js';
import { ApiRequestError } from '../lib/api.js';

// Pulls the raw secret out of the otpauth:// provisioning URI so it can be
// shown for manual entry — most authenticator apps also accept typing the
// secret directly, which matters here since this is plain text, not an
// actual scannable QR code (no QR-rendering dependency for one MVP screen
// that only SYSTEM_ADMIN ever sees).
function extractTotpSecret(provisioningUri: string): string | null {
  try {
    const url = new URL(provisioningUri);
    return url.searchParams.get('secret');
  } catch {
    return null;
  }
}

// mm:ss, floor-rounded.
function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();

  const [employeeCode, setEmployeeCode] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [needsTotp, setNeedsTotp] = useState(false);
  const [enrollment, setEnrollment] = useState<{ provisioningUri: string; secret: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [retryAt, setRetryAt] = useState<Date | null>(null);
  // Two genuinely different mechanisms, deliberately reported with
  // different wording — RATE_LIMITED (429) is the fast per-request/per-IP
  // throttle (5 failures / 15 min, either the account's own or shared
  // with everyone else on the same IP); ACCOUNT_LOCKED (423) is the
  // slower, account-only lockout (10 failures / hour, 5 min then 10 min
  // capped). Showing both under one identical "too many attempts"
  // message made it impossible to tell which one had actually fired —
  // real confusion during live testing, not hypothetical: a rapid burst
  // of wrong passwords hits the 5-failure/15-min rate limit long before
  // it ever reaches the 10-failure lockout, so "try again in 15
  // minutes" was the rate limiter, correctly working exactly as
  // designed, not the new 5/10-minute lockout tiers failing to apply.
  const [lockKind, setLockKind] = useState<'rate_limit' | 'account_locked' | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Ticks once a second only while a countdown is actually showing —
  // no interval running (and nothing re-rendering) the rest of the time.
  useEffect(() => {
    if (!retryAt) return;
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [retryAt]);

  const remainingMs = retryAt ? retryAt.getTime() - now : 0;
  useEffect(() => {
    if (retryAt && remainingMs <= 0) {
      setRetryAt(null);
      setLockKind(null);
      setError(null);
    }
  }, [retryAt, remainingMs]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const result = await login(employeeCode, password, needsTotp || enrollment ? totpCode : undefined);
      if ('totpSetupRequired' in result) {
        setEnrollment({
          provisioningUri: result.provisioningUri,
          secret: extractTotpSecret(result.provisioningUri),
        });
        setNeedsTotp(true);
        return;
      }
      navigate('/', { replace: true });
    } catch (err) {
      if (err instanceof ApiRequestError) {
        if (err.code === 'TOTP_REQUIRED') {
          setNeedsTotp(true);
          setError(null);
          return;
        }
        if (err.code === 'ACCOUNT_LOCKED' || err.code === 'RATE_LIMITED') {
          const details = err.details as { lockedUntil?: string; retryAt?: string } | undefined;
          const until = details?.lockedUntil ?? details?.retryAt;
          if (until) {
            setRetryAt(new Date(until));
            setLockKind(err.code === 'ACCOUNT_LOCKED' ? 'account_locked' : 'rate_limit');
            setNow(Date.now());
          } else {
            // Older/degraded response with no timestamp — still tell the
            // caller something rather than nothing.
            setError(err.code === 'ACCOUNT_LOCKED' ? 'Account temporarily locked.' : err.message);
          }
          return;
        }
        setError(err.message);
        return;
      }
      setError('Something went wrong. Try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const locked = retryAt !== null && remainingMs > 0;

  return (
    <main className="mx-auto flex min-h-screen max-w-sm flex-col justify-center gap-6 p-6">
      <div>
        <h1 className="text-xl font-semibold">Lucky Waku-Waku Resort</h1>
        <p className="text-sm text-gray-600">Command Center sign in</p>
      </div>

      <Form
        className="flex flex-col gap-4"
        onSubmit={handleSubmit}
        error={locked ? null : error}
        actions={
          <button
            type="submit"
            disabled={submitting || locked}
            className="rounded bg-blue-600 px-3 py-2 font-medium text-white disabled:opacity-50"
          >
            {locked ? `Try again in ${formatCountdown(remainingMs)}` : submitting ? 'Signing in…' : needsTotp ? 'Verify code' : 'Sign in'}
          </button>
        }
      >
        <label className="flex flex-col gap-1 text-sm font-medium">
          Employee code
          <input
            className="rounded border border-gray-300 px-3 py-2"
            value={employeeCode}
            onChange={(e) => setEmployeeCode(e.target.value)}
            autoComplete="username"
            disabled={needsTotp}
            required
          />
        </label>

        <label className="flex flex-col gap-1 text-sm font-medium">
          Password
          <input
            className="rounded border border-gray-300 px-3 py-2"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            disabled={needsTotp}
            required
          />
        </label>

        {enrollment && (
          <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm">
            <p className="font-medium">Set up your authenticator app</p>
            <p className="mt-1 text-gray-700">
              Add this account manually using the secret below, or paste this URI into an app that accepts it.
            </p>
            {enrollment.secret && (
              <p className="mt-2 break-all font-mono text-xs" data-testid="totp-secret">
                {enrollment.secret}
              </p>
            )}
          </div>
        )}

        {needsTotp && (
          <label className="flex flex-col gap-1 text-sm font-medium">
            Authenticator code
            <input
              className="rounded border border-gray-300 px-3 py-2"
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value)}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              required
            />
          </label>
        )}

        {locked && (
          <p role="alert" className="text-sm text-red-600" data-testid="lockout-countdown">
            {lockKind === 'account_locked'
              ? `Account locked after repeated failed logins — try again in ${formatCountdown(remainingMs)}.`
              : `Too many attempts from this device or account — try again in ${formatCountdown(remainingMs)}.`}
          </p>
        )}

      </Form>
    </main>
  );
}
