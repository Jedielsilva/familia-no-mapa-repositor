// Família no Mapa — servidor privado de sincronização da família.
//
// Node.js sem nenhuma dependência. Protocolo igual ao do app web e do APK:
//   POST /actions  com corpo {"action": "...", "args": {...}}
//   Header obrigatório: Authorization: Bearer <FAMILY_TOKEN>
//
// Ações: listFamily, addMember, setSharing, updateLocation, addPlace,
// removePlace e syncState (repopular o servidor com o estado de um celular
// depois de uma reinicialização do servidor).
//
// O estado fica em memória e é salvo em data.json (mesma pasta) a cada
// mudança. Em hospedagem gratuita com disco efêmero (ex.: Render free),
// o arquivo pode sumir quando o serviço reinicia — nesse caso os celulares
// repopulam o servidor sozinhos pelo syncState ao abrir o app.
//
// Uso local:  FAMILY_TOKEN=<senha-da-familia> node server.js
// Porta:      variável PORT (padrão 3000). Escuta em 0.0.0.0.
//
// NUNCA exponha este servidor sem o token: a localização ao vivo da
// família só pode ser lida por quem tem a senha da família.

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '3000', 10);
const TOKEN = (process.env.FAMILY_TOKEN || '').trim();
const DATA_FILE = path.join(__dirname, 'data.json');

if (!TOKEN) {
  console.error('ERRO: defina a variável de ambiente FAMILY_TOKEN com a senha da família.');
  console.error('Exemplo: FAMILY_TOKEN=minha-senha node server.js');
  process.exit(1);
}

const PALETTE = [
  '#E4572E', '#3E7CB1', '#E9A13B', '#8E4585',
  '#2E933C', '#C2185B', '#0E7C7B', '#5B5BD6',
];
const HISTORY_PER_MEMBER = 30;
const EVENTS_LIMIT = 30;
const MAX_BODY = 100 * 1024; // 100 KB

// ---------- estado ----------

let state = {
  members: [],        // {id, name, color, sharing}
  locations: {},      // memberId -> {lat, lng, accuracy, recordedAt(ms)}
  history: {},        // memberId -> [{lat, lng, accuracy, recordedAt(ms)}] (máx 30)
  places: [],         // {id, name, lat, lng, radiusM}
  events: [],         // {id, memberId, placeId, placeName, kind, recordedAt(ms)}
  nextMemberId: 1,
  nextPlaceId: 1,
  nextEventId: 1,
};

function loadState() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (raw && Array.isArray(raw.members)) {
        state = Object.assign(state, raw);
        state.locations = state.locations || {};
        state.history = state.history || {};
        state.places = state.places || [];
        state.events = state.events || [];
        console.log('Estado carregado de data.json:', state.members.length, 'pessoas,', state.places.length, 'lugares.');
      }
    }
  } catch (e) {
    console.log('Não foi possível carregar data.json, começando vazio:', e.message);
  }
}

let saveTimer = null;
function saveState() {
  // Debounce: grava no máximo 1x por segundo.
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) {
      console.log('Aviso: não consegui salvar data.json:', e.message);
    }
  }, 500);
}

// ---------- util ----------

function toISO(ms) {
  return new Date(ms).toISOString();
}

function parseRecordedAt(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (!isNaN(t)) return t;
  }
  return Date.now();
}

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.sqrt(a));
}

