const fetch = require('node-fetch');

class TMDBKeyManager {
    constructor(apiKeys) {
        if (!apiKeys || !Array.isArray(apiKeys) || apiKeys.length === 0) {
            throw new Error('At least one TMDB API key is required');
        }

        this.keys = [];

        for (let i = 0; i < apiKeys.length; i++) {
            const key = apiKeys[i].trim();
            if (key.length > 0) {
                this.keys.push({
                    key: key,
                    index: this.keys.length,
                    requestCount: 0,
                    successCount: 0,
                    errorCount: 0,
                    consecutiveErrors: 0,   // Track consecutive errors
                    rateLimitedUntil: 0,
                    isDisabled: false,
                    lastUsed: 0,
                    lastError: null
                });
            }
        }

        if (this.keys.length === 0) {
            throw new Error('No valid TMDB API keys found after parsing');
        }

        this.currentIndex = 0;
        this.totalRequests = 0;
        this.totalErrors = 0;
        this.totalSuccess = 0;

        console.log(`\n🔑 TMDB Key Manager initialized with ${this.keys.length} key(s):`);
        this.keys.forEach((k, i) => {
            const masked = k.key.length > 8
                ? k.key.substring(0, 4) + '****' + k.key.substring(k.key.length - 4)
                : '****';
            console.log(`   [${i + 1}] ${masked} (${k.key.length} chars)`);
        });
        console.log('');
    }

    /**
     * Get the best available key (lowest rateLimitedUntil among active keys)
     * Returns { keyInfo, waitNeeded } — caller decides whether to wait
     */
    getNextKey() {
        const now = Date.now();

        // Separate active (not disabled) keys
        const activeKeys = this.keys.filter(k => !k.isDisabled);

        if (activeKeys.length === 0) {
            throw new Error('All TMDB API keys are disabled. Cannot proceed.');
        }

        // Prefer keys that are NOT rate-limited right now
        const availableNow = activeKeys.filter(k => k.rateLimitedUntil <= now);

        let chosen;
        if (availableNow.length > 0) {
            // Round-robin among currently available keys
            // Pick the one with the oldest lastUsed timestamp
            chosen = availableNow.reduce((best, k) =>
                k.lastUsed < best.lastUsed ? k : best
            );
        } else {
            // All rate-limited — pick the one whose cooldown expires soonest
            chosen = activeKeys.reduce((best, k) =>
                k.rateLimitedUntil < best.rateLimitedUntil ? k : best
            );
        }

        chosen.lastUsed = now;
        chosen.requestCount++;
        this.totalRequests++;

        // Return how long caller must wait before using this key
        const waitNeeded = Math.max(0, chosen.rateLimitedUntil - now);
        return { keyInfo: chosen, waitNeeded };
    }

    reportRateLimit(keyInfo, retryAfterSeconds) {
        // Honor the server's retry-after, minimum 10s to avoid hammering
        const cooldownMs = Math.max(10000, (retryAfterSeconds || 10) * 1000);
        keyInfo.rateLimitedUntil = Date.now() + cooldownMs;
        keyInfo.errorCount++;
        keyInfo.consecutiveErrors++;
        keyInfo.lastError = 'Rate limited (429)';
        this.totalErrors++;
        console.warn(`🚫 Key [${keyInfo.index + 1}] rate-limited for ${cooldownMs / 1000}s`);
    }

    reportPermanentError(keyInfo, reason) {
        keyInfo.isDisabled = true;
        keyInfo.errorCount++;
        keyInfo.consecutiveErrors++;
        keyInfo.lastError = reason;
        this.totalErrors++;
        console.error(`❌ Key [${keyInfo.index + 1}] DISABLED: ${reason}`);

        const activeKeys = this.keys.filter(k => !k.isDisabled).length;
        console.warn(`   ⚠️ ${activeKeys}/${this.keys.length} keys remaining active`);

        if (activeKeys === 0) {
            console.error('\n🔴 CRITICAL: ALL TMDB API KEYS ARE DISABLED!\n');
        }
    }

    /**
     * Report a transient network error (NOT a rate limit)
     * Applies a short per-key cooldown to avoid hammering the same key
     */
    reportTransientError(keyInfo) {
        keyInfo.consecutiveErrors++;
        keyInfo.errorCount++;
        this.totalErrors++;

        // Exponential backoff per key: 1s, 2s, 4s … capped at 30s
        const backoffMs = Math.min(30000, 1000 * Math.pow(2, keyInfo.consecutiveErrors - 1));
        keyInfo.rateLimitedUntil = Date.now() + backoffMs;
        console.warn(`⚠️ Key [${keyInfo.index + 1}] transient error #${keyInfo.consecutiveErrors}, backing off ${backoffMs}ms`);
    }

