const fetch = require('node-fetch');

// ═══════════════════════════════════════════════════════
// REQUEST QUEUE — serializes all TMDB requests
// ═══════════════════════════════════════════════════════

class RequestQueue {
    constructor(options = {}) {
        this.concurrency = options.concurrency || 1; // Max parallel requests
        this.minInterval = options.minInterval || 250; // Min ms between requests
        this.queue = [];
        this.running = 0;
        this.lastRequestTime = 0;
    }

    async add(fn) {
        return new Promise((resolve, reject) => {
            this.queue.push({ fn, resolve, reject });
            this._process();
        });
    }

    async _process() {
        if (this.running >= this.concurrency || this.queue.length === 0) return;

        // Enforce minimum interval between requests
        const now = Date.now();
        const elapsed = now - this.lastRequestTime;
        if (elapsed < this.minInterval) {
            await new Promise(r => setTimeout(r, this.minInterval - elapsed));
        }

        if (this.queue.length === 0) return;

        const { fn, resolve, reject } = this.queue.shift();
        this.running++;
        this.lastRequestTime = Date.now();

        try {
            const result = await fn();
            resolve(result);
        } catch (err) {
            reject(err);
        } finally {
            this.running--;
            // Process next item
            setImmediate(() => this._process());
        }
    }

    get pending() {
        return this.queue.length;
    }
}

// ═══════════════════════════════════════════════════════
// KEY MANAGER
// ═══════════════════════════════════════════════════════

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
                    key,
                    index: this.keys.length,
                    requestCount: 0,
                    successCount: 0,
                    errorCount: 0,
                    consecutiveErrors: 0,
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
     * Returns best available key.
     * If all are rate-limited, returns the soonest-available one + wait time.
     */
    getNextKey() {
        const now = Date.now();
        const activeKeys = this.keys.filter(k => !k.isDisabled);

        if (activeKeys.length === 0) {
            throw new Error('All TMDB API keys are disabled.');
        }

        // Prefer keys available right now, pick least recently used
        const availableNow = activeKeys.filter(k => k.rateLimitedUntil <= now);

        let chosen;
        if (availableNow.length > 0) {
            chosen = availableNow.reduce((best, k) =>
                k.lastUsed < best.lastUsed ? k : best
            );
        } else {
            // All rate-limited — pick soonest available
            chosen = activeKeys.reduce((best, k) =>
                k.rateLimitedUntil < best.rateLimitedUntil ? k : best
            );
        }

        chosen.lastUsed = Date.now();
        chosen.requestCount++;
        this.totalRequests++;

        const waitNeeded = Math.max(0, chosen.rateLimitedUntil - Date.now());
        return { keyInfo: chosen, waitNeeded };
    }

    reportRateLimit(keyInfo, retryAfterSeconds) {
        const cooldownMs = Math.max(10000, (retryAfterSeconds || 10) * 1000);
        keyInfo.rateLimitedUntil = Date.now() + cooldownMs;
        keyInfo.errorCount++;
        keyInfo.consecutiveErrors++;
        keyInfo.lastError = `Rate limited (429)`;
        this.totalErrors++;
        console.warn(`🚫 Key [${keyInfo.index + 1}] rate-limited for ${cooldownMs / 1000}s`);
    }

    reportPermanentError(keyInfo, reason) {
        keyInfo.isDisabled = true;
        keyInfo.errorCount++;
        keyInfo.lastError = reason;
        this.totalErrors++;
        console.error(`❌ Key [${keyInfo.index + 1}] DISABLED: ${reason}`);

        const activeKeys = this.keys.filter(k => !k.isDisabled).length;
        console.warn(`   ⚠️ ${activeKeys}/${this.keys.length} keys remaining`);
        if (activeKeys === 0) console.error('\n🔴 CRITICAL: ALL KEYS DISABLED\n');
    }

    /**
     * Transient error: short, FIXED cooldown (not exponential)
     * Exponential backoff was the bug — it grew to 16s and stalled everything
     */
    reportTransientError(keyInfo) {
        keyInfo.errorCount++;
        keyInfo.consecutiveErrors++;
        this.totalErrors++;

        // Fixed short cooldown: just 2 seconds, not exponential
        // Let the queue's retry delay + minInterval handle pacing
        const cooldownMs = 2000;
        keyInfo.rateLimitedUntil = Date.now() + cooldownMs;
        // Don't log every transient error — too noisy
    }

    reportSuccess(keyInfo) {
        keyInfo.successCount++;
        keyInfo.consecutiveErrors = 0;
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
            const err = k.lastError ? ` | ${k.lastError}` : '';
            console.log(`   [${k.index}] ${status} | Req: ${k.requests} | OK: ${k.success} | Err: ${k.errors}${err}`);
        });
        console.log('');
    }
}

// ═══════════════════════════════════════════════════════
// TMDB MATCHER
// ═══════════════════════════════════════════════════════

