import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileGlobs, matchesAny, toPosix } from '../lib/glob.mjs';
import { loadConfig, resolveMode, slugFromRepo } from '../lib/config.mjs';
import { resolveAuth } from '../lib/auth.mjs';
import { collectFiles, computeDelta, deployArtifact, sha256Hex } from '../lib/upload.mjs';
import { upsertPrComment } from '../lib/github.mjs';
import { buildWorkflowYaml, runInit } from '../lib/init.mjs';

test('glob matching handles **, *, ?, and POSIX normalization', () => {
  assert.equal(toPosix('.\\src\\main.js'), 'src/main.js');
  const inc = compileGlobs(['index.html', 'src/**', 'assets/*.png']);
  assert.equal(matchesAny('index.html', inc), true);
  assert.equal(matchesAny('src/a/b/c.js', inc), true);
  assert.equal(matchesAny('assets/logo.png', inc), true);
  assert.equal(matchesAny('assets/sub/logo.png', inc), false);
  const exc = compileGlobs(['test/**', '*.md']);
  assert.equal(matchesAny('test/unit.js', exc), true);
  assert.equal(matchesAny('README.md', exc), true);
  assert.equal(matchesAny('src/readme.txt', exc), false);
});

test('config auto-detects dist/, mode, and slug', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprok-cfg-'));
  try {
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'index.html'), '<h1>hi</h1>');
    const cfg = loadConfig({ cwd: dir, env: { GITHUB_REPOSITORY: 'org/My_Game', GITHUB_EVENT_NAME: 'pull_request' } });
    assert.equal(cfg.slug, 'my-game');
    assert.equal(cfg.dirRel, 'dist');
    assert.equal(cfg.mode, 'draft');
    assert.equal(resolveMode('auto', { GITHUB_EVENT_NAME: 'push' }), 'live');
    assert.equal(slugFromRepo('acme/Cool.App'), 'cool-app');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('computeDelta reuses unchanged hashes and detects adds, updates, deletes', () => {
  const local = [
    { path: 'index.html', hash: 'h1', size: 10 },
    { path: 'src/a.js', hash: 'h2-new', size: 20 },
    { path: 'src/b.js', hash: 'h3', size: 30 },
  ];
  const remote = [
    { path: 'index.html', hash: 'h1' },
    { path: 'src/a.js', hash: 'h2-old' },
    { path: 'old.js', hash: 'h-old' },
  ];
  const d = computeDelta(local, remote);
  assert.deepEqual(d.unchanged.map((x) => x.path), ['index.html']);
  assert.deepEqual(d.toUpload.map((x) => x.path), ['src/a.js', 'src/b.js']);
  assert.deepEqual(d.toDelete, ['old.js']);
});

test('resolveAuth prefers explicit token and exchanges OIDC JWT otherwise', async () => {
  const explicit = await resolveAuth({ url: 'https://sprokify.com', slug: 'demo', token: 'tok_123' });
  assert.equal(explicit.source, 'token');
  assert.equal(explicit.token, 'tok_123');

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith('https://oidc.gh.test/')) {
      return new Response(JSON.stringify({ value: 'gh.jwt.token' }), { status: 200 });
    }
    if (url === 'https://sprokify.com/api/v1/auth/github-oidc') {
      const b = JSON.parse(init.body);
      assert.equal(b.token, 'gh.jwt.token');
      assert.equal(b.artifact, 'demo');
      return new Response(JSON.stringify({ token: 'sat_short', mode: 'draft', artifact_id: 'a1', slug: 'demo' }), { status: 200 });
    }
    throw new Error('unexpected url ' + url);
  };
  const oidc = await resolveAuth({
    url: 'https://sprokify.com',
    slug: 'demo',
    token: '',
    env: { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.gh.test/tok?x=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req_tok' },
    fetchImpl: fakeFetch,
  });
  assert.equal(oidc.source, 'oidc');
  assert.equal(oidc.grantedMode, 'draft');
  assert.equal(oidc.token, 'sat_short');
  assert.ok(calls[0].url.includes('audience=https%3A%2F%2Fsprokify.com'));
});

