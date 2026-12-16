import { useState, useEffect } from 'react';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: 'developer' | 'admin';
  createdAt?: string;
}

class AuthClientStore {
  // Keep JWT strictly in memory (avoid persisting credentials to browser storage)
  private token: string | null = null;
  private user: AuthUser | null = null;
  private listeners = new Set<() => void>();

  public getToken(): string | null {
    return this.token;
  }

  public getUser(): AuthUser | null {
    return this.user;
  }

  public isAuthenticated(): boolean {
    return Boolean(this.token && this.user);
  }

  public setSession(token: string, user: AuthUser): void {
    this.token = token;
    this.user = user;
    this.notify();
  }

  public clearSession(): void {
    this.token = null;
    this.user = null;
    this.notify();
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.listeners.forEach((fn) => fn());
  }

  public getAuthHeaders(extraHeaders?: HeadersInit): Headers {
    const headers = new Headers(extraHeaders);
    if (this.token) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    return headers;
  }

  public async login(email: string, password: string): Promise<{ success: boolean; error?: string }> {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.token || !data.user) {
      return { success: false, error: data?.error?.message || `Login failed (${res.status})` };
    }
    this.setSession(data.token, data.user);
    return { success: true };
  }

  public async register(
    email: string,
    password: string,
    name: string
  ): Promise<{ success: boolean; error?: string }> {
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success || !data.token || !data.user) {
      return { success: false, error: data?.error?.message || `Registration failed (${res.status})` };
    }
    this.setSession(data.token, data.user);
    return { success: true };
  }

  public async logout(): Promise<void> {
    try {
      await fetch('/api/auth/logout', { method: 'POST', headers: this.getAuthHeaders() });
    } catch {
      // ignore network failure on stateless logout
    }
    this.clearSession();
  }
}

export const authClient = new AuthClientStore();

export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const headers = authClient.getAuthHeaders(init.headers);
  return fetch(input, { ...init, headers });
}

export function useAuthSession() {
  const [user, setUser] = useState<AuthUser | null>(() => authClient.getUser());
  const [token, setToken] = useState<string | null>(() => authClient.getToken());

  useEffect(() => {
    return authClient.subscribe(() => {
      setUser(authClient.getUser());
      setToken(authClient.getToken());
    });
  }, []);

  return {
    user,
    token,
    isAuthenticated: Boolean(token && user),
    isAdmin: user?.role === 'admin',
  };
}
