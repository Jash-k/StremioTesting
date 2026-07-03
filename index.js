require('dotenv').config();
const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const { fetchAllSources, getM3USources } = require('./m3uParser');
const TMDBMatcher = require('./tmdbMatcher');

const PORT = parseInt(process.env.PORT) || 7000;

// ═══════════════════════════════════════════════════════
// ENV VALIDATION & KEY PARSING
// ═══════════════════════════════════════════════════════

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
            const masked = key.length > 8
                ? key.substring(0, 4) + '****' + key.substring(key.length - 4)
                : '****';
            console.log(`   [${i + 1}] Key found: ${key.length} chars → ${masked}`);
        }
    }

    if (keys.length === 0) {
        console.error('\n╔═══════════════════════════════════════════════╗');
        console.error('║  ERROR: No TMDB API keys configured!          ║');
        console.error('║  Set in .env file:                             ║');
        console.error('║  TMDB_API_KEYS=key1,key2,key3                  ║');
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

let backgroundState = {
    isRunning: false,
    progress: {
        movies: { done: 0, total: 0 },
        series: { done: 0, total: 0 },
        dubbed: { done: 0, total: 0 }
    },
    startedAt: null,
    completedAt: null
};

// ═══════════════════════════════════════════════════════
// SORT HELPER — Latest TMDB release date first
// TMDB matched items → newest to oldest at TOP
// Unmatched items (no releaseDate) → grouped at BOTTOM
// ═══════════════════════════════════════════════════════

function sortByReleaseDate(items) {
    return [...items].sort((a, b) => {
        const dateA = a.releaseDate || null;
        const dateB = b.releaseDate || null;

        // Both have dates → newest first
        if (dateA && dateB) return dateB.localeCompare(dateA);

        // Only A has date → A goes first (matched content up top)
        if (dateA && !dateB) return -1;

        // Only B has date → B goes first
        if (!dateA && dateB) return 1;

        // Neither has date → keep original order
        return 0;
    });
}

// ═══════════════════════════════════════════════════════
// M3U PROCESSING HELPERS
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

// ─────────────────────────────────────────────────────
// Process a single movie group — TMDB lookup + register
// ─────────────────────────────────────────────────────
async function processMovieGroup(key, group, catalogName) {
    const tmdbResult = await tmdb.searchMovie(group.cleanTitle, group.year);

    let stremioId;
    let item;

    if (tmdbResult && tmdbResult.imdbId) {
        stremioId = tmdbResult.imdbId;
        item = {
            id: stremioId,
            type: 'movie',
            name: tmdbResult.title,
            poster: tmdbResult.poster || group.logo || null,
            background: tmdbResult.background || null,
            description: tmdbResult.description || null,
            year: tmdbResult.year,
            releaseDate: tmdbResult.releaseDate || null,       // ← ADDED
            imdbRating: tmdbResult.rating ? String(tmdbResult.rating.toFixed(1)) : undefined,
            tmdbId: tmdbResult.tmdbId
        };
    } else if (tmdbResult) {
        stremioId = `tmdb:${tmdbResult.tmdbId}`;
        item = {
            id: stremioId,
            type: 'movie',
            name: tmdbResult.title,
            poster: tmdbResult.poster || group.logo || null,
            background: tmdbResult.background || null,
            description: tmdbResult.description || null,
            year: tmdbResult.year,
            releaseDate: tmdbResult.releaseDate || null,       // ← ADDED
            imdbRating: tmdbResult.rating ? String(tmdbResult.rating.toFixed(1)) : undefined,
            tmdbId: tmdbResult.tmdbId
        };
    } else {
        // TMDB not matched — releaseDate stays null → sorted to bottom
        const safeKey = Buffer.from(key).toString('base64url').substring(0, 40);
        stremioId = `m3u:${catalogName}:${safeKey}`;
        item = {
            id: stremioId,
            type: 'movie',
            name: group.cleanTitle,
            poster: group.logo || null,
            year: group.year,
            releaseDate: null                                   // ← explicitly null
        };
    }

    const isNew = !itemById.has(stremioId);
    if (isNew) {
        itemById.set(stremioId, item);
    }

    return { stremioId, item: isNew ? item : itemById.get(stremioId), isNew };
}

// ─────────────────────────────────────────────────────
// Register streams for a movie item
// ─────────────────────────────────────────────────────
function registerMovieStreams(stremioId, group, catalogName) {
    const labelPrefix = catalogName === 'dubbed' ? '🎙️ Dubbed' : '🎬 M3U';
    const streams = group.streams.map(s => ({
        title: `${labelPrefix} • ${s.quality}`,
        url: s.url,
        behaviorHints: {
            notWebReady: true,
            bingeGroup: `m3u-${catalogName}`
        }
    }));

    const existing = streamsByKey.get(stremioId) || [];
    streamsByKey.set(stremioId, [...existing, ...streams]);
}

// ─────────────────────────────────────────────────────
// Process a single series entry — register item + episode streams
// ─────────────────────────────────────────────────────
async function processSeriesEntry(seriesKey, seriesData, catalogName) {
    const { tmdbResult, cleanTitle, year, logo, episodes } = seriesData;

    let stremioId;
    let item;

    if (tmdbResult && tmdbResult.imdbId) {
        stremioId = tmdbResult.imdbId;
        item = {
            id: stremioId,
            type: 'series',
            name: tmdbResult.title,
            poster: tmdbResult.poster || logo || null,
            background: tmdbResult.background || null,
            description: tmdbResult.description || null,
            year: tmdbResult.year,
            releaseDate: tmdbResult.releaseDate || null,       // ← ADDED
            imdbRating: tmdbResult.rating ? String(tmdbResult.rating.toFixed(1)) : undefined,
            tmdbId: tmdbResult.tmdbId
        };
    } else if (tmdbResult) {
        stremioId = `tmdb:${tmdbResult.tmdbId}`;
        item = {
            id: stremioId,
            type: 'series',
            name: tmdbResult.title,
            poster: tmdbResult.poster || logo || null,
            background: tmdbResult.background || null,
            description: tmdbResult.description || null,
            year: tmdbResult.year,
            releaseDate: tmdbResult.releaseDate || null,       // ← ADDED
            tmdbId: tmdbResult.tmdbId
        };
    } else {
        // TMDB not matched — releaseDate stays null → sorted to bottom
        const safeKey = Buffer.from(seriesKey).toString('base64url').substring(0, 40);
        stremioId = `m3u:${catalogName}:${safeKey}`;
        item = {
            id: stremioId,
            type: 'series',
            name: cleanTitle,
            poster: logo || null,
            year,
            releaseDate: null                                   // ← explicitly null
        };
    }

    const isNew = !itemById.has(stremioId);
    if (isNew) {
        itemById.set(stremioId, item);
    }

    // Register episode streams
    const labelPrefix = catalogName === 'dubbed' ? '🎙️ Dubbed' : '📺 M3U';

    for (const ep of episodes) {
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

        const existing = streamsByKey.get(streamKey) || [];
        streamsByKey.set(streamKey, [...existing, ...streams]);
    }

    return { stremioId, item: isNew ? item : itemById.get(stremioId), isNew };
}

// ═══════════════════════════════════════════════════════
// PROCESS MOVIES
// ═══════════════════════════════════════════════════════

async function processMovies(entries, catalogName, immediateCount = 30) {
    const groups = groupEntries(entries);
    const groupArray = Array.from(groups.entries());
    const items = [];
    const processed = new Set();

    console.log(`   Processing ${groups.size} unique titles ` +
        `(${Math.min(immediateCount, groups.size)} immediate + ` +
        `${Math.max(0, groups.size - immediateCount)} background)...`);

    const immediateGroups = groupArray.slice(0, immediateCount);
    const backgroundGroups = groupArray.slice(immediateCount);

    // ── Phase 1: Immediate (blocking) ──────────────────────
    for (const [key, group] of immediateGroups) {
        const titleKey = `${group.cleanTitle}:${group.year}`;
        if (processed.has(titleKey)) continue;
        processed.add(titleKey);

        try {
            const { stremioId, item, isNew } = await processMovieGroup(key, group, catalogName);
            if (isNew) items.push(item);
            registerMovieStreams(stremioId, group, catalogName);
        } catch (err) {
            console.error(`   Error processing "${group.cleanTitle}": ${err.message}`);
        }
    }

    // Sort by TMDB release date — newest first, unmatched to bottom
    const sortedItems = sortByReleaseDate(items);
    console.log(`   ✅ ${sortedItems.length} titles ready immediately`);

    // ── Phase 2: Background (non-blocking) ─────────────────
    if (backgroundGroups.length > 0) {
        const catalogKey = catalogName === 'movies' ? 'movies'
            : catalogName === 'series' ? 'series'
            : 'dubbed';

        setImmediate(async () => {
            let bgCount = 0;

            for (const [key, group] of backgroundGroups) {
                const titleKey = `${group.cleanTitle}:${group.year}`;
                if (processed.has(titleKey)) {
                    bgCount++;
                    continue;
                }
                processed.add(titleKey);

                try {
                    const { stremioId, item, isNew } = await processMovieGroup(key, group, catalogName);

                    if (isNew) {
                        catalogData[catalogKey].push(item);
                    }

                    registerMovieStreams(stremioId, group, catalogName);
                } catch (err) {
                    // Silently skip failed background items
                }

                bgCount++;
                backgroundState.progress[catalogKey].done = immediateCount + bgCount;

                if (bgCount % 100 === 0) {
                    // Re-sort after every 100 background items
                    catalogData[catalogKey] = sortByReleaseDate(catalogData[catalogKey]);
                    console.log(`   🔄 BG ${catalogName}: ${bgCount}/${backgroundGroups.length} done | ` +
                        `Catalog size: ${catalogData[catalogKey].length}`);
                }
            }

            // Final sort after all background items complete
            catalogData[catalogKey] = sortByReleaseDate(catalogData[catalogKey]);
            console.log(`   ✅ BG ${catalogName} complete: ${bgCount} additional titles added`);

            const allDone = ['movies', 'series', 'dubbed'].every(k => {
                const p = backgroundState.progress[k];
                return p.total === 0 || p.done >= p.total;
            });

            if (allDone) {
                backgroundState.isRunning = false;
                backgroundState.completedAt = Date.now();
                console.log('\n✅ All background processing complete!');
                tmdb.printKeyStats();
            }
        });
    }

    return sortedItems;
}

// ═══════════════════════════════════════════════════════
// PROCESS SERIES
// ═══════════════════════════════════════════════════════

async function processSeries(entries, catalogName, immediateCount = 30) {
    const groups = groupEntries(entries);
    const items = [];
    const processed = new Set();

    console.log(`   Processing ${groups.size} episode entries...`);

    // Step 1: Bucket all episodes by series (no TMDB yet)
    const seriesBuckets = new Map();

    for (const [, group] of groups) {
        const seriesKey = `${group.cleanTitle}:${group.year || ''}`.toLowerCase();

        if (!seriesBuckets.has(seriesKey)) {
            seriesBuckets.set(seriesKey, {
                cleanTitle: group.cleanTitle,
                year: group.year,
                logo: group.logo,
                episodes: []
            });
        }

        seriesBuckets.get(seriesKey).episodes.push({
            season: group.season,
            episode: group.episode,
            streams: group.streams
        });
    }

    const bucketArray = Array.from(seriesBuckets.entries());
    const immediateBuckets = bucketArray.slice(0, immediateCount);
    const backgroundBuckets = bucketArray.slice(immediateCount);

    console.log(`   Found ${seriesBuckets.size} unique series ` +
        `(${Math.min(immediateCount, seriesBuckets.size)} immediate + ` +
        `${Math.max(0, seriesBuckets.size - immediateCount)} background)...`);

    // ── Phase 1: Immediate (blocking) ──────────────────────
    for (const [seriesKey, bucketData] of immediateBuckets) {
        if (processed.has(seriesKey)) continue;
        processed.add(seriesKey);

        try {
            const tmdbResult = await tmdb.searchSeries(bucketData.cleanTitle, bucketData.year);
            const seriesData = { ...bucketData, tmdbResult };
            const { item, isNew } = await processSeriesEntry(seriesKey, seriesData, catalogName);
            if (isNew) items.push(item);
        } catch (err) {
            console.error(`   Error processing series "${bucketData.cleanTitle}": ${err.message}`);
        }
    }

    // Sort by TMDB release date — newest first, unmatched to bottom
    const sortedItems = sortByReleaseDate(items);
    console.log(`   ✅ ${sortedItems.length} series ready immediately`);

    // ── Phase 2: Background (non-blocking) ─────────────────
    if (backgroundBuckets.length > 0) {
        const catalogKey = catalogName === 'series' ? 'series' : 'dubbed';

        setImmediate(async () => {
            let bgCount = 0;

            for (const [seriesKey, bucketData] of backgroundBuckets) {
                if (processed.has(seriesKey)) {
                    bgCount++;
                    continue;
                }
                processed.add(seriesKey);

                try {
                    const tmdbResult = await tmdb.searchSeries(bucketData.cleanTitle, bucketData.year);
                    const seriesData = { ...bucketData, tmdbResult };
                    const { item, isNew } = await processSeriesEntry(seriesKey, seriesData, catalogName);

                    if (isNew) {
                        catalogData[catalogKey].push(item);
                    }
                } catch (err) {
                    // Silently skip
                }

                bgCount++;
                backgroundState.progress[catalogKey].done = immediateCount + bgCount;

                if (bgCount % 50 === 0) {
                    // Re-sort after every 50 background series
                    catalogData[catalogKey] = sortByReleaseDate(catalogData[catalogKey]);
                    console.log(`   🔄 BG series ${catalogName}: ${bgCount}/${backgroundBuckets.length} done | ` +
                        `Catalog size: ${catalogData[catalogKey].length}`);
                }
            }

            // Final sort after all background series complete
            catalogData[catalogKey] = sortByReleaseDate(catalogData[catalogKey]);
            console.log(`   ✅ BG series ${catalogName} complete: ${bgCount} additional series added`);

            const allDone = ['movies', 'series', 'dubbed'].every(k => {
                const p = backgroundState.progress[k];
                return p.total === 0 || p.done >= p.total;
            });

            if (allDone) {
                backgroundState.isRunning = false;
                backgroundState.completedAt = Date.now();
                console.log('\n✅ All background processing complete!');
                tmdb.printKeyStats();
            }
        });
    }

    return sortedItems;
}

function hasSeries(entries) {
    return entries.some(e => e.season !== null && e.episode !== null);
}

// ═══════════════════════════════════════════════════════
// INITIALIZE DATA
// ═══════════════════════════════════════════════════════

async function initializeData() {
    console.log('╔═══════════════════════════════════════════╗');
    console.log('║   Initializing M3U Addon Data...          ║');
    console.log('╚═══════════════════════════════════════════╝\n');

    catalogData = { movies: [], series: [], dubbed: [] };
    itemById = new Map();
    streamsByKey = new Map();
    backgroundState = {
        isRunning: true,
        progress: {
            movies: { done: 0, total: 0 },
            series: { done: 0, total: 0 },
            dubbed: { done: 0, total: 0 }
        },
        startedAt: Date.now(),
        completedAt: null
    };

    let tmdbReachable = false;
    try {
        tmdbReachable = await tmdb.testConnectivity();
    } catch (err) {
        console.error(`⚠️  Connectivity test error: ${err.message}`);
        tmdbReachable = false;
    }

    if (!tmdbReachable) {
        console.warn('⚠️  TMDB metadata disabled — content loads without posters/descriptions\n');
    }

    const sources = await fetchAllSources();

    if (!sources) {
        console.error('❌ fetchAllSources() returned null/undefined');
        backgroundState.isRunning = false;
        return;
    }

    const IMMEDIATE = 30;

    // ── Movies ─────────────────────────────────────────────
    if (sources.movies && sources.movies.length > 0) {
        console.log(`\n📽️  Movies catalog: ${sources.movies.length} raw entries`);
        backgroundState.progress.movies.total = sources.movies.length;

        const immediateItems = await processMovies(sources.movies, 'movies', IMMEDIATE);
        catalogData.movies = immediateItems;
        backgroundState.progress.movies.done = immediateItems.length;

        console.log(`   ✅ ${catalogData.movies.length} movies ready for serving`);
    } else {
        backgroundState.progress.movies.total = 0;
        backgroundState.progress.movies.done = 0;
    }

    // ── Series ─────────────────────────────────────────────
    if (sources.series && sources.series.length > 0) {
        console.log(`\n📺 Series catalog: ${sources.series.length} raw entries`);
        backgroundState.progress.series.total = sources.series.length;

        let immediateItems;
        if (hasSeries(sources.series)) {
            immediateItems = await processSeries(sources.series, 'series', IMMEDIATE);
        } else {
            immediateItems = await processMovies(sources.series, 'series', IMMEDIATE);
        }

        catalogData.series = immediateItems;
        backgroundState.progress.series.done = immediateItems.length;

        console.log(`   ✅ ${catalogData.series.length} series ready for serving`);
    } else {
        backgroundState.progress.series.total = 0;
        backgroundState.progress.series.done = 0;
    }

    // ── Dubbed ─────────────────────────────────────────────
    if (sources.dubbed && sources.dubbed.length > 0) {
        console.log(`\n🎙️  Dubbed catalog: ${sources.dubbed.length} raw entries`);
        backgroundState.progress.dubbed.total = sources.dubbed.length;

        let immediateItems = [];
        const dubbedHasSeries = hasSeries(sources.dubbed);

        if (dubbedHasSeries) {
            const movieEntries = sources.dubbed.filter(e => e.season === null && e.episode === null);
            const seriesEntries = sources.dubbed.filter(e => e.season !== null || e.episode !== null);
            const half = Math.floor(IMMEDIATE / 2);

            if (movieEntries.length > 0) {
                const mi = await processMovies(movieEntries, 'dubbed', half);
                immediateItems = [...immediateItems, ...mi];
            }
            if (seriesEntries.length > 0) {
                const si = await processSeries(seriesEntries, 'dubbed', half);
                immediateItems = [...immediateItems, ...si];
            }
        } else {
            immediateItems = await processMovies(sources.dubbed, 'dubbed', IMMEDIATE);
        }

        catalogData.dubbed = immediateItems;
        backgroundState.progress.dubbed.done = immediateItems.length;

        console.log(`   ✅ ${catalogData.dubbed.length} dubbed titles ready for serving`);
    } else {
        backgroundState.progress.dubbed.total = 0;
        backgroundState.progress.dubbed.done = 0;
    }

    // ── Summary ────────────────────────────────────────────
    const totalImmediate = catalogData.movies.length +
        catalogData.series.length +
        catalogData.dubbed.length;

    const totalPending =
        (backgroundState.progress.movies.total - backgroundState.progress.movies.done) +
        (backgroundState.progress.series.total - backgroundState.progress.series.done) +
        (backgroundState.progress.dubbed.total - backgroundState.progress.dubbed.done);

    const keyStats = tmdb.getKeyStats();

    console.log('\n╔═══════════════════════════════════════════╗');
    console.log(`║  🚀 READY — ${String(totalImmediate + ' items serving').padEnd(29)}║`);
    console.log(`║  🔄 Background: ${String(totalPending + ' items pending').padEnd(24)}║`);
    console.log('╠═══════════════════════════════════════════╣');
    console.log(`║  🎬 Movies:           ${String(catalogData.movies.length).padEnd(19)}║`);
    console.log(`║  📺 Series:           ${String(catalogData.series.length).padEnd(19)}║`);
    console.log(`║  🎙️  Dubbed:           ${String(catalogData.dubbed.length).padEnd(19)}║`);
    console.log(`║  🔗 Stream keys:      ${String(streamsByKey.size).padEnd(19)}║`);
    console.log('╠═══════════════════════════════════════════╣');
    console.log(`║  🔑 TMDB Keys:        ${String(keyStats.totalKeys).padEnd(19)}║`);
    console.log(`║  ✅ Active:           ${String(keyStats.activeKeys).padEnd(19)}║`);
    console.log(`║  📡 Requests:         ${String(keyStats.totalRequests).padEnd(19)}║`);
    console.log(`║  🔌 Connection:       ${String(
        keyStats.connectionOk === true ? 'OK ✅' :
        keyStats.connectionOk === false ? 'BLOCKED ❌' : 'unknown'
    ).padEnd(19)}║`);
    console.log('╚═══════════════════════════════════════════╝\n');
}

// ═══════════════════════════════════════════════════════
// BUILD MANIFEST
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
        catalogs.push({
            type: 'movie',
            id: 'm3u-dubbed',
            name: '🎙️ M3U Dubbed',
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
    if (configuredSources.series) types.add('series');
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
    const bgStatus = backgroundState.isRunning ? ' 🔄' : '';
    console.log(`📋 Catalog: type=${type} id=${id} ` +
        `search="${extra.search || ''}" skip=${extra.skip || 0}${bgStatus}`);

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
            items = catalogData.dubbed;
            break;
        default:
            return { metas: [] };
    }

    if (extra.search) {
        const q = extra.search.toLowerCase();
        items = items.filter(item =>
            item.name && item.name.toLowerCase().includes(q)
        );
        // Sort search results by release date too
        items = sortByReleaseDate(items);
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
        const seen = new Set();

        for (const [key] of streamsByKey) {
            if (key !== item.id && !key.startsWith(item.id + ':')) continue;

            const parts = key.split(':');
            let season, episode;

            if (item.id.startsWith('tt')) {
                season = parseInt(parts[1]);
                episode = parseInt(parts[2]);
            } else if (item.id.startsWith('tmdb:')) {
                season = parseInt(parts[2]);
                episode = parseInt(parts[3]);
            } else if (item.id.startsWith('m3u:')) {
                season = parseInt(parts[parts.length - 2]);
                episode = parseInt(parts[parts.length - 1]);
            } else {
                season = parseInt(parts[1]);
                episode = parseInt(parts[2]);
            }

            if (!isNaN(season) && !isNaN(episode)) {
                const vKey = `${season}:${episode}`;
                if (!seen.has(vKey)) {
                    seen.add(vKey);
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

        if (videos.length === 0 && streamsByKey.has(item.id)) {
            const fallbackKey = `${item.id}:1:1`;
            videos.push({
                id: fallbackKey,
                title: 'Episode 1',
                season: 1,
                episode: 1,
                released: new Date().toISOString()
            });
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

    if (streamsByKey.has(id)) {
        streams = streamsByKey.get(id);
    }

    if (streams.length === 0 && type === 'movie') {
        let baseId = id;
        if (id.startsWith('tmdb:')) {
            baseId = id.split(':').slice(0, 2).join(':');
        }
        if (baseId !== id && streamsByKey.has(baseId)) {
            streams = streamsByKey.get(baseId);
        }
    }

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
        console.log('   🔄 Background processing continuing...\n');

        const REFRESH_HOURS = parseInt(process.env.REFRESH_INTERVAL_HOURS || '6');
        const REFRESH_MS = REFRESH_HOURS * 60 * 60 * 1000;
        console.log(`   ⏱️  Auto-refresh every ${REFRESH_HOURS} hours\n`);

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