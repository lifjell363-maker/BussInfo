const CLIENT_NAME = 'telemark-bussinfo';
const VEHICLES_HTTP_ENDPOINT = 'https://api.entur.io/realtime/v2/vehicles/graphql';
const VEHICLES_WS_ENDPOINT = 'wss://api.entur.io/realtime/v2/vehicles/subscriptions';
const JOURNEY_PLANNER_ENDPOINT = 'https://api.entur.io/journey-planner/v3/graphql';
const GEOCODER_ENDPOINT = 'https://api.entur.io/geocoder/v1/autocomplete';

const TELEMARK_CENTER = [9.06, 59.35];
const TELEMARK_ZOOM = 9.2;
const STALE_MS = 15 * 60 * 1000;
const JOURNEY_CACHE_MS = 25 * 1000;
const STOPS_MIN_ZOOM = 12;
const DELAY_FILTER_SEC = 180;
const ANIM_DURATION_MS = 1200;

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

const AUTHORITIES_QUERY = `
  query AllAuthorities {
    authorities {
      id
      name
    }
  }
`;

const SITUATIONS_QUERY = `
  query FarteSituations {
    situations(codespaces: ["TEL"]) {
      id
      severity
      validityPeriod {
        startTime
        endTime
      }
      summary {
        value
        language
      }
      description {
        value
        language
      }
      affects {
        __typename
        ... on AffectedLine {
          line {
            id
            publicCode
            name
            transportMode
          }
        }
        ... on AffectedStopPlace {
          stopPlace {
            id
            name
          }
        }
      }
    }
  }
`;

function buildLinesByAuthorityQuery(authorityIds) {
  return `
    query FarteLines {
      lines(authorities: ${JSON.stringify(authorityIds)}) {
        id
        publicCode
        name
        transportMode
      }
    }
  `;
}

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

// ==========================================
// STATE
// ==========================================
const vehicles = new Map();
const journeyCache = new Map();
const lineRouteCache = new Map();
const loadedStops = new Map();
const allFarteLines = new Map();
let activeAlerts = [];
let alertsLoadError = false;

let activeTab = 'map';
let selectedId = null;
let followSelected = false;
let isolateSelected = false;
let activeJourney = null;
let selectedStopIndex = null;
let journeyRefreshTimer = null;

// Map filters
let filterLine = null;
let onlyDelayedFilter = false;

// Stop mode
let stopsVisible = true;
let stopsFetchTimer = null;
let activeStop = null;
let stopRefreshTimer = null;
let routePreview = null;

// Line overview mode
let activeLineView = null;
let linesShowOnlyActive = true;

// Sheet snap state ('closed' | 'peek' | 'half' | 'full')
let activeSheetEl = null;
let activeSheetSnap = 'closed';

// Search & recent
let searchDebounceTimer = null;
let searchAbortController = null;
let recentItems = loadRecent();
let favorites = loadFavorites();

// Animation & touch guards
let animFrameId = null;
let lastMarkerClickAt = 0;

let stopPopup = null;
let userMarker = null;
let userCoords = null;
let ws = null;
let wsConnected = false;
let pollTimer = null;
let reconnectTimer = null;
let currentTheme = localStorage.getItem('bussinfo-theme') || 'dark';

const STOP_LAYER_IDS = ['farte-stops-circles', 'farte-stops-h', 'farte-stops-labels'];

// DOM
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const activeFilterPill = document.getElementById('active-filter-pill');
const activeFilterText = document.getElementById('active-filter-text');
const activeFilterClear = document.getElementById('active-filter-clear');
const errorBanner = document.getElementById('error-banner');
const themeBtn = document.getElementById('theme-btn');
const mapControls = document.getElementById('map-controls');
const delayedFilterBtn = document.getElementById('delayed-filter-btn');
const stopsToggleBtn = document.getElementById('stops-toggle-btn');
const centerBtn = document.getElementById('center-btn');
const gpsBtn = document.getElementById('gps-btn');

const navButtons = document.querySelectorAll('.nav-btn');
const alertsBadge = document.getElementById('alerts-badge');
const drawers = {
  search: document.getElementById('drawer-search'),
  lines: document.getElementById('drawer-lines'),
  favorites: document.getElementById('drawer-favorites'),
  alerts: document.getElementById('drawer-alerts')
};

const globalSearchInput = document.getElementById('global-search-input');
const globalSearchClear = document.getElementById('global-search-clear');
const searchResultsBody = document.getElementById('search-results-body');

const linesSummary = document.getElementById('lines-summary');
const linesSearchInput = document.getElementById('lines-search-input');
const linesModeActiveBtn = document.getElementById('lines-mode-active');
const linesModeAllBtn = document.getElementById('lines-mode-all');
const linesListBody = document.getElementById('lines-list-body');

const favoritesBody = document.getElementById('favorites-body');
const alertsSummary = document.getElementById('alerts-summary');
const alertsBody = document.getElementById('alerts-body');

const busSheet = document.getElementById('bus-sheet');
const sheetBody = document.getElementById('sheet-body');
const sheetClose = document.getElementById('sheet-close');
const busFavBtn = document.getElementById('bus-fav-btn');
const followBtn = document.getElementById('follow-btn');
const isolateBtn = document.getElementById('isolate-btn');
const sheetLine = document.getElementById('sheet-line');
const sheetName = document.getElementById('sheet-name');
const sheetSubline = document.getElementById('sheet-subline');
const sheetDelay = document.getElementById('sheet-delay');
const sheetUpdated = document.getElementById('sheet-updated');
const busAlertsBox = document.getElementById('bus-alerts-box');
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
const stopFavBtn = document.getElementById('stop-fav-btn');
const stopSheetName = document.getElementById('stop-sheet-name');
const stopSheetSub = document.getElementById('stop-sheet-sub');
const stopLinesBar = document.getElementById('stop-lines-bar');
const routePreviewBar = document.getElementById('route-preview-bar');
const stopAlertsBox = document.getElementById('stop-alerts-box');
const stopBoardStatus = document.getElementById('stop-board-status');
const departuresListEl = document.getElementById('departures-list');

const lineSheet = document.getElementById('line-sheet');
const lineSheetBody = document.getElementById('line-sheet-body');
const lineSheetClose = document.getElementById('line-sheet-close');
const lineFavBtn = document.getElementById('line-fav-btn');
const lineSheetCode = document.getElementById('line-sheet-code');
const lineSheetName = document.getElementById('line-sheet-name');
const lineSheetSub = document.getElementById('line-sheet-sub');
const lineFilterMapBtn = document.getElementById('line-filter-map-btn');
const lineDirControls = document.getElementById('line-dir-controls');
const lineAlertsBox = document.getElementById('line-alerts-box');
const lineActiveCount = document.getElementById('line-active-count');
const lineBusesList = document.getElementById('line-buses-list');
const lineStopsCount = document.getElementById('line-stops-count');
const lineStopsList = document.getElementById('line-stops-list');

// ==========================================
// DRAGGABLE BOTTOM SHEETS (APP FEEL)
// ==========================================
function isMobileLayout() {
  return window.innerWidth < 720;
}

function getSheetSnapOffset(sheetEl, snap) {
  if (!isMobileLayout()) return 0;
  const h = sheetEl.offsetHeight || Math.round(window.innerHeight * 0.86);
  const topEl = sheetEl.querySelector('.sheet-top');
  const peekHeight = Math.min(Math.max((topEl?.offsetHeight || 145) + 12, 130), Math.round(h * 0.42));
  const halfHeight = Math.round(window.innerHeight * 0.48);

  if (snap === 'full') return 0;
  if (snap === 'half') return Math.max(0, h - halfHeight);
  if (snap === 'peek') return Math.max(0, h - peekHeight);
  return h + 40;
}

function setSheetSnap(sheetEl, snap) {
  if (!sheetEl) return;
  if (snap === 'closed') {
    sheetEl.classList.remove('open', 'dragging');
    sheetEl.style.transform = '';
    sheetEl.setAttribute('aria-hidden', 'true');
    if (activeSheetEl === sheetEl) {
      activeSheetEl = null;
      activeSheetSnap = 'closed';
    }
    updateMapControlsPosition();
    return;
  }

  activeSheetEl = sheetEl;
  activeSheetSnap = snap;
  sheetEl.classList.remove('dragging');
  sheetEl.classList.add('open');
  sheetEl.setAttribute('aria-hidden', 'false');

  if (isMobileLayout()) {
    const y = getSheetSnapOffset(sheetEl, snap);
    sheetEl.style.transform = `translate3d(0, ${y}px, 0)`;
  } else {
    sheetEl.style.transform = '';
  }

  updateMapControlsPosition();
}

function updateMapControlsPosition() {
  if (!mapControls) return;
  const drawerOpen = activeTab !== 'map';
  const sheetCovers = (activeSheetEl && (activeSheetSnap === 'half' || activeSheetSnap === 'full')) || drawerOpen;
  const sheetPeeks = Boolean(activeSheetEl && activeSheetSnap === 'peek' && !drawerOpen);

  mapControls.classList.toggle('sheet-covered', sheetCovers);
  mapControls.classList.toggle('sheet-peek', sheetPeeks);
}

function getActiveMapPadding() {
  if (!isMobileLayout()) {
    const hasPanel = Boolean(activeSheetEl || activeTab !== 'map');
    return { top: 72, bottom: 84, left: hasPanel ? 440 : 48, right: 64 };
  }
  if (activeSheetEl) {
    if (activeSheetSnap === 'peek') {
      return { top: 68, bottom: 185, left: 24, right: 24 };
    }
    return { top: 68, bottom: Math.round(window.innerHeight * 0.50), left: 24, right: 24 };
  }
  return { top: 68, bottom: 92, left: 24, right: 24 };
}

