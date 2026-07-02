require('dotenv').config();
const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const { fetchAllSources, getM3USources } = require('./m3uParser');
const TMDBMatcher = require('./tmdbMatcher');

// ═══════════════════════════════════════════════════════
// ENV VALIDATION & KEY PARSING
// ═══════════════════════════════════════════════════════

const PORT = parseInt(process.env.PORT) || 7000;

function parseTMDBKeys() {
    const keysEnv = process.env.TMDB_API_KEYS || process.env.TMDB_API_KEY || '';

    console.log('\n🔍 Parsing TMDB API keys...');
    console.log(`   Raw env value length: ${keysEnv.length} chars`);

    const rawKeys = keysEnv.split(',');
    console.log(`   Found ${rawKeys.length} segments after splitting by comma`);

    const keys = [];
    for (let i = 0; i < rawKeys.length; i++) {
        const key = rawKeys[i].trim();
        if (key.length > 0) {
            keys.push(key);
            // BUG FIX: was `k.key.key - 4` (undefined) — should be `key.length - 4`
            const masked = key.length > 8
                ? key.substring(0, 4) + '****' + key.substring(key.length - 4)
                : '****';
            console.log(`   [${i + 1}] Key found: ${key.length} chars → ${masked}`);
        }
    }

    if (keys.length === 0) {
        console.error('\n╔═══════════════════════════════════════════════╗');
        console.error('║  ERROR: No TMDB API keys configured!          ║');
        console.error('║                                                ║');
        console.error('║  Set in .env file:                             ║');
        console.error('║  TMDB_API_KEYS=key1,key2,key3                  ║');
        console.error('║                                                ║');
        console.error('║  Get free keys: themoviedb.org/settings/api    ║');
        console.error('╚════════════════════════════════════════════════╝\n');
        process.exit(1);
    }

    console.log(`   ✅ ${keys.length} valid API key(s) parsed\n`);
    return keys;
}

const tmdbKeys = parseTMDBKeys();
const tmdb = new TMDBMatcher(tmdbKeys);

const configuredSources = getM3USources();
console.log('📋 Configured M3U Sources:');
for (const [name, url] of Object.entries(configuredSources)) {
    console.log(`   ${name}: ${url}`);
}
console.log('');

// ═══════════════════════════════════════════════════════
// DATA STORE
// ═══════════════════════════════════════════════════════

let catalogData = {
    movies: [],
    series: [],
    dubbed: []
};

let itemById = new Map();
let streamsByKey = new Map();

// ═══════════════════════════════════════════════════════
// M3U PROCESSING
// ═══════════════════════════════════════════════════════

function groupEntries(entries) {
    const groups = new Map();

    for (const entry of entries) {
        let groupKey = entry.cleanTitle.toLowerCase();
        if (entry.year) groupKey += `:${entry.year}`;
        if (entry.season !== null) groupKey += `:s${entry.season}`;
        if (entry.episode !== null) groupKey += `:e${entry.episode}`;

        if (!groups.has(groupKey)) {
            groups.set(groupKey, {
                cleanTitle: entry.cleanTitle,
                year: entry.year,
                logo: entry.tvgLogo,
                groupTitle: entry.groupTitle,
                season: entry.season,
                episode: entry.episode,
                streams: []
            });
        }

        groups.get(groupKey).streams.push({
            quality: entry.quality || 'Unknown',
            url: entry.url,
            displayName: entry.displayName
        });
    }

    return groups;
}

