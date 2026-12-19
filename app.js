const CLIENT_NAME = 'telemark-bussinfo';
const VEHICLES_HTTP_ENDPOINT = 'https://api.entur.io/realtime/v2/vehicles/graphql';
const VEHICLES_WS_ENDPOINT = 'wss://api.entur.io/realtime/v2/vehicles/subscriptions';
const JOURNEY_PLANNER_ENDPOINT = 'https://api.entur.io/journey-planner/v3/graphql';

const TELEMARK_CENTER = [9.06, 59.35];
const TELEMARK_ZOOM = 9.2;
const STALE_MS = 15 * 60 * 1000;
const JOURNEY_CACHE_MS = 25 * 1000;
const STOPS_MIN_ZOOM = 12;

const BBOX_ARG = 'boundingBox: { minLat: 58.65, maxLat: 60.25, minLon: 7.30, maxLon: 10.25 }';

const MAP_STYLES = {
  dark: 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
  light: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json'
};

const VEHICLE_FIELDS = `
  vehicleId
  lastUpdated
  mode
  monitored
  delay
  speed
  bearing
  location {
    latitude
    longitude
  }
  line {
    lineRef
    lineName
    publicCode
  }
  serviceJourney {
    id
  }
`;

const VEHICLES_QUERY = `
  query TelemarkVehicles {
    vehicles(${BBOX_ARG}) {
      ${VEHICLE_FIELDS}
    }
  }
`;

const VEHICLES_SUBSCRIPTION = `
  subscription TelemarkVehiclesSub {
    vehicles(${BBOX_ARG}) {
      ${VEHICLE_FIELDS}
    }
  }
`;

function buildServiceJourneyQuery(journeyId, dateStr) {
  return `
    query GetServiceJourney {
      serviceJourney(id: ${JSON.stringify(journeyId)}) {
        id
        line {
          id
          publicCode
          name
        }
        journeyPattern {
          pointsOnLink {
            points
          }
        }
        estimatedCalls(date: ${JSON.stringify(dateStr)}) {
          realtime
          cancellation
          aimedArrivalTime
          expectedArrivalTime
          aimedDepartureTime
          expectedDepartureTime
          destinationDisplay {
            frontText
          }
          quay {
            id
            name
            publicCode
            latitude
            longitude
            stopPlace {
              id
              name
            }
          }
        }
      }
    }
  `;
}

function buildQuaysByBboxQuery(minLat, maxLat, minLon, maxLon) {
  return `
    query StopsInBbox {
      quaysByBbox(
        minimumLatitude: ${minLat.toFixed(5)},
        maximumLatitude: ${maxLat.toFixed(5)},
        minimumLongitude: ${minLon.toFixed(5)},
        maximumLongitude: ${maxLon.toFixed(5)}
      ) {
        id
        name
        publicCode
        latitude
        longitude
        stopPlace {
          id
          name
          latitude
          longitude
        }
        lines {
          id
          publicCode
          name
          transportMode
        }
      }
    }
  `;
}

function buildStopDeparturesQuery(stopPlaceId) {
  return `
    query StopDepartures {
      stopPlace(id: ${JSON.stringify(stopPlaceId)}) {
        id
        name
        latitude
        longitude
        quays {
          id
          publicCode
          lines {
            id
            publicCode
            name
            transportMode
          }
        }
        estimatedCalls(timeRange: 43200, numberOfDepartures: 40) {
          realtime
          cancellation
          aimedDepartureTime
          expectedDepartureTime
          destinationDisplay {
            frontText
          }
          quay {
            id
            publicCode
          }
          serviceJourney {
            id
            journeyPattern {
              line {
                id
                publicCode
                name
                transportMode
              }
            }
          }
        }
      }
    }
  `;
}

function buildLineRouteQuery(lineId) {
  return `
    query LineRoute {
      line(id: ${JSON.stringify(lineId)}) {
        id
        publicCode
        name
        journeyPatterns {
          id
          name
          directionType
          pointsOnLink {
            points
          }
          quays {
            id
            name
            publicCode
            latitude
            longitude
            stopPlace {
              id
              name
            }
          }
        }
      }
    }
  `;
}

// State
const vehicles = new Map(); // key -> { data, marker, el, arrowWrap, badge, prevGps, calcSpeedKmh }
const journeyCache = new Map(); // journeyId -> { fetchedAt, data }
const lineRouteCache = new Map(); // lineId -> { fetchedAt, data }
const loadedStops = new Map(); // stopPlaceId -> { id, name, lat, lon, lines: Map }

let selectedId = null; // selected bus key
let followSelected = false;
let isolateSelected = false;
let activeJourney = null; // bus mode: { journeyId, lineCoords, cumDist, calls, stopChainage, nextStopIndex, lastBusS, destination }
let selectedStopIndex = null;
let journeyRefreshTimer = null;

// Stop mode state
let stopsVisible = true;
let stopsFetchTimer = null;
let activeStop = null; // { id, name, lat, lon, lines: [], calls: [], filterLineId: null, previewJourneyId: null, previewLinePatterns: [], previewPatternIdx: 0 }
let stopRefreshTimer = null;
let routePreview = null; // { lineCoords, stops: [{ id, name, lat, lon, status }], label }

let stopPopup = null;
let userMarker = null;
let ws = null;
let wsConnected = false;
let pollTimer = null;
let reconnectTimer = null;
let currentTheme = localStorage.getItem('bussinfo-theme') || 'dark';

// DOM elements
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const errorBanner = document.getElementById('error-banner');
const themeBtn = document.getElementById('theme-btn');
const stopsToggleBtn = document.getElementById('stops-toggle-btn');
const centerBtn = document.getElementById('center-btn');
const gpsBtn = document.getElementById('gps-btn');

const busSheet = document.getElementById('bus-sheet');
const sheetBody = document.getElementById('sheet-body');
const sheetClose = document.getElementById('sheet-close');
const followBtn = document.getElementById('follow-btn');
const isolateBtn = document.getElementById('isolate-btn');
const sheetLine = document.getElementById('sheet-line');
const sheetName = document.getElementById('sheet-name');
const sheetSubline = document.getElementById('sheet-subline');
const sheetDelay = document.getElementById('sheet-delay');
const sheetUpdated = document.getElementById('sheet-updated');
const infoVehicleId = document.getElementById('info-vehicle-id');
const infoSpeed = document.getElementById('info-speed');
const infoBearing = document.getElementById('info-bearing');
const infoProgress = document.getElementById('info-progress');
const timelineStatus = document.getElementById('timeline-status');
const progressBarFill = document.getElementById('progress-bar-fill');
const selectedStopBanner = document.getElementById('selected-stop-banner');
const stopListEl = document.getElementById('stop-list');
const rawJson = document.getElementById('raw-json');

const stopSheet = document.getElementById('stop-sheet');
const stopSheetBody = document.getElementById('stop-sheet-body');
const stopSheetClose = document.getElementById('stop-sheet-close');
const stopSheetName = document.getElementById('stop-sheet-name');
const stopSheetSub = document.getElementById('stop-sheet-sub');
const stopLinesBar = document.getElementById('stop-lines-bar');
const routePreviewBar = document.getElementById('route-preview-bar');
const stopBoardStatus = document.getElementById('stop-board-status');
const departuresListEl = document.getElementById('departures-list');

function showError(msg) {
  if (!errorBanner) return;
  errorBanner.textContent = msg;
  errorBanner.classList.remove('hidden');
}

