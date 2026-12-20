import { config } from '../config/env';

export interface Origin {
  slug: string;
  branch: string;
  sha: string;
  tree: string;
}
export function githubSlug(url: unknown) {
  const m =
    typeof url === 'string' &&
    /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_][a-z0-9._-]{0,99})\/?$/i.exec(
      url.trim(),
    );
  if (!m) throw Error('Enter a public https://github.com/owner/repository URL.');
  return m[1] + '/' + m[2].replace(/\.git$/i, '');
}
async function request(url: string, signal: AbortSignal, limit: number, body?: object, token?: string) {
  const res = await fetch(url, {
    signal,
    redirect: 'error',
    headers: {
      'User-Agent': 'DevFix-AI',
      Accept: 'application/vnd.github+json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok || !res.body)
    throw Error(
      'GitHub HTTP ' +
        res.status +
        (res.status === 403 || res.status === 429 ? ' — check permissions or rate limits.' : ''),
    );
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((bytes += value.length) > limit) {
      await reader.cancel();
      throw Error('GitHub response exceeds size limit.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
const api = (slug: string) => 'https://api.github.com/repos/' + slug;
export async function head(slug: string, signal: AbortSignal): Promise<Origin> {
  const get = async (p: string) =>
    JSON.parse((await request(api(slug) + p, signal, 4_000_000)).toString());
  const metadata = await get('');
  const branch = metadata.default_branch;
  if (metadata.private !== false || typeof branch !== 'string') throw Error('Public repositories only.');
  const commit = await get('/commits/' + encodeURIComponent(branch));
  const sha = commit.sha,
    tree = commit.commit?.tree?.sha;
  if (![sha, tree].every((s) => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s)))
    throw Error('Invalid GitHub revision.');
  return { slug, branch, sha, tree };
}
export async function downloadProject(url: unknown, signal: AbortSignal) {
  const origin = await head(githubSlug(url), signal);
  const bytes = await request(
    'https://codeload.github.com/' + origin.slug + '/zip/' + origin.sha,
    signal,
    config.maxRepoImportBytes,
  );
  return { origin, bytes };
}

// Only new refs. The server never updates an existing branch or merges a PR.
export async function draft(
  origin: Origin,
  id: string,
  changes: { path: string; code: string }[],
  token: string,
) {
  const signal = AbortSignal.timeout(45000);
  const current = await head(origin.slug, signal);
  if (current.sha !== origin.sha || current.branch !== origin.branch)
    throw Error('Base changed. Re-import and review.');
  const post = async (p: string, b: object) =>
    JSON.parse((await request(api(origin.slug) + p, signal, 2_000_000, b, token)).toString());
  const branch = 'devfix/' + id;
  const tree = await post('/git/trees', {
    base_tree: origin.tree,
    tree: changes.map((c) => ({ path: c.path, mode: '100644', type: 'blob', content: c.code })),
  });
  const commit = await post('/git/commits', {
    message: 'fix: reviewed Python candidate ' + id,
    tree: tree.sha,
    parents: [origin.sha],
  });
  await post('/git/refs', { ref: 'refs/heads/' + branch, sha: commit.sha });
  try {
    const pr = await post('/pulls', {
      title: 'Review Python repair ' + id,
      head: branch,
      base: origin.branch,
      draft: true,
      body: 'Verified against limited function contracts. Review the diff and run full project CI before merging.',
    });
    return { branch, url: 'https://github.com/' + origin.slug + '/pull/' + Number(pr.number) };
  } catch {
    throw Error('Branch created: ' + branch + '. Draft PR failed. Inspect that branch before retrying.');
  }
}