async function processMovies(entries, catalogName) {
    const groups = groupEntries(entries);
    const items = [];
    const processed = new Set();

    console.log(`   Processing ${groups.size} unique titles...`);

    let count = 0;
    for (const [key, group] of groups) {
        count++;
        if (count % 25 === 0) {
            const stats = tmdb.getKeyStats();
            console.log(`   ⏳ ${catalogName}: ${count}/${groups.size} | Keys active: ${stats.activeKeys}/${stats.totalKeys} | Requests: ${stats.totalRequests}`);
        }

        const titleKey = `${group.cleanTitle}:${group.year}`;
        if (processed.has(titleKey)) continue;
        processed.add(titleKey);

        const tmdbResult = await tmdb.searchMovie(group.cleanTitle, group.year);

        let stremioId;
        let item;

        if (tmdbResult && tmdbResult.imdbId) {
            stremioId = tmdbResult.imdbId;
            item = {
                id: stremioId,
                type: 'movie',
                name: tmdbResult.title,
                poster: tmdbResult.poster || group.logo,
                background: tmdbResult.background,
                description: tmdbResult.description,
                year: tmdbResult.year,
                imdbRating: tmdbResult.rating ? tmdbResult.rating.toFixed(1) : undefined,
                tmdbId: tmdbResult.tmdbId
            };
        } else if (tmdbResult) {
            stremioId = `tmdb:${tmdbResult.tmdbId}`;
            item = {
                id: stremioId,
                type: 'movie',
                name: tmdbResult.title,
                poster: tmdbResult.poster || group.logo,
                background: tmdbResult.background,
                description: tmdbResult.description,
                year: tmdbResult.year,
                imdbRating: tmdbResult.rating ? tmdbResult.rating.toFixed(1) : undefined,
                tmdbId: tmdbResult.tmdbId
            };
        } else {
            // BUG FIX: Base64 of long keys can exceed 30 chars and collide
            // Use a more collision-resistant ID
            const safeKey = Buffer.from(key).toString('base64url').substring(0, 40);
            stremioId = `m3u:${catalogName}:${safeKey}`;
            item = {
                id: stremioId,
                type: 'movie',
                name: group.cleanTitle,
                poster: group.logo,
                year: group.year
            };
        }

        if (!itemById.has(stremioId)) {
            items.push(item);
            itemById.set(stremioId, item);
        } else {
            // BUG FIX: If ID already exists (e.g. same IMDB ID from different catalog)
            // still register streams under this ID
        }

        const labelPrefix = catalogName === 'dubbed' ? '🎙️ Dubbed' : '🎬 M3U';
        const streams = group.streams.map(s => ({
            title: `${labelPrefix} • ${s.quality}`,
            url: s.url,
            behaviorHints: {
                notWebReady: true,
                bingeGroup: `m3u-${catalogName}`
            }
        }));

        // Always add streams even if item already existed
        const existingStreams = streamsByKey.get(stremioId) || [];
        streamsByKey.set(stremioId, [...existingStreams, ...streams]);
    }

    return items;
}

