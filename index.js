require('dotenv').config();
const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const express = require('express');
const fetch = require('node-fetch');
const { fetchAllSources } = require('./m3uParser');
const TMDBMatcher = require('./tmdbMatcher');

const TMDB_API_KEY = process.env.TMDB_API_KEY;
const PORT = process.env.PORT || 7000;

if (!TMDB_API_KEY) {
    console.error('ERROR: TMDB_API_KEY is required. Set it in .env file.');
    console.error('Get a free API key at: https://www.themoviedb.org/settings/api');
    process.exit(1);
}

const tmdb = new TMDBMatcher(TMDB_API_KEY);

// ═══════════════════════════════════════════════════════
// DATA STORE
// ═══════════════════════════════════════════════════════

let catalogData = {
    movies: [],    // { id, type, name, poster, background, description, year, tmdbId, imdbId, streams[] }
    series: [],
    dubbed: []
};

// Lookup maps: stremioId -> item
let itemById = new Map();
// streams by stremioId (for movies) or stremioId:S:E (for series)
let streamsByKey = new Map();

// ═══════════════════════════════════════════════════════
// M3U PARSING & TMDB MATCHING
// ═══════════════════════════════════════════════════════

/**
 * Group M3U entries by their clean title (aggregate qualities)
 */
function groupEntries(entries) {
    const groups = new Map();

    for (const entry of entries) {
        // Create a group key from clean title + year + season + episode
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

/**
 * Process movies catalog
 */
async function processMovies(entries, catalogName) {
    const groups = groupEntries(entries);
    const items = [];
    const processed = new Set();

    console.log(`Processing ${groups.size} unique titles for ${catalogName}...`);

    let count = 0;
    for (const [key, group] of groups) {
        count++;
        if (count % 20 === 0) {
            console.log(`  ${catalogName}: ${count}/${groups.size}`);
        }

        const titleKey = `${group.cleanTitle}:${group.year}`;
        if (processed.has(titleKey)) continue;
        processed.add(titleKey);

        // Match with TMDB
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
                imdbRating: tmdbResult.rating ? tmdbResult.rating.toString() : undefined,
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
                imdbRating: tmdbResult.rating ? tmdbResult.rating.toString() : undefined,
                tmdbId: tmdbResult.tmdbId
            };
        } else {
            // No TMDB match - use generated ID
            stremioId = `m3u:${catalogName}:${key}`;
            item = {
                id: stremioId,
                type: 'movie',
                name: group.cleanTitle,
                poster: group.logo,
                year: group.year
            };
        }

        items.push(item);
        itemById.set(stremioId, item);

        // Store streams
        const streams = group.streams.map(s => ({
            title: `${catalogName === 'dubbed' ? '🎙️ Dubbed' : '🎬 M3U'} - ${s.quality}`,
            url: s.url,
            behaviorHints: {
                notWebReady: true,
                bingeGroup: `m3u-${catalogName}`
            }
        }));

        const existingStreams = streamsByKey.get(stremioId) || [];
        streamsByKey.set(stremioId, [...existingStreams, ...streams]);
    }

    return items;
}

/**
 * Process series catalog
 */