function hideError() {
  if (!errorBanner) return;
  errorBanner.classList.add('hidden');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

window.addEventListener('error', (e) => {
  if (e.filename && e.filename.includes('app.js')) {
    showError(`App-feil: ${e.message}`);
  }
});

// Apply saved theme
document.documentElement.setAttribute('data-theme', currentTheme);

// Init MapLibre
const map = new maplibregl.Map({
  container: 'map',
  style: MAP_STYLES[currentTheme],
  center: TELEMARK_CENTER,
  zoom: TELEMARK_ZOOM,
  attributionControl: true
});

function ensureMapLayers() {
  // 1. Background Farte bus stops
  if (!map.getSource('farte-stops')) {
    map.addSource('farte-stops', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    });
  }

  if (!map.getLayer('farte-stops-circles')) {
    map.addLayer({
      id: 'farte-stops-circles',
      type: 'circle',
      source: 'farte-stops',
      minzoom: STOPS_MIN_ZOOM,
      paint: {
        'circle-radius': [
          'case',
          ['==', ['get', 'selected'], true], 8,
          ['interpolate', ['linear'], ['zoom'], 12, 3.8, 15, 6]
        ],
        'circle-color': [
          'case',
          ['==', ['get', 'selected'], true], '#f59e0b',
          currentTheme === 'dark' ? '#1e293b' : '#ffffff'
        ],
        'circle-stroke-color': [
          'case',
          ['==', ['get', 'selected'], true], '#ffffff',
          '#38bdf8'
        ],
        'circle-stroke-width': [
          'case',
          ['==', ['get', 'selected'], true], 2.5,
          1.8
        ],
        'circle-opacity': 0.92
      }
    });
  }

  if (!map.getLayer('farte-stops-labels')) {
    map.addLayer({
      id: 'farte-stops-labels',
      type: 'symbol',
      source: 'farte-stops',
      minzoom: 14.3,
      layout: {
        'text-field': ['get', 'name'],
        'text-size': 11,
        'text-offset': [0, 1.2],
        'text-anchor': 'top',
        'text-max-width': 10
      },
      paint: {
        'text-color': currentTheme === 'dark' ? '#cbd5e1' : '#1e293b',
        'text-halo-color': currentTheme === 'dark' ? '#0f1115' : '#ffffff',
        'text-halo-width': 1.5
      }
    });
  }

  // 2. Active route line & stops
  if (!map.getSource('route-line')) {
    map.addSource('route-line', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    });
  }

  if (!map.getSource('route-stops')) {
    map.addSource('route-stops', {
      type: 'geojson',
      data: { type: 'FeatureCollection', features: [] }
    });
  }

  if (!map.getLayer('route-line-casing')) {
    map.addLayer({
      id: 'route-line-casing',
      type: 'line',
      source: 'route-line',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': currentTheme === 'dark' ? '#0b0e14' : '#ffffff',
        'line-width': 7.5,
        'line-opacity': 0.85
      }
    });
  }

  if (!map.getLayer('route-line-main')) {
    map.addLayer({
      id: 'route-line-main',
      type: 'line',
      source: 'route-line',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#3b82f6',
        'line-width': 4.5,
        'line-opacity': 0.95
      }
    });
  }

  if (!map.getLayer('route-stops-circles')) {
    map.addLayer({
      id: 'route-stops-circles',
      type: 'circle',
      source: 'route-stops',
      paint: {
        'circle-radius': [
          'match', ['get', 'status'],
          'selected', 8.5,
          'next', 7,
          'passed', 4,
          5.2
        ],
        'circle-color': [
          'match', ['get', 'status'],
          'selected', '#f59e0b',
          'next', '#22c55e',
          'passed', '#64748b',
          '#ffffff'
        ],
        'circle-stroke-color': [
          'match', ['get', 'status'],
          'passed', '#0f1115',
          'next', '#ffffff',
          'selected', '#ffffff',
          '#3b82f6'
        ],
        'circle-stroke-width': [
          'match', ['get', 'status'],
          'passed', 1.5,
          2.5
        ]
      }
    });
  }

  applyStopsVisibility();
}

function applyStopsVisibility() {
  if (!map.isStyleLoaded()) return;
  const vis = stopsVisible && !isolateSelected ? 'visible' : 'none';
  if (map.getLayer('farte-stops-circles')) {
    map.setLayoutProperty('farte-stops-circles', 'visibility', vis);
  }
  if (map.getLayer('farte-stops-labels')) {
    map.setLayoutProperty('farte-stops-labels', 'visibility', vis);
  }
}

map.on('style.load', () => {
  ensureMapLayers();
  renderStopsLayer();
  if (activeJourney) {
    renderBusRouteOnMap();
  } else if (routePreview) {
    renderPreviewRouteOnMap();
  }
  scheduleStopsFetch();
});

map.on('moveend', () => {
  scheduleStopsFetch();
});

// Cursor feedback
for (const layerId of ['route-stops-circles', 'farte-stops-circles']) {
  map.on('mouseenter', layerId, () => {
    map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', layerId, () => {
    map.getCanvas().style.cursor = '';
  });
}

// Unified map click handling (route stops > background stops > empty map)
map.on('click', (e) => {
  if (map.getLayer('route-stops-circles')) {
    const routeHits = map.queryRenderedFeatures(e.point, { layers: ['route-stops-circles'] });
    if (routeHits.length > 0) {
      const props = routeHits[0].properties || {};
      if (activeJourney && props.index !== undefined) {
        selectBusRouteStop(Number(props.index), false);
      } else if (routePreview && props.stopPlaceId) {
        openStopSheet(props.stopPlaceId, props.name, routeHits[0].geometry.coordinates);
      } else if (props.name) {
        showSimpleStopPopup(routeHits[0].geometry.coordinates, props.name, routePreview?.label || 'Holdeplass på ruta');
      }
      return;
    }
  }

  if (stopsVisible && !isolateSelected && map.getLayer('farte-stops-circles')) {
    const stopHits = map.queryRenderedFeatures(e.point, { layers: ['farte-stops-circles'] });
    if (stopHits.length > 0) {
      const props = stopHits[0].properties || {};
      if (props.id) {
        openStopSheet(props.id, props.name, stopHits[0].geometry.coordinates);
      }
      return;
    }
  }

  closeAllSheets();
});

map.on('dragstart', () => {
  if (followSelected) {
    followSelected = false;
    updateActionButtons();
  }
});

// Controls
themeBtn?.addEventListener('click', () => {
  currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('bussinfo-theme', currentTheme);
  document.documentElement.setAttribute('data-theme', currentTheme);
  map.setStyle(MAP_STYLES[currentTheme]);
});

stopsToggleBtn?.addEventListener('click', () => {
  stopsVisible = !stopsVisible;
  stopsToggleBtn.classList.toggle('active', stopsVisible);
  applyStopsVisibility();
  if (stopsVisible) scheduleStopsFetch();
});

centerBtn?.addEventListener('click', () => {
  followSelected = false;
  updateActionButtons();
  map.flyTo({ center: TELEMARK_CENTER, zoom: TELEMARK_ZOOM, duration: 700 });
});

