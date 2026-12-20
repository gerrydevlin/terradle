/*
 * Terradle globe (Three.js, no build step).
 *
 * COORDINATE MAPPING — read this before touching lat/lon math.
 *
 * The earth texture is a standard equirectangular image: longitude -180 at
 * the left edge, 0 in the middle, +180 at the right edge; latitude +90 at
 * the top. Three.js SphereGeometry maps that image with u increasing
 * eastward around the Y axis. The local-space position of a geographic
 * point on a sphere of radius r that lands exactly on the matching texel is:
 *
 *   phi   = (90 - lat) in radians        (polar angle from +Y)
 *   theta = (lon + 180) in radians
 *   x = -r * sin(phi) * cos(theta)
 *   y =  r * cos(phi)
 *   z =  r * sin(phi) * sin(theta)
 *
 * which simplifies to:
 *   x =  r * cos(lat) * cos(lon)
 *   y =  r * sin(lat)
 *   z = -r * cos(lat) * sin(lon)
 *
 * Sanity anchors (local space, before the world group rotates):
 *   lat 0,   lon 0    -> +X   (Gulf of Guinea faces +X)
 *   lat 0,   lon -90  -> +Z   (the Americas face the default camera)
 *   lat 0,   lon +90  -> -Z   (Indian Ocean on the far side)
 *   lat +90           -> +Y   (north pole up)
 *
 * Inverse (local point -> lat/lon), used for raycast pin drops:
 *   lat = asin(y / r)                     in degrees
 *   lon = atan2(-z, x)                    in degrees, normalized to [-180, 180)
 *
 * Pins, borders, graticule and labels are all children of the rotating
 * `world` group and positioned with latLonToVec3(), so everything stays
 * glued to the texture. Raycast hits are converted back into world-group
 * local space (worldToLocal) before vec3ToLatLon() is applied.
 */