async function processSeries(entries, catalogName) {
    const groups = groupEntries(entries);
    const items = [];
    const seriesMap = new Map(); // cleanTitle -> { tmdbResult, episodes }
    const processed = new Set();

    console.log(`Processing ${groups.size} entries for ${catalogName} series...`);

    let count = 0;
    for (const [key, group] of groups) {
        count++;
        if (count % 20 === 0) {
            console.log(`  ${catalogName}: ${count}/${groups.size}`);
        }

        const seriesKey = `${group.cleanTitle}:${group.year || ''}`.toLowerCase();

        if (!seriesMap.has(seriesKey)) {
            // Search TMDB for the series
            const tmdbResult = await tmdb.searchSeries(group.cleanTitle, group.year);
            seriesMap.set(seriesKey, {
                tmdbResult,
                cleanTitle: group.cleanTitle,
                year: group.year,
                logo: group.logo,
                episodes: []
            });
        }

        const seriesData = seriesMap.get(seriesKey);
        seriesData.episodes.push({
            season: group.season,
            episode: group.episode,
            streams: group.streams
        });
    }

    // Build catalog items for each unique series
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
                imdbRating: tmdbResult.rating ? tmdbResult.rating.toString() : undefined,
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
            stremioId = `m3u:${catalogName}:${seriesKey}`;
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

        // Store streams per episode
        for (const ep of episodes) {
            const streamKey = ep.season !== null && ep.episode !== null
                ? `${stremioId}:${ep.season}:${ep.episode}`
                : stremioId;

            const streams = ep.streams.map(s => ({
                title: `${catalogName === 'dubbed' ? '🎙️ Dubbed' : '📺 M3U'}${ep.season !== null ? ` S${String(ep.season).padStart(2, '0')}` : ''}${ep.episode !== null ? `E${String(ep.episode).padStart(2, '0')}` : ''} - ${s.quality}`,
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

/**
 * Determine if entries are series-like (have S/E patterns) or movies
 */
function hasSeries(entries) {
    return entries.some(e => e.season !== null && e.episode !== null);
}

/**
 * Initialize data: fetch M3U, parse, match TMDB
 */
async function initializeData() {
    console.log('═══════════════════════════════════════');
    console.log('  Initializing M3U Addon Data...');
    console.log('═══════════════════════════════════════');

    const sources = await fetchAllSources();

    // Process movies catalog
    if (sources.movies.length > 0) {
        console.log('\n📽️  Processing Movies catalog...');
        catalogData.movies = await processMovies(sources.movies, 'movies');
        console.log(`✅ Movies: ${catalogData.movies.length} titles`);
    }

    // Process series catalog
    if (sources.series.length > 0) {
        console.log('\n📺 Processing Series catalog...');
        if (hasSeries(sources.series)) {
            catalogData.series = await processSeries(sources.series, 'series');
        } else {
            // If no S/E pattern found, treat as movies
            catalogData.series = await processMovies(sources.series, 'series');
        }
        console.log(`✅ Series: ${catalogData.series.length} titles`);
    }

    // Process dubbed catalog
    if (sources.dubbed.length > 0) {
        console.log('\n🎙️  Processing Dubbed catalog...');
        const dubbedHasSeries = hasSeries(sources.dubbed);
        if (dubbedHasSeries) {
            // Split into movies and series
            const movieEntries = sources.dubbed.filter(e => e.season === null && e.episode === null);
            const seriesEntries = sources.dubbed.filter(e => e.season !== null || e.episode !== null);

            const movieItems = await processMovies(movieEntries, 'dubbed');
            const seriesItems = await processSeries(seriesEntries, 'dubbed');
            catalogData.dubbed = [...movieItems, ...seriesItems];
        } else {
            catalogData.dubbed = await processMovies(sources.dubbed, 'dubbed');
        }
        console.log(`✅ Dubbed: ${catalogData.dubbed.length} titles`);
    }

    console.log('\n═══════════════════════════════════════');
    console.log(`  Total items: ${catalogData.movies.length + catalogData.series.length + catalogData.dubbed.length}`);
    console.log(`  Total stream entries: ${streamsByKey.size}`);
    console.log('═══════════════════════════════════════\n');
}

// ═══════════════════════════════════════════════════════
// STREMIO ADDON DEFINITION
// ═══════════════════════════════════════════════════════

const manifest = {
    id: 'community.m3u.panguplay',
    version: '1.0.0',
    name: 'M3U Pangu Play',
    description: 'Movies, Series & Dubbed content from M3U sources matched with TMDB',
    logo: 'https://image.tmdb.org/t/p/w500/wwemzKWzjKYJFfCeiB57q3r4Bcm.png',
    resources: ['catalog', 'stream', 'meta'],
    types: ['movie', 'series'],
    catalogs: [
        {
            type: 'movie',
            id: 'm3u-movies',
            name: '🎬 M3U Movies',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        },
        {
            type: 'series',
            id: 'm3u-series',
            name: '📺 M3U Series',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        },
        {
            type: 'movie',
            id: 'm3u-dubbed',
            name: '🎙️ M3U Dubbed',
            extra: [
                { name: 'search', isRequired: false },
                { name: 'skip', isRequired: false }
            ]
        }
    ],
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
    console.log(`📋 Catalog request: type=${type}, id=${id}, extra=${JSON.stringify(extra)}`);

    let items = [];
    const skip = parseInt(extra.skip) || 0;
    const limit = 100;

    if (id === 'm3u-movies') {
        items = catalogData.movies.filter(i => i.type === 'movie');
    } else if (id === 'm3u-series') {
        items = catalogData.series.filter(i => i.type === 'series');
    } else if (id === 'm3u-dubbed') {
        items = catalogData.dubbed;
    }

    // Search filter
    if (extra.search) {
        const searchLower = extra.search.toLowerCase();
        items = items.filter(item =>
            item.name.toLowerCase().includes(searchLower)
        );
    }

    // Pagination
    const paginatedItems = items.slice(skip, skip + limit);

    // Convert to Stremio meta preview format
    const metas = paginatedItems.map(item => ({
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
    console.log(`📄 Meta request: type=${type}, id=${id}`);

    const item = itemById.get(id);

    if (!item) {
        return { meta: null };
    }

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

    // For series, build videos array from available streams
    if (item.type === 'series') {
        const videos = [];
        const prefix = `${item.id}:`;

        for (const [key] of streamsByKey) {
            if (key.startsWith(prefix)) {
                const parts = key.split(':');
                // key format: stremioId:season:episode
                // For IMDB IDs like "tt1234567:1:1"
                // For tmdb: "tmdb:12345:1:1"
                let season, episode;

                if (item.id.startsWith('tmdb:')) {
                    // tmdb:12345:S:E -> parts = [tmdb, 12345, S, E]
                    season = parseInt(parts[2]);
                    episode = parseInt(parts[3]);
                } else {
                    // tt1234567:S:E -> parts = [tt1234567, S, E]
                    season = parseInt(parts[1]);
                    episode = parseInt(parts[2]);
                }

                if (!isNaN(season) && !isNaN(episode)) {
                    videos.push({
                        id: key,
                        title: `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`,
                        season: season,
                        episode: episode,
                        released: new Date().toISOString()
                    });
                }
            }
        }

        // Also check for streams without S/E (whole series stream)
        if (streamsByKey.has(item.id) && videos.length === 0) {
            videos.push({
                id: `${item.id}:1:1`,
                title: 'Episode 1',
                season: 1,
                episode: 1,
                released: new Date().toISOString()
            });
            // Move streams to the episode key
            streamsByKey.set(`${item.id}:1:1`, streamsByKey.get(item.id));
        }

        videos.sort((a, b) => {
            if (a.season !== b.season) return a.season - b.season;
            return a.episode - b.episode;
        });

        meta.videos = videos;
    }

    return { meta };
});

// ═══════════════════════════════════════════════════════
// STREAM HANDLER
// ═══════════════════════════════════════════════════════

builder.defineStreamHandler(async ({ type, id }) => {
    console.log(`🎬 Stream request: type=${type}, id=${id}`);

    let streams = [];

    // Direct lookup
    if (streamsByKey.has(id)) {
        streams = streamsByKey.get(id);
    }

    // For movies, also try just the base ID
    if (streams.length === 0 && type === 'movie') {
        const baseId = id.split(':').slice(0, id.startsWith('tt') ? 1 : 2).join(':');
        if (streamsByKey.has(baseId)) {
            streams = streamsByKey.get(baseId);
        }
    }

    // For series with Stremio's format: tt1234567:1:1
    if (streams.length === 0 && type === 'series') {
        // Try different key formats
        const parts = id.split(':');
        // Stremio sends "tt1234567:1:1" for series
        if (parts.length >= 3) {
            const possibleKeys = [
                id,
                `${parts[0]}:${parts[1]}:${parts[2]}`,
            ];

            for (const key of possibleKeys) {
                if (streamsByKey.has(key)) {
                    streams = streamsByKey.get(key);
                    break;
                }
            }
        }
    }

    console.log(`  Found ${streams.length} streams for ${id}`);

    return {
        streams: streams.map(s => ({
            title: s.title,
            url: s.url,
            behaviorHints: s.behaviorHints
        }))
    };
});

// ═══════════════════════════════════════════════════════
// SERVER STARTUP
// ═══════════════════════════════════════════════════════

async function startServer() {
    try {
        await initializeData();

        const addonInterface = builder.getInterface();

        // Use express for the redirect endpoint and serve addon
        const app = express();

        // Redirect endpoint: /redirect?url=<encoded_url>
        app.get('/redirect', (req, res) => {
            const targetUrl = req.query.url;
            if (!targetUrl) {
                return res.status(400).send('Missing url parameter');
            }
            console.log(`🔀 Redirecting to: ${targetUrl}`);
            res.redirect(302, targetUrl);
        });

        // Health check
        app.get('/health', (req, res) => {
            res.json({
                status: 'ok',
                movies: catalogData.movies.length,
                series: catalogData.series.length,
                dubbed: catalogData.dubbed.length,
                totalStreams: streamsByKey.size
            });
        });

        // Serve the addon
        serveHTTP(addonInterface, { port: PORT, static: '/static' });

        console.log(`\n🚀 Addon is running!`);
        console.log(`   HTTP: http://localhost:${PORT}/manifest.json`);
        console.log(`   Install in Stremio: http://localhost:${PORT}/manifest.json`);
        console.log(`   Health: http://localhost:${PORT}/health\n`);

        // Schedule data refresh every 6 hours
        setInterval(async () => {
            console.log('\n🔄 Refreshing data...');
            try {
                await initializeData();
                console.log('✅ Data refreshed successfully');
            } catch (err) {
                console.error('❌ Error refreshing data:', err.message);
            }
        }, 6 * 60 * 60 * 1000);

    } catch (err) {
        console.error('❌ Fatal error:', err);
        process.exit(1);
    }
}

startServer();