const fetch = require('node-fetch');

class TMDBKeyManager {
    constructor(apiKeys) {
        if (!apiKeys || apiKeys.length === 0) {
            throw new Error('At least one TMDB API key is required');
        }

        this.keys = apiKeys.map((key, index) => ({
            key: key.trim(),
            index: index,
            requestCount: 0,
            errorCount: 0,
            rateLimitedUntil: 0,
            isDisabled: false,
            lastUsed: 0
        }));

        this.currentIndex = 0;
        this.totalRequests = 0;
        this.totalErrors = 0;

        console.log(`🔑 TMDB Key Manager initialized with ${this.keys.length} key(s)`);
        this.keys.forEach((k, i) => {
            const masked = k.key.substring(0, 4) + '...' + k.key.substring(k.key.length - 4);
            console.log(`   Key ${i + 1}: ${masked}`);
        });
    }

    /**
     * Get the next available API key using round-robin with health checks
     */
    getNextKey() {
        const now = Date.now();
        const totalKeys = this.keys.length;
        let attempts = 0;

        while (attempts < totalKeys) {
            const keyInfo = this.keys[this.currentIndex];
            this.currentIndex = (this.currentIndex + 1) % totalKeys;

            // Skip disabled keys
            if (keyInfo.isDisabled) {
                attempts++;
                continue;
            }

            // Skip rate-limited keys (but check if cooldown expired)
            if (keyInfo.rateLimitedUntil > now) {
                attempts++;
                continue;
            }

            // Reset rate limit flag if cooldown expired
            if (keyInfo.rateLimitedUntil > 0 && keyInfo.rateLimitedUntil <= now) {
                keyInfo.rateLimitedUntil = 0;
                keyInfo.errorCount = 0;
                console.log(`🔓 Key ${keyInfo.index + 1} cooldown expired, re-enabled`);
            }

            keyInfo.lastUsed = now;
            keyInfo.requestCount++;
            this.totalRequests++;
            return keyInfo;
        }

        // All keys exhausted — try to find least-rate-limited key
        const leastLimited = this.keys
            .filter(k => !k.isDisabled)
            .sort((a, b) => a.rateLimitedUntil - b.rateLimitedUntil)[0];

        if (leastLimited) {
            const waitTime = Math.max(0, leastLimited.rateLimitedUntil - now);
            console.warn(`⚠️ All keys rate-limited. Using Key ${leastLimited.index + 1} (wait ${waitTime}ms)`);
            leastLimited.requestCount++;
            this.totalRequests++;
            return leastLimited;
        }

        throw new Error('All TMDB API keys are disabled. Cannot proceed.');
    }

    /**
     * Report a rate limit error for a key
     */
    reportRateLimit(keyInfo, retryAfterSeconds) {
        const cooldown = (retryAfterSeconds || 10) * 1000;
        keyInfo.rateLimitedUntil = Date.now() + cooldown;
        keyInfo.errorCount++;
        this.totalErrors++;
        console.warn(`🚫 Key ${keyInfo.index + 1} rate-limited for ${cooldown / 1000}s (errors: ${keyInfo.errorCount})`);
    }

    /**
     * Report a permanent error (bad key, etc.)
     */
    reportPermanentError(keyInfo, reason) {
        keyInfo.isDisabled = true;
        keyInfo.errorCount++;
        this.totalErrors++;
        console.error(`❌ Key ${keyInfo.index + 1} permanently disabled: ${reason}`);

        const activeKeys = this.keys.filter(k => !k.isDisabled).length;
        console.warn(`   ${activeKeys}/${this.keys.length} keys remaining`);

        if (activeKeys === 0) {
            console.error('🔴 ALL TMDB API KEYS ARE DISABLED!');
        }
    }

    /**
     * Report success for a key (reset error counters)
     */
    reportSuccess(keyInfo) {
        if (keyInfo.errorCount > 0) {
            keyInfo.errorCount = 0;
        }
    }

    /**
     * Get stats for all keys
     */
    getStats() {
        return {
            totalKeys: this.keys.length,
            activeKeys: this.keys.filter(k => !k.isDisabled && k.rateLimitedUntil <= Date.now()).length,
            rateLimitedKeys: this.keys.filter(k => !k.isDisabled && k.rateLimitedUntil > Date.now()).length,
            disabledKeys: this.keys.filter(k => k.isDisabled).length,
            totalRequests: this.totalRequests,
            totalErrors: this.totalErrors,
            keys: this.keys.map(k => ({
                index: k.index + 1,
                requests: k.requestCount,
                errors: k.errorCount,
                active: !k.isDisabled,
                rateLimited: k.rateLimitedUntil > Date.now()
            }))
        };
    }
}

class TMDBMatcher {
    constructor(apiKeys) {
        this.keyManager = new TMDBKeyManager(apiKeys);
        this.baseUrl = 'https://api.themoviedb.org/3';
        this.imageBase = 'https://image.tmdb.org/t/p';
        this.cache = new Map();
        this.rateLimitDelay = 100; // ms between requests (lower now with multiple keys)
        this.lastRequest = 0;
        this.maxRetries = 3;
    }

    async throttle() {
        const now = Date.now();
        const elapsed = now - this.lastRequest;
        if (elapsed < this.rateLimitDelay) {
            await new Promise(r => setTimeout(r, this.rateLimitDelay - elapsed));
        }
        this.lastRequest = Date.now();
    }