async function processSeries(entries, catalogName) {
    const groups = groupEntries(entries);
    const items = [];
    const seriesMap = new Map();
    const processed = new Set();

    console.log(`   Processing ${groups.size} entries...`);

    let count = 0;
    for (const [key, group] of groups) {
        count++;
        if (count % 25 === 0) {
            const stats = tmdb.getKeyStats();
            console.log(`   ⏳ ${catalogName}: ${count}/${groups.size} | Keys active: ${stats.activeKeys}/${stats.totalKeys} | Requests: ${stats.totalRequests}`);
        }

        const seriesKey = `${group.cleanTitle}:${group.year || ''}`.toLowerCase();

        if (!seriesMap.has(seriesKey)) {
            const tmdbResult = await tmdb.searchSeries(group.cleanTitle, group.year);
            seriesMap.set(seriesKey, {
                tmdbResult,
                cleanTitle: group.cleanTitle,
                year: group.year,
                logo: group.logo,
                episodes: []
            });
        }

        seriesMap.get(seriesKey).episodes.push({
            season: group.season,
            episode: group.episode,
            streams: group.streams
        });
    }

    for (const [seriesKey, seriesData] of seriesMap) {
        const { tmdbResult, cleanTitle, year, logo, episodes } = seriesData;

        let stremioId;
        let item;

        if (tmdbResult && tmdbResult.imdbId) {
            stremioId = tmdbResult.imdbId;
            item = {
                id: stremioId,
                type: 'series',
                name: tmdbResult.title,
                poster: tmdbResult.poster || logo,
                background: tmdbResult.background,
                description: tmdbResult.description,
                year: tmdbResult.year,
                imdbRating: tmdbResult.rating ? tmdbResult.rating.toFixed(1) : undefined,
                tmdbId: tmdbResult.tmdbId
            };
        } else if (tmdbResult) {
            stremioId = `tmdb:${tmdbResult.tmdbId}`;
            item = {
                id: stremioId,
                type: 'series',
                name: tmdbResult.title,
                poster: tmdbResult.poster || logo,
                background: tmdbResult.background,
                description: tmdbResult.description,
                year: tmdbResult.year,
                tmdbId: tmdbResult.tmdbId
            };
        } else {
            // BUG FIX: Same base64url fix as movies
            const safeKey = Buffer.from(seriesKey).toString('base64url').substring(0, 40);
            stremioId = `m3u:${catalogName}:${safeKey}`;
            item = {
                id: stremioId,
                type: 'series',
                name: cleanTitle,
                poster: logo,
                year: year
            };
        }

        if (!processed.has(stremioId)) {
            items.push(item);
            itemById.set(stremioId, item);
            processed.add(stremioId);
        }

        const labelPrefix = catalogName === 'dubbed' ? '🎙️ Dubbed' : '📺 M3U';

        for (const ep of episodes) {
            // BUG FIX: When season/episode is null, skip creating a keyed stream
            // to avoid broken stream keys like "tt1234567:null:null"
            const hasEpisodeInfo = ep.season !== null && ep.episode !== null;

            const streamKey = hasEpisodeInfo
                ? `${stremioId}:${ep.season}:${ep.episode}`
                : stremioId;

            const seasonLabel = ep.season !== null
                ? ` S${String(ep.season).padStart(2, '0')}`
                : '';
            const episodeLabel = ep.episode !== null
                ? `E${String(ep.episode).padStart(2, '0')}`
                : '';

            const streams = ep.streams.map(s => ({
                title: `${labelPrefix}${seasonLabel}${episodeLabel} • ${s.quality}`,
                url: s.url,
                behaviorHints: {
                    notWebReady: true,
                    bingeGroup: `m3u-${catalogName}`
                }
            }));

            const existingStreams = streamsByKey.get(streamKey) || [];
            streamsByKey.set(streamKey, [...existingStreams, ...streams]);
        }
    }

    return items;
}

function hasSeries(entries) {
    return entries.some(e => e.season !== null && e.episode !== null);
}

