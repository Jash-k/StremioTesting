const { addonBuilder, getRouter } = require('stremio-addon-sdk');
const express = require('express');
const cors = require('cors');
const { PORT, HOST, CACHE_TTL_MS } = require('./config');
const { TTLCache } = require('./cache');
const { genreCatalogs } = require('./catalog-data');
const { discover, searchMulti } = require('./tmdb');
const { buildMeta } = require('./meta');
const { getTamilStreams } = require('./provider-service');
const { log, error } = require('./logger');

const cache = new TTLCache(CACHE_TTL_MS);

const manifest = {
  id: 'org.arena.tamil.nuvio.hybrid.v2',
  version: '1.1.0',
  name: 'Tamil Hybrid Catalog',
  description: 'Educational Stremio addon with Tamil-focused catalogs and hybrid stream resolution inspired by nuvio-providers.',
  logo: 'https://web-production-aba05.up.railway.app/assets/logo.png',
  background: 'https://web-production-aba05.up.railway.app/assets/background.png',
  contactEmail: 'noreply@example.com',
  resources: ['catalog', 'meta', 'stream'],
  types: ['movie', 'series'],
  behaviorHints: {
    configurable: false,
    configurationRequired: false
  },
  catalogs: [
    { type: 'movie', id: 'tamil_trending', name: 'Tamil Trending', extra: [{ name: 'skip', isRequired: false }, { name: 'search', isRequired: false }] },
    { type: 'movie', id: 'tamil_movies', name: 'Tamil Movies', extra: [{ name: 'skip', isRequired: false }, { name: 'search', isRequired: false }] },
    { type: 'series', id: 'tamil_series', name: 'Tamil Series', extra: [{ name: 'skip', isRequired: false }, { name: 'search', isRequired: false }] },
    { type: 'movie', id: 'tamil_action', name: 'Tamil Action', extra: [{ name: 'skip', isRequired: false }] },
    { type: 'movie', id: 'tamil_drama', name: 'Tamil Drama', extra: [{ name: 'skip', isRequired: false }] },
    { type: 'movie', id: 'tamil_family', name: 'Tamil Family', extra: [{ name: 'skip', isRequired: false }] }
  ],
  idPrefixes: ['movie:', 'series:']
};

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra = {} }) => {
  const skip = Number(extra.skip || 0);
  const search = extra.search ? String(extra.search).trim() : '';
  const cacheKey = `catalog:${type}:${id}:${skip}:${search}`;

  return cache.wrap(cacheKey, async () => {
    try {
      let metas = [];
      if (search) {
        metas = await searchMulti(search, type);
      } else {
        const cfg = genreCatalogs[id];
        if (!cfg) return { metas: [] };
        metas = await discover(type, cfg, skip);
      }
      return { metas };
    } catch (e) {
      error('catalog error', e.message);
      return { metas: [] };
    }
  });
});

builder.defineMetaHandler(async ({ type, id }) => {
  const cacheKey = `meta:${type}:${id}`;
  return cache.wrap(cacheKey, async () => {
    try {
      const meta = await buildMeta(type, id);
      return { meta };
    } catch (e) {
      error('meta error', e.message);
      return { meta: null };
    }
  });
});

builder.defineStreamHandler(async ({ type, id }) => {
  const cacheKey = `stream:${type}:${id}`;
  return cache.wrap(cacheKey, async () => {
    try {
      const parts = String(id).split(':');
      const rootId = parts.slice(0, 2).join(':');
      const season = parts[2] ? Number(parts[2]) : undefined;
      const episode = parts[3] ? Number(parts[3]) : undefined;
      const meta = await buildMeta(type, rootId);
      meta.originalLanguage = 'ta';
      const streams = await getTamilStreams(meta, season, episode);
      return { streams };
    } catch (e) {
      error('stream error', e.message);
      return { streams: [] };
    }
  });
});

function start() {
  const app = express();
  app.use(cors());
  app.get('/health', (_, res) => res.json({ ok: true, name: manifest.name, version: manifest.version }));
  app.use('/', getRouter(builder.getInterface()));
  app.listen(PORT, HOST, () => log(`Addon running at http://${HOST}:${PORT}/manifest.json`));
}

module.exports = { start, manifest };
