// --- Firebase (mismo proyecto que el resto de apps) ---
const firebaseConfig = {
  apiKey: "AIzaSyDEBCJbasCSAH_o6L-VR63LLxoL9IM9BWk",
  authDomain: "app-tareas-f38e5.firebaseapp.com",
  databaseURL: "https://app-tareas-f38e5-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "app-tareas-f38e5",
  storageBucket: "app-tareas-f38e5.firebasestorage.app",
  messagingSenderId: "991941627960",
  appId: "1:991941627960:web:7a6eeedda963354e3596cd"
};
firebase.initializeApp(firebaseConfig);
const db   = firebase.database();
const auth = firebase.auth();

const ROOT = 'youtube';
const YT_API = 'https://www.googleapis.com/youtube/v3/';

const FEED_WINDOW   = 14 * 864e5;   // novedades: vídeos de los últimos 14 días
const FEED_PRUNE    = 30 * 864e5;   // se borran del todo pasados 30 días
const AUTO_REFRESH  = 30 * 60e3;    // como mucho, una comprobación cada 30 min
const DONE_RATIO    = 0.95;         // a partir del 95 % cuenta como terminado
const MIN_SAVE_SECS = 5;            // menos de 5 s vistos no crea entrada

// Estado: espejo de `youtube/` en Firebase. IndexedDB guarda una copia para
// pintar al momento al abrir.
const state = { videos: {}, channels: {}, feed: {}, settings: {} };

let section   = lsGet('yt-seccion') || 'medias';
let novedadesTab = 'vlog';   // 'vlog' | 'podcast' | 'sin' | 'terminados'
let cloudReady = false;
let refreshing = false;

const $ = id => document.getElementById(id);

// ===========================================================================
// UTILIDADES
// ===========================================================================

function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(secs) {
  secs = Math.max(0, Math.floor(secs || 0));
  const h = Math.floor(secs / 3600), m = Math.floor(secs % 3600 / 60), s = secs % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// "12:30", "1:05:00", "754", "12m30s", "1h5m" → segundos (null si no se entiende)
function parseTime(str) {
  str = String(str || '').trim().toLowerCase();
  if (!str) return 0;
  if (/^\d+(:\d{1,2}){0,2}$/.test(str)) {
    return str.split(':').map(Number).reduce((acc, n) => acc * 60 + n, 0);
  }
  const m = str.match(/^(?:(\d+)h)?\s*(?:(\d+)m(?:in)?)?\s*(?:(\d+)s)?$/);
  if (m && (m[1] || m[2] || m[3])) return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
  return null;
}

// Duración ISO 8601 de la API (PT1H2M3S) → segundos
function parseIsoDuration(iso) {
  const m = String(iso || '').match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0);
}

function relTime(ts) {
  const diff = Date.now() - ts;
  const min = Math.round(diff / 60e3);
  if (min < 1) return 'ahora mismo';
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.round(h / 24);
  if (d === 1) return 'ayer';
  if (d < 30) return `hace ${d} días`;
  return new Date(ts).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
}