async function initializeData() {
    console.log('╔═══════════════════════════════════════════╗');
    console.log('║   Initializing M3U Addon Data...          ║');
    console.log('╚═══════════════════════════════════════════╝\n');

    // BUG FIX: Reset ALL state on refresh to avoid stale/duplicate data
    catalogData = { movies: [], series: [], dubbed: [] };
    itemById = new Map();
    streamsByKey = new Map();

    const sources = await fetchAllSources();

    // BUG FIX: Guard against null/undefined sources
    if (!sources) {
        console.error('❌ fetchAllSources() returned null/undefined');
        return;
    }

    if (sources.movies && sources.movies.length > 0) {
        console.log(`\n📽️  Movies catalog: ${sources.movies.length} raw entries`);
        catalogData.movies = await processMovies(sources.movies, 'movies');
        console.log(`   ✅ ${catalogData.movies.length} movie titles loaded`);
    }

    if (sources.series && sources.series.length > 0) {
        console.log(`\n📺 Series catalog: ${sources.series.length} raw entries`);
        if (hasSeries(sources.series)) {
            catalogData.series = await processSeries(sources.series, 'series');
        } else {
            catalogData.series = await processMovies(sources.series, 'series');
        }
        console.log(`   ✅ ${catalogData.series.length} series titles loaded`);
    }

    if (sources.dubbed && sources.dubbed.length > 0) {
        console.log(`\n🎙️  Dubbed catalog: ${sources.dubbed.length} raw entries`);
        const dubbedHasSeries = hasSeries(sources.dubbed);
        if (dubbedHasSeries) {
            const movieEntries = sources.dubbed.filter(e => e.season === null && e.episode === null);
            const seriesEntries = sources.dubbed.filter(e => e.season !== null || e.episode !== null);

            const movieItems = movieEntries.length > 0
                ? await processMovies(movieEntries, 'dubbed')
                : [];
            const seriesItems = seriesEntries.length > 0
                ? await processSeries(seriesEntries, 'dubbed')
                : [];
            catalogData.dubbed = [...movieItems, ...seriesItems];
        } else {
            catalogData.dubbed = await processMovies(sources.dubbed, 'dubbed');
        }
        console.log(`   ✅ ${catalogData.dubbed.length} dubbed titles loaded`);
    }

    const totalItems = catalogData.movies.length + catalogData.series.length + catalogData.dubbed.length;
    const keyStats = tmdb.getKeyStats();

    console.log('\n╔═══════════════════════════════════════════╗');
    console.log(`║  📊 Total items:      ${String(totalItems).padEnd(19)}║`);
    console.log(`║  🎬 Movies:           ${String(catalogData.movies.length).padEnd(19)}║`);
    console.log(`║  📺 Series:           ${String(catalogData.series.length).padEnd(19)}║`);
    console.log(`║  🎙️  Dubbed:           ${String(catalogData.dubbed.length).padEnd(19)}║`);
    console.log(`║  🔗 Stream keys:      ${String(streamsByKey.size).padEnd(19)}║`);
    console.log('╠═══════════════════════════════════════════╣');
    console.log(`║  🔑 TMDB Keys:        ${String(keyStats.totalKeys).padEnd(19)}║`);
    console.log(`║  ✅ Active keys:      ${String(keyStats.activeKeys).padEnd(19)}║`);
    console.log(`║  🚫 Rate-limited:     ${String(keyStats.rateLimitedKeys).padEnd(19)}║`);
    console.log(`║  ❌ Disabled:         ${String(keyStats.disabledKeys).padEnd(19)}║`);
    console.log(`║  📡 Total requests:   ${String(keyStats.totalRequests).padEnd(19)}║`);
    console.log(`║  ⚠️  Total errors:     ${String(keyStats.totalErrors).padEnd(19)}║`);
    console.log('╚═══════════════════════════════════════════╝\n');

    console.log('   Key breakdown:');
    keyStats.keys.forEach(k => {
        const status = !k.active ? '🔴' : k.rateLimited ? '🟡' : '🟢';
        console.log(`   ${status} Key ${k.index}: ${k.requests} requests, ${k.success} success, ${k.errors} errors`);
    });
    console.log('');
}

// ═══════════════════════════════════════════════════════
// BUILD DYNAMIC CATALOGS
// ═══════════════════════════════════════════════════════

function buildCatalogs() {
    const catalogs = [];

    if (configuredSources.movies) {
        catalogs.push({
            type: 'movie',
            id: 'm3u-movies',
            name: '🎬 M3U Movies',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        });
    }

    if (configuredSources.series) {
        catalogs.push({
            type: 'series',
            id: 'm3u-series',
            name: '📺 M3U Series',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        });
    }

    if (configuredSources.dubbed) {
        // BUG FIX: dubbed can contain both movies AND series
        // Register both types so series in dubbed catalog work
        catalogs.push({
            type: 'movie',
            id: 'm3u-dubbed',
            name: '🎙️ M3U Dubbed',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        });
        // Only add series catalog for dubbed if it actually has series
        // (determined at runtime — we add it always and filter in handler)
        catalogs.push({
            type: 'series',
            id: 'm3u-dubbed-series',
            name: '🎙️ M3U Dubbed Series',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        });
    }

    return catalogs;
}

