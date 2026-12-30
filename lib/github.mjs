import { appendFileSync, readFileSync } from 'node:fs';

const MARKER = '<!-- sprok-deploy-preview -->';

export function writeGithubOutputs(outputs, env = process.env) {
  const outPath = env.GITHUB_OUTPUT;
  if (!outPath) return;
  const lines = [];
  for (const [k, v] of Object.entries(outputs)) {
    if (v === undefined || v === null) continue;
    const s = String(v);
    if (s.includes('\n')) {
      const delim = 'EOF_SPROK_' + Math.random().toString(36).slice(2, 10);
      lines.push(`${k}<<${delim}\n${s}\n${delim}`);
    } else {
      lines.push(`${k}=${s}`);
    }
  }
  if (lines.length) appendFileSync(outPath, lines.join('\n') + '\n');
}

export function formatSummary(res) {
  const rows = [
    ['Mode', `\`${res.mode}\``],
    ['Artifact', `\`${res.slug}\``],
    ['Version', res.version ? `v${res.version}` : '—'],
    ['Uploaded / Reused / Deleted', `${res.files_uploaded} / ${res.files_reused} / ${res.files_deleted}`],
  ];
  if (res.playtest_status) rows.push(['Playtest', `\`${res.playtest_status}\``]);
  const link = res.mode === 'draft' && res.draft_url ? res.draft_url : res.url;
  return [
    MARKER,
    `### Sprok Deploy — \`${res.slug}\``,
    link ? `**Preview / Live:** ${link}` : '',
    '',
    '| Field | Value |',
    '| --- | --- |',
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    res.skipped ? '\n_No file changes detected — skipped empty commit._' : '',
  ]
    .filter((l) => l !== '')
    .join('\n');
}

export function writeStepSummary(res, env = process.env) {
  const sumPath = env.GITHUB_STEP_SUMMARY;
  if (!sumPath) return;
  appendFileSync(sumPath, formatSummary(res) + '\n\n');
}

export function readPrContext(env = process.env) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') return null;
  const repo = env.GITHUB_REPOSITORY;
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!repo || !eventPath) return null;
  const ev = JSON.parse(readFileSync(eventPath, 'utf8'));
  const pr = ev?.pull_request;
  if (!pr?.number) return null;
  const headRepo = pr.head?.repo?.full_name;
  // Never try to comment with write permissions on fork PRs.
  if (headRepo && headRepo.toLowerCase() !== repo.toLowerCase()) return null;
  return { repo, number: pr.number };
}

export async function upsertPrComment(res, { env = process.env, fetchImpl = fetch } = {}) {
  const ghToken = env.GITHUB_TOKEN || env.GH_TOKEN;
  const ctx = readPrContext(env);
  if (!ghToken || !ctx) return { posted: false };
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const headers = {
    Authorization: `Bearer ${ghToken}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
  const body = formatSummary(res);
  const listRes = await fetchImpl(`${api}/repos/${ctx.repo}/issues/${ctx.number}/comments?per_page=100`, { headers });
  let existingId = null;
  if (listRes.ok) {
    const comments = await listRes.json();
    const hit = Array.isArray(comments) ? comments.find((c) => typeof c.body === 'string' && c.body.includes(MARKER)) : null;
    if (hit) existingId = hit.id;
  }
  const target = existingId
    ? `${api}/repos/${ctx.repo}/issues/comments/${existingId}`
    : `${api}/repos/${ctx.repo}/issues/${ctx.number}/comments`;
  const postRes = await fetchImpl(target, {
    method: existingId ? 'PATCH' : 'POST',
    headers,
    body: JSON.stringify({ body }),
  });
  return { posted: postRes.ok, updated: Boolean(existingId), status: postRes.status };
}
