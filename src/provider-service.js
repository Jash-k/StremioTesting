const { http } = require('./http');
const { MAX_STREAMS_PER_PROVIDER, TAMIL_PROVIDER_IDS, USER_AGENT } = require('./config');
const providersIndex = require('./providers-index');
const { parseQuality, detectLanguage, uniqueBy, titleSimilarity } = require('./utils');
const { error } = require('./logger');
const cheerio = require('cheerio-without-node-native');
const crypto = require('crypto-js');

const MOVIEBOX_API = 'https://api3.aoneroom.com';
const TMDB_KEY_FALLBACK = '1865f43a0549ca50d341dd9ab8b29f49';
const MALLUMV_BASE = 'https://mallumv.gay';
const DVDPLAY_BASE = 'https://dvdplay.cv';

const KEY_B64_DEFAULT = 'NzZpUmwwN3MweFNOOWpxbUVXQXQ3OUVCSlp1bElRSXNWNjRGWnIyTw==';
const KEY_B64_ALT = 'WHFuMm5uTzQxL0w5Mm8xaXVYaFNMSFRiWHZZNFo1Wlo2Mm04bVNMQQ==';
const SECRET_KEY_DEFAULT = crypto.enc.Base64.parse(
  crypto.enc.Base64.parse(KEY_B64_DEFAULT).toString(crypto.enc.Utf8)
);
const SECRET_KEY_ALT = crypto.enc.Base64.parse(
  crypto.enc.Base64.parse(KEY_B64_ALT).toString(crypto.enc.Utf8)
);

let deviceId = '';
let selectedBrand = 'Samsung';
let selectedModel = 'SM-S918B';

function ensureSession() {
  if (deviceId) return;
  const chars = '0123456789abcdef';
  for (let i = 0; i < 32; i++) deviceId += chars[Math.floor(Math.random() * 16)];
}

function md5(input) {
  return crypto.MD5(input).toString(crypto.enc.Hex);
}

function hmacMd5(key, data) {
  return crypto.HmacMD5(data, key).toString(crypto.enc.Base64);
}

function generateXClientToken(timestamp) {
  const ts = String(timestamp || Date.now());
  const reversed = ts.split('').reverse().join('');
  return `${ts},${md5(reversed)}`;
}

