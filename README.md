# sprok-deploy (`@sprok/cli` & GitHub Action)

Deploy any GitHub repository (naked static game/app or Vite/Webpack/WASM build) to [Sprok](https://sprokify.com) with **SHA-256 delta uploads**, **draft PR previews**, **headless playtests**, and **keyless GitHub OIDC**.

## Quickstart (zero secrets, OIDC)

1. In Sprok, open **`/make`** → **Deploy from GitHub** (or an existing artifact's **Manage → Versions → GitHub deploys**).
2. Connect your repository (`owner/repo`) and branch (`main` or `master`).
3. Add `.github/workflows/sprok.yml`:

```yaml
name: Deploy to Sprok

on:
  push:
    branches: [main]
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
      - uses: actions/checkout@v4
      - uses: sprok-software/deploy-action@v1
        with:
          slug: my-game
          mode: ${{ github.event_name == 'pull_request' && 'draft' || 'live' }}
```

Or generate both `sprok.json` and `.github/workflows/sprok.yml` locally:

```bash
npx github:sprok-software/deploy-action init
```

## Token fallback

If you prefer an API token instead of OIDC, create a **GitHub deploy** preset token scoped to one artifact in Sprok, save it as the `SPROK_TOKEN` repository secret, and pass:

```yaml
- uses: sprok-software/deploy-action@v1
  with:
    slug: my-game
  env:
    SPROK_TOKEN: ${{ secrets.SPROK_TOKEN }}
```

## Optional `sprok.json` deploy block

```json
{
  "slug": "my-game",
  "description": "Short plain-text description (up to 500 characters).",
  "category": "game",
  "tags": ["arcade", "multiplayer"],
  "deploy": {
    "dir": ".",
    "include": ["index.html", "sprok.json", "src/**", "assets/**"],
    "exclude": ["test/**", "out/**"],
    "notes": "tools/release-note.json",
    "rules": "tools/rules.json",
    "schema": "tools/schema.json",
    "cover": "cover.png"
  }
}
```

`description`, `category`, and `tags` act as **initial defaults** when creating or first importing an artifact — they never overwrite existing edits or resurrect fields cleared later in Sprok.

## How delta uploads work

`sprok-deploy` reads the artifact's live manifest (`GET /api/v1/artifacts/{slug}?files=1`), compares local SHA-256 digests, and opens a staged upload session (`POST .../uploads`) to send **only added/changed files** via chunked `multipart/form-data` (and `Content-Range` for files larger than `request_bytes`). Unchanged files carry over by hash automatically.

## License

MIT