function getTypes() {
    const types = new Set();
    if (configuredSources.movies || configuredSources.dubbed) types.add('movie');
    if (configuredSources.series || configuredSources.dubbed) types.add('series');
    return Array.from(types);
}

// ═══════════════════════════════════════════════════════
// STREMIO ADDON
// ═══════════════════════════════════════════════════════

const manifest = {
    id: 'community.m3u.panguplay',
    version: '1.0.0',
    name: 'M3U Pangu Play',
    description: 'Movies, Series & Dubbed content from M3U playlists matched with TMDB',
    logo: 'https://image.tmdb.org/t/p/w500/wwemzKWzjKYJFfCeiB57q3r4Bcm.png',
    resources: ['catalog', 'stream', 'meta'],
    types: getTypes(),
    catalogs: buildCatalogs(),
    idPrefixes: ['tt', 'tmdb:', 'm3u:'],
    behaviorHints: {
        configurable: false,
        configurationRequired: false
    }
};

const builder = new addonBuilder(manifest);

// ═══════════════════════════════════════════════════════
// CATALOG HANDLER
// ═══════════════════════════════════════════════════════

builder.defineCatalogHandler(async ({ type, id, extra }) => {
    console.log(`📋 Catalog: type=${type} id=${id} search="${extra.search || ''}" skip=${extra.skip || 0}`);

    let items = [];
    const skip = parseInt(extra.skip) || 0;
    const limit = 100;

    switch (id) {
        case 'm3u-movies':
            items = catalogData.movies.filter(i => i.type === 'movie');
            break;
        case 'm3u-series':
            items = catalogData.series.filter(i => i.type === 'series');
            break;
        case 'm3u-dubbed':
            // BUG FIX: Filter by type matching what was requested
            items = catalogData.dubbed.filter(i => i.type === type);
            break;
        case 'm3u-dubbed-series':
            items = catalogData.dubbed.filter(i => i.type === 'series');
            break;
        default:
            return { metas: [] };
    }

    if (extra.search) {
        const q = extra.search.toLowerCase();
        items = items.filter(item =>
            item.name && item.name.toLowerCase().includes(q)
        );
    }

    const page = items.slice(skip, skip + limit);

    const metas = page.map(item => ({
        id: item.id,
        type: item.type,
        name: item.name,
        poster: item.poster,
        posterShape: 'poster',
        year: item.year,
        imdbRating: item.imdbRating,
        description: item.description
    }));

    return { metas };
});

// ═══════════════════════════════════════════════════════
// META HANDLER
// ═══════════════════════════════════════════════════════

