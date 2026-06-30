function safeArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0B80-\u0BFF\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleSimilarity(a, b) {
  const x = normalizeText(a);
  const y = normalizeText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const xs = new Set(x.split(' '));
  const ys = new Set(y.split(' '));
  const intersection = [...xs].filter((v) => ys.has(v)).length;
  return intersection / Math.max(xs.size, ys.size, 1);
}

function parseQuality(text) {
  const match = String(text || '').match(/(2160|1080|720|480|360)p/i);
  return match ? `${match[1]}p` : '';
}

function detectLanguage(text) {
  const value = String(text || '').toLowerCase();
  if (value.includes('tamil') || value.includes('tam')) return 'Tamil';
  if (value.includes('telugu') || value.includes('tel')) return 'Telugu';
  if (value.includes('malayalam') || value.includes('mal')) return 'Malayalam';
  if (value.includes('hindi') || value.includes('hin')) return 'Hindi';
  if (value.includes('english') || value.includes('eng')) return 'English';
  return '';
}

function uniqueBy(items, keyFn) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

module.exports = { safeArray, normalizeText, titleSimilarity, parseQuality, detectLanguage, uniqueBy };
