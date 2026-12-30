#!/usr/bin/env node
// Standalone CLI & GitHub Action runner for deploying repositories to Sprok.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { resolveAuth } from '../lib/auth.mjs';
import { apiRequest, deployArtifact } from '../lib/upload.mjs';
import { upsertPrComment, writeGithubOutputs, writeStepSummary } from '../lib/github.mjs';
import { runInit } from '../lib/init.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'));

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) flags[key] = true;
        else {
          flags[key] = next;
          i++;
        }
      }
    } else if (a === '-h') {
      flags.help = true;
    } else if (a === '-v') {
      flags.version = true;
    } else {
      positionals.push(a);
    }
  }
  return { cmd: positionals[0] || 'deploy', flags };
}

function help() {
  console.log(`sprok-deploy v${PKG.version} — Deploy GitHub repositories to Sprok

Usage:
  sprok-deploy deploy [options]    Delta-upload and publish (or stage draft)
  sprok-deploy promote [options]   Promote the staged draft to live
  sprok-deploy status [options]    Show artifact & draft status
  sprok-deploy init [options]      Generate sprok.json deploy config & .github/workflows/sprok.yml

Options:
  --url <origin>       Sprok origin (default: https://sprokify.com)
  --slug <slug>        Artifact slug or id (default: sprok.json or repo name)
  --dir <path>         Build output directory (default: dist/, build/, or .)
  --include <globs>    Comma-separated include globs
  --exclude <globs>    Comma-separated exclude globs
  --mode <mode>        auto | draft | live | promote (default: auto)
  --notes <file>       Release-note JSON ({"note","changes"})
  --rules <file>       Rules JSON
  --schema <file>      Schema JSON
  --cover <file>       Cover PNG/JPEG/WebP
  --playtest           Run headless playtest before promoting live
  --create             Create private artifact if missing (API token only)
  --description <text> Initial description default (creation / initial import / init)
  --category <id>      Initial category default (e.g. game, toy, tool)
  --tags <list>        Initial comma-separated tags default
  --force              Commit even if no files changed
  --bind               (init) Bind repository for keyless GitHub OIDC
  --static             (init) Skip package.json build step detection
  --json               Print machine-readable JSON output
`);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || cmd === 'help') return help();
  if (flags.version || cmd === 'version') return console.log(PKG.version);

  if (cmd === 'init') {
    const out = await runInit({ flags });
    if (flags.json) console.log(JSON.stringify(out, null, 2));
    return;
  }

  const modeOverride = cmd === 'promote' ? 'promote' : flags.draft ? 'draft' : flags.live ? 'live' : flags.mode;
  const cfg = loadConfig({ flags: { ...flags, ...(modeOverride ? { mode: modeOverride } : {}) } });
  const auth = await resolveAuth({ url: cfg.url, slug: cfg.slug, token: cfg.token });

  if (cmd === 'status') {
    const res = await apiRequest(cfg.url, `/api/v1/artifacts/${encodeURIComponent(cfg.slug)}`, { token: auth.token });
    if (!res.ok) throw new Error(`Status check failed: ${res.json?.error?.message || res.status}`);
    console.log(JSON.stringify(res.json, null, 2));
    return;
  }

  const result = await deployArtifact(cfg, auth, { log: flags.json ? () => {} : console.log });
  writeGithubOutputs(result);
  writeStepSummary(result);
  if (cfg.prComment && result.mode === 'draft') {
    await upsertPrComment(result).catch(() => {});
  }
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const loc = result.mode === 'draft' && result.draft_url ? result.draft_url : result.url;
    console.log(
      `Done (${result.mode}${result.skipped ? ', unchanged' : ''}): ${result.slug}` +
        `${result.version ? ` v${result.version}` : ''} -> ${loc}`,
    );
    console.log(`Files: ${result.files_uploaded} uploaded, ${result.files_reused} reused, ${result.files_deleted} deleted`);
  }
}

main().catch((err) => {
  console.error(`sprok-deploy error: ${err.message || err}`);
  process.exit(1);
});
