import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { PermissionKey, PermissionScope, RoleKey } from '@lwwbr/shared';
import { api, isServerDown } from '../lib/api.js';

export interface CurrentUser {
  id: string;
  employeeCode: string;
  fullName: string;
  email: string | null;
  department: string;
  mustChangePassword: boolean;
  roles: RoleKey[];
  permissions: Partial<Record<PermissionKey, PermissionScope>>;
}

interface AuthContextValue {
  user: CurrentUser | null;
  // undefined while the initial /auth/me check is still in flight — lets
  // the app show a loading state instead of flashing the login screen for
  // an already-authenticated user on refresh.
  loading: boolean;
  // Set when we can't tell who is signed in, because the server or its
  // database is down. What to show; null once it answers.
  problem: string | null;
  login: typeof loginImpl;
  logout: () => Promise<void>;
  // Re-fetches /auth/me — used after an action that changes the current
  // user's own record server-side without going through login() (e.g.
  // ChangePasswordPage clearing mustChangePassword).
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function loginImpl(employeeCode: string, password: string, totpCode?: string) {
  return api.post<{ user: CurrentUser } | { totpSetupRequired: true; provisioningUri: string }>('/auth/login', {
    employeeCode,
    password,
    ...(totpCode ? { totpCode } : {}),
  });
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const fetchUser = useCallback(async () => {
    try {
      const res = await api.get<{ user: CurrentUser }>('/auth/me');
      setUser(res.user);
      setProblem(null);
    } catch (err) {
      // The sign-in page would mislead here: people type their password again
      // and again while it is the database that is down (decision 112). Finding
      // that nobody is signed in may not have needed the database, so ask.
      const failure = isServerDown(err) ? err : await api.get('/health/database').then(() => null, (e: unknown) => e);
      setProblem(isServerDown(failure) ? failure.message : null);
    }
  }, []);

  useEffect(() => {
    void fetchUser().finally(() => setLoading(false));
  }, [fetchUser]);

  useEffect(() => {
    if (!problem) return;
    const again = setInterval(() => void fetchUser(), 5000);
    return () => clearInterval(again);
  }, [problem, fetchUser]);

  const login = useCallback(async (employeeCode: string, password: string, totpCode?: string) => {
    const result = await loginImpl(employeeCode, password, totpCode);
    if ('user' in result) {
      setUser(result.user);
      setProblem(null);
    }
    return result;
  }, []);

  const logout = useCallback(async () => {
    await api.post('/auth/logout');
    setUser(null);
  }, []);

  return (
    <AuthContext.Provider value={{ user, loading, problem, login, logout, refreshUser: fetchUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
