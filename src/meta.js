const { getDetails, getSeason } = require('./tmdb');
const { safeArray } = require('./utils');

function idParts(id) {
  const [type, tmdbId] = String(id).split(':');
  return { type, tmdbId };
}

async function buildMeta(type, id) {
  const { tmdbId } = idParts(id);
  const details = await getDetails(type, tmdbId);

  const meta = {
    id,
    type,
    name: details.title || details.name,
    poster: details.poster_path ? `https://image.tmdb.org/t/p/w500${details.poster_path}` : undefined,
    background: details.backdrop_path ? `https://image.tmdb.org/t/p/original${details.backdrop_path}` : undefined,
    description: details.overview || '',
    releaseInfo: (details.release_date || details.first_air_date || '').slice(0, 4),
    runtime: details.runtime || undefined,
    genres: safeArray(details.genres).map((g) => g.name),
    imdbRating: details.vote_average ? String(Number(details.vote_average).toFixed(1)) : undefined,
    links: details.homepage ? [{ name: 'Homepage', category: 'official', url: details.homepage }] : []
  };

  if (type === 'series' && Number(details.number_of_seasons) > 0) {
    const seasonNumbers = Array.from({ length: details.number_of_seasons }, (_, i) => i + 1);
    const seasonResults = await Promise.all(seasonNumbers.map((s) => getSeason(tmdbId, s).catch(() => null)));
    const videos = [];

    for (const season of seasonResults) {
      if (!season) continue;
      for (const ep of safeArray(season.episodes)) {
        videos.push({
          id: `${id}:${season.season_number}:${ep.episode_number}`,
          title: ep.name,
          season: season.season_number,
          episode: ep.episode_number,
          overview: ep.overview || '',
          released: ep.air_date || undefined,
          thumbnail: ep.still_path ? `https://image.tmdb.org/t/p/w500${ep.still_path}` : undefined
        });
      }
    }

    meta.videos = videos;
  }

  return meta;
}

module.exports = { buildMeta, idParts };
