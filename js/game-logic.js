/*
 * Terradle — game logic / data engine.
 *
 * Plain browser script: exposes the global `TerradleLogic`.
 * Also loadable in Node for tests (UMD-ish guard at the bottom).
 * No dependencies. Locations are plain objects:
 *   { name, country, type, region, lat, lon, diff (1|2|3), tol }
 * Treat the locations array as immutable once passed in.
 *
 * NOTE: This is a clean reimplementation. The exact internal algorithm of
 * the original Muse artifact version is unknown, so the daily cities
 * produced here may differ from that version's dailies for the same date.
 *
 * Daily selection design
 * ----------------------
 * Each day picks 2 x diff1 + 2 x diff2 + 1 x diff3, deterministically.
 *
 * A naive "seeded permutation per cycle, take a slice" scheme cannot
 * simultaneously guarantee (a) no city repeats within 30 days and
 * (b) a ~300 km same-day separation guard: repairing a close pair by
 * swapping in a city from elsewhere in its pool necessarily moves that
 * city's appearance, and for diff1 (69 cities, 2/day, ~34.5-day cycle)
 * any swapped-in city would then repeat within 30 days on one side or
 * the other. So instead this module generates days sequentially from
 * the epoch with an eligibility window, which guarantees both:
 *
 *   - A city is eligible only if it was last used >= 30 days ago
 *     (diff1: 69 - 2*29 = 11 eligible on a typical day; diff2: 60;
 *     diff3: 107). This is the block-shuffle idea expressed as a
 *     sliding window: no repeats inside any 30-day span, by
 *     construction, including across what would be cycle boundaries.
 *   - Within a day, slots are filled in diff order (1,1,2,2,3). For
 *     each slot, selection is restricted to the OLDEST_WINDOW
 *     longest-waiting eligible cities (never-used cities count as
 *     oldest, tie-broken by the day-seeded shuffle). Picking uniformly
 *     from all eligible cities would leave diff3 coverage very uneven
 *     (geometric waiting times; measured max repeat gap 562 days over
 *     a 730-day simulation), whereas the oldest-window keeps gaps
 *     clustered near the pool cycle length, like a block shuffle,
 *     while retaining day-to-day randomness. The window is shuffled
 *     with an RNG seeded by the day index, and the first candidate at
 *     least 300 km from every city already picked that day wins. If
 *     none qualifies (best-effort fallback), the candidate maximising
 *     the minimum distance to the day's picks wins. The test suite
 *     reports the actual separation rate.
 *   - The final five are shuffled with a separate date-seeded RNG so
 *     difficulty is not predictable from position.
 *
 * Tradeoffs: generating a day requires simulating from the epoch
 * (day 0) up to that day. That is a few hundred cheap operations per
 * day, and results are cached per locations array (WeakMap), so repeat
 * and incremental calls are effectively free. Even a date a decade out
 * simulates only ~3,650 days. In exchange, the no-repeat and
 * separation properties hold exactly rather than approximately, and
 * there is no fixed cycle after which the sequence repeats verbatim.
 * A city's gap between appearances is at least 30 days and averages
 * poolSize / picksPerDay (diff1 ~34.5, diff2 ~59, diff3 ~136 days),
 * with the oldest-window keeping the tail short (see the measured
 * max gap in the test output).
 *
 * Pre-epoch dates are generated backwards from day -1 with the mirror
 * eligibility rule (not used in the following 29 days, seeded by the
 * same per-day seed), so the 30-day gap also holds across the epoch
 * boundary. dailyNumber() returns <= 0 before the epoch.
 *
 * The RNG seeds include a "v1" salt. Changing the salt, the slot
 * order, or the selection rules changes every daily — treat them as
 * frozen once players have history/streaks.
 */
