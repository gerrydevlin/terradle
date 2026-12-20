# Terradle 🌍

A daily geography game. You're given five cities, one at a time. Spin the
borderless 3D globe, tap where you think the city is, and confirm. The closer
your pin, the more points — up to 1,000 per round, 5,000 for the day.

Everyone gets the same five cities each day. A new game rolls over at
**midnight America/New_York**. Terradle #1 was December 14, 2026.

## How to play

- **Daily** — five cities (two famous, two medium, one obscure), one attempt
  per day. Your progress is saved if you leave mid-game, and a finished day
  reloads as your results.
- **Practice** — unlimited five-city games by region: North America, South
  America, Europe, Africa, Middle East, Asia, Oceania, or Worldwide.
  Practice doesn't affect your streak.
- Drag to spin, pinch/scroll/buttons to zoom, tap to drop a pin, then press
  **Confirm**. Dragging never submits a guess.
- On reveal, borders and labels fade in and you see how far off you were
  (miles, with km underneath).

## Scoring

- Distance is great-circle (haversine, Earth radius 6,371 km). Island and
  remote targets get a small tolerance radius that's subtracted first.
- Points = `round(1000 × e^(−effective_km / 1200))` for the daily game
  (regional practice uses a 800 km scale, since the map area is smaller).
- Within 50 effective km is a **bullseye**: a flat 1,000 points.
- Verdicts: 4,500+ Cartographer · 3,500+ Navigator · 2,500+ Explorer ·
  1,500+ Tourist · below that, Lost at Sea.

## Streaks and stats (localStorage caveat)

This is a static site with no server and no accounts. Your streak, stats, and
daily progress live in your browser's **localStorage**:

- Play on a different device or browser and you'll have a separate streak.
- Clearing site data wipes your streak and stats.
- The daily cities are derived deterministically from the date, so everyone
  still gets the same game.

## Running it

No build step. Serve the folder with any static file server, e.g.:

```sh
python3 -m http.server 8000
# then open http://localhost:8000
```

(Opening `index.html` directly from disk won't work — the game fetches
`data/locations.json`, which browsers block over `file://`.)

## Enabling GitHub Pages

In this repository on GitHub: **Settings → Pages → Build and deployment →
Source: "Deploy from a branch" → Branch: `main`, folder: `/ (root)` → Save.**
The game will be live at `https://gerrydevlin.github.io/terradle/` a minute
or two later.

## Tech

Plain HTML/CSS/JavaScript, [Three.js](https://threejs.org/) via CDN for the
globe, earth textures from a public CDN, and a 323-city dataset in
`data/locations.json`. Game logic lives in `js/game-logic.js` with
dependency-free tests in `tests/logic.test.js` (`node tests/logic.test.js`);
globe motion helpers are covered by `tests/motion.test.js`. The globe is
full-bleed with HUD overlays; movement is time-damped (frame-rate
independent), zoom reaches 0.05 Earth radii of altitude, and deep zoom
drapes a NASA GIBS Blue Marble detail patch over the base texture.
