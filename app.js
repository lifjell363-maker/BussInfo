const CLIENT_NAME = 'telemark-bussinfo';
const VEHICLES_HTTP_ENDPOINT = 'https://api.entur.io/realtime/v2/vehicles/graphql';
const VEHICLES_WS_ENDPOINT = 'wss://api.entur.io/realtime/v2/vehicles/subscriptions';
const JOURNEY_PLANNER_ENDPOINT = 'https://api.entur.io/journey-planner/v3/graphql';

const TELEMARK_CENTER = [9.06, 59.35];
const TELEMARK_ZOOM = 9.2;
const STALE_MS = 15 * 60 * 1000;
const JOURNEY_CACHE_MS = 25 * 1000;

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

// State
const vehicles = new Map();
const journeyCache = new Map();
let selectedId = null;
let followSelected = false;
let isolateSelected = false;
let activeJourney = null;
let selectedStopIndex = null;
let journeyRefreshTimer = null;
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

function showError(msg) {
  if (!errorBanner) return;
  errorBanner.textContent = msg;
  errorBanner.classList.remove('hidden');
}

function hideError() {
  if (!errorBanner) return;
  errorBanner.classList.add('hidden');
}

// Vis uventede JS-feil rett i banneret så ingenting krasjer i stillhet
window.addEventListener('error', (e) => {
  if (e.filename && e.filename.includes('app.js')) {
    showError(`App-feil: ${e.message}`);
  }
});

// Sjekk at index.html er oppdatert til Steg 2
if (!isolateBtn || !stopListEl || !sheetBody) {
  showError('index.html er fortsatt på gammel versjon. Oppdater index.html til Steg 2 og trykk Ctrl + Shift + R.');
}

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

function ensureRouteLayers() {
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
          'selected', 8,
          'next', 7,
          'passed', 4,
          5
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
}

map.on('style.load', () => {
  ensureRouteLayers();
  if (activeJourney) {
    renderRouteOnMap();
  }
});

map.on('mouseenter', 'route-stops-circles', () => {
  map.getCanvas().style.cursor = 'pointer';
});

map.on('mouseleave', 'route-stops-circles', () => {
  map.getCanvas().style.cursor = '';
});

map.on('click', 'route-stops-circles', (e) => {
  const feature = e.features?.[0];
  if (!feature) return;
  const idx = Number(feature.properties?.index);
  if (!Number.isNaN(idx)) {
    selectStop(idx, false);
  }
});

map.on('click', (e) => {
  if (map.getLayer('route-stops-circles')) {
    const hits = map.queryRenderedFeatures(e.point, { layers: ['route-stops-circles'] });
    if (hits.length > 0) return;
  }
  closeSheet();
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
      map.flyTo({ center: lngLat, zoom: 13.5, duration: 800 });
    },
    () => {
      showError('Fikk ikke tilgang til GPS-posisjonen din.');
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
});

sheetClose?.addEventListener('click', closeSheet);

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

// Helpers
function parseTimestamp(val) {
  if (!val) return 0;
  if (typeof val === 'number') {
    return val < 1e12 ? val * 1000 : val;
  }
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

function formatClock(isoString) {
  if (!isoString) return '--:--';
  return new Intl.DateTimeFormat('no-NO', {
    timeZone: 'Europe/Oslo',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(isoString));
}

function formatDelay(delaySec) {
  if (delaySec === null || delaySec === undefined) {
    return { text: 'Ukjent avvik', cls: '' };
  }
  const abs = Math.abs(delaySec);
  if (abs < 60) {
    return { text: 'I rute', cls: 'on-time' };
  }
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

function getVehicleKey(v) {
  if (v.vehicleId) return String(v.vehicleId);
  if (v.serviceJourney?.id) return String(v.serviceJourney.id);
  if (v.line?.lineRef && v.location) {
    return `${v.line.lineRef}-${v.location.latitude.toFixed(4)}-${v.location.longitude.toFixed(4)}`;
  }
  return null;
}

function isFarteBus(v) {
  if (!v || !v.location) return false;
  const mode = String(v.mode || '').toLowerCase();
  if (mode !== 'bus' && mode !== 'coach') return false;
  const ref = v.line?.lineRef || v.serviceJourney?.id || '';
  return ref.startsWith('TEL:');
}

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
  if (!isFarteBus(v)) return;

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
    renderSheet(entry);
    if (followSelected) {
      map.easeTo({ center: [longitude, latitude], duration: 500 });
    }
  }
}

function selectVehicle(key) {
  try {
    if (selectedId && vehicles.has(selectedId)) {
      vehicles.get(selectedId).el.classList.remove('selected');
    }

    selectedId = key;
    selectedStopIndex = null;
    followSelected = false;
    clearRouteFromMap();
    updateActionButtons();
    applyIsolation();

    const entry = vehicles.get(key);
    if (!entry) return;

    entry.el.classList.add('selected');
    renderSheet(entry);
    busSheet?.classList.add('open');
    busSheet?.setAttribute('aria-hidden', 'false');
    if (sheetBody) sheetBody.scrollTop = 0;

    map.easeTo({
      center: [entry.data.location.longitude, entry.data.location.latitude],
      zoom: Math.max(map.getZoom(), 12.5),
      duration: 500
    });

    loadJourneyForSelected(entry.data.serviceJourney?.id, false);

    clearInterval(journeyRefreshTimer);
    journeyRefreshTimer = setInterval(() => {
      if (selectedId && vehicles.has(selectedId)) {
        const current = vehicles.get(selectedId);
        loadJourneyForSelected(current.data.serviceJourney?.id, true);
      }
    }, 30000);
  } catch (err) {
    showError(`Kunne ikke åpne bussinfo: ${err.message}`);
  }
}

function closeSheet() {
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
  clearRouteFromMap();

  busSheet?.classList.remove('open');
  busSheet?.setAttribute('aria-hidden', 'true');
}

function renderSheet(entry) {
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

// Journey Planner v3 (Route geometry + live stop timeline)
async function queryServiceJourney(journeyId, dateStr) {
  const res = await fetch(JOURNEY_PLANNER_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'ET-Client-Name': CLIENT_NAME
    },
    body: JSON.stringify({
      query: buildServiceJourneyQuery(journeyId, dateStr)
    })
  });

  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(json.errors[0].message);
  return json.data?.serviceJourney || null;
}

