const fetch = require('node-fetch');

class TMDBMatcher {
    constructor(apiKey) {
        this.apiKey = apiKey;
        this.baseUrl = 'https://api.themoviedb.org/3';
        this.imageBase = 'https://image.tmdb.org/t/p';
        this.cache = new Map();
        this.rateLimitDelay = 250; // ms between requests
        this.lastRequest = 0;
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
     * Try to extract TMDB ID from the logo URL
     * e.g., https://image.tmdb.org/t/p/w600_and_h900_bestv2/xxx.jpg
     */
    extractTMDBIdFromLogo(logoUrl) {
        // Logo URLs don't directly contain TMDB IDs, but we can use them for poster matching
        return null;
    }

    /**
     * Search TMDB for a movie
     */
    async searchMovie(title, year) {
        const cacheKey = `movie:${title}:${year || ''}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        await this.throttle();

        try {
            let url = `${this.baseUrl}/search/movie?api_key=${this.apiKey}&query=${encodeURIComponent(title)}`;
            if (year) url += `&year=${year}`;

            const response = await fetch(url);
            if (!response.ok) return null;

            const data = await response.json();

            if (data.results && data.results.length > 0) {
                // Try exact year match first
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

                // Get IMDB ID
                const imdbId = await this.getIMDBId(match.id, 'movie');
                result.imdbId = imdbId;

                this.cache.set(cacheKey, result);
                return result;
            }
        } catch (err) {
            console.error(`TMDB search error for "${title}":`, err.message);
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

        await this.throttle();

        try {
            let url = `${this.baseUrl}/search/tv?api_key=${this.apiKey}&query=${encodeURIComponent(title)}`;
            if (year) url += `&first_air_date_year=${year}`;

            const response = await fetch(url);
            if (!response.ok) return null;

            const data = await response.json();

            if (data.results && data.results.length > 0) {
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
            console.error(`TMDB search error for "${title}":`, err.message);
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

        await this.throttle();

        try {
            const mediaType = type === 'series' ? 'tv' : type;
            const url = `${this.baseUrl}/${mediaType}/${tmdbId}/external_ids?api_key=${this.apiKey}`;
            const response = await fetch(url);
            if (!response.ok) return null;

            const data = await response.json();
            const imdbId = data.imdb_id || null;
            this.cache.set(cacheKey, imdbId);
            return imdbId;
        } catch (err) {
            console.error(`Error getting IMDB ID for TMDB ${tmdbId}:`, err.message);
            return null;
        }
    }

    /**
     * Get TV series details including seasons/episodes
     */
    async getSeriesDetails(tmdbId) {
        const cacheKey = `tvdetails:${tmdbId}`;
        if (this.cache.has(cacheKey)) return this.cache.get(cacheKey);

        await this.throttle();

        try {
            const url = `${this.baseUrl}/tv/${tmdbId}?api_key=${this.apiKey}`;
            const response = await fetch(url);
            if (!response.ok) return null;

            const data = await response.json();
            this.cache.set(cacheKey, data);
            return data;
        } catch (err) {
            console.error(`Error getting series details for ${tmdbId}:`, err.message);
            return null;
        }
    }
}

module.exports = TMDBMatcher;