gpsBtn?.addEventListener('click', () => {
  if (!navigator.geolocation) {
    showError('Nettleseren støtter ikke posisjon (GPS).');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      hideError();
      const lngLat = [pos.coords.longitude, pos.coords.latitude];
      if (!userMarker) {
        const el = document.createElement('div');
        el.className = 'user-dot';
        userMarker = new maplibregl.Marker({ element: el }).setLngLat(lngLat).addTo(map);
      } else {
        userMarker.setLngLat(lngLat);
      }
      followSelected = false;
      updateActionButtons();
      map.flyTo({ center: lngLat, zoom: 13.8, duration: 800 });
    },
    () => {
      showError('Fikk ikke tilgang til GPS-posisjonen din.');
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
});

sheetClose?.addEventListener('click', closeAllSheets);
stopSheetClose?.addEventListener('click', closeAllSheets);

followBtn?.addEventListener('click', () => {
  if (!selectedId) return;
  followSelected = !followSelected;
  updateActionButtons();
  const entry = vehicles.get(selectedId);
  if (followSelected && entry?.data?.location) {
    map.flyTo({
      center: [entry.data.location.longitude, entry.data.location.latitude],
      zoom: Math.max(map.getZoom(), 14),
      duration: 600
    });
  }
});

isolateBtn?.addEventListener('click', () => {
  if (!selectedId) return;
  isolateSelected = !isolateSelected;
  updateActionButtons();
  applyIsolation();
  applyStopsVisibility();
});

function updateActionButtons() {
  if (followBtn) {
    followBtn.classList.toggle('active', followSelected);
    followBtn.textContent = followSelected ? 'Følger buss' : 'Følg buss';
  }
  if (isolateBtn) {
    isolateBtn.classList.toggle('active', isolateSelected);
    isolateBtn.textContent = isolateSelected ? 'Vis alle busser' : 'Isoler buss';
  }
}

function applyIsolation() {
  for (const [key, entry] of vehicles.entries()) {
    const hide = isolateSelected && selectedId !== null && key !== selectedId;
    entry.el.classList.toggle('hidden-bus', hide);
  }
}

function updateStatusBar() {
  const count = vehicles.size;
  const modeLabel = wsConnected ? 'Live' : 'Oppdaterer';
  statusDot.className = 'status-dot ' + (wsConnected ? 'live' : '');
  statusText.textContent = `${modeLabel} · ${count} Farte-${count === 1 ? 'buss' : 'busser'}`;
}

// Math & Geo helpers
function parseTimestamp(val) {
  if (!val) return 0;
  if (typeof val === 'number') return val < 1e12 ? val * 1000 : val;
  if (/^\d+$/.test(String(val))) {
    const num = Number(val);
    return num < 1e12 ? num * 1000 : num;
  }
  const ms = Date.parse(val);
  return Number.isNaN(ms) ? 0 : ms;
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function segmentBearing(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const y = Math.sin(toRad(lon2 - lon1)) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(toRad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function buildCumDist(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    const d = haversineMeters(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
    cum.push(cum[i - 1] + d);
  }
  return cum;
}

function projectPointOnSegment(lat, lon, aLon, aLat, bLon, bLat) {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * cosLat;

  const ax = 0;
  const ay = 0;
  const bx = (bLon - aLon) * mPerDegLon;
  const by = (bLat - aLat) * mPerDegLat;
  const px = (lon - aLon) * mPerDegLon;
  const py = (lat - aLat) * mPerDegLat;

  const lenSq = bx * bx + by * by;
  let t = 0;
  if (lenSq > 0.0001) {
    t = Math.max(0, Math.min(1, (px * bx + py * by) / lenSq));
  }
  const projX = ax + t * bx;
  const projY = ay + t * by;
  const distM = Math.hypot(px - projX, py - projY);
  const segLenM = Math.sqrt(lenSq);

  return { distM, alongM: t * segLenM };
}

function computeStopChainage(coords, cumDist, calls) {
  if (!coords || coords.length < 2 || !calls.length) return [];
  const totalLen = cumDist[cumDist.length - 1] || 1;
  const result = [];
  let prevS = 0;

  for (let i = 0; i < calls.length; i++) {
    const q = calls[i].quay;
    if (!q || typeof q.latitude !== 'number' || typeof q.longitude !== 'number') {
      result.push(prevS);
      continue;
    }

    let bestScore = Infinity;
    let bestS = prevS;

    for (let k = 0; k < coords.length - 1; k++) {
      const segStartS = cumDist[k];
      const segEndS = cumDist[k + 1];

      // Keep stops progressing monotonically along route
      if (i > 0 && segEndS < prevS - 25) continue;
      if (i === 0 && totalLen > 2000 && segStartS > totalLen * 0.45) continue;

      const proj = projectPointOnSegment(
        q.latitude, q.longitude,
        coords[k][0], coords[k][1],
        coords[k + 1][0], coords[k + 1][1]
      );
      const s = segStartS + proj.alongM;

      // Tiny forward penalty prevents jumping to return leg on overlapping roads
      const forwardPenalty = i > 0 ? Math.max(0, s - prevS) * 0.008 : s * 0.004;
      const score = proj.distM + forwardPenalty;

      if (score < bestScore) {
        bestScore = score;
        bestS = s;
      }
    }

    const clampedS = i > 0 ? Math.max(prevS, bestS) : bestS;
    result.push(clampedS);
    prevS = clampedS;
  }

  return result;
}

function computeNextStopFromGps(journey, busData) {
  const { calls, lineCoords, cumDist, stopChainage } = journey;
  if (!calls.length) return -1;

  // Fallback to delay-adjusted schedule if geometry or GPS is missing
  const fallbackByTime = () => {
    const now = Date.now();
    const busDelayMs = typeof busData?.delay === 'number' ? busData.delay * 1000 : 0;
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      const dep = c.expectedDepartureTime || c.expectedArrivalTime;
      if (!dep) continue;
      let expectedMs = Date.parse(dep);
      if (!c.realtime && busDelayMs) expectedMs += busDelayMs;
      if (expectedMs >= now - 15000) return i;
    }
    return calls.length - 1;
  };

  if (!busData?.location || !lineCoords || lineCoords.length < 2 || stopChainage.length !== calls.length) {
    return fallbackByTime();
  }

  const { latitude: busLat, longitude: busLon } = busData.location;
  const busBearing = typeof busData.bearing === 'number' ? busData.bearing : null;
  const timeIdx = fallbackByTime();
  const timeHintS = stopChainage[Math.max(0, Math.min(calls.length - 1, timeIdx))] || 0;

  let bestScore = Infinity;
  let bestDist = Infinity;
  let bestS = 0;

  for (let k = 0; k < lineCoords.length - 1; k++) {
    const aLon = lineCoords[k][0];
    const aLat = lineCoords[k][1];
    const bLon = lineCoords[k + 1][0];
    const bLat = lineCoords[k + 1][1];

    const proj = projectPointOnSegment(busLat, busLon, aLon, aLat, bLon, bLat);
    const s = cumDist[k] + proj.alongM;

    let score = proj.distM;

    // Direction check so opposing lanes on two-way routes don't confuse matching
    if (busBearing !== null && (aLat !== bLat || aLon !== bLon)) {
      const segB = segmentBearing(aLat, aLon, bLat, bLon);
      const diff = angleDiff(busBearing, segB);
      if (diff > 100) score += 200;
      else if (diff > 55) score += 45;
    }

    // Continuity preference (avoid jumping backwards on overlapping loops)
    if (journey.lastBusS !== null && s < journey.lastBusS - 180) {
      score += 110;
    }

    // Very mild tie-breaker toward schedule position (only 2.5m per km)
    score += Math.abs(s - timeHintS) * 0.0025;

    if (score < bestScore) {
      bestScore = score;
      bestDist = proj.distM;
      bestS = s;
    }
  }

  // If bus GPS is > 450 m away from entire route, fall back to time
  if (bestDist > 450) {
    return fallbackByTime();
  }

  journey.lastBusS = bestS;

  // Mark stop passed only once bus is physically ~35 m past it along the route
  const PASS_MARGIN_M = 35;
  for (let i = 0; i < stopChainage.length; i++) {
    if (stopChainage[i] > bestS - PASS_MARGIN_M) {
      return i;
    }
  }
  return calls.length - 1;
}

function decodePolyline(encoded) {
  const coords = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);

    coords.push([lng / 1e5, lat / 1e5]);
  }
  return coords;
}

function getNorwayDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo' }).format(d);
}

