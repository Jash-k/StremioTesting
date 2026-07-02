const fetch = require('node-fetch');
const https = require('https');
const http = require('http');

// ═══════════════════════════════════════════════════════
// HTTP AGENTS — persistent connections
// ═══════════════════════════════════════════════════════

const httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 2,
    maxFreeSockets: 2,
    timeout: 15000
});

const httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 2
});

// ═══════════════════════════════════════════════════════
// REQUEST QUEUE
// ═══════════════════════════════════════════════════════

class RequestQueue {
    constructor(options = {}) {
        this.concurrency = options.concurrency || 1;
        this.minInterval = options.minInterval || 300;
        this.queue = [];
        this.running = 0;
        this.lastRequestTime = 0;
        this._processing = false;
    }

    add(fn) {
        return new Promise((resolve, reject) => {
            this.queue.push({ fn, resolve, reject });
            if (!this._processing) this._process();
        });
    }

    async _process() {
        if (this._processing) return;
        this._processing = true;

        while (this.queue.length > 0) {
            if (this.running >= this.concurrency) {
                await new Promise(r => setTimeout(r, 50));
                continue;
            }

            const now = Date.now();
            const elapsed = now - this.lastRequestTime;
            if (elapsed < this.minInterval) {
                await new Promise(r => setTimeout(r, this.minInterval - elapsed));
            }

            if (this.queue.length === 0) break;

            const { fn, resolve, reject } = this.queue.shift();
            this.running++;
            this.lastRequestTime = Date.now();

            fn()
                .then(resolve)
                .catch(reject)
                .finally(() => {
                    this.running--;
                });
        }

        this._processing = false;
    }

    get pending() {
        return this.queue.length + this.running;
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
            throw new Error('No valid TMDB API keys found');
        }

        this.totalRequests = 0;
        this.totalErrors = 0;
        this.totalSuccess = 0;

