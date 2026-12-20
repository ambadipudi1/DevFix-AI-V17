import { DebugSession, DebuggingResult, SupportedLanguage } from '../types';
import { authClient, authFetch } from './authClient';

const STORAGE_PREFIX = 'devfix_ai_debug_sessions_v1_';

function getStorageKey(userId?: string | null): string {
  const effectiveUserId = userId !== undefined ? userId : authClient.getUser()?.id;
  return `${STORAGE_PREFIX}${effectiveUserId || 'guest'}`;
}

export interface ServerDebugSessionRecord {
  id: string;
  userId?: string;
  language: string;
  originalCode: string;
  problemSummary: string;
  finalFixedCode: string;
  status:
    | 'clean'
    | 'fixed'
    | 'syntax_error'
    | 'runtime_error'
    | 'logical_error'
    | 'no_candidate'
    | 'unverified'
    | 'failed'
    | 'verified'
    | 'cancelled';
  verificationStatus?: 'no_candidate' | 'unverified' | 'failed' | 'verified' | 'cancelled';
  modelUsed: string;
  attempts: number;
  durationMs: number;
  verificationPassed: boolean;
  mcpToolsUsed: string[];
  createdAt: string;
}

export function mapServerRecordToDebugSession(rec: ServerDebugSessionRecord): DebugSession {
  const effectiveVerification =
    rec.verificationStatus ||
    (rec.status === 'verified' || (rec.verificationPassed && rec.status === 'fixed')
      ? 'verified'
      : rec.status === 'failed'
      ? 'failed'
      : rec.status === 'no_candidate'
      ? 'no_candidate'
      : rec.status === 'cancelled'
      ? 'cancelled'
      : 'unverified');

  const mappedStatus =
    rec.status === 'clean' || (effectiveVerification === 'verified' && rec.finalFixedCode === rec.originalCode)
      ? 'no_error'
      : effectiveVerification === 'verified'
      ? 'warning'
      : 'error_found';

  const debuggingResult: DebuggingResult = {
    language: (rec.language as SupportedLanguage) || 'Python',
    status: mappedStatus,
    verificationStatus: effectiveVerification,
    summary: rec.problemSummary || 'Session recorded in backend store.',
    errorTypes: rec.status === 'clean' ? [] : [String(rec.status).replace('_', ' ')],
    problems: [],
    correctedCode: rec.finalFixedCode || rec.originalCode,
    changes: [],
    execution: {
      attempted: rec.verificationPassed || effectiveVerification === 'failed',
      success: rec.verificationPassed && effectiveVerification === 'verified',
      status:
        effectiveVerification === 'verified' && rec.verificationPassed
          ? 'passed'
          : effectiveVerification === 'failed'
          ? 'failed'
          : 'skipped',
      verificationKind:
        effectiveVerification === 'verified' && rec.verificationPassed
          ? 'assertion'
          : rec.verificationPassed || effectiveVerification === 'failed'
          ? 'smoke'
          : 'none',
    },
    review: {
      approved: Boolean(rec.verificationPassed && effectiveVerification === 'verified'),
      disposition:
        effectiveVerification === 'verified' && rec.verificationPassed
          ? 'approved'
          : effectiveVerification === 'failed' || effectiveVerification === 'no_candidate'
          ? 'rejected'
          : 'unverified',
      verificationStatus: effectiveVerification,
      summary:
        effectiveVerification === 'verified' && rec.verificationPassed
          ? 'Behavioral and regression assertions verified during recorded backend session.'
          : effectiveVerification === 'failed'
          ? 'Runtime verification failed during recorded session.'
          : effectiveVerification === 'no_candidate'
          ? 'No candidate patch was produced.'
          : effectiveVerification === 'cancelled'
          ? 'Session was cancelled before completion.'
          : 'Saved without verified behavioral runtime execution.',
      remainingIssues: [],
      recommendations: [],
    },
    example: { input: '', expectedOutput: '' },
    learningTip: '',
    modelTarget: rec.modelUsed,
    elapsedMs: rec.durationMs,
    attempts: rec.attempts,
    mcpToolsUsed: rec.mcpToolsUsed || [],
  };

  return {
    id: rec.id,
    timestamp: rec.createdAt,
    language: (rec.language as SupportedLanguage) || 'Python',
    code: rec.originalCode,
    description: rec.problemSummary,
    debuggingResult,
  };
}

