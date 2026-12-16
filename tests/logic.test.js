/*
 * Terradle game-logic tests. Plain Node, no dependencies:
 *   node tests/logic.test.js
 * Exits non-zero if any check fails. Prints measured daily-selection
 * statistics (repeat gaps, separation) for the record.
 *
 * Dataset: ../data/locations.json if present (the coordinator copies
 * the canonical dataset there verbatim), else the fallback at
 * ~/workspace/geography-daily-game/locations.json.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const logicPath = path.join(__dirname, '..', 'js', 'game-logic.js');
const L = require(logicPath);

function loadLocations() {
  const candidates = [
    path.join(__dirname, '..', 'data', 'locations.json'),
    path.join(os.homedir(), 'workspace', 'geography-daily-game', 'locations.json')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      console.log('Dataset: ' + p);
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  }
  throw new Error('locations.json not found in: ' + candidates.join(', '));
}

const locations = loadLocations();

/* ---------------- tiny harness ---------------- */

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed++;
  } else {
    failed++;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('FAIL: ' + name + (detail ? ' — ' + detail : ''));
  }
}

function approx(name, actual, expected, tolerance) {
  check(
    name,
    Math.abs(actual - expected) <= tolerance,
    'got ' + actual.toFixed(2) + ', want ' + expected + ' ±' + tolerance
  );
}

function eq(name, actual, expected) {
  check(
    name,
    actual === expected,
    'got ' + JSON.stringify(actual) + ', want ' + JSON.stringify(expected)
  );
}

// Independent date arithmetic for the tests (UTC-based, like dateKeys).
function addDays(dateKey, days) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + days * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate());
}

function names(cities) {
  return cities.map((c) => c.name).join(' | ');
}

/* ---------------- API surface ---------------- */

eq('EPOCH', L.EPOCH, '2026-12-14');
eq(
  'REGIONS',
  JSON.stringify(L.REGIONS),
  JSON.stringify([
    'North America', 'South America', 'Europe', 'Africa',
    'Middle East', 'Asia', 'Oceania', 'Worldwide'
  ])
);
for (const fn of [
  'todayKey', 'dailyNumber', 'dailyCities', 'practiceCities',
  'haversineKm', 'scoreRound', 'verdict', 'shareText',
  'yesterdayKey', 'nextMidnightETms'
]) {
  check('exports ' + fn, typeof L[fn] === 'function');
}
check('global TerradleLogic set', globalThis.TerradleLogic === L);
console.log(
  'Locations: ' + locations.length +
  ' (diff1=' + locations.filter((l) => l.diff === 1).length +
  ', diff2=' + locations.filter((l) => l.diff === 2).length +
  ', diff3=' + locations.filter((l) => l.diff === 3).length + ')'
);

/* ---------------- haversine spot-checks ---------------- */

approx('Boston-London km',
  L.haversineKm(42.3601, -71.0589, 51.5074, -0.1278), 5264, 5);
approx('London-Paris km',
  L.haversineKm(51.5074, -0.1278, 48.8566, 2.3522), 344, 3);
approx('NYC-LA km',
  L.haversineKm(40.7128, -74.006, 34.0522, -118.2437), 3935.7, 3);
approx('Tokyo-Sydney km',
  L.haversineKm(35.6762, 139.6503, -33.8688, 151.2093), 7826, 8);
approx('same point is 0', L.haversineKm(10, 20, 10, 20), 0, 1e-9);
approx('antipodal ~20015 km', L.haversineKm(0, 0, 0, 180), Math.PI * 6371, 1);

/* ---------------- dates ---------------- */

eq('dailyNumber(epoch)', L.dailyNumber('2026-12-14'), 1);
eq('dailyNumber(epoch+1)', L.dailyNumber('2026-12-15'), 2);
eq('dailyNumber(epoch+364)', L.dailyNumber('2027-12-13'), 365);
eq('dailyNumber(day before epoch)', L.dailyNumber('2026-12-13'), 0);
eq('dailyNumber(30 days before epoch)', L.dailyNumber('2026-11-14'), -29);

