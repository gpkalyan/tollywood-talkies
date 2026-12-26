'use strict';
// Movie stills from TMDB, used as photo hints. Without TMDB_API_KEY the game simply uses text hints.
const fs = require('fs');
const path = require('path');

const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE) && process.loadEnvFile) process.loadEnvFile(ENV_FILE);

const KEY = (process.env.TMDB_API_KEY || '').trim();
const API = process.env.TMDB_API_BASE || 'https://api.themoviedb.org/3';
const IMG = process.env.TMDB_IMAGE_BASE || 'https://image.tmdb.org/t/p/w780';

const found = new Map(); // movie -> [file paths]
const bytes = new Map(); // file path -> Promise<Buffer>

async function get(route, params) {
  const url = new URL(API + route);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers = {};
  // TMDB gives out two kinds of credential: a short API key and a long "read access token".
  if (KEY.length > 40) headers.Authorization = `Bearer ${KEY}`;
  else url.searchParams.set('api_key', KEY);
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw Object.assign(new Error(`TMDB answered ${res.status}`), { status: res.status });
  return res.json();
}

async function lookup(movie, sameTitle) {
  const { results = [] } = await get('/search/movie', { query: movie.title });
  // Many titles were reused or remade, so language, year and title must all agree.
  const hit = results.find(r => r.original_language === 'te'
    && Math.abs(Number(String(r.release_date).slice(0, 4)) - movie.year) <= 1
    && sameTitle(r.title, movie));
  if (!hit) return [];
  const { backdrops = [] } = await get(`/movie/${hit.id}/images`, { include_image_language: 'null' });
  // No language means no title text on the picture. Lower-ranked stills are less recognisable, so they go first.
  return backdrops.filter(b => !b.iso_639_1).map(b => b.file_path).slice(0, 6).reverse();
}

async function load(movies, sameTitle) {
  if (!KEY) return console.log('  Photo hints: off (no TMDB_API_KEY set, using text hints)\n');
  const queue = [...movies];
  const missing = [];
  let rejected = false;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length && !rejected) {
      const m = queue.shift();
      try {
        const list = await lookup(m, sameTitle);
        if (list.length) found.set(m, list); else missing.push(m.title);
      } catch (err) {
        if (err.status === 401) rejected = true;
        missing.push(m.title);
      }
    }
  }));
  if (rejected) return console.log('  Photo hints: off (TMDB rejected the API key)\n');
  console.log(`  Photo hints: ready for ${found.size} of ${movies.length} movies`);
  if (missing.length) console.log(`  Text hints only: ${missing.join(', ')}`);
}

function fetchPhoto(file) {
  if (!bytes.has(file)) {
    const job = fetch(IMG + file, { signal: AbortSignal.timeout(10000) }).then(async res => {
      if (!res.ok) throw new Error(`Photo answered ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    });
    job.catch(() => bytes.delete(file)); // allow a retry
    bytes.set(file, job);
  }
  return bytes.get(file);
}

module.exports = { load, fetchPhoto, forMovie: m => (found.get(m) || []).slice(0, 2) };
