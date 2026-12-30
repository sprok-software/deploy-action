import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { detectDeployDir, normalizeOrigin, parseList, slugFromRepo } from './config.mjs';
import { apiRequest } from './upload.mjs';

function detectGitHubRemote(root) {
  try {
    const out = execFileSync('git', ['remote', '-v'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const match = out.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\s/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function detectBranch(root) {
  try {
    const b = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return b || 'main';
  } catch {
    return 'main';
  }
}

function detectBuildCmd(root) {
  const pkgPath = join(root, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg?.scripts?.build) return 'npm ci && npm run build';
  } catch {
    return null;
  }
  return null;
}

export function buildWorkflowYaml({ slug, branch, url, buildCmd, playtest = false }) {
  const buildStep = buildCmd
    ? `\n      - uses: actions/setup-node@v4\n        with:\n          node-version: '22'\n      - run: ${buildCmd}`
    : '';
  return `name: Deploy to Sprok

on:
  push:
    branches: [${branch}]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: write
  id-token: write

jobs:
  deploy:
    if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4${buildStep}
      - uses: sprok-software/deploy-action@v1
        with:
          slug: ${slug}
          url: ${url}
          mode: \${{ github.event_name == 'pull_request' && 'draft' || 'live' }}${playtest ? '\n          playtest: true' : ''}
`;
}

export async function runInit({ cwd = process.cwd(), flags = {}, env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const root = resolve(cwd);
  const url = normalizeOrigin(flags.url || env.SPROK_URL || 'https://sprokify.com');
  const repo = flags.repo || detectGitHubRemote(root);
  const branch = flags.branch || detectBranch(root);
  const slug = flags.slug || slugFromRepo(repo, root);
  const dir = flags.dir || detectDeployDir(root);
  const buildCmd = flags.static ? null : detectBuildCmd(root);

  const manifestPath = join(root, 'sprok.json');
  const existing = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : {};
  const description = flags.description ?? existing.description;
  const category = flags.category ?? existing.category;
  const tags = flags.tags !== undefined ? parseList(flags.tags) : existing.tags;
  const nextManifest = {
    ...existing,
    slug: existing.slug || slug,
    ...(description ? { description: String(description) } : {}),
    ...(category ? { category: String(category) } : {}),
    ...(Array.isArray(tags) && tags.length > 0 ? { tags } : {}),
    deploy: {
      ...(existing.deploy || {}),
      dir,
    },
  };
  writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2) + '\n');

  const wfDir = join(root, '.github', 'workflows');
  const wfPath = join(wfDir, 'sprok.yml');
  mkdirSync(wfDir, { recursive: true });
  writeFileSync(wfPath, buildWorkflowYaml({ slug: nextManifest.slug, branch, url, buildCmd, playtest: Boolean(flags.playtest) }));

  log(`Wrote ${manifestPath}`);
  log(`Wrote ${wfPath}`);

  const token = flags.token || env.SPROK_TOKEN || '';
  if (flags.bind && token && repo) {
    const res = await apiRequest(url, `/api/v1/artifacts/${encodeURIComponent(nextManifest.slug)}/github-deploy`, {
      method: 'PUT',
      token,
      body: { repository: repo, branch, allow_pr_drafts: true, sync_source_url: true },
      fetchImpl,
    });
    if (!res.ok) {
      throw new Error(`Failed to bind GitHub OIDC on ${url}: ${res.json?.error?.message || res.status}`);
    }
    log(`Bound ${repo} (${branch}) -> ${nextManifest.slug} on ${url}`);
  } else if (repo) {
    log(`Next: connect ${repo} (${branch}) to "${nextManifest.slug}" at ${url}/make or Manage -> Versions, then push.`);
  }
  return { slug: nextManifest.slug, repo, branch, dir, url, manifestPath, wfPath };
}