function formatClock(msOrIso) {
  if (!msOrIso) return '--:--';
  const date = typeof msOrIso === 'number' ? new Date(msOrIso) : new Date(msOrIso);
  return new Intl.DateTimeFormat('no-NO', {
    timeZone: 'Europe/Oslo',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function formatDelay(delaySec) {
  if (delaySec === null || delaySec === undefined) {
    return { text: 'Ukjent avvik', cls: '' };
  }
  const abs = Math.abs(delaySec);
  if (abs < 60) return { text: 'I rute', cls: 'on-time' };
  const mins = Math.floor(abs / 60);
  const secs = abs % 60;
  const sign = delaySec > 0 ? '+' : '-';
  const timeStr = secs > 0 ? `${sign}${mins} min ${secs} s` : `${sign}${mins} min`;

  if (delaySec >= 300) return { text: `${timeStr} forsinket`, cls: 'very-late' };
  if (delaySec >= 60) return { text: `${timeStr} forsinket`, cls: 'late' };
  return { text: `${timeStr} før skjema`, cls: 'on-time' };
}

function formatBearing(deg) {
  if (deg === null || deg === undefined) return 'Ikke oppgitt';
  const dirs = ['N', 'NØ', 'Ø', 'SØ', 'S', 'SV', 'V', 'NV'];
  const idx = Math.round(((deg % 360) / 45)) % 8;
  return `${Math.round(deg)}° (${dirs[idx]})`;
}

function formatAge(val) {
  const ts = parseTimestamp(val);
  if (!ts) return 'Ukjent tid';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `Oppdatert for ${diffSec} s siden`;
  const mins = Math.floor(diffSec / 60);
  return `Oppdatert for ${mins} min siden`;
}

function compareLineCodes(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'no', { numeric: true, sensitivity: 'base' });
}

function isFarteBusLine(line) {
  if (!line || !line.id) return false;
  if (!String(line.id).startsWith('TEL:')) return false;
  const mode = String(line.transportMode || '').toLowerCase();
  return !mode || mode === 'bus' || mode === 'coach';
}

function getVehicleKey(v) {
  if (v.vehicleId) return String(v.vehicleId);
  if (v.serviceJourney?.id) return String(v.serviceJourney.id);
  if (v.line?.lineRef && v.location) {
    return `${v.line.lineRef}-${v.location.latitude.toFixed(4)}-${v.location.longitude.toFixed(4)}`;
  }
  return null;
}

function isFarteBusVehicle(v) {
  if (!v || !v.location) return false;
  const mode = String(v.mode || '').toLowerCase();
  if (mode !== 'bus' && mode !== 'coach') return false;
  const ref = v.line?.lineRef || v.serviceJourney?.id || '';
  return ref.startsWith('TEL:');
}

function findLiveVehicleByJourneyId(journeyId) {
  if (!journeyId) return null;
  for (const [key, entry] of vehicles.entries()) {
    if (entry.data?.serviceJourney?.id === journeyId) {
      return { key, entry };
    }
  }
  return null;
}

// Speed estimation from consecutive GPS points
function updateEstimatedSpeed(entry, lat, lon, ts) {
  if (!ts) return;
  if (!entry.prevGps) {
    entry.prevGps = { lat, lon, ts };
    return;
  }

  const dtSec = (ts - entry.prevGps.ts) / 1000;
  if (dtSec < 2) return;

  if (dtSec <= 120) {
    const distM = haversineMeters(entry.prevGps.lat, entry.prevGps.lon, lat, lon);
    const rawKmh = distM < 3 ? 0 : (distM / dtSec) * 3.6;
    if (rawKmh <= 115) {
      if (entry.calcSpeedKmh === null || rawKmh === 0) {
        entry.calcSpeedKmh = Math.round(rawKmh);
      } else {
        entry.calcSpeedKmh = Math.round(entry.calcSpeedKmh * 0.35 + rawKmh * 0.65);
      }
    }
  }

  entry.prevGps = { lat, lon, ts };
}

function upsertVehicle(v) {
  if (!isFarteBusVehicle(v)) return;

  const key = getVehicleKey(v);
  if (!key) return;

  const { latitude, longitude } = v.location;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return;

  const ts = parseTimestamp(v.lastUpdated);
  const code = v.line?.publicCode || '?';
  const delaySec = v.delay ?? 0;

  let entry = vehicles.get(key);
  if (!entry) {
    const el = document.createElement('div');
    el.className = 'bus-marker';

    const arrowWrap = document.createElement('div');
    arrowWrap.className = 'bus-arrow-wrap';
    const arrow = document.createElement('div');
    arrow.className = 'bus-arrow';
    arrowWrap.appendChild(arrow);

    const badge = document.createElement('div');
    badge.className = 'bus-badge';
    badge.textContent = code;

    el.appendChild(arrowWrap);
    el.appendChild(badge);

    el.addEventListener('click', (e) => {
      e.stopPropagation();
      selectVehicle(key);
    });

    const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([longitude, latitude])
      .addTo(map);

    entry = {
      data: v,
      marker,
      el,
      arrowWrap,
      badge,
      prevGps: ts ? { lat: latitude, lon: longitude, ts } : null,
      calcSpeedKmh: null
    };
    vehicles.set(key, entry);
  } else {
    updateEstimatedSpeed(entry, latitude, longitude, ts);
    entry.data = v;
    entry.marker.setLngLat([longitude, latitude]);
    entry.badge.textContent = code;
  }

  if (typeof v.bearing === 'number') {
    entry.arrowWrap.style.display = 'block';
    entry.arrowWrap.style.transform = `rotate(${v.bearing}deg)`;
  } else {
    entry.arrowWrap.style.display = 'none';
  }

  entry.el.classList.toggle('delayed', delaySec >= 120 && delaySec < 300);
  entry.el.classList.toggle('very-delayed', delaySec >= 300);
  entry.el.classList.toggle('selected', key === selectedId);
  entry.el.classList.toggle('hidden-bus', isolateSelected && selectedId !== null && key !== selectedId);

  if (key === selectedId) {
    renderBusSheet(entry);

    // Update passed/next stop immediately from new GPS coordinates
    if (activeJourney && activeJourney.calls.length > 0) {
      const prevNext = activeJourney.nextStopIndex;
      const newNext = computeNextStopFromGps(activeJourney, v);
      if (newNext !== prevNext) {
        activeJourney.nextStopIndex = newNext;
        renderBusRouteOnMap();
        renderBusTimeline(false);
      } else {
        updateSelectedStopBanner();
      }
    }

    if (followSelected) {
      map.easeTo({ center: [longitude, latitude], duration: 500 });
    }
  }
}

// Sheet management
function closeAllSheets() {
  if (selectedId && vehicles.has(selectedId)) {
    vehicles.get(selectedId).el.classList.remove('selected');
  }
  selectedId = null;
  followSelected = false;
  isolateSelected = false;
  selectedStopIndex = null;
  activeStop = null;
  clearInterval(journeyRefreshTimer);
  journeyRefreshTimer = null;
  clearInterval(stopRefreshTimer);
  stopRefreshTimer = null;

  updateActionButtons();
  applyIsolation();
  applyStopsVisibility();
  clearRouteFromMap();
  renderStopsLayer();

  busSheet?.classList.remove('open');
  busSheet?.setAttribute('aria-hidden', 'true');
  stopSheet?.classList.remove('open');
  stopSheet?.setAttribute('aria-hidden', 'true');
}

// ==========================================
// BUS MODE
// ==========================================
function selectVehicle(key) {
  try {
    // Close stop sheet if open
    activeStop = null;
    clearInterval(stopRefreshTimer);
    stopRefreshTimer = null;
    stopSheet?.classList.remove('open');
    stopSheet?.setAttribute('aria-hidden', 'true');

    if (selectedId && vehicles.has(selectedId)) {
      vehicles.get(selectedId).el.classList.remove('selected');
    }

    selectedId = key;
    selectedStopIndex = null;
    followSelected = false;
    clearRouteFromMap();
    updateActionButtons();
    applyIsolation();
    applyStopsVisibility();
    renderStopsLayer();

    const entry = vehicles.get(key);
    if (!entry) return;

    entry.el.classList.add('selected');
    renderBusSheet(entry);
    busSheet?.classList.add('open');
    busSheet?.setAttribute('aria-hidden', 'false');
    if (sheetBody) sheetBody.scrollTop = 0;

    map.easeTo({
      center: [entry.data.location.longitude, entry.data.location.latitude],
      zoom: Math.max(map.getZoom(), 12.8),
      duration: 500
    });

    loadJourneyForSelectedBus(entry.data.serviceJourney?.id, false);

    clearInterval(journeyRefreshTimer);
    journeyRefreshTimer = setInterval(() => {
      if (selectedId && vehicles.has(selectedId)) {
        const current = vehicles.get(selectedId);
        loadJourneyForSelectedBus(current.data.serviceJourney?.id, true);
      }
    }, 30000);
  } catch (err) {
    showError(`Kunne ikke åpne bussinfo: ${err.message}`);
  }
}

function renderBusSheet(entry) {
  const v = entry.data;
  if (sheetLine) sheetLine.textContent = v.line?.publicCode || '?';

  const dest = activeJourney?.destination;
  const lineName = v.line?.lineName || v.line?.lineRef || 'Farte-buss';
  if (sheetName) sheetName.textContent = dest ? `Mot ${dest}` : lineName;
  if (sheetSubline) sheetSubline.textContent = dest ? lineName : '';

  const delayInfo = formatDelay(v.delay);
  if (sheetDelay) {
    sheetDelay.textContent = delayInfo.text;
    sheetDelay.className = 'delay-tag ' + delayInfo.cls;
  }

  if (sheetUpdated) sheetUpdated.textContent = formatAge(v.lastUpdated);

  const rawId = v.vehicleId ? String(v.vehicleId) : '';
  const cleanId = rawId ? (rawId.includes(':') ? rawId.split(':').pop() : rawId) : 'Ikke oppgitt';
  if (infoVehicleId) infoVehicleId.textContent = cleanId;

  if (infoSpeed) {
    if (typeof v.speed === 'number' && v.speed > 0) {
      infoSpeed.textContent = `${Math.round(v.speed * 3.6)} km/t`;
    } else if (entry.calcSpeedKmh !== null) {
      infoSpeed.textContent = entry.calcSpeedKmh === 0 ? '0 km/t' : `~${entry.calcSpeedKmh} km/t`;
    } else {
      infoSpeed.textContent = 'Beregner...';
    }
  }

  if (infoBearing) infoBearing.textContent = formatBearing(v.bearing);
  if (rawJson) rawJson.textContent = JSON.stringify(v, null, 2);
}

async function queryJourneyPlanner(query) {
  const res = await fetch(JOURNEY_PLANNER_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'ET-Client-Name': CLIENT_NAME
    },
    body: JSON.stringify({ query })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data;
}

async function fetchServiceJourneyData(journeyId, allowCache = true) {
  const cached = journeyCache.get(journeyId);
  if (allowCache && cached && Date.now() - cached.fetchedAt < JOURNEY_CACHE_MS) {
    return cached.data;
  }

  let data = await queryJourneyPlanner(buildServiceJourneyQuery(journeyId, getNorwayDate(0)));
  let sj = data?.serviceJourney || null;
  if (!sj?.estimatedCalls?.length) {
    const yData = await queryJourneyPlanner(buildServiceJourneyQuery(journeyId, getNorwayDate(-1)));
    if (yData?.serviceJourney?.estimatedCalls?.length) {
      sj = yData.serviceJourney;
    }
  }
  journeyCache.set(journeyId, { fetchedAt: Date.now(), data: sj });
  return sj;
}

async function loadJourneyForSelectedBus(journeyId, silentRefresh) {
  if (!journeyId) {
    clearRouteFromMap();
    if (infoProgress) infoProgress.textContent = 'Ikke oppgitt';
    if (timelineStatus) timelineStatus.textContent = 'Mangler tur-ID';
    if (progressBarFill) progressBarFill.style.width = '0%';
    if (stopListEl) stopListEl.innerHTML = '<div class="timeline-empty">Denne bussen har ingen koblet tur i Entur akkurat nå.</div>';
    return;
  }

  const requestForVehicle = selectedId;

  if (!silentRefresh) {
    if (timelineStatus) timelineStatus.textContent = 'Henter rute...';
    if (infoProgress) infoProgress.textContent = '...';
    selectedStopBanner?.classList.add('hidden');
    if (stopListEl) stopListEl.innerHTML = '<div class="timeline-empty">Laster holdeplasser og rutetrasé...</div>';
  }

  try {
    const sj = await fetchServiceJourneyData(journeyId, !silentRefresh);
    if (selectedId !== requestForVehicle) return;

    const calls = sj?.estimatedCalls || [];
    let lineCoords = [];
    const encoded = sj?.journeyPattern?.pointsOnLink?.points;
    if (encoded) {
      lineCoords = decodePolyline(encoded);
    } else if (calls.length > 1) {
      lineCoords = calls
        .filter((c) => c.quay && typeof c.quay.longitude === 'number')
        .map((c) => [c.quay.longitude, c.quay.latitude]);
    }

    const cumDist = lineCoords.length > 1 ? buildCumDist(lineCoords) : [];
    const stopChainage = computeStopChainage(lineCoords, cumDist, calls);
    const prevBusS = activeJourney?.journeyId === journeyId ? activeJourney.lastBusS : null;
    const destination = calls[0]?.destinationDisplay?.frontText || calls[calls.length - 1]?.quay?.name || null;

    const entry = vehicles.get(selectedId);
    activeJourney = {
      journeyId,
      lineCoords,
      cumDist,
      calls,
      stopChainage,
      nextStopIndex: 0,
      lastBusS: prevBusS,
      destination
    };
    activeJourney.nextStopIndex = computeNextStopFromGps(activeJourney, entry?.data);

    if (entry) renderBusSheet(entry);
    renderBusRouteOnMap();
    renderBusTimeline(!silentRefresh);
  } catch (err) {
    if (selectedId !== requestForVehicle) return;
    if (timelineStatus) timelineStatus.textContent = 'Kunne ikke hente rute';
    if (infoProgress) infoProgress.textContent = 'Feil';
    if (!silentRefresh && stopListEl) {
      stopListEl.innerHTML = `<div class="timeline-empty">Klarte ikke hente holdeplasser: ${escapeHtml(err.message)}</div>`;
    }
  }
}

function getEffectiveCallMs(call, isLast, busDelaySec) {
  const expectedIso = isLast ? call.expectedArrivalTime : (call.expectedDepartureTime || call.expectedArrivalTime);
  const aimedIso = isLast ? call.aimedArrivalTime : (call.aimedDepartureTime || call.aimedArrivalTime);
  let expectedMs = expectedIso ? Date.parse(expectedIso) : 0;
  const aimedMs = aimedIso ? Date.parse(aimedIso) : 0;

  if (!call.realtime && expectedMs && typeof busDelaySec === 'number') {
    expectedMs += busDelaySec * 1000;
  }
  return { expectedMs, aimedMs };
}

function renderBusRouteOnMap() {
  if (!activeJourney || !map.isStyleLoaded()) return;
  ensureMapLayers();

  const { lineCoords, calls, nextStopIndex } = activeJourney;

  map.getSource('route-line').setData(
    lineCoords.length > 1
      ? {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: lineCoords },
            properties: {}
          }]
        }
      : { type: 'FeatureCollection', features: [] }
  );

  const stopFeatures = calls
    .map((call, idx) => {
      const q = call.quay;
      if (!q || typeof q.longitude !== 'number' || typeof q.latitude !== 'number') return null;

      let status = 'upcoming';
      if (idx === selectedStopIndex) status = 'selected';
      else if (idx === nextStopIndex) status = 'next';
      else if (idx < nextStopIndex) status = 'passed';

      return {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [q.longitude, q.latitude] },
        properties: {
          index: idx,
          name: q.name,
          stopPlaceId: q.stopPlace?.id || '',
          status
        }
      };
    })
    .filter(Boolean);

  map.getSource('route-stops').setData({
    type: 'FeatureCollection',
    features: stopFeatures
  });
}

