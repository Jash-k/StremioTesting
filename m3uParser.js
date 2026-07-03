const fetch = require('node-fetch');

/**
 * Get M3U sources from environment variables
 */
function getM3USources() {
    const sources = {};

    if (process.env.M3U_MOVIES_URL) sources.movies = process.env.M3U_MOVIES_URL;
    if (process.env.M3U_SERIES_URL) sources.series = process.env.M3U_SERIES_URL;
    if (process.env.M3U_DUBBED_URL) sources.dubbed = process.env.M3U_DUBBED_URL;

    if (Object.keys(sources).length === 0) {
        console.error('ERROR: No M3U source URLs configured in .env');
        console.error('Set at least one of: M3U_MOVIES_URL, M3U_SERIES_URL, M3U_DUBBED_URL');
        process.exit(1);
    }

    return sources;
}

/**
 * Parse a single EXTINF line and its URL
 *
 * Handles multiple episode formats:
 *   S01E01 / S1 E1 / S1E1         → season + episode
 *   EP 01 / 06  or  EP01          → episode only (season from group/title)
 *   Season 1 (2026) - EP 01 / 06  → season from "Season N", episode from "EP NN"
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

    // ── Extract EXTINF attributes ──────────────────────────
    const tvgIdMatch = extinfLine.match(/tvg-id="([^"]*)"/);
    if (tvgIdMatch) entry.tvgId = tvgIdMatch[1];

    const tvgNameMatch = extinfLine.match(/tvg-name="([^"]*)"/);
    if (tvgNameMatch) entry.tvgName = tvgNameMatch[1];

    const tvgLogoMatch = extinfLine.match(/tvg-logo="([^"]*)"/);
    if (tvgLogoMatch) entry.tvgLogo = tvgLogoMatch[1];

    const groupTitleMatch = extinfLine.match(/group-title="([^"]*)"/);
    if (groupTitleMatch) entry.groupTitle = groupTitleMatch[1];

    const commaIndex = extinfLine.lastIndexOf(',');
    if (commaIndex !== -1) {
        entry.displayName = extinfLine.substring(commaIndex + 1).trim();
    }

    const name = entry.tvgName;

    // ── Quality ────────────────────────────────────────────
    const qualityMatch = name.match(/\b(\d{3,4}p|4K)\b/i);
    if (qualityMatch) entry.quality = qualityMatch[1];

    // ── Year ───────────────────────────────────────────────
    // Match year in parentheses e.g. (2026)
    const yearMatch = name.match(/\((\d{4})\)/);
    if (yearMatch) entry.year = parseInt(yearMatch[1]);

    // ── Season + Episode detection (priority order) ────────

    // 1) Standard SxxExx  e.g. S01E02, S1E2, S1 E2
    const seStandard = name.match(/\bS(\d{1,3})\s*E(\d{1,3})\b/i);
    if (seStandard) {
        entry.season = parseInt(seStandard[1]);
        entry.episode = parseInt(seStandard[2]);
    }

    // 2) "Season N" with "EP NN" pattern
    //    e.g. "Mammattiyaan Stars Season 1 (2026) - EP 01 / 06"
    if (entry.season === null) {
        const seasonWord = name.match(/\bSeason\s+(\d{1,3})\b/i);
        const epWord = name.match(/\bEP\s*(\d{1,3})\b/i);

        if (seasonWord && epWord) {
            entry.season = parseInt(seasonWord[1]);
            entry.episode = parseInt(epWord[1]);
        } else if (epWord) {
            // Episode only — try to get season from group title
            const groupSeasonMatch = entry.groupTitle.match(/\bSeason\s+(\d{1,3})\b/i);
            entry.season = groupSeasonMatch ? parseInt(groupSeasonMatch[1]) : 1;
            entry.episode = parseInt(epWord[1]);
        }
    }

    // 3) tvg-id contains s1e2 pattern  e.g. "show-name-s1e1"
    if (entry.season === null) {
        const idMatch = entry.tvgId.match(/s(\d{1,3})e(\d{1,3})$/i);
        if (idMatch) {
            entry.season = parseInt(idMatch[1]);
            entry.episode = parseInt(idMatch[2]);
        }
    }

    // ── Clean title ────────────────────────────────────────
    let cleanTitle = name;

    // Remove "Season N" suffix/prefix
    cleanTitle = cleanTitle.replace(/\bSeason\s+\d{1,3}\b/gi, '');
    // Remove year in parens
    cleanTitle = cleanTitle.replace(/\(\d{4}\)/g, '');
    // Remove quality markers
    cleanTitle = cleanTitle.replace(/\(\d{3,4}p\)/gi, '');
    cleanTitle = cleanTitle.replace(/\b\d{3,4}p\b/gi, '');
    cleanTitle = cleanTitle.replace(/\(4K\)/gi, '');
    // Remove SxxExx
    cleanTitle = cleanTitle.replace(/\bS\d{1,3}\s*E\d{1,3}\b/gi, '');
    // Remove "EP NN / NN" or "EP NN"
    cleanTitle = cleanTitle.replace(/\bEP\s*\d{1,3}\s*(\/\s*\d{1,3})?\b/gi, '');
    // Remove trailing dash/separator artifacts
    cleanTitle = cleanTitle.replace(/[-–—]\s*$/, '');
    cleanTitle = cleanTitle.replace(/^\s*[-–—]/, '');
    // Collapse whitespace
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

            // Find next non-comment line as URL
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

    return entries.reverse(); // ← ONLY CHANGE: Last entry in M3U appears first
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

            // Debug: show episode detection stats
            const withEpisodes = entries.filter(e => e.season !== null && e.episode !== null);
            const withoutEpisodes = entries.filter(e => e.season === null && e.episode === null);
            console.log(`✅ Parsed ${entries.length} entries from ${catalog}`);
            console.log(`   📺 With season/episode: ${withEpisodes.length}`);
            console.log(`   🎬 Without (movies):    ${withoutEpisodes.length}`);

            // Show first 3 parsed entries for verification
            if (entries.length > 0) {
                console.log(`   📋 Sample entries:`);
                entries.slice(0, 3).forEach(e => {
                    const ep = e.season !== null
                        ? ` → S${String(e.season).padStart(2,'0')}E${String(e.episode).padStart(2,'0')}`
                        : ' → (movie)';
                    console.log(`      "${e.cleanTitle}" [${e.year || '?'}]${ep}`);
                });
            }

        } catch (err) {
            console.error(`❌ Error fetching ${catalog}:`, err.message);
        }
    }

    return result;
}

module.exports = { fetchAllSources, parseM3U, getM3USources };