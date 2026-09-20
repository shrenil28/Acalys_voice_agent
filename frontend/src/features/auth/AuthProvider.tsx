"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { AcalysApiError } from "@/lib/api/client";
import {
  authApi,
  isMfaChallenge,
  type LoginInput,
  type LoginResult,
  type SessionInfo,
  type SignupInput,
} from "@/lib/api/auth";
import { purgeSecretResidueFromBrowserStorage } from "@/lib/secret-safe-storage";

/**
 * Runs when this module is evaluated -- before React renders and before any store hydrates.
 *
 * Deliberately not an effect and not tied to a page. An earlier version cleaned up inside a
 * `useEffect` in a credentials hook, so the plaintext had already been reconstructed into
 * memory by the time it fired, and a user who never opened that page kept it indefinitely.
 * Sanitizing in the settings read path is necessary but not sufficient on its own: a page
 * with no settings consumer never reads, so nothing would trigger it there -- which is what
 * the browser test caught.
 */
purgeSecretResidueFromBrowserStorage();

export type AuthStatus = "loading" | "authenticated" | "unauthenticated" | "unavailable";

type AuthContextValue = {
  status: AuthStatus;
  session: SessionInfo | null;
  error: string | null;
  refresh: () => Promise<void>;
  /**
   * Signing in, which does not always end in a session.
   *
   * Where a second factor exists the server answers with a challenge and sets no cookie, so this
   * returns the result as it came rather than assuming a session: treating a challenge as one would
   * leave the dashboard "signed in" with no user, no cookie and no way back.
   */
  login: (input: LoginInput) => Promise<LoginResult>;
  completeMfaLogin: (challengeToken: string, code: string) => Promise<SessionInfo>;
  signup: (input: SignupInput) => Promise<SessionInfo>;
  logout: () => Promise<void>;
  logoutAll: () => Promise<number>;
  switchOrganization: (organizationId: string) => Promise<SessionInfo>;
  createOrganization: (name: string) => Promise<SessionInfo>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

function classify(error: unknown): { status: AuthStatus; message: string | null } {
  if (error instanceof AcalysApiError && error.status === 401) {
    return { status: "unauthenticated", message: null };
  }
  return {
    status: "unavailable",
    message: error instanceof Error ? error.message : "The Acalys control plane is unavailable.",
  };
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await authApi.session();
      setSession(next);
      setError(null);
      setStatus("authenticated");
    } catch (cause) {
      const next = classify(cause);
      setSession(null);
      setError(next.message);
      setStatus(next.status);
    }
  }, []);

  useEffect(() => {
    let active = true;
    authApi.session()
      .then((next) => {
        if (!active) return;
        setSession(next);
        setError(null);
        setStatus("authenticated");
      })
      .catch((cause) => {
        if (!active) return;
        const next = classify(cause);
        setSession(null);
        setError(next.message);
        setStatus(next.status);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const invalidate = () => {
      setSession(null);
      setError(null);
      setStatus("unauthenticated");
    };
    window.addEventListener("acalys:session-invalidated", invalidate);
    return () => window.removeEventListener("acalys:session-invalidated", invalidate);
  }, []);

  const value = useMemo<AuthContextValue>(() => ({
    status,
    session,
    error,
    refresh,
    login: async (input) => {
      const result = await authApi.login(input);
      // A challenge changes nothing here on purpose: no cookie was set, so the status stays whatever it
      // was, and the screen that asked to sign in owns the second step.
      if (isMfaChallenge(result)) return result;
      setSession(result);
      setError(null);
      setStatus("authenticated");
      return result;
    },
    completeMfaLogin: async (challengeToken, code) => {
      const next = await authApi.completeMfaLogin({ challengeToken, code });
      setSession(next);
      setError(null);
      setStatus("authenticated");
      return next;
    },
    signup: async (input) => {
      const next = await authApi.signup(input);
      setSession(next);
      setError(null);
      setStatus("authenticated");
      return next;
    },
    logout: async () => {
      await authApi.logout();
      setSession(null);
      setError(null);
      setStatus("unauthenticated");
    },
    logoutAll: async () => {
      const result = await authApi.logoutAll();
      setSession(null);
      setError(null);
      setStatus("unauthenticated");
      return result.revokedCount;
    },
    switchOrganization: async (organizationId) => {
      const next = await authApi.switchOrganization(organizationId);
      setSession(next);
      setError(null);
      setStatus("authenticated");
      return next;
    },
    createOrganization: async (name) => {
      const next = await authApi.createOrganization(name);
      setSession(next);
      setError(null);
      setStatus("authenticated");
      return next;
    },
  }), [error, refresh, session, status]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used within AuthProvider");
  return value;
}
