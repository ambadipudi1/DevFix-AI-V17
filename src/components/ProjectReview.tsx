import React, { useState, useRef, useEffect } from 'react';
import { authFetch } from '../services/authClient';
import type { analyzeProject } from '../../server/repository/pythonProject';

type Report = Awaited<ReturnType<typeof analyzeProject>>;
const button =
  'px-4 py-2.5 text-xs font-semibold text-cyan-100 bg-cyan-950 border border-cyan-700/60 hover:bg-cyan-900 rounded-xl disabled:opacity-50';
const post = (url: string, data: object, signal?: AbortSignal) =>
  authFetch('/api/repositories/' + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
  });
function save(name: string, data: Blob) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(data);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function GitHubInput({ onImport }: { onImport: (url: string) => Promise<void> }) {
  const [url, set] = useState(''),
    [busy, toggle] = useState(false);
  return (
    <form
      className="flex gap-2 flex-wrap mt-4"
      onSubmit={async (e) => {
        e.preventDefault();
        toggle(true);
        try {
          await onImport(url.trim());
        } finally {
          toggle(false);
        }
      }}
    >
      <input
        required
        type="url"
        aria-label="Public GitHub repository URL"
        className="bg-[#0b0f17] flex-1 min-w-0 p-3 rounded-xl text-sm text-white border border-slate-700"
        placeholder="https://github.com/owner/repository"
        value={url}
        onChange={(e) => set(e.target.value)}
      />
      <button disabled={busy || !url.trim()} className={button}>
        {busy ? 'Importing…' : 'Import public GitHub repo'}
      </button>
    </form>
  );
}
export function ProjectReview({ repo, description }: { repo: string; description: string }) {
  const [report, set] = useState<Report>(),
    [error, fail] = useState(''),
    [events, log] = useState<string[]>([]);
  const [busy, toggle] = useState(false),
    [consent, allow] = useState(false),
    [pr, link] = useState('');
  const ctl = useRef<AbortController | null>(null);
  useEffect(() => () => ctl.current?.abort(), []);
  async function run() {
    const controller = new AbortController();
    ctl.current = controller;
    set(undefined);
    fail('');
    log([]);
    link('');
    toggle(true);
    try {
      const res = await post(
        repo + '/python',
        { description, externalAiConsent: consent },
        controller.signal,
      );
      if (!res.ok || !res.body)
        throw Error(
          'Analysis request failed (' + res.status + '). Check your session and description length.',
        );
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '',
        doneReport = false;
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        const lines = (pending + r.value).split('\n');
        pending = lines.pop() || '';
        for (const line of lines) {
          const row = JSON.parse(line);
          if (row.error) throw Error(row.error);
          if (row.event) log((xs) => [...xs.slice(-79), row.event]);
          if (row.data) {
            set(row.data);
            doneReport = true;
          }
        }
      }
      if (!doneReport) throw Error('Stream ended before results arrived.');
    } catch (e) {
      fail(controller.signal.aborted ? 'Cancelled.' : String(e));
    } finally {
      toggle(false);
      allow(false);
    }
  }
  async function action(kind: 'zip' | 'draft') {
    if (!report) return;
    const approval = report.origin?.slug + '@' + report.origin?.sha;
    if (
      kind === 'draft' &&
      !confirm(
        'Create a new branch, commit these reviewed edits and open a draft PR for ' + approval + '?',
      )
    )
      return;
    fail('');
    toggle(true);
    try {
      const r = await post(repo + '/candidates/' + report.id + '/' + kind, { approval });
      if (!r.ok) throw Error((await r.json()).error || 'Request failed');
      if (kind === 'zip') save('devfix-' + report.status + '.zip', await r.blob());
      else link((await r.json()).url);
    } catch (e) {
      fail(String(e));
    } finally {
      toggle(false);
    }
  }
  return (
    <section className="space-y-4 text-sm text-slate-300">
      <label className="block text-xs">
        <input
          type="checkbox"
          checked={consent}
          disabled={busy}
          onChange={(e) => allow(e.target.checked)}
        />{' '}
        Allow Gemini to receive relevant Python files and this description for this run
      </label>
      <div className="flex gap-3 flex-wrap">
        <button className={button} disabled={busy} onClick={run}>
          {busy ? 'Working…' : 'Analyze Python project'}
        </button>
        {busy && !report && (
          <button className={button} onClick={() => ctl.current?.abort()}>
            Cancel
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-rose-300">
          {error}
        </p>
      )}
      {!!events.length && (
        <details open={busy}>
          <summary className="cursor-pointer text-cyan-300" aria-live="polite">
            {events.at(-1)}
          </summary>
          <pre className="p-2 max-h-36 overflow-auto text-xs">{events.join('\n')}</pre>
        </details>
      )}
      {report && (
        <>
          <h3 className="text-lg text-white font-bold">
            {report.changes.length} proposed edits · {report.status.replace('_', ' ')}
          </h3>
          {report.origin && (
            <p className="font-mono break-all">
              {report.origin.slug} · {report.origin.sha}
            </p>
          )}
          <details>
            <summary className="cursor-pointer">
              {report.modules.length} modules · {report.tests.length} test files ·{' '}
              {report.manifests.length} manifests
            </summary>
            <p className="break-all">{report.manifests.concat(report.tests).join(', ')}</p>
            {report.modules.map((m) => (
              <article key={m.file} className="py-3 border-b border-slate-700 break-words">
                <b className="text-cyan-300">{m.file}</b>
                <p>Symbols · {m.symbols.join(', ') || '—'}</p>
                <p>Imports · {m.imports.join(', ') || '—'}</p>
                <p>Related tests · {m.related.join(', ') || '—'}</p>
                {m.findings.map((f, i) => (
                  <p key={i}>
                    Line {f.line} · {f.type} · {f.detail}
                  </p>
                ))}
              </article>
            ))}
          </details>
          {report.suite && (
            <div className="p-3 rounded-xl bg-slate-950 text-sm">
              <b>{report.suite.framework} · isolated project checks</b>
              <p>
                Original · {report.suite.baseline.status} · {report.suite.baseline.count ?? 'Unknown'}{' '}
                tests
              </p>
              <p>
                Candidate · {report.suite.candidate.status} · {report.suite.candidate.count ?? 'Unknown'}{' '}
                tests
              </p>
            </div>
          )}
          {report.notes.map((n, i) => (
            <p className="text-amber-200 break-words" key={i}>
              {n}
            </p>
          ))}
          {report.changes.map((c) => (
            <article key={c.path} className="space-y-2 min-w-0">
              <h4 className="text-white font-bold break-all">{c.path}</h4>
              <p>{c.summary}</p>
              <p>
                Function checks · {c.status} · {c.tests ?? 'Unknown'} tests
              </p>
              <p>{c.review}</p>
              <pre className="p-3 text-xs max-h-80 overflow-auto bg-slate-950 rounded-xl">
                {c.diff.split('\n').map((line, i) => (
                  <div
                    key={i}
                    className={
                      line.startsWith('+')
                        ? 'text-emerald-300'
                        : line.startsWith('-')
                          ? 'text-rose-300'
                          : 'text-slate-300'
                    }
                  >
                    {line}
                  </div>
                ))}
              </pre>
              <details>
                <summary>Original and proposed code</summary>
                <div className="grid sm:grid-cols-2 gap-2">
                  {[c.original, c.code].map((s, i) => (
                    <pre key={i} className="max-h-64 overflow-auto text-xs p-2">
                      {s}
                    </pre>
                  ))}
                </div>
              </details>
              <button
                className={button}
                onClick={() => save(c.path.split('/').pop()!, new Blob([c.code]))}
              >
                Save proposed file
              </button>
            </article>
          ))}
          <div className="flex flex-wrap gap-2">
            <button
              className={button}
              onClick={() => save('devfix-report.json', new Blob([JSON.stringify(report, null, 2)]))}
            >
              Save report
            </button>
            {!!report.changes.length && (
              <>
                <button
                  className={button}
                  onClick={() =>
                    save(
                      'devfix-' + report.status + '.patch',
                      new Blob(report.changes.map((c) => c.diff + '\n')),
                    )
                  }
                >
                  Save patch
                </button>
                <button className={button} disabled={busy} onClick={() => action('zip')}>
                  Download candidate ZIP
                </button>
                {report.canPublish && !pr && (
                  <button className={button} disabled={busy} onClick={() => action('draft')}>
                    Review & open draft PR
                  </button>
                )}
              </>
            )}
          </div>
          {pr && (
            <a href={pr} target="_blank" rel="noreferrer" className="text-cyan-300">
              View draft PR
            </a>
          )}
          <p className="text-xs">
            Exports may include private source. ZIP candidates expire after 15 minutes. GitHub publishing
            requires verified evidence and server authorization.
          </p>
        </>
      )}
    </section>
  );
}
