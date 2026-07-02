const fetch = require('node-fetch');

class TMDBKeyManager {
    constructor(apiKeys) {
        // Ensure we have an array of trimmed, non-empty keys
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

            // Skip rate-limited keys (check if cooldown expired)
            if (keyInfo.rateLimitedUntil > now) {
                attempts++;
                continue;
            }

            // Reset rate limit flag if cooldown expired
            if (keyInfo.rateLimitedUntil > 0 && keyInfo.rateLimitedUntil <= now) {
                keyInfo.rateLimitedUntil = 0;
                console.log(`🔓 Key [${keyInfo.index + 1}] cooldown expired, re-enabled`);
            }

            keyInfo.lastUsed = now;
            keyInfo.requestCount++;
            this.totalRequests++;
            return keyInfo;
        }

        // All keys exhausted — try to find least-rate-limited key
        const availableKeys = this.keys.filter(k => !k.isDisabled);
        
        if (availableKeys.length === 0) {
            throw new Error('All TMDB API keys are disabled. Cannot proceed.');
        }

        const leastLimited = availableKeys.sort((a, b) => a.rateLimitedUntil - b.rateLimitedUntil)[0];
        const waitTime = Math.max(0, leastLimited.rateLimitedUntil - now);
        
        if (waitTime > 0) {
            console.warn(`⏳ All keys rate-limited. Waiting ${waitTime}ms for Key [${leastLimited.index + 1}]`);
        }
        