function attachSheetDrag(sheetEl) {
  const dragZone = sheetEl.querySelector('.sheet-draggable');
  const handleZone = sheetEl.querySelector('.sheet-handle-zone');
  if (!dragZone) return;

  let startY = 0;
  let startOffset = 0;
  let currentOffset = 0;
  let dragging = false;
  let moved = false;

  dragZone.addEventListener('pointerdown', (e) => {
    if (!isMobileLayout()) return;
    if (e.target.closest('button, input, a')) return;

    dragging = true;
    moved = false;
    startY = e.clientY;
    startOffset = getSheetSnapOffset(sheetEl, activeSheetSnap === 'closed' ? 'half' : activeSheetSnap);
    currentOffset = startOffset;
    sheetEl.classList.add('dragging');
    try {
      dragZone.setPointerCapture(e.pointerId);
    } catch {}
  });

  dragZone.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dy = e.clientY - startY;
    if (Math.abs(dy) > 5) moved = true;
    if (!moved) return;

    const h = sheetEl.offsetHeight || window.innerHeight * 0.86;
    currentOffset = Math.max(0, Math.min(h + 40, startOffset + dy));
    sheetEl.style.transform = `translate3d(0, ${currentOffset}px, 0)`;
  });

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    sheetEl.classList.remove('dragging');

    if (!moved) return;

    const fullY = getSheetSnapOffset(sheetEl, 'full');
    const halfY = getSheetSnapOffset(sheetEl, 'half');
    const peekY = getSheetSnapOffset(sheetEl, 'peek');
    const dy = currentOffset - startOffset;

    // Close if dragged well past peek
    if (currentOffset > peekY + 75 || (startOffset >= peekY - 10 && dy > 55)) {
      closeAllDetailSheets();
      return;
    }

    // Snap directionally on quick flicks, otherwise nearest snap point
    let nextSnap = 'half';
    if (dy < -45) {
      nextSnap = startOffset > halfY + 20 ? 'half' : 'full';
    } else if (dy > 45) {
      nextSnap = startOffset < halfY - 20 ? 'half' : 'peek';
    } else {
      const dists = [
        { snap: 'full', d: Math.abs(currentOffset - fullY) },
        { snap: 'half', d: Math.abs(currentOffset - halfY) },
        { snap: 'peek', d: Math.abs(currentOffset - peekY) }
      ].sort((a, b) => a.d - b.d);
      nextSnap = dists[0].snap;
    }

    setSheetSnap(sheetEl, nextSnap);
  };

  dragZone.addEventListener('pointerup', finishDrag);
  dragZone.addEventListener('pointercancel', finishDrag);

  handleZone?.addEventListener('click', () => {
    if (!isMobileLayout() || moved) return;
    const order = { half: 'full', full: 'peek', peek: 'half' };
    setSheetSnap(sheetEl, order[activeSheetSnap] || 'half');
  });
}

[busSheet, stopSheet, lineSheet].forEach(attachSheetDrag);

window.addEventListener('resize', () => {
  if (activeSheetEl && activeSheetSnap !== 'closed') {
    setSheetSnap(activeSheetEl, activeSheetSnap);
  }
});

// ==========================================
// STORAGE (FAVORITES & RECENT)
// ==========================================
function loadFavorites() {
  try {
    const raw = JSON.parse(localStorage.getItem('bussinfo-favorites') || '{}');
    return {
      stops: Array.isArray(raw.stops) ? raw.stops : [],
      lines: Array.isArray(raw.lines) ? raw.lines : []
    };
  } catch {
    return { stops: [], lines: [] };
  }
}

function saveFavorites() {
  localStorage.setItem('bussinfo-favorites', JSON.stringify(favorites));
  updateFavoriteButtons();
  if (activeTab === 'favorites') renderFavoritesDrawer();
  if (activeTab === 'lines') renderLinesDrawer();
}

function loadRecent() {
  try {
    const raw = JSON.parse(localStorage.getItem('bussinfo-recent') || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function addRecent(item) {
  if (!item?.id || !item?.type) return;
  recentItems = recentItems.filter((r) => !(r.type === item.type && r.id === item.id));
  recentItems.unshift(item);
  recentItems = recentItems.slice(0, 6);
  localStorage.setItem('bussinfo-recent', JSON.stringify(recentItems));
}

function isFavoriteStop(stopId) {
  return favorites.stops.some((s) => s.id === stopId);
}

function isFavoriteLine(lineId) {
  return favorites.lines.some((l) => l.id === lineId);
}

function toggleFavoriteStop(stopObj) {
  if (!stopObj?.id) return;
  const idx = favorites.stops.findIndex((s) => s.id === stopObj.id);
  if (idx >= 0) favorites.stops.splice(idx, 1);
  else {
    favorites.stops.unshift({
      id: stopObj.id,
      name: stopObj.name || 'Holdeplass',
      lat: stopObj.lat ?? null,
      lon: stopObj.lon ?? null
    });
  }
  saveFavorites();
}

function toggleFavoriteLine(lineObj) {
  if (!lineObj?.id) return;
  const idx = favorites.lines.findIndex((l) => l.id === lineObj.id);
  if (idx >= 0) favorites.lines.splice(idx, 1);
  else {
    favorites.lines.unshift({
      id: lineObj.id,
      publicCode: lineObj.publicCode || '?',
      name: lineObj.name || ''
    });
  }
  saveFavorites();
}

function updateFavoriteButtons() {
  if (stopFavBtn && activeStop) {
    stopFavBtn.classList.toggle('saved', isFavoriteStop(activeStop.id));
  }
  if (lineFavBtn && activeLineView?.line) {
    lineFavBtn.classList.toggle('saved', isFavoriteLine(activeLineView.line.id));
  }
  if (busFavBtn && selectedId && vehicles.has(selectedId)) {
    const lineRef = vehicles.get(selectedId).data?.line?.lineRef;
    busFavBtn.classList.toggle('saved', Boolean(lineRef && isFavoriteLine(lineRef)));
  }
}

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
          'interpolate', ['linear'], ['zoom'],
          12, ['case', ['==', ['get', 'selected'], true], 8.5, 5],
          14, ['case', ['==', ['get', 'selected'], true], 10.5, 8],
          16, ['case', ['==', ['get', 'selected'], true], 12, 9.5]
        ],
        'circle-color': [
          'case',
          ['==', ['get', 'selected'], true], '#f59e0b',
          '#0284c7'
        ],
        'circle-stroke-color': [
          'case',
          ['==', ['get', 'selected'], true], '#ffffff',
          currentTheme === 'dark' ? '#e2e8f0' : '#ffffff'
        ],
        'circle-stroke-width': [
          'case',
          ['==', ['get', 'selected'], true], 2.5,
          1.8
        ],
        'circle-opacity': 0.96
      }
    });
  }

  if (!map.getLayer('farte-stops-h')) {
    map.addLayer({
      id: 'farte-stops-h',
      type: 'symbol',
      source: 'farte-stops',
      minzoom: 13.5,
      layout: {
        'text-field': 'H',
        'text-size': 9,
        'text-allow-overlap': true,
        'text-ignore-placement': true
      },
      paint: {
        'text-color': '#ffffff'
      }
    });
  }

  if (!map.getLayer('farte-stops-labels')) {
    map.addLayer({
      id: 'farte-stops-labels',
      type: 'symbol',
      source: 'farte-stops',
      minzoom: 14.0,
      layout: {
        'text-field': ['get', 'name'],
        'text-size': 11,
        'text-offset': [0, 1.35],
        'text-anchor': 'top',
        'text-max-width': 10
      },
      paint: {
        'text-color': currentTheme === 'dark' ? '#e2e8f0' : '#0f172a',
        'text-halo-color': currentTheme === 'dark' ? '#0c0e13' : '#ffffff',
        'text-halo-width': 1.6
      }
    });
  }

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
        'line-color': currentTheme === 'dark' ? '#090b10' : '#ffffff',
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
        'line-color': [
          'match', ['get', 'part'],
          'passed', '#64748b',
          '#3b82f6'
        ],
        'line-width': [
          'match', ['get', 'part'],
          'passed', 3.6,
          4.6
        ],
        'line-opacity': [
          'match', ['get', 'part'],
          'passed', 0.65,
          0.96
        ]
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
          'next', 7.2,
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
          'passed', '#0c0e13',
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
  for (const layerId of STOP_LAYER_IDS) {
    if (map.getLayer(layerId)) {
      map.setLayoutProperty(layerId, 'visibility', vis);
    }
  }
}

map.on('style.load', () => {
  ensureMapLayers();
  renderStopsLayer();
  if (activeJourney) renderBusRouteOnMap();
  else if (routePreview) renderPreviewRouteOnMap();
  scheduleStopsFetch();
});

map.on('moveend', () => {
  scheduleStopsFetch();
});

for (const layerId of ['route-stops-circles', ...STOP_LAYER_IDS]) {
  map.on('mouseenter', layerId, () => {
    map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', layerId, () => {
    map.getCanvas().style.cursor = '';
  });
}

map.on('click', (e) => {
  if (Date.now() - lastMarkerClickAt < 250) return;

  const hitBox = [
    [e.point.x - 8, e.point.y - 8],
    [e.point.x + 8, e.point.y + 8]
  ];

  if (map.getLayer('route-stops-circles')) {
    const routeHits = map.queryRenderedFeatures(hitBox, { layers: ['route-stops-circles'] });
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

  if (stopsVisible && !isolateSelected) {
    const activeStopLayers = STOP_LAYER_IDS.filter((id) => map.getLayer(id));
    if (activeStopLayers.length > 0) {
      const stopHits = map.queryRenderedFeatures(hitBox, { layers: activeStopLayers });
      if (stopHits.length > 0) {
        const props = stopHits[0].properties || {};
        if (props.id) {
          openStopSheet(props.id, props.name, stopHits[0].geometry.coordinates);
        }
        return;
      }
    }
  }

  // On mobile, tapping map while sheet is half/full gently minimizes it to peek; tapping again closes
  if (isMobileLayout() && activeSheetEl && activeSheetSnap !== 'peek') {
    setSheetSnap(activeSheetEl, 'peek');
    return;
  }

  closeAllDetailSheets();
  if (activeTab !== 'map') setActiveTab('map');
});

map.on('dragstart', () => {
  if (followSelected) {
    followSelected = false;
    updateActionButtons();
  }
});

// ==========================================
// NAVIGATION & FILTERS
// ==========================================
function setActiveTab(tab) {
  activeTab = tab;
  navButtons.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  if (tab !== 'map') {
    closeAllDetailSheets();
  }

  for (const [key, el] of Object.entries(drawers)) {
    const isOpen = key === tab;
    el?.classList.toggle('open', isOpen);
    el?.setAttribute('aria-hidden', String(!isOpen));
  }

  updateMapControlsPosition();

  if (tab === 'search') {
    renderSearchResults(globalSearchInput?.value || '');
    if (!isMobileLayout()) setTimeout(() => globalSearchInput?.focus(), 180);
  } else if (tab === 'lines') {
    renderLinesDrawer();
  } else if (tab === 'favorites') {
    renderFavoritesDrawer();
  } else if (tab === 'alerts') {
    renderAlertsDrawer();
  }
}

navButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    if (target === activeTab && target !== 'map') {
      setActiveTab('map');
    } else {
      setActiveTab(target);
    }
  });
});