function renderBusTimeline(autoScroll) {
  if (!activeJourney || !stopListEl) return;
  const { calls, nextStopIndex } = activeJourney;
  const busDelaySec = selectedId && vehicles.has(selectedId) ? vehicles.get(selectedId).data?.delay : null;

  if (!calls.length) {
    if (infoProgress) infoProgress.textContent = 'Ingen stopp';
    if (timelineStatus) timelineStatus.textContent = '0 stopp';
    if (progressBarFill) progressBarFill.style.width = '0%';
    stopListEl.innerHTML = '<div class="timeline-empty">Fant ingen stoppliste for denne avgangen.</div>';
    return;
  }

  const passedCount = Math.max(0, nextStopIndex);
  const totalCount = calls.length;
  const pct = Math.min(100, Math.round((passedCount / Math.max(1, totalCount - 1)) * 100));

  if (infoProgress) infoProgress.textContent = `${passedCount} / ${totalCount} stopp`;
  if (timelineStatus) timelineStatus.textContent = `${totalCount - passedCount} gjenstår`;
  if (progressBarFill) progressBarFill.style.width = `${pct}%`;

  const now = Date.now();
  const frag = document.createDocumentFragment();

  calls.forEach((call, idx) => {
    const isLast = idx === calls.length - 1;
    const { expectedMs, aimedMs } = getEffectiveCallMs(call, isLast, busDelaySec);
    const diffMin = expectedMs && aimedMs ? Math.round((expectedMs - aimedMs) / 60000) : 0;
    const minsUntil = expectedMs ? Math.round((expectedMs - now) / 60000) : null;

    const row = document.createElement('div');
    row.className = 'stop-row';
    if (idx < nextStopIndex) row.classList.add('passed');
    else if (idx === nextStopIndex) row.classList.add('next');
    if (idx === selectedStopIndex) row.classList.add('selected');
    row.dataset.index = String(idx);

    const dot = document.createElement('span');
    dot.className = 'stop-dot';

    const main = document.createElement('div');
    main.className = 'stop-main';

    const nameEl = document.createElement('span');
    nameEl.className = 'stop-name';
    nameEl.textContent = call.quay?.name || 'Ukjent holdeplass';

    const subEl = document.createElement('span');
    subEl.className = 'stop-sub';
    if (idx === nextStopIndex) subEl.textContent = 'Neste stopp';
    else if (idx === 0) subEl.textContent = 'Start';
    else if (isLast) subEl.textContent = 'Endestopp';
    else if (call.quay?.publicCode) subEl.textContent = `Plattform ${call.quay.publicCode}`;

    main.appendChild(nameEl);
    if (subEl.textContent) main.appendChild(subEl);

    const times = document.createElement('div');
    times.className = 'stop-times';

    const clockEl = document.createElement('span');
    clockEl.className = 'stop-clock';
    clockEl.textContent = formatClock(expectedMs);

    const etaEl = document.createElement('span');
    etaEl.className = 'stop-eta';

    if (call.cancellation) {
      etaEl.textContent = 'Innstilt';
      etaEl.classList.add('cancelled');
    } else if (idx >= nextStopIndex && minsUntil !== null) {
      const countdown = minsUntil <= 0 ? 'Nå' : `om ${minsUntil} min`;
      const delayTxt = diffMin >= 1 ? ` (+${diffMin})` : (diffMin <= -1 ? ` (${diffMin})` : '');
      etaEl.textContent = countdown + delayTxt;
      if (diffMin >= 5) etaEl.classList.add('very-late');
      else if (diffMin >= 2) etaEl.classList.add('late');
    } else if (diffMin >= 1) {
      etaEl.textContent = `+${diffMin} min`;
    }

    times.appendChild(clockEl);
    if (etaEl.textContent) times.appendChild(etaEl);

    row.appendChild(dot);
    row.appendChild(main);
    row.appendChild(times);

    row.addEventListener('click', () => selectBusRouteStop(idx, true));
    frag.appendChild(row);
  });

  stopListEl.innerHTML = '';
  stopListEl.appendChild(frag);
  updateSelectedStopBanner();

  if (autoScroll && nextStopIndex > 1) {
    const nextRow = stopListEl.querySelector(`.stop-row[data-index="${nextStopIndex}"]`);
    if (nextRow) nextRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function selectBusRouteStop(idx, panToStop) {
  if (!activeJourney || !activeJourney.calls[idx]) return;
  selectedStopIndex = idx;

  const call = activeJourney.calls[idx];
  const q = call.quay;
  const busDelaySec = selectedId && vehicles.has(selectedId) ? vehicles.get(selectedId).data?.delay : null;

  renderBusRouteOnMap();
  renderBusTimeline(false);

  if (q && typeof q.longitude === 'number' && typeof q.latitude === 'number') {
    if (panToStop) {
      followSelected = false;
      updateActionButtons();
      map.flyTo({
        center: [q.longitude, q.latitude],
        zoom: Math.max(map.getZoom(), 14),
        duration: 550
      });
    }

    const isLast = idx === activeJourney.calls.length - 1;
    const { expectedMs } = getEffectiveCallMs(call, isLast, busDelaySec);
    const stopsAway = idx - activeJourney.nextStopIndex;
    const statusTxt = stopsAway < 0
      ? `Passert (${formatClock(expectedMs)})`
      : stopsAway === 0
        ? `Neste stopp · kl. ${formatClock(expectedMs)}`
        : `${stopsAway} stopp etter neste · kl. ${formatClock(expectedMs)}`;

    showSimpleStopPopup([q.longitude, q.latitude], q.name, statusTxt);
  }

  const row = stopListEl?.querySelector(`.stop-row[data-index="${idx}"]`);
  if (row && !panToStop) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function updateSelectedStopBanner() {
  if (!selectedStopBanner) return;
  if (!activeJourney || selectedStopIndex === null || !activeJourney.calls[selectedStopIndex]) {
    selectedStopBanner.classList.add('hidden');
    return;
  }

  const call = activeJourney.calls[selectedStopIndex];
  const q = call.quay;
  const isLast = selectedStopIndex === activeJourney.calls.length - 1;
  const busDelaySec = selectedId && vehicles.has(selectedId) ? vehicles.get(selectedId).data?.delay : null;
  const { expectedMs } = getEffectiveCallMs(call, isLast, busDelaySec);
  const minsUntil = expectedMs ? Math.round((expectedMs - Date.now()) / 60000) : null;
  const stopsLeft = selectedStopIndex - activeJourney.nextStopIndex;

  let detail = '';
  if (stopsLeft < 0) {
    detail = `Passert kl. ${formatClock(expectedMs)}`;
  } else {
    const stopCount = stopsLeft + 1;
    const timePart = minsUntil !== null
      ? (minsUntil <= 0 ? 'ankommer nå' : `ca. ${minsUntil} min igjen`)
      : '';
    detail = `${stopCount} stopp igjen${timePart ? ` · ${timePart}` : ''} (kl. ${formatClock(expectedMs)})`;
  }

  selectedStopBanner.innerHTML = '';
  const textWrap = document.createElement('div');
  textWrap.innerHTML = `<strong>${escapeHtml(q?.name || 'Valgt stopp')}:</strong> ${escapeHtml(detail)}`;
  selectedStopBanner.appendChild(textWrap);

  if (q?.stopPlace?.id) {
    const openBtn = document.createElement('button');
    openBtn.className = 'banner-link-btn';
    openBtn.textContent = 'Åpne holdeplass';
    openBtn.addEventListener('click', () => {
      openStopSheet(q.stopPlace.id, q.stopPlace.name || q.name, [q.longitude, q.latitude]);
    });
    selectedStopBanner.appendChild(openBtn);
  }

  selectedStopBanner.classList.remove('hidden');
}

function showSimpleStopPopup(lngLat, title, meta) {
  if (stopPopup) stopPopup.remove();
  stopPopup = new maplibregl.Popup({ closeButton: false, offset: 12 })
    .setLngLat(lngLat)
    .setHTML(`<div class="stop-popup-title">${escapeHtml(title)}</div><div class="stop-popup-meta">${escapeHtml(meta)}</div>`)
    .addTo(map);
}

// ==========================================
// BUS STOPS ON MAP & STOP MODE (STEP 3)
// ==========================================
function scheduleStopsFetch() {
  clearTimeout(stopsFetchTimer);
  if (!stopsVisible) return;
  if (map.getZoom() < STOPS_MIN_ZOOM) return;
  stopsFetchTimer = setTimeout(fetchStopsInViewport, 350);
}

async function fetchStopsInViewport() {
  if (!stopsVisible || map.getZoom() < STOPS_MIN_ZOOM) return;

  const bounds = map.getBounds();
  const minLat = bounds.getSouth();
  const maxLat = bounds.getNorth();
  const minLon = bounds.getWest();
  const maxLon = bounds.getEast();

  // Safety guard against huge viewports on ultrawide monitors
  if (maxLat - minLat > 0.65 || maxLon - minLon > 1.2) return;

  try {
    const data = await queryJourneyPlanner(buildQuaysByBboxQuery(minLat, maxLat, minLon, maxLon));
    const quays = data?.quaysByBbox || [];

    let addedOrUpdated = false;
    for (const q of quays) {
      const farteLines = (q.lines || []).filter(isFarteBusLine);
      if (!farteLines.length) continue;

      const spId = q.stopPlace?.id || q.id;
      const spName = q.stopPlace?.name || q.name;
      const lat = q.stopPlace?.latitude ?? q.latitude;
      const lon = q.stopPlace?.longitude ?? q.longitude;
      if (typeof lat !== 'number' || typeof lon !== 'number') continue;

      let existing = loadedStops.get(spId);
      if (!existing) {
        existing = { id: spId, name: spName, lat, lon, lines: new Map() };
        loadedStops.set(spId, existing);
        addedOrUpdated = true;
      }
      for (const line of farteLines) {
        if (!existing.lines.has(line.id)) {
          existing.lines.set(line.id, line);
          addedOrUpdated = true;
        }
      }
    }

    if (addedOrUpdated) renderStopsLayer();
  } catch (err) {
    console.warn('Klarte ikke hente holdeplasser i utsnitt:', err.message);
  }
}

function renderStopsLayer() {
  if (!map.isStyleLoaded() || !map.getSource('farte-stops')) return;

  const features = [];
  for (const stop of loadedStops.values()) {
    features.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [stop.lon, stop.lat] },
      properties: {
        id: stop.id,
        name: stop.name,
        selected: activeStop?.id === stop.id
      }
    });
  }

  map.getSource('farte-stops').setData({
    type: 'FeatureCollection',
    features
  });
}

