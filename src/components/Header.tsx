import React, { useState } from 'react';
import {
  Bug,
  History,
  Info,
  Workflow,
  Sparkles,
  Activity,
  FolderGit2,
  TrendingUp,
  LogIn,
  LogOut,
  UserCheck,
  X,
} from 'lucide-react';
import { authClient, useAuthSession } from '../services/authClient';
import { mcpClient } from '../services/mcpClient';
import { storageService } from '../services/storage';

interface HeaderProps {
  activeTab:
    | 'debug'
    | 'repository'
    | 'transformer'
    | 'production'
    | 'predictive'
    | 'history'
    | 'about';
  setActiveTab: (
    tab:
      | 'debug'
      | 'repository'
      | 'transformer'
      | 'production'
      | 'predictive'
      | 'history'
      | 'about'
  ) => void;
  historyCount: number;
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  setActiveTab,
  historyCount,
}) => {
  const { user, isAuthenticated } = useAuthSession();
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setIsSubmitting(true);
    try {
      const result =
        authMode === 'login'
          ? await authClient.login(email.trim(), password)
          : await authClient.register(email.trim(), password, name.trim() || 'Developer');

      if (result.success) {
        setShowAuthModal(false);
        setPassword('');
      } else {
        setAuthError(result.error || 'Authentication failed.');
      }
    } catch (err: any) {
      setAuthError(err?.message || 'Network error during authentication.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
      <header className="border-b border-slate-800/80 bg-[#0d121f]/90 backdrop-blur-md sticky top-0 z-40 w-full overflow-x-hidden">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-2 min-w-0">
          {/* Logo and Stage Badge */}
          <div className="flex items-center gap-3 shrink-0">
            <div
              onClick={() => setActiveTab('debug')}
              className="flex items-center gap-2.5 cursor-pointer group"
            >
              <div className="w-9 h-9 rounded-lg bg-gradient-to-tr from-cyan-600 via-indigo-500 to-purple-600 flex items-center justify-center shadow-lg shadow-indigo-500/20 group-hover:scale-105 transition-transform duration-200">
                <Bug className="w-5 h-5 text-white" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-bold text-lg text-slate-100 tracking-tight font-mono">
                    DevFix<span className="text-cyan-400">.ai</span>
                  </span>
                  <span className="hidden md:inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold tracking-wide uppercase bg-indigo-950/90 text-indigo-300 border border-indigo-500/60 shadow-sm">
                    <TrendingUp className="w-3 h-3 text-indigo-400" />
                    Engineering Platform
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 hidden lg:block font-mono">
                  Multi-Agent &bull; Static &amp; Hybrid Analysis &bull; Repository &amp; Predictive Ops
                </p>
              </div>
            </div>
          </div>

          {/* Navigation Tabs + Account Control */}
          <div className="flex items-center gap-2 overflow-x-auto min-w-0">
            <nav className="flex items-center gap-1 sm:gap-1.5">
              <button
                type="button"
                onClick={() => setActiveTab('debug')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all whitespace-nowrap ${
                  activeTab === 'debug'
                    ? 'bg-slate-800 text-cyan-300 border border-cyan-500/30 shadow-sm font-semibold'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                }`}
              >
                <Workflow className="w-4 h-4" />
                <span>Workspace</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('repository')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all whitespace-nowrap ${
                  activeTab === 'repository'
                    ? 'bg-gradient-to-r from-cyan-950 to-blue-950 text-cyan-300 border border-cyan-500/50 shadow-sm font-semibold'
                    : 'text-cyan-400/80 hover:text-cyan-200 hover:bg-cyan-950/40'
                }`}
              >
                <FolderGit2 className="w-4 h-4 text-cyan-400" />
                <span>Repository Debugger</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('predictive')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all whitespace-nowrap ${
                  activeTab === 'predictive'
                    ? 'bg-gradient-to-r from-indigo-950 to-cyan-950 text-indigo-300 border border-indigo-500/50 shadow-sm font-semibold'
                    : 'text-indigo-400/90 hover:text-indigo-200 hover:bg-indigo-950/40'
                }`}
              >
                <TrendingUp className="w-4 h-4 text-indigo-400" />
                <span>Quality &amp; Predictive Ops</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('transformer')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all whitespace-nowrap ${
                  activeTab === 'transformer'
                    ? 'bg-gradient-to-r from-purple-900/80 to-indigo-900/80 text-purple-200 border border-purple-500/40 shadow-sm font-semibold'
                    : 'text-purple-300/80 hover:text-purple-200 hover:bg-purple-950/40'
                }`}
              >
                <Sparkles className="w-4 h-4 text-purple-400" />
                <span>Transformer Lab</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('production')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all whitespace-nowrap ${
                  activeTab === 'production'
                    ? 'bg-gradient-to-r from-emerald-950 to-cyan-950 text-emerald-300 border border-emerald-500/40 shadow-sm font-semibold'
                    : 'text-emerald-400/80 hover:text-emerald-200 hover:bg-emerald-950/40'
                }`}
              >
                <Activity className="w-4 h-4 text-emerald-400" />
                <span>Telemetry</span>
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('history')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all whitespace-nowrap ${
                  activeTab === 'history'
                    ? 'bg-slate-800 text-cyan-300 border border-cyan-500/30 shadow-sm font-semibold'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                }`}
              >
                <History className="w-4 h-4" />
                <span>History</span>
                {historyCount > 0 && (
                  <span className="ml-0.5 text-[10px] px-1.5 py-0.2 rounded bg-slate-700 text-slate-300 font-mono">
                    {historyCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => setActiveTab('about')}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-sm font-medium transition-all whitespace-nowrap ${
                  activeTab === 'about'
                    ? 'bg-slate-800 text-cyan-300 border border-cyan-500/30 shadow-sm font-semibold'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/50'
                }`}
              >
                <Info className="w-4 h-4" />
                <span>About</span>
              </button>
            </nav>

            {/* Account Button */}
            <div className="pl-2 border-l border-slate-800 shrink-0">
              {isAuthenticated && user ? (
                <div className="flex items-center gap-1.5">
                  <span
                    className="hidden xl:inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-950/60 border border-emerald-700/50 text-emerald-300 text-[11px] font-mono"
                    title={`${user.email} (${user.role})`}
                  >
                    <UserCheck className="w-3 h-3" />
                    {user.name}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      storageService.clearHistory(user.id);
                      mcpClient.clearClientActivity();
                      await authClient.logout();
                    }}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-mono bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition"
                    title="Sign Out"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Sign Out</span>
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setAuthError(null);
                    setShowAuthModal(true);
                  }}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-mono bg-cyan-950/70 hover:bg-cyan-900/70 text-cyan-300 border border-cyan-700/60 transition whitespace-nowrap"
                >
                  <LogIn className="w-3.5 h-3.5" />
                  <span>Sign In</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* Authentication Modal */}
      {showAuthModal && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-[#111726] border border-slate-700 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between p-4 border-b border-slate-800 bg-[#131b2e]">
              <h2 className="text-sm font-mono font-bold text-white">
                {authMode === 'login' ? 'Sign In to DevFix AI' : 'Create Developer Account'}
              </h2>
              <button
                type="button"
                onClick={() => setShowAuthModal(false)}
                className="text-slate-400 hover:text-white p-1 rounded hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAuthSubmit} className="p-5 space-y-3 text-xs font-mono">
              {authError && (
                <div className="p-3 rounded-lg bg-rose-950/60 border border-rose-800 text-rose-300">
                  {authError}
                </div>
              )}

              {authMode === 'register' && (
                <div>
                  <label className="text-slate-300 block mb-1">Display Name</label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Engineer Name"
                    className="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-cyan-500"
                  />
                </div>
              )}

              <div>
                <label className="text-slate-300 block mb-1">Email Address</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="engineer@example.com"
                  className="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div>
                <label className="text-slate-300 block mb-1">Password (min 8 chars)</label>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full bg-[#0b0f17] border border-slate-700 rounded-lg px-3 py-2 text-slate-100 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <div className="pt-2 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setAuthError(null);
                    setAuthMode(authMode === 'login' ? 'register' : 'login');
                  }}
                  className="text-cyan-400 hover:text-cyan-300 underline"
                >
                  {authMode === 'login' ? 'Need an account? Register' : 'Already registered? Sign In'}
                </button>

                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white font-bold disabled:opacity-50"
                >
                  {isSubmitting ? 'Submitting...' : authMode === 'login' ? 'Sign In' : 'Register'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
};