const NUM_WORDS = ['', 'un', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez',
  'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte',
  'veintiún', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve', 'treinta'];

// Antigüedad de una novedad: "Hace 3 h", "Hace un día", "Hace dos días"…
function feedAge(ts) {
  const min = Math.floor((Date.now() - ts) / 60e3);
  if (min < 1) return 'Ahora mismo';
  if (min < 60) return `Hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `Hace ${h} h`;
  const d = Math.floor(h / 24);
  return `Hace ${NUM_WORDS[d] || d} ${d === 1 ? 'día' : 'días'}`;
}

function thumbUrl(id) { return `https://i.ytimg.com/vi/${id}/mqdefault.jpg`; }

function ytUrl(id, secs) {
  return `https://www.youtube.com/watch?v=${id}` + (secs > 5 ? `&t=${Math.floor(secs)}s` : '');
}

// Saca el id (11 caracteres) y el ?t= de cualquier enlace de vídeo de YouTube
function parseVideoUrl(input) {
  input = String(input || '').trim();
  if (/^[\w-]{11}$/.test(input)) return { id: input, t: null };
  const m = input.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#\s]*&)?v=|shorts\/|live\/|embed\/|v\/))([\w-]{11})(?![\w-])/i);
  if (!m) return null;
  const tm = input.match(/[?&#](?:t|start)=([\dhms:]+)/i);
  let t = null;
  if (tm) {
    const raw = tm[1].toLowerCase();
    t = /^\d+s?$/.test(raw) ? parseInt(raw, 10) : parseTime(raw);
  }
  return { id: m[1], t };
}

let toastTimer;
function toast(msg, ms = 3200) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// ===========================================================================
// ALMACENAMIENTO: IndexedDB (caché local) + Firebase (principal)
// ===========================================================================

const IDB_NAME = 'appYoutube', IDB_STORE = 'kv';
let idbPromise = null;

function idb() {
  if (!idbPromise) {
    idbPromise = new Promise((res, rej) => {
      const r = indexedDB.open(IDB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(IDB_STORE);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return idbPromise;
}

async function idbGet(key) {
  try {
    const d = await idb();
    return await new Promise((res, rej) => {
      const r = d.transaction(IDB_STORE).objectStore(IDB_STORE).get(key);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  } catch (e) { return undefined; }
}

async function idbSet(key, val) {
  try {
    const d = await idb();
    d.transaction(IDB_STORE, 'readwrite').objectStore(IDB_STORE).put(val, key);
  } catch (e) {}
}

let saveLocalTimer;
function saveLocal() {
  clearTimeout(saveLocalTimer);
  saveLocalTimer = setTimeout(() => idbSet('state', JSON.parse(JSON.stringify(state))), 300);
}

// Firebase no admite `undefined` dentro de un objeto: el JSON lo quita.
// Además, así nunca se comparte un objeto entre el estado y la cola.
const clone = x => (x == null ? null : JSON.parse(JSON.stringify(x)));

function setPath(obj, path, value) {
  const parts = path.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (obj[parts[i]] == null || typeof obj[parts[i]] !== 'object') {
      if (value == null) return;
      obj[parts[i]] = {};
    }
    obj = obj[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (value == null) delete obj[last];
  else obj[last] = value;
}

// ===========================================================================
// SINCRONIZACIÓN (la misma lógica que App Estilo y App recordatorios)
// ===========================================================================
// 1. Al abrir se pinta lo de IndexedDB y solo después se engancha la nube.
// 2. Primera conexión de este dispositivo (`cloudSynced` en IndexedDB): si la
//    nube aún no tiene nada y aquí sí, se sube lo de aquí en vez de borrarlo.
//    Solo un dispositivo que nunca ha sincronizado puede sembrar la nube.
// 3. Cada cambio va a la nube en un update() con solo las rutas tocadas
//    (nunca el nodo entero, que desharía cambios de otro dispositivo).
// 4. Lo que la nube aún no ha confirmado vive en `pendientes` (IndexedDB): se
//    superpone a lo que llega de la nube (lo local manda) y se reenvía al
//    reconectar o al volver a abrir la app, aunque se cerrara sin conexión.

const DATA_NODES = ['videos', 'channels', 'feed', 'settings'];
let pending = {};          // ruta → { v: valor, n: número de envío }
let pendingSeq = 0;
let cloudSynced = false;
let connected = false;
let offlineTimer = null;
let showOffline = false;
let syncError = null;

function savePending() { idbSet('pendientes', clone(pending)); }

// Mete un cambio en la cola. Si ya había pendiente una ruta padre, el cambio
// se funde en ella: Firebase no admite padre e hija en el mismo update().
function addPending(path, v) {
  for (const p of Object.keys(pending)) if (p.startsWith(path + '/')) delete pending[p];
  const parent = Object.keys(pending).find(p => path.startsWith(p + '/'));
  if (parent) {
    const e = pending[parent];
    const obj = e.v && typeof e.v === 'object' ? e.v : {};
    setPath(obj, path.slice(parent.length + 1), clone(v));
    e.v = obj;
    e.n = ++pendingSeq;
    return parent;
  }
  pending[path] = { v: clone(v), n: ++pendingSeq };
  return path;
}

function sendToCloud(paths) {
  if (!cloudReady) return;   // se mandan al llegar el primer snapshot
  const batch = {}, sent = {};
  for (const p of new Set(paths)) {
    if (!pending[p]) continue;
    batch[p] = pending[p].v;
    sent[p] = pending[p].n;
  }
  if (!Object.keys(batch).length) return;
  db.ref(ROOT).update(batch).then(() => {
    for (const [p, n] of Object.entries(sent)) if (pending[p] && pending[p].n === n) delete pending[p];
    savePending();
    setSyncError(null);
  }, err => {
    console.error('Firebase write error:', err);
    setSyncError(err);
  });
}

function flushPending() { sendToCloud(Object.keys(pending)); }

// Escribe varias rutas a la vez: { 'videos/abc': {...}, 'feed/xyz/state': 'visto' }
function patch(updates) {
  const paths = [];
  for (const [path, value] of Object.entries(updates)) {
    const v = clone(value);
    setPath(state, path, v);
    paths.push(addPending(path, v));
  }
  saveLocal();
  savePending();
  render();
  updateSyncUI();
  sendToCloud(paths);
}

// Lo que llega de la nube, con los cambios pendientes de aquí por encima
function applyCloud(v) {
  const next = {};
  for (const k of DATA_NODES) next[k] = v[k] || {};
  Object.entries(pending)
    .sort((a, b) => a[1].n - b[1].n)
    .forEach(([p, e]) => setPath(next, p, clone(e.v)));
  Object.assign(state, next);
  saveLocal();
  render();
}

function onCloudValue(v) {
  if (cloudReady) { applyCloud(v); return; }

  // Primer snapshot de esta sesión
  cloudReady = true;
  const hasContent = obj => ['videos', 'channels', 'feed'].some(k => obj[k] && Object.keys(obj[k]).length);
  if (!cloudSynced && !hasContent(v) && hasContent(state)) {
    // La nube aún no tiene nada y este dispositivo sí: lo de aquí es lo único
    // que existe, así que se sube en vez de borrarlo.
    for (const k of DATA_NODES) {
      if (k === 'settings' && v.settings) continue;   // la clave que ya hubiera en la nube se respeta
      if (state[k] && Object.keys(state[k]).length) addPending(k, state[k]);
    }
    savePending();
  }
  cloudSynced = true;
  idbSet('cloudSynced', true);
  applyCloud(v);
  flushPending();
  updateSyncUI();
  maybeAutoRefresh();
}

function startCloudSync() {
  db.ref(ROOT).on('value', snap => onCloudValue(snap.val() || {}), err => {
    console.error('Firebase read error:', err);
    setSyncError(err);
  });

  db.ref('.info/connected').on('value', snap => {
    connected = snap.val() === true;
    clearTimeout(offlineTimer);
    if (connected) {
      showOffline = false;
      if (cloudReady) flushPending();
    } else {
      // Al arrancar tarda un momento en conectar: no avisar por eso
      offlineTimer = setTimeout(() => { showOffline = true; updateSyncUI(); }, 4000);
    }
    updateSyncUI();
  });
}

function setSyncError(err) {
  if (!err) { syncError = null; updateSyncUI(); return; }
  const code = String(err.code || err.message || '').toUpperCase();
  syncError = code.includes('PERMISSION_DENIED')
    ? 'La base de datos no deja guardar los datos de YouTube (revisa las reglas de Firebase para la ruta youtube).'
    : (err.message || String(err));
  updateSyncUI();
}

// Aviso flotante (solo si hay algo que contar) y estado en Ajustes › Sesión
function updateSyncUI() {
  const n = Object.keys(pending).length;
  const note = $('sync-note');
  if (syncError) {
    note.textContent = 'Problema al sincronizar: ' + syncError;
    note.className = 'sync-note is-error';
    note.hidden = false;
  } else if (showOffline && !connected) {
    note.textContent = 'Sin conexión. Los cambios se guardan en este dispositivo y se subirán al volver.';
    note.className = 'sync-note';
    note.hidden = false;
  } else {
    note.hidden = true;
  }

  const status = $('sync-status');
  if (!status) return;
  const pend = n ? ` · ${n} ${n === 1 ? 'cambio' : 'cambios'} por subir` : '';
  status.textContent =
    syncError ? 'Error al sincronizar' + pend :
    !cloudReady ? 'Conectando con la nube…' :
    !connected ? 'Sin conexión' + pend :
    n ? 'Subiendo cambios…' : 'Sincronizado: los datos son los mismos en todos tus dispositivos';
}

// ===========================================================================
// API DE YOUTUBE
// ===========================================================================

async function ytApi(endpoint, params) {
  const key = state.settings.apiKey;
  if (!key) throw new Error('Falta la clave de YouTube (Ajustes)');
  const qs = new URLSearchParams({ ...params, key });
  let res;
  try { res = await fetch(YT_API + endpoint + '?' + qs); }
  catch (e) { throw new Error('Sin conexión con YouTube'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = data?.error?.errors?.[0]?.reason || '';
    const err = new Error(
      reason === 'quotaExceeded' ? 'Se ha agotado el cupo diario de YouTube; mañana vuelve a funcionar' :
      /keyInvalid|API key not valid/i.test(reason + data?.error?.message) ? 'La clave de YouTube no es válida' :
      res.status === 403 ? 'YouTube ha rechazado la clave (¿está habilitada la YouTube Data API v3 y permitida esta web?)' :
      (data?.error?.message || `Error ${res.status} de YouTube`));
    err.status = res.status;
    throw err;
  }
  return data;
}

// Acepta enlace de canal, @nombre, ID UC… o un nombre a buscar
async function resolveChannel(input) {
  input = input.trim();
  let params = null;
  let m;
  if ((m = input.match(/(UC[\w-]{22})/))) params = { id: m[1] };
  else if ((m = input.match(/(?:^|\/)(@[^/?#\s]+)/))) params = { forHandle: decodeURIComponent(m[1]) };
  else if ((m = input.match(/\/user\/([^/?#\s]+)/))) params = { forUsername: m[1] };

  if (!params) {
    // /c/nombre, enlace de vídeo o texto suelto: búsqueda (gasta más cupo)
    const vid = parseVideoUrl(input);
    if (vid) {
      const v = await ytApi('videos', { part: 'snippet', id: vid.id });
      if (v.items?.[0]) params = { id: v.items[0].snippet.channelId };
    }
    if (!params) {
      const q = (input.match(/\/c\/([^/?#\s]+)/) || [null, input])[1];
      const s = await ytApi('search', { part: 'snippet', type: 'channel', maxResults: 1, q: decodeURIComponent(q) });
      if (s.items?.[0]) params = { id: s.items[0].snippet.channelId };
    }
  }
  if (!params) return null;
  const data = await ytApi('channels', { part: 'snippet,contentDetails', ...params });
  const c = data.items?.[0];
  if (!c) return null;
  return {
    id: c.id,
    title: c.snippet.title,
    handle: c.snippet.customUrl || '',
    thumb: c.snippet.thumbnails?.default?.url || '',
    uploads: c.contentDetails?.relatedPlaylists?.uploads || ('UU' + c.id.slice(2)),
  };
}

// Últimos vídeos de un canal. Con "Ocultar Shorts", usa la lista UULF…
// (solo vídeos largos, sin Shorts ni directos); si YouTube no la da, la normal.
async function fetchUploads(ch) {
  const lists = [];
  if (state.settings.hideShorts !== false) lists.push('UULF' + ch.id.slice(2));
  lists.push(ch.uploads || ('UU' + ch.id.slice(2)));
  for (const playlistId of lists) {
    try {
      const data = await ytApi('playlistItems', { part: 'snippet,contentDetails', playlistId, maxResults: 10 });
      return data.items || [];
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  return [];
}

async function fetchVideoDetails(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const data = await ytApi('videos', { part: 'snippet,contentDetails', id: ids.slice(i, i + 50).join(',') });
    for (const v of data.items || []) out[v.id] = v;
  }
  return out;
}

// ===========================================================================
// NOVEDADES
// ===========================================================================

let refreshAgain = false;

async function refreshFeed({ silent = false } = {}) {
  if (refreshing) { refreshAgain = true; return; }
  if (!state.settings.apiKey) {
    if (!silent) toast('Primero pon tu clave de YouTube en Ajustes');
    return;
  }
  const channels = Object.values(state.channels);
  if (!channels.length) {
    if (!silent) toast('Añade algún canal primero');
    return;
  }

  refreshing = true;
  renderRefreshing();
  const now = Date.now();
  const candidates = {};
  let failed = 0, lastError = null, fatal = null;

  // De 4 en 4 canales a la vez
  const queue = channels.slice();
  async function worker() {
    while (queue.length) {
      const ch = queue.shift();
      try {
        const items = await fetchUploads(ch);
        for (const it of items) {
          const id = it.contentDetails?.videoId || it.snippet?.resourceId?.videoId;
          const published = Date.parse(it.contentDetails?.videoPublishedAt || it.snippet?.publishedAt);
          if (!id || !published || now - published > FEED_WINDOW) continue;
          if (state.feed[id] || state.videos[id]) continue;
          candidates[id] = { id, channelId: ch.id, channelTitle: ch.title, title: it.snippet.title, publishedAt: published };
        }
      } catch (e) {
        failed++; lastError = e;
        if (e.status === 400 || e.status === 403) { fatal = e; queue.length = 0; }   // clave mala o sin cupo: no seguir
      }
    }
  }

  try {
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (fatal) throw fatal;

    const ids = Object.keys(candidates);
    const updates = {};
    let added = 0;
    if (ids.length) {
      const details = await fetchVideoDetails(ids);
      for (const id of ids) {
        const d = details[id];
        if (!d) continue;   // privado o borrado
        const duration = parseIsoDuration(d.contentDetails?.duration);
        const live = d.snippet?.liveBroadcastContent || 'none';
        if (state.settings.hideShorts !== false && (live !== 'none' || (duration && duration <= 60))) continue;
        updates['feed/' + id] = {
          ...candidates[id],
          title: d.snippet.title || candidates[id].title,
          duration,
          live,
          state: 'nuevo',
          addedAt: now,
        };
        added++;
      }
    }
    // Limpieza: lo que ya tiene más de 30 días
    for (const [id, f] of Object.entries(state.feed)) {
      if (now - (f.publishedAt || 0) > FEED_PRUNE) updates['feed/' + id] = null;
    }
    if (failed < channels.length) updates['settings/lastRefresh'] = now;
    if (Object.keys(updates).length) patch(updates);

    if (failed && failed === channels.length) toast(lastError?.message || 'No se pudo actualizar');
    else if (!silent || added) {
      toast(added ? `${added} ${added === 1 ? 'vídeo nuevo' : 'vídeos nuevos'}` +
                    (failed ? ` (fallaron ${failed} canales)` : '')
                  : 'No hay vídeos nuevos' + (failed ? ` (fallaron ${failed} canales)` : ''));
    }
  } catch (e) {
    console.error(e);
    toast(e.message || 'No se pudo actualizar');
  } finally {
    refreshing = false;
    renderRefreshing();
    if (refreshAgain) { refreshAgain = false; refreshFeed({ silent: true }); }
  }
}

function maybeAutoRefresh() {
  if (!cloudReady || !state.settings.apiKey || !Object.keys(state.channels).length) return;
  if (Date.now() - (state.settings.lastRefresh || 0) > AUTO_REFRESH) refreshFeed({ silent: true });
}

setInterval(maybeAutoRefresh, 5 * 60e3);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') maybeAutoRefresh();
});

function feedPending() {
  return Object.values(state.feed)
    .filter(f => f.state === 'nuevo' && !state.videos[f.id])
    .sort((a, b) => b.publishedAt - a.publishedAt);
}

function dismissFeed(id) {
  patch({ ['feed/' + id + '/state']: 'descartado' });
}

// Terminado sin pasar por el reproductor: crea su entrada en `videos`
function markFeedDone(id) {
  const f = state.feed[id];
  if (!f) return;
  const now = Date.now();
  patch({
    ['videos/' + id]: {
      id,
      title: f.title || '',
      channelTitle: f.channelTitle || '',
      channelId: f.channelId || '',
      duration: f.duration || 0,
      position: f.duration || 0,
      status: 'terminado',
      addedAt: now,
      updatedAt: now,
    },
    ['feed/' + id + '/state']: 'visto',
  });
}

// La categoría se lee del canal, así que cambiarla mueve sus novedades de pestaña
function feedCategory(f) {
  const c = state.channels[f.channelId]?.category;
  return CATEGORIES[c] ? c : 'sin';
}

// Solo descarta las de la pestaña abierta
function dismissAllFeed() {
  const pending = feedPending().filter(f => feedCategory(f) === novedadesTab);
  if (!pending.length) return;
  if (!confirm(`¿Descartar ${pending.length} ${pending.length === 1 ? 'novedad' : 'novedades'}?`)) return;
  const updates = {};
  for (const f of pending) updates['feed/' + f.id + '/state'] = 'descartado';
  patch(updates);
}

// ===========================================================================
// CANALES
// ===========================================================================

const CATEGORIES = { podcast: 'Podcast', vlog: 'Vlog' };

async function addChannel(input, category) {
  if (!state.settings.apiKey) { toast('Primero pon tu clave de YouTube en Ajustes'); return false; }
  const btn = $('channel-submit');
  btn.disabled = true;
  btn.textContent = 'Buscando…';
  try {
    const ch = await resolveChannel(input);
    if (!ch) { toast('No he encontrado ese canal'); return false; }
    if (state.channels[ch.id]) {
      patch({ ['channels/' + ch.id + '/category']: category });
      toast(`${ch.title} ya estaba en tu lista: ahora es ${CATEGORIES[category]}`);
      return true;
    }
    patch({ ['channels/' + ch.id]: { ...ch, category, addedAt: Date.now() } });
    toast(`Añadido: ${ch.title}`);
    // Trae sus vídeos recientes (y los de los demás, si toca)
    state.settings.lastRefresh = 0;
    refreshFeed({ silent: true });
    return true;
  } catch (e) {
    toast(e.message || 'No se pudo añadir el canal');
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Añadir';
  }
}

function removeChannel(id) {
  const ch = state.channels[id];
  if (!ch || !confirm(`¿Quitar ${ch.title}? Sus novedades pendientes también desaparecen.`)) return;
  const updates = { ['channels/' + id]: null };
  for (const f of Object.values(state.feed)) if (f.channelId === id) updates['feed/' + f.id] = null;
  patch(updates);
}

// ===========================================================================
// VÍDEOS A MEDIAS
// ===========================================================================

function videosByStatus(status) {
  return Object.values(state.videos)
    .filter(v => (v.status || 'medias') === status)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function setStatus(id, status) {
  const v = state.videos[id];
  if (!v) return;
  const updates = { ['videos/' + id + '/status']: status, ['videos/' + id + '/updatedAt']: Date.now() };
  if (status === 'medias' && v.duration && v.position >= v.duration * DONE_RATIO) updates['videos/' + id + '/position'] = 0;
  patch(updates);
}

function removeVideo(id) {
  const v = state.videos[id];
  if (!v || !confirm(`¿Quitar "${v.title || 'este vídeo'}" de la lista?`)) return;
  patch({ ['videos/' + id]: null });
}

async function videoMeta(id) {
  const base = { id, title: '', channelTitle: '', channelId: '', duration: 0 };
  const f = state.feed[id];
  if (f) return { ...base, title: f.title, channelTitle: f.channelTitle, channelId: f.channelId, duration: f.duration || 0 };
  if (!state.settings.apiKey) return base;
  try {
    const d = (await fetchVideoDetails([id]))[id];
    if (!d) return base;
    return {
      ...base,
      title: d.snippet.title,
      channelTitle: d.snippet.channelTitle,
      channelId: d.snippet.channelId,
      duration: parseIsoDuration(d.contentDetails?.duration),
    };
  } catch (e) { return base; }
}

// ===========================================================================
// REPRODUCTOR (YouTube IFrame API)
// ===========================================================================

let ytReadyResolve;
const ytReady = new Promise(r => { ytReadyResolve = r; });
window.onYouTubeIframeAPIReady = () => ytReadyResolve();
(function loadYtApi() {
  const s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(s);
})();

let player = null;
let current = null;     // { id, meta, lastSaved }
let saveTimer = null;

async function openPlayer(id) {
  const existing = state.videos[id];
  const meta = existing ? { ...existing } : await videoMeta(id);
  let start = existing?.position || 0;
  if (existing && existing.duration && start >= existing.duration * DONE_RATIO) start = 0;   // terminado: desde el principio
  start = Math.max(0, start - 3);   // unos segundos antes, para retomar el hilo

  current = { id, meta, lastSaved: existing ? existing.position : null, ended: false };
  $('player-title').textContent = meta.title || 'Vídeo de YouTube';
  updatePlayerSub();
  $('player-open-yt').href = ytUrl(id, start);
  $('player-overlay').hidden = false;
  document.body.style.overflow = 'hidden';

  await ytReady;
  if (!current || current.id !== id) return;
  if (!player) {
    player = new YT.Player('player', {
      videoId: id,
      playerVars: { start: Math.floor(start), autoplay: 1, rel: 0, playsinline: 1 },
      events: { onStateChange: onPlayerState },
    });
  } else {
    player.loadVideoById({ videoId: id, startSeconds: Math.floor(start) });
  }
  clearInterval(saveTimer);
  saveTimer = setInterval(() => savePosition(false), 5000);
}

function onPlayerState(e) {
  if (!current) return;
  if (e.data === YT.PlayerState.PAUSED) savePosition(true);
  if (e.data === YT.PlayerState.ENDED) { current.ended = true; savePosition(true); }
  if (e.data === YT.PlayerState.PLAYING) {
    // El reproductor sabe el título aunque no haya clave
    const data = player.getVideoData?.() || {};
    if (!current.meta.title && data.title) {
      current.meta.title = data.title;
      $('player-title').textContent = data.title;
    }
    if (!current.meta.channelTitle && data.author) current.meta.channelTitle = data.author;
    updatePlayerSub();
  }
}

function updatePlayerSub() {
  if (!current) return;
  const v = state.videos[current.id];
  const parts = [];
  if (current.meta.channelTitle) parts.push(current.meta.channelTitle);
  if (v && v.status === 'terminado') parts.push('Terminado');
  else if (v && v.position) parts.push(`Guardado en ${fmtTime(v.position)}` + (v.duration ? ` de ${fmtTime(v.duration)}` : ''));
  else parts.push('Se guarda solo por dónde vas');
  $('player-sub').textContent = parts.join(' · ');
}

function savePosition(force) {
  if (!player || !current || typeof player.getCurrentTime !== 'function') return;
  const t = Math.floor(player.getCurrentTime() || 0);
  const d = Math.floor(player.getDuration() || 0) || current.meta.duration || 0;
  const id = current.id;
  const existing = state.videos[id];

  if (!existing && t < MIN_SAVE_SECS && !current.ended) return;   // solo lo ha abierto
  if (!force && current.lastSaved != null && Math.abs(t - current.lastSaved) < MIN_SAVE_SECS) return;

  const done = current.ended || (d && t >= d * DONE_RATIO);
  const now = Date.now();
  const data = player.getVideoData?.() || {};
  const v = {
    ...(existing || {}),
    id,
    title: existing?.title || current.meta.title || data.title || '',
    channelTitle: existing?.channelTitle || current.meta.channelTitle || data.author || '',
    channelId: existing?.channelId || current.meta.channelId || '',
    duration: d,
    position: done ? d : t,
    status: done ? 'terminado' : 'medias',
    addedAt: existing?.addedAt || now,
    updatedAt: now,
  };
  const updates = { ['videos/' + id]: v };
  if (state.feed[id] && state.feed[id].state === 'nuevo') updates['feed/' + id + '/state'] = 'visto';
  current.lastSaved = t;
  patch(updates);
  $('player-open-yt').href = ytUrl(id, t);
  updatePlayerSub();
}

function closePlayer() {
  if (!current) return;
  savePosition(true);
  clearInterval(saveTimer);
  try { player && player.stopVideo(); } catch (e) {}
  current = null;
  $('player-overlay').hidden = true;
  document.body.style.overflow = '';
}

function markCurrentDone() {
  if (!current) return;
  if (player && typeof player.getDuration === 'function') {
    current.ended = true;
    savePosition(true);
  }
  if (!state.videos[current.id]) {
    // Aún no se había guardado (el reproductor no llegó a cargar)
    const now = Date.now();
    patch({ ['videos/' + current.id]: { ...current.meta, position: current.meta.duration || 0, status: 'terminado', addedAt: now, updatedAt: now } });
  }
  closePlayer();
  toast('Terminado: lo tienes en Novedades → Terminados');
}

// ===========================================================================
// MODAL: añadir vídeo / editar minuto
// ===========================================================================

let modalMode = null;   // { type: 'add' } | { type: 'edit', id }

function openModal(mode) {
  modalMode = mode;
  $('modal-error').textContent = '';
  if (mode.type === 'add') {
    $('modal-title').textContent = 'Añadir vídeo a medias';
    $('modal-url-field').hidden = false;
    $('modal-url').value = '';
    $('modal-time').value = '';
  } else {
    const v = state.videos[mode.id];
    $('modal-title').textContent = 'Minuto por el que vas';
    $('modal-url-field').hidden = true;
    $('modal-time').value = v?.position ? fmtTime(v.position) : '';
  }
  $('modal-overlay').hidden = false;
  setTimeout(() => (mode.type === 'add' ? $('modal-url') : $('modal-time')).focus(), 30);
}

function closeModal() {
  $('modal-overlay').hidden = true;
  modalMode = null;
}

// Si pegan un enlace con ?t=, rellena el minuto
$('modal-url').addEventListener('input', () => {
  const p = parseVideoUrl($('modal-url').value);
  if (p && p.t && !$('modal-time').value) $('modal-time').value = fmtTime(p.t);
});

$('modal-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!modalMode) return;
  const secs = parseTime($('modal-time').value);
  if (secs == null) { $('modal-error').textContent = 'No entiendo ese minuto. Prueba con 12:30.'; return; }
  const now = Date.now();

  if (modalMode.type === 'edit') {
    const id = modalMode.id;
    const v = state.videos[id];
    if (!v) { closeModal(); return; }
    const done = v.duration && secs >= v.duration * DONE_RATIO;
    patch({ ['videos/' + id]: { ...v, position: secs, status: done ? 'terminado' : 'medias', updatedAt: now } });
    closeModal();
    return;
  }

  const parsed = parseVideoUrl($('modal-url').value);
  if (!parsed) { $('modal-error').textContent = 'Ese enlace no parece de un vídeo de YouTube.'; return; }
  const id = parsed.id;
  const btn = $('modal-submit');
  btn.disabled = true;
  btn.textContent = 'Guardando…';
  const meta = state.videos[id] ? state.videos[id] : await videoMeta(id);
  btn.disabled = false;
  btn.textContent = 'Guardar';
  const updates = {
    ['videos/' + id]: {
      ...meta,
      id,
      position: secs,
      status: 'medias',
      addedAt: state.videos[id]?.addedAt || now,
      updatedAt: now,
    },
  };
  if (state.feed[id]) updates['feed/' + id + '/state'] = 'visto';
  patch(updates);
  closeModal();
  toast(meta.title ? 'Añadido' : 'Añadido. El título aparecerá cuando lo abras.');
});

$('modal-cancel').addEventListener('click', closeModal);
$('modal-overlay').addEventListener('click', e => { if (e.target === $('modal-overlay')) closeModal(); });

// ===========================================================================
// PINTADO
// ===========================================================================

const ICONS = {
  play: '<svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10.5-6.5L8 5.5z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.6"/><path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  external: '<svg viewBox="0 0 24 24" fill="none"><path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none"><path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  undo: '<svg viewBox="0 0 24 24" fill="none"><path d="M9 14L4 9l5-5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 12.5h9l1-12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

function thumbHtml(id, { duration, pct } = {}) {
  return `<button type="button" class="video-thumb" data-act="play" data-id="${esc(id)}" aria-label="Ver">
    <img src="${thumbUrl(id)}" alt="" loading="lazy" />
    ${duration ? `<span class="duration">${fmtTime(duration)}</span>` : ''}
    ${pct != null ? `<span class="progress"><span style="width:${Math.min(100, Math.max(2, pct))}%"></span></span>` : ''}
  </button>`;
}

function renderMedias() {
  const list = videosByStatus('medias');
  const el = $('medias-list');
  if (!list.length) {
    el.innerHTML = `<li class="empty"><b>No tienes vídeos a medias</b>Abre uno desde Novedades o añade un enlace. Mientras lo ves aquí, la app apunta sola por dónde vas.
      <br><button type="button" class="btn btn-primary" data-act="add">Añadir vídeo</button></li>`;
    return;
  }

  el.innerHTML = list.map(v => {
    const pct = v.duration ? (v.position / v.duration) * 100 : null;
    return `<li class="video-item">
      ${thumbHtml(v.id, { duration: v.duration, pct })}
      <div class="video-text">
        <button type="button" class="video-title" data-act="play" data-id="${esc(v.id)}">${esc(v.title || 'Vídeo de YouTube')}</button>
        <p class="video-meta">${v.channelTitle ? esc(v.channelTitle) + ' · ' : ''}<b>${fmtTime(v.position)}</b>${
          v.duration ? ` de ${fmtTime(v.duration)} · quedan ${fmtTime(v.duration - v.position)}` : ''}</p>
      </div>
      <div class="video-actions">
        <button type="button" class="icon-btn" data-act="edit" data-id="${esc(v.id)}" data-tip="Cambiar minuto">${ICONS.clock}</button>
        <a class="icon-btn" href="${ytUrl(v.id, v.position)}" target="_blank" rel="noopener" data-tip="Abrir en YouTube">${ICONS.external}</a>
        <button type="button" class="icon-btn" data-act="done" data-id="${esc(v.id)}" data-tip="Marcar como terminado">${ICONS.check}</button>
      </div>
    </li>`;
  }).join('');
}

// Pestaña Terminados de Novedades
function renderTerminados() {
  const list = videosByStatus('terminado');
  const el = $('feed-list');
  if (!list.length) {
    el.innerHTML = `<div class="empty"><b>Aún no has terminado ninguno</b>Los vídeos que acabes o marques como terminados aparecerán aquí.</div>`;
    return;
  }
  el.innerHTML = `<ul class="video-list">${list.map(v => `<li class="video-item">
    ${thumbHtml(v.id, { duration: v.duration })}
    <div class="video-text">
      <button type="button" class="video-title" data-act="play" data-id="${esc(v.id)}">${esc(v.title || 'Vídeo de YouTube')}</button>
      <p class="video-meta">${v.channelTitle ? esc(v.channelTitle) + ' · ' : ''}Terminado ${relTime(v.updatedAt)}</p>
    </div>
    <div class="video-actions">
      <a class="icon-btn" href="${ytUrl(v.id, 0)}" target="_blank" rel="noopener" data-tip="Abrir en YouTube">${ICONS.external}</a>
      <button type="button" class="icon-btn" data-act="undo" data-id="${esc(v.id)}" data-tip="Volver a A medias">${ICONS.undo}</button>
      <button type="button" class="icon-btn danger" data-act="remove" data-id="${esc(v.id)}" data-tip="Quitar">${ICONS.trash}</button>
    </div>
  </li>`).join('')}</ul>`;
}

function renderNovedades() {
  const all = feedPending();
  const status = $('feed-status');
  const el = $('feed-list');

  const count = cat => all.filter(f => feedCategory(f) === cat).length;
  $('count-podcast').textContent = count('podcast') || '';
  $('count-vlog').textContent = count('vlog') || '';
  $('count-sin').textContent = count('sin') || '';
  // "Sin categoría" solo existe mientras tenga algo
  $('tab-sin').hidden = !count('sin');
  if (novedadesTab === 'sin' && !count('sin')) novedadesTab = 'vlog';
  const pending = all.filter(f => feedCategory(f) === novedadesTab);

  $('count-terminados').textContent = videosByStatus('terminado').length || '';
  document.querySelectorAll('#novedades-tabs .tab').forEach(t => t.classList.toggle('active', t.dataset.tab === novedadesTab));

  if (novedadesTab === 'terminados') {
    $('dismiss-all-btn').hidden = true;
    status.textContent = '';
    renderTerminados();
    return;
  }

  $('dismiss-all-btn').hidden = !pending.length;

  const last = state.settings.lastRefresh;
  status.textContent = refreshing ? 'Comprobando tus canales…'
    : last ? `Comprobado ${relTime(last)}` : '';

  if (!state.settings.apiKey) {
    el.innerHTML = `<div class="empty"><b>Falta tu clave de YouTube</b>Con ella la app puede mirar qué han subido tus canales.
      <br><button type="button" class="btn btn-primary" data-goto="ajustes">Ir a Ajustes</button></div>`;
    return;
  }
  if (!Object.keys(state.channels).length) {
    el.innerHTML = `<div class="empty"><b>Aún no sigues ningún canal</b>Añade los canales de los que quieres enterarte.
      <br><button type="button" class="btn btn-primary" data-goto="canales">Añadir canales</button></div>`;
    return;
  }
  if (!pending.length) {
    const label = CATEGORIES[novedadesTab];
    const hasChannels = Object.values(state.channels).some(c => c.category === novedadesTab);
    el.innerHTML = hasChannels
      ? `<div class="empty"><b>Estás al día</b>No hay novedades de tus canales de ${label}.</div>`
      : `<div class="empty"><b>Ningún canal marcado como ${label}</b>Ponles categoría en Canales.
          <br><button type="button" class="btn btn-primary" data-goto="canales">Ir a Canales</button></div>`;
    return;
  }

  el.innerHTML = `<ul class="video-list">${pending.map(f => `<li class="video-item">
      ${thumbHtml(f.id, { duration: f.live === 'none' ? f.duration : 0 })}
      <div class="video-text">
        <button type="button" class="video-title" data-act="play" data-id="${esc(f.id)}">${esc(f.title)}</button>
        <p class="video-meta">${esc(f.channelTitle)} · ${feedAge(f.publishedAt)}${
          f.live === 'upcoming' ? '<span class="tag">Próximamente</span>' :
          f.live === 'live' ? '<span class="tag">En directo</span>' : ''}</p>
      </div>
      <div class="video-actions">
        <button type="button" class="icon-btn" data-act="play" data-id="${esc(f.id)}" data-tip="Ver">${ICONS.play}</button>
        <a class="icon-btn" href="${ytUrl(f.id, 0)}" target="_blank" rel="noopener" data-tip="Abrir en YouTube">${ICONS.external}</a>
        <button type="button" class="icon-btn" data-act="feed-done" data-id="${esc(f.id)}" data-tip="Marcar como terminado">${ICONS.check}</button>
        <button type="button" class="icon-btn" data-act="dismiss" data-id="${esc(f.id)}" data-tip="Descartar">${ICONS.x}</button>
      </div>
    </li>`).join('')}</ul>`;
}

function renderCanales() {
  const list = Object.values(state.channels).sort((a, b) => a.title.localeCompare(b.title, 'es'));
  const el = $('channel-list');
  if (!list.length) {
    el.innerHTML = `<li class="empty"><b>Sin canales</b>${state.settings.apiKey ? 'Pega arriba el enlace de un canal.' : 'Antes, pon tu clave de YouTube en Ajustes.'}</li>`;
    return;
  }
  el.innerHTML = list.map(c => {
    const pending = Object.values(state.feed).filter(f => f.channelId === c.id && f.state === 'nuevo' && !state.videos[f.id]).length;
    return `<li class="channel-item">
      <img src="${esc(c.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" />
      <div class="channel-text">
        <p class="channel-name"><a href="https://www.youtube.com/channel/${esc(c.id)}" target="_blank" rel="noopener">${esc(c.title)}</a></p>
        <p class="video-meta">${esc(c.handle || '')}${pending ? `${c.handle ? ' · ' : ''}${pending} ${pending === 1 ? 'novedad' : 'novedades'}` : ''}</p>
      </div>
      <div class="segmented" role="group" aria-label="Categoría">${Object.entries(CATEGORIES).map(([cat, label]) =>
        `<button type="button" class="seg-btn${c.category === cat ? ' active' : ''}" data-act="set-category" data-id="${esc(c.id)}" data-cat="${cat}" aria-pressed="${c.category === cat}">${label}</button>`).join('')}</div>
      <button type="button" class="icon-btn danger" data-act="remove-channel" data-id="${esc(c.id)}" data-tip="Quitar canal">${ICONS.trash}</button>
    </li>`;
  }).join('');
}

function renderAjustes() {
  const input = $('apikey-input');
  if (document.activeElement !== input) input.value = state.settings.apiKey || '';
  $('apikey-status').textContent = state.settings.apiKey ? 'Clave guardada.' : '';
  $('hide-shorts').checked = state.settings.hideShorts !== false;
  $('session-email').textContent = auth.currentUser ? `Has entrado como ${auth.currentUser.email}` : '';
  updateSyncUI();
}

function renderRefreshing() {
  const btn = $('refresh-btn');
  btn.classList.toggle('is-loading', refreshing);
  btn.disabled = refreshing;
  btn.querySelector('span').textContent = refreshing ? 'Actualizando…' : 'Actualizar';
  if (section === 'novedades') renderNovedades();
}

function render() {
  document.querySelectorAll('.rail-btn').forEach(b => b.classList.toggle('active', b.dataset.section === section));
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + section; });

  const n = feedPending().length;
  const badge = $('badge-novedades');
  badge.hidden = !n;
  badge.textContent = n > 99 ? '99+' : n;
  document.title = n ? `(${n}) YouTube` : 'YouTube';

  if (section === 'medias') renderMedias();
  else if (section === 'novedades') renderNovedades();
  else if (section === 'canales') renderCanales();
  else if (section === 'ajustes') renderAjustes();
}

// ===========================================================================
// EVENTOS
// ===========================================================================

document.querySelectorAll('.rail-btn').forEach(b => b.addEventListener('click', () => goTo(b.dataset.section)));

function goTo(s) {
  section = s;
  lsSet('yt-seccion', s);
  render();
  window.scrollTo(0, 0);
}

document.querySelectorAll('#novedades-tabs .tab').forEach(t => t.addEventListener('click', () => {
  novedadesTab = t.dataset.tab;
  render();
}));

// Delegación para todas las listas
document.querySelector('.content').addEventListener('click', e => {
  const go = e.target.closest('[data-goto]');
  if (go) { goTo(go.dataset.goto); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const id = el.dataset.id;
  switch (el.dataset.act) {
    case 'play': openPlayer(id); break;
    case 'add': openModal({ type: 'add' }); break;
    case 'edit': openModal({ type: 'edit', id }); break;
    case 'done': setStatus(id, 'terminado'); toast('Terminado: lo tienes en Novedades → Terminados'); break;
    case 'undo': setStatus(id, 'medias'); break;
    case 'remove': removeVideo(id); break;
    case 'feed-done': markFeedDone(id); toast('Terminado: lo tienes en la pestaña Terminados'); break;
    case 'dismiss': dismissFeed(id); break;
    case 'remove-channel': removeChannel(id); break;
    case 'set-category': patch({ ['channels/' + id + '/category']: el.dataset.cat }); break;
  }
});

$('add-video-btn').addEventListener('click', () => openModal({ type: 'add' }));
$('refresh-btn').addEventListener('click', () => refreshFeed());
$('dismiss-all-btn').addEventListener('click', dismissAllFeed);

$('channel-form').addEventListener('submit', async e => {
  e.preventDefault();
  const input = $('channel-input');
  const val = input.value.trim();
  if (!val) return;
  const category = e.target.querySelector('input[name="channel-category"]:checked')?.value;
  if (!category) { toast('Elige si el canal es Podcast o Vlog'); return; }
  if (await addChannel(val, category)) e.target.reset();
});

$('apikey-form').addEventListener('submit', e => {
  e.preventDefault();
  const key = $('apikey-input').value.trim();
  patch({ 'settings/apiKey': key || null });
  $('apikey-input').blur();
  toast(key ? 'Clave guardada' : 'Clave borrada');
  if (key) { state.settings.lastRefresh = 0; maybeAutoRefresh(); }
});

$('hide-shorts').addEventListener('change', e => {
  patch({ 'settings/hideShorts': e.target.checked });
});

$('player-close').addEventListener('click', closePlayer);
$('player-done').addEventListener('click', markCurrentDone);
$('player-overlay').addEventListener('click', e => { if (e.target === $('player-overlay')) closePlayer(); });

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!$('modal-overlay').hidden) closeModal();
  else if (!$('player-overlay').hidden) closePlayer();
});

// Si se cierra la pestaña con un vídeo abierto, que no se pierda el minuto
window.addEventListener('pagehide', () => { if (current) savePosition(true); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && current) savePosition(true);
});

// ===========================================================================
// ARRANQUE Y SESIÓN
// ===========================================================================

let appStarted = false;

async function startApp() {
  if (appStarted) return;
  appStarted = true;
  // Respaldo local primero: la app se pinta ya, sin esperar a la nube
  const [saved, pend, synced] = await Promise.all([idbGet('state'), idbGet('pendientes'), idbGet('cloudSynced')]);
  if (saved) Object.assign(state, saved);
  pending = pend || {};
  pendingSeq = Object.values(pending).reduce((m, e) => Math.max(m, e.n || 0), 0);
  cloudSynced = synced === true;
  render();
  updateSyncUI();
  startCloudSync();   // después, la nube
}

auth.onAuthStateChanged(user => {
  $('auth-loading').style.display = 'none';
  if (user) {
    $('login-overlay').hidden = true;
    $('app-layout').hidden = false;
    startApp();
  } else {
    $('login-overlay').hidden = false;
    $('app-layout').hidden = true;
  }
});

$('login-form').addEventListener('submit', e => {
  e.preventDefault();
  $('login-error').textContent = '';
  auth.signInWithEmailAndPassword($('login-email').value.trim(), $('login-password').value)
    .catch(() => { $('login-error').textContent = 'Email o contraseña incorrectos'; });
});

$('logout-btn').addEventListener('click', () => {
  auth.signOut().then(() => location.reload());
});