function openStopSheet(stopPlaceId, fallbackName, lngLat) {
  // Close bus sheet if open
  if (selectedId && vehicles.has(selectedId)) {
    vehicles.get(selectedId).el.classList.remove('selected');
  }
  selectedId = null;
  followSelected = false;
  isolateSelected = false;
  selectedStopIndex = null;
  clearInterval(journeyRefreshTimer);
  journeyRefreshTimer = null;
  updateActionButtons();
  applyIsolation();
  applyStopsVisibility();
  busSheet?.classList.remove('open');
  busSheet?.setAttribute('aria-hidden', 'true');

  clearRouteFromMap();

  const known = loadedStops.get(stopPlaceId);
  activeStop = {
    id: stopPlaceId,
    name: known?.name || fallbackName || 'Holdeplass',
    lat: known?.lat ?? lngLat?.[1] ?? null,
    lon: known?.lon ?? lngLat?.[0] ?? null,
    lines: known ? Array.from(known.lines.values()) : [],
    calls: [],
    filterLineId: null,
    previewJourneyId: null,
    previewLineId: null,
    previewLinePatterns: [],
    previewPatternIdx: 0
  };

  renderStopsLayer();

  if (stopSheetName) stopSheetName.textContent = activeStop.name;
  if (stopSheetSub) stopSheetSub.textContent = 'Henter linjer og avganger...';
  if (stopBoardStatus) stopBoardStatus.textContent = 'Laster...';
  if (departuresListEl) departuresListEl.innerHTML = '<div class="timeline-empty">Henter avganger fra Entur...</div>';
  routePreviewBar?.classList.add('hidden');
  renderStopLineChips();

  stopSheet?.classList.add('open');
  stopSheet?.setAttribute('aria-hidden', 'false');
  if (stopSheetBody) stopSheetBody.scrollTop = 0;

  if (activeStop.lon && activeStop.lat) {
    map.easeTo({
      center: [activeStop.lon, activeStop.lat],
      zoom: Math.max(map.getZoom(), 14),
      duration: 500
    });
  }

  loadStopBoard(stopPlaceId, false);

  clearInterval(stopRefreshTimer);
  stopRefreshTimer = setInterval(() => {
    if (activeStop?.id === stopPlaceId) {
      loadStopBoard(stopPlaceId, true);
    }
  }, 25000);
}

async function loadStopBoard(stopPlaceId, silentRefresh) {
  try {
    const data = await queryJourneyPlanner(buildStopDeparturesQuery(stopPlaceId));
    if (!activeStop || activeStop.id !== stopPlaceId) return;

    const sp = data?.stopPlace;
    if (!sp) {
      if (stopBoardStatus) stopBoardStatus.textContent = 'Ikke funnet';
      if (departuresListEl) departuresListEl.innerHTML = '<div class="timeline-empty">Fant ikke holdeplassen i Entur.</div>';
      return;
    }

    activeStop.name = sp.name || activeStop.name;
    activeStop.lat = sp.latitude ?? activeStop.lat;
    activeStop.lon = sp.longitude ?? activeStop.lon;

    // Collect all Farte bus lines serving this stop
    const lineMap = new Map();
    for (const q of sp.quays || []) {
      for (const l of q.lines || []) {
        if (isFarteBusLine(l) && !lineMap.has(l.id)) {
          lineMap.set(l.id, l);
        }
      }
    }

    const calls = (sp.estimatedCalls || []).filter((c) => {
      const l = c.serviceJourney?.journeyPattern?.line;
      return isFarteBusLine(l);
    });

    for (const c of calls) {
      const l = c.serviceJourney?.journeyPattern?.line;
      if (l && !lineMap.has(l.id)) lineMap.set(l.id, l);
    }

    activeStop.lines = Array.from(lineMap.values()).sort((a, b) => compareLineCodes(a.publicCode, b.publicCode));
    activeStop.calls = calls;

    if (stopSheetName) stopSheetName.textContent = activeStop.name;
    const lineCount = activeStop.lines.length;
    if (stopSheetSub) {
      stopSheetSub.textContent = `${lineCount} Farte-${lineCount === 1 ? 'linje' : 'linjer'} · Trykk linje eller avgang for å vise rute`;
    }
    if (stopBoardStatus) {
      stopBoardStatus.textContent = `Oppdatert ${formatClock(Date.now())}`;
    }

    renderStopLineChips();
    renderStopDepartures();
  } catch (err) {
    if (!activeStop || activeStop.id !== stopPlaceId) return;
    if (stopBoardStatus) stopBoardStatus.textContent = 'Feil';
    if (!silentRefresh && departuresListEl) {
      departuresListEl.innerHTML = `<div class="timeline-empty">Klarte ikke hente avganger: ${escapeHtml(err.message)}</div>`;
    }
  }
}

