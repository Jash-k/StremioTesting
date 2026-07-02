const fetch = require('node-fetch');

/**
 * Get M3U sources from environment variables
 */
function getM3USources() {
    const sources = {};

    if (process.env.M3U_MOVIES_URL) {
        sources.movies = process.env.M3U_MOVIES_URL;
    }
    if (process.env.M3U_SERIES_URL) {
        sources.series = process.env.M3U_SERIES_URL;
    }
    if (process.env.M3U_DUBBED_URL) {
        sources.dubbed = process.env.M3U_DUBBED_URL;
    }

    if (Object.keys(sources).length === 0) {
        console.error('ERROR: No M3U source URLs configured in .env');
        console.error('Set at least one of: M3U_MOVIES_URL, M3U_SERIES_URL, M3U_DUBBED_URL');
        process.exit(1);
    }

    return sources;
}

/**
 * Parse a single EXTINF line and its URL
 */
function parseEntry(extinfLine, urlLine) {
    const entry = {
        tvgId: '',
        tvgName: '',
        tvgLogo: '',
        groupTitle: '',
        displayName: '',
        url: urlLine.trim(),
        quality: '',
        year: null,
        cleanTitle: '',
        season: null,
        episode: null
    };

    // Extract tvg-id
    const tvgIdMatch = extinfLine.match(/tvg-id="([^"]*)"/);
    if (tvgIdMatch) entry.tvgId = tvgIdMatch[1];

    // Extract tvg-name
    const tvgNameMatch = extinfLine.match(/tvg-name="([^"]*)"/);
    if (tvgNameMatch) entry.tvgName = tvgNameMatch[1];

    // Extract tvg-logo
    const tvgLogoMatch = extinfLine.match(/tvg-logo="([^"]*)"/);
    if (tvgLogoMatch) entry.tvgLogo = tvgLogoMatch[1];

    // Extract group-title
    const groupTitleMatch = extinfLine.match(/group-title="([^"]*)"/);
    if (groupTitleMatch) entry.groupTitle = groupTitleMatch[1];

    // Extract display name (after the last comma)
    const commaIndex = extinfLine.lastIndexOf(',');
    if (commaIndex !== -1) {
        entry.displayName = extinfLine.substring(commaIndex + 1).trim();
    }

    // Extract quality (720p, 1080p, 4K, etc.)
    const qualityMatch = entry.tvgName.match(/\((\d{3,4}p|4K)\)/i);
    if (qualityMatch) entry.quality = qualityMatch[1];

    // Extract year
    const yearMatch = entry.tvgName.match(/\((\d{4})\)/);
    if (yearMatch) entry.year = parseInt(yearMatch[1]);

    // Extract season and episode: S01E01 or S01 E01
    const seMatch = entry.tvgName.match(/S(\d{1,3})\s*E(\d{1,3})/i);
    if (seMatch) {
        entry.season = parseInt(seMatch[1]);
        entry.episode = parseInt(seMatch[2]);
    }

    // Clean title: remove year, quality, season/episode
    let cleanTitle = entry.tvgName;
    cleanTitle = cleanTitle.replace(/\(\d{4}\)/g, '');
    cleanTitle = cleanTitle.replace(/\(\d{3,4}p\)/gi, '');
    cleanTitle = cleanTitle.replace(/\(4K\)/gi, '');
    cleanTitle = cleanTitle.replace(/S\d{1,3}\s*E\d{1,3}/gi, '');
    cleanTitle = cleanTitle.replace(/\s+/g, ' ').trim();
    entry.cleanTitle = cleanTitle;

    return entry;
}

/**
 * Parse full M3U content
 */
function parseM3U(content) {
    const lines = content.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    const entries = [];

    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXTINF:')) {
            const extinfLine = lines[i];
            let urlLine = '';
            for (let j = i + 1; j < lines.length; j++) {
                if (!lines[j].startsWith('#')) {
                    urlLine = lines[j];
                    i = j;
                    break;
                }
            }
            if (urlLine) {
                entries.push(parseEntry(extinfLine, urlLine));
            }
        }
    }

    return entries;
}

/**
 * Fetch and parse all M3U sources from ENV
 */
async function fetchAllSources() {
    const M3U_SOURCES = getM3USources();

    const result = {
        movies: [],
        series: [],
        dubbed: []
    };

    for (const [catalog, url] of Object.entries(M3U_SOURCES)) {
        try {
            console.log(`📥 Fetching ${catalog} from:`);
            console.log(`   ${url}`);
            const response = await fetch(url, {
                headers: { 'User-Agent': 'StremioAddon/1.0' },
                timeout: 30000
            });

            if (!response.ok) {
                console.error(`❌ Failed to fetch ${catalog}: HTTP ${response.status}`);
                continue;
            }

            const content = await response.text();
            const entries = parseM3U(content);
            result[catalog] = entries;
            console.log(`✅ Parsed ${entries.length} entries from ${catalog}`);
        } catch (err) {
            console.error(`❌ Error fetching ${catalog}:`, err.message);
        }
    }

    return result;
}

module.exports = { fetchAllSources, parseM3U, getM3USources };