        leastLimited.requestCount++;
        this.totalRequests++;
        return leastLimited;
    }

    /**
     * Report a rate limit error for a key
     */
    reportRateLimit(keyInfo, retryAfterSeconds) {
        const cooldown = (retryAfterSeconds || 10) * 1000;
        keyInfo.rateLimitedUntil = Date.now() + cooldown;
        keyInfo.errorCount++;
        keyInfo.lastError = 'Rate limited (429)';
        this.totalErrors++;
        console.warn(`🚫 Key [${keyInfo.index + 1}] rate-limited for ${cooldown / 1000}s`);
    }

    /**
     * Report a permanent error (bad key, etc.)
     */
    reportPermanentError(keyInfo, reason) {
        keyInfo.isDisabled = true;
        keyInfo.errorCount++;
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
     * Report success for a key
     */
    reportSuccess(keyInfo) {
        keyInfo.successCount++;
        keyInfo.lastError = null;
        this.totalSuccess++;
        
        // Reset error count on success
        if (keyInfo.errorCount > 0 && keyInfo.successCount > 5) {
            keyInfo.errorCount = 0;
        }
    }

    /**
     * Get stats for all keys
     */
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
                lastError: k.lastError
            }))
        };
    }

    /**
     * Print detailed stats
     */
    printStats() {
        const stats = this.getStats();
        console.log('\n📊 TMDB Key Status:');
        console.log(`   Total: ${stats.totalKeys} | Active: ${stats.activeKeys} | Rate-limited: ${stats.rateLimitedKeys} | Disabled: ${stats.disabledKeys}`);
        console.log(`   Requests: ${stats.totalRequests} | Success: ${stats.totalSuccess} | Errors: ${stats.totalErrors}`);
        stats.keys.forEach(k => {
            const status = k.active ? (k.rateLimited ? '🟡 RATELIMIT' : '🟢 ACTIVE') : '🔴 DISABLED';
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
        this.minDelay = 50;  // Minimum ms between requests
        this.lastRequest = 0;
        this.maxRetries = 5; // Increased retries
    }

    async throttle() {
        const now = Date.now();
        const elapsed = now - this.lastRequest;
        if (elapsed < this.minDelay) {
            await new Promise(r => setTimeout(r, this.minDelay - elapsed));
        }
        this.lastRequest = Date.now();
    }

    /**
     * Make a TMDB API request with automatic key rotation and retry
     */
    async tmdbFetch(path, retryCount = 0) {
        if (retryCount >= this.maxRetries) {
            console.error(`❌ Max retries (${this.maxRetries}) exceeded for: ${path}`);
            return null;
        }

        await this.throttle();

        let keyInfo;
        try {
            keyInfo = this.keyManager.getNextKey();
        } catch (err) {
            console.error(`❌ Cannot get API key: ${err.message}`);
            return null;
        }

        const separator = path.includes('?') ? '&' : '?';
        const url = `${this.baseUrl}${path}${separator}api_key=${keyInfo.key}`;

        try {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 15000);

            const response = await fetch(url, {
                signal: controller.signal,
                headers: { 
                    'Accept': 'application/json',
                    'User-Agent': 'StremioAddon/1.0'
                }
            });

            clearTimeout(timeout);

            // Rate limited (429)
            if (response.status === 429) {
                const retryAfter = parseInt(response.headers.get('retry-after')) || 10;
                this.keyManager.reportRateLimit(keyInfo, retryAfter);
                
                // Small delay then retry with next key
                await new Promise(r => setTimeout(r, 200));
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Invalid API key (401)
            if (response.status === 401) {
                const body = await response.text();
                this.keyManager.reportPermanentError(keyInfo, `Invalid API key (401): ${body.substring(0, 100)}`);
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Forbidden (403) - might be invalid key or blocked
            if (response.status === 403) {
                const body = await response.text();
                this.keyManager.reportPermanentError(keyInfo, `Forbidden (403): ${body.substring(0, 100)}`);
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Server errors (5xx)
            if (response.status >= 500) {
                console.warn(`⚠️ TMDB server error ${response.status}, retrying...`);
                await new Promise(r => setTimeout(r, 2000));
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Not found (404) - valid response, don't retry
            if (response.status === 404) {
                this.keyManager.reportSuccess(keyInfo);
                return null;
            }

            // Other client errors
            if (!response.ok) {
                const body = await response.text();
                console.warn(`⚠️ TMDB error ${response.status}: ${body.substring(0, 100)}`);
                keyInfo.errorCount++;
                return null;
            }

            // Success!
            const data = await response.json();
            this.keyManager.reportSuccess(keyInfo);
            return data;

        } catch (err) {
            // Timeout
            if (err.name === 'AbortError') {
                console.warn(`⏱️ Request timeout for ${path}, retrying... (${retryCount + 1}/${this.maxRetries})`);
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Connection errors
            if (err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' || err.code === 'ENOTFOUND') {
                console.warn(`🔌 Connection error (${err.code}) for ${path}, retrying...`);
                await new Promise(r => setTimeout(r, 2000));
                return this.tmdbFetch(path, retryCount + 1);
            }

            // Premature close - common with rate limiting
            if (err.message && err.message.includes('Premature close')) {
                console.warn(`⚠️ Premature close for ${path}, rotating key and retrying...`);
                this.keyManager.reportRateLimit(keyInfo, 5); // Short cooldown
                await new Promise(r => setTimeout(r, 500));
                return this.tmdbFetch(path, retryCount + 1);
            }

            console.error(`❌ Fetch error for ${path}: ${err.message}`);
            keyInfo.errorCount++;
            
            // Retry on unknown errors too
            if (retryCount < this.maxRetries - 1) {
                await new Promise(r => setTimeout(r, 1000));
                return this.tmdbFetch(path, retryCount + 1);
            }
            
            return null;
        }
    }

    /**
     * Search TMDB for a movie
     */
    async searchMovie(title, year) {
        const cacheKey = `movie:${title.toLowerCase()}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        try {
            let path = `/search/movie?query=${encodeURIComponent(title)}&include_adult=false`;
            if (year) path += `&year=${year}`;

            const data = await this.tmdbFetch(path);

            if (data && data.results && data.results.length > 0) {
                let match = data.results[0];
                
                // Try exact year match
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

                // Get IMDB ID
                const imdbId = await this.getIMDBId(match.id, 'movie');
                result.imdbId = imdbId;

                this.cache.set(cacheKey, result);
                return result;
            }
        } catch (err) {
            console.error(`Error searching movie "${title}":`, err.message);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    /**
     * Search TMDB for a TV series
     */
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

                const imdbId = await this.getIMDBId(match.id, 'tv');
                result.imdbId = imdbId;

                this.cache.set(cacheKey, result);
                return result;
            }
        } catch (err) {
            console.error(`Error searching series "${title}":`, err.message);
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
            console.error(`Error getting IMDB ID for ${type}/${tmdbId}:`, err.message);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    /**
     * Get key manager stats
     */
    getKeyStats() {
        return this.keyManager.getStats();
    }

    /**
     * Print key stats
     */
    printKeyStats() {
        this.keyManager.printStats();
    }
}

module.exports = TMDBMatcher;