async function loadJourneyForSelected(journeyId, silentRefresh) {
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
    let sj = null;
    const cached = journeyCache.get(journeyId);
    if (!silentRefresh && cached && Date.now() - cached.fetchedAt < JOURNEY_CACHE_MS) {
      sj = cached.data;
    } else {
      sj = await queryServiceJourney(journeyId, getNorwayDate(0));
      if (!sj?.estimatedCalls?.length) {
        const yesterdaySj = await queryServiceJourney(journeyId, getNorwayDate(-1));
        if (yesterdaySj?.estimatedCalls?.length) {
          sj = yesterdaySj;
        }
      }
      journeyCache.set(journeyId, { fetchedAt: Date.now(), data: sj });
    }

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

    const nextStopIndex = computeNextStopIndex(calls);
    const destination = calls[0]?.destinationDisplay?.frontText || calls[calls.length - 1]?.quay?.name || null;

    activeJourney = {
      journeyId,
      lineCoords,
      calls,
      nextStopIndex,
      destination
    };

    const entry = vehicles.get(selectedId);
    if (entry) renderSheet(entry);

    renderRouteOnMap();
    renderTimeline(!silentRefresh);
  } catch (err) {
    if (selectedId !== requestForVehicle) return;
    if (timelineStatus) timelineStatus.textContent = 'Kunne ikke hente rute';
    if (infoProgress) infoProgress.textContent = 'Feil';
    if (!silentRefresh && stopListEl) {
      stopListEl.innerHTML = `<div class="timeline-empty">Klarte ikke hente holdeplasser: ${err.message}</div>`;
    }
  }
}

function computeNextStopIndex(calls) {
  if (!calls.length) return -1;
  const now = Date.now();
  for (let i = 0; i < calls.length; i++) {
    const dep = calls[i].expectedDepartureTime || calls[i].expectedArrivalTime;
    if (dep && Date.parse(dep) >= now - 15000) {
      return i;
    }
  }
  return calls.length - 1;
}

function clearRouteFromMap() {
  activeJourney = null;
  if (stopPopup) {
    stopPopup.remove();
    stopPopup = null;
  }
  const empty = { type: 'FeatureCollection', features: [] };
  if (map.getSource('route-line')) map.getSource('route-line').setData(empty);
  if (map.getSource('route-stops')) map.getSource('route-stops').setData(empty);
}

function renderRouteOnMap() {
  if (!activeJourney) return;
  if (!map.isStyleLoaded()) return;
  ensureRouteLayers();

  const { lineCoords, calls, nextStopIndex } = activeJourney;

  const lineGeo = lineCoords.length > 1
    ? {
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: lineCoords },
          properties: {}
        }]
      }
    : { type: 'FeatureCollection', features: [] };

  map.getSource('route-line').setData(lineGeo);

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