class TMDBMatcher {
    constructor(apiKeys) {
        this.keyManager = new TMDBKeyManager(apiKeys);
        this.baseUrl = 'https://api.themoviedb.org/3';
        this.imageBase = 'https://image.tmdb.org/t/p';
        this.cache = new Map();
        this.maxRetries = 3; // Reduced — queue handles pacing, fewer retries needed

        // ONE queue for all requests — prevents connection flooding
        // 250ms between requests = max 4 req/s, well under TMDB's 40 req/10s limit
        this.queue = new RequestQueue({
            concurrency: 1,
            minInterval: 250
        });

        // Stats
        this._prematureCloseCount = 0;
        this._totalAttempts = 0;
    }

    /**
     * All TMDB requests go through the queue
     */
    async tmdbFetch(path, retryCount = 0) {
        return this.queue.add(() => this._doFetch(path, retryCount));
    }

    /**
     * The actual fetch — called by queue, already rate-paced
     */
    async _doFetch(path, retryCount = 0) {
        if (retryCount >= this.maxRetries) {
            console.error(`❌ Max retries (${this.maxRetries}) exceeded for: ${path}`);
            return null;
        }

        this._totalAttempts++;

        let keyInfo, waitNeeded;
        try {
            ({ keyInfo, waitNeeded } = this.keyManager.getNextKey());
        } catch (err) {
            console.error(`❌ Cannot get API key: ${err.message}`);
            return null;
        }

        // Wait if all keys are in cooldown
        if (waitNeeded > 0) {
            console.warn(`⏳ All keys cooling down, waiting ${waitNeeded}ms...`);
            await new Promise(r => setTimeout(r, waitNeeded));
        }

        const separator = path.includes('?') ? '&' : '?';
        const url = `${this.baseUrl}${path}${separator}api_key=${keyInfo.key}`;

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout

            const response = await fetch(url, {
                signal: controller.signal,
                headers: {
                    'Accept': 'application/json',
                    'User-Agent': 'StremioAddon/1.0',
                    'Connection': 'keep-alive'
                }
            });

            clearTimeout(timeoutId);

            // Rate limited
            if (response.status === 429) {
                const retryAfter = parseInt(response.headers.get('retry-after')) || 10;
                this.keyManager.reportRateLimit(keyInfo, retryAfter);
                // Re-queue the retry after cooldown
                await new Promise(r => setTimeout(r, retryAfter * 1000));
                return this._doFetch(path, retryCount + 1);
            }

            // Bad key
            if (response.status === 401 || response.status === 403) {
                const body = await response.text();
                this.keyManager.reportPermanentError(keyInfo, `HTTP ${response.status}`);
                return this._doFetch(path, retryCount + 1);
            }

            // Server error
            if (response.status >= 500) {
                this.keyManager.reportTransientError(keyInfo);
                await new Promise(r => setTimeout(r, 1000));
                return this._doFetch(path, retryCount + 1);
            }

            // Not found — valid response
            if (response.status === 404) {
                this.keyManager.reportSuccess(keyInfo);
                return null;
            }

            if (!response.ok) {
                this.keyManager.reportTransientError(keyInfo);
                return null;
            }

            // Success
            const data = await response.json();
            this.keyManager.reportSuccess(keyInfo);
            return data;

        } catch (err) {
            // Timeout
            if (err.name === 'AbortError') {
                this.keyManager.reportTransientError(keyInfo);
                await new Promise(r => setTimeout(r, 500));
                return this._doFetch(path, retryCount + 1);
            }

            // Network errors
            if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'].includes(err.code)) {
                this.keyManager.reportTransientError(keyInfo);
                await new Promise(r => setTimeout(r, 1000));
                return this._doFetch(path, retryCount + 1);
            }

            // Premature close — the main culprit
            // With a queue, this should rarely happen now
            // Just wait a moment and retry, no key penalization needed
            if (err.message && err.message.includes('Premature close')) {
                this._prematureCloseCount++;
                // Don't penalize the key — this is a connection issue, not a key issue
                // Just wait and retry with a slightly longer pause
                const waitMs = 300 * (retryCount + 1);
                await new Promise(r => setTimeout(r, waitMs));
                return this._doFetch(path, retryCount + 1);
            }

            console.error(`❌ Fetch error for ${path}: ${err.message}`);
            this.keyManager.reportTransientError(keyInfo);

            if (retryCount < this.maxRetries - 1) {
                await new Promise(r => setTimeout(r, 500));
                return this._doFetch(path, retryCount + 1);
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
                        const ry = r.release_date ? parseInt(r.release_date.split('-')[0]) : null;
                        return ry === year;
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
            console.error(`Error searching movie "${title}": ${err.message}`);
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
                        const ay = r.first_air_date ? parseInt(r.first_air_date.split('-')[0]) : null;
                        return ay === year;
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
            console.error(`Error searching series "${title}": ${err.message}`);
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
            console.error(`Error getting IMDB ID for ${type}/${tmdbId}: ${err.message}`);
        }

        this.cache.set(cacheKey, null);
        return null;
    }

    getKeyStats() {
        return {
            ...this.keyManager.getStats(),
            queuePending: this.queue.pending,
            prematureCloses: this._prematureCloseCount,
            totalAttempts: this._totalAttempts
        };
    }

    printKeyStats() {
        this.keyManager.printStats();
        console.log(`   Queue pending: ${this.queue.pending} | Premature closes: ${this._prematureCloseCount}`);
    }
}

module.exports = TMDBMatcher;