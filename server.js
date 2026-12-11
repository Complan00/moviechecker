const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const KEY = process.env.TMDB_API_KEY;
const UA = 'Showwatch/1.0 (self-hosted; set your contact in server.js)';

// ---- tiny in-memory cache (keeps you inside Nominatim/Overpass/TMDB limits)
const cache = new Map();
async function cached(key, ttlSec, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.v;
  const v = await fn();
  cache.set(key, { v, exp: Date.now() + ttlSec * 1000 });
  if (cache.size > 3000) cache.delete(cache.keys().next().value);
  return v;
}
async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error(`Upstream ${r.status} from ${new URL(url).host}`);
  return r.json();
}
const wrap = fn => async (req, res) => {
  try { res.json(await fn(req)); }
  catch (e) { res.status(e.status || 502).json({ error: e.message }); }
};
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

// ---- TMDB (movies, genres, release dates)
function tmdb(p, params = {}) {
  if (!KEY) throw bad('TMDB_API_KEY is not set on the server', 503);
  const u = new URL('https://api.themoviedb.org/3' + p);
  const headers = {};
  if (KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + KEY; // v4 token
  else u.searchParams.set('api_key', KEY);                            // v3 key
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  return getJSON(u, { headers });
}

// ---- Places: search any city/address worldwide (OpenStreetMap Nominatim)
app.get('/api/geocode', wrap(async req => {
  const q = String(req.query.q || '').trim();
  if (!q) return [];
  return cached('g:' + q.toLowerCase(), 86400, async () => {
    const d = await getJSON(
      'https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=5&q=' + encodeURIComponent(q),
      { headers: { 'User-Agent': UA } });
    return d.map(x => ({
      name: x.display_name, lat: +x.lat, lon: +x.lon,
      country: ((x.address && x.address.country_code) || '').toUpperCase()
    }));
  });
}));

async function countryOf(lat, lon) {
  return cached(`c:${lat.toFixed(1)},${lon.toFixed(1)}`, 86400, async () => {
    const d = await getJSON(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=3&lat=${lat}&lon=${lon}`,
      { headers: { 'User-Agent': UA } });
    return ((d.address && d.address.country_code) || '').toUpperCase();
  });
}

const km = (a, b, c, d) => {
  const R = 6371, t = x => x * Math.PI / 180;
  const h = Math.sin(t(c - a) / 2) ** 2 + Math.cos(t(a)) * Math.cos(t(c)) * Math.sin(t(d - b) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

// ---- Theatres near a point: every cinema mapped in OpenStreetMap
app.get('/api/theatres', wrap(async req => {
  const lat = +req.query.lat, lon = +req.query.lon;
  const radius = Math.min(Math.max(+req.query.radius || 10000, 1000), 50000);
  if (!isFinite(lat) || !isFinite(lon)) throw bad('lat and lon are required');
  const key = `t:${lat.toFixed(3)},${lon.toFixed(3)},${radius}`;
  return cached(key, 3600, async () => {
    const q = `[out:json][timeout:25];nwr["amenity"="cinema"](around:${radius},${lat},${lon});out center tags 200;`;
    const [d, country] = await Promise.all([
      getJSON('https://overpass-api.de/api/interpreter', {
        method: 'POST',
        headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(q)
      }),
      req.query.country ? String(req.query.country).toUpperCase() : countryOf(lat, lon)
    ]);
    const theatres = d.elements.map(e => {
      const t = e.tags || {};
      const la = e.lat ?? e.center?.lat, lo = e.lon ?? e.center?.lon;
      const addr = [[t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' '), t['addr:city']]
        .filter(Boolean).join(', ');
      return {
        id: e.type[0] + e.id, name: t.name || t.brand || 'Cinema (unnamed)',
        lat: la, lon: lo, addr, website: t.website || t['contact:website'] || '',
        screens: t.screens || '', country, dist: km(lat, lon, la, lo)
      };
    }).filter(t => isFinite(t.lat)).sort((a, b) => a.dist - b.dist);
    return { country, theatres };
  });
}));

// ---- Movies
app.get('/api/genres', wrap(() =>
  cached('genres', 86400, async () => (await tmdb('/genre/movie/list')).genres)));

app.get('/api/movies', wrap(async req => {
  const { mode = 'now', genre = '', q = '', region = 'US' } = req.query;
  const page = Math.max(+req.query.page || 1, 1);
  return cached(['m', mode, genre, q, region, page].join('|'), 1800, async () => {
    const day = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const base = { region, with_genres: genre, with_release_type: '2|3', sort_by: 'popularity.desc', page };
    let d;
    if (q) d = await tmdb('/search/movie', { query: q, region, page });
    else if (mode === 'soon')
      d = await tmdb('/discover/movie', { ...base, 'release_date.gte': day(1), 'release_date.lte': day(150) });
    else
      d = await tmdb('/discover/movie', { ...base, 'release_date.gte': day(-45), 'release_date.lte': day(0) });
    return {
      page: d.page, total: d.total_pages,
      results: d.results.map(m => ({
        id: m.id, title: m.title, date: m.release_date, poster: m.poster_path,
        genres: m.genre_ids, rating: m.vote_average
      }))
    };
  });
}));

// ---- Availability check.
// Default rule: a movie counts as "available" once its theatrical release date
// has arrived in the theatre's country (TMDB data).
// To use real per-theatre showtimes/ticketing, replace the body of this
// function with a call to your showtimes provider.
app.get('/api/availability', wrap(async req => {
  const id = +req.query.movie, country = String(req.query.country || '').toUpperCase();
  if (!id || !country) throw bad('movie and country are required');
  return cached(`a:${id}:${country}`, 600, async () => {
    const d = await tmdb(`/movie/${id}/release_dates`);
    const c = d.results.find(x => x.iso_3166_1 === country);
    const dates = c ? c.release_dates.filter(x => x.type === 2 || x.type === 3).map(x => x.release_date).sort() : [];
    const first = dates[0] || null;
    return { available: !!first && new Date(first) <= new Date(), date: first, known: !!first };
  });
}));

app.get('/healthz', (_, res) => res.send('ok'));
app.use(express.static(path.join(__dirname, 'public')));
app.listen(PORT, () => console.log('Showwatch on :' + PORT));
