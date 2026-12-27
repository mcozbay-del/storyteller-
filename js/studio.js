// Stüdyo sesi: metin dışarıda (Kaggle + Chatterbox) seslendirilir, hazır ses dosyası içe alınır.
// Ses parçaları kv deposunda bayt olarak durur: `sa:KITAP|BOLUM|PARCA`, özet kayıt: `studio:KITAP|BOLUM`.
import { db } from './db.js';
import { openZip } from './zip.js';
import { buildModel, estimateSeconds, makeChunks } from './text.js';

// Dikkat: bu değerler değişirse eski ses dosyalarının parça numaraları tutmaz
const GRID = { maxChars: 250, crossParagraph: false, splitDialogue: false };
const metaKey = (id, ch) => `studio:${id}|${ch}`;
const audioKey = (id, ch, i) => `sa:${id}|${ch}|${i}`;

export const studioChunks = (sentences) => makeChunks(sentences, GRID);

function fingerprint(chunks) {
  let h = 0;
  for (const c of chunks) { const s = `${c.start}:${c.text}|`; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; }
  return `${chunks.length}-${h.toString(36)}`;
}

/** Bölümün stüdyo sesi varsa { chunks, have:Set }, yoksa null. Metin değiştiyse ses kullanılmaz. */
export async function loadStudio(id, ch, sentences) {
  const m = await db.get('kv', metaKey(id, ch)).catch(() => null);
  if (!m?.have?.length) return null;
  const chunks = studioChunks(sentences);
  return fingerprint(chunks) === m.print ? { chunks, have: new Set(m.have) } : null;
}

export async function studioBlob(id, ch, i) {
  const r = await db.get('kv', audioKey(id, ch, i));
  if (!r) throw new Error('This studio audio is missing. Make the studio voice again.');
  return new Blob([r.data], { type: r.type });
}

/** Bölümün ses parçaları ve metin parmak izi */
export function bookChunks(chapter, lang) {
  const chunks = studioChunks(buildModel(chapter, lang || 'en'));
  return { chunks, print: fingerprint(chunks) };
}
/** Bölümde sesi hazır parçalar: parça numarası → seslendirici */
export async function studioHave(id, ch, print) {
  const m = await db.get('kv', metaKey(id, ch)).catch(() => null);
  return new Map(m && m.print === print ? m.have.map((i) => [i, m.voices?.[i] || 'default']) : []);
}

/** Bölüm bölüm durum: { ch, title, total, have, seconds (toplam süre), ready (hazır süre) } */
export async function studioProgress(book, chapters) {
  const out = [];
  for (let c = 0; c < chapters.length; c++) {
    const { chunks, print } = bookChunks(chapters[c], book.lang);
    const got = await studioHave(book.id, c, print), r = { ch: c, title: chapters[c].title, total: 0, have: 0, seconds: 0, ready: 0 };
    chunks.forEach((x, i) => {
      if (x.scene || !/[\p{L}\p{N}]/u.test(x.text)) return;
      const s = estimateSeconds(x.text);
      r.total++; r.seconds += s;
      if (got.has(i)) { r.have++; r.ready += s; }
    });
    if (r.total) out.push(r);
  }
  return out;
}

/** Kaggle'dan gelen .zip dosyasını kaydeder. chaptersOf(bookId) → { book, chapters } (temizlenmiş metin) */
export async function importStudio(file, chaptersOf, onStatus = () => {}) {
  let zip, m;
  try { zip = await openZip(await file.arrayBuffer()); m = JSON.parse(await zip.readText('manifest.json')); } catch { m = null; }
  if (m?.format !== 'storyteller-audio') throw new Error('The audio file from Kaggle is damaged.');
  const src = await chaptersOf(m.book);
  if (!src) throw new Error(`The book “${m.title}” is not in this library.`);
  const chunks = studioChunks(buildModel(src.chapters[m.ch], src.book.lang || 'en'));
  if (fingerprint(chunks) !== m.print) throw new Error('The book text or language has changed since this audio was made. Start it again.');
  const old = await db.get('kv', metaKey(m.book, m.ch));
  const have = new Set(old?.print === m.print ? old.have : []);
  if (old && old.print !== m.print) await deleteStudio(m.book, m.ch); // metnin eski hâline ait sesler
  let n = 0;
  for (const p of m.parts) {
    const bytes = await zip.readBytes(p.file);
    if (!bytes?.length) continue;
    await db.put('kv', { data: bytes.slice().buffer, type: 'audio/mpeg' }, audioKey(m.book, m.ch, p.i));
    have.add(p.i);
    if (++n % 10 === 0) onStatus(`Adding audio ${n}/${m.parts.length}`);
  }
  if (!n) throw new Error('The file contains no audio.');
  // Parçanın hangi sesle okunduğu (varsayılan ses yazılmaz)
  const voices = old?.print === m.print ? { ...old.voices } : {};
  if (m.voice) for (const p of m.parts) { if (m.voice === 'default') delete voices[p.i]; else voices[p.i] = m.voice; }
  await db.put('kv', { print: m.print, have: [...have], voices }, metaKey(m.book, m.ch)); // en son: yarım kalan aktarım görünmez
  return { ch: m.ch, parts: n };
}

/** ch verilmezse kitabın bütün stüdyo sesleri silinir. */
export async function deleteStudio(id, ch) {
  const tail = ch === undefined ? '' : `${ch}`;
  if (tail) { await db.del('kv', metaKey(id, ch)); await db.delPrefix('kv', `sa:${id}|${ch}|`); }
  else { await db.delPrefix('kv', `studio:${id}|`); await db.delPrefix('kv', `sa:${id}|`); }
}