builder.defineMetaHandler(async ({ type, id }) => {
    console.log(`📄 Meta: type=${type} id=${id}`);

    const item = itemById.get(id);
    if (!item) return { meta: null };

    const meta = {
        id: item.id,
        type: item.type,
        name: item.name,
        poster: item.poster,
        background: item.background,
        description: item.description,
        year: item.year,
        imdbRating: item.imdbRating
    };

    if (item.type === 'series') {
        const videos = [];
        const seen = new Set(); // BUG FIX: prevent duplicate video entries

        for (const [key] of streamsByKey) {
            // Match keys that belong to this series
            if (key !== item.id && !key.startsWith(item.id + ':')) continue;

            const parts = key.split(':');
            let season, episode;

            // Parse season/episode based on ID prefix format
            if (item.id.startsWith('tt')) {
                // tt1234567:1:2
                season = parseInt(parts[1]);
                episode = parseInt(parts[2]);
            } else if (item.id.startsWith('tmdb:')) {
                // tmdb:12345:1:2
                season = parseInt(parts[2]);
                episode = parseInt(parts[3]);
            } else if (item.id.startsWith('m3u:')) {
                // m3u:catalog:base64:1:2 — take last two segments
                season = parseInt(parts[parts.length - 2]);
                episode = parseInt(parts[parts.length - 1]);
            } else {
                season = parseInt(parts[1]);
                episode = parseInt(parts[2]);
            }

            if (!isNaN(season) && !isNaN(episode)) {
                const videoKey = `${season}:${episode}`;
                if (!seen.has(videoKey)) {
                    seen.add(videoKey);
                    videos.push({
                        id: key,
                        title: `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`,
                        season,
                        episode,
                        released: new Date(2000, 0, season * 100 + episode).toISOString()
                    });
                }
            }
        }

        // Fallback: if no episode keys found but base ID has streams
        if (videos.length === 0 && streamsByKey.has(item.id)) {
            const fallbackKey = `${item.id}:1:1`;
            videos.push({
                id: fallbackKey,
                title: 'Episode 1',
                season: 1,
                episode: 1,
                released: new Date().toISOString()
            });
            // Move streams to episode key
            streamsByKey.set(fallbackKey, streamsByKey.get(item.id));
        }

        videos.sort((a, b) =>
            a.season !== b.season ? a.season - b.season : a.episode - b.episode
        );
        meta.videos = videos;
    }

    return { meta };
});

// ═══════════════════════════════════════════════════════
// STREAM HANDLER
// ═══════════════════════════════════════════════════════

builder.defineStreamHandler(async ({ type, id }) => {
    console.log(`🎬 Stream: type=${type} id=${id}`);

    let streams = [];

    // Direct key lookup first
    if (streamsByKey.has(id)) {
        streams = streamsByKey.get(id);
    }

    // Movie fallback: strip episode/season suffix if present
    if (streams.length === 0 && type === 'movie') {
        let baseId;
        if (id.startsWith('tt')) {
            // BUG FIX: IMDB IDs don't have suffixes for movies, use as-is
            baseId = id;
        } else if (id.startsWith('tmdb:')) {
            baseId = id.split(':').slice(0, 2).join(':');
        } else {
            baseId = id;
        }
        if (baseId !== id && streamsByKey.has(baseId)) {
            streams = streamsByKey.get(baseId);
        }
    }

    // Series fallback: collect all episode streams for this series
    if (streams.length === 0 && type === 'series') {
        for (const [key, val] of streamsByKey) {
            if (key === id || key.startsWith(id + ':')) {
                streams = [...streams, ...val];
            }
        }
    }

    console.log(`   → ${streams.length} streams found for ${id}`);

    return {
        streams: streams.map(s => ({
            title: s.title,
            url: s.url,
            behaviorHints: s.behaviorHints
        }))
    };
});

// ═══════════════════════════════════════════════════════
// START SERVER
// ═══════════════════════════════════════════════════════

async function startServer() {
    try {
        await initializeData();

        const addonInterface = builder.getInterface();
        serveHTTP(addonInterface, { port: PORT });

        console.log('🚀 Addon is running!\n');
        console.log(`   🌐 Manifest:  http://localhost:${PORT}/manifest.json`);
        console.log(`   📦 Install:   stremio://localhost:${PORT}/manifest.json`);
        console.log('');

        const REFRESH_HOURS = parseInt(process.env.REFRESH_INTERVAL_HOURS || '6');
        const REFRESH_MS = REFRESH_HOURS * 60 * 60 * 1000;
        console.log(`   🔄 Auto-refresh: every ${REFRESH_HOURS} hours\n`);

        setInterval(async () => {
            console.log('\n🔄 Auto-refreshing M3U data...');
            try {
                await initializeData();
                console.log('✅ Data refreshed successfully');
            } catch (err) {
                console.error('❌ Refresh failed:', err.message);
            }
        }, REFRESH_MS);

    } catch (err) {
        console.error('❌ Fatal startup error:', err);
        process.exit(1);
    }
}

startServer();