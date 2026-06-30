module.exports = {
  PORT: process.env.PORT || 7000,
  NODE_ENV: process.env.NODE_ENV || 'development',
  HOST: process.env.HOST || '0.0.0.0',
  TMDB_API_KEY: process.env.TMDB_API_KEY || '',
  TMDB_BASE: 'https://api.themoviedb.org/3',
  CINEMETA_BASE: 'https://v3-cinemeta.strem.io',
  CACHE_TTL_MS: Number(process.env.CACHE_TTL_MS || 1000 * 60 * 30),
  REQUEST_TIMEOUT_MS: Number(process.env.REQUEST_TIMEOUT_MS || 20000),
  MAX_STREAMS_PER_PROVIDER: Number(process.env.MAX_STREAMS_PER_PROVIDER || 8),
  CATALOG_PAGE_SIZE: Number(process.env.CATALOG_PAGE_SIZE || 25),
  DEFAULT_PROVIDER_IDS: ['moviebox', 'mallumv', 'dvdplay', 'cinemacity', 'castle', 'allmovieland'],
  TAMIL_PROVIDER_IDS: ['moviebox', 'mallumv', 'dvdplay', 'cinemacity', 'castle', 'allmovieland'],
  USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
};
