import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { compileGlobs, matchesAny, toPosix } from './glob.mjs';
import { readJsonIfExists } from './config.mjs';

const COVER_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const MAX_MULTIPART_FILES = 60;
const MAX_SAFE_REQUEST_BYTES = 8 * 1024 * 1024;
const CONCURRENCY = 4;

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function collectFiles({ dir, include = [], exclude = [] }) {
  if (!existsSync(dir)) {
    throw new Error(`Deploy directory does not exist: ${dir}`);
  }
  const incRx = compileGlobs(include);
  const excRx = compileGlobs(exclude);
  const files = [];

  function walk(cur) {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = join(cur, ent.name);
      const rel = toPosix(relative(dir, full));
      if (!rel) continue;
      if (ent.isDirectory()) {
        if (matchesAny(rel + '/__probe__', excRx) && incRx.length === 0) continue;
        walk(full);
      } else if (ent.isFile()) {
        if (incRx.length > 0) {
          if (!matchesAny(rel, incRx)) continue;
          if (matchesAny(rel, excRx) && !rel.endsWith('sprok.json')) continue;
        } else if (matchesAny(rel, excRx)) {
          continue;
        }
        const bytes = readFileSync(full);
        files.push({ path: rel, full, size: bytes.length, hash: sha256Hex(bytes), bytes });
      }
    }
  }

  walk(dir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export function computeDelta(localFiles, remoteFiles = []) {
  const remoteMap = new Map();
  for (const rf of remoteFiles) {
    if (rf && rf.path && rf.hash) remoteMap.set(rf.path, rf.hash);
  }
  const localPaths = new Set();
  const toUpload = [];
  const unchanged = [];
  for (const lf of localFiles) {
    localPaths.add(lf.path);
    const rHash = remoteMap.get(lf.path);
    if (rHash && rHash === lf.hash && lf.path !== 'sprok.json') {
      unchanged.push(lf);
    } else if (rHash && rHash === lf.hash && lf.path === 'sprok.json') {
      unchanged.push(lf);
    } else {
      toUpload.push(lf);
    }
  }
  const toDelete = [];
  for (const path of remoteMap.keys()) {
    if (!localPaths.has(path)) toDelete.push(path);
  }
  toDelete.sort();
  return { toUpload, unchanged, toDelete };
}

export async function apiRequest(url, path, { method = 'GET', token, body, headers = {}, fetchImpl = fetch } = {}) {
  const reqHeaders = { Accept: 'application/json', ...headers };
  if (token) reqHeaders.Authorization = `Bearer ${token}`;
  let payload = body;
  if (body !== undefined && !(body instanceof Uint8Array) && !(body instanceof FormData) && typeof body !== 'string') {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetchImpl(`${url}${path}`, { method, headers: reqHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text, headers: res.headers };
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

function packMultipartBatches(files, maxBytes) {
  const safeMax = Math.max(64 * 1024, Math.floor(maxBytes * 0.85));
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const f of files) {
    const est = f.size + 512;
    if (cur.length > 0 && (cur.length >= MAX_MULTIPART_FILES || curBytes + est > safeMax)) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(f);
    curBytes += est;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

async function uploadSingleRange(url, artifactId, uploadId, file, chunkLimit, token, fetchImpl) {
  const chunkSize = Math.max(64 * 1024, Math.floor(chunkLimit * 0.9));
  const encodedPath = encodeURIComponent(file.path);
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + chunkSize) - 1;
    const slice = file.bytes.subarray(offset, end + 1);
    const res = await apiRequest(url, `/api/v1/artifacts/${artifactId}/uploads/${uploadId}/files/${encodedPath}`, {
      method: 'PUT',
      token,
      body: slice,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${offset}-${end}/${file.size}`,
      },
      fetchImpl,
    });
    if (!res.ok) {
      throw new Error(`Failed chunked upload of ${file.path} (${offset}-${end}): ${res.json?.error?.message || res.status}`);
    }
    offset = end + 1;
  }
}

async function stageChangedFiles({ url, artifactId, uploadId, files, requestBytes, token, fetchImpl }) {
  const large = [];
  const normal = [];
  for (const f of files) {
    if (f.size > Math.floor(requestBytes * 0.85)) large.push(f);
    else normal.push(f);
  }
  const uploadMultipartBatch = async (batch) => {
    const form = new FormData();
    for (const f of batch) {
      form.append(f.path, new Blob([f.bytes], { type: 'application/octet-stream' }), f.path);
    }
    const res = await apiRequest(url, `/api/v1/artifacts/${artifactId}/uploads/${uploadId}/files`, {
      method: 'POST',
      token,
      body: form,
      fetchImpl,
    });
    if (res.status === 413 && batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      await uploadMultipartBatch(batch.slice(0, mid));
      await uploadMultipartBatch(batch.slice(mid));
      return;
    }
    if (res.status === 413 && batch.length === 1) {
      await uploadSingleRange(
        url,
        artifactId,
        uploadId,
        batch[0],
        Math.max(512 * 1024, Math.floor(requestBytes / 2)),
        token,
        fetchImpl,
      );
      return;
    }
    if (!res.ok) {
      throw new Error(`Failed multipart upload batch (${batch.length} files): ${res.json?.error?.message || res.status}`);
    }
  };
  const batches = packMultipartBatches(normal, requestBytes);
  await runPool(batches, CONCURRENCY, uploadMultipartBatch);
  for (const f of large) {
    await uploadSingleRange(url, artifactId, uploadId, f, requestBytes, token, fetchImpl);
  }
}

export async function loadMetaExtras(cfg) {
  const extras = {};
  const notes = readJsonIfExists(cfg.notesPath);
  if (notes) {
    if (notes.note) extras.note = String(notes.note).slice(0, 280);
    if (notes.changes) extras.changes = String(notes.changes);
  }
  const rules = readJsonIfExists(cfg.rulesPath);
  if (rules !== null) extras.rules = rules;
  const schema = readJsonIfExists(cfg.schemaPath);
  if (schema !== null) extras.schema = schema;
  return extras;
}

async function createPlaceholderArtifact(cfg, token, fetchImpl) {
  const payload = {
    slug: cfg.slug,
    title: cfg.title || cfg.slug,
    files: [{ path: 'index.html', content: '<!doctype html><meta charset="utf-8"><title>Deploying…</title>' }],
  };
  if (cfg.category) payload.category = cfg.category;
  if (cfg.tags?.length) payload.tags = cfg.tags;
  if (cfg.description) payload.description = cfg.description;
  const res = await apiRequest(cfg.url, '/api/v1/artifacts', {
    method: 'POST',
    token,
    body: payload,
    fetchImpl,
  });
  if (!res.ok) {
    throw new Error(`Failed to create artifact "${cfg.slug}": ${res.json?.error?.message || res.status}`);
  }
  return res.json;
}

export async function pollPlaytest(url, artifactId, runId, token, { fetchImpl = fetch, pollMs = 2000, timeoutMs = 180_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await apiRequest(url, `/api/v1/artifacts/${artifactId}/playtest/${runId}`, { token, fetchImpl });
    if (!res.ok) {
      throw new Error(`Playtest status check failed: ${res.json?.error?.message || res.status}`);
    }
    const status = res.json?.status || res.json?.state || '';
    if (['passed', 'ok', 'failed', 'error', 'cancelled', 'timed_out', 'done'].includes(status)) {
      return { status: res.json?.verdict || status, raw: res.json };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Playtest run ${runId} timed out after ${Math.round(timeoutMs / 1000)}s.`);
}

async function syncMetadata({ cfg, artifactId, token, draftOnly, fetchImpl }) {
  if (cfg.coverPath && existsSync(cfg.coverPath) && statSync(cfg.coverPath).isFile()) {
    const ext = extname(cfg.coverPath).toLowerCase();
    const ctype = COVER_MIME[ext] || 'image/png';
    const bytes = readFileSync(cfg.coverPath);
    const covRes = await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/cover`, {
      method: 'PUT',
      token,
      body: bytes,
      headers: { 'Content-Type': ctype },
      fetchImpl,
    });
    if (!covRes.ok && !draftOnly) {
      throw new Error(`Cover upload failed: ${covRes.json?.error?.message || covRes.status}`);
    }
  }
  const ghRepo = process.env.GITHUB_REPOSITORY;
  if (ghRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ghRepo) && !draftOnly) {
    await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/source-url`, {
      method: 'PUT',
      token,
      body: { source_url: `https://github.com/${ghRepo}` },
      fetchImpl,
    }).catch(() => {});
  }
}

function initialCommitDefaults(cfg, art) {
  if ((art.version ?? 0) > 1) return {};
  const defaults = {};
  if (!art.description && cfg.description) defaults.description = cfg.description;
  if (!art.category && cfg.category) defaults.category = cfg.category;
  if ((!Array.isArray(art.tags) || art.tags.length === 0) && cfg.tags?.length) {
    defaults.tags = cfg.tags;
  }
  return defaults;
}

export async function deployArtifact(cfg, auth, { fetchImpl = fetch, log = console.log, pollMs = 2000 } = {}) {
  let effectiveMode = cfg.mode;
  if (auth.grantedMode === 'draft' && effectiveMode !== 'draft') {
    throw new Error('OIDC token is scoped to draft previews only; cannot promote live from this workflow event.');
  }
  const token = auth.token;
  let lookup = await apiRequest(cfg.url, `/api/v1/artifacts/${encodeURIComponent(cfg.slug)}?files=1`, { token, fetchImpl });
  let created = false;
  if (!lookup.ok && lookup.status === 404 && cfg.create) {
    if (auth.source === 'oidc') {
      throw new Error(`Artifact "${cfg.slug}" does not exist yet. Create and bind it on ${cfg.url}/make first.`);
    }
    const made = await createPlaceholderArtifact(cfg, token, fetchImpl);
    created = true;
    lookup = await apiRequest(cfg.url, `/api/v1/artifacts/${encodeURIComponent(made.id || cfg.slug)}?files=1`, { token, fetchImpl });
  }
  if (!lookup.ok) {
    throw new Error(`Cannot load artifact "${cfg.slug}": ${lookup.json?.error?.message || lookup.status}`);
  }
  const art = lookup.json;
  const artifactId = art.id;
  const liveUrl = art.url || `${cfg.url}/a/${art.slug || cfg.slug}`;
  const draftUrl = `${cfg.url}/a/${art.slug || cfg.slug}/draft`;

  if (effectiveMode === 'promote') {
    const extras = await loadMetaExtras(cfg);
    const prRes = await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/draft/promote`, {
      method: 'POST',
      token,
      body: extras.note || extras.changes ? { note: extras.note, changes: extras.changes } : {},
      fetchImpl,
    });
    if (!prRes.ok) {
      throw new Error(`Promote failed: ${prRes.json?.error?.message || prRes.status}`);
    }
    await syncMetadata({ cfg, artifactId, token, draftOnly: false, fetchImpl });
    return {
      slug: art.slug || cfg.slug,
      artifact_id: artifactId,
      mode: 'promote',
      version: prRes.json?.version ?? art.version,
      url: prRes.json?.url || liveUrl,
      draft_url: '',
      files_uploaded: 0,
      files_reused: 0,
      files_deleted: 0,
      playtest_status: '',
      skipped: false,
      created,
    };
  }

  const localFiles = collectFiles({ dir: cfg.dir, include: cfg.include, exclude: cfg.exclude });
  if (!localFiles.some((f) => f.path === 'index.html')) {
    throw new Error(`Deploy directory "${cfg.dir}" is missing a root index.html (${localFiles.length} files matched).`);
  }

  const delta = computeDelta(localFiles, art.files || []);
  const extras = await loadMetaExtras(cfg);
  const shouldStageDraft = effectiveMode === 'draft' || cfg.playtest;
  const initialDefaults = !shouldStageDraft ? initialCommitDefaults(cfg, art) : {};
  const hasMetaChanges = Boolean(
    extras.note || extras.changes || extras.rules || extras.schema || Object.keys(initialDefaults).length > 0,
  );

  if (delta.toUpload.length === 0 && delta.toDelete.length === 0 && !hasMetaChanges && !cfg.force) {
    log(`sprok-deploy: ${art.slug || cfg.slug} already up to date (${delta.unchanged.length} files reused).`);
    return {
      slug: art.slug || cfg.slug,
      artifact_id: artifactId,
      mode: effectiveMode,
      version: art.version ?? '',
      url: liveUrl,
      draft_url: shouldStageDraft ? draftUrl : '',
      files_uploaded: 0,
      files_reused: delta.unchanged.length,
      files_deleted: 0,
      playtest_status: '',
      skipped: true,
      created,
    };
  }

  const openRes = await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/uploads`, {
    method: 'POST',
    token,
    body: {},
    fetchImpl,
  });
  if (!openRes.ok) {
    throw new Error(`Failed to open upload session: ${openRes.json?.error?.message || openRes.status}`);
  }
  const uploadId = openRes.json.id;
  const requestBytes = Math.min(
    openRes.json.request_bytes || MAX_SAFE_REQUEST_BYTES,
    MAX_SAFE_REQUEST_BYTES,
  );

  try {
    if (delta.toUpload.length > 0) {
      log(`sprok-deploy: uploading ${delta.toUpload.length} changed file(s), reusing ${delta.unchanged.length}, deleting ${delta.toDelete.length}...`);
      await stageChangedFiles({ url: cfg.url, artifactId, uploadId, files: delta.toUpload, requestBytes, token, fetchImpl });
    }
    const commitBody = { ...initialDefaults, ...extras };
    if (shouldStageDraft) commitBody.draft = true;
    if (delta.toDelete.length > 0) commitBody.files_delete = delta.toDelete;

    const commitRes = await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/uploads/${uploadId}/commit`, {
      method: 'POST',
      token,
      body: commitBody,
      fetchImpl,
    });
    if (!commitRes.ok) {
      throw new Error(`Failed to commit upload: ${commitRes.json?.error?.message || commitRes.status}`);
    }

    let playtestStatus = '';
    if (cfg.playtest) {
      const ptStart = await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/playtest`, {
        method: 'POST',
        token,
        body: { draft: true },
        fetchImpl,
      });
      if (!ptStart.ok) {
        throw new Error(`Failed to start playtest: ${ptStart.json?.error?.message || ptStart.status}`);
      }
      const runId = ptStart.json?.id || ptStart.json?.run_id;
      const verdict = await pollPlaytest(cfg.url, artifactId, runId, token, { fetchImpl, pollMs });
      playtestStatus = verdict.status;
      if (!['passed', 'ok', 'pass'].includes(String(playtestStatus).toLowerCase())) {
        throw new Error(`Headless playtest did not pass (status: ${playtestStatus}).`);
      }
    }

    let version = commitRes.json?.version ?? art.version ?? '';
    let finalUrl = commitRes.json?.url || liveUrl;
    if (effectiveMode === 'live' && shouldStageDraft) {
      const prRes = await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/draft/promote`, {
        method: 'POST',
        token,
        body: extras.note || extras.changes ? { note: extras.note, changes: extras.changes } : {},
        fetchImpl,
      });
      if (!prRes.ok) {
        throw new Error(`Promote after playtest failed: ${prRes.json?.error?.message || prRes.status}`);
      }
      version = prRes.json?.version ?? version;
      finalUrl = prRes.json?.url || finalUrl;
    }

    await syncMetadata({ cfg, artifactId, token, draftOnly: effectiveMode === 'draft', fetchImpl });
    return {
      slug: art.slug || cfg.slug,
      artifact_id: artifactId,
      mode: effectiveMode,
      version,
      url: finalUrl,
      draft_url: effectiveMode === 'draft' ? draftUrl : '',
      files_uploaded: delta.toUpload.length,
      files_reused: delta.unchanged.length,
      files_deleted: delta.toDelete.length,
      playtest_status: playtestStatus,
      skipped: false,
      created,
    };
  } catch (err) {
    await apiRequest(cfg.url, `/api/v1/artifacts/${artifactId}/uploads/${uploadId}`, {
      method: 'DELETE',
      token,
      fetchImpl,
    }).catch(() => {});
    throw err;
  }
}