function validLatLng(lat, lng) {
  return (
    typeof lat === 'number' && typeof lng === 'number' &&
    isFinite(lat) && isFinite(lng) &&
    lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180
  );
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// ---------- ações ----------

function listFamily() {
  const members = state.members.map((m) => {
    const loc = state.locations[String(m.id)];
    const o = {
      id: m.id,
      name: m.name,
      color: m.color,
      sharing: !!m.sharing,
      lat: loc ? loc.lat : null,
      lng: loc ? loc.lng : null,
      accuracy: loc && loc.accuracy != null ? loc.accuracy : null,
      recordedAt: loc ? toISO(loc.recordedAt) : null,
    };
    return o;
  });
  const places = state.places.map((p) => ({
    id: p.id, name: p.name, lat: p.lat, lng: p.lng, radiusM: p.radiusM,
  }));
  const events = state.events
    .slice()
    .sort((a, b) => b.id - a.id)
    .slice(0, EVENTS_LIMIT)
    .map((e) => ({
      id: e.id, memberId: e.memberId, placeId: e.placeId,
      placeName: e.placeName, kind: e.kind, recordedAt: toISO(e.recordedAt),
    }));
  return { members, places, events };
}

function addMember(args) {
  const name = String((args && args.name) || '').trim();
  if (!name) throw { code: 400, error: 'nome vazio' };
  const id = state.nextMemberId++;
  const color = PALETTE[(state.members.length) % PALETTE.length];
  state.members.push({ id, name, color, sharing: false });
  saveState();
  return { id };
}

function setSharing(args) {
  const id = Number(args && args.memberId);
  const m = state.members.find((x) => x.id === id);
  if (!m) throw { code: 404, error: 'pessoa não encontrada' };
  m.sharing = !!(args && args.sharing);
  saveState();
  return { ok: true };
}

function updateLocation(args) {
  const id = Number(args && args.memberId);
  const lat = Number(args && args.lat);
  const lng = Number(args && args.lng);
  const accuracy = args && args.accuracy != null ? Number(args.accuracy) : null;
  const m = state.members.find((x) => x.id === id);
  if (!m) throw { code: 404, error: 'pessoa não encontrada' };
  if (!validLatLng(lat, lng)) throw { code: 400, error: 'coordenadas inválidas' };
  if (!m.sharing) throw { code: 403, error: 'compartilhamento pausado' };

  const now = Date.now();
  const prev = state.locations[String(id)] || null;
  const loc = { lat, lng, accuracy, recordedAt: now };
  state.locations[String(id)] = loc;
  const hist = state.history[String(id)] || [];
  hist.push(loc);
  while (hist.length > HISTORY_PER_MEMBER) hist.shift();
  state.history[String(id)] = hist;

  const newEvents = [];
  if (prev) {
    for (const p of state.places) {
      const wasInside = haversineMeters(prev.lat, prev.lng, p.lat, p.lng) <= p.radiusM;
      const isInside = haversineMeters(lat, lng, p.lat, p.lng) <= p.radiusM;
      if (wasInside === isInside) continue;
      const kind = isInside ? 'entered' : 'left';
      const ev = {
        id: state.nextEventId++,
        memberId: id, placeId: p.id, placeName: p.name, kind, recordedAt: now,
      };
      state.events.push(ev);
      newEvents.push(ev);
    }
  }
  saveState();
  return { ok: true, events: newEvents.map((e) => ({ ...e, recordedAt: toISO(e.recordedAt) })) };
}

function addPlace(args) {
  const name = String((args && args.name) || '').trim() || 'Casa';
  const lat = Number(args && args.lat);
  const lng = Number(args && args.lng);
  let radiusM = parseInt(args && args.radiusM, 10);
  if (!validLatLng(lat, lng)) throw { code: 400, error: 'coordenadas inválidas' };
  if (!isFinite(radiusM)) radiusM = 150;
  radiusM = Math.min(5000, Math.max(50, radiusM));
  const id = state.nextPlaceId++;
  state.places.push({ id, name, lat, lng, radiusM });
  saveState();
  return { id };
}

function removePlace(args) {
  const id = Number(args && args.id);
  state.places = state.places.filter((p) => p.id !== id);
  saveState();
  return { ok: true };
}

// Repopula o servidor com o estado de um celular (depois de reinício do
// servidor com disco efêmero). Só INSERE o que falta e só aceita posições
// mais novas que as que já existem — nunca apaga dado do servidor.
function syncState(args) {
  const snap = args || {};
  let addedMembers = 0, addedPlaces = 0, addedEvents = 0;
  if (Array.isArray(snap.members)) {
    for (const sm of snap.members) {
      const id = Number(sm.id);
      if (!isFinite(id)) continue;
      let m = state.members.find((x) => x.id === id);
      if (!m) {
        m = {
          id,
          name: String(sm.name || 'Sem nome'),
          color: String(sm.color || PALETTE[state.members.length % PALETTE.length]),
          sharing: !!sm.sharing,
        };
        state.members.push(m);
        if (id >= state.nextMemberId) state.nextMemberId = id + 1;
        addedMembers++;
      } else {
        m.sharing = !!sm.sharing;
      }
      if (sm.lat != null && sm.lng != null && validLatLng(Number(sm.lat), Number(sm.lng))) {
        const at = parseRecordedAt(sm.recordedAt);
        const cur = state.locations[String(id)];
        if (!cur || at >= cur.recordedAt) {
          state.locations[String(id)] = {
            lat: Number(sm.lat), lng: Number(sm.lng),
            accuracy: sm.accuracy != null ? Number(sm.accuracy) : null,
            recordedAt: at,
          };
        }
      }
    }
  }
  if (Array.isArray(snap.places)) {
    for (const sp of snap.places) {
      const id = Number(sp.id);
      if (!isFinite(id)) continue;
      if (!state.places.find((x) => x.id === id)) {
        if (!validLatLng(Number(sp.lat), Number(sp.lng))) continue;
        state.places.push({
          id,
          name: String(sp.name || 'Lugar'),
          lat: Number(sp.lat), lng: Number(sp.lng),
          radiusM: Math.min(5000, Math.max(50, parseInt(sp.radiusM, 10) || 150)),
        });
        if (id >= state.nextPlaceId) state.nextPlaceId = id + 1;
        addedPlaces++;
      }
    }
  }
  if (Array.isArray(snap.events)) {
    for (const se of snap.events) {
      const at = parseRecordedAt(se.recordedAt);
      const dup = state.events.find((e) =>
        e.memberId === Number(se.memberId) && e.placeId === Number(se.placeId) &&
        e.kind === se.kind && Math.abs(e.recordedAt - at) < 5000);
      if (dup) continue;
      const ev = {
        id: state.nextEventId++,
        memberId: Number(se.memberId), placeId: Number(se.placeId),
        placeName: String(se.placeName || ''),
        kind: se.kind === 'entered' ? 'entered' : 'left',
        recordedAt: at,
      };
      state.events.push(ev);
      addedEvents++;
    }
  }
  saveState();
  return { ok: true, addedMembers, addedPlaces, addedEvents };
}

const ACTIONS = {
  listFamily, addMember, setSharing, updateLocation, addPlace, removePlace, syncState,
};

// ---------- HTTP ----------

// Limite simples contra força bruta no token: 30 falhas por IP em 10 min.
const failedAuth = new Map(); // ip -> {count, resetAt}
function authFailed(ip) {
  const now = Date.now();
  const rec = failedAuth.get(ip) || { count: 0, resetAt: now + 10 * 60 * 1000 };
  if (now > rec.resetAt) { rec.count = 0; rec.resetAt = now + 10 * 60 * 1000; }
  rec.count++;
  failedAuth.set(ip, rec);
  return rec.count;
}

function checkAuth(req) {
  const h = req.headers['authorization'] || '';
  if (h.startsWith('Bearer ')) {
    const t = h.slice(7).trim();
    // Comparação em tempo constante.
    if (t.length === TOKEN.length) {
      let diff = 0;
      for (let i = 0; i < t.length; i++) diff |= t.charCodeAt(i) ^ TOKEN.charCodeAt(i);
      if (diff === 0) return true;
    }
  }
  return false;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // CORS liberado: o app web e ferramentas de teste podem chamar.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  if (url.pathname === '/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, version: 1 });
  }
  if (url.pathname === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Família no Mapa — servidor privado de sincronização. Use POST /actions com a senha da família.');
    return;
  }
  if (url.pathname !== '/actions' || req.method !== 'POST') {
    return sendJson(res, 404, { error: 'não encontrado' });
  }

  const ip = req.socket.remoteAddress || 'desconhecido';
  const rec = failedAuth.get(ip);
  if (rec && Date.now() < rec.resetAt && rec.count >= 30) {
    return sendJson(res, 429, { error: 'muitas tentativas, tente mais tarde' });
  }
  if (!checkAuth(req)) {
    authFailed(ip);
    return sendJson(res, 401, { error: 'não autorizado' });
  }
  // Auth OK: zera as falhas desse IP.
  failedAuth.delete(ip);

  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      return sendJson(res, 400, { error: 'JSON inválido' });
    }
    const fn = ACTIONS[body && body.action];
    if (!fn) return sendJson(res, 400, { error: 'ação desconhecida' });
    try {
      const out = fn(body.args || {});
      sendJson(res, 200, out);
    } catch (e) {
      if (e && e.code) return sendJson(res, e.code, { error: e.error || 'erro' });
      console.error('Erro na ação', body.action, e);
      sendJson(res, 500, { error: 'erro interno' });
    }
  });
});

loadState();
server.listen(PORT, '0.0.0.0', () => {
  console.log('Família no Mapa — servidor no ar na porta ' + PORT + ' (POST /actions com Bearer token).');
});