(function () {
  'use strict';

  var R = 1; // globe radius in scene units

  var TEXTURE_URLS = [
    'https://unpkg.com/three-globe@2.31.0/example/img/earth-blue-marble.jpg',
    'https://cdn.jsdelivr.net/npm/three-globe@2.31.0/example/img/earth-blue-marble.jpg'
  ];
  var BUMP_URLS = [
    'https://unpkg.com/three-globe@2.31.0/example/img/earth-topology.png',
    'https://cdn.jsdelivr.net/npm/three-globe@2.31.0/example/img/earth-topology.png'
  ];
  var BORDERS_URL = 'https://unpkg.com/world-atlas@2.0.2/countries-110m.json';

  var GUESS_COLOR = 0xffb020;  // amber
  var TARGET_COLOR = 0x2ee66b; // green

  // Major-country labels for the reveal overlay: [name, lat, lon].
  // Deliberately a short list so labels stay legible at globe scale.
  var LABELS = [
    ['Canada', 56, -106], ['United States', 39, -98], ['Mexico', 23, -102],
    ['Brazil', -10, -53], ['Argentina', -38, -64], ['Chile', -33, -71],
    ['Peru', -9, -75], ['Colombia', 4, -73],
    ['United Kingdom', 54, -2], ['France', 47, 2], ['Spain', 40, -4],
    ['Germany', 51, 10], ['Italy', 43, 12], ['Poland', 52, 19],
    ['Ukraine', 49, 32], ['Turkey', 39, 35], ['Russia', 61, 90],
    ['Egypt', 27, 30], ['Nigeria', 9, 8], ['Ethiopia', 9, 40],
    ['Kenya', 1, 38], ['South Africa', -29, 25], ['Algeria', 28, 2],
    ['Saudi Arabia', 24, 45], ['Iran', 32, 54], ['India', 21, 78],
    ['China', 35, 105], ['Mongolia', 47, 105], ['Japan', 37, 138],
    ['Indonesia', -3, 118], ['Australia', -25, 134], ['New Zealand', -42, 173]
  ];

  function rad(deg) { return deg * Math.PI / 180; }
  function deg(r) { return r * 180 / Math.PI; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  /* ---------- motion tuning (pure helpers, unit-tested) ----------
   * All smoothing is exponential in elapsed time, so motion feels the
   * same at 60Hz, 120Hz, or when pointer events arrive in bursts. */
  var CAM_MIN_DIST = 1.05; // 0.05R altitude, matching the artifact build
  var CAM_MAX_DIST = 4.6;

  // Fraction of the remaining gap to close over dt seconds for a
  // first-order lag with time constant tau.
  function dampFactor(dt, tau) {
    if (dt <= 0) return 0;
    return 1 - Math.exp(-dt / tau);
  }

  // Drag sensitivity multiplier vs camera distance. At the default
  // distance a full-width drag spins ~180deg; zoomed in, the same drag
  // must move the ground under the finger by a similar screen amount,
  // so sensitivity scales down with altitude instead of staying fixed
  // (fixed sensitivity at deep zoom was the main "jumpy" complaint).
  function dragScaleForDistance(dist) {
    return clamp((dist - 1) / 1.9, 0.035, 1);
  }

  // Latitude span (degrees) for the high-resolution detail patch at a
  // given camera distance: roughly 2.2x the visible height, so panning
  // a little doesn't immediately run off the patch edge.
  function detailSpanDeg(dist) {
    var visible = 2 * deg(Math.atan(Math.tan(rad(21)) * Math.max(0.01, dist - 1)));
    return clamp(visible * 2.2, 3, 72);
  }

  function latLonToVec3(lat, lon, radius) {
    var r = radius == null ? R : radius;
    var phi = rad(90 - lat);
    var theta = rad(lon + 180);
    return new THREE.Vector3(
      -r * Math.sin(phi) * Math.cos(theta),
      r * Math.cos(phi),
      r * Math.sin(phi) * Math.sin(theta)
    );
  }

  function vec3ToLatLon(v) {
    var r = v.length() || 1;
    var lat = deg(Math.asin(clamp(v.y / r, -1, 1)));
    var lon = deg(Math.atan2(-v.z, v.x));
    if (lon < -180) lon += 360;
    if (lon >= 180) lon -= 360;
    return { lat: lat, lon: lon };
  }

  // Quaternion that centers (lat, lon) facing the camera (+Z) with north up.
  // Derived in the header mapping: R = Rx(lat) * Ry(-90 - lon).
  function northUpQuaternion(lat, lon) {
    var qx = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), rad(lat));
    var qy = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rad(-90 - lon));
    return qx.multiply(qy);
  }

  function makePin(color) {
    var group = new THREE.Group();
    var mat = new THREE.MeshBasicMaterial({ color: color });
    // Cone tip seated on the surface, head above it, ring flat on the surface.
    var cone = new THREE.Mesh(new THREE.ConeGeometry(0.016, 0.055, 24), mat);
    cone.rotation.x = Math.PI; // point down toward the surface
    cone.position.y = 0.0275;
    var head = new THREE.Mesh(new THREE.SphereGeometry(0.02, 24, 18), mat);
    head.position.y = 0.062;
    var ring = new THREE.Mesh(
      new THREE.RingGeometry(0.02, 0.028, 40),
      new THREE.MeshBasicMaterial({
        color: color, transparent: true, opacity: 0.9,
        side: THREE.DoubleSide, depthWrite: false
      })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.002;
    group.add(cone, head, ring);
    group.userData.ring = ring;
    return group;
  }

  function placePin(pin, lat, lon) {
    var pos = latLonToVec3(lat, lon, R * 1.001);
    pin.position.copy(pos);
    pin.quaternion.setFromUnitVectors(
      new THREE.Vector3(0, 1, 0), pos.clone().normalize()
    );
  }

  function makeLabelSprite(text) {
    var scale = 2; // supersample for crisp text
    var fontPx = 30 * scale;
    var canvas = document.createElement('canvas');
    var ctx = canvas.getContext('2d');
    ctx.font = '700 ' + fontPx + 'px -apple-system, "Segoe UI", Roboto, sans-serif';
    var w = Math.ceil(ctx.measureText(text).width) + 16 * scale;
    var h = 40 * scale;
    canvas.width = w;
    canvas.height = h;
    ctx = canvas.getContext('2d');
    ctx.font = '700 ' + fontPx + 'px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 6 * scale;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, w / 2, h / 2);
    var texture = new THREE.CanvasTexture(canvas);
    texture.minFilter = THREE.LinearFilter;
    var material = new THREE.SpriteMaterial({
      map: texture, transparent: true, opacity: 0, depthWrite: false
    });
    var sprite = new THREE.Sprite(material);
    var height = 0.045;
    sprite.scale.set(height * (w / h), height, 1);
    return sprite;
  }

  function create(container, options) {
    options = options || {};
    var onPin = typeof options.onPin === 'function' ? options.onPin : function () {};

    if (typeof THREE === 'undefined') {
      throw new Error('Three.js failed to load.');
    }

    var renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    if ('outputEncoding' in renderer && THREE.sRGBEncoding) {
      renderer.outputEncoding = THREE.sRGBEncoding;
    }
    container.appendChild(renderer.domElement);
    var canvas = renderer.domElement;

    var scene = new THREE.Scene();
    var camera = new THREE.PerspectiveCamera(42, 1, 0.01, 100);
    var camDist = 2.9;
    var camDistTarget = 2.9; // zoom eases toward this every frame
    var CAM_MIN = CAM_MIN_DIST, CAM_MAX = CAM_MAX_DIST;
    camera.position.set(0, 0, camDist);

    scene.add(new THREE.AmbientLight(0xffffff, 0.95));
    var sun = new THREE.DirectionalLight(0xffffff, 0.55);
    sun.position.set(4, 2, 3);
    scene.add(sun);

    // Subtle starfield behind the globe.
    (function stars() {
      var n = 700, pos = new Float32Array(n * 3);
      for (var i = 0; i < n; i++) {
        var v = new THREE.Vector3(
          Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1
        ).normalize().multiplyScalar(30 + Math.random() * 20);
        pos.set([v.x, v.y, v.z], i * 3);
      }
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      scene.add(new THREE.Points(geo, new THREE.PointsMaterial({
        color: 0x8fa3d9, size: 0.09, transparent: true, opacity: 0.7,
        depthWrite: false
      })));
    })();

    var world = new THREE.Group(); // everything glued to the surface
    scene.add(world);
    world.quaternion.copy(northUpQuaternion(22, -30)); // Atlantic view

    var earthMat = new THREE.MeshPhongMaterial({
      color: 0x2b5ea7, shininess: 8, specular: new THREE.Color(0x222222)
    });
    var earth = new THREE.Mesh(new THREE.SphereGeometry(R, 96, 96), earthMat);
    world.add(earth);

    // Atmosphere rim (fades out at deep zoom, when the camera is
    // inside it and it would just wash over the surface).
    var atmoMat = new THREE.MeshBasicMaterial({
      color: 0x4d7dd1, transparent: true, opacity: 0.14,
      side: THREE.BackSide, depthWrite: false
    });
    var atmo = new THREE.Mesh(new THREE.SphereGeometry(R * 1.025, 64, 64), atmoMat);
    scene.add(atmo);

    function loadTexture(urls, apply) {
      if (!urls.length) return;
      new THREE.TextureLoader().load(urls[0], function (tex) {
        if (THREE.sRGBEncoding) tex.encoding = THREE.sRGBEncoding;
        tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
        apply(tex);
      }, undefined, function () { loadTexture(urls.slice(1), apply); });
    }
    loadTexture(TEXTURE_URLS, function (tex) {
      earthMat.map = tex;
      earthMat.color.set(0xffffff);
      earthMat.needsUpdate = true;
    });
    loadTexture(BUMP_URLS, function (tex) {
      earthMat.bumpMap = tex;
      earthMat.bumpScale = 0.6;
      earthMat.needsUpdate = true;
    });

    /* ---------- reveal overlay: graticule + borders + labels ---------- */
    var overlay = new THREE.Group();
    overlay.visible = false;
    world.add(overlay);
    var overlayMats = []; // {mat, max} for fading
    var overlayOpacity = 0, overlayTarget = 0;
    function applyOverlayOpacity() {
      overlay.visible = overlayOpacity > 0.001;
      overlayMats.forEach(function (entry) {
        entry.mat.opacity = entry.max * overlayOpacity;
      });
    }
    // Hiding is instant (spec: borders/labels vanish for the next
    // guess); only the fade-in is animated.
    function hideOverlayInstant() {
      overlayTarget = 0;
      overlayOpacity = 0;
      applyOverlayOpacity();
    }

    function overlayMaterial(color, maxOpacity) {
      var m = new THREE.LineBasicMaterial({
        color: color, transparent: true, opacity: 0, depthWrite: false
      });
      overlayMats.push({ mat: m, max: maxOpacity });
      return m;
    }

    // Graticule every 20 degrees, generated locally (no fetch needed).
    (function graticule() {
      var pts = [];
      var step = 2; // degrees per segment along each line
      var lat, lon;
      for (lat = -80; lat <= 80; lat += 20) {
        for (lon = -180; lon < 180; lon += step) {
          pts.push(latLonToVec3(lat, lon, R * 1.002), latLonToVec3(lat, lon + step, R * 1.002));
        }
      }
      for (lon = -180; lon < 180; lon += 20) {
        for (lat = -90; lat < 90; lat += step) {
          pts.push(latLonToVec3(lat, lon, R * 1.002), latLonToVec3(lat + step, lon, R * 1.002));
        }
      }
      var geo = new THREE.BufferGeometry().setFromPoints(pts);
      overlay.add(new THREE.LineSegments(geo, overlayMaterial(0xffffff, 0.22)));
    })();

    // Country labels (sprites; depth-tested so the far side stays hidden).
    var labelSprites = [];
    LABELS.forEach(function (entry) {
      var sprite = makeLabelSprite(entry[0]);
      sprite.position.copy(latLonToVec3(entry[1], entry[2], R * 1.012));
      sprite.userData.baseScale = sprite.scale.clone();
      overlayMats.push({ mat: sprite.material, max: 0.95 });
      overlay.add(sprite);
      labelSprites.push(sprite);
    });

    // Borders: fetched lazily in the background; the game never blocks on it.
    var bordersState = 'idle'; // idle | loading | done | failed
    function loadBorders() {
      if (bordersState === 'loading' || bordersState === 'done') return;
      if (typeof topojson === 'undefined' || typeof fetch === 'undefined') {
        bordersState = 'failed';
        return;
      }
      bordersState = 'loading';
      fetch(BORDERS_URL)
        .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
        .then(function (topology) {
          var mesh = topojson.mesh(topology, topology.objects.countries);
          var pts = [];
          mesh.coordinates.forEach(function (line) {
            for (var i = 0; i + 1 < line.length; i++) {
              // Skip antimeridian jumps (Russia/Fiji wrap) that would streak
              // a straight chord across the globe.
              if (Math.abs(line[i][0] - line[i + 1][0]) > 180) continue;
              pts.push(
                latLonToVec3(line[i][1], line[i][0], R * 1.0035),
                latLonToVec3(line[i + 1][1], line[i + 1][0], R * 1.0035)
              );
            }
          });
          var geo = new THREE.BufferGeometry().setFromPoints(pts);
          var mat = overlayMaterial(0xffd97a, 0.85);
          // If the reveal already faded in before borders arrived, match it.
          mat.opacity = 0.85 * overlayOpacity;
          overlay.add(new THREE.LineSegments(geo, mat));
          bordersState = 'done';
        })
        .catch(function () { bordersState = 'failed'; });
    }
    // Warm the cache after first paint so the first reveal already has borders.
    if ('requestIdleCallback' in window) requestIdleCallback(loadBorders, { timeout: 4000 });
    else setTimeout(loadBorders, 1500);

    /* ---------- deep-zoom detail patch ----------
     * The base texture is 4096px across (~9.8 km/px at the equator),
     * which is mush at the 0.05R zoom floor. The artifact build ships
     * lazy detail tiles; a static GitHub Pages build can't push binary
     * tiles through this repo's tooling, so instead, when zoomed in,
     * we drape one spherical patch textured from NASA GIBS WMS
     * (Blue Marble shaded relief/bathymetry, 500m source) covering
     * ~2.2x the visible area at 1024px. At the zoom floor that's
     * roughly 0.5 km/px — sharper than the artifact's tiles. The patch
     * is refreshed (debounced) when the view center or zoom moves
     * materially; the old patch stays up until the new one loads, and
     * any failure silently leaves the base texture. One patch at a
     * time, disposed on replace, so memory stays bounded. */
    var GIBS_WMS = 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi' +
      '?SERVICE=WMS&REQUEST=GetMap&VERSION=1.3.0&CRS=EPSG:4326' +
      '&WIDTH=1024&HEIGHT=1024&FORMAT=image/jpeg' +
      '&LAYERS=BlueMarble_ShadedRelief_Bathymetry&BBOX=';
    var detailPatch = null;       // THREE.Mesh or null
    var detailCenter = null;      // {lat, lon} the patch was built for
    var detailSpan = 0;           // latitude span in degrees
    var detailRequestKey = '';    // key of the in-flight / last request
    var detailRetryAfter = 0;     // timestamp; back off after failures
    var lastDetailCheck = 0;

    function viewCenterLatLon() {
      var facingLocal = new THREE.Vector3(0, 0, 1)
        .applyQuaternion(world.quaternion.clone().invert());
      return vec3ToLatLon(facingLocal);
    }

    function buildPatchGeometry(lat0, lat1, lon0, lon1) {
      var SEG_X = 56, SEG_Y = 40;
      var positions = [], normals = [], uvs = [], indices = [];
      for (var j = 0; j <= SEG_Y; j++) {
        var lat = lat0 + (lat1 - lat0) * (j / SEG_Y);
        for (var i = 0; i <= SEG_X; i++) {
          var lon = lon0 + (lon1 - lon0) * (i / SEG_X);
          var p = latLonToVec3(lat, lon, R * 1.0012);
          positions.push(p.x, p.y, p.z);
          var n = p.clone().normalize();
          normals.push(n.x, n.y, n.z);
          uvs.push(i / SEG_X, j / SEG_Y);
        }
      }
      for (var y = 0; y < SEG_Y; y++) {
        for (var x = 0; x < SEG_X; x++) {
          var a = y * (SEG_X + 1) + x, b = a + 1, c = a + SEG_X + 1, d = c + 1;
          indices.push(a, c, b, b, c, d);
        }
      }
      var geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      return geo;
    }

    function updateDetailPatch(now) {
      if (now - lastDetailCheck < 200) return;
      lastDetailCheck = now;
      if (camDist > 2.05 || now < detailRetryAfter) return;
      var center = viewCenterLatLon();
      var spanLat = detailSpanDeg(camDist);
      if (detailCenter && detailSpan > 0) {
        var dLat = center.lat - detailCenter.lat;
        var dLon = (center.lon - detailCenter.lon) *
          Math.cos(rad(clamp(center.lat, -80, 80)));
        var moved = Math.hypot(dLat, dLon);
        var ratio = spanLat / detailSpan;
        if (moved < detailSpan * 0.26 && ratio > 0.72 && ratio < 1.38) return;
      }
      var spanLon = Math.min(170, spanLat * Math.max(0.6, camera.aspect) /
        Math.max(0.35, Math.cos(rad(clamp(center.lat, -80, 80)))));
      var lat0 = clamp(center.lat - spanLat / 2, -88, 88);
      var lat1 = clamp(center.lat + spanLat / 2, -88, 88);
      var lon0 = center.lon - spanLon / 2;
      // Shift the window into [-180, 180] for the WMS bbox; the patch
      // geometry uses the same shifted longitudes (latLonToVec3 is
      // periodic, so placement is unchanged).
      while (lon0 < -180) lon0 += 360;
      while (lon0 + spanLon > 180) lon0 -= 360;
      if (lon0 < -180) { lon0 = -180; spanLon = Math.min(spanLon, 360); }
      var lon1 = lon0 + spanLon;
      var key = [lat0, lon0, lat1, lon1].map(function (v) {
        return v.toFixed(2);
      }).join(',');
      if (key === detailRequestKey) return;
      detailRequestKey = key;
      // EPSG:4326 in WMS 1.3.0 takes BBOX as lat,lon.
      var url = GIBS_WMS + lat0.toFixed(4) + ',' + lon0.toFixed(4) + ',' +
        lat1.toFixed(4) + ',' + lon1.toFixed(4);
      new THREE.TextureLoader().load(url, function (tex) {
        if (key !== detailRequestKey) { tex.dispose(); return; }
        if (THREE.sRGBEncoding) tex.encoding = THREE.sRGBEncoding;
        tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
        var mesh = new THREE.Mesh(
          buildPatchGeometry(lat0, lat1, lon0, lon1),
          new THREE.MeshPhongMaterial({
            map: tex, shininess: 8, specular: new THREE.Color(0x222222),
            transparent: true, opacity: 0,
            polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2
          })
        );
        if (detailPatch) {
          world.remove(detailPatch);
          detailPatch.geometry.dispose();
          if (detailPatch.material.map) detailPatch.material.map.dispose();
          detailPatch.material.dispose();
        }
        detailPatch = mesh;
        detailCenter = center;
        detailSpan = spanLat;
        world.add(mesh);
      }, undefined, function () {
        if (key === detailRequestKey) detailRequestKey = '';
        detailRetryAfter = performance.now() + 30000;
      });
    }

    /* ---------- pins + arc ---------- */
    var guessPin = makePin(GUESS_COLOR);
    guessPin.visible = false;
    world.add(guessPin);
    var targetPin = makePin(TARGET_COLOR);
    targetPin.visible = false;
    world.add(targetPin);
    var arcMesh = null;

    function buildArc(a, b) {
      clearArc();
      var va = latLonToVec3(a.lat, a.lon, R).normalize();
      var vb = latLonToVec3(b.lat, b.lon, R).normalize();
      var angle = va.angleTo(vb);
      if (angle < 0.0005) return;
      var lift = Math.min(0.38, 0.06 + angle * 0.22);
      var points = [];
      var SEG = 72;
      for (var i = 0; i <= SEG; i++) {
        var t = i / SEG;
        var p;
        if (angle > Math.PI - 0.01) {
          // Near-antipodal: slerp axis is unstable; route over a pole-ish path.
          p = va.clone().lerp(vb, t);
          if (p.lengthSq() < 1e-6) p.set(0, 1, 0);
          p.normalize();
        } else {
          p = new THREE.Vector3()
            .addScaledVector(va, Math.sin((1 - t) * angle) / Math.sin(angle))
            .addScaledVector(vb, Math.sin(t * angle) / Math.sin(angle));
        }
        p.multiplyScalar(R * (1.004 + lift * Math.sin(Math.PI * t)));
        points.push(p);
      }
      var curve = new THREE.CatmullRomCurve3(points);
      arcMesh = new THREE.Mesh(
        new THREE.TubeGeometry(curve, 96, 0.0045, 8, false),
        new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 })
      );
      world.add(arcMesh);
    }
    function clearArc() {
      if (!arcMesh) return;
      world.remove(arcMesh);
      arcMesh.geometry.dispose();
      arcMesh.material.dispose();
      arcMesh = null;
    }

    /* ---------- camera / orientation animation ---------- */
    var anim = null; // {fromQ, toQ, fromD, toD, start, dur}
    function animateTo(quaternion, distance, durMs) {
      anim = {
        fromQ: world.quaternion.clone(),
        toQ: quaternion.clone(),
        fromD: camDist,
        toD: clamp(distance, CAM_MIN, CAM_MAX),
        start: performance.now(),
        dur: durMs == null ? 900 : durMs
      };
      camDistTarget = anim.toD;
      inertia.active = false;
      pendingRot.identity();
    }
    function focusOn(lat, lon, distance) {
      animateTo(northUpQuaternion(lat, lon), distance == null ? camDistTarget : distance);
    }
    function frameBoth(a, b) {
      var va = latLonToVec3(a.lat, a.lon, R).normalize();
      var vb = latLonToVec3(b.lat, b.lon, R).normalize();
      var mid = va.clone().add(vb);
      if (mid.lengthSq() < 1e-6) mid.set(0, 1, 0); // antipodal: any midpoint
      mid.normalize();
      var center = vec3ToLatLon(mid);
      var sep = va.angleTo(vb); // radians
      var half = sep / 2 + rad(14); // margin so pins aren't on the rim
      var vFov = rad(camera.fov);
      var hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
      var fit = Math.min(vFov, hFov);
      var dist = clamp((Math.sin(half) + 0.12) / Math.tan(fit / 2), 1.9, CAM_MAX);
      // Never zoom in tighter than needed to see the whole arc comfortably
      // for close guesses; keep at least a regional view.
      if (sep < rad(25)) dist = Math.max(dist, 2.1);
      animateTo(northUpQuaternion(center.lat, center.lon), dist, 1100);
    }

    /* ---------- interaction ----------
     * Movement model: pointer events never rotate the globe directly.
     * They accumulate into pendingRot / camDistTarget, and the render
     * loop eases toward those targets with time-based exponential
     * damping. That removes the old jumpiness, which came from
     * (a) applying each pointermove as an instant step, (b) drag
     * sensitivity that ignored zoom level, (c) inertia speed measured
     * in radians-per-event and decayed per frame (so fling strength
     * depended on event rate and refresh rate), and (d) instant
     * zoom steps from wheel/pinch/buttons. */
    var pinEnabled = true;
    var TAP_MAX_PX = 6;
    var FLING_MIN_PX = 10;
    var pointers = new Map();
    var dragDist = 0, downTime = 0, lastX = 0, lastY = 0;
    var downX = 0, downY = 0, dragActive = false;
    var pinchDist = 0, twistAngle = 0, pinchCx = 0, pinchCy = 0;
    var multiTouch = false;
    var pendingRot = new THREE.Quaternion(); // rotation queued by input
    var inertia = { active: false, axis: new THREE.Vector3(0, 1, 0), speed: 0 }; // rad/s
    var velAxis = new THREE.Vector3(0, 1, 0), velSpeed = 0, lastMoveTime = 0;

    function queueRotation(q) { pendingRot.premultiply(q); }

    function rotateBy(dx, dy) {
      // Trackball around camera axes, sensitivity scaled by altitude
      // so the ground tracks the finger at any zoom.
      var k = Math.PI / Math.max(240, container.clientWidth || 360) *
        dragScaleForDistance(camDistTarget);
      var q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), dx * k);
      var q2 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), dy * k);
      q.multiply(q2);
      queueRotation(q);
      // Smoothed angular velocity (rad/s) for the release fling.
      var angle = 2 * Math.acos(clamp(Math.abs(q.w), -1, 1));
      var now = performance.now();
      var dtMove = clamp((now - lastMoveTime) / 1000, 0.008, 0.1);
      lastMoveTime = now;
      if (angle > 0.00001) {
        var axis = new THREE.Vector3(q.x, q.y, q.z);
        if (axis.lengthSq() > 1e-12) {
          axis.normalize();
          if (q.w < 0) axis.negate();
          if (velSpeed > 0 && axis.dot(velAxis) < 0) axis.negate();
          velAxis.lerp(axis, 0.4).normalize();
          velSpeed = Math.min(7, velSpeed * 0.6 + (angle / dtMove) * 0.4);
        }
      }
    }
    function rollBy(dAngle) {
      queueRotation(new THREE.Quaternion()
        .setFromAxisAngle(new THREE.Vector3(0, 0, 1), dAngle));
    }
    function zoomBy(factor) {
      camDistTarget = clamp(camDistTarget * factor, CAM_MIN, CAM_MAX);
      anim = null;
    }

    var raycaster = new THREE.Raycaster();
    function pickLatLon(clientX, clientY) {
      var rect = canvas.getBoundingClientRect();
      var ndc = new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        -((clientY - rect.top) / rect.height) * 2 + 1
      );
      raycaster.setFromCamera(ndc, camera);
      var hits = raycaster.intersectObject(earth);
      if (!hits.length) return null;
      var local = world.worldToLocal(hits[0].point.clone());
      return vec3ToLatLon(local);
    }

    canvas.addEventListener('pointerdown', function (e) {
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      anim = null;
      inertia.active = false;
      pendingRot.identity(); // grabbing the globe stops it dead
      velSpeed = 0;
      lastMoveTime = performance.now();
      if (pointers.size === 1) {
        dragDist = 0;
        dragActive = false;
        downTime = performance.now();
        downX = lastX = e.clientX;
        downY = lastY = e.clientY;
        multiTouch = false;
      } else if (pointers.size === 2) {
        multiTouch = true;
        var p = Array.from(pointers.values());
        pinchDist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
        twistAngle = Math.atan2(p[1].y - p[0].y, p[1].x - p[0].x);
        pinchCx = (p[0].x + p[1].x) / 2;
        pinchCy = (p[0].y + p[1].y) / 2;
      }
    });

    function handleMove(e) {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        var dx = e.clientX - lastX, dy = e.clientY - lastY;
        lastX = e.clientX; lastY = e.clientY;
        dragDist += Math.hypot(dx, dy);
        if (!dragActive) {
          // Still within tap slop: don't rotate yet, but when the
          // gesture does become a drag, apply the whole displacement
          // from touch-down so there's no dead zone then a jump.
          if (Math.hypot(e.clientX - downX, e.clientY - downY) <= TAP_MAX_PX) return;
          dragActive = true;
          rotateBy(e.clientX - downX, e.clientY - downY);
        } else {
          rotateBy(dx, dy);
        }
      } else if (pointers.size === 2) {
        var p = Array.from(pointers.values());
        var d = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
        var a = Math.atan2(p[1].y - p[0].y, p[1].x - p[0].x);
        var cx = (p[0].x + p[1].x) / 2, cy = (p[0].y + p[1].y) / 2;
        if (pinchDist > 0 && d > 0) zoomBy(pinchDist / d);
        var da = a - twistAngle;
        if (da > Math.PI) da -= 2 * Math.PI;
        if (da < -Math.PI) da += 2 * Math.PI;
        rollBy(-da);
        // Two-finger drag also pans, so pinch-zooming toward a spot
        // doesn't fight a stationary center.
        rotateBy(cx - pinchCx, cy - pinchCy);
        pinchDist = d;
        twistAngle = a;
        pinchCx = cx; pinchCy = cy;
      }
    }
    canvas.addEventListener('pointermove', function (e) {
      // Process coalesced sub-events so fast flicks keep their shape
      // instead of collapsing into a few coarse steps.
      var events = (typeof e.getCoalescedEvents === 'function')
        ? e.getCoalescedEvents() : null;
      if (events && events.length) events.forEach(handleMove);
      else handleMove(e);
    });

    function endPointer(e) {
      var wasSingle = pointers.size === 1 && pointers.has(e.pointerId);
      pointers.delete(e.pointerId);
      if (pointers.size === 1) {
        var p = Array.from(pointers.values())[0];
        lastX = downX = p.x; lastY = downY = p.y;
        dragActive = true; // remainder of gesture is a drag, never a tap
        multiTouch = true;
      }
      if (e.type === 'pointerup' && wasSingle && !multiTouch) {
        var isTap = !dragActive && performance.now() - downTime < 500;
        if (isTap && pinEnabled) {
          var ll = pickLatLon(e.clientX, e.clientY);
          if (ll) {
            api.setGuessPin(ll.lat, ll.lon);
            onPin(ll.lat, ll.lon);
          }
        } else if (dragDist > FLING_MIN_PX &&
                   performance.now() - lastMoveTime < 120 && velSpeed > 0.25) {
          inertia.axis.copy(velAxis);
          inertia.speed = velSpeed; // rad/s, decayed by time in tick()
          inertia.active = true;
        }
      }
      if (pointers.size === 0) multiTouch = false;
    }
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);
    canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1);
      zoomBy(Math.exp(clamp(delta * 0.0012, -0.35, 0.35)));
    }, { passive: false });

    /* ---------- resize + render loop ---------- */
    function resize() {
      var w = container.clientWidth, h = container.clientHeight;
      if (!w || !h) return;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    if ('ResizeObserver' in window) new ResizeObserver(resize).observe(container);
    window.addEventListener('resize', resize);
    resize();

    var raf = 0;
    var lastTick = performance.now();
    var IDENTITY_Q = new THREE.Quaternion();
    function tick(now) {
      raf = requestAnimationFrame(tick);
      var dt = clamp((now - lastTick) / 1000, 0.001, 0.05);
      lastTick = now;
      if (anim) {
        var t = clamp((now - anim.start) / anim.dur, 0, 1);
        var e = 1 - Math.pow(1 - t, 3); // easeOutCubic
        world.quaternion.slerpQuaternions(anim.fromQ, anim.toQ, e);
        camDist = anim.fromD + (anim.toD - anim.fromD) * e;
        camDistTarget = camDist;
        if (t >= 1) anim = null;
      } else {
        // Ease queued drag rotation in (tau ~45ms: responsive, but
        // pointer-event bursts are absorbed instead of stepping).
        var pendingAngle = 2 * Math.acos(clamp(Math.abs(pendingRot.w), -1, 1));
        if (pendingAngle > 0.00001) {
          var step = IDENTITY_Q.clone().slerp(pendingRot, dampFactor(dt, 0.045));
          world.quaternion.premultiply(step);
          pendingRot.multiply(step.clone().invert());
        } else {
          pendingRot.identity();
        }
        if (inertia.active && pointers.size === 0) {
          var q = new THREE.Quaternion()
            .setFromAxisAngle(inertia.axis, inertia.speed * dt);
          world.quaternion.premultiply(q);
          inertia.speed *= Math.exp(-dt / 0.5);
          if (inertia.speed < 0.03) inertia.active = false;
        }
        // Zoom glides to its target instead of stepping.
        camDist += (camDistTarget - camDist) * dampFactor(dt, 0.09);
        if (Math.abs(camDistTarget - camDist) < 0.0005) camDist = camDistTarget;
      }
      // Overlay fade-in on reveal (time-based). Hiding snaps to 0 in
      // hideOverlayInstant(), so this only animates upward.
      if (overlayOpacity !== overlayTarget) {
        overlayOpacity += clamp(overlayTarget - overlayOpacity, -dt * 2.5, dt * 1.8);
        applyOverlayOpacity();
      }
      // Deep-zoom cosmetics: atmosphere and bump fade out, pins and
      // labels shrink with altitude so they don't cover the target.
      atmoMat.opacity = 0.14 * clamp((camDist - 1.08) / 0.5, 0, 1);
      if (earthMat.bumpMap) {
        earthMat.bumpScale = 0.6 * clamp((camDist - 1.05) / 0.8, 0.12, 1);
      }
      var pinScale = clamp((camDist - 0.92) / 1.98, 0.07, 1);
      guessPin.scale.setScalar(pinScale);
      targetPin.scale.setScalar(pinScale);
      var labelScale = clamp((camDist - 0.9) / 2, 0.12, 1);
      labelSprites.forEach(function (sprite) {
        var b = sprite.userData.baseScale;
        sprite.scale.set(b.x * labelScale, b.y * labelScale, 1);
      });
      // Detail patch: request/refresh when zoomed, fade by distance.
      updateDetailPatch(now);
      if (detailPatch) {
        var targetOpacity = camDist < 1.95 ? 0.97 : 0;
        var mat = detailPatch.material;
        mat.opacity += (targetOpacity - mat.opacity) * dampFactor(dt, 0.18);
        detailPatch.visible = mat.opacity > 0.01;
      }
      // Gentle pulse on the target ring.
      if (targetPin.visible) {
        var s = 1 + 0.35 * (0.5 + 0.5 * Math.sin(now * 0.005));
        targetPin.userData.ring.scale.set(s, s, 1);
      }
      camera.near = clamp((camDist - 1) * 0.2, 0.002, 0.1);
      camera.updateProjectionMatrix();
      camera.position.z = camDist;
      camera.lookAt(0, 0, 0);
      renderer.render(scene, camera);
    }
    raf = requestAnimationFrame(tick);

    /* ---------- public API ---------- */
    var api = {
      setPinEnabled: function (enabled) { pinEnabled = !!enabled; },
      setGuessPin: function (lat, lon) {
        placePin(guessPin, lat, lon);
        guessPin.visible = true;
      },
      clearPins: function () {
        guessPin.visible = false;
        targetPin.visible = false;
        clearArc();
      },
      showReveal: function (guess, target) {
        api.setGuessPin(guess.lat, guess.lon);
        placePin(targetPin, target.lat, target.lon);
        targetPin.visible = true;
        buildArc(guess, target);
        loadBorders();
        overlayTarget = 1;
        frameBoth(guess, target);
      },
      hideReveal: function () {
        hideOverlayInstant();
        targetPin.visible = false;
        clearArc();
      },
      // Show borders/labels without pins/arc (e.g. end screen backdrop).
      setOverlayVisible: function (visible) {
        if (visible) {
          loadBorders();
          overlayTarget = 1;
        } else {
          hideOverlayInstant();
        }
      },
      focusOn: focusOn,
      resetView: function () { animateTo(northUpQuaternion(22, -30), 2.9); },
      northUp: function () {
        // Keep the same center point, remove roll/tilt.
        var facingLocal = new THREE.Vector3(0, 0, 1)
          .applyQuaternion(world.quaternion.clone().invert());
        var center = vec3ToLatLon(facingLocal);
        animateTo(northUpQuaternion(center.lat, center.lon), camDistTarget, 600);
      },
      zoomIn: function () { zoomBy(0.72); },
      zoomOut: function () { zoomBy(1.39); },
      bordersLoaded: function () { return bordersState === 'done'; },
      dispose: function () {
        cancelAnimationFrame(raf);
        renderer.dispose();
        if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
      }
    };
    return api;
  }

  window.TerradleGlobe = {
    create: create,
    latLonToVec3: latLonToVec3,
    vec3ToLatLon: vec3ToLatLon,
    northUpQuaternion: northUpQuaternion,
    motion: {
      CAM_MIN_DIST: CAM_MIN_DIST,
      CAM_MAX_DIST: CAM_MAX_DIST,
      dampFactor: dampFactor,
      dragScaleForDistance: dragScaleForDistance,
      detailSpanDeg: detailSpanDeg
    }
  };
})();