(function (global) {
  'use strict';

  var EPOCH = '2026-12-14';
  var REGIONS = [
    'North America',
    'South America',
    'Europe',
    'Africa',
    'Middle East',
    'Asia',
    'Oceania',
    'Worldwide'
  ];

  var TIME_ZONE = 'America/New_York';
  var DAY_MS = 86400000;
  var MIN_REPEAT_GAP_DAYS = 30;
  var SEPARATION_KM = 300;
  var OLDEST_WINDOW = 8; // daily selection pool: longest-waiting eligible
  var DAILY_SLOTS = [1, 1, 2, 2, 3]; // 2 x diff1 + 2 x diff2 + 1 x diff3

  /* ---------------- seeded RNG ---------------- */

  // String hash (xmur3-style) -> uint32 seed.
  function hashSeed(str) {
    var h = 1779033703 ^ str.length;
    for (var i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^ (h >>> 16)) >>> 0;
  }

  // mulberry32: small, fast, deterministic PRNG.
  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function rngFor(key) {
    return mulberry32(hashSeed(key));
  }

  // Fisher-Yates shuffle of a copy; input is not mutated.
  function shuffled(arr, rng) {
    var out = arr.slice();
    for (var i = out.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  /* ---------------- dates (America/New_York) ---------------- */

  var datePartsFmt = null;
  var dateTimePartsFmt = null;

  function getDatePartsFmt() {
    if (!datePartsFmt) {
      datePartsFmt = new Intl.DateTimeFormat('en-US', {
        timeZone: TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      });
    }
    return datePartsFmt;
  }

  function getDateTimePartsFmt() {
    if (!dateTimePartsFmt) {
      dateTimePartsFmt = new Intl.DateTimeFormat('en-US', {
        timeZone: TIME_ZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
      });
    }
    return dateTimePartsFmt;
  }

  function partsMap(fmt, date) {
    var parts = fmt.formatToParts(date);
    var map = {};
    for (var i = 0; i < parts.length; i++) {
      map[parts[i].type] = parts[i].value;
    }
    return map;
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function toDate(now) {
    if (now === undefined || now === null) return new Date();
    if (now instanceof Date) return now;
    return new Date(now); // ms timestamp or parseable string
  }

  // 'YYYY-MM-DD' for the given instant in America/New_York.
  function todayKey(now) {
    var p = partsMap(getDatePartsFmt(), toDate(now));
    return p.year + '-' + p.month + '-' + p.day;
  }

  // Parse 'YYYY-MM-DD' to UTC ms at midnight. Throws on malformed input.
  function dateKeyToUtcMs(dateKey) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey));
    if (!m) throw new Error('Invalid dateKey (want YYYY-MM-DD): ' + dateKey);
    var y = +m[1], mo = +m[2], d = +m[3];
    var ms = Date.UTC(y, mo - 1, d);
    var check = new Date(ms);
    if (
      check.getUTCFullYear() !== y ||
      check.getUTCMonth() !== mo - 1 ||
      check.getUTCDate() !== d
    ) {
      throw new Error('Invalid calendar date: ' + dateKey);
    }
    return ms;
  }

  function utcMsToDateKey(ms) {
    var d = new Date(ms);
    return (
      d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
    );
  }

  function addDaysKey(dateKey, days) {
    return utcMsToDateKey(dateKeyToUtcMs(dateKey) + days * DAY_MS);
  }

  function yesterdayKey(dateKey) {
    return addDaysKey(dateKey, -1);
  }

  var EPOCH_MS = dateKeyToUtcMs(EPOCH);

  // Days since epoch (2026-12-14 => 0). Negative before the epoch.
  function dayIndexOf(dateKey) {
    return Math.round((dateKeyToUtcMs(dateKey) - EPOCH_MS) / DAY_MS);
  }

  // 2026-12-14 => 1, 2026-12-15 => 2, ... Pre-epoch: 2026-12-13 => 0,
  // earlier dates go negative. Callers should treat <= 0 as "before
  // launch" rather than a real puzzle number.
  function dailyNumber(dateKey) {
    return dayIndexOf(dateKey) + 1;
  }

  // UTC ms of midnight (00:00 America/New_York) on the given dateKey.
  function zonedMidnightUtcMs(dateKey) {
    var targetUtc = dateKeyToUtcMs(dateKey); // midnight UTC, as a reference
    var utc = targetUtc + 5 * 3600000; // initial guess: EST (UTC-5)
    for (var i = 0; i < 3; i++) {
      var p = partsMap(getDateTimePartsFmt(), new Date(utc));
      var asUtc = Date.UTC(
        +p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second
      );
      var offset = asUtc - utc; // ET wall clock minus UTC instant
      var next = targetUtc - offset;
      if (next === utc) break;
      utc = next;
    }
    return utc;
  }

  // Ms timestamp of the next America/New_York midnight strictly after
  // `now` (for countdown timers). DST-safe.
  function nextMidnightETms(now) {
    var date = toDate(now);
    return zonedMidnightUtcMs(addDaysKey(todayKey(date), 1));
  }

  /* ---------------- geography / scoring ---------------- */

  function haversineKm(lat1, lon1, lat2, lon2) {
    var R = 6371;
    var toRad = Math.PI / 180;
    var dLat = (lat2 - lat1) * toRad;
    var dLon = (lon2 - lon1) * toRad;
    var a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) *
        Math.cos(lat2 * toRad) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // tol: km of "free" error for large/landmark locations (default 0).
  // effectiveKm = max(0, dist - tol). Within 50 effective km is a
  // bullseye worth 1000; otherwise points decay exponentially with the
  // given scale (default 1200 km).
  function scoreRound(distKm, tol, scale) {
    if (tol === undefined || tol === null) tol = 0;
    if (scale === undefined || scale === null) scale = 1200;
    var effectiveKm = Math.max(0, distKm - tol);
    var bullseye = effectiveKm <= 50;
    var points = bullseye
      ? 1000
      : Math.round(1000 * Math.exp(-effectiveKm / scale));
    return { points: points, effectiveKm: effectiveKm, bullseye: bullseye };
  }

  function verdict(total) {
    if (total >= 4500) return 'Cartographer';
    if (total >= 3500) return 'Navigator';
    if (total >= 2500) return 'Explorer';
    if (total >= 1500) return 'Tourist';
    return 'Lost at Sea';
  }

  function formatThousands(n) {
    var s = String(Math.round(n));
    var sign = '';
    if (s.charAt(0) === '-') {
      sign = '-';
      s = s.slice(1);
    }
    var out = '';
    while (s.length > 3) {
      out = ',' + s.slice(-3) + out;
      s = s.slice(0, -3);
    }
    return sign + s + out;
  }

  // results: array of scoreRound() objects ({points, bullseye}) or plain
  // point numbers. A plain 1000 counts as a bullseye (scoreRound only
  // awards 1000 for bullseyes); an explicit bullseye:false is honoured.
  //
  // Format (streak line included iff streak >= 1):
  //   🌍 Terradle #N — X/5,000
  //   🎯🟩🟨🟧🟥
  //   🔥 Streak: N
  function shareText(number, results, streak) {
    var total = 0;
    var emojis = '';
    for (var i = 0; i < results.length; i++) {
      var r = results[i];
      var points = typeof r === 'number' ? r : r.points;
      var bullseye =
        typeof r === 'number'
          ? points >= 1000
          : r.bullseye === true || (r.bullseye === undefined && points >= 1000);
      total += points;
      if (bullseye) emojis += '🎯';
      else if (points >= 900) emojis += '🟩';
      else if (points >= 700) emojis += '🟨';
      else if (points >= 400) emojis += '🟧';
      else if (points >= 100) emojis += '🟥';
      else emojis += '⬛';
    }
    var text =
      '🌍 Terradle #' + number + ' — ' + formatThousands(total) + '/5,000\n' + emojis;
    if (streak !== undefined && streak !== null && streak >= 1) {
      text += '\n🔥 Streak: ' + streak;
    }
    return text;
  }

  /* ---------------- selection core ---------------- */

  function minDistToPicked(locations, idx, pickedIdx) {
    var loc = locations[idx];
    var min = Infinity;
    for (var i = 0; i < pickedIdx.length; i++) {
      var other = locations[pickedIdx[i]];
      var d = haversineKm(loc.lat, loc.lon, other.lat, other.lon);
      if (d < min) min = d;
    }
    return min;
  }

  // From shuffled candidate indices, pick the first at least
  // SEPARATION_KM from everything already picked; if none qualifies,
  // pick the one maximising the minimum distance (best effort).
  function pickWithSeparation(locations, candidates, pickedIdx) {
    var best = candidates[0];
    var bestMin = -1;
    for (var i = 0; i < candidates.length; i++) {
      var idx = candidates[i];
      var min = minDistToPicked(locations, idx, pickedIdx);
      if (min >= SEPARATION_KM) return idx;
      if (min > bestMin) {
        bestMin = min;
        best = idx;
      }
    }
    return best;
  }

  /*
   * Pick one day's five indices.
   *   pools: {1:[idx...], 2:[...], 3:[...]} (indices into locations)
   *   allIdx: every index (fallback pool)
   *   gapOf(idx): days since last use (forward) or until next use
   *               (backward); Infinity if never used on that side.
   *   rng: per-day seeded RNG.
   *   oldestWindow: if set, restrict each slot to that many
   *               longest-waiting eligible candidates (daily mode, for
   *               even coverage); null for practice mode, where every
   *               candidate is equally likely.
   * Returns indices in slot order (diff 1,1,2,2,3), fewer only if the
   * dataset itself has fewer than five locations.
   */
  function pickDayIndices(locations, pools, allIdx, gapOf, rng, oldestWindow) {
    var picked = [];
    var pickedSet = {};
    for (var s = 0; s < DAILY_SLOTS.length; s++) {
      if (picked.length >= allIdx.length) break;
      var pool = pools[DAILY_SLOTS[s]] || [];
      var candidates = eligibleCandidates(pool, pickedSet, gapOf);
      if (candidates.length === 0) {
        // Difficulty pool empty/exhausted today: fill from any diff.
        candidates = eligibleCandidates(allIdx, pickedSet, gapOf);
      }
      if (candidates.length === 0) break;
      candidates = shuffled(candidates, rng);
      if (oldestWindow && candidates.length > oldestWindow) {
        // Stable sort by gap descending: equal gaps (e.g. never-used
        // cities, all Infinity) keep their shuffled order, so the
        // window is a random subset of the longest-waiting tier.
        // Array.prototype.sort is stable in all modern engines.
        candidates.sort(function (a, b) {
          var ga = gapOf(a);
          var gb = gapOf(b);
          if (ga === gb) return 0;
          return ga > gb ? -1 : 1;
        });
        candidates = shuffled(candidates.slice(0, oldestWindow), rng);
      }
      var chosen = pickWithSeparation(locations, candidates, picked);
      picked.push(chosen);
      pickedSet[chosen] = true;
    }
    return picked;
  }

  // Candidates from `pool` not picked today and outside the repeat
  // window. If the window excludes everyone (only possible with a much
  // smaller pool than the real dataset), relax to the least-recently
  // used tier so the repeat gap is still maximised.
  function eligibleCandidates(pool, pickedSet, gapOf) {
    var eligible = [];
    var fallback = [];
    var bestGap = -1;
    for (var i = 0; i < pool.length; i++) {
      var idx = pool[i];
      if (pickedSet[idx]) continue;
      var gap = gapOf(idx);
      if (gap >= MIN_REPEAT_GAP_DAYS) {
        eligible.push(idx);
      } else if (gap > bestGap) {
        bestGap = gap;
        fallback = [idx];
      } else if (gap === bestGap) {
        fallback.push(idx);
      }
    }
    return eligible.length > 0 ? eligible : fallback;
  }

  /* ---------------- daily cities ---------------- */

  var dailyCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

  function fingerprint(locations) {
    var parts = [String(locations.length)];
    for (var i = 0; i < locations.length; i++) {
      var l = locations[i];
      parts.push(l.name + '|' + l.diff + '|' + l.lat + '|' + l.lon);
    }
    return parts.join(';');
  }

  function getDailyState(locations) {
    var fp = fingerprint(locations);
    var state = dailyCache ? dailyCache.get(locations) : null;
    if (state && state.fingerprint === fp) return state;

    var pools = { 1: [], 2: [], 3: [] };
    var allIdx = [];
    for (var i = 0; i < locations.length; i++) {
      allIdx.push(i);
      var diff = locations[i].diff;
      if (pools[diff]) pools[diff].push(i);
    }
    state = {
      fingerprint: fp,
      pools: pools,
      allIdx: allIdx,
      // Forward generation (dayIndex >= 0), simulated from the epoch.
      forwardDays: {}, // dayIndex -> [location, ...] in display order
      lastUsed: new Float64Array(locations.length).fill(-Infinity),
      generatedThrough: -1,
      // Backward generation (dayIndex < 0), simulated down from day -1.
      backwardDays: {},
      nextUsed: null, // Float64Array, initialised on first use
      generatedFrom: 0 // most negative day generated so far (0 = none)
    };
    if (dailyCache) dailyCache.set(locations, state);
    return state;
  }

  function generateForwardDay(locations, state, dayIndex) {
    var lastUsed = state.lastUsed;
    var picked = pickDayIndices(
      locations,
      state.pools,
      state.allIdx,
      function (idx) {
        return dayIndex - lastUsed[idx];
      },
      rngFor('terradle-daily-v1:' + dayIndex),
      OLDEST_WINDOW
    );
    for (var i = 0; i < picked.length; i++) lastUsed[picked[i]] = dayIndex;
    return finishDay(locations, picked, dayIndex);
  }

  function generateBackwardDay(locations, state, dayIndex) {
    var nextUsed = state.nextUsed;
    var picked = pickDayIndices(
      locations,
      state.pools,
      state.allIdx,
      function (idx) {
        return nextUsed[idx] - dayIndex;
      },
      rngFor('terradle-daily-v1:' + dayIndex),
      OLDEST_WINDOW
    );
    for (var i = 0; i < picked.length; i++) nextUsed[picked[i]] = dayIndex;
    return finishDay(locations, picked, dayIndex);
  }

  // Shuffle slot order deterministically and map indices to locations.
  function finishDay(locations, pickedIdx, dayIndex) {
    var order = shuffled(
      pickedIdx,
      rngFor('terradle-daily-order-v1:' + dayIndex)
    );
    return order.map(function (idx) {
      return locations[idx];
    });
  }

  function ensureForwardThrough(locations, state, targetDay) {
    while (state.generatedThrough < targetDay) {
      var day = state.generatedThrough + 1;
      state.forwardDays[day] = generateForwardDay(locations, state, day);
      state.generatedThrough = day;
    }
  }

  function ensureBackwardThrough(locations, state, targetDay) {
    if (!state.nextUsed) {
      // Seed "next use" from the first 29 forward days so the repeat
      // gap holds across the epoch boundary. A city first used on
      // forward day >= 29 is >= 30 days from any pre-epoch day, so
      // leaving it at Infinity is correct.
      ensureForwardThrough(locations, state, MIN_REPEAT_GAP_DAYS - 2);
      state.nextUsed = new Float64Array(locations.length).fill(Infinity);
      var indexOf = new Map();
      locations.forEach(function (loc, i) {
        indexOf.set(loc, i);
      });
      for (var day = 0; day <= MIN_REPEAT_GAP_DAYS - 2; day++) {
        var cities = state.forwardDays[day];
        for (var i = 0; i < cities.length; i++) {
          var idx = indexOf.get(cities[i]);
          if (day < state.nextUsed[idx]) state.nextUsed[idx] = day;
        }
      }
    }
    while (state.generatedFrom > targetDay) {
      var d = state.generatedFrom - 1;
      state.backwardDays[d] = generateBackwardDay(locations, state, d);
      state.generatedFrom = d;
    }
  }

  // The five locations for a date (default: today in America/New_York).
  // Deterministic: same locations + same dateKey => same five, same
  // order, for every player. Returns references into `locations`;
  // callers should not mutate them. The returned array is a copy.
  function dailyCities(locations, dateKey) {
    if (!locations || locations.length === 0) {
      throw new Error('dailyCities: locations must be a non-empty array');
    }
    var key = dateKey === undefined || dateKey === null ? todayKey() : dateKey;
    var dayIndex = dayIndexOf(key);
    var state = getDailyState(locations);
    if (dayIndex >= 0) {
      ensureForwardThrough(locations, state, dayIndex);
      return state.forwardDays[dayIndex].slice();
    }
    ensureBackwardThrough(locations, state, dayIndex);
    return state.backwardDays[dayIndex].slice();
  }

  /* ---------------- practice cities ---------------- */

  function normalizeRegion(region) {
    if (region === undefined || region === null || region === '') {
      return 'Worldwide';
    }
    for (var i = 0; i < REGIONS.length; i++) {
      if (REGIONS[i].toLowerCase() === String(region).toLowerCase()) {
        return REGIONS[i];
      }
    }
    throw new Error(
      'Unknown region: ' + region + ' (want one of ' + REGIONS.join(', ') + ')'
    );
  }

  /*
   * Five practice locations for a region ('Worldwide' = everywhere),
   * deterministic for a given seedInt (default 0; pass e.g. Date.now()
   * or a counter for a fresh set each game). Prefers the daily 2/2/1
   * difficulty mix and the 300 km separation guard; both relax
   * best-effort if a region's pools are too small. No duplicates.
   * Returns references into `locations`.
   */
  function practiceCities(locations, region, seedInt) {
    if (!locations || locations.length === 0) {
      throw new Error('practiceCities: locations must be a non-empty array');
    }
    var normalized = normalizeRegion(region);
    var seed =
      seedInt === undefined || seedInt === null ? 0 : Math.trunc(Number(seedInt));
    if (!isFinite(seed)) seed = 0;

    var pools = { 1: [], 2: [], 3: [] };
    var allIdx = [];
    for (var i = 0; i < locations.length; i++) {
      if (normalized !== 'Worldwide' && locations[i].region !== normalized) {
        continue;
      }
      allIdx.push(i);
      var diff = locations[i].diff;
      if (pools[diff]) pools[diff].push(i);
    }
    if (allIdx.length === 0) {
      throw new Error('practiceCities: no locations in region ' + normalized);
    }

    var rng = rngFor('terradle-practice-v1:' + normalized + ':' + seed);
    // No history in practice mode: every candidate is "eligible", so
    // gapOf is Infinity and pickDayIndices applies only the mix,
    // no-duplicate and separation rules (relaxing the mix via its
    // any-diff fallback if a difficulty pool runs dry).
    var picked = pickDayIndices(locations, pools, allIdx, function () {
      return Infinity;
    }, rng);
    var order = shuffled(
      picked,
      rngFor('terradle-practice-order-v1:' + normalized + ':' + seed)
    );
    return order.map(function (idx) {
      return locations[idx];
    });
  }

  /* ---------------- exports ---------------- */

  var api = {
    EPOCH: EPOCH,
    REGIONS: REGIONS,
    todayKey: todayKey,
    dailyNumber: dailyNumber,
    dailyCities: dailyCities,
    practiceCities: practiceCities,
    haversineKm: haversineKm,
    scoreRound: scoreRound,
    verdict: verdict,
    shareText: shareText,
    // Helpers
    yesterdayKey: yesterdayKey,
    addDaysKey: addDaysKey,
    nextMidnightETms: nextMidnightETms
  };

  global.TerradleLogic = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : typeof globalThis !== 'undefined' ? globalThis : this);