function renderTimeline(autoScroll) {
  if (!activeJourney || !stopListEl) return;
  const { calls, nextStopIndex } = activeJourney;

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
    const expectedIso = isLast ? call.expectedArrivalTime : (call.expectedDepartureTime || call.expectedArrivalTime);
    const aimedIso = isLast ? call.aimedArrivalTime : (call.aimedDepartureTime || call.aimedArrivalTime);

    const expectedMs = expectedIso ? Date.parse(expectedIso) : 0;
    const aimedMs = aimedIso ? Date.parse(aimedIso) : 0;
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
    if (idx === nextStopIndex) {
      subEl.textContent = 'Neste stopp';
    } else if (idx === 0) {
      subEl.textContent = 'Start';
    } else if (isLast) {
      subEl.textContent = 'Endestopp';
    } else if (call.quay?.publicCode) {
      subEl.textContent = `Plattform ${call.quay.publicCode}`;
    }

    main.appendChild(nameEl);
    if (subEl.textContent) main.appendChild(subEl);

    const times = document.createElement('div');
    times.className = 'stop-times';

    const clockEl = document.createElement('span');
    clockEl.className = 'stop-clock';
    clockEl.textContent = formatClock(expectedIso);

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

    row.addEventListener('click', () => selectStop(idx, true));
    frag.appendChild(row);
  });

  stopListEl.innerHTML = '';
  stopListEl.appendChild(frag);

  updateSelectedStopBanner();

  if (autoScroll && nextStopIndex > 1) {
    const nextRow = stopListEl.querySelector(`.stop-row[data-index="${nextStopIndex}"]`);
    if (nextRow) {
      nextRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }
}

function selectStop(idx, panToStop) {
  if (!activeJourney || !activeJourney.calls[idx]) return;
  selectedStopIndex = idx;

  const call = activeJourney.calls[idx];
  const q = call.quay;

  renderRouteOnMap();
  renderTimeline(false);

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
    const expectedIso = isLast ? call.expectedArrivalTime : (call.expectedDepartureTime || call.expectedArrivalTime);
    const stopsAway = idx - activeJourney.nextStopIndex;
    const statusTxt = stopsAway < 0
      ? `Passert (${formatClock(expectedIso)})`
      : stopsAway === 0
        ? `Neste stopp · kl. ${formatClock(expectedIso)}`
        : `${stopsAway} stopp etter neste · kl. ${formatClock(expectedIso)}`;

    if (stopPopup) stopPopup.remove();
    stopPopup = new maplibregl.Popup({ closeButton: false, offset: 12 })
      .setLngLat([q.longitude, q.latitude])
      .setHTML(`<div class="stop-popup-title">${q.name}</div><div class="stop-popup-meta">${statusTxt}</div>`)
      .addTo(map);
  }

  const row = stopListEl?.querySelector(`.stop-row[data-index="${idx}"]`);
  if (row && !panToStop) {
    row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function updateSelectedStopBanner() {
  if (!selectedStopBanner) return;
  if (!activeJourney || selectedStopIndex === null || !activeJourney.calls[selectedStopIndex]) {
    selectedStopBanner.classList.add('hidden');
    return;
  }

  const call = activeJourney.calls[selectedStopIndex];
  const isLast = selectedStopIndex === activeJourney.calls.length - 1;
  const expectedIso = isLast ? call.expectedArrivalTime : (call.expectedDepartureTime || call.expectedArrivalTime);
  const minsUntil = expectedIso ? Math.round((Date.parse(expectedIso) - Date.now()) / 60000) : null;
  const stopsLeft = selectedStopIndex - activeJourney.nextStopIndex;

  let detail = '';
  if (stopsLeft < 0) {
    detail = `Passert kl. ${formatClock(expectedIso)}`;
  } else {
    const stopCount = stopsLeft + 1;
    const timePart = minsUntil !== null
      ? (minsUntil <= 0 ? 'ankommer nå' : `ca. ${minsUntil} min igjen`)
      : '';
    detail = `${stopCount} stopp igjen${timePart ? ` · ${timePart}` : ''} (kl. ${formatClock(expectedIso)})`;
  }

  selectedStopBanner.innerHTML = `<strong>${call.quay?.name || 'Valgt stopp'}:</strong> ${detail}`;
  selectedStopBanner.classList.remove('hidden');
}

function pruneStaleVehicles() {
  const now = Date.now();
  let removed = false;
  for (const [id, entry] of vehicles.entries()) {
    const ts = parseTimestamp(entry.data.lastUpdated);
    if (ts > 1577836800000 && now - ts > STALE_MS) {
      entry.marker.remove();
      vehicles.delete(id);
      if (id === selectedId) closeSheet();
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

setInterval(() => {
  if (selectedId && vehicles.has(selectedId) && sheetUpdated) {
    sheetUpdated.textContent = formatAge(vehicles.get(selectedId).data.lastUpdated);
  }
}, 1000);

setInterval(() => {
  if (activeJourney?.calls?.length) {
    const newNext = computeNextStopIndex(activeJourney.calls);
    if (newNext !== activeJourney.nextStopIndex) {
      activeJourney.nextStopIndex = newNext;
      renderRouteOnMap();
    }
    renderTimeline(false);
  }
}, 15000);

setInterval(pruneStaleVehicles, 30000);

fetchVehiclesHttp().then(() => {
  connectWebSocket();
});