function buildCanonicalString(method, accept, contentType, url, body, timestamp) {
  const urlObj = new URL(url);
  const params = Array.from(urlObj.searchParams.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const query = params.map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalUrl = query ? `${urlObj.pathname}?${query}` : urlObj.pathname;
  let bodyHash = '';
  let bodyLength = '';
  if (body) {
    const bodyWords = crypto.enc.Utf8.parse(body);
    bodyHash = md5(bodyWords);
    bodyLength = String(bodyWords.sigBytes);
  }
  return `${method.toUpperCase()}\n${accept || ''}\n${contentType || ''}\n${bodyLength}\n${timestamp}\n${bodyHash}\n${canonicalUrl}`;
}

function generateXTrSignature(method, accept, contentType, url, body, useAltKey = false, customTimestamp = null) {
  const timestamp = customTimestamp || Date.now();
  const canonical = buildCanonicalString(method, accept, contentType, url, body, timestamp);
  const secret = useAltKey ? SECRET_KEY_ALT : SECRET_KEY_DEFAULT;
  return `${timestamp}|2|${hmacMd5(secret, canonical)}`;
}

async function movieBoxRequest(method, url, body = null, customHeaders = {}) {
  ensureSession();
  const timestamp = Date.now();
  const accept = customHeaders.Accept || 'application/json';
  const contentType = customHeaders['Content-Type'] || (body ? 'application/json; charset=utf-8' : 'application/json');
  const headers = {
    Accept: accept,
    'Content-Type': contentType,
    'x-client-token': generateXClientToken(timestamp),
    'x-tr-signature': generateXTrSignature(method, accept, contentType, url, body, false, timestamp),
    'User-Agent': 'com.community.mbox.in/50020042 (Linux; U; Android 16; en_IN; MovieBox; Build/BP22.250325.006; Cronet/133.0.6876.3)',
    'x-client-info': JSON.stringify({
      package_name: 'com.community.mbox.in',
      version_name: '3.0.03.0529.03',
      version_code: 50020042,
      os: 'android',
      os_version: '16',
      device_id: deviceId,
      install_store: 'ps',
      gaid: 'd7578036d13336cc',
      brand: selectedBrand.toLowerCase(),
      model: selectedModel,
      system_language: 'en',
      net: 'NETWORK_WIFI',
      region: 'IN',
      timezone: 'Asia/Calcutta',
      sp_code: ''
    }),
    'x-client-status': '0',
    ...customHeaders
  };

  try {
    const res = await http.request({ url, method, headers, data: body || undefined, validateStatus: () => true });
    if (res.status < 200 || res.status >= 300) return null;
    return { data: res.data, headers: res.headers };
  } catch {
    return null;
  }
}

async function fetchTmdbDetails(tmdbId, mediaType) {
  try {
    const { data } = await http.get(`https://api.themoviedb.org/3/${mediaType}/${tmdbId}`, {
      params: { api_key: TMDB_KEY_FALLBACK, append_to_response: 'external_ids' }
    });
    return {
      title: mediaType === 'movie' ? (data.title || data.original_title) : (data.name || data.original_name),
      year: (data.release_date || data.first_air_date || '').slice(0, 4),
      originalTitle: data.original_title || data.original_name
    };
  } catch {
    return null;
  }
}

function normalizeTitle(s) {
  return String(s || '')
    .replace(/\[.*?\]/g, ' ')
    .replace(/\(.*?\)/g, ' ')
    .replace(/\b(dub|dubbed|hd|4k|hindi|tamil|telugu|dual audio)\b/gi, ' ')
    .toLowerCase()
    .replace(/:/g, ' ')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findBestMatch(subjects, title, year, mediaType) {
  const norm = normalizeTitle(title);
  const targetType = mediaType === 'movie' ? 1 : 2;
  let best = null;
  let bestScore = 0;
  for (const s of subjects || []) {
    if (s.subjectType !== targetType) continue;
    const st = normalizeTitle(s.title);
    const sy = s.year || (s.releaseDate ? String(s.releaseDate).slice(0, 4) : null);
    let score = 0;
    if (st === norm) score += 50;
    else if (st.includes(norm) || norm.includes(st)) score += 15;
    if (year && sy && String(year) === String(sy)) score += 35;
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return bestScore >= 40 ? best : null;
}

function getFormatType(url) {
  const u = String(url || '').toLowerCase();
  if (u.includes('.mpd')) return 'DASH';
  if (u.includes('.m3u8')) return 'HLS';
  if (u.includes('.mp4')) return 'MP4';
  if (u.includes('.mkv')) return 'MKV';
  return 'VIDEO';
}

async function searchMovieBox(query) {
  const response = await movieBoxRequest('POST', `${MOVIEBOX_API}/wefeed-mobile-bff/subject-api/search/v2`, JSON.stringify({ page: 1, perPage: 20, keyword: query }));
  if (!response?.data?.data?.results) return [];
  return response.data.data.results.flatMap((group) => group.subjects || []);
}

async function fetchSubtitles(subjectId, streamId, authHeaders, langLabel) {
  const subtitles = [];
  for (const endpoint of [
    `${MOVIEBOX_API}/wefeed-mobile-bff/subject-api/get-stream-captions?subjectId=${subjectId}&streamId=${streamId}`,
    `${MOVIEBOX_API}/wefeed-mobile-bff/subject-api/get-ext-captions?subjectId=${subjectId}&resourceId=${streamId}&episode=0`
  ]) {
    const res = await movieBoxRequest('GET', endpoint, null, authHeaders);
    const caps = res?.data?.data?.extCaptions || [];
    for (const cap of caps) {
      if (cap?.url) {
        subtitles.push({
          url: cap.url,
          lang: cap.language || cap.lanName || cap.lan || 'en',
          label: `${cap.lanName || cap.language || 'Subtitle'} (${langLabel})`
        });
      }
    }
  }
  return subtitles;
}

async function getMovieBoxStreams(type, tmdbId, season = 1, episode = 1) {
  const mediaType = type === 'series' ? 'tv' : 'movie';
  const details = await fetchTmdbDetails(tmdbId, mediaType);
  if (!details) return [];
  let subjects = await searchMovieBox(details.title);
  let best = findBestMatch(subjects, details.title, details.year, mediaType);
  if (!best && details.originalTitle && details.originalTitle !== details.title) {
    subjects = await searchMovieBox(details.originalTitle);
    best = findBestMatch(subjects, details.originalTitle, details.year, mediaType);
  }
  if (!best) return [];

  const detailRes = await movieBoxRequest('GET', `${MOVIEBOX_API}/wefeed-mobile-bff/subject-api/get?subjectId=${best.subjectId}`);
  if (!detailRes?.data?.data) return [];
  const xUserHeader = detailRes.headers?.['x-user'];
  let token = null;
  try { token = xUserHeader ? JSON.parse(xUserHeader).token : null; } catch {}
  const authHeaders = token ? { Authorization: `Bearer ${token}` } : {};

  const subjectIds = [];
  let originalLang = 'Original';
  for (const dub of detailRes.data.data.dubs || []) {
    if (dub.subjectId === best.subjectId) originalLang = dub.lanName || 'Original';
    else subjectIds.push({ id: dub.subjectId, lang: dub.lanName || 'Unknown' });
  }
  subjectIds.unshift({ id: best.subjectId, lang: originalLang });

  const streams = [];
  for (const item of subjectIds) {
    const playRes = await movieBoxRequest('GET', `${MOVIEBOX_API}/wefeed-mobile-bff/subject-api/play-info?subjectId=${item.id}&se=${mediaType === 'tv' ? season : 0}&ep=${mediaType === 'tv' ? episode : 0}`, null, authHeaders);
    const list = playRes?.data?.data?.streams || [];
    for (const stream of list) {
      if (!stream?.url) continue;
      const quality = parseQuality(stream.resolutions || stream.quality || '') || 'Auto';
      const streamId = stream.id || `${item.id}|${season}|${episode}`;
      const subtitles = await fetchSubtitles(item.id, streamId, authHeaders, item.lang);
      streams.push({
        name: 'MovieBox',
        title: `${details.title}${mediaType === 'tv' ? ` S${season}E${episode}` : ''} (${item.lang}) - ${quality} [${getFormatType(stream.url)}]`,
        url: stream.url,
        quality,
        headers: {
          Referer: MOVIEBOX_API,
          'User-Agent': 'com.community.mbox.in/50020042 (Linux; U; Android 16; en_IN; MovieBox; Build/BP22.250325.006; Cronet/133.0.6876.3)',
          ...(stream.signCookie ? { Cookie: stream.signCookie } : {})
        },
        subtitles,
        provider: 'moviebox'
      });
    }
  }
  return streams;
}

async function fetchHtml(url, options = {}) {
  const res = await http.get(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      ...options.headers
    },
    maxRedirects: options.maxRedirects ?? 5,
    validateStatus: () => true
  });
  if (res.status < 200 || res.status >= 400) throw new Error(`HTTP ${res.status}`);
  return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
}

function absolute(base, href) {
  try { return new URL(href, base).href; } catch { return href; }
}

function extractSize(text) {
  const match = String(text || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
  return match ? `${match[1]} ${match[2].toUpperCase()}` : null;
}

async function resolveHubCloudUrl(url) {
  if (!url) return url;
  if (url.includes('360news4u.net/dl.php?link=')) {
    const m = url.match(/link=([^&\s]+)/);
    return m ? decodeURIComponent(m[1]) : url;
  }
  if (url.includes('gamerxyt.com/dl.php?link=')) {
    const m = url.match(/link=([^&\s]+)/);
    return m ? decodeURIComponent(m[1]) : url;
  }
  if (url.includes('video-downloads.googleusercontent.com') || url.includes('r2.cloudflarestorage.com')) return url;
  try {
    const res = await http.get(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      maxRedirects: 0,
      validateStatus: () => true
    });
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      return resolveHubCloudUrl(absolute(url, res.headers.location));
    }
    const body = typeof res.data === 'string' ? res.data : '';
    const m = body.match(/(https?:\/\/[^"'\s]+(?:r2\.cloudflarestorage\.com|video-downloads\.googleusercontent\.com)[^"'\s]*)/i)
      || body.match(/href=["']([^"']+)["'][^>]*>[^<]*Download Here/i)
      || body.match(/(?:window\.location|location\.href|location\.replace)\s*[=:]\s*["']([^"']+)["']/i)
      || body.match(/http-equiv=["']refresh["'][^>]*content=["'][^"']*url=([^"';]+)/i);
    if (m?.[1]) return resolveHubCloudUrl(absolute(url, m[1]));
    return url;
  } catch {
    return url;
  }
}

async function extractLinkCards(pageUrl, providerName, headers = {}) {
  const html = await fetchHtml(pageUrl, { headers });
  const $ = cheerio.load(html);
  const tasks = [];
  $('.card').each((_, card) => {
    const $card = $(card);
    const header = $card.find('div.card-header').text() || '';
    const size = $card.find('i#size').text() || '';
    const quality = parseQuality(header) || '';
    let buttons = $card.find('div.card-body h2 a.btn');
    if (!buttons.length) buttons = $card.find('a.btn, .btn, a[href]');
    buttons.each((__, el) => {
      const text = ($(el).text() || '').trim();
      const href = absolute(pageUrl, $(el).attr('href'));
      if (!href) return;
      if (!/(hubcloud|hubdrive|pixeldrain|buzz|10gbps|workers\.dev|r2\.dev|download|api\/file)/i.test(href) && !text.toLowerCase().includes('download')) return;
      tasks.push((async () => {
        const resolved = /(.fans\/\?id=|\.workers\.dev\/\?id=|360news4u\.net\/dl\.php|gamerxyt\.com\/dl\.php)/i.test(href)
          ? await resolveHubCloudUrl(href)
          : href;
        return {
          name: providerName,
          title: [header.trim(), size.trim()].filter(Boolean).join(' • '),
          url: resolved,
          quality: quality || 'Unknown',
          size: extractSize(size) || size || null,
          headers
        };
      })());
    });
  });
  return (await Promise.all(tasks)).filter(Boolean);
}

async function fromMalluMV(meta) {
  if (meta.type !== 'movie') return [];
  try {
    const searchHtml = await fetchHtml(`${MALLUMV_BASE}/search.php?q=${encodeURIComponent(meta.name)}`);
    if (/No Result Found/i.test(searchHtml)) return [];
    const links = [...searchHtml.matchAll(/href=["'](\/movie\/[^"']+)["']/gi)].map((m) => absolute(MALLUMV_BASE, m[1]));
    const pageUrl = links[0];
    if (!pageUrl) return [];

    const pageHtml = await fetchHtml(pageUrl);
    const confirmMatches = [...pageHtml.matchAll(/href=["'](\/confirm\/\d+\/\d+\/[^"']+\.xhtml)["']/gi)].map((m) => absolute(MALLUMV_BASE, m[1]));
    const streams = [];
    for (const confirmUrl of confirmMatches.slice(0, 6)) {
      const confirmHtml = await fetchHtml(confirmUrl);
      const internal = confirmHtml.match(/href=["'](\/confirm\/\d+\/\d+\/[^"']+)["']/i);
      const internalUrl = internal ? absolute(MALLUMV_BASE, internal[1]) : null;
      if (!internalUrl) continue;
      const cardStreams = await extractLinkCards(internalUrl, 'MalluMV', {
        Referer: MALLUMV_BASE,
        Origin: MALLUMV_BASE,
        'User-Agent': USER_AGENT
      }).catch(() => []);
      streams.push(...cardStreams);
    }
    return streams.map((x) => ({
      name: x.name,
      title: x.title,
      url: x.url,
      behaviorHints: x.headers ? { notWebReady: false, proxyHeaders: x.headers } : undefined
    }));
  } catch (e) {
    error('MalluMV failed', e.message);
    return [];
  }
}

async function fromDVDPlay(meta) {
  try {
    const query = meta.name.trim().replace(/\s+/g, '+');
    const searchHtml = await fetchHtml(`${DVDPLAY_BASE}/search.php?q=${query}`);
    const links = [...searchHtml.matchAll(/href=["']([^"']+page-\d+-[^"']+)["']/gi)].map((m) => absolute(DVDPLAY_BASE, m[1]));
    const pageUrl = links[0];
    if (!pageUrl) return [];
    const pageHtml = await fetchHtml(pageUrl);
    const downloadPages = [...pageHtml.matchAll(/href=["']([^"']+page-\d+-[^"']+)["']/gi)].map((m) => absolute(pageUrl, m[1]));
    const streams = [];
    for (const dl of downloadPages.slice(0, 4)) {
      const dlHtml = await fetchHtml(dl);
      const hubUrls = [...dlHtml.matchAll(/(https?:\/\/hubcloud\.[^"'\s]+)/gi)].map((m) => m[1]);
      for (const hub of hubUrls.slice(0, 4)) {
        const cardStreams = await extractLinkCards(hub, 'DVDPlay', { Referer: DVDPLAY_BASE, 'User-Agent': USER_AGENT }).catch(() => []);
        streams.push(...cardStreams);
      }
    }
    return streams.map((x) => ({
      name: x.name,
      title: x.title,
      url: x.url,
      behaviorHints: x.headers ? { notWebReady: false, proxyHeaders: x.headers } : undefined
    }));
  } catch (e) {
    error('DVDPlay failed', e.message);
    return [];
  }
}

async function getStreamsForProvider(providerId, meta, season, episode) {
  const provider = providersIndex[providerId];
  if (!provider || !provider.supportedTypes.includes(meta.type)) return [];
  const tmdbId = meta.id.split(':')[1];
  if (providerId === 'moviebox') return getMovieBoxStreams(meta.type, tmdbId, season, episode).then((list) => list.map((item) => ({
    name: item.name,
    title: item.title,
    url: item.url,
    subtitles: item.subtitles,
    behaviorHints: item.headers ? { notWebReady: false, proxyHeaders: item.headers } : undefined
  })));
  if (providerId === 'mallumv') return fromMalluMV(meta);
  if (providerId === 'dvdplay') return fromDVDPlay(meta);
  return [];
}

async function getTamilStreams(meta, season, episode) {
  const settled = await Promise.allSettled(TAMIL_PROVIDER_IDS.map((id) => getStreamsForProvider(id, meta, season, episode)));
  const merged = [];
  for (const row of settled) {
    if (row.status === 'fulfilled') merged.push(...row.value.slice(0, MAX_STREAMS_PER_PROVIDER));
  }
  const filtered = merged.filter((stream) => {
    const label = `${stream.name} ${stream.title}`;
    return detectLanguage(label) === 'Tamil' || /ta\b|tamil/i.test(label) || meta.originalLanguage === 'ta';
  });
  return uniqueBy((filtered.length ? filtered : merged), (s) => `${s.name}|${s.url}`);
}

function isProbablyMatch(providerTitle, metaTitle) {
  return titleSimilarity(providerTitle, metaTitle) >= 0.5;
}

module.exports = { getTamilStreams, getStreamsForProvider, isProbablyMatch };