export const storageService = {
  getSessions(userId?: string | null): DebugSession[] {
    try {
      if (typeof localStorage === 'undefined') return [];
      const data = localStorage.getItem(getStorageKey(userId));
      if (!data) return [];
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) {
        return parsed;
      }
      return [];
    } catch (e) {
      console.error('Failed to load sessions from localStorage:', e);
      return [];
    }
  },

  saveSession(session: DebugSession, userId?: string | null): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const key = getStorageKey(userId);
      const existing = this.getSessions(userId);
      const filtered = existing.filter((s) => s.id !== session.id);
      const updated = [session, ...filtered].slice(0, 50);
      localStorage.setItem(key, JSON.stringify(updated));
    } catch (e) {
      console.error('Failed to save session to localStorage:', e);
    }
  },

  getSessionById(id: string, userId?: string | null): DebugSession | undefined {
    return this.getSessions(userId).find((s) => s.id === id);
  },

  deleteSession(id: string, userId?: string | null): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const key = getStorageKey(userId);
      const existing = this.getSessions(userId);
      const updated = existing.filter((s) => s.id !== id);
      localStorage.setItem(key, JSON.stringify(updated));
    } catch (e) {
      console.error('Failed to delete session:', e);
    }
  },

  clearHistory(userId?: string | null): void {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.removeItem(getStorageKey(userId));
    } catch (e) {
      console.error('Failed to clear history:', e);
    }
  },

  async fetchMergedHistory(): Promise<{ sessions: DebugSession[]; source: 'server+local' | 'local'; error?: string }> {
    const currentUser = authClient.getUser();
    const localSessions = this.getSessions(currentUser?.id ?? null);

    if (!authClient.isAuthenticated() || !currentUser) {
      return { sessions: localSessions, source: 'local' };
    }

    try {
      const res = await authFetch('/api/history');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          sessions: localSessions,
          source: 'local',
          error: data?.error?.message || `Failed to load account history (${res.status})`,
        };
      }

      const serverRecords: ServerDebugSessionRecord[] = Array.isArray(data.sessions) ? data.sessions : [];
      const localById = new Map<string, DebugSession>();
      for (const s of localSessions) {
        localById.set(s.id, s);
      }

      const merged: DebugSession[] = [];
      const seenIds = new Set<string>();

      for (const rec of serverRecords) {
        seenIds.add(rec.id);
        const mapped = mapServerRecordToDebugSession(rec);
        // Prefer richer local timeline/problem details only when the ID matches
        const richLocal = localById.get(rec.id);
        merged.push(richLocal || mapped);
      }

      for (const local of localSessions) {
        if (!seenIds.has(local.id)) {
          merged.push(local);
        }
      }

      return { sessions: merged, source: 'server+local' };
    } catch (err: any) {
      return {
        sessions: localSessions,
        source: 'local',
        error: err?.message || 'Unable to sync account history with server.',
      };
    }
  },

  async deleteSessionEverywhere(id: string): Promise<void> {
    const currentUser = authClient.getUser();
    this.deleteSession(id, currentUser?.id ?? null);
    if (authClient.isAuthenticated()) {
      const res = await authFetch(`/api/history/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error?.message || `Failed to delete server session (${res.status})`);
      }
    }
  },

  async clearHistoryEverywhere(): Promise<void> {
    const currentUser = authClient.getUser();
    this.clearHistory(currentUser?.id ?? null);
    if (authClient.isAuthenticated()) {
      const res = await authFetch('/api/history', { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error?.message || `Failed to clear server history (${res.status})`);
      }
    }
  },
};