test('deployArtifact performs delta multipart upload, Content-Range chunking, playtest, and promote', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprok-dep-'));
  const bigBytes = Buffer.alloc(120 * 1024, 65); // triggers Content-Range when request_bytes = 100KB
  writeFileSync(join(dir, 'index.html'), '<h1>same</h1>');
  writeFileSync(join(dir, 'changed.js'), 'export const v = 2;');
  writeFileSync(join(dir, 'big.bin'), bigBytes);
  writeFileSync(join(dir, 'notes.json'), JSON.stringify({ note: 'Shipped v2', changes: '## v2\n- faster' }));

  const events = [];
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    events.push({ method: req.method, url: req.url, range: req.headers['content-range'], ct: req.headers['content-type'] });

    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && req.url === '/api/v1/artifacts/demo?files=1') {
      return send(200, {
        id: 'art_1',
        slug: 'demo',
        version: 1,
        url: 'http://127.0.0.1/a/demo',
        files: [
          { path: 'index.html', hash: sha256Hex(Buffer.from('<h1>same</h1>')) },
          { path: 'changed.js', hash: 'oldhash' },
          { path: 'gone.js', hash: 'deadhash' },
        ],
      });
    }
    if (req.method === 'POST' && req.url === '/api/v1/artifacts/art_1/uploads') {
      return send(201, { id: 'up_1', request_bytes: 100 * 1024 });
    }
    if (req.method === 'POST' && req.url === '/api/v1/artifacts/art_1/uploads/up_1/files') {
      return send(200, { staged: 1 });
    }
    if (req.method === 'PUT' && req.url.startsWith('/api/v1/artifacts/art_1/uploads/up_1/files/big.bin')) {
      const done = body.length < 90 * 1024;
      return send(done ? 200 : 202, { ok: true });
    }
    if (req.method === 'POST' && req.url === '/api/v1/artifacts/art_1/uploads/up_1/commit') {
      const parsed = JSON.parse(body.toString('utf8'));
      assert.equal(parsed.draft, true);
      assert.deepEqual(parsed.files_delete, ['gone.js']);
      assert.equal(parsed.note, 'Shipped v2');
      return send(200, { draft: { artifact_id: 'art_1' } });
    }
    if (req.method === 'POST' && req.url === '/api/v1/artifacts/art_1/playtest') {
      return send(201, { id: 'pt_1' });
    }
    if (req.method === 'GET' && req.url === '/api/v1/artifacts/art_1/playtest/pt_1') {
      return send(200, { status: 'passed', verdict: 'passed' });
    }
    if (req.method === 'POST' && req.url === '/api/v1/artifacts/art_1/draft/promote') {
      return send(200, { version: 2, url: 'http://127.0.0.1/a/demo' });
    }
    send(404, { error: { message: 'not found ' + req.url } });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const port = srv.address().port;
    const cfg = loadConfig({ cwd: dir, flags: { url: `http://127.0.0.1:${port}`, slug: 'demo', mode: 'live', notes: 'notes.json', exclude: 'notes.json', playtest: true } });
    const out = await deployArtifact(cfg, { token: 't', source: 'token', grantedMode: null }, { pollMs: 10, log: () => {} });
    assert.equal(out.version, 2);
    assert.equal(out.files_uploaded, 2);
    assert.equal(out.files_reused, 1);
    assert.equal(out.files_deleted, 1);
    assert.equal(out.playtest_status, 'passed');
    assert.ok(events.filter((e) => e.range).length >= 2, 'expected >=2 Content-Range PUT chunks');
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertPrComment updates existing sticky comment and ignores fork PRs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprok-pr-'));
  try {
    const evPath = join(dir, 'ev.json');
    writeFileSync(evPath, JSON.stringify({ pull_request: { number: 7, head: { repo: { full_name: 'org/repo' } } } }));
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, method: init?.method || 'GET' });
      if (!init?.method || init.method === 'GET') {
        return new Response(JSON.stringify([{ id: 99, body: '<!-- sprok-deploy-preview -->\nold' }]), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const r = await upsertPrComment(
      { slug: 'demo', mode: 'draft', draft_url: 'https://sprokify.com/a/demo/draft', files_uploaded: 1, files_reused: 2, files_deleted: 0 },
      { env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'org/repo', GITHUB_EVENT_PATH: evPath, GITHUB_TOKEN: 'gh' }, fetchImpl },
    );
    assert.equal(r.posted, true);
    assert.equal(r.updated, true);
    assert.equal(calls[1].method, 'PATCH');
    assert.ok(calls[1].url.endsWith('/comments/99'));

    // Fork PR must skip
    writeFileSync(evPath, JSON.stringify({ pull_request: { number: 8, head: { repo: { full_name: 'fork/repo' } } } }));
    const forkR = await upsertPrComment(
      { slug: 'demo', mode: 'draft', draft_url: 'x', files_uploaded: 1, files_reused: 0, files_deleted: 0 },
      { env: { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'org/repo', GITHUB_EVENT_PATH: evPath, GITHUB_TOKEN: 'gh' }, fetchImpl },
    );
    assert.equal(forkR.posted, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runInit generates sprok.json and workflow YAML, collectFiles skips dotfiles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprok-init-'));
  try {
    writeFileSync(join(dir, 'index.html'), '<h1>ok</h1>');
    writeFileSync(join(dir, '.secret'), 'nope');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }));
    const files = collectFiles({ dir, include: [], exclude: ['package.json'] });
    assert.deepEqual(files.map((f) => f.path), ['index.html']);
    const info = await runInit({ cwd: dir, flags: { slug: 'my-app', repo: 'org/my-app', branch: 'main' }, log: () => {} });
    const manifest = JSON.parse(readFileSync(info.manifestPath, 'utf8'));
    assert.equal(manifest.slug, 'my-app');
    const wf = readFileSync(info.wfPath, 'utf8');
    assert.ok(wf.includes('sprok-software/deploy-action@v1'));
    assert.ok(wf.includes('id-token: write'));
    assert.ok(wf.includes('npm ci && npm run build'));
    assert.ok(buildWorkflowYaml({ slug: 'x', branch: 'master', url: 'https://sprokify.com', buildCmd: null }).includes('branches: [master]'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deployArtifact caps batch size at 8 MiB and splits multipart batch on 413', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprok-413-'));
  const uploads = [];
  let failedOnce = false;
  try {
    writeFileSync(join(dir, 'index.html'), '<h1>ok</h1>');
    // 3 files x 3 MiB = 9 MiB (> 8 MiB cap, well below advertised 64 MiB).
    writeFileSync(join(dir, 'a.bin'), Buffer.alloc(3 * 1024 * 1024, 1));
    writeFileSync(join(dir, 'b.bin'), Buffer.alloc(3 * 1024 * 1024, 2));
    writeFileSync(join(dir, 'c.bin'), Buffer.alloc(3 * 1024 * 1024, 3));
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/api/v1/artifacts/my-game')) {
        return new Response(
          JSON.stringify({ id: 'art_1', slug: 'my-game', files: [], version: 1, url: 'https://sprokify.com/a/my-game' }),
          { status: 200 },
        );
      }
      if (u.endsWith('/api/v1/artifacts/art_1/uploads') && init.method === 'POST') {
        return new Response(JSON.stringify({ id: 'up_1', request_bytes: 67108864 }), { status: 201 });
      }
      if (u.endsWith('/api/v1/artifacts/art_1/uploads/up_1/files') && init.method === 'POST') {
        const names = [...init.body.keys()];
        uploads.push(names);
        if (!failedOnce && names.length > 1) {
          failedOnce = true;
          return new Response('Payload Too Large', { status: 413 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.endsWith('/api/v1/artifacts/art_1/uploads/up_1/commit')) {
        return new Response(JSON.stringify({ version: 2, url: 'https://sprokify.com/a/my-game' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const cfg = loadConfig({ cwd: dir, flags: { url: 'https://sprokify.com', slug: 'my-game', mode: 'live', dir: '.' } });
    const res = await deployArtifact(
      cfg,
      { token: 'tok_test', source: 'token', grantedMode: null },
      { fetchImpl, log: () => {} },
    );
    assert.equal(res.version, 2);
    assert.ok(failedOnce, 'expected at least one 413 retry');
    // Must never send all 9 MiB (a.bin+b.bin+c.bin) in one batch.
    assert.ok(uploads.every((names) => names.length < 4), `expected split batches, got ${JSON.stringify(uploads)}`);
    assert.equal(uploads.filter((n) => n.includes('a.bin')).length >= 1, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deployArtifact sends sprok.json metadata defaults on v1 starter only and never overwrites/resurrects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprok-meta-'));
  try {
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'index.html'), '<h1>built</h1>');
    writeFileSync(
      join(dir, 'sprok.json'),
      JSON.stringify({
        slug: 'meta-game',
        description: 'Built from dist.',
        category: 'game',
        tags: ['arcade', 'retro'],
        deploy: { dir: 'dist' },
      }),
    );

    const runScenario = async (remoteArt) => {
      let committed = null;
      const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/api/v1/artifacts/meta-game?files=1')) {
          return new Response(JSON.stringify(remoteArt), { status: 200 });
        }
        if (u.endsWith('/uploads') && init.method === 'POST') {
          return new Response(JSON.stringify({ id: 'up_1', request_bytes: 8 * 1024 * 1024 }), {
            status: 201,
          });
        }
        if (u.endsWith('/files') && init.method === 'POST') {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (u.endsWith('/commit') && init.method === 'POST') {
          committed = JSON.parse(init.body);
          return new Response(JSON.stringify({ version: (remoteArt.version || 0) + 1 }), {
            status: 200,
          });
        }
        return new Response('{}', { status: 404 });
      };
      const cfg = loadConfig({ cwd: dir, flags: { url: 'https://sprokify.com', mode: 'live' } });
      await deployArtifact(
        cfg,
        { token: 'tok', source: 'token', grantedMode: null },
        { fetchImpl, log: () => {} },
      );
      return committed;
    };

    // v1 empty starter receives all three defaults even though sprok.json sits outside dist/
    const c1 = await runScenario({
      id: 'a1',
      slug: 'meta-game',
      version: 1,
      description: null,
      category: null,
      tags: [],
      files: [],
    });
    assert.deepEqual(c1, {
      description: 'Built from dist.',
      category: 'game',
      tags: ['arcade', 'retro'],
    });

    // v1 with existing values keeps them untouched
    const c2 = await runScenario({
      id: 'a1',
      slug: 'meta-game',
      version: 1,
      description: 'Existing desc',
      category: 'toy',
      tags: ['custom'],
      files: [],
    });
    assert.deepEqual(c2, {});

    // v2 with cleared metadata must NOT resurrect defaults
    const c3 = await runScenario({
      id: 'a1',
      slug: 'meta-game',
      version: 2,
      description: null,
      category: null,
      tags: [],
      files: [],
    });
    assert.deepEqual(c3, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runInit encodes optional description, category, and tags into sprok.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprok-init-meta-'));
  try {
    writeFileSync(join(dir, 'index.html'), '<h1>ok</h1>');
    const info = await runInit({
      cwd: dir,
      flags: {
        slug: 'my-game',
        repo: 'org/my-game',
        branch: 'main',
        description: 'Fast arcade racer.',
        category: 'game',
        tags: 'racing,arcade',
      },
      log: () => {},
    });
    const manifest = JSON.parse(readFileSync(info.manifestPath, 'utf8'));
    assert.equal(manifest.description, 'Fast arcade racer.');
    assert.equal(manifest.category, 'game');
    assert.deepEqual(manifest.tags, ['racing', 'arcade']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
