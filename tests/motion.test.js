/*
 * Motion/zoom helper tests for js/globe.js.
 * Run: node tests/motion.test.js
 * Loads globe.js with a bare window stub (no THREE needed: the pure
 * helpers don't touch it) and checks the smoothing math that replaced
 * the old per-event/per-frame movement.
 */
'use strict';
const fs = require('fs');
const path = require('path');

global.window = {};
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'globe.js'), 'utf8');
eval(src); // defines window.TerradleGlobe
const m = global.window.TerradleGlobe.motion;

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; } else { failed++; console.log('FAIL:', name); }
}
function near(a, b, eps) { return Math.abs(a - b) <= (eps || 1e-9); }

// Zoom floor matches the artifact build: 0.05R altitude.
check('CAM_MIN_DIST is 1.05', m.CAM_MIN_DIST === 1.05);
check('CAM_MAX_DIST is 4.6', m.CAM_MAX_DIST === 4.6);

// dampFactor: frame-rate independence. Closing the gap in two half
// steps must equal one full step (this is what per-frame decay broke).
const tau = 0.045;
const oneStep = 1 - m.dampFactor(1 / 60, tau);
const twoHalf = (1 - m.dampFactor(1 / 120, tau)) ** 2;
check('dampFactor frame-rate independent', near(oneStep, twoHalf, 1e-12));
check('dampFactor(0) is 0', m.dampFactor(0, tau) === 0);
check('dampFactor grows with dt',
  m.dampFactor(0.008, tau) < m.dampFactor(0.016, tau) &&
  m.dampFactor(0.016, tau) < m.dampFactor(0.05, tau));
check('dampFactor bounded by 1', m.dampFactor(10, tau) <= 1);

// Drag sensitivity: full speed at default distance, much finer zoomed in.
check('drag scale 1 at default 2.9', near(m.dragScaleForDistance(2.9), 1));
check('drag scale capped at 1 far out', m.dragScaleForDistance(4.6) === 1);
check('drag scale fine at zoom floor', m.dragScaleForDistance(1.05) === 0.035);
check('drag scale monotonic',
  m.dragScaleForDistance(1.2) < m.dragScaleForDistance(1.6) &&
  m.dragScaleForDistance(1.6) < m.dragScaleForDistance(2.2));
check('old fixed sensitivity would be ~29x too fast at floor',
  1 / m.dragScaleForDistance(1.05) > 28);

// Detail patch span: small at floor, grows with distance, clamped.
check('detail span at floor ~4.8deg', near(m.detailSpanDeg(1.05), 4.83, 0.05));
check('detail span grows with distance',
  m.detailSpanDeg(1.2) < m.detailSpanDeg(1.6) &&
  m.detailSpanDeg(1.6) < m.detailSpanDeg(2.0));
check('detail span clamped', m.detailSpanDeg(4.6) === 72 && m.detailSpanDeg(1.0) >= 3);

console.log(passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
