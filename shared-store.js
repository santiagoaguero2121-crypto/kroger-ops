// shared-store.js  (v2 · IndexedDB)
// -----------------------------------------------------------------
// Almacenamiento compartido de archivos (ITN, WO, Facturación) entre
// todos los módulos de DK Floral Ops (Inicio, Comparador Kroger,
// Seguimiento Diario ITN, Análisis WO, Logística, etc.)
//
// Por qué v2: la versión anterior guardaba los archivos en localStorage,
// que en los navegadores solo admite ~5 MB por sitio (y en base64 el
// archivo ocupa ~33% más). Con un ITN o WO grande el guardado fallaba
// en silencio y los módulos nunca recibían el archivo. Ahora se guardan
// en IndexedDB (cientos de MB disponibles).
//
// La forma de usarlo NO cambia:
//   DKShared.save('itn', {name:file.name}, arrayBuffer);
//   var s = DKShared.get('itn');            // {name, savedAt, date, arrayBuffer} o null
//   DKShared.onChange('itn', function(s){ ... });
//
// Detalle: IndexedDB tarda unos milisegundos en abrir. Si un módulo llama
// get() antes de que termine, recibe null, y en cuanto los archivos quedan
// listos se le avisa por onChange() — que es lo que todos los módulos ya
// escuchan — así que el archivo le llega igual.
//
// save() devuelve una promesa (true / false) por si se quiere confirmar
// que realmente quedó guardado. Además lanza en la ventana los eventos
// 'dkshared:saved' y 'dkshared:error' (detail = {type, name, error}).
// -----------------------------------------------------------------
(function (window) {
  var DB_NAME = 'dk_shared_store', STORE = 'files', DB_VER = 1;
  var LS_PREFIX = 'dk_shared_file_', LS_META = '_meta';
  var PING_PREFIX = 'dk_shared_ping_';
  var TYPES = ['itn', 'wo', 'fac'];

  var cache = {};          // type -> {name, savedAt, date, arrayBuffer}
  var listeners = {};      // type -> [callback]
  var ready = false;
  var useIDB = !!window.indexedDB;
  var dbPromise = null;
  var channel = null;
  try { channel = new BroadcastChannel('dk_shared_store'); } catch (e) { channel = null; }

  // ---------- utilidades ----------
  function b64ToBuf(b64) {
    var bin = window.atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }
  function bufToB64(buffer) {
    var bin = '', bytes = new Uint8Array(buffer), chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return window.btoa(bin);
  }
  function emit(name, detail) {
    try { window.dispatchEvent(new CustomEvent(name, { detail: detail })); } catch (e) {}
  }
  function fire(type) {
    var s = cache[type];
    if (!s) return;
    (listeners[type] || []).forEach(function (cb) {
      try { cb(s); } catch (e) { console.warn('DKShared: error en onChange("' + type + '")', e); }
    });
  }

  // ---------- IndexedDB ----------
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VER); } catch (e) { reject(e); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
      req.onblocked = function () { reject(new Error('IndexedDB bloqueado')); };
    });
    return dbPromise;
  }
  function idbGet(type) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var r = db.transaction(STORE, 'readonly').objectStore(STORE).get(type);
        r.onsuccess = function () { resolve(r.result || null); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }
  function idbPut(type, rec) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(rec, type);
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error || new Error('Guardado cancelado')); };
      });
    });
  }
  function idbDel(type) {
    return openDB().then(function (db) {
      return new Promise(function (resolve) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(type);
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { resolve(false); };
      });
    });
  }

  // ---------- localStorage (versión anterior / respaldo) ----------
  function lsGet(type) {
    try {
      var b64 = localStorage.getItem(LS_PREFIX + type);
      if (!b64) return null;
      var metaRaw = localStorage.getItem(LS_PREFIX + type + LS_META);
      var meta = metaRaw ? JSON.parse(metaRaw) : { name: 'archivo_' + type };
      return { name: meta.name, savedAt: meta.savedAt || null, date: meta.date || null, arrayBuffer: b64ToBuf(b64) };
    } catch (e) { return null; }
  }
  function lsClear(type) {
    try { localStorage.removeItem(LS_PREFIX + type); localStorage.removeItem(LS_PREFIX + type + LS_META); } catch (e) {}
  }

  // Avisa a las demás páginas/iframes del sitio que hay un archivo nuevo
  function notifyOthers(type) {
    try { if (channel) channel.postMessage({ type: type, t: Date.now() }); } catch (e) {}
    // respaldo para navegadores sin BroadcastChannel
    try { localStorage.setItem(PING_PREFIX + type, String(Date.now())); } catch (e) {}
  }
  // Otra página guardó: se lee de IndexedDB y se avisa a esta página
  var lastSeen = {};
  function reloadFromOther(type) {
    if (!useIDB) {
      var s = lsGet(type);
      if (s) { cache[type] = s; fire(type); }
      return;
    }
    idbGet(type).then(function (rec) {
      if (!rec) return;
      if (lastSeen[type] && lastSeen[type] === rec.savedAt) return; // ya procesado
      lastSeen[type] = rec.savedAt;
      cache[type] = rec;
      fire(type);
    }).catch(function (e) { console.warn('DKShared: no se pudo leer "' + type + '"', e); });
  }
  if (channel) channel.onmessage = function (ev) {
    if (ev && ev.data && TYPES.indexOf(ev.data.type) > -1) reloadFromOther(ev.data.type);
  };
  window.addEventListener('storage', function (e) {
    if (!e.key) return;
    if (e.key.indexOf(PING_PREFIX) === 0) reloadFromOther(e.key.slice(PING_PREFIX.length));
    else if (!useIDB && e.key.indexOf(LS_PREFIX) === 0 && e.key.indexOf(LS_META) < 0) reloadFromOther(e.key.slice(LS_PREFIX.length));
  });

  // ---------- carga inicial ----------
  function init() {
    if (!useIDB) {
      TYPES.forEach(function (t) { var s = lsGet(t); if (s) cache[t] = s; });
      ready = true;
      return;
    }
    Promise.all(TYPES.map(function (t) {
      return idbGet(t).then(function (rec) {
        if (rec) return rec;
        // Migración: si hay un archivo de la versión anterior en localStorage,
        // se pasa a IndexedDB y se borra de localStorage para liberar espacio.
        var old = lsGet(t);
        if (!old) return null;
        return idbPut(t, old).then(function () { lsClear(t); return old; }, function () { return old; });
      });
    })).then(function (recs) {
      TYPES.forEach(function (t, i) {
        if (recs[i] && !cache[t]) { cache[t] = recs[i]; lastSeen[t] = recs[i].savedAt; }
      });
      ready = true;
      // Avisa a quien ya estaba escuchando y aún no había recibido el archivo
      TYPES.forEach(function (t) { if (cache[t]) fire(t); });
    }).catch(function (e) {
      console.warn('DKShared: IndexedDB no disponible, se usa localStorage', e);
      useIDB = false;
      TYPES.forEach(function (t) { var s = lsGet(t); if (s && !cache[t]) cache[t] = s; });
      ready = true;
      TYPES.forEach(fire);
    });
  }

  // ---------- API pública (misma que antes) ----------
  function saveSharedFile(type, fileMeta, arrayBuffer) {
    var rec = {
      name: (fileMeta && fileMeta.name) || ('archivo_' + type),
      savedAt: new Date().toISOString(),
      date: (fileMeta && fileMeta.date) || null,
      arrayBuffer: arrayBuffer
    };
    cache[type] = rec;          // disponible al instante en esta página
    lastSeen[type] = rec.savedAt;

    var p;
    if (useIDB) {
      p = idbPut(type, rec).then(function () { lsClear(type); return true; });
    } else {
      p = new Promise(function (resolve, reject) {
        try {
          localStorage.setItem(LS_PREFIX + type, bufToB64(arrayBuffer));
          localStorage.setItem(LS_PREFIX + type + LS_META, JSON.stringify({ name: rec.name, savedAt: rec.savedAt, date: rec.date }));
          resolve(true);
        } catch (e) { reject(e); }
      });
    }
    return p.then(function () {
      notifyOthers(type);
      emit('dkshared:saved', { type: type, name: rec.name });
      return true;
    }).catch(function (e) {
      console.warn('DKShared: no se pudo guardar el archivo compartido "' + type + '"', e);
      emit('dkshared:error', { type: type, name: rec.name, error: (e && e.message) || String(e) });
      return false;
    });
  }

  function getSharedFile(type) {
    return cache[type] || null;
  }

  function hasSharedFile(type) {
    return !!cache[type];
  }

  function clearSharedFile(type) {
    delete cache[type];
    lsClear(type);
    if (useIDB) idbDel(type);
  }

  // callback(s) se llama cuando otra página guarda un archivo nuevo de este
  // tipo, y también una vez al terminar la carga inicial si esta página aún
  // no lo había recibido con get().
  function onSharedChange(type, callback) {
    (listeners[type] = listeners[type] || []).push(callback);
  }

  window.DKShared = {
    save: saveSharedFile,
    get: getSharedFile,
    has: hasSharedFile,
    clear: clearSharedFile,
    onChange: onSharedChange,
    isReady: function () { return ready; }
  };

  init();
})(window);