document.querySelectorAll('.drawer-close').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTab('map'));
});

function setMapLineFilter(lineObj) {
  filterLine = lineObj || null;
  updateFilterUI();
  applyVehicleVisibility();
  updateStatusBar();
  if (activeLineView?.line) updateLineFilterButton();
}

function updateFilterUI() {
  delayedFilterBtn?.classList.toggle('warn-active', onlyDelayedFilter);

  const parts = [];
  if (filterLine) parts.push(`Linje ${filterLine.publicCode}`);
  if (onlyDelayedFilter) parts.push('Forsinket 3+ min');

  if (parts.length > 0) {
    activeFilterText.textContent = parts.join(' · ');
    activeFilterPill.classList.remove('hidden');
  } else {
    activeFilterPill.classList.add('hidden');
  }
}

activeFilterClear?.addEventListener('click', () => {
  filterLine = null;
  onlyDelayedFilter = false;
  updateFilterUI();
  applyVehicleVisibility();
  updateStatusBar();
  if (activeLineView?.line) updateLineFilterButton();
});

delayedFilterBtn?.addEventListener('click', () => {
  onlyDelayedFilter = !onlyDelayedFilter;
  updateFilterUI();
  applyVehicleVisibility();
  updateStatusBar();
});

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
  map.flyTo({
    center: TELEMARK_CENTER,
    zoom: TELEMARK_ZOOM,
    padding: getActiveMapPadding(),
    duration: 700
  });
});

gpsBtn?.addEventListener('click', () => {
  locateUser((lngLat) => {
    followSelected = false;
    updateActionButtons();
    map.flyTo({
      center: lngLat,
      zoom: 14,
      padding: getActiveMapPadding(),
      duration: 750
    });
  });
});

function locateUser(onSuccess) {
  if (!navigator.geolocation) {
    showError('Nettleseren støtter ikke posisjon (GPS).');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      hideError();
      const lngLat = [pos.coords.longitude, pos.coords.latitude];
      userCoords = lngLat;
      if (!userMarker) {
        const el = document.createElement('div');
        el.className = 'user-dot';
        userMarker = new maplibregl.Marker({ element: el }).setLngLat(lngLat).addTo(map);
      } else {
        userMarker.setLngLat(lngLat);
      }
      if (onSuccess) onSuccess(lngLat);
    },
    () => showError('Fikk ikke tilgang til GPS-posisjonen din.'),
    { enableHighAccuracy: true, timeout: 8000 }
  );
}

sheetClose?.addEventListener('click', closeAllDetailSheets);
stopSheetClose?.addEventListener('click', closeAllDetailSheets);
lineSheetClose?.addEventListener('click', closeAllDetailSheets);

busFavBtn?.addEventListener('click', () => {
  if (!selectedId || !vehicles.has(selectedId)) return;
  const line = vehicles.get(selectedId).data?.line;
  if (!line?.lineRef) return;
  toggleFavoriteLine({ id: line.lineRef, publicCode: line.publicCode, name: line.lineName });
});

stopFavBtn?.addEventListener('click', () => {
  if (!activeStop) return;
  toggleFavoriteStop(activeStop);
});

lineFavBtn?.addEventListener('click', () => {
  if (!activeLineView?.line) return;
  toggleFavoriteLine(activeLineView.line);
});

followBtn?.addEventListener('click', () => {
  if (!selectedId) return;
  followSelected = !followSelected;
  updateActionButtons();
  const entry = vehicles.get(selectedId);
  if (followSelected && entry?.data?.location) {
    if (isMobileLayout() && activeSheetSnap === 'full') {
      setSheetSnap(busSheet, 'peek');
    }
    map.flyTo({
      center: [entry.data.location.longitude, entry.data.location.latitude],
      zoom: Math.max(map.getZoom(), 14),
      padding: getActiveMapPadding(),
      duration: 600
    });
  }
});

isolateBtn?.addEventListener('click', () => {
  if (!selectedId) return;
  isolateSelected = !isolateSelected;
  updateActionButtons();
  applyVehicleVisibility();
  applyStopsVisibility();
});

