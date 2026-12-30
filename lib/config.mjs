import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export const DEFAULT_EXCLUDES = [
  '.git/**',
  '.github/**',
  'node_modules/**',
  'test/**',
  'tests/**',
  'out/**',
  'docs/**',
  'tools/**',
  'coverage/**',
  'tmp/**',
  '*.md',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'tsconfig.*.json',
  'vite.config.*',
  'eslint.config.*',
  'sprok-desktop.png',
  'sprok-phone.png',
];

export function parseList(val) {
  if (!val) return [];
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  return String(val)
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function readJsonIfExists(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function detectDeployDir(root) {
  for (const candidate of ['dist', 'build']) {
    if (existsSync(join(root, candidate, 'index.html'))) return candidate;
  }
  return '.';
}

export function normalizeOrigin(rawUrl) {
  const u = new URL(rawUrl || 'https://sprokify.com');
  return u.origin;
}

export function slugFromRepo(repo, fallbackDir) {
  const base = repo ? repo.split('/').pop() : basename(fallbackDir);
  return String(base || 'artifact')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function resolveMode(rawMode, env = process.env) {
  const m = String(rawMode || 'auto').trim().toLowerCase();
  if (m === 'draft' || m === 'live' || m === 'promote') return m;
  if (env.GITHUB_EVENT_NAME === 'pull_request') return 'draft';
  return 'live';
}

export function loadConfig({ cwd = process.cwd(), flags = {}, env = process.env } = {}) {
  const root = resolve(cwd);
  const manifest = readJsonIfExists(join(root, 'sprok.json')) || {};
  const dep = manifest.deploy && typeof manifest.deploy === 'object' ? manifest.deploy : {};

  const url = normalizeOrigin(flags.url || env.SPROK_URL || dep.url || 'https://sprokify.com');
  const slug =
    flags.slug ||
    env.SPROK_SLUG ||
    manifest.slug ||
    dep.slug ||
    slugFromRepo(env.GITHUB_REPOSITORY, root);

  const dirRel = flags.dir || env.SPROK_DIR_INPUT || dep.dir || detectDeployDir(root);
  const dir = resolve(root, dirRel);

  const includeFlag = parseList(flags.include || env.SPROK_INCLUDE);
  const include = includeFlag.length ? includeFlag : parseList(dep.include);

  const excludeFlag = parseList(flags.exclude || env.SPROK_EXCLUDE);
  const depExclude = parseList(dep.exclude);
  const exclude = [...DEFAULT_EXCLUDES, ...depExclude, ...excludeFlag];

  const notesPath = flags.notes || env.SPROK_NOTES || dep.notes || '';
  const rulesPath = flags.rules || env.SPROK_RULES || dep.rules || '';
  const schemaPath = flags.schema || env.SPROK_SCHEMA || dep.schema || '';
  const coverPath = flags.cover || env.SPROK_COVER || dep.cover || '';

  const playtest = parseBool(flags.playtest ?? env.SPROK_PLAYTEST ?? dep.playtest ?? false);
  const create = parseBool(flags.create ?? env.SPROK_CREATE ?? false);
  const force = parseBool(flags.force ?? env.SPROK_FORCE ?? false);
  const prComment = parseBool(flags['pr-comment'] ?? env.SPROK_PR_COMMENT ?? true);
  const mode = resolveMode(flags.mode || env.SPROK_MODE || 'auto', env);

  return {
    root,
    dir,
    dirRel,
    url,
    slug,
    include,
    exclude,
    notesPath: notesPath ? resolve(root, notesPath) : null,
    rulesPath: rulesPath ? resolve(root, rulesPath) : null,
    schemaPath: schemaPath ? resolve(root, schemaPath) : null,
    coverPath: coverPath ? resolve(root, coverPath) : null,
    playtest,
    create,
    force,
    prComment,
    mode,
    title: flags.title || env.SPROK_TITLE || manifest.title || slug,
    category: flags.category || env.SPROK_CATEGORY || manifest.category || '',
    tags: parseList(flags.tags || env.SPROK_TAGS || manifest.tags),
    description: flags.description || env.SPROK_DESCRIPTION || manifest.description || '',
    token: flags.token || env.SPROK_TOKEN || '',
  };
}

export function parseBool(v) {
  if (typeof v === 'boolean') return v;
  const s = String(v ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}
