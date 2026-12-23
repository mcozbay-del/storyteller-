// IndexedDB: kitaplar, kitap içerikleri, ses önbelleği, kelimeler ve ayarlar telefonda saklanır.
const DB_NAME = 'sesli-kitaplik';
const VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('content')) d.createObjectStore('content', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio');
        if (!d.objectStoreNames.contains('words')) d.createObjectStore('words', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    const r = fn(s);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const db = {
  get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
  put: (store, value, key) => run(store, 'readwrite', (s) => (key === undefined ? s.put(value) : s.put(value, key))),
  del: (store, key) => run(store, 'readwrite', (s) => s.delete(key)),
  all: (store) => run(store, 'readonly', (s) => s.getAll()),
  keys: (store, range) => run(store, 'readonly', (s) => s.getAllKeys(range)),
  delPrefix: (store, prefix) =>
    run(store, 'readwrite', (s) => s.delete(IDBKeyRange.bound(prefix, prefix + '\uffff'))),
  clear: (store) => run(store, 'readwrite', (s) => s.clear()),
};

export async function getSettings() {
  return (await db.get('kv', 'settings')) || {};
}
export async function saveSettings(s) {
  await db.put('kv', s, 'settings');
}

/* ---------- Kitap bilgileri (ad, yazar, dil, hız, kapak) ----------
 * Kitap kaydı kapak görselini de taşır; iOS bu büyük kaydı yeniden yazarken kaybedebiliyor.
 * Kullanıcının değiştirdiği alanlar bu yüzden ayrıca küçük kayıtlarda durur ve okurken kitabın üzerine uygulanır. */
const metaLocal = (id) => { try { return JSON.parse(localStorage.getItem('meta:' + id) || 'null'); } catch { return null; } };

/** Alanları kalıcı yazar; hiçbir yere yazılamazsa hata verir. */
export async function saveMeta(id, patch) {
  const now = Date.now();
  let ok = false;
  const local = { ...(metaLocal(id) || {}), ...patch, at: now };
  try { localStorage.setItem('meta:' + id, JSON.stringify(local)); ok = true; } catch {}
  try { await db.put('kv', { ...((await db.get('kv', 'meta:' + id)) || {}), ...patch, at: now }, 'meta:' + id); ok = true; } catch (e) { console.warn(e); }
  if (!ok) throw new Error('Could not save. The phone storage may be full.');
}

/* Kapaklar data URL olarak gösterilir: iOS, uygulama arka planda kalınca blob: adreslerini geçersiz kılıyor ("?" simgesi). */
const covers = new Map(); // kitap -> { tag, src }
export const coverSrc = (id) => covers.get(id)?.src || '';
/** Resim türü dosyanın kendisinden okunur; EPUB'da yazan tür yanlış olabiliyor. */
function imageType(u, fallback) {
  if (u[0] === 0xff && u[1] === 0xd8) return 'image/jpeg';
  if (u[0] === 0x89 && u[1] === 0x50) return 'image/png';
  if (u[0] === 0x47 && u[1] === 0x49) return 'image/gif';
  if (u[0] === 0x52 && u[1] === 0x49 && u[8] === 0x57) return 'image/webp';
  return fallback || 'image/jpeg';
}
/** Baytlardan kapak: belleğe alınmış Blob döner, gösterilecek adresi hazırlar. */
function holdCover(id, data, type) {
  const u = new Uint8Array(data);
  if (!u.length) throw new Error('empty cover');
  const mime = imageType(u, type), tag = `${u.length}-${u[u.length >> 1]}-${u[u.length >> 2]}-${u[u.length - 3]}`;
  if (covers.get(id)?.tag !== tag) {
    let s = '';
    for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768));
    covers.set(id, { tag, src: `data:${mime};base64,${btoa(s)}` });
  }
  return new Blob([data], { type: mime });
}

export async function applyMeta(book) {
  if (!book) return book;
  const [kv, cover] = await Promise.all([db.get('kv', 'meta:' + book.id), db.get('kv', 'cover:' + book.id)].map((p) => p.catch(() => null)));
  const [a, b] = [kv, metaLocal(book.id)].sort((x, y) => (x?.at || 0) - (y?.at || 0)); // yeni olan üstte
  const { at, ...meta } = { ...a, ...b };
  Object.assign(book, meta);
  let held = null;
  if (cover) { try { held = holdCover(book.id, cover.data, cover.type); } catch {} }
  if (held) book.cover = held;
  else if (book.cover) {
    // iOS, kitap kaydı yeniden yazılınca eski kapak dosyasını siliyor; baytları belleğe al ve ayrı sakla
    try {
      const data = await book.cover.arrayBuffer(), type = book.cover.type;
      book.cover = holdCover(book.id, data, type);
      db.put('kv', { data, type }, 'cover:' + book.id).catch(() => {});
    } catch { book.cover = null; }
  }
  return book;
}

/** Kapak düz bayt olarak saklanır (iOS'ta Blob kayıtları sorun çıkarabiliyor). */
export async function saveCover(id, blob) {
  const data = await blob.arrayBuffer();
  holdCover(id, data, blob.type);
  await db.put('kv', { data, type: blob.type }, 'cover:' + id);
}

export async function deleteMeta(id) {
  covers.delete(id);
  try { localStorage.removeItem('meta:' + id); } catch {}
  await db.del('kv', 'meta:' + id); await db.del('kv', 'cover:' + id);
}