lineFilterMapBtn?.addEventListener('click', () => {
  if (!activeLineView?.line) return;
  if (filterLine?.id === activeLineView.line.id) {
    setMapLineFilter(null);
  } else {
    setMapLineFilter(activeLineView.line);
  }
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

function updateLineFilterButton() {
  if (!lineFilterMapBtn || !activeLineView?.line) return;
  const isFiltered = filterLine?.id === activeLineView.line.id;
  lineFilterMapBtn.classList.toggle('active', isFiltered);
  lineFilterMapBtn.textContent = isFiltered ? 'Fjern kartfilter (vis alle)' : 'Filtrer kartet på linja';
}

function doesVehicleMatchFilters(key, entry) {
  if (isolateSelected && selectedId !== null) {
    return key === selectedId;
  }
  if (filterLine) {
    const vLineRef = entry.data?.line?.lineRef;
    const vCode = entry.data?.line?.publicCode;
    if (vLineRef !== filterLine.id && vCode !== filterLine.publicCode) return false;
  }
  if (onlyDelayedFilter && (entry.data?.delay ?? 0) < DELAY_FILTER_SEC) {
    return false;
  }
  return true;
}

function applyVehicleVisibility() {
  for (const [key, entry] of vehicles.entries()) {
    entry.el.classList.toggle('hidden-bus', !doesVehicleMatchFilters(key, entry));
  }
}

function updateStatusBar() {
  const total = vehicles.size;
  let visibleCount = 0;
  for (const [key, entry] of vehicles.entries()) {
    if (doesVehicleMatchFilters(key, entry)) visibleCount++;
  }

  const modeLabel = wsConnected ? 'Live' : 'Oppdaterer';
  statusDot.className = 'status-dot ' + (wsConnected ? 'live' : '');

  if (filterLine || onlyDelayedFilter || isolateSelected) {
    statusText.textContent = `${modeLabel} · ${visibleCount} av ${total} busser`;
  } else {
    statusText.textContent = `${modeLabel} · ${total} Farte-${total === 1 ? 'buss' : 'busser'}`;
  }
}

// ==========================================
// HELPERS (GEO, TIME, FORMATTING)
// ==========================================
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

function splitPolylineAtDistance(coords, cumDist, targetS) {
  if (!coords || coords.length < 2 || !cumDist || targetS === null || targetS <= 0) {
    return { passed: [], remaining: coords || [] };
  }
  const total = cumDist[cumDist.length - 1];
  if (targetS >= total) {
    return { passed: coords, remaining: [] };
  }

  for (let i = 0; i < cumDist.length - 1; i++) {
    if (cumDist[i + 1] >= targetS) {
      const segLen = Math.max(0.001, cumDist[i + 1] - cumDist[i]);
      const frac = Math.max(0, Math.min(1, (targetS - cumDist[i]) / segLen));
      const splitPt = [
        coords[i][0] + (coords[i + 1][0] - coords[i][0]) * frac,
        coords[i][1] + (coords[i + 1][1] - coords[i][1]) * frac
      ];
      return {
        passed: [...coords.slice(0, i + 1), splitPt],
        remaining: [splitPt, ...coords.slice(i + 1)]
      };
    }
  }
  return { passed: [], remaining: coords };
}

function projectPointOnSegment(lat, lon, aLon, aLat, bLon, bLat) {
  const cosLat = Math.cos((lat * Math.PI) / 180);
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * cosLat;

  const bx = (bLon - aLon) * mPerDegLon;
  const by = (bLat - aLat) * mPerDegLat;
  const px = (lon - aLon) * mPerDegLon;
  const py = (lat - aLat) * mPerDegLat;

  const lenSq = bx * bx + by * by;
  let t = 0;
  if (lenSq > 0.0001) t = Math.max(0, Math.min(1, (px * bx + py * by) / lenSq));
  const distM = Math.hypot(px - t * bx, py - t * by);
  return { distM, alongM: t * Math.sqrt(lenSq) };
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
      if (i > 0 && segEndS < prevS - 25) continue;
      if (i === 0 && totalLen > 2000 && segStartS > totalLen * 0.45) continue;

      const proj = projectPointOnSegment(
        q.latitude, q.longitude,
        coords[k][0], coords[k][1],
        coords[k + 1][0], coords[k + 1][1]
      );
      const s = segStartS + proj.alongM;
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

    if (busBearing !== null && (aLat !== bLat || aLon !== bLon)) {
      const diff = angleDiff(busBearing, segmentBearing(aLat, aLon, bLat, bLon));
      if (diff > 100) score += 200;
      else if (diff > 55) score += 45;
    }

    if (journey.lastBusS !== null && s < journey.lastBusS - 180) {
      score += 110;
    }

    score += Math.abs(s - timeHintS) * 0.0025;

    if (score < bestScore) {
      bestScore = score;
      bestDist = proj.distM;
      bestS = s;
    }
  }

  if (bestDist > 450) return fallbackByTime();

  journey.lastBusS = bestS;
  const PASS_MARGIN_M = 35;
  for (let i = 0; i < stopChainage.length; i++) {
    if (stopChainage[i] > bestS - PASS_MARGIN_M) return i;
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
  const ts = parseTimestamp(msOrIso);
  if (!ts) return '--:--';
  return new Intl.DateTimeFormat('no-NO', {
    timeZone: 'Europe/Oslo',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(ts));
}

function formatDateTimeShort(val) {
  const ts = parseTimestamp(val);
  if (!ts) return '';
  return new Intl.DateTimeFormat('no-NO', {
    timeZone: 'Europe/Oslo',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(ts));
}

function formatDelay(delaySec) {
  if (delaySec === null || delaySec === undefined) return { text: 'Ukjent avvik', cls: '' };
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
  return `Oppdatert for ${Math.floor(diffSec / 60)} min siden`;
}

function formatDistance(meters) {
  if (meters < 1000) return `${Math.round(meters / 10) * 10} m`;
  return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
}

function compareLineCodes(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'no', { numeric: true, sensitivity: 'base' });
}

function pickNorwegianText(arr) {
  if (!Array.isArray(arr) || !arr.length) return '';
  const no = arr.find((x) => ['no', 'nb', 'nn'].includes(String(x.language || '').toLowerCase()) && x.value);
  if (no) return no.value.trim();
  const any = arr.find((x) => x.value);
  return any ? any.value.trim() : '';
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

function getCleanVehicleId(v) {
  const raw = v?.vehicleId ? String(v.vehicleId) : '';
  return raw ? (raw.includes(':') ? raw.split(':').pop() : raw) : 'Ukjent';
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
    if (entry.data?.serviceJourney?.id === journeyId) return { key, entry };
  }
  return null;
}

function getActiveBusesForLine(lineId, publicCode) {
  const list = [];
  for (const [key, entry] of vehicles.entries()) {
    const vLineRef = entry.data?.line?.lineRef;
    const vCode = entry.data?.line?.publicCode;
    if ((lineId && vLineRef === lineId) || (publicCode && vCode === publicCode)) {
      list.push({ key, entry });
    }
  }
  return list;
}

function getAlertsForLine(lineId) {
  if (!lineId) return [];
  return activeAlerts.filter((a) => a.lines.some((l) => l.id === lineId));
}

function getAlertsForStop(stopPlaceId, lineIds = []) {
  const lineSet = new Set(lineIds);
  return activeAlerts.filter((a) =>
    a.stops.some((s) => s.id === stopPlaceId) ||
    a.lines.some((l) => lineSet.has(l.id))
  );
}

function renderInlineAlerts(container, alerts) {
  if (!container) return;
  if (!alerts.length) {
    container.classList.add('hidden');
    container.innerHTML = '';
    return;
  }
  container.innerHTML = alerts.slice(0, 3).map((a) => `
    <div class="inline-alert-item">
      <strong>${escapeHtml(a.summary || 'Trafikkmelding')}</strong>
      ${a.description ? `<span>${escapeHtml(a.description)}</span>` : ''}
    </div>
  `).join('');
  container.classList.remove('hidden');
}

// ==========================================
// SMOOTH BUS POSITION ANIMATION
// ==========================================
function startVehicleAnimationLoop() {
  if (animFrameId !== null) return;
  const tick = (now) => {
    let anyActive = false;
    for (const entry of vehicles.values()) {
      if (!entry.anim) continue;
      const elapsed = now - entry.anim.startTime;
      const t = Math.min(1, elapsed / entry.anim.duration);
      const ease = 1 - Math.pow(1 - t, 3);
      const lng = entry.anim.fromLng + (entry.anim.toLng - entry.anim.fromLng) * ease;
      const lat = entry.anim.fromLat + (entry.anim.toLat - entry.anim.fromLat) * ease;
      entry.marker.setLngLat([lng, lat]);
      if (t >= 1) {
        entry.anim = null;
      } else {
        anyActive = true;
      }
    }
    if (anyActive) {
      animFrameId = requestAnimationFrame(tick);
    } else {
      animFrameId = null;
    }
  };
  animFrameId = requestAnimationFrame(tick);
}

// ==========================================
// ENTUR API LOADERS (LINES & ALERTS)
// ==========================================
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

async function loadAllFarteLines() {
  try {
    const authData = await queryJourneyPlanner(AUTHORITIES_QUERY);
    const telAuthIds = (authData?.authorities || [])
      .map((a) => a.id)
      .filter((id) => String(id).startsWith('TEL:'));

    if (!telAuthIds.length) return;

    const linesData = await queryJourneyPlanner(buildLinesByAuthorityQuery(telAuthIds));
    for (const l of linesData?.lines || []) {
      if (isFarteBusLine(l)) {
        allFarteLines.set(l.id, {
          id: l.id,
          publicCode: l.publicCode || '?',
          name: l.name || ''
        });
      }
    }
    if (activeTab === 'lines') renderLinesDrawer();
  } catch (err) {
    console.warn('Klarte ikke hente komplett Farte-linjeliste:', err.message);
  }
}

async function loadFarteAlerts() {
  try {
    const data = await queryJourneyPlanner(SITUATIONS_QUERY);
    const now = Date.now();
    const parsed = [];

    for (const s of data?.situations || []) {
      const endMs = parseTimestamp(s.validityPeriod?.endTime);
      if (endMs && endMs < now) continue;

      const summary = pickNorwegianText(s.summary);
      const description = pickNorwegianText(s.description);
      if (!summary && !description) continue;

      const linesMap = new Map();
      const stopsMap = new Map();
      let hasFerryOnly = false;
      let hasAnyAffectedLine = false;

      for (const aff of s.affects || []) {
        if (aff.__typename === 'AffectedLine' && aff.line) {
          hasAnyAffectedLine = true;
          if (isFarteBusLine(aff.line)) {
            linesMap.set(aff.line.id, {
              id: aff.line.id,
              publicCode: aff.line.publicCode || '?',
              name: aff.line.name || ''
            });
          } else {
            hasFerryOnly = true;
          }
        } else if (aff.__typename === 'AffectedStopPlace' && aff.stopPlace) {
          stopsMap.set(aff.stopPlace.id, {
            id: aff.stopPlace.id,
            name: aff.stopPlace.name
          });
        }
      }

      if (hasAnyAffectedLine && hasFerryOnly && linesMap.size === 0) continue;

      parsed.push({
        id: s.id,
        severity: String(s.severity || '').toLowerCase(),
        startTime: s.validityPeriod?.startTime || null,
        endTime: s.validityPeriod?.endTime || null,
        summary: summary || 'Trafikkavvik',
        description: description === summary ? '' : description,
        lines: Array.from(linesMap.values()).sort((a, b) => compareLineCodes(a.publicCode, b.publicCode)),
        stops: Array.from(stopsMap.values())
      });
    }

    alertsLoadError = false;
    activeAlerts = parsed;

    if (alertsBadge) {
      if (activeAlerts.length > 0) {
        alertsBadge.textContent = String(activeAlerts.length);
        alertsBadge.classList.remove('hidden');
      } else {
        alertsBadge.classList.add('hidden');
      }
    }

    if (activeTab === 'alerts') renderAlertsDrawer();
  } catch (err) {
    console.warn('Klarte ikke hente Farte-avvik:', err.message);
    alertsLoadError = true;
    if (activeTab === 'alerts') renderAlertsDrawer();
  }
}

// ==========================================
// VEHICLES
// ==========================================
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

  if (v.line?.lineRef && !allFarteLines.has(v.line.lineRef)) {
    allFarteLines.set(v.line.lineRef, {
      id: v.line.lineRef,
      publicCode: v.line.publicCode || '?',
      name: v.line.lineName || ''
    });
  }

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
      lastMarkerClickAt = Date.now();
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
      anim: null,
      prevGps: ts ? { lat: latitude, lon: longitude, ts } : null,
      calcSpeedKmh: null
    };
    vehicles.set(key, entry);
  } else {
    updateEstimatedSpeed(entry, latitude, longitude, ts);

    const cur = entry.marker.getLngLat();
    const movedM = haversineMeters(cur.lat, cur.lng, latitude, longitude);
    if (movedM > 1.5 && movedM < 1500) {
      entry.anim = {
        fromLng: cur.lng,
        fromLat: cur.lat,
        toLng: longitude,
        toLat: latitude,
        startTime: performance.now(),
        duration: ANIM_DURATION_MS
      };
      startVehicleAnimationLoop();
    } else if (movedM >= 1500) {
      entry.anim = null;
      entry.marker.setLngLat([longitude, latitude]);
    }

    entry.data = v;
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
  entry.el.classList.toggle('hidden-bus', !doesVehicleMatchFilters(key, entry));

  if (key === selectedId) {
    renderBusSheet(entry);

    if (activeJourney && activeJourney.calls.length > 0) {
      const prevNext = activeJourney.nextStopIndex;
      const newNext = computeNextStopFromGps(activeJourney, v);
      activeJourney.nextStopIndex = newNext;
      renderBusRouteOnMap();
      if (newNext !== prevNext) {
        renderBusTimeline(false);
      } else {
        updateSelectedStopBanner();
      }
    }

    if (followSelected) {
      map.easeTo({
        center: [longitude, latitude],
        padding: getActiveMapPadding(),
        duration: 700
      });
    }
  }
}

// ==========================================
// DETAIL SHEETS MANAGEMENT
// ==========================================
function closeAllDetailSheets() {
  if (selectedId && vehicles.has(selectedId)) {
    vehicles.get(selectedId).el.classList.remove('selected');
  }
  selectedId = null;
  followSelected = false;
  isolateSelected = false;
  selectedStopIndex = null;
  activeStop = null;
  activeLineView = null;

  clearInterval(journeyRefreshTimer);
  journeyRefreshTimer = null;
  clearInterval(stopRefreshTimer);
  stopRefreshTimer = null;

  updateActionButtons();
  applyVehicleVisibility();
  applyStopsVisibility();
  updateStatusBar();
  clearRouteFromMap();
  renderStopsLayer();

  setSheetSnap(busSheet, 'closed');
  setSheetSnap(stopSheet, 'closed');
  setSheetSnap(lineSheet, 'closed');
}

// ==========================================
// BUS SHEET
// ==========================================
function selectVehicle(key) {
  try {
    setActiveTab('map');
    closeAllDetailSheets();

    const entry = vehicles.get(key);
    if (!entry) return;

    if (filterLine && entry.data?.line?.lineRef !== filterLine.id && entry.data?.line?.publicCode !== filterLine.publicCode) {
      filterLine = null;
      updateFilterUI();
    }
    if (onlyDelayedFilter && (entry.data?.delay ?? 0) < DELAY_FILTER_SEC) {
      onlyDelayedFilter = false;
      updateFilterUI();
    }

    selectedId = key;
    entry.el.classList.add('selected');
    applyVehicleVisibility();
    updateStatusBar();
    renderBusSheet(entry);
    updateFavoriteButtons();
    renderInlineAlerts(busAlertsBox, getAlertsForLine(entry.data?.line?.lineRef));

    setSheetSnap(busSheet, 'half');
    if (sheetBody) sheetBody.scrollTop = 0;

    map.easeTo({
      center: [entry.data.location.longitude, entry.data.location.latitude],
      zoom: Math.max(map.getZoom(), 13.2),
      padding: getActiveMapPadding(),
      duration: 550
    });

    loadJourneyForSelectedBus(entry.data.serviceJourney?.id, false);

    journeyRefreshTimer = setInterval(() => {
      if (selectedId && vehicles.has(selectedId)) {
        loadJourneyForSelectedBus(vehicles.get(selectedId).data.serviceJourney?.id, true);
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
  if (infoVehicleId) infoVehicleId.textContent = getCleanVehicleId(v);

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

async function fetchServiceJourneyData(journeyId, allowCache = true) {
  const cached = journeyCache.get(journeyId);
  if (allowCache && cached && Date.now() - cached.fetchedAt < JOURNEY_CACHE_MS) {
    return cached.data;
  }

  let data = await queryJourneyPlanner(buildServiceJourneyQuery(journeyId, getNorwayDate(0)));
  let sj = data?.serviceJourney || null;
  if (!sj?.estimatedCalls?.length) {
    const yData = await queryJourneyPlanner(buildServiceJourneyQuery(journeyId, getNorwayDate(-1)));
    if (yData?.serviceJourney?.estimatedCalls?.length) sj = yData.serviceJourney;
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

  const { lineCoords, cumDist, calls, stopChainage, nextStopIndex, lastBusS } = activeJourney;

  const lineFeatures = [];
  if (lineCoords.length > 1) {
    const splitAt = lastBusS !== null
      ? lastBusS
      : (stopChainage[Math.max(0, nextStopIndex)] ?? 0);
    const { passed, remaining } = splitPolylineAtDistance(lineCoords, cumDist, splitAt);

    if (passed.length > 1) {
      lineFeatures.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: passed },
        properties: { part: 'passed' }
      });
    }
    if (remaining.length > 1) {
      lineFeatures.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: remaining },
        properties: { part: 'remaining' }
      });
    }
  }

  map.getSource('route-line').setData({ type: 'FeatureCollection', features: lineFeatures });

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
        properties: { index: idx, name: q.name, stopPlaceId: q.stopPlace?.id || '', status }
      };
    })
    .filter(Boolean);

  map.getSource('route-stops').setData({ type: 'FeatureCollection', features: stopFeatures });
}