        console.log(`\n🔑 TMDB Key Manager initialized with ${this.keys.length} key(s):`);
        this.keys.forEach((k) => {
            const masked = k.key.length > 8
                ? k.key.substring(0, 4) + '****' + k.key.substring(k.key.length - 4)
                : '****';
            console.log(`   [${k.index + 1}] ${masked} (${k.key.length} chars)`);
        });
        console.log('');
    }

    getNextKey() {
        const now = Date.now();
        const activeKeys = this.keys.filter(k => !k.isDisabled);

        if (activeKeys.length === 0) {
            throw new Error('All TMDB API keys are disabled.');
        }

        const availableNow = activeKeys.filter(k => k.rateLimitedUntil <= now);

        let chosen;
        if (availableNow.length > 0) {
            chosen = availableNow.reduce((best, k) =>
                k.lastUsed < best.lastUsed ? k : best
            );
        } else {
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
        keyInfo.lastError = 'Rate limited (429)';
        this.totalErrors++;
        console.warn(`🚫 Key [${keyInfo.index + 1}] rate-limited for ${cooldownMs / 1000}s`);
    }

    reportPermanentError(keyInfo, reason) {
        keyInfo.isDisabled = true;
        keyInfo.errorCount++;
        keyInfo.lastError = reason;
        this.totalErrors++;
        console.error(`❌ Key [${keyInfo.index + 1}] DISABLED: ${reason}`);
        const remaining = this.keys.filter(k => !k.isDisabled).length;
        console.warn(`   ⚠️ ${remaining}/${this.keys.length} keys remaining`);
        if (remaining === 0) console.error('🔴 CRITICAL: ALL KEYS DISABLED');
    }

    reportTransientError(keyInfo) {
        keyInfo.errorCount++;
        keyInfo.consecutiveErrors++;
        this.totalErrors++;
        keyInfo.rateLimitedUntil = Date.now() + 1000;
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
        console.log(`   Total: ${stats.totalKeys} | Active: ${stats.activeKeys} | ` +
            `Rate-limited: ${stats.rateLimitedKeys} | Disabled: ${stats.disabledKeys}`);
        console.log(`   Requests: ${stats.totalRequests} | Success: ${stats.totalSuccess} | Errors: ${stats.totalErrors}`);
        stats.keys.forEach(k => {
            const status = !k.active
                ? '🔴 DISABLED'
                : k.rateLimited
                    ? `🟡 RATELIMIT (${(k.rateLimitedFor / 1000).toFixed(1)}s)`
                    : '🟢 ACTIVE';
            console.log(`   [${k.index}] ${status} | Req: ${k.requests} | OK: ${k.success} | Err: ${k.errors}`);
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
        this.maxRetries = 4;

        // Single queue — serializes all requests at 300ms intervals
        this.queue = new RequestQueue({
            concurrency: 1,
            minInterval: 300
        });

        this._prematureCloseCount = 0;
        this._successCount = 0;
        this._connectionOk = null; // null=untested, true=ok, false=blocked
    }

    // ─────────────────────────────────────────────────────
    // PUBLIC: Test connectivity before processing thousands
    // ─────────────────────────────────────────────────────
    async testConnectivity() {
        console.log('🔌 Testing TMDB connectivity...');

        let keyInfo;
        try {
            ({ keyInfo } = this.keyManager.getNextKey());
        } catch (err) {
            console.error('   ❌ No API keys available');
            this._connectionOk = false;
            return false;
        }

        const url = `${this.baseUrl}/configuration?api_key=${keyInfo.key}`;

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 10000);

            const response = await fetch(url, {
                signal: controller.signal,
                agent: (parsedURL) =>
                    parsedURL.protocol === 'https:' ? httpsAgent : httpAgent,
                headers: {
                    'Accept': 'application/json',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Connection': 'keep-alive'
                }
            });

            clearTimeout(timeoutId);

            if (response.ok) {
                this.keyManager.reportSuccess(keyInfo);
                this._connectionOk = true;
                console.log('   ✅ TMDB reachable — metadata fetch enabled');
                return true;
            }

            if (response.status === 401) {
                // Reachable but key issue — still mark as ok
                this._connectionOk = true;
                console.warn(`   ⚠️ TMDB reachable but key [${keyInfo.index + 1}] rejected (401)`);
                return true;
            }

            if (response.status === 429) {
                this.keyManager.reportRateLimit(keyInfo, 10);
                this._connectionOk = true;
                console.warn('   ⚠️ TMDB reachable but rate-limited — will proceed carefully');
                return true;
            }

            console.warn(`   ⚠️ TMDB returned HTTP ${response.status}`);
            this._connectionOk = false;
            return false;

        } catch (err) {
            this._connectionOk = false;

            if (err.name === 'AbortError') {
                console.error('   ❌ TMDB connectivity test timed out (10s)');
            } else if (err.message && err.message.includes('Premature close')) {
                console.error('   ❌ TMDB connectivity test: premature close (IP may be blocked)');
            } else {
                console.error(`   ❌ TMDB connectivity test failed: ${err.message}`);
            }

            console.error('   ℹ️  Content will load without TMDB metadata');
            console.error('   ℹ️  Fix: use a hosting provider with unrestricted TMDB access');
            return false;
        }
    }

    // ─────────────────────────────────────────────────────
    // PUBLIC: Queue-wrapped fetch
    // ─────────────────────────────────────────────────────
    async tmdbFetch(path) {
        if (this._connectionOk === false) return null;
        return this.queue.add(() => this._doFetch(path, 0));
    }

    // ─────────────────────────────────────────────────────
    // INTERNAL: Actual fetch with retry
    // ─────────────────────────────────────────────────────
    async _doFetch(path, retryCount) {
        if (retryCount >= this.maxRetries) {
            if (this._prematureCloseCount < 5) {
                console.error(`❌ Max retries exceeded: ${path}`);
            } else if (this._prematureCloseCount === 5) {
                console.error('❌ Suppressing further retry errors (too many failures)');
            }
            return null;
        }

        let keyInfo, waitNeeded;
        try {
            ({ keyInfo, waitNeeded } = this.keyManager.getNextKey());
        } catch (err) {
            console.error(`❌ No API key available: ${err.message}`);
            return null;
        }

        if (waitNeeded > 0) {
            console.warn(`⏳ Waiting ${waitNeeded}ms for key cooldown...`);
            await new Promise(r => setTimeout(r, waitNeeded));
        }

        const separator = path.includes('?') ? '&' : '?';
        const url = `${this.baseUrl}${path}${separator}api_key=${keyInfo.key}`;

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 12000);

            const response = await fetch(url, {
                signal: controller.signal,
                agent: (parsedURL) =>
                    parsedURL.protocol === 'https:' ? httpsAgent : httpAgent,
                headers: {
                    'Accept': 'application/json',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Connection': 'keep-alive'
                }
            });

            clearTimeout(timeoutId);

            if (response.status === 429) {
                const retryAfter = parseInt(response.headers.get('retry-after')) || 10;
                this.keyManager.reportRateLimit(keyInfo, retryAfter);
                await new Promise(r => setTimeout(r, retryAfter * 1000));
                return this._doFetch(path, retryCount + 1);
            }

            if (response.status === 401 || response.status === 403) {
                this.keyManager.reportPermanentError(keyInfo, `HTTP ${response.status}`);
                return this._doFetch(path, retryCount + 1);
            }

            if (response.status >= 500) {
                this.keyManager.reportTransientError(keyInfo);
                await new Promise(r => setTimeout(r, 1000 * (retryCount + 1)));
                return this._doFetch(path, retryCount + 1);
            }

            if (response.status === 404) {
                this.keyManager.reportSuccess(keyInfo);
                return null;
            }

            if (!response.ok) {
                this.keyManager.reportTransientError(keyInfo);
                return null;
            }

            const data = await response.json();
            this.keyManager.reportSuccess(keyInfo);
            this._successCount++;
            return data;

        } catch (err) {
            if (err.name === 'AbortError') {
                this.keyManager.reportTransientError(keyInfo);
                await new Promise(r => setTimeout(r, 1000 * (retryCount + 1)));
                return this._doFetch(path, retryCount + 1);
            }

            if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(err.code)) {
                this.keyManager.reportTransientError(keyInfo);
                await new Promise(r => setTimeout(r, 1500 * (retryCount + 1)));
                return this._doFetch(path, retryCount + 1);
            }

            if (err.message && err.message.includes('Premature close')) {
                this._prematureCloseCount++;

                // After 5 premature closes with zero successes → mark blocked
                if (this._prematureCloseCount >= 5 && this._successCount === 0) {
                    console.error('\n❌ TMDB is blocking this server (all requests rejected)');
                    console.error('   Switching to no-metadata mode\n');
                    this._connectionOk = false;
                    return null;
                }

                // Don't penalize key — network issue, not key issue
                await new Promise(r => setTimeout(r, 500 * (retryCount + 1)));
                return this._doFetch(path, retryCount + 1);
            }

            this.keyManager.reportTransientError(keyInfo);
            if (retryCount < this.maxRetries - 1) {
                await new Promise(r => setTimeout(r, 1000));
                return this._doFetch(path, retryCount + 1);
            }
            return null;
        }
    }

    // ─────────────────────────────────────────────────────
    // PUBLIC: Search movie
    // ─────────────────────────────────────────────────────
    async searchMovie(title, year) {
        const cacheKey = `movie:${title.toLowerCase()}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);
        if (this._connectionOk === false) { this.cache.set(cacheKey, null); return null; }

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

    // ─────────────────────────────────────────────────────
    // PUBLIC: Search series
    // ─────────────────────────────────────────────────────
    async searchSeries(title, year) {
        const cacheKey = `series:${title.toLowerCase()}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);
        if (this._connectionOk === false) { this.cache.set(cacheKey, null); return null; }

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

    // ─────────────────────────────────────────────────────
    // PUBLIC: Get IMDB ID
    // ─────────────────────────────────────────────────────
    async getIMDBId(tmdbId, type) {
        const cacheKey = `imdb:${type}:${tmdbId}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);
        if (this._connectionOk === false) { this.cache.set(cacheKey, null); return null; }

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

    // ─────────────────────────────────────────────────────
    // PUBLIC: Stats
    // ─────────────────────────────────────────────────────
    getKeyStats() {
        return {
            ...this.keyManager.getStats(),
            queuePending: this.queue.pending,
            prematureCloses: this._prematureCloseCount,
            successCount: this._successCount,
            connectionOk: this._connectionOk
        };
    }

    printKeyStats() {
        this.keyManager.printStats();
        console.log(`   Queue pending: ${this.queue.pending}`);
        console.log(`   Premature closes: ${this._prematureCloseCount}`);
        console.log(`   Successful responses: ${this._successCount}`);
        console.log(`   Connection: ${
            this._connectionOk === null ? '⚪ untested' :
            this._connectionOk ? '✅ OK' : '❌ BLOCKED'
        }`);
    }
}

module.exports = TMDBMatcher;