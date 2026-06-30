# Tamil Hybrid Stremio Addon

Educational Stremio addon project with:
- Tamil-focused movie and series catalogs
- TMDB-backed catalog + metadata
- Hybrid stream resolution layer inspired by `yoruix/nuvio-providers`
- Server-ready Node.js structure

## Important note
This project is for educational and personal testing purposes. Third-party providers may change, fail, or raise legal/policy concerns depending on your jurisdiction and hosting setup.

## Features
- `catalog` resource for Tamil trending, movies, series, action, drama, family
- `meta` resource from TMDB
- `stream` resource using a hybrid provider service
- Designed for VPS/server deployment

## Current provider integration status
### Implemented adapters
- MovieBox (TMDB-direct adapter placeholder endpoint)
- Castle (TMDB-direct adapter placeholder endpoint)
- CinemaCity (TMDB-direct adapter placeholder endpoint)
- AllMovieLand (TMDB-direct adapter placeholder endpoint)

### Scaffolded for later wiring
- MalluMV
- DVDPlay

These two require source-specific scraping and parsing logic from the repo's provider files. Their provider code is not directly importable as a stable npm library, so the clean approach is to port or wrap the relevant provider code into this addon.

## Setup
```bash
git clone <your-repo-url>
cd tamil-stremio-addon
npm install
cp .env.example .env
```

Set your TMDB API key in `.env`:
```env
TMDB_API_KEY=your_tmdb_api_key_here
```

## Run locally
```bash
npm start
```
Then open:
- `http://localhost:7000/manifest.json`
- `http://localhost:7000/health`

## Add to Stremio
In Stremio, use your server manifest URL:
```text
http://YOUR_SERVER_IP:7000/manifest.json
```

## Deploy on Railway
### 1. Push this folder to GitHub
Create a new GitHub repository and push `tamil-stremio-addon`.

### 2. Create a Railway project
- Open Railway
- New Project
- Deploy from GitHub repo
- Select your addon repository

### 3. Set environment variables in Railway
Add these in Railway Variables:
```env
TMDB_API_KEY=your_tmdb_api_key_here
HOST=0.0.0.0
PORT=7000
CACHE_TTL_MS=1800000
REQUEST_TIMEOUT_MS=20000
MAX_STREAMS_PER_PROVIDER=8
CATALOG_PAGE_SIZE=25
NODE_ENV=production
```

Notes:
- Railway will also provide its own `PORT`; if so, Railway’s injected value is used automatically.
- `TMDB_API_KEY` is required.

### 4. Deploy
Railway should detect Node automatically.
This repo includes:
- `railway.json`
- `nixpacks.toml`
- `Procfile`

Start command:
```bash
npm start
```

### 5. Verify health
After deploy, open:
```text
https://YOUR-RAILWAY-DOMAIN/health
```
Expected response:
```json
{"ok":true,"name":"Tamil Hybrid Catalog","version":"1.0.0"}
```

### 6. Install in Stremio
Use:
```text
https://YOUR-RAILWAY-DOMAIN/manifest.json
```

## Optional custom domain on Railway
- Open the Railway service
- Go to Settings / Domains
- Add your custom domain
- Point DNS as Railway instructs

Then use:
```text
https://your-domain.com/manifest.json
```

## Railway caveats
- Some scraper providers may fail on Railway because of anti-bot protection, geo restrictions, or changing upstream sites.
- Cold starts or timeout-sensitive providers may reduce stream success.
- MovieBox is the strongest Phase 2 integration here; MalluMV and DVDPlay are best-effort ports and may need ongoing fixes.

## Alternative VPS deployment
If Railway blocks or struggles with some providers, a VPS with Node 20+ and PM2 is often more reliable for scraper-based addons.

## Project structure
```text
src/
  index.js
  addon.js
  cache.js
  catalog-data.js
  config.js
  http.js
  logger.js
  meta.js
  provider-service.js
  providers-index.js
  tmdb.js
  utils.js
```

## Next step to make it truly repo-specific
To fully use `yoruix/nuvio-providers`, port selected provider logic from:
- `providers/moviebox.js`
- `providers/mallumv.js`
- `providers/dvdplay.js`
- optional Tamil-capable providers like `castle.js`, `cinemacity.js`, `allmovieland.js`

## Recommended Tamil-first providers from the repo manifest
The repo manifest lists Tamil support in several providers, including MovieBox, DVDPlay, MalluMV, CinemaCity, Castle, and AllMovieLand [1](https://raw.githubusercontent.com/yoruix/nuvio-providers/main/manifest.json).

## Why TMDB is used for catalog/meta
The referenced repo is a provider collection for Nuvio and is focused on returning streams, not on serving Stremio-style catalog/meta resources [2](https://github.com/yoruix/nuvio-providers/blob/template/README.md) [3](https://raw.githubusercontent.com/yoruix/nuvio-providers/main/README.md).

## Notes
- Stremio expects stable JSON resources.
- Provider websites can break often.
- Add caching and health checks before public deployment.
- For best results, keep this private or educational.