function renderBusTimeline(autoScroll) {
  if (!activeJourney || !stopListEl) return;
  const prevScroll = sheetBody ? sheetBody.scrollTop : 0;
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
  } else if (sheetBody) {
    sheetBody.scrollTop = prevScroll;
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
      if (isMobileLayout() && activeSheetSnap === 'full') {
        setSheetSnap(busSheet, 'half');
      }
      map.flyTo({
        center: [q.longitude, q.latitude],
        zoom: Math.max(map.getZoom(), 14),
        padding: getActiveMapPadding(),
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
    const timePart = minsUntil !== null ? (minsUntil <= 0 ? 'ankommer nå' : `ca. ${minsUntil} min igjen`) : '';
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
// BUS STOPS ON MAP & STOP SHEET
// ==========================================
function scheduleStopsFetch() {
  clearTimeout(stopsFetchTimer);
  if (!stopsVisible || map.getZoom() < STOPS_MIN_ZOOM) return;
  stopsFetchTimer = setTimeout(fetchStopsInViewport, 350);
}

async function fetchStopsInViewport() {
  if (!stopsVisible || map.getZoom() < STOPS_MIN_ZOOM) return;

  const bounds = map.getBounds();
  const minLat = bounds.getSouth();
  const maxLat = bounds.getNorth();
  const minLon = bounds.getWest();
  const maxLon = bounds.getEast();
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
      properties: { id: stop.id, name: stop.name, selected: activeStop?.id === stop.id }
    });
  }
  map.getSource('farte-stops').setData({ type: 'FeatureCollection', features });
}

function openStopSheet(stopPlaceId, fallbackName, lngLat) {
  setActiveTab('map');
  closeAllDetailSheets();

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

  addRecent({
    type: 'stop',
    id: activeStop.id,
    name: activeStop.name,
    lat: activeStop.lat,
    lon: activeStop.lon
  });

  renderStopsLayer();
  updateFavoriteButtons();

  if (stopSheetName) stopSheetName.textContent = activeStop.name;
  if (stopSheetSub) stopSheetSub.textContent = 'Henter linjer og avganger...';
  if (stopBoardStatus) stopBoardStatus.textContent = 'Laster...';
  if (departuresListEl) departuresListEl.innerHTML = '<div class="timeline-empty">Henter avganger fra Entur...</div>';
  routePreviewBar?.classList.add('hidden');
  stopAlertsBox?.classList.add('hidden');
  renderStopLineChips();

  setSheetSnap(stopSheet, 'half');
  if (stopSheetBody) stopSheetBody.scrollTop = 0;

  if (activeStop.lon && activeStop.lat) {
    map.easeTo({
      center: [activeStop.lon, activeStop.lat],
      zoom: Math.max(map.getZoom(), 14),
      padding: getActiveMapPadding(),
      duration: 500
    });
  }

  loadStopBoard(stopPlaceId, false);
  stopRefreshTimer = setInterval(() => {
    if (activeStop?.id === stopPlaceId) loadStopBoard(stopPlaceId, true);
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

    if (activeStop.lon && activeStop.lat && !loadedStops.has(stopPlaceId)) {
      loadedStops.set(stopPlaceId, {
        id: stopPlaceId,
        name: activeStop.name,
        lat: activeStop.lat,
        lon: activeStop.lon,
        lines: new Map()
      });
      renderStopsLayer();
      if (!silentRefresh) {
        map.easeTo({
          center: [activeStop.lon, activeStop.lat],
          zoom: Math.max(map.getZoom(), 14),
          padding: getActiveMapPadding(),
          duration: 500
        });
      }
    }

    const lineMap = new Map();
    for (const q of sp.quays || []) {
      for (const l of q.lines || []) {
        if (isFarteBusLine(l) && !lineMap.has(l.id)) lineMap.set(l.id, l);
      }
    }

    const calls = (sp.estimatedCalls || []).filter((c) => isFarteBusLine(c.serviceJourney?.journeyPattern?.line));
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
    if (stopBoardStatus) stopBoardStatus.textContent = `Oppdatert ${formatClock(Date.now())}`;

    renderInlineAlerts(stopAlertsBox, getAlertsForStop(stopPlaceId, activeStop.lines.map((l) => l.id)));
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
  const prevScroll = stopSheetBody ? stopSheetBody.scrollTop : 0;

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
    if (activeStop.previewJourneyId && activeStop.previewJourneyId === sjId) card.classList.add('active-route');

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
  if (stopSheetBody) stopSheetBody.scrollTop = prevScroll;
}

async function fetchLineRoutePatterns(lineId, preferStopPlaceId = null) {
  let lineData = null;
  const cached = lineRouteCache.get(lineId);
  if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
    lineData = cached.data;
  } else {
    const data = await queryJourneyPlanner(buildLineRouteQuery(lineId));
    lineData = data?.line || null;
    lineRouteCache.set(lineId, { fetchedAt: Date.now(), data: lineData });
  }

  const allPatterns = (lineData?.journeyPatterns || []).filter((p) => p.quays?.length > 1);
  const byDir = new Map();
  for (const p of allPatterns) {
    const dirKey = p.directionType || p.quays[p.quays.length - 1]?.name || p.id;
    const passesStop = preferStopPlaceId ? p.quays.some((q) => q.stopPlace?.id === preferStopPlaceId) : false;
    const score = (passesStop ? 1000 : 0) + p.quays.length;
    const existing = byDir.get(dirKey);
    if (!existing || score > existing.score) {
      byDir.set(dirKey, { pattern: p, score });
    }
  }

  return { lineData, patterns: Array.from(byDir.values()).map((x) => x.pattern) };
}

async function previewDepartureRoute(call) {
  if (!activeStop) return;
  const sjId = call.serviceJourney?.id;
  const line = call.serviceJourney?.journeyPattern?.line;
  if (!sjId) return;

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
    if (isMobileLayout() && activeSheetSnap === 'full') setSheetSnap(stopSheet, 'half');
    fitMapToCoordinates(lineCoords);

    const liveMatch = findLiveVehicleByJourneyId(sjId);
    const controls = liveMatch
      ? [{ label: 'Se buss live', active: true, onClick: () => selectVehicle(liveMatch.key) }]
      : [];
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
    const { patterns } = await fetchLineRoutePatterns(line.id, activeStop.id);
    if (!activeStop || activeStop.previewLineId !== line.id) return;

    if (!patterns.length) {
      showRoutePreviewBar(`Fant ingen karttrasé for linje ${line.publicCode}.`, []);
      return;
    }

    activeStop.previewLinePatterns = patterns;
    applyStopLinePatternPreview(line, 0);
  } catch (err) {
    showRoutePreviewBar(`Kunne ikke hente linjerute: ${err.message}`, []);
  }
}

