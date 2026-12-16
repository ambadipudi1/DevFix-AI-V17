import React, { useState, useMemo, useEffect, useCallback } from 'react';
import {
  History,
  Trash2,
  Search,
  Filter,
  Calendar,
  ArrowUpRight,
  Terminal,
  ShieldCheck,
  Server,
  RotateCw,
  AlertTriangle,
  Lock,
} from 'lucide-react';
import { DebugSession } from '../types';
import { storageService } from '../services/storage';
import { useAuthSession } from '../services/authClient';

interface HistoryPageProps {
  onOpenSession: (session: DebugSession) => void;
  onRefreshCount: () => void;
}

export const HistoryPage: React.FC<HistoryPageProps> = ({ onOpenSession, onRefreshCount }) => {
  const { isAuthenticated, user } = useAuthSession();
  const [sessions, setSessions] = useState<DebugSession[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [historySource, setHistorySource] = useState<'server+local' | 'local'>('local');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [languageFilter, setLanguageFilter] = useState('ALL');
  const [confirmClear, setConfirmClear] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [isClearing, setIsClearing] = useState(false);

  const loadHistory = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    const res = await storageService.fetchMergedHistory();
    setSessions(res.sessions);
    setHistorySource(res.source);
    if (res.error) {
      setErrorMessage(res.error);
    }
    setIsLoading(false);
  }, []);

  useEffect(() => {
    setConfirmClear(false);
    setSearchQuery('');
    void loadHistory();
  }, [isAuthenticated, user?.id, loadHistory]);

  const filteredSessions = useMemo(() => {
    return sessions.filter((session) => {
      const matchesLang =
        languageFilter === 'ALL' || session.language.toUpperCase() === languageFilter.toUpperCase();
      const q = searchQuery.toLowerCase();
      const codeText = 'originalCode' in session ? session.originalCode : session.code;
      const matchesSearch =
        !q ||
        codeText.toLowerCase().includes(q) ||
        (session.description && session.description.toLowerCase().includes(q)) ||
        (session.debuggingResult?.summary &&
          session.debuggingResult.summary.toLowerCase().includes(q)) ||
        session.language.toLowerCase().includes(q);
      return matchesLang && matchesSearch;
    });
  }, [sessions, searchQuery, languageFilter]);

  const handleDelete = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (busyId) return;
    setBusyId(id);
    setErrorMessage(null);
    try {
      await storageService.deleteSessionEverywhere(id);
      await loadHistory();
      onRefreshCount();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to delete session.');
    } finally {
      setBusyId(null);
    }
  };

  const handleConfirmClearAll = async () => {
    if (isClearing) return;
    setIsClearing(true);
    setErrorMessage(null);
    try {
      await storageService.clearHistoryEverywhere();
      setSessions([]);
      setConfirmClear(false);
      onRefreshCount();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to clear history.');
    } finally {
      setIsClearing(false);
    }
  };

  const formatTimestamp = (isoString: string) => {
    try {
      const date = new Date(isoString);
      return date.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return isoString;
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 animate-fadeIn overflow-x-hidden">
      {/* Top Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 mb-6 pb-4 border-b border-slate-800">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="w-8 h-8 rounded-lg bg-purple-500/20 border border-purple-500/40 flex items-center justify-center shrink-0">
              <History className="w-4 h-4 text-purple-400" />
            </div>
            <h1 className="text-xl font-bold font-mono text-slate-100">
              Multi-Agent Debugging History
            </h1>
            <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-cyan-300">
              {isAuthenticated && user
                ? `Account: ${user.email}`
                : 'Guest Browser Scope'}
            </span>
          </div>
          <p className="text-xs text-slate-400 font-mono mt-1">
            {historySource === 'server+local'
              ? 'Synchronized with your authenticated backend account history and user-scoped browser records.'
              : 'Guest sessions stored strictly in an isolated guest browser partition.'}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => void loadHistory()}
            disabled={isLoading}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-mono text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 transition-colors disabled:opacity-50"
          >
            <RotateCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          {sessions.length > 0 &&
            (confirmClear ? (
              <div className="flex items-center gap-2 font-mono text-xs flex-wrap">
                <span className="text-rose-300">Clear all {sessions.length} session(s)?</span>
                <button
                  type="button"
                  onClick={handleConfirmClearAll}
                  disabled={isClearing}
                  className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold transition-colors disabled:opacity-50"
                >
                  {isClearing ? 'Clearing...' : 'Confirm Clear'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClear(false)}
                  disabled={isClearing}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmClear(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-mono text-rose-400 hover:text-rose-300 bg-rose-950/40 hover:bg-rose-900/50 border border-rose-800/50 transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Clear History</span>
              </button>
            ))}
        </div>
      </div>

      {!isAuthenticated && (
        <div className="mb-6 bg-amber-950/30 border border-amber-700/50 rounded-xl p-3.5 flex items-center gap-2.5 text-xs font-mono text-amber-200">
          <Lock className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            Viewing guest-only history. Sign in to sync and protect debugging sessions under your developer account.
          </span>
        </div>
      )}

      {errorMessage && (
        <div className="mb-6 bg-rose-950/50 border border-rose-800 rounded-xl p-3.5 flex items-center justify-between gap-3 text-xs font-mono text-rose-200">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <span className="break-words">{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadHistory()}
            className="px-2.5 py-1 rounded bg-rose-900/60 hover:bg-rose-800 text-white shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Filter and Search Bar */}
      {sessions.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6 bg-[#111726] border border-slate-800 p-3 rounded-xl">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search code snippets, errors, or descriptions..."
              className="w-full bg-[#0b0f17] border border-slate-700/80 rounded-lg pl-9 pr-3 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:ring-1 focus:ring-purple-500 font-sans"
            />
          </div>

          <div className="flex items-center gap-2">
            <Filter className="w-3.5 h-3.5 text-slate-400" />
            <select
              value={languageFilter}
              onChange={(e) => setLanguageFilter(e.target.value)}
              className="bg-[#0b0f17] border border-slate-700 text-slate-300 text-xs rounded-lg px-2.5 py-1.5 focus:outline-none font-mono cursor-pointer"
            >
              <option value="ALL">All Languages</option>
              <option value="Python">Python</option>
              <option value="Java">Java</option>
              <option value="JavaScript">JavaScript</option>
              <option value="TypeScript">TypeScript</option>
              <option value="C">C</option>
              <option value="C++">C++</option>
              <option value="SQL">SQL</option>
              <option value="HTML">HTML</option>
              <option value="CSS">CSS</option>
            </select>
          </div>
        </div>
      )}

      {/* Loading / Empty / Sessions Grid */}
      {isLoading ? (
        <div className="bg-[#111726]/40 border border-slate-800 rounded-2xl p-12 text-center flex flex-col items-center justify-center font-mono text-xs text-slate-400">
          <RotateCw className="w-6 h-6 animate-spin text-purple-400 mb-3" />
          Loading debugging history...
        </div>
      ) : filteredSessions.length === 0 ? (
        <div className="bg-[#111726]/40 border border-slate-800 rounded-2xl p-12 text-center flex flex-col items-center justify-center">
          <History className="w-12 h-12 text-slate-600 mb-3" />
          <h3 className="text-base font-semibold text-slate-300 font-mono mb-1">
            {sessions.length === 0 ? 'No Multi-Agent Sessions Yet' : 'No Matching Sessions Found'}
          </h3>
          <p className="text-xs text-slate-400 font-sans max-w-sm">
            {sessions.length === 0
              ? 'When you run the 5-Agent Debugger, your sessions, reviewer decisions, and timeline records will appear here.'
              : 'Try clearing your search query or language filter.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredSessions.map((session) => {
            const isError = session.debuggingResult?.status === 'error_found';
            const isWarning = session.debuggingResult?.status === 'warning';
            const codeText = 'originalCode' in session ? session.originalCode : session.code;
            const exec = session.debuggingResult?.execution || ('test' in session ? session.test : undefined);
            const rev = session.debuggingResult?.review || ('review' in session ? session.review : undefined);

            return (
              <div
                key={session.id}
                onClick={() => onOpenSession(session)}
                className="bg-[#111726] border border-slate-800 hover:border-purple-500/50 rounded-xl p-4 transition-all duration-200 cursor-pointer shadow-md group flex flex-col justify-between min-w-0"
              >
                <div className="min-w-0">
                  <div className="flex items-center justify-between gap-2 mb-2 pb-2 border-b border-slate-800/80 flex-wrap">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-cyan-300">
                        {session.language}
                      </span>

                      <span
                        className={`font-mono text-[11px] px-2 py-0.5 rounded border uppercase font-medium ${
                          isError
                            ? 'bg-rose-950/60 border-rose-800/60 text-rose-300'
                            : isWarning
                            ? 'bg-amber-950/60 border-amber-800/60 text-amber-300'
                            : 'bg-emerald-950/60 border-emerald-800/60 text-emerald-300'
                        }`}
                      >
                        {session.debuggingResult?.status?.replace('_', ' ') || 'ANALYSIS'}
                      </span>

                      {rev && (
                        <span
                          className={`font-mono text-[10px] px-2 py-0.5 rounded border flex items-center gap-1 ${
                            rev.approved
                              ? 'bg-emerald-950/90 text-emerald-300 border-emerald-700/60'
                              : rev.verificationStatus === 'failed' || rev.verificationStatus === 'no_candidate'
                              ? 'bg-rose-950/90 text-rose-300 border-rose-700/60'
                              : 'bg-amber-950/90 text-amber-300 border-amber-700/60'
                          }`}
                        >
                          <ShieldCheck className="w-2.5 h-2.5" />
                          {rev.approved
                            ? 'VERIFIED'
                            : (rev.verificationStatus || 'unverified').toUpperCase()}
                        </span>
                      )}

                      {exec && (
                        <span
                          className={`font-mono text-[10px] px-2 py-0.5 rounded border flex items-center gap-1 ${
                            exec.attempted
                              ? exec.success
                                ? 'bg-emerald-950/90 text-emerald-300 border-emerald-700/60'
                                : 'bg-rose-950/90 text-rose-300 border-rose-700/60'
                              : 'bg-slate-800 text-slate-400 border-slate-700'
                          }`}
                        >
                          <Terminal className="w-2.5 h-2.5" />
                          {exec.attempted ? (exec.success ? 'TEST OK' : 'TEST FAIL') : 'STATIC'}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-mono text-slate-400 flex items-center gap-1">
                        <Calendar className="w-3 h-3 text-slate-500" />
                        {formatTimestamp(session.timestamp)}
                      </span>
                      <button
                        type="button"
                        disabled={busyId === session.id}
                        onClick={(e) => void handleDelete(session.id, e)}
                        className="text-slate-500 hover:text-rose-400 p-1 rounded hover:bg-slate-800 transition-colors disabled:opacity-50"
                        title="Delete Session"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <p className="text-xs text-slate-200 line-clamp-2 mb-3 font-sans leading-relaxed break-words">
                    {session.debuggingResult?.summary}
                  </p>

                  <div className="bg-[#090d14] border border-slate-800/70 rounded-lg p-2.5 mb-3 font-mono text-xs text-slate-400 max-h-24 overflow-hidden relative">
                    <pre className="line-clamp-3 whitespace-pre-wrap break-all">{codeText}</pre>
                    <div className="absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-[#090d14] to-transparent pointer-events-none"></div>
                  </div>
                </div>

                <div className="flex items-center justify-between text-xs font-mono text-slate-400 pt-2 border-t border-slate-800/60">
                  <span className="text-emerald-400 flex items-center gap-1">
                    <Server className="w-3 h-3 text-emerald-400" />
                    5 Agents
                  </span>
                  <span className="text-cyan-400 group-hover:text-cyan-300 flex items-center gap-1">
                    Open in Workspace <ArrowUpRight className="w-3.5 h-3.5" />
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