function renderStopLineChips() {
  if (!stopLinesBar || !activeStop) return;
  stopLinesBar.innerHTML = '';

  if (!activeStop.lines.length) return;

  for (const line of activeStop.lines) {
    const btn = document.createElement('button');
    btn.className = 'line-chip';
    if (activeStop.filterLineId === line.id) btn.classList.add('active');
    btn.textContent = line.publicCode || line.name || '?';
    btn.title = line.name ? `Vis rute ${line.publicCode}: ${line.name}` : `Vis rute ${line.publicCode}`;
    btn.addEventListener('click', () => toggleLineRouteFromStop(line));
    stopLinesBar.appendChild(btn);
  }
}

function renderStopDepartures() {
  if (!departuresListEl || !activeStop) return;

  const filtered = activeStop.filterLineId
    ? activeStop.calls.filter((c) => c.serviceJourney?.journeyPattern?.line?.id === activeStop.filterLineId)
    : activeStop.calls;

  if (!filtered.length) {
    departuresListEl.innerHTML = activeStop.filterLineId
      ? '<div class="timeline-empty">Ingen kommende avganger for denne linja de neste 12 timene. Ruta vises fortsatt på kartet.</div>'
      : '<div class="timeline-empty">Ingen kommende Farte-avganger de neste 12 timene.</div>';
    return;
  }

  const now = Date.now();
  const frag = document.createDocumentFragment();

  for (const call of filtered) {
    const line = call.serviceJourney?.journeyPattern?.line;
    const sjId = call.serviceJourney?.id;
    const expectedMs = call.expectedDepartureTime ? Date.parse(call.expectedDepartureTime) : 0;
    const aimedMs = call.aimedDepartureTime ? Date.parse(call.aimedDepartureTime) : 0;
    const diffMin = expectedMs && aimedMs ? Math.round((expectedMs - aimedMs) / 60000) : 0;
    const minsUntil = expectedMs ? Math.round((expectedMs - now) / 60000) : null;
    const liveMatch = findLiveVehicleByJourneyId(sjId);

    const card = document.createElement('div');
    card.className = 'dep-card';
    if (activeStop.previewJourneyId && activeStop.previewJourneyId === sjId) {
      card.classList.add('active-route');
    }

    const lineEl = document.createElement('div');
    lineEl.className = 'dep-line';
    lineEl.textContent = line?.publicCode || '?';

    const mainEl = document.createElement('div');
    mainEl.className = 'dep-main';

    const destEl = document.createElement('div');
    destEl.className = 'dep-dest';
    destEl.textContent = call.destinationDisplay?.frontText || line?.name || 'Farte';

    const metaEl = document.createElement('div');
    metaEl.className = 'dep-meta';

    const rtEl = document.createElement('span');
    rtEl.className = 'rt-pill' + (call.realtime ? ' live' : '');
    if (call.cancellation) {
      rtEl.textContent = 'Innstilt';
      rtEl.style.color = 'var(--danger)';
    } else if (call.realtime) {
      rtEl.innerHTML = '<span class="rt-dot"></span>Sanntid';
    } else {
      rtEl.textContent = 'Rutetid';
    }
    metaEl.appendChild(rtEl);

    if (call.quay?.publicCode) {
      const plat = document.createElement('span');
      plat.textContent = `· Plattform ${call.quay.publicCode}`;
      metaEl.appendChild(plat);
    }

    if (diffMin >= 1 && !call.cancellation) {
      const dEl = document.createElement('span');
      dEl.className = 'dep-delay ' + (diffMin >= 5 ? 'very-late' : 'late');
      dEl.textContent = `· +${diffMin} min`;
      metaEl.appendChild(dEl);
    }

    mainEl.appendChild(destEl);
    mainEl.appendChild(metaEl);

    const rightEl = document.createElement('div');
    rightEl.className = 'dep-right';

    const timeRow = document.createElement('div');
    timeRow.className = 'dep-time-row';

    const countEl = document.createElement('span');
    countEl.className = 'dep-countdown';
    if (call.cancellation) {
      countEl.textContent = '--';
    } else if (minsUntil !== null && minsUntil < 60) {
      countEl.textContent = minsUntil <= 0 ? 'Nå' : `${minsUntil} min`;
    } else {
      countEl.textContent = formatClock(expectedMs);
    }

    const clockEl = document.createElement('span');
    clockEl.className = 'dep-clock';
    clockEl.textContent = minsUntil !== null && minsUntil < 60 ? formatClock(expectedMs) : '';

    timeRow.appendChild(countEl);
    if (clockEl.textContent) timeRow.appendChild(clockEl);
    rightEl.appendChild(timeRow);

    if (liveMatch) {
      const jumpBtn = document.createElement('button');
      jumpBtn.className = 'jump-bus-btn';
      jumpBtn.textContent = 'Se buss';
      jumpBtn.title = 'Hopp rett til denne bussen på kartet';
      jumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectVehicle(liveMatch.key);
      });
      rightEl.appendChild(jumpBtn);
    }

    card.appendChild(lineEl);
    card.appendChild(mainEl);
    card.appendChild(rightEl);

    card.addEventListener('click', () => previewDepartureRoute(call));
    frag.appendChild(card);
  }

  departuresListEl.innerHTML = '';
  departuresListEl.appendChild(frag);
}

async function previewDepartureRoute(call) {
  if (!activeStop) return;
  const sjId = call.serviceJourney?.id;
  const line = call.serviceJourney?.journeyPattern?.line;
  if (!sjId) return;

  // Toggle off if already previewing this exact departure
  if (activeStop.previewJourneyId === sjId) {
    clearStopRoutePreview();
    return;
  }

  activeStop.previewJourneyId = sjId;
  activeStop.previewLineId = null;
  activeStop.previewLinePatterns = [];
  renderStopDepartures();

  showRoutePreviewBar(`Laster rute ${line?.publicCode || ''}...`, []);

  try {
    const sj = await fetchServiceJourneyData(sjId, true);
    if (!activeStop || activeStop.previewJourneyId !== sjId) return;

    const calls = sj?.estimatedCalls || [];
    const encoded = sj?.journeyPattern?.pointsOnLink?.points;
    let lineCoords = encoded ? decodePolyline(encoded) : [];
    if (!lineCoords.length && calls.length > 1) {
      lineCoords = calls
        .filter((c) => c.quay && typeof c.quay.longitude === 'number')
        .map((c) => [c.quay.longitude, c.quay.latitude]);
    }

    const stops = calls
      .filter((c) => c.quay && typeof c.quay.longitude === 'number')
      .map((c) => ({
        stopPlaceId: c.quay.stopPlace?.id || '',
        name: c.quay.name,
        lat: c.quay.latitude,
        lon: c.quay.longitude,
        status: c.quay.stopPlace?.id === activeStop.id ? 'selected' : 'upcoming'
      }));

    const dest = call.destinationDisplay?.frontText || calls[calls.length - 1]?.quay?.name || '';
    const label = `Linje ${line?.publicCode || ''} mot ${dest} (${stops.length} stopp)`;

    routePreview = { lineCoords, stops, label };
    renderPreviewRouteOnMap();
    fitMapToCoordinates(lineCoords);

    const liveMatch = findLiveVehicleByJourneyId(sjId);
    const controls = [];
    if (liveMatch) {
      controls.push({
        label: 'Se buss live',
        active: true,
        onClick: () => selectVehicle(liveMatch.key)
      });
    }
    showRoutePreviewBar(label, controls);
  } catch (err) {
    showRoutePreviewBar(`Kunne ikke laste rute: ${err.message}`, []);
  }
}

async function toggleLineRouteFromStop(line) {
  if (!activeStop) return;

  if (activeStop.filterLineId === line.id) {
    activeStop.filterLineId = null;
    clearStopRoutePreview();
    renderStopLineChips();
    renderStopDepartures();
    return;
  }

  activeStop.filterLineId = line.id;
  activeStop.previewJourneyId = null;
  activeStop.previewLineId = line.id;
  activeStop.previewLinePatterns = [];
  activeStop.previewPatternIdx = 0;

  renderStopLineChips();
  renderStopDepartures();
  showRoutePreviewBar(`Laster hele ruta for linje ${line.publicCode}...`, []);

  try {
    let lineData = null;
    const cached = lineRouteCache.get(line.id);
    if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      lineData = cached.data;
    } else {
      const data = await queryJourneyPlanner(buildLineRouteQuery(line.id));
      lineData = data?.line || null;
      lineRouteCache.set(line.id, { fetchedAt: Date.now(), data: lineData });
    }

    if (!activeStop || activeStop.previewLineId !== line.id) return;

    const allPatterns = (lineData?.journeyPatterns || []).filter((p) => p.quays?.length > 1);
    if (!allPatterns.length) {
      showRoutePreviewBar(`Fant ingen karttrasé for linje ${line.publicCode}.`, []);
      return;
    }

    // Pick longest pattern per direction (preferring patterns that pass through activeStop)
    const byDir = new Map();
    for (const p of allPatterns) {
      const dirKey = p.directionType || p.quays[p.quays.length - 1]?.name || p.id;
      const passesStop = p.quays.some((q) => q.stopPlace?.id === activeStop.id);
      const score = (passesStop ? 1000 : 0) + p.quays.length;
      const existing = byDir.get(dirKey);
      if (!existing || score > existing.score) {
        byDir.set(dirKey, { pattern: p, score });
      }
    }

    const patterns = Array.from(byDir.values()).map((x) => x.pattern);
    activeStop.previewLinePatterns = patterns;
    activeStop.previewPatternIdx = 0;

    applyLinePatternPreview(line, 0);
  } catch (err) {
    showRoutePreviewBar(`Kunne ikke hente linjerute: ${err.message}`, []);
  }
}