function applyStopLinePatternPreview(line, idx) {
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
  if (isMobileLayout() && activeSheetSnap === 'full') setSheetSnap(stopSheet, 'half');
  fitMapToCoordinates(lineCoords);

  const controls = activeStop.previewLinePatterns.length > 1
    ? activeStop.previewLinePatterns.map((p, i) => ({
        label: `Mot ${p.quays[p.quays.length - 1]?.name || `retning ${i + 1}`}`,
        active: i === idx,
        onClick: () => applyStopLinePatternPreview(line, i)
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

// ==========================================
// LINE DETAIL SHEET
// ==========================================
async function openLineSheet(lineObj) {
  if (!lineObj?.id) return;
  setActiveTab('map');
  closeAllDetailSheets();

  const known = allFarteLines.get(lineObj.id) || lineObj;
  activeLineView = {
    line: {
      id: known.id,
      publicCode: known.publicCode || lineObj.publicCode || '?',
      name: known.name || lineObj.name || ''
    },
    patterns: [],
    patternIdx: 0
  };

  addRecent({
    type: 'line',
    id: activeLineView.line.id,
    publicCode: activeLineView.line.publicCode,
    name: activeLineView.line.name
  });

  if (lineSheetCode) lineSheetCode.textContent = activeLineView.line.publicCode;
  if (lineSheetName) lineSheetName.textContent = activeLineView.line.name || `Linje ${activeLineView.line.publicCode}`;
  if (lineSheetSub) lineSheetSub.textContent = 'Henter full rutetrasé...';
  if (lineDirControls) lineDirControls.innerHTML = '';
  if (lineStopsList) lineStopsList.innerHTML = '<div class="timeline-empty">Laster holdeplasser langs linja...</div>';

  updateFavoriteButtons();
  updateLineFilterButton();
  renderInlineAlerts(lineAlertsBox, getAlertsForLine(activeLineView.line.id));
  renderLineSheetActiveBuses();

  setSheetSnap(lineSheet, 'half');
  if (lineSheetBody) lineSheetBody.scrollTop = 0;

  try {
    const { lineData, patterns } = await fetchLineRoutePatterns(activeLineView.line.id);
    if (!activeLineView || activeLineView.line.id !== known.id) return;

    if (lineData?.name && !activeLineView.line.name) {
      activeLineView.line.name = lineData.name;
      if (lineSheetName) lineSheetName.textContent = lineData.name;
    }

    activeLineView.patterns = patterns;
    if (!patterns.length) {
      if (lineSheetSub) lineSheetSub.textContent = 'Ingen karttrasé funnet for linja';
      if (lineStopsList) lineStopsList.innerHTML = '<div class="timeline-empty">Fant ingen stoppliste.</div>';
      return;
    }

    selectLineViewPattern(0);
  } catch (err) {
    if (!activeLineView || activeLineView.line.id !== known.id) return;
    if (lineSheetSub) lineSheetSub.textContent = 'Kunne ikke laste rute';
    if (lineStopsList) lineStopsList.innerHTML = `<div class="timeline-empty">Feil: ${escapeHtml(err.message)}</div>`;
  }
}

function renderLineSheetActiveBuses() {
  if (!activeLineView || !lineBusesList) return;
  const activeBuses = getActiveBusesForLine(activeLineView.line.id, activeLineView.line.publicCode);

  if (lineActiveCount) lineActiveCount.textContent = `${activeBuses.length} på veien nå`;

  if (!activeBuses.length) {
    lineBusesList.innerHTML = '<div class="timeline-empty">Ingen aktive Farte-busser på denne linja akkurat nå.</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const { key, entry } of activeBuses) {
    const v = entry.data;
    const delayInfo = formatDelay(v.delay);

    const card = document.createElement('div');
    card.className = 'dep-card';

    const badge = document.createElement('div');
    badge.className = 'dep-line';
    badge.textContent = v.line?.publicCode || '?';

    const main = document.createElement('div');
    main.className = 'dep-main';

    const title = document.createElement('div');
    title.className = 'dep-dest';
    title.textContent = `Buss ${getCleanVehicleId(v)}`;

    const meta = document.createElement('div');
    meta.className = 'dep-meta';
    meta.innerHTML = `<span class="delay-tag ${delayInfo.cls}">${escapeHtml(delayInfo.text)}</span><span>${escapeHtml(formatBearing(v.bearing))}</span>`;

    main.appendChild(title);
    main.appendChild(meta);

    const btn = document.createElement('button');
    btn.className = 'jump-bus-btn';
    btn.textContent = 'Spor live';

    card.appendChild(badge);
    card.appendChild(main);
    card.appendChild(btn);
    card.addEventListener('click', () => selectVehicle(key));
    frag.appendChild(card);
  }

  lineBusesList.innerHTML = '';
  lineBusesList.appendChild(frag);
}

function selectLineViewPattern(idx) {
  if (!activeLineView || !activeLineView.patterns[idx]) return;
  activeLineView.patternIdx = idx;
  const pattern = activeLineView.patterns[idx];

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
      status: 'upcoming'
    }));

  const endName = pattern.quays[pattern.quays.length - 1]?.name || '';
  const startName = pattern.quays[0]?.name || '';
  if (lineSheetSub) lineSheetSub.textContent = `${startName} → ${endName}`;
  if (lineStopsCount) lineStopsCount.textContent = `${stops.length} stopp`;

  routePreview = {
    lineCoords,
    stops,
    label: `Linje ${activeLineView.line.publicCode} mot ${endName}`
  };
  renderPreviewRouteOnMap();
  fitMapToCoordinates(lineCoords);

  if (lineDirControls) {
    lineDirControls.innerHTML = '';
    if (activeLineView.patterns.length > 1) {
      activeLineView.patterns.forEach((p, i) => {
        const btn = document.createElement('button');
        btn.className = 'mini-btn' + (i === idx ? ' active' : '');
        btn.textContent = `Mot ${p.quays[p.quays.length - 1]?.name || `retning ${i + 1}`}`;
        btn.addEventListener('click', () => selectLineViewPattern(i));
        lineDirControls.appendChild(btn);
      });
    }
  }

  if (lineStopsList) {
    const frag = document.createDocumentFragment();
    stops.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'stop-row';
      row.innerHTML = `
        <span class="stop-dot"></span>
        <div class="stop-main">
          <span class="stop-name">${escapeHtml(s.name)}</span>
          ${i === 0 ? '<span class="stop-sub">Start</span>' : (i === stops.length - 1 ? '<span class="stop-sub">Endestopp</span>' : '')}
        </div>
      `;
      row.addEventListener('click', () => {
        if (s.stopPlaceId) openStopSheet(s.stopPlaceId, s.name, [s.lon, s.lat]);
      });
      frag.appendChild(row);
    });
    lineStopsList.innerHTML = '';
    lineStopsList.appendChild(frag);
  }
}

// ==========================================
// DRAWERS: SEARCH, LINES, FAVORITES, ALERTS
// ==========================================
globalSearchInput?.addEventListener('input', () => {
  const val = globalSearchInput.value;
  globalSearchClear?.classList.toggle('hidden', !val);
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => renderSearchResults(val), 220);
});

globalSearchClear?.addEventListener('click', () => {
  globalSearchInput.value = '';
  globalSearchClear.classList.add('hidden');
  renderSearchResults('');
  globalSearchInput.focus();
});

async function loadNearbyStopsIntoSearch() {
  if (!searchResultsBody) return;
  const statusBox = document.getElementById('nearby-results-wrap');
  if (statusBox) statusBox.innerHTML = '<div class="timeline-empty">Finner nærmeste Farte-holdeplasser...</div>';

  locateUser(async ([lon, lat]) => {
    try {
      const dLat = 0.028;
      const dLon = 0.055;
      const data = await queryJourneyPlanner(buildQuaysByBboxQuery(lat - dLat, lat + dLat, lon - dLon, lon + dLon));
      const byStop = new Map();

      for (const q of data?.quaysByBbox || []) {
        const farteLines = (q.lines || []).filter(isFarteBusLine);
        if (!farteLines.length) continue;
        const spId = q.stopPlace?.id || q.id;
        const spName = q.stopPlace?.name || q.name;
        const sLat = q.stopPlace?.latitude ?? q.latitude;
        const sLon = q.stopPlace?.longitude ?? q.longitude;
        if (typeof sLat !== 'number' || typeof sLon !== 'number') continue;

        if (!byStop.has(spId)) {
          byStop.set(spId, {
            id: spId,
            name: spName,
            lat: sLat,
            lon: sLon,
            dist: haversineMeters(lat, lon, sLat, sLon),
            codes: new Set()
          });
        }
        const st = byStop.get(spId);
        for (const l of farteLines) if (l.publicCode) st.codes.add(l.publicCode);
      }

      const sorted = Array.from(byStop.values()).sort((a, b) => a.dist - b.dist).slice(0, 8);
      const wrap = document.getElementById('nearby-results-wrap');
      if (!wrap) return;

      if (!sorted.length) {
        wrap.innerHTML = '<div class="timeline-empty">Fant ingen Farte-holdeplasser innen ca. 3 km.</div>';
        return;
      }

      const frag = document.createDocumentFragment();
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Nærmeste holdeplasser';
      frag.appendChild(lbl);

      const stack = document.createElement('div');
      stack.className = 'list-stack';
      for (const s of sorted) {
        const codes = Array.from(s.codes).sort(compareLineCodes).slice(0, 6).join(', ');
        const card = document.createElement('div');
        card.className = 'list-card';
        card.innerHTML = `
          <div class="dep-line stop-icon">H</div>
          <div class="list-card-main">
            <div class="list-card-title">${escapeHtml(s.name)}</div>
            <div class="list-card-sub">${escapeHtml(formatDistance(s.dist))}${codes ? ` · Linje ${escapeHtml(codes)}` : ''}</div>
          </div>
        `;
        card.addEventListener('click', () => openStopSheet(s.id, s.name, [s.lon, s.lat]));
        stack.appendChild(card);
      }
      frag.appendChild(stack);
      wrap.innerHTML = '';
      wrap.appendChild(frag);
    } catch (err) {
      const wrap = document.getElementById('nearby-results-wrap');
      if (wrap) wrap.innerHTML = `<div class="timeline-empty">Klarte ikke hente holdeplasser: ${escapeHtml(err.message)}</div>`;
    }
  });
}