    reportSuccess(keyInfo) {
        keyInfo.successCount++;
        keyInfo.consecutiveErrors = 0; // Reset on success
        keyInfo.lastError = null;
        this.totalSuccess++;
    }

    getStats() {
        const now = Date.now();
        return {
            totalKeys: this.keys.length,
            activeKeys: this.keys.filter(k => !k.isDisabled && k.rateLimitedUntil <= now).length,
            rateLimitedKeys: this.keys.filter(k => !k.isDisabled && k.rateLimitedUntil > now).length,
            disabledKeys: this.keys.filter(k => k.isDisabled).length,
            totalRequests: this.totalRequests,
            totalSuccess: this.totalSuccess,
            totalErrors: this.totalErrors,
            keys: this.keys.map(k => ({
                index: k.index + 1,
                requests: k.requestCount,
                success: k.successCount,
                errors: k.errorCount,
                active: !k.isDisabled,
                rateLimited: k.rateLimitedUntil > now,
                rateLimitedFor: Math.max(0, k.rateLimitedUntil - now),
                lastError: k.lastError
            }))
        };
    }

    printStats() {
        const stats = this.getStats();
        console.log('\n📊 TMDB Key Status:');
        console.log(`   Total: ${stats.totalKeys} | Active: ${stats.activeKeys} | Rate-limited: ${stats.rateLimitedKeys} | Disabled: ${stats.disabledKeys}`);
        console.log(`   Requests: ${stats.totalRequests} | Success: ${stats.totalSuccess} | Errors: ${stats.totalErrors}`);
        stats.keys.forEach(k => {
            const status = !k.active
                ? '🔴 DISABLED'
                : k.rateLimited
                    ? `🟡 RATELIMIT (${(k.rateLimitedFor / 1000).toFixed(1)}s)`
                    : '🟢 ACTIVE';
            const error = k.lastError ? ` | Last error: ${k.lastError}` : '';
            console.log(`   [${k.index}] ${status} | Req: ${k.requests} | OK: ${k.success} | Err: ${k.errors}${error}`);
        });
        console.log('');
    }
}

class TMDBMatcher {
    constructor(apiKeys) {
        this.keyManager = new TMDBKeyManager(apiKeys);
        this.baseUrl = 'https://api.themoviedb.org/3';
        this.imageBase = 'https://image.tmdb.org/t/p';
        this.cache = new Map();

        // Global request throttle — stay well under 40 req/10s per key
        this.minDelayMs = 300;   // ~3 req/s globally across all keys
        this.lastRequest = 0;

        this.maxRetries = 5;
    }

    async throttle() {
        const now = Date.now();
        const elapsed = now - this.lastRequest;
        if (elapsed < this.minDelayMs) {
            await new Promise(r => setTimeout(r, this.minDelayMs - elapsed));
        }
        this.lastRequest = Date.now();
    }

    /**
     * Make a TMDB API request with automatic key rotation, waiting, and retry
     */
    async tmdbFetch(path, retryCount = 0) {
        if (retryCount >= this.maxRetries) {
            console.error(`❌ Max retries (${this.maxRetries}) exceeded for: ${path}`);
            return null;
        }

        await this.throttle();

        let keyInfo;
        let waitNeeded;

        try {
            ({ keyInfo, waitNeeded } = this.keyManager.getNextKey());
        } catch (err) {
            console.error(`❌ Cannot get API key: ${err.message}`);
            return null;
        }

        // Wait for the key's cooldown if needed (instead of hammering with rotations)
        if (waitNeeded > 0) {
            console.warn(`⏳ All keys rate-limited. Waiting ${waitNeeded}ms for Key [${keyInfo.index + 1}]`);
            await new Promise(r => setTimeout(r, waitNeeded));
        }

        const separator = path.includes('?') ? '&' : '?';
        const url = `${this.baseUrl}${path}${separator}api_key=${keyInfo.key}`;

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 15000);

            const response = await fetch(url, {
                signal: controller.signal,
                headers: {
                    'Accept': 'application/json',
                    'User-Agent': 'StremioAddon/1.0'
                }
            });

            clearTimeout(timeoutId);