function applyLinePatternPreview(line, idx) {
  if (!activeStop || !activeStop.previewLinePatterns[idx]) return;
  activeStop.previewPatternIdx = idx;
  const pattern = activeStop.previewLinePatterns[idx];

  const encoded = pattern.pointsOnLink?.points;
  let lineCoords = encoded ? decodePolyline(encoded) : [];
  if (!lineCoords.length) {
    lineCoords = pattern.quays
      .filter((q) => typeof q.longitude === 'number')
      .map((q) => [q.longitude, q.latitude]);
  }

  const stops = pattern.quays
    .filter((q) => typeof q.longitude === 'number')
    .map((q) => ({
      stopPlaceId: q.stopPlace?.id || '',
      name: q.name,
      lat: q.latitude,
      lon: q.longitude,
      status: q.stopPlace?.id === activeStop.id ? 'selected' : 'upcoming'
    }));

  const endName = pattern.quays[pattern.quays.length - 1]?.name || '';
  const label = `Linje ${line.publicCode} mot ${endName} (${stops.length} stopp)`;

  routePreview = { lineCoords, stops, label };
  renderPreviewRouteOnMap();
  fitMapToCoordinates(lineCoords);

  const controls = activeStop.previewLinePatterns.length > 1
    ? activeStop.previewLinePatterns.map((p, i) => ({
        label: `Mot ${p.quays[p.quays.length - 1]?.name || `retning ${i + 1}`}`,
        active: i === idx,
        onClick: () => applyLinePatternPreview(line, i)
      }))
    : [];

  showRoutePreviewBar(label, controls);
}

function showRoutePreviewBar(title, buttons) {
  if (!routePreviewBar) return;
  routePreviewBar.innerHTML = '';

  const top = document.createElement('div');
  top.className = 'route-preview-top';

  const titleEl = document.createElement('span');
  titleEl.className = 'route-preview-title';
  titleEl.textContent = title;

  const hideBtn = document.createElement('button');
  hideBtn.className = 'mini-btn';
  hideBtn.textContent = 'Skjul rute';
  hideBtn.addEventListener('click', () => {
    if (activeStop) activeStop.filterLineId = null;
    clearStopRoutePreview();
    renderStopLineChips();
    renderStopDepartures();
  });

  top.appendChild(titleEl);
  top.appendChild(hideBtn);
  routePreviewBar.appendChild(top);

  if (buttons && buttons.length) {
    const controls = document.createElement('div');
    controls.className = 'route-preview-controls';
    for (const b of buttons) {
      const btn = document.createElement('button');
      btn.className = 'mini-btn' + (b.active ? ' active' : '');
      btn.textContent = b.label;
      btn.addEventListener('click', b.onClick);
      controls.appendChild(btn);
    }
    routePreviewBar.appendChild(controls);
  }

  routePreviewBar.classList.remove('hidden');
}

function clearStopRoutePreview() {
  if (activeStop) {
    activeStop.previewJourneyId = null;
    activeStop.previewLineId = null;
    activeStop.previewLinePatterns = [];
  }
  routePreviewBar?.classList.add('hidden');
  clearRouteFromMap();
  renderStopDepartures();
}

function renderPreviewRouteOnMap() {
  if (!routePreview || !map.isStyleLoaded()) return;
  ensureMapLayers();

  const { lineCoords, stops } = routePreview;

  map.getSource('route-line').setData(
    lineCoords.length > 1
      ? {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: lineCoords },
            properties: {}
          }]
        }
      : { type: 'FeatureCollection', features: [] }
  );

  map.getSource('route-stops').setData({
    type: 'FeatureCollection',
    features: stops.map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: {
        name: s.name,
        stopPlaceId: s.stopPlaceId,
        status: s.status
      }
    }))
  });
}

function fitMapToCoordinates(coords) {
  if (!coords || coords.length < 2) return;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;

  for (const [lon, lat] of coords) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }

  const isDesktop = window.innerWidth >= 720;
  map.fitBounds(
    [[minLon, minLat], [maxLon, maxLat]],
    {
      padding: isDesktop
        ? { top: 70, bottom: 50, left: 450, right: 70 }
        : { top: 70, bottom: Math.round(window.innerHeight * 0.45), left: 36, right: 36 },
      maxZoom: 14.5,
      duration: 650
    }
  );
}

function clearRouteFromMap() {
  activeJourney = null;
  routePreview = null;
  if (stopPopup) {
    stopPopup.remove();
    stopPopup = null;
  }
  const empty = { type: 'FeatureCollection', features: [] };
  if (map.getSource('route-line')) map.getSource('route-line').setData(empty);
  if (map.getSource('route-stops')) map.getSource('route-stops').setData(empty);
}

// ==========================================
// VEHICLE STREAM & HTTP FALLBACK
// ==========================================
function pruneStaleVehicles() {
  const now = Date.now();
  let removed = false;
  for (const [id, entry] of vehicles.entries()) {
    const ts = parseTimestamp(entry.data.lastUpdated);
    if (ts > 1577836800000 && now - ts > STALE_MS) {
      entry.marker.remove();
      vehicles.delete(id);
      if (id === selectedId) closeAllSheets();
      removed = true;
    }
  }
  if (removed) updateStatusBar();
}

async function fetchVehiclesHttp() {
  try {
    const res = await fetch(VEHICLES_HTTP_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'ET-Client-Name': CLIENT_NAME
      },
      body: JSON.stringify({ query: VEHICLES_QUERY })
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json.errors?.length) throw new Error(json.errors[0].message);

    hideError();
    const list = json.data?.vehicles || [];
    for (const v of list) {
      upsertVehicle(v);
    }
    pruneStaleVehicles();
    updateStatusBar();
  } catch (err) {
    statusDot.className = 'status-dot error';
    statusText.textContent = 'Feil ved henting';
    showError(`Kunne ikke hente bussdata fra Entur: ${err.message}`);
  }
}

function startPollingFallback() {
  if (pollTimer) return;
  pollTimer = setInterval(fetchVehiclesHttp, 10000);
}

function stopPollingFallback() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  ws = new WebSocket(VEHICLES_WS_ENDPOINT, 'graphql-transport-ws');

  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({
      type: 'connection_init',
      payload: { 'ET-Client-Name': CLIENT_NAME }
    }));
  });

  ws.addEventListener('message', (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'connection_ack') {
      wsConnected = true;
      hideError();
      stopPollingFallback();
      updateStatusBar();
      ws.send(JSON.stringify({
        id: '1',
        type: 'subscribe',
        payload: { query: VEHICLES_SUBSCRIPTION }
      }));
    } else if (msg.type === 'next') {
      const incoming = msg.payload?.data?.vehicles;
      const list = Array.isArray(incoming) ? incoming : (incoming ? [incoming] : []);
      for (const v of list) {
        upsertVehicle(v);
      }
      updateStatusBar();
    } else if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
    } else if (msg.type === 'error') {
      wsConnected = false;
      updateStatusBar();
      startPollingFallback();
    }
  });

  ws.addEventListener('close', () => {
    wsConnected = false;
    updateStatusBar();
    startPollingFallback();
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWebSocket, 5000);
  });

  ws.addEventListener('error', () => {
    wsConnected = false;
    startPollingFallback();
  });
}

// Timers
setInterval(() => {
  if (selectedId && vehicles.has(selectedId) && sheetUpdated) {
    sheetUpdated.textContent = formatAge(vehicles.get(selectedId).data.lastUpdated);
  }
}, 1000);

setInterval(() => {
  if (activeJourney?.calls?.length && selectedId && vehicles.has(selectedId)) {
    const newNext = computeNextStopFromGps(activeJourney, vehicles.get(selectedId).data);
    if (newNext !== activeJourney.nextStopIndex) {
      activeJourney.nextStopIndex = newNext;
      renderBusRouteOnMap();
    }
    renderBusTimeline(false);
  }
  if (activeStop?.calls?.length) {
    renderStopDepartures();
  }
}, 15000);

setInterval(pruneStaleVehicles, 30000);

// Boot
fetchVehiclesHttp().then(() => {
  connectWebSocket();
});