async function renderSearchResults(rawQuery) {
  if (!searchResultsBody) return;
  const q = rawQuery.trim();

  if (!q) {
    const frag = document.createDocumentFragment();

    const nearbyBtn = document.createElement('button');
    nearbyBtn.className = 'nearby-btn';
    nearbyBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <circle cx="12" cy="12" r="3"></circle>
        <path d="M12 2v4M12 18v4M2 12h4M18 12h4"></path>
      </svg>
      <span>Finn nærmeste Farte-holdeplasser</span>
    `;
    nearbyBtn.addEventListener('click', loadNearbyStopsIntoSearch);
    frag.appendChild(nearbyBtn);

    const nearbyWrap = document.createElement('div');
    nearbyWrap.id = 'nearby-results-wrap';
    frag.appendChild(nearbyWrap);

    if (recentItems.length) {
      const lbl = document.createElement('div');
      lbl.className = 'section-label';
      lbl.textContent = 'Sist besøkt';
      frag.appendChild(lbl);

      const stack = document.createElement('div');
      stack.className = 'list-stack';
      for (const item of recentItems) {
        const card = document.createElement('div');
        card.className = 'list-card';
        if (item.type === 'stop') {
          card.innerHTML = `
            <div class="dep-line stop-icon">H</div>
            <div class="list-card-main">
              <div class="list-card-title">${escapeHtml(item.name)}</div>
              <div class="list-card-sub">Holdeplass</div>
            </div>
          `;
          card.addEventListener('click', () => {
            openStopSheet(item.id, item.name, item.lon && item.lat ? [item.lon, item.lat] : null);
          });
        } else {
          card.innerHTML = `
            <div class="dep-line">${escapeHtml(item.publicCode || '?')}</div>
            <div class="list-card-main">
              <div class="list-card-title">${escapeHtml(item.name || `Linje ${item.publicCode}`)}</div>
              <div class="list-card-sub">Farte-linje</div>
            </div>
          `;
          card.addEventListener('click', () => openLineSheet(item));
        }
        stack.appendChild(card);
      }
      frag.appendChild(stack);
    } else {
      const hint = document.createElement('div');
      hint.className = 'timeline-empty';
      hint.textContent = 'Søk på holdeplasser i Telemark, linjenummer (f.eks. M1, 323) eller buss-ID.';
      frag.appendChild(hint);
    }

    searchResultsBody.innerHTML = '';
    searchResultsBody.appendChild(frag);
    return;
  }

  const ql = q.toLowerCase();

  const matchingBuses = [];
  for (const [key, entry] of vehicles.entries()) {
    const cid = getCleanVehicleId(entry.data).toLowerCase();
    const code = String(entry.data?.line?.publicCode || '').toLowerCase();
    const lname = String(entry.data?.line?.lineName || '').toLowerCase();
    if (cid.includes(ql) || code === ql || (ql.length >= 2 && lname.includes(ql))) {
      matchingBuses.push({ key, entry });
    }
  }

  const matchingLines = Array.from(allFarteLines.values())
    .filter((l) =>
      String(l.publicCode || '').toLowerCase().includes(ql) ||
      String(l.name || '').toLowerCase().includes(ql)
    )
    .sort((a, b) => {
      const aExact = String(a.publicCode).toLowerCase() === ql ? 0 : 1;
      const bExact = String(b.publicCode).toLowerCase() === ql ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return compareLineCodes(a.publicCode, b.publicCode);
    })
    .slice(0, 12);

  let matchingStops = [];
  if (q.length >= 2) {
    if (searchAbortController) searchAbortController.abort();
    searchAbortController = new AbortController();
    try {
      const url = `${GEOCODER_ENDPOINT}?text=${encodeURIComponent(q)}&layers=venue&size=15&boundary.rect.min_lat=58.65&boundary.rect.max_lat=60.25&boundary.rect.min_lon=7.30&boundary.rect.max_lon=10.25`;
      const res = await fetch(url, {
        headers: { 'ET-Client-Name': CLIENT_NAME },
        signal: searchAbortController.signal
      });
      if (res.ok) {
        const json = await res.json();
        matchingStops = (json.features || [])
          .filter((f) => {
            const cats = f.properties?.category || [];
            const isBusStop = !cats.length || cats.includes('onstreetBus') || cats.includes('busStation') || cats.includes('coachStation');
            const county = String(f.properties?.county || '').toLowerCase();
            return isBusStop && (!county || county.includes('telemark'));
          })
          .slice(0, 10)
          .map((f) => ({
            id: f.properties.id,
            name: f.properties.name,
            locality: f.properties.locality || f.properties.county || 'Telemark',
            coords: f.geometry?.coordinates || null
          }));
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }

  if (globalSearchInput.value.trim() !== q) return;

  const frag = document.createDocumentFragment();

  if (matchingBuses.length) {
    const lbl = document.createElement('div');
    lbl.className = 'section-label';
    lbl.textContent = `Aktive busser (${matchingBuses.length})`;
    frag.appendChild(lbl);

    const stack = document.createElement('div');
    stack.className = 'list-stack';
    for (const { key, entry } of matchingBuses.slice(0, 8)) {
      const v = entry.data;
      const delayInfo = formatDelay(v.delay);
      const card = document.createElement('div');
      card.className = 'list-card';
      card.innerHTML = `
        <div class="dep-line">${escapeHtml(v.line?.publicCode || '?')}</div>
        <div class="list-card-main">
          <div class="list-card-title">Buss ${escapeHtml(getCleanVehicleId(v))} · ${escapeHtml(v.line?.lineName || '')}</div>
          <div class="list-card-sub">${escapeHtml(delayInfo.text)}</div>
        </div>
        <span class="jump-bus-btn">Spor</span>
      `;
      card.addEventListener('click', () => selectVehicle(key));
      stack.appendChild(card);
    }
    frag.appendChild(stack);
  }

  if (matchingLines.length) {
    const lbl = document.createElement('div');
    lbl.className = 'section-label';
    lbl.textContent = `Farte-linjer (${matchingLines.length})`;
    frag.appendChild(lbl);

    const stack = document.createElement('div');
    stack.className = 'list-stack';
    for (const line of matchingLines) {
      const activeCount = getActiveBusesForLine(line.id, line.publicCode).length;
      const card = document.createElement('div');
      card.className = 'list-card';
      card.innerHTML = `
        <div class="dep-line">${escapeHtml(line.publicCode)}</div>
        <div class="list-card-main">
          <div class="list-card-title">${escapeHtml(line.name || `Linje ${line.publicCode}`)}</div>
          <div class="list-card-sub">Trykk for rute og aktive busser</div>
        </div>
        <span class="live-count-pill ${activeCount ? '' : 'idle'}">${activeCount} aktiv${activeCount === 1 ? '' : 'e'}</span>
      `;
      card.addEventListener('click', () => openLineSheet(line));
      stack.appendChild(card);
    }
    frag.appendChild(stack);
  }

  if (matchingStops.length) {
    const lbl = document.createElement('div');
    lbl.className = 'section-label';
    lbl.textContent = `Holdeplasser (${matchingStops.length})`;
    frag.appendChild(lbl);

    const stack = document.createElement('div');
    stack.className = 'list-stack';
    for (const stop of matchingStops) {
      const card = document.createElement('div');
      card.className = 'list-card';
      card.innerHTML = `
        <div class="dep-line stop-icon">H</div>
        <div class="list-card-main">
          <div class="list-card-title">${escapeHtml(stop.name)}</div>
          <div class="list-card-sub">${escapeHtml(stop.locality)}</div>
        </div>
      `;
      card.addEventListener('click', () => openStopSheet(stop.id, stop.name, stop.coords));
      stack.appendChild(card);
    }
    frag.appendChild(stack);
  }

  if (!matchingBuses.length && !matchingLines.length && !matchingStops.length) {
    searchResultsBody.innerHTML = '<div class="timeline-empty">Ingen treff på holdeplasser, Farte-linjer eller aktive busser.</div>';
    return;
  }

  searchResultsBody.innerHTML = '';
  searchResultsBody.appendChild(frag);
}

// Lines Drawer
linesSearchInput?.addEventListener('input', renderLinesDrawer);

linesModeActiveBtn?.addEventListener('click', () => {
  linesShowOnlyActive = true;
  linesModeActiveBtn.classList.add('active');
  linesModeAllBtn.classList.remove('active');
  renderLinesDrawer();
});

linesModeAllBtn?.addEventListener('click', () => {
  linesShowOnlyActive = false;
  linesModeAllBtn.classList.add('active');
  linesModeActiveBtn.classList.remove('active');
  renderLinesDrawer();
});

function renderLinesDrawer() {
  if (!linesListBody) return;
  const prevScroll = linesListBody.scrollTop;
  const q = (linesSearchInput?.value || '').trim().toLowerCase();

  const items = Array.from(allFarteLines.values()).map((line) => ({
    line,
    activeCount: getActiveBusesForLine(line.id, line.publicCode).length
  }));

  const totalLines = items.length;
  const activeLinesCount = items.filter((x) => x.activeCount > 0).length;
  if (linesSummary) {
    linesSummary.textContent = `${activeLinesCount} linjer med buss nå · ${totalLines} totalt i Telemark`;
  }

  const filtered = items
    .filter(({ line, activeCount }) => {
      if (linesShowOnlyActive && activeCount === 0) return false;
      if (!q) return true;
      return String(line.publicCode).toLowerCase().includes(q) || String(line.name).toLowerCase().includes(q);
    })
    .sort((a, b) => {
      if (linesShowOnlyActive && b.activeCount !== a.activeCount) return b.activeCount - a.activeCount;
      return compareLineCodes(a.line.publicCode, b.line.publicCode);
    });

  if (!filtered.length) {
    linesListBody.innerHTML = '<div class="timeline-empty">Ingen linjer matcher filteret akkurat nå.</div>';
    return;
  }

  const stack = document.createElement('div');
  stack.className = 'list-stack';

  for (const { line, activeCount } of filtered) {
    const card = document.createElement('div');
    card.className = 'list-card';

    const badge = document.createElement('div');
    badge.className = 'dep-line';
    badge.textContent = line.publicCode;

    const main = document.createElement('div');
    main.className = 'list-card-main';
    main.innerHTML = `
      <div class="list-card-title">${escapeHtml(line.name || `Linje ${line.publicCode}`)}</div>
      <div class="list-card-sub">${activeCount ? `${activeCount} buss${activeCount === 1 ? '' : 'er'} på veien` : 'Ingen aktiv buss nå'}</div>
    `;

    const countPill = document.createElement('span');
    countPill.className = 'live-count-pill' + (activeCount ? '' : ' idle');
    countPill.textContent = activeCount ? `${activeCount} live` : '0';

    const star = document.createElement('button');
    star.className = 'star-btn' + (isFavoriteLine(line.id) ? ' saved' : '');
    star.setAttribute('aria-label', 'Favoritt');
    star.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleFavoriteLine(line);
    });

    card.appendChild(badge);
    card.appendChild(main);
    card.appendChild(countPill);
    card.appendChild(star);
    card.addEventListener('click', () => openLineSheet(line));
    stack.appendChild(card);
  }

  linesListBody.innerHTML = '';
  linesListBody.appendChild(stack);
  linesListBody.scrollTop = prevScroll;
}

// Favorites Drawer
function renderFavoritesDrawer() {
  if (!favoritesBody) return;

  if (!favorites.stops.length && !favorites.lines.length) {
    favoritesBody.innerHTML = '<div class="timeline-empty">Du har ingen favoritter ennå. Trykk på stjerna inne på en holdeplass, en linje eller en buss for å lagre den her.</div>';
    return;
  }

  const frag = document.createDocumentFragment();

  if (favorites.stops.length) {
    const lbl = document.createElement('div');
    lbl.className = 'section-label';
    lbl.textContent = `Holdeplasser (${favorites.stops.length})`;
    frag.appendChild(lbl);

    const stack = document.createElement('div');
    stack.className = 'list-stack';
    for (const stop of favorites.stops) {
      const card = document.createElement('div');
      card.className = 'list-card';

      const icon = document.createElement('div');
      icon.className = 'dep-line stop-icon';
      icon.textContent = 'H';

      const main = document.createElement('div');
      main.className = 'list-card-main';
      main.innerHTML = `
        <div class="list-card-title">${escapeHtml(stop.name)}</div>
        <div class="list-card-sub">Åpne sanntidstavle</div>
      `;

      const star = document.createElement('button');
      star.className = 'star-btn saved';
      star.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;
      star.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleFavoriteStop(stop);
      });

      card.appendChild(icon);
      card.appendChild(main);
      card.appendChild(star);
      card.addEventListener('click', () => {
        openStopSheet(stop.id, stop.name, stop.lon && stop.lat ? [stop.lon, stop.lat] : null);
      });
      stack.appendChild(card);
    }
    frag.appendChild(stack);
  }

  if (favorites.lines.length) {
    const lbl = document.createElement('div');
    lbl.className = 'section-label';
    lbl.textContent = `Linjer (${favorites.lines.length})`;
    frag.appendChild(lbl);

    const stack = document.createElement('div');
    stack.className = 'list-stack';
    for (const line of favorites.lines) {
      const activeCount = getActiveBusesForLine(line.id, line.publicCode).length;
      const card = document.createElement('div');
      card.className = 'list-card';

      const badge = document.createElement('div');
      badge.className = 'dep-line';
      badge.textContent = line.publicCode;

      const main = document.createElement('div');
      main.className = 'list-card-main';
      main.innerHTML = `
        <div class="list-card-title">${escapeHtml(line.name || `Linje ${line.publicCode}`)}</div>
        <div class="list-card-sub">${activeCount ? `${activeCount} buss${activeCount === 1 ? '' : 'er'} på veien nå` : 'Ingen aktiv buss nå'}</div>
      `;

      const countPill = document.createElement('span');
      countPill.className = 'live-count-pill' + (activeCount ? '' : ' idle');
      countPill.textContent = `${activeCount} live`;

      const star = document.createElement('button');
      star.className = 'star-btn saved';
      star.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>`;
      star.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleFavoriteLine(line);
      });

      card.appendChild(badge);
      card.appendChild(main);
      card.appendChild(countPill);
      card.appendChild(star);
      card.addEventListener('click', () => openLineSheet(line));
      stack.appendChild(card);
    }
    frag.appendChild(stack);
  }

  favoritesBody.innerHTML = '';
  favoritesBody.appendChild(frag);
}