            // ── Rate limited (429) ──────────────────────────────────────────
            if (response.status === 429) {
                const retryAfter = parseInt(response.headers.get('retry-after')) || 10;
                this.keyManager.reportRateLimit(keyInfo, retryAfter);
                // No extra sleep here — getNextKey() will wait for next available key
                return this.tmdbFetch(path, retryCount + 1);
            }

            // ── Invalid / forbidden key ─────────────────────────────────────
            if (response.status === 401 || response.status === 403) {
                const body = await response.text();
                this.keyManager.reportPermanentError(
                    keyInfo,
                    `HTTP ${response.status}: ${body.substring(0, 100)}`
                );
                return this.tmdbFetch(path, retryCount + 1);
            }

            // ── Server errors ───────────────────────────────────────────────
            if (response.status >= 500) {
                console.warn(`⚠️ TMDB server error ${response.status} for ${path}, retrying...`);
                this.keyManager.reportTransientError(keyInfo);
                return this.tmdbFetch(path, retryCount + 1);
            }

            // ── Not found — valid, no retry ─────────────────────────────────
            if (response.status === 404) {
                this.keyManager.reportSuccess(keyInfo);
                return null;
            }

            // ── Other client errors ─────────────────────────────────────────
            if (!response.ok) {
                const body = await response.text();
                console.warn(`⚠️ TMDB unexpected ${response.status} for ${path}: ${body.substring(0, 100)}`);
                this.keyManager.reportTransientError(keyInfo);
                return null;
            }

            // ── Success ─────────────────────────────────────────────────────
            const data = await response.json();
            this.keyManager.reportSuccess(keyInfo);
            return data;

        } catch (err) {
            if (err.name === 'AbortError') {
                console.warn(`⏱️ Timeout for ${path} (attempt ${retryCount + 1}/${this.maxRetries})`);
                this.keyManager.reportTransientError(keyInfo);
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Standard network errors
            if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'].includes(err.code)) {
                console.warn(`🔌 Network error (${err.code}) for ${path}, retrying...`);
                this.keyManager.reportTransientError(keyInfo);
                return this.tmdbFetch(path, retryCount + 1);
            }

            // "Premature close" — treat as transient, NOT as a rate limit
            // This prevents burning all key cooldowns on a simple TCP reset
            if (err.message && err.message.includes('Premature close')) {
                console.warn(`⚠️ Premature close for ${path} (attempt ${retryCount + 1}/${this.maxRetries}), retrying...`);
                this.keyManager.reportTransientError(keyInfo);
                // Brief pause before retry
                await new Promise(r => setTimeout(r, 500 * (retryCount + 1)));
                return this.tmdbFetch(path, retryCount + 1);
            }

            console.error(`❌ Fetch error for ${path}: ${err.message}`);
            this.keyManager.reportTransientError(keyInfo);

            if (retryCount < this.maxRetries - 1) {
                await new Promise(r => setTimeout(r, 1000 * (retryCount + 1)));
                return this.tmdbFetch(path, retryCount + 1);
            }

            return null;
        }
    }

    async searchMovie(title, year) {
        const cacheKey = `movie:${title.toLowerCase()}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            let path = `/search/movie?query=${encodeURIComponent(title)}&include_adult=false`;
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

                result.imdbId = await this.getIMDBId(match.id, 'movie');
                this.cache.set(cacheKey, result);
                return result;
            }
        } catch (err) {
            console.error(`Error searching movie "${title}":`, err.message);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    async searchSeries(title, year) {
        const cacheKey = `series:${title.toLowerCase()}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            let path = `/search/tv?query=${encodeURIComponent(title)}&include_adult=false`;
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

                result.imdbId = await this.getIMDBId(match.id, 'tv');
                this.cache.set(cacheKey, result);
                return result;
            }
        } catch (err) {
            console.error(`Error searching series "${title}":`, err.message);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    async getIMDBId(tmdbId, type) {
        const cacheKey = `imdb:${type}:${tmdbId}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            const mediaType = type === 'series' ? 'tv' : type;
            const data = await this.tmdbFetch(`/${mediaType}/${tmdbId}/external_ids`);

            if (data) {
                const imdbId = data.imdb_id || null;
                this.cache.set(cacheKey, imdbId);
                return imdbId;
            }
        } catch (err) {
            console.error(`Error getting IMDB ID for ${type}/${tmdbId}:`, err.message);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    getKeyStats() { return this.keyManager.getStats(); }
    printKeyStats() { this.keyManager.printStats(); }
}

module.exports = TMDBMatcher;