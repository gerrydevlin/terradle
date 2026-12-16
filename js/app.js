/*
 * Terradle app: game flow, persistence, UI wiring.
 * Game math / daily selection live in js/game-logic.js (global TerradleLogic);
 * the 3D globe lives in js/globe.js (global TerradleGlobe).
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var KM_TO_MI = 0.621371192;

  var LS_DAILY = 'terradle:daily';
  var LS_STATS = 'terradle:stats';
  var LS_SEEN_HELP = 'terradle:seenHelp';

  var els = {
    dailyLabel: $('daily-label'), streak: $('streak-label'),
    tabDaily: $('tab-daily'), tabPractice: $('tab-practice'),
    practiceBar: $('practice-bar'), region: $('region-select'),
    practiceNew: $('practice-new'),
    round: $('round-label'), prompt: $('prompt-text'), score: $('score-label'),
    globeWrap: $('globe-wrap'), globeContainer: $('globe-container'),
    globeHint: $('globe-hint'), globeError: $('globe-error'),
    panelGuess: $('panel-guess'), guessStatus: $('guess-status'),
    confirm: $('confirm-btn'),
    panelReveal: $('panel-reveal'), revealPlace: $('reveal-place'),
    revealBullseye: $('reveal-bullseye'), revealMiles: $('reveal-miles'),
    revealKm: $('reveal-km'), revealPoints: $('reveal-points'),
    next: $('next-btn'),
    panelEnd: $('panel-end'), endTitle: $('end-title'),
    endScore: $('end-score'), endVerdict: $('end-verdict'),
    endRounds: $('end-rounds'), endStats: $('end-stats'),
    endCountdown: $('end-countdown'), share: $('share-btn'),
    endPractice: $('end-practice-btn'), endAgain: $('end-again-btn'),
    helpBtn: $('help-btn'), helpModal: $('help-modal'),
    helpClose: $('help-close'), helpStart: $('help-start'),
    toast: $('toast')
  };

  var L = window.TerradleLogic;
  var locations = null;
  var globe = null;

  // Current game (daily or practice). results[i] aligns with cities[i].
  var game = null; // {mode, cities, results, round, done, dateKey, number, region}
  var pendingPin = null; // {lat, lon} not yet confirmed
  var countdownTimer = null;
  var dayWatchTimer = null;
  var revealAt = 0; // when the current reveal was shown (rollover deferral)
  var toastTimer = null;

  /* ---------------- small helpers ---------------- */
  function fmtInt(n) { return Math.round(n).toLocaleString('en-US'); }
  function fmtDist(km) {
    var mi = km * KM_TO_MI;
    return {
      mi: (mi < 10 ? mi.toFixed(1) : fmtInt(mi)) + ' mi',
      km: (km < 10 ? km.toFixed(1) : fmtInt(km)) + ' km'
    };
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.hidden = true; }, 2600);
  }
  function lsGet(key) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ }
  }

  // 'YYYY-MM-DD' minus one day (pure calendar math, timezone-free).
  function prevDateKey(dateKey) {
    var p = dateKey.split('-').map(Number);
    var d = new Date(Date.UTC(p[0], p[1] - 1, p[2] - 1));
    return d.toISOString().slice(0, 10);
  }

  // Milliseconds until the next midnight in America/New_York.
  function etParts(date) {
    var parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).formatToParts(date);
    var v = {};
    parts.forEach(function (p) { v[p.type] = Number(p.value); });
    if (v.hour === 24) v.hour = 0;
    return v;
  }
  function etOffsetMs(date) {
    // ET wall-clock at `date`, reinterpreted as UTC, minus real time.
    var v = etParts(date);
    var etAsUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second);
    return etAsUtc - Math.floor(date.getTime() / 1000) * 1000;
  }
  function msToNextEtMidnight(now) {
    now = now || new Date();
    var v = etParts(now);
    var nextMidnightEtAsUtc = Date.UTC(v.year, v.month - 1, v.day + 1);
    // Iterate: the offset at the target midnight may differ from the offset
    // now (DST transition days), so refine the guess until it stabilizes.
    var target = nextMidnightEtAsUtc - etOffsetMs(now);
    for (var i = 0; i < 3; i++) {
      var refined = nextMidnightEtAsUtc - etOffsetMs(new Date(target));
      if (refined === target) break;
      target = refined;
    }
    return target - now.getTime();
  }
  function fmtCountdown(ms) {
    if (ms < 0) ms = 0;
    var s = Math.floor(ms / 1000);
    var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return h + ':' + pad(m) + ':' + pad(sec);
  }

  /* ---------------- stats / streak ---------------- */
  function loadStats() {
    var s = lsGet(LS_STATS);
    if (!s || typeof s !== 'object') {
      s = { streak: 0, best: 0, lastCompletedDate: null, gamesPlayed: 0, totalScore: 0, bullseyes: 0 };
    }
    return s;
  }
  function recordDailyCompletion(dateKey, total, results) {
    var stats = loadStats();
    if (stats.lastCompletedDate === dateKey) return stats; // already counted
    stats.streak = stats.lastCompletedDate === prevDateKey(dateKey)
      ? (stats.streak || 0) + 1
      : 1;
    stats.best = Math.max(stats.best || 0, stats.streak);
    stats.lastCompletedDate = dateKey;
    stats.gamesPlayed = (stats.gamesPlayed || 0) + 1;
    stats.totalScore = (stats.totalScore || 0) + total;
    stats.bullseyes = (stats.bullseyes || 0) +
      results.filter(function (r) { return r.bullseye; }).length;
    lsSet(LS_STATS, stats);
    return stats;
  }
  function renderStreak() {
    var stats = loadStats();
    // A streak only counts as current if the last completion was today
    // or yesterday (ET). After a missed day the stored value is stale:
    // hide it rather than presenting it as current. Storage is left
    // untouched; recordDailyCompletion resets it on the next finish.
    var current = false;
    if (stats.streak > 0 && stats.lastCompletedDate && L && L.todayKey) {
      current = stats.lastCompletedDate >= prevDateKey(L.todayKey());
    }
    if (current) {
      els.streak.innerHTML = 'Streak <strong>' + stats.streak + '</strong>';
      els.streak.hidden = false;
    } else {
      els.streak.hidden = true;
    }
  }

  /* ---------------- game setup ---------------- */
  // Scoring decay scale (km) for the current game: daily and Worldwide
  // practice use 1200; regional practice uses a tighter 800 so scores
  // stay meaningful when every target is in one region.
  function scoreScale() {
    if (game && game.mode === 'practice' && game.region &&
        game.region !== 'Worldwide') {
      return 800;
    }
    return 1200;
  }

  function saveDaily() {
    if (!game || game.mode !== 'daily') return;
    lsSet(LS_DAILY, {
      dateKey: game.dateKey,
      round: game.results.length,
      results: game.results,
      done: game.done,
      total: game.results.reduce(function (s, r) { return s + r.points; }, 0)
    });
  }

  function startDaily() {
    var dateKey = L.todayKey();
    var number = L.dailyNumber(dateKey);
    var cities = L.dailyCities(locations, dateKey);
    var saved = lsGet(LS_DAILY);
    var results = [];
    var done = false;
    if (saved && saved.dateKey === dateKey && Array.isArray(saved.results)) {
      // Resume / replay today's attempt — one attempt per day.
      results = saved.results.slice(0, 5);
      done = !!saved.done || results.length >= 5;
    }
    game = {
      mode: 'daily', cities: cities, results: results,
      round: Math.min(results.length, 4), done: done,
      dateKey: dateKey, number: number, region: null
    };
    els.dailyLabel.textContent = '#' + number;
    setModeUI('daily');
    renderStreak();
    if (done) {
      // Idempotent: covers a completion saved before stats were recorded.
      recordDailyCompletion(dateKey, totalScore(), results);
      renderStreak();
      showEnd();
    }
    else beginRound(game.results.length);
  }

  function startPractice() {
    var region = els.region.value || 'Worldwide';
    var seed = Math.floor(Math.random() * 2147483647);
    var cities = L.practiceCities(locations, region, seed);
    game = {
      mode: 'practice', cities: cities, results: [],
      round: 0, done: false, dateKey: null, number: null, region: region
    };
    setModeUI('practice');
    renderStreak();
    beginRound(0);
  }

  function setModeUI(mode) {
    els.tabDaily.classList.toggle('is-active', mode === 'daily');
    els.tabPractice.classList.toggle('is-active', mode === 'practice');
    els.tabDaily.setAttribute('aria-selected', mode === 'daily' ? 'true' : 'false');
    els.tabPractice.setAttribute('aria-selected', mode === 'practice' ? 'true' : 'false');
    els.practiceBar.hidden = mode !== 'practice';
    els.dailyLabel.hidden = mode !== 'daily';
    stopCountdown();
    // Watch for ET midnight only in daily mode; a practice game that
    // crosses midnight is never interrupted (the Daily tab then starts
    // the new day fresh).
    if (mode === 'daily') startDayWatch();
    else stopDayWatch();
  }

  function totalScore() {
    return game.results.reduce(function (s, r) { return s + r.points; }, 0);
  }

  function showPanel(name) {
    els.panelGuess.hidden = name !== 'guess';
    els.panelReveal.hidden = name !== 'reveal';
    els.panelEnd.hidden = name !== 'end';
  }

  function beginRound(index) {
    game.round = index;
    pendingPin = null;
    var loc = game.cities[index];
    els.round.textContent = 'Round ' + (index + 1) + ' of 5';
    els.prompt.innerHTML = '<span class="find">Find:</span> ' +
      escapeHtml(loc.name) + ', ' + escapeHtml(loc.country);
    els.score.textContent = fmtInt(totalScore());
    els.guessStatus.textContent = 'Tap the globe to place your pin.';
    els.confirm.disabled = true;
    els.confirm.textContent = 'Confirm guess';
    els.globeHint.hidden = false;
    showPanel('guess');
    if (globe) {
      globe.hideReveal(); // borders/labels vanish for the next guess
      globe.clearPins();
      globe.setPinEnabled(true);
    }
  }

  /* ---------------- guessing / reveal ---------------- */
  function onPin(lat, lon) {
    if (!game || game.done) return;
    pendingPin = { lat: lat, lon: lon };
    els.confirm.disabled = false;
    els.guessStatus.textContent = 'Pin placed — tap elsewhere to move it, or confirm.';
    els.globeHint.hidden = true;
  }

  function confirmGuess() {
    if (!pendingPin || !game || game.done) return;
    if (checkDayRollover()) return; // crossed midnight: new day supersedes
    var loc = game.cities[game.round];
    var distKm = L.haversineKm(pendingPin.lat, pendingPin.lon, loc.lat, loc.lon);
    var scored = L.scoreRound(distKm, loc.tol || 0, scoreScale());
    var result = {
      name: loc.name, country: loc.country,
      guessLat: pendingPin.lat, guessLon: pendingPin.lon,
      distKm: distKm, points: scored.points, bullseye: !!scored.bullseye
    };
    game.results[game.round] = result;
    pendingPin = null;
    saveDaily();

    els.score.textContent = fmtInt(totalScore());
    els.revealPlace.textContent = loc.name + ', ' + loc.country;
    els.revealBullseye.hidden = !result.bullseye;
    var d = fmtDist(distKm);
    els.revealMiles.textContent = d.mi + ' away';
    els.revealKm.textContent = d.km + ' from the target';
    els.revealPoints.textContent = '+' + fmtInt(result.points) + ' points';
    els.next.textContent = game.round >= 4 ? 'See results' : 'Next';
    els.globeHint.hidden = true;
    revealAt = Date.now();
    showPanel('reveal');
    if (globe) {
      globe.setPinEnabled(false);
      globe.showReveal(
        { lat: result.guessLat, lon: result.guessLon },
        { lat: loc.lat, lon: loc.lon }
      );
    }
  }

  function nextRound() {
    // Force: the player is leaving the reveal anyway, so don't defer
    // for its camera animation. A daily finished after midnight is
    // superseded by the new day rather than recorded late.
    if (checkDayRollover(true)) return;
    if (game.round >= 4) {
      game.done = true;
      saveDaily();
      if (game.mode === 'daily') {
        recordDailyCompletion(game.dateKey, totalScore(), game.results);
        renderStreak();
      }
      showEnd();
    } else {
      beginRound(game.round + 1);
    }
  }

  /* ---------------- end screen ---------------- */
  function showEnd() {
    game.done = true;
    var total = totalScore();
    els.round.textContent = game.mode === 'daily'
      ? 'Terradle #' + game.number + ' complete'
      : 'Practice complete';
    els.prompt.textContent = game.mode === 'daily'
      ? 'Come back tomorrow for #' + (game.number + 1)
      : 'Nice exploring';
    els.score.textContent = fmtInt(total);
    els.endTitle.textContent = game.mode === 'daily'
      ? 'Terradle #' + game.number
      : 'Practice · ' + (game.region || 'Worldwide');
    els.endScore.textContent = fmtInt(total);
    els.endVerdict.textContent = typeof L.verdict === 'function' ? L.verdict(total) : '';

    els.endRounds.innerHTML = game.results.map(function (r) {
      var d = fmtDist(r.distKm);
      return '<li><span class="r-place">' + escapeHtml(r.name) + ', ' +
        escapeHtml(r.country) + (r.bullseye ? ' <span class="r-bull">●</span>' : '') +
        '</span><span class="r-dist">' + d.mi + '</span>' +
        '<span class="r-pts">' + fmtInt(r.points) + '</span></li>';
    }).join('');

    if (game.mode === 'daily') {
      var stats = loadStats();
      var avg = stats.gamesPlayed > 0
        ? Math.round((stats.totalScore || 0) / stats.gamesPlayed)
        : 0;
      els.endStats.textContent =
        'Streak ' + stats.streak + ' · Best ' + stats.best +
        ' · Played ' + stats.gamesPlayed +
        ' · Avg ' + fmtInt(avg) +
        ' · Bullseyes ' + stats.bullseyes;
      els.share.hidden = false;
      els.endPractice.hidden = false;
      els.endAgain.hidden = true;
      startCountdown();
    } else {
      els.endStats.textContent = 'Practice doesn’t affect your streak.';
      els.share.hidden = true;
      els.endPractice.hidden = true;
      els.endAgain.hidden = false;
      els.endCountdown.textContent = '';
      stopCountdown();
    }
    els.globeHint.hidden = true;
    showPanel('end');
    if (globe) {
      globe.setPinEnabled(false);
      globe.clearPins();
      globe.setOverlayVisible(true); // labeled globe as the backdrop
      globe.resetView();
    }
  }

  function startCountdown() {
    stopCountdown();
    function update() {
      // Rollover is detected by comparing ET date keys, not by the
      // countdown reaching zero: nextMidnightETms() always returns a
      // future midnight, so ms <= 0 could never fire.
      if (checkDayRollover()) return;
      var ms = typeof L.nextMidnightETms === 'function'
        ? L.nextMidnightETms() - Date.now()
        : msToNextEtMidnight();
      els.endCountdown.textContent = 'Next Terradle in ' + fmtCountdown(ms);
    }
    update();
    countdownTimer = setInterval(update, 1000);
  }
  function stopCountdown() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;
  }

  /* ---------------- midnight rollover ----------------
   * While in daily mode (mid-game or on the end screen), poll the ET
   * date once a second. When it no longer matches the loaded daily's
   * dateKey, the new day supersedes the old one: reinitialize the
   * daily in place so #N+1 is playable without a manual reload. An
   * incomplete game from yesterday is discarded (its saved progress
   * is keyed to yesterday and simply never resumed). The one courtesy
   * delay: if the reveal camera animation just started, wait for it
   * to finish (~1.2s) before swapping games; the next tick then
   * transitions. Practice mode is exempt (watcher stopped). */
  function dailyIsStale() {
    return !!(game && game.mode === 'daily' && game.dateKey &&
      L && L.todayKey && L.todayKey() !== game.dateKey);
  }
  function checkDayRollover(force) {
    if (!dailyIsStale()) return false;
    if (!force && !els.panelReveal.hidden &&
        Date.now() - revealAt < 1200) {
      return false; // let the reveal animation land; next tick retries
    }
    stopCountdown();
    startDaily();
    toast('A new Terradle day has started');
    return true;
  }
  function startDayWatch() {
    stopDayWatch();
    dayWatchTimer = setInterval(function () { checkDayRollover(); }, 1000);
  }
  function stopDayWatch() {
    if (dayWatchTimer) clearInterval(dayWatchTimer);
    dayWatchTimer = null;
  }

  /* ---------------- share ---------------- */
  function share() {
    var stats = loadStats();
    var text;
    if (typeof L.shareText === 'function') {
      text = L.shareText(game.number, game.results.map(function (r) {
        return { points: r.points, bullseye: r.bullseye };
      }), stats.streak);
    } else {
      text = 'Terradle #' + game.number + ' — ' + fmtInt(totalScore()) + '/5,000';
    }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      toast(ok ? 'Result copied to clipboard' : text);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast('Result copied to clipboard');
      }, fallback);
    } else {
      fallback();
    }
  }

  /* ---------------- wiring ---------------- */
  function populateRegions() {
    var regions = (L && Array.isArray(L.REGIONS) && L.REGIONS.length)
      ? L.REGIONS.slice()
      : Array.from(new Set(locations.map(function (x) { return x.region; }))).sort();
    // Worldwide first (default), then the rest in REGIONS order.
    regions = regions.filter(function (r) { return r !== 'Worldwide'; });
    regions.unshift('Worldwide');
    els.region.innerHTML = regions.map(function (r) {
      return '<option value="' + escapeHtml(r) + '">' + escapeHtml(r) + '</option>';
    }).join('');
  }

  function fail(message) {
    els.prompt.textContent = 'Something went wrong';
    els.guessStatus.textContent = message;
    els.globeError.textContent = message;
    els.globeError.hidden = false;
    els.confirm.disabled = true;
  }

  function init() {
    if (!L) {
      fail('Game logic failed to load (js/game-logic.js).');
      return;
    }
    try {
      globe = window.TerradleGlobe.create(els.globeContainer, { onPin: onPin });
    } catch (e) {
      fail('The 3D globe could not start on this device/browser.');
      return;
    }
    $('zoom-in').addEventListener('click', function () { globe.zoomIn(); });
    $('zoom-out').addEventListener('click', function () { globe.zoomOut(); });
    $('north-up').addEventListener('click', function () { globe.northUp(); });

    els.confirm.addEventListener('click', confirmGuess);
    els.next.addEventListener('click', nextRound);
    els.share.addEventListener('click', share);
    els.tabDaily.addEventListener('click', function () {
      // Also reinitialize when already on the daily tab but the loaded
      // daily is from a previous ET day (e.g. tab left open overnight
      // in practice, or the watcher was throttled in the background).
      if (!game || game.mode !== 'daily' || dailyIsStale()) startDaily();
    });
    els.tabPractice.addEventListener('click', function () {
      if (!game || game.mode !== 'practice') startPractice();
    });
    els.practiceNew.addEventListener('click', startPractice);
    els.region.addEventListener('change', startPractice);
    els.endPractice.addEventListener('click', startPractice);
    els.endAgain.addEventListener('click', startPractice);

    function openHelp() { els.helpModal.hidden = false; }
    function closeHelp() {
      els.helpModal.hidden = true;
      lsSet(LS_SEEN_HELP, true);
    }
    els.helpBtn.addEventListener('click', openHelp);
    els.helpClose.addEventListener('click', closeHelp);
    els.helpStart.addEventListener('click', closeHelp);
    els.helpModal.addEventListener('click', function (e) {
      if (e.target === els.helpModal) closeHelp();
    });
    document.addEventListener('keydown', function (e) {
      // Any dismiss counts as seen, Escape included.
      if (e.key === 'Escape' && !els.helpModal.hidden) closeHelp();
    });
    document.addEventListener('visibilitychange', function () {
      // Background tabs throttle timers; recheck the date (and the
      // streak header) the moment the player comes back.
      if (!document.hidden) {
        if (!checkDayRollover()) renderStreak();
      }
    });

    renderStreak();

    fetch('data/locations.json')
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        locations = data;
        populateRegions();
        startDaily();
        if (!lsGet(LS_SEEN_HELP)) openHelp();
      })
      .catch(function () {
        fail('Could not load the location list. Check your connection and reload.');
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
