const { http } = require('./http');
const { TMDB_API_KEY, TMDB_BASE, CATALOG_PAGE_SIZE } = require('./config');
const { safeArray } = require('./utils');

function ensureKey() {
  if (!TMDB_API_KEY) {
    throw new Error('TMDB_API_KEY is required');
  }
}

function mapType(type) {
  return type === 'series' ? 'tv' : 'movie';
}

function toStremioId(type, tmdbId) {
  return `${type}:${tmdbId}`;
}

async function tmdbGet(path, params = {}) {
  ensureKey();
  const { data } = await http.get(`${TMDB_BASE}${path}`, {
    params: { api_key: TMDB_API_KEY, language: 'en-US', ...params }
  });
  return data;
}

function toMetaPreview(item, type) {
  const title = item.title || item.name;
  const release = item.release_date || item.first_air_date || '';
  const year = release ? String(release).slice(0, 4) : undefined;
  return {
    id: toStremioId(type, item.id),
    type,
    name: title,
    poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : undefined,
    background: item.backdrop_path ? `https://image.tmdb.org/t/p/original${item.backdrop_path}` : undefined,
    description: item.overview || '',
    releaseInfo: year,
    genres: safeArray(item.genre_ids)
  };
}

async function discover(type, options = {}, skip = 0) {
  const page = Math.floor(skip / CATALOG_PAGE_SIZE) + 1;
  const mediaType = mapType(type);
  const params = {
    page,
    include_adult: false,
    sort_by: options.sortBy || 'popularity.desc',
    with_original_language: options.with_original_language,
    with_genres: options.with_genres,
    watch_region: 'IN'
  };

  let items = [];
  const data = await tmdbGet(`/discover/${mediaType}`, params);
  items.push(...safeArray(data.results));

  if (options.includeAllTamil && items.length < CATALOG_PAGE_SIZE) {
    const second = await tmdbGet(`/discover/${mediaType}`, { ...params, page: page + 1 }).catch(() => ({ results: [] }));
    items.push(...safeArray(second.results));
  }

  const unique = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }

  return unique.map((item) => toMetaPreview(item, type));
}

async function searchMulti(query, type = null) {
  const data = await tmdbGet('/search/multi', { query, include_adult: false, page: 1 });
  return safeArray(data.results)
    .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
    .filter((item) => !type || (type === 'movie' ? item.media_type === 'movie' : item.media_type === 'tv'))
    .map((item) => toMetaPreview(item, item.media_type === 'tv' ? 'series' : 'movie'));
}

async function getDetails(type, tmdbId) {
  const mediaType = mapType(type);
  const data = await tmdbGet(`/${mediaType}/${tmdbId}`, { append_to_response: 'credits,external_ids,content_ratings,videos' });
  return data;
}

async function getSeason(tmdbId, season) {
  return tmdbGet(`/tv/${tmdbId}/season/${season}`);
}

module.exports = { discover, searchMulti, getDetails, getSeason };