eq('yesterdayKey month boundary', L.yesterdayKey('2027-01-01'), '2026-12-31');
eq('yesterdayKey leap year', L.yesterdayKey('2028-03-01'), '2028-02-29');
eq('yesterdayKey non-leap', L.yesterdayKey('2027-03-01'), '2027-02-28');
eq('addDaysKey', L.addDaysKey('2026-12-14', 30), '2027-01-13');

// todayKey in America/New_York: EST is UTC-5, EDT is UTC-4.
eq('todayKey winter before ET midnight',
  L.todayKey(new Date('2026-12-15T04:30:00Z')), '2026-12-14');
eq('todayKey winter after ET midnight',
  L.todayKey(new Date('2026-12-15T05:30:00Z')), '2026-12-15');
eq('todayKey summer before ET midnight',
  L.todayKey(new Date('2026-07-01T03:30:00Z')), '2026-06-30');
eq('todayKey summer after ET midnight',
  L.todayKey(new Date('2026-07-01T04:30:00Z')), '2026-07-01');
check('todayKey() matches YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(L.todayKey()));

// nextMidnightETms, including DST transition days.
eq('nextMidnightETms winter',
  new Date(L.nextMidnightETms(new Date('2026-12-15T12:00:00Z'))).toISOString(),
  '2026-12-16T05:00:00.000Z');
eq('nextMidnightETms summer',
  new Date(L.nextMidnightETms(new Date('2026-07-01T12:00:00Z'))).toISOString(),
  '2026-07-02T04:00:00.000Z');
eq('nextMidnightETms spring-forward day (2026-03-08)',
  new Date(L.nextMidnightETms(new Date('2026-03-08T12:00:00Z'))).toISOString(),
  '2026-03-09T04:00:00.000Z');
eq('nextMidnightETms fall-back day (2026-11-01)',
  new Date(L.nextMidnightETms(new Date('2026-11-01T12:00:00Z'))).toISOString(),
  '2026-11-02T05:00:00.000Z');
check('nextMidnightETms is in the future',
  L.nextMidnightETms(new Date('2026-12-15T05:00:00Z')) >
    Date.parse('2026-12-15T05:00:00Z'));

/* ---------------- scoreRound ---------------- */

let r = L.scoreRound(0, 0);
eq('scoreRound(0,0) points', r.points, 1000);
eq('scoreRound(0,0) bullseye', r.bullseye, true);
eq('scoreRound(0,0) effectiveKm', r.effectiveKm, 0);

r = L.scoreRound(50, 0);
eq('scoreRound(50,0) bullseye at boundary', r.bullseye, true);
eq('scoreRound(50,0) points', r.points, 1000);

r = L.scoreRound(51, 0);
eq('scoreRound(51,0) not bullseye', r.bullseye, false);
eq('scoreRound(51,0) points', r.points, Math.round(1000 * Math.exp(-51 / 1200)));

r = L.scoreRound(100, 60);
eq('scoreRound(100, tol 60) effectiveKm', r.effectiveKm, 40);
eq('scoreRound(100, tol 60) bullseye', r.bullseye, true);
eq('scoreRound(100, tol 60) points', r.points, 1000);

r = L.scoreRound(30, 100);
eq('scoreRound(30, tol 100) effectiveKm floored at 0', r.effectiveKm, 0);
eq('scoreRound(30, tol 100) points', r.points, 1000);

r = L.scoreRound(100);
eq('scoreRound(100) tol defaults to 0', r.effectiveKm, 100);
eq('scoreRound(100) points', r.points, Math.round(1000 * Math.exp(-100 / 1200)));

r = L.scoreRound(1200, 0);
eq('scoreRound(1200,0) points ~368', r.points, Math.round(1000 * Math.exp(-1)));

r = L.scoreRound(1200, 0, 600);
eq('scoreRound custom scale', r.points, Math.round(1000 * Math.exp(-2)));

r = L.scoreRound(10000, 0);
eq('scoreRound(10000,0) points 0', r.points, 0);
eq('scoreRound(10000,0) not bullseye', r.bullseye, false);

/* ---------------- verdict ---------------- */

eq('verdict 5000', L.verdict(5000), 'Cartographer');
eq('verdict 4500', L.verdict(4500), 'Cartographer');
eq('verdict 4499', L.verdict(4499), 'Navigator');
eq('verdict 3500', L.verdict(3500), 'Navigator');
eq('verdict 3499', L.verdict(3499), 'Explorer');
eq('verdict 2500', L.verdict(2500), 'Explorer');
eq('verdict 2499', L.verdict(2499), 'Tourist');
eq('verdict 1500', L.verdict(1500), 'Tourist');
eq('verdict 1499', L.verdict(1499), 'Lost at Sea');
eq('verdict 0', L.verdict(0), 'Lost at Sea');

/* ---------------- shareText ---------------- */

eq('shareText basic with streak',
  L.shareText(1, [
    { points: 1000, bullseye: true },
    { points: 950, bullseye: false },
    { points: 800, bullseye: false },
    { points: 500, bullseye: false },
    { points: 200, bullseye: false }
  ], 3),
  '🌍 Terradle #1 — 3,450/5,000\n🎯🟩🟨🟧🟥\n🔥 Streak: 3');

eq('shareText no streak line at 0',
  L.shareText(12, [1000, 1000, 1000, 1000, 1000], 0),
  '🌍 Terradle #12 — 5,000/5,000\n🎯🎯🎯🎯🎯');

eq('shareText streak line at 1',
  L.shareText(2, [100, 100, 100, 100, 100], 1),
  '🌍 Terradle #2 — 500/5,000\n🟥🟥🟥🟥🟥\n🔥 Streak: 1');

eq('shareText omitted streak',
  L.shareText(2, [100, 100, 100, 100, 100]),
  '🌍 Terradle #2 — 500/5,000\n🟥🟥🟥🟥🟥');

// Emoji band boundaries.
function emojiFor(points, bullseye) {
  const res = bullseye === undefined ? [points] : [{ points, bullseye }];
  return L.shareText(1, res, 0).split('\n')[1];
}
eq('emoji bullseye', emojiFor(1000, true), '🎯');
eq('emoji plain 1000 counts as bullseye', emojiFor(1000), '🎯');
eq('emoji explicit non-bullseye 1000', emojiFor(1000, false), '🟩');
eq('emoji 900', emojiFor(900), '🟩');
eq('emoji 899', emojiFor(899), '🟨');
eq('emoji 700', emojiFor(700), '🟨');
eq('emoji 699', emojiFor(699), '🟧');
eq('emoji 400', emojiFor(400), '🟧');
eq('emoji 399', emojiFor(399), '🟥');
eq('emoji 100', emojiFor(100), '🟥');
eq('emoji 99', emojiFor(99), '⬛');
eq('emoji 0', emojiFor(0), '⬛');

/* ---------------- daily cities: determinism ---------------- */

const epochCities = L.dailyCities(locations, '2026-12-14');
eq('epoch day returns 5', epochCities.length, 5);
eq('same date, same 5 in same order',
  names(L.dailyCities(locations, '2026-12-14')), names(epochCities));

// Fresh module instance (empty cache) must reproduce identical dailies,
// including far-future and pre-epoch dates.
delete require.cache[require.resolve(logicPath)];
const L2 = require(logicPath);
for (const offset of [0, 1, 29, 30, 31, 100, 364, 400, 729]) {
  const key = addDays(L.EPOCH, offset);
  eq('determinism across fresh module, ' + key,
    names(L2.dailyCities(locations, key)),
    names(L.dailyCities(locations, key)));
}
for (const offset of [-1, -30, -90]) {
  const key = addDays(L.EPOCH, offset);
  eq('pre-epoch determinism across fresh module, ' + key,
    names(L2.dailyCities(locations, key)),
    names(L.dailyCities(locations, key)));
  eq('pre-epoch returns 5, ' + key, L.dailyCities(locations, key).length, 5);
}

/* -------- daily cities: 365-day mix / duplicates, 730-day stats -------- */

const DAYS = 730;
const lastSeen = new Map(); // name -> day offset
const appearances = new Map(); // name -> count
let minRepeatGap = Infinity;
let maxRepeatGap = 0;
const gapByDiff = {
  1: { min: Infinity, max: 0 },
  2: { min: Infinity, max: 0 },
  3: { min: Infinity, max: 0 }
};
let daysWithClosePair = 0;
let closePairs = 0;
let totalPairs = 0;
let minPairKm = Infinity;
let minPairInfo = '';
let mixOk365 = true;
let dupFree = true;
let fiveEachDay = true;

for (let offset = 0; offset < DAYS; offset++) {
  const key = addDays(L.EPOCH, offset);
  const cities = L.dailyCities(locations, key);
  if (cities.length !== 5) fiveEachDay = false;
  if (new Set(cities.map((c) => c.name)).size !== cities.length) dupFree = false;

  if (offset < 365) {
    const counts = { 1: 0, 2: 0, 3: 0 };
    for (const c of cities) counts[c.diff]++;
    if (counts[1] !== 2 || counts[2] !== 2 || counts[3] !== 1) {
      mixOk365 = false;
      console.log('  mix violation ' + key + ': ' + JSON.stringify(counts));
    }
  }

  for (const c of cities) {
    appearances.set(c.name, (appearances.get(c.name) || 0) + 1);
    if (lastSeen.has(c.name)) {
      const gap = offset - lastSeen.get(c.name);
      if (gap < minRepeatGap) minRepeatGap = gap;
      if (gap > maxRepeatGap) maxRepeatGap = gap;
      const g = gapByDiff[c.diff];
      if (gap < g.min) g.min = gap;
      if (gap > g.max) g.max = gap;
    }
    lastSeen.set(c.name, offset);
  }

  let dayHasClose = false;
  for (let i = 0; i < cities.length; i++) {
    for (let j = i + 1; j < cities.length; j++) {
      const d = L.haversineKm(
        cities[i].lat, cities[i].lon, cities[j].lat, cities[j].lon
      );
      totalPairs++;
      if (d < minPairKm) {
        minPairKm = d;
        minPairInfo = key + ': ' + cities[i].name + ' / ' + cities[j].name;
      }
      if (d < 300) {
        closePairs++;
        dayHasClose = true;
      }
    }
  }
  if (dayHasClose) daysWithClosePair++;
}

check('730 days: always 5 cities', fiveEachDay);
check('730 days: no same-day duplicates', dupFree);
check('365 days: difficulty mix always 2/2/1', mixOk365);
check('730 days: min repeat gap >= 30 days', minRepeatGap >= 30,
  'actual min gap = ' + minRepeatGap);
// Coverage regression bounds (oldest-window selection): gaps should
// stay clustered near each pool's cycle length, not run to 500+ days.
check('730 days: max repeat gap <= 220 days', maxRepeatGap <= 220,
  'actual max gap = ' + maxRepeatGap);
check('730 days: separation guard holds on >= 99% of days',
  daysWithClosePair <= Math.floor(DAYS * 0.01),
  daysWithClosePair + ' days with a pair < 300 km');
check('730 days: every location appears at least once',
  appearances.size === locations.length,
  appearances.size + '/' + locations.length + ' appeared');

const counts = [...appearances.values()];
console.log(
  'Daily stats over ' + DAYS + ' days from ' + L.EPOCH + ':\n' +
  '  min repeat gap: ' + minRepeatGap + ' days, max repeat gap: ' + maxRepeatGap + ' days\n' +
  '  repeat gap by difficulty: diff1 ' + gapByDiff[1].min + '-' + gapByDiff[1].max +
  ', diff2 ' + gapByDiff[2].min + '-' + gapByDiff[2].max +
  ', diff3 ' + gapByDiff[3].min + '-' + gapByDiff[3].max + ' days\n' +
  '  appearances per city: min ' + Math.min(...counts) +
  ', max ' + Math.max(...counts) + '\n' +
  '  days with a pair < 300 km: ' + daysWithClosePair + '/' + DAYS +
  ' (' + (100 * daysWithClosePair / DAYS).toFixed(2) + '%), close pairs: ' +
  closePairs + '/' + totalPairs + '\n' +
  '  closest same-day pair: ' + minPairKm.toFixed(1) + ' km (' + minPairInfo + ')\n' +
  '  epoch day (#1): ' + names(epochCities)
);

// Repeat gap across the epoch boundary (pre-epoch generation).
{
  const seen = new Map();
  let minGap = Infinity;
  for (let offset = -90; offset < 90; offset++) {
    const cities = L.dailyCities(locations, addDays(L.EPOCH, offset));
    for (const c of cities) {
      if (seen.has(c.name)) minGap = Math.min(minGap, offset - seen.get(c.name));
      seen.set(c.name, offset);
    }
  }
  check('min repeat gap >= 30 across epoch boundary (-90..+89 days)',
    minGap >= 30, 'actual min gap = ' + minGap);
  console.log('  min repeat gap across epoch boundary: ' + minGap + ' days');
}

/* ---------------- practice cities ---------------- */

for (const region of L.REGIONS) {
  const regionPool = region === 'Worldwide'
    ? locations
    : locations.filter((l) => l.region === region);
  const poolCounts = { 1: 0, 2: 0, 3: 0 };
  for (const l of regionPool) poolCounts[l.diff]++;
  const mixFeasible = poolCounts[1] >= 2 && poolCounts[2] >= 2 && poolCounts[3] >= 1;

  let ok = true;
  let mixOk = true;
  let separationViolations = 0;
  const SEEDS = 50;
  for (let seed = 0; seed < SEEDS; seed++) {
    const cities = L.practiceCities(locations, region, seed * 7919 + 13);
    if (cities.length !== 5) ok = false;
    if (new Set(cities.map((c) => c.name)).size !== 5) ok = false;
    if (region !== 'Worldwide' && cities.some((c) => c.region !== region)) ok = false;
    if (cities.some((c) => !locations.includes(c))) ok = false;
    if (mixFeasible) {
      const c = { 1: 0, 2: 0, 3: 0 };
      for (const city of cities) c[city.diff]++;
      if (c[1] !== 2 || c[2] !== 2 || c[3] !== 1) mixOk = false;
    }
    for (let i = 0; i < cities.length; i++) {
      for (let j = i + 1; j < cities.length; j++) {
        if (L.haversineKm(cities[i].lat, cities[i].lon,
            cities[j].lat, cities[j].lon) < 300) {
          separationViolations++;
        }
      }
    }
  }
  check('practice ' + region + ': 5 valid, in-region, no dupes (' + SEEDS + ' seeds)', ok);
  if (mixFeasible) {
    check('practice ' + region + ': 2/2/1 mix', mixOk);
  }
  console.log(
    '  practice ' + region + ': pool ' + regionPool.length +
    ' (diff ' + poolCounts[1] + '/' + poolCounts[2] + '/' + poolCounts[3] + ')' +
    ', pairs <300 km across ' + SEEDS + ' seeds: ' + separationViolations
  );

  eq('practice ' + region + ' deterministic for same seed',
    names(L.practiceCities(locations, region, 424242)),
    names(L.practiceCities(locations, region, 424242)));
}

check('practice different seeds usually differ',
  names(L.practiceCities(locations, 'Europe', 1)) !==
    names(L.practiceCities(locations, 'Europe', 2)));
eq('practice region is case-insensitive',
  names(L.practiceCities(locations, 'europe', 7)),
  names(L.practiceCities(locations, 'Europe', 7)));
let threw = false;
try {
  L.practiceCities(locations, 'Atlantis', 1);
} catch (e) {
  threw = true;
}
check('practice unknown region throws', threw);

/* ---------------- summary ---------------- */

console.log('\n' + passed + ' passed, ' + failed + ' failed');
if (failed > 0) {
  console.log('Failures:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