// Alerts Drawer
function renderAlertsDrawer() {
  if (!alertsBody) return;

  if (alertsLoadError) {
    if (alertsSummary) alertsSummary.textContent = 'Kunne ikke laste avvik';
    alertsBody.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'timeline-empty';
    box.textContent = 'Klarte ikke hente avviksmeldinger fra Entur akkurat nå.';
    const retry = document.createElement('button');
    retry.className = 'action-btn';
    retry.style.marginTop = '10px';
    retry.textContent = 'Prøv igjen';
    retry.addEventListener('click', () => {
      alertsLoadError = false;
      alertsBody.innerHTML = '<div class="timeline-empty">Henter avviksmeldinger...</div>';
      loadFarteAlerts();
    });
    alertsBody.appendChild(box);
    alertsBody.appendChild(retry);
    return;
  }

  if (alertsSummary) {
    alertsSummary.textContent = activeAlerts.length
      ? `${activeAlerts.length} aktiv${activeAlerts.length === 1 ? 't avvik' : 'e avvik'} hos Farte`
      : 'Ingen aktive trafikkavvik meldt hos Farte';
  }

  if (!activeAlerts.length) {
    alertsBody.innerHTML = '<div class="timeline-empty">Alt ser normalt ut – ingen aktive avviksmeldinger for Farte i Telemark akkurat nå.</div>';
    return;
  }

  const stack = document.createElement('div');
  stack.className = 'list-stack';

  for (const a of activeAlerts) {
    const card = document.createElement('div');
    card.className = 'alert-card' + (a.severity === 'severe' || a.severity === 'verysevere' ? ' severe' : '');

    const title = document.createElement('div');
    title.className = 'alert-title';
    title.textContent = a.summary;
    card.appendChild(title);

    if (a.description) {
      const desc = document.createElement('div');
      desc.className = 'alert-desc';
      desc.textContent = a.description;
      card.appendChild(desc);
    }

    if (a.lines.length || a.stops.length) {
      const chips = document.createElement('div');
      chips.className = 'alert-chips';

      for (const l of a.lines.slice(0, 10)) {
        const btn = document.createElement('button');
        btn.className = 'line-chip';
        btn.textContent = l.publicCode;
        btn.addEventListener('click', () => openLineSheet(l));
        chips.appendChild(btn);
      }

      for (const s of a.stops.slice(0, 5)) {
        const btn = document.createElement('button');
        btn.className = 'mini-btn';
        btn.textContent = s.name;
        btn.addEventListener('click', () => openStopSheet(s.id, s.name, null));
        chips.appendChild(btn);
      }

      card.appendChild(chips);
    }

    if (a.startTime || a.endTime) {
      const per = document.createElement('div');
      per.className = 'alert-period';
      const fromTxt = a.startTime ? `Fra ${formatDateTimeShort(a.startTime)}` : '';
      const toTxt = a.endTime ? ` til ${formatDateTimeShort(a.endTime)}` : '';
      per.textContent = (fromTxt + toTxt).trim();
      card.appendChild(per);
    }

    stack.appendChild(card);
  }

  alertsBody.innerHTML = '';
  alertsBody.appendChild(stack);
}

// ==========================================
// ROUTE PREVIEW RENDERING ON MAP
// ==========================================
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
            properties: { part: 'remaining' }
          }]
        }
      : { type: 'FeatureCollection', features: [] }
  );

  map.getSource('route-stops').setData({
    type: 'FeatureCollection',
    features: stops.map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: { name: s.name, stopPlaceId: s.stopPlaceId, status: s.status }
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

  map.fitBounds(
    [[minLon, minLat], [maxLon, maxLat]],
    {
      padding: getActiveMapPadding(),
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
      if (id === selectedId) closeAllDetailSheets();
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
    for (const v of json.data?.vehicles || []) {
      upsertVehicle(v);
    }
    pruneStaleVehicles();
    updateStatusBar();
    if (activeLineView) renderLineSheetActiveBuses();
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
      for (const v of list) upsertVehicle(v);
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

// ==========================================
// TIMERS & BOOT
// ==========================================
setInterval(() => {
  if (selectedId && vehicles.has(selectedId) && sheetUpdated) {
    sheetUpdated.textContent = formatAge(vehicles.get(selectedId).data.lastUpdated);
  }
}, 1000);

setInterval(() => {
  if (activeJourney?.calls?.length && selectedId && vehicles.has(selectedId)) {
    const newNext = computeNextStopFromGps(activeJourney, vehicles.get(selectedId).data);
    activeJourney.nextStopIndex = newNext;
    renderBusRouteOnMap();
    renderBusTimeline(false);
  }
  if (activeStop?.calls?.length) renderStopDepartures();
  if (activeLineView) renderLineSheetActiveBuses();
  if (activeTab === 'lines') renderLinesDrawer();
  if (activeTab === 'favorites') renderFavoritesDrawer();
}, 15000);

setInterval(pruneStaleVehicles, 30000);
setInterval(loadFarteAlerts, 120000);

fetchVehiclesHttp().then(() => {
  connectWebSocket();
});
loadAllFarteLines();
loadFarteAlerts();
