const CLIENT_NAME = 'telemark-bussinfo';
const CODESPACE_ID = 'TEL';
const HTTP_ENDPOINT = 'https://api.entur.io/realtime/v2/vehicles/graphql';
const WS_ENDPOINT = 'wss://api.entur.io/realtime/v2/vehicles/subscriptions';

const TELEMARK_CENTER = [9.06, 59.35];
const TELEMARK_ZOOM = 9.2;
const STALE_MS = 15 * 60 * 1000;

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
  occupancyStatus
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
    vehicles(codespaceId: "${CODESPACE_ID}") {
      ${VEHICLE_FIELDS}
    }
  }
`;

const VEHICLES_BBOX_QUERY = `
  query TelemarkBboxVehicles {
    vehicles(boundingBox: { minLat: 58.75, maxLat: 60.15, minLon: 7.4, maxLon: 10.0 }) {
      ${VEHICLE_FIELDS}
    }
  }
`;

const VEHICLES_SUBSCRIPTION = `
  subscription TelemarkVehiclesSub {
    vehicles(codespaceId: "${CODESPACE_ID}") {
      ${VEHICLE_FIELDS}
    }
  }
`;

const OCCUPANCY_LABELS = {
  empty: 'Tom',
  manySeatsAvailable: 'God plass',
  fewSeatsAvailable: 'Få ledige seter',
  standingRoomOnly: 'Kun ståplass',
  crushedStandingRoomOnly: 'Svært full',
  full: 'Full',
  notAcceptingPassengers: 'Tar ikke passasjerer',
  noData: 'Ikke oppgitt'
};

// State
const vehicles = new Map(); // key -> { data, marker, el, arrowWrap, badge }
let selectedId = null;
let followSelected = false;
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
const sheetClose = document.getElementById('sheet-close');
const followBtn = document.getElementById('follow-btn');

const sheetLine = document.getElementById('sheet-line');
const sheetName = document.getElementById('sheet-name');
const sheetDelay = document.getElementById('sheet-delay');
const sheetUpdated = document.getElementById('sheet-updated');
const infoVehicleId = document.getElementById('info-vehicle-id');
const infoSpeed = document.getElementById('info-speed');
const infoBearing = document.getElementById('info-bearing');
const infoOccupancy = document.getElementById('info-occupancy');
const infoMonitored = document.getElementById('info-monitored');
const infoJourney = document.getElementById('info-journey');
const rawJson = document.getElementById('raw-json');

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

map.on('click', () => {
  closeSheet();
});

map.on('dragstart', () => {
  if (followSelected) {
    followSelected = false;
    updateFollowButton();
  }
});

// Controls
themeBtn.addEventListener('click', () => {
  currentTheme = currentTheme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('bussinfo-theme', currentTheme);
  document.documentElement.setAttribute('data-theme', currentTheme);
  map.setStyle(MAP_STYLES[currentTheme]);
});

centerBtn.addEventListener('click', () => {
  followSelected = false;
  updateFollowButton();
  map.flyTo({ center: TELEMARK_CENTER, zoom: TELEMARK_ZOOM, duration: 700 });
});

gpsBtn.addEventListener('click', () => {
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
      updateFollowButton();
      map.flyTo({ center: lngLat, zoom: 13.5, duration: 800 });
    },
    () => {
      showError('Fikk ikke tilgang til GPS-posisjonen din.');
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
});

sheetClose.addEventListener('click', closeSheet);

followBtn.addEventListener('click', () => {
  if (!selectedId) return;
  followSelected = !followSelected;
  updateFollowButton();
  const entry = vehicles.get(selectedId);
  if (followSelected && entry?.data?.location) {
    map.flyTo({
      center: [entry.data.location.longitude, entry.data.location.latitude],
      zoom: Math.max(map.getZoom(), 14),
      duration: 600
    });
  }
});

function updateFollowButton() {
  followBtn.classList.toggle('active', followSelected);
  followBtn.textContent = followSelected ? 'Følger buss (trykk for å stoppe)' : 'Følg buss';
}

function showError(msg) {
  errorBanner.textContent = msg;
  errorBanner.classList.remove('hidden');
}

function hideError() {
  errorBanner.classList.add('hidden');
}

function updateStatusBar() {
  const count = vehicles.size;
  const modeLabel = wsConnected ? 'Live' : 'Oppdaterer';
  statusDot.className = 'status-dot ' + (wsConnected ? 'live' : '');
  statusText.textContent = `${modeLabel} · ${count} Farte-${count === 1 ? 'buss' : 'busser'}`;
}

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
  if (v.vehicleId) return v.vehicleId;
  if (v.serviceJourney?.id) return v.serviceJourney.id;
  if (v.line?.lineRef && v.location) {
    return `${v.line.lineRef}-${v.location.latitude.toFixed(4)}-${v.location.longitude.toFixed(4)}`;
  }
  return null;
}

function isBusMode(mode) {
  if (!mode) return true;
  const m = String(mode).toLowerCase();
  return m === 'bus' || m === 'coach';
}

function upsertVehicle(v) {
  if (!v || !v.location) return;
  if (!isBusMode(v.mode)) return;

  const key = getVehicleKey(v);
  if (!key) return;

  const { latitude, longitude } = v.location;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return;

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

    entry = { data: v, marker, el, arrowWrap, badge };
    vehicles.set(key, entry);
  } else {
    entry.data = v;
    entry.marker.setLngLat([longitude, latitude]);
    entry.badge.textContent = code;
  }

  // Bearing arrow
  if (typeof v.bearing === 'number') {
    entry.arrowWrap.style.display = 'block';
    entry.arrowWrap.style.transform = `rotate(${v.bearing}deg)`;
  } else {
    entry.arrowWrap.style.display = 'none';
  }

  // Delay visual state
  entry.el.classList.toggle('delayed', delaySec >= 120 && delaySec < 300);
  entry.el.classList.toggle('very-delayed', delaySec >= 300);
  entry.el.classList.toggle('selected', key === selectedId);

  if (key === selectedId) {
    renderSheet(v);
    if (followSelected) {
      map.easeTo({ center: [longitude, latitude], duration: 500 });
    }
  }
}

function selectVehicle(key) {
  if (selectedId && vehicles.has(selectedId)) {
    vehicles.get(selectedId).el.classList.remove('selected');
  }

  selectedId = key;
  followSelected = false;
  updateFollowButton();

  const entry = vehicles.get(key);
  if (!entry) return;

  entry.el.classList.add('selected');
  renderSheet(entry.data);
  busSheet.classList.add('open');
  busSheet.setAttribute('aria-hidden', 'false');

  map.easeTo({
    center: [entry.data.location.longitude, entry.data.location.latitude],
    zoom: Math.max(map.getZoom(), 12.5),
    duration: 500
  });
}

function closeSheet() {
  if (selectedId && vehicles.has(selectedId)) {
    vehicles.get(selectedId).el.classList.remove('selected');
  }
  selectedId = null;
  followSelected = false;
  updateFollowButton();
  busSheet.classList.remove('open');
  busSheet.setAttribute('aria-hidden', 'true');
}

function renderSheet(v) {
  sheetLine.textContent = v.line?.publicCode || '?';
  sheetName.textContent = v.line?.lineName || v.line?.lineRef || 'Farte-buss';

  const delayInfo = formatDelay(v.delay);
  sheetDelay.textContent = delayInfo.text;
  sheetDelay.className = 'delay-tag ' + delayInfo.cls;

  sheetUpdated.textContent = formatAge(v.lastUpdated);

  const rawId = v.vehicleId || '';
  const cleanId = rawId ? (rawId.includes(':') ? rawId.split(':').pop() : rawId) : 'Ikke oppgitt';
  infoVehicleId.textContent = cleanId;

  if (typeof v.speed === 'number') {
    const kmh = Math.round(v.speed * 3.6);
    infoSpeed.textContent = `${kmh} km/t`;
  } else {
    infoSpeed.textContent = 'Ikke oppgitt';
  }

  infoBearing.textContent = formatBearing(v.bearing);
  infoOccupancy.textContent = OCCUPANCY_LABELS[v.occupancyStatus] || v.occupancyStatus || 'Ikke oppgitt';
  infoMonitored.textContent = v.monitored === true ? 'Ja (GPS)' : v.monitored === false ? 'Nei' : 'Ikke oppgitt';
  infoJourney.textContent = v.serviceJourney?.id || 'Mangler';

  rawJson.textContent = JSON.stringify(v, null, 2);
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

async function queryEntur(query) {
  const res = await fetch(HTTP_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'ET-Client-Name': CLIENT_NAME
    },
    body: JSON.stringify({ query })
  });

  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(json.errors[0].message);
  }
  return json.data?.vehicles || [];
}

// Initial HTTP fetch & polling fallback
async function fetchVehiclesHttp() {
  try {
    let list = await queryEntur(VEHICLES_QUERY);

    // Fallback-sjekk hvis codespaceId "TEL" returnerer helt tom liste
    if (list.length === 0) {
      try {
        const bboxList = await queryEntur(VEHICLES_BBOX_QUERY);
        const busList = bboxList.filter((v) => isBusMode(v.mode));
        if (busList.length > 0) {
          console.log('TEL ga 0 treff, men fant busser i Telemark-området:', busList.slice(0, 5));
          list = busList;
        }
      } catch (fallbackErr) {
        console.warn('BoundingBox-sjekk feilet:', fallbackErr.message);
      }
    }

    hideError();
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

// Live WebSocket stream (graphql-transport-ws)
function connectWebSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  ws = new WebSocket(WS_ENDPOINT, 'graphql-transport-ws');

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
      console.warn('WebSocket-feil fra Entur:', msg.payload);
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

// Keep "updated X s ago" ticking live while a bus is selected
setInterval(() => {
  if (selectedId && vehicles.has(selectedId)) {
    sheetUpdated.textContent = formatAge(vehicles.get(selectedId).data.lastUpdated);
  }
}, 1000);

setInterval(pruneStaleVehicles, 30000);

// Boot
fetchVehiclesHttp().then(() => {
  connectWebSocket();
});