    /**
     * Make a TMDB API request with automatic key rotation and retry
     */
    async tmdbFetch(path, retryCount = 0) {
        if (retryCount >= this.maxRetries) {
            console.error(`❌ Max retries (${this.maxRetries}) exceeded for ${path}`);
            return null;
        }

        await this.throttle();

        const keyInfo = this.keyManager.getNextKey();
        const separator = path.includes('?') ? '&' : '?';
        const url = `${this.baseUrl}${path}${separator}api_key=${keyInfo.key}`;

        try {
            const response = await fetch(url, {
                timeout: 10000,
                headers: { 'Accept': 'application/json' }
            });

            // Rate limited
            if (response.status === 429) {
                const retryAfter = parseInt(response.headers.get('retry-after')) || 10;
                this.keyManager.reportRateLimit(keyInfo, retryAfter);

                // Wait briefly then retry with next key
                await new Promise(r => setTimeout(r, 500));
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Invalid API key
            if (response.status === 401) {
                this.keyManager.reportPermanentError(keyInfo, 'Invalid API key (401)');
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Other server errors
            if (response.status >= 500) {
                console.warn(`⚠️ TMDB server error ${response.status} for ${path}`);
                await new Promise(r => setTimeout(r, 2000));
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Not found — valid response, no retry needed
            if (response.status === 404) {
                this.keyManager.reportSuccess(keyInfo);
                return null;
            }

            if (!response.ok) {
                console.warn(`⚠️ TMDB response ${response.status} for ${path}`);
                return null;
            }

            const data = await response.json();
            this.keyManager.reportSuccess(keyInfo);
            return data;

        } catch (err) {
            if (err.type === 'request-timeout' || err.code === 'ETIMEDOUT') {
                console.warn(`⏱️ Request timeout for ${path}, retrying...`);
                return this.tmdbFetch(path, retryCount + 1);
            }

            if (err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED') {
                console.warn(`🔌 Connection error for ${path}, retrying...`);
                await new Promise(r => setTimeout(r, 2000));
                return this.tmdbFetch(path, retryCount + 1);
            }

            console.error(`❌ Fetch error for ${path}:`, err.message);
            return null;
        }
    }

    /**
     * Search TMDB for a movie
     */
    async searchMovie(title, year) {
        const cacheKey = `movie:${title}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            let path = `/search/movie?query=${encodeURIComponent(title)}`;
            if (year) path += `&year=${year}`;

            const data = await this.tmdbFetch(path);

            if (data && data.results && data.results.length > 0) {
                let match = data.results[0];
                if (year) {
                    const yearMatch = data.results.find(r => {
                        const releaseYear = r.release_date ? parseInt(r.release_date.split('-')[0]) : null;
                        return releaseYear === year;
                    });
                    if (yearMatch) match = yearMatch;
                }

                const result = {
                    tmdbId: match.id,
                    imdbId: null,
                    title: match.title,
                    year: match.release_date ? parseInt(match.release_date.split('-')[0]) : null,
                    poster: match.poster_path ? `${this.imageBase}/w500${match.poster_path}` : null,
                    background: match.backdrop_path ? `${this.imageBase}/w1280${match.backdrop_path}` : null,
                    description: match.overview,
                    rating: match.vote_average,
                    type: 'movie'
                };

                const imdbId = await this.getIMDBId(match.id, 'movie');
                result.imdbId = imdbId;

                this.cache.set(cacheKey, result);
                return result;
            }
        } catch (err) {
            console.error(`TMDB movie search error for "${title}":`, err.message);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    /**
     * Search TMDB for a TV series
     */
    async searchSeries(title, year) {
        const cacheKey = `series:${title}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            let path = `/search/tv?query=${encodeURIComponent(title)}`;
            if (year) path += `&first_air_date_year=${year}`;

            const data = await this.tmdbFetch(path);

            if (data && data.results && data.results.length > 0) {
                let match = data.results[0];
                if (year) {
                    const yearMatch = data.results.find(r => {
                        const airYear = r.first_air_date ? parseInt(r.first_air_date.split('-')[0]) : null;
                        return airYear === year;
                    });
                    if (yearMatch) match = yearMatch;
                }

                const result = {
                    tmdbId: match.id,
                    imdbId: null,
                    title: match.name,
                    year: match.first_air_date ? parseInt(match.first_air_date.split('-')[0]) : null,
                    poster: match.poster_path ? `${this.imageBase}/w500${match.poster_path}` : null,
                    background: match.backdrop_path ? `${this.imageBase}/w1280${match.backdrop_path}` : null,
                    description: match.overview,
                    rating: match.vote_average,
                    type: 'series'
                };

                const imdbId = await this.getIMDBId(match.id, 'tv');
                result.imdbId = imdbId;

                this.cache.set(cacheKey, result);
                return result;
            }
        } catch (err) {
            console.error(`TMDB series search error for "${title}":`, err.message);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    /**
     * Get IMDB ID from TMDB ID
     */
    async getIMDBId(tmdbId, type) {
        const cacheKey = `imdb:${type}:${tmdbId}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            const mediaType = type === 'series' ? 'tv' : type;
            const path = `/${mediaType}/${tmdbId}/external_ids`;
            const data = await this.tmdbFetch(path);

            if (data) {
                const imdbId = data.imdb_id || null;
                this.cache.set(cacheKey, imdbId);
                return imdbId;
            }
        } catch (err) {
            console.error(`Error getting IMDB ID for TMDB ${tmdbId}:`, err.message);
        }

        return null;
    }

    /**
     * Get TV series full details
     */
    async getSeriesDetails(tmdbId) {
        const cacheKey = `tvdetails:${tmdbId}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            const path = `/tv/${tmdbId}`;
            const data = await this.tmdbFetch(path);

            if (data) {
                this.cache.set(cacheKey, data);
                return data;
            }
        } catch (err) {
            console.error(`Error getting series details for ${tmdbId}:`, err.message);
        }

        return null;
    }

    /**
     * Get key manager stats
     */
    getKeyStats() {
        return this.keyManager.getStats();
    }
}

module.exports = TMDBMatcher;