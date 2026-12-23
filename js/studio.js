// Stüdyo sesi: metin dışarıda (Kaggle + Chatterbox) seslendirilir, hazır ses dosyası içe alınır.
// Ses parçaları kv deposunda bayt olarak durur: `sa:KITAP|BOLUM|PARCA`, özet kayıt: `studio:KITAP|BOLUM`.
import { db } from './db.js';
import { openZip } from './zip.js';
import { buildModel, makeChunks, estimateSeconds } from './text.js';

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
  if (!r) throw new Error('This studio audio is missing. Add the audio file again.');
  return new Blob([r.data], { type: r.type });
}

/** Kaggle'a yüklenecek iş dosyası. minutes: şu anki yerden bu kadar dakika; 0 = bölümün tamamı. */
export function makeJob(player, minutes) {
  const chunks = studioChunks(player.sentences);
  let from = 0, to = chunks.length;
  if (minutes) {
    const cur = player.currentSentence();
    from = Math.max(0, chunks.findIndex((c) => cur < c.end));
    let sec = 0;
    for (to = from; to < chunks.length && sec < minutes * 60; to++) sec += estimateSeconds(chunks[to].text);
  }
  const parts = chunks.map((c, i) => ({ i, text: c.text, pause: c.pauseAfter || 0, scene: c.scene })).slice(from, to).filter((c) => !c.scene && c.text.trim());
  const seconds = parts.reduce((a, c) => a + estimateSeconds(c.text), 0);
  return {
    seconds,
    job: { format: 'storyteller-job', v: 1, book: player.book.id, title: player.book.title, lang: player.book.lang || 'en', ch: player.ch,
      chapter: player.content.chapters[player.ch].title, print: fingerprint(chunks), parts: parts.map(({ i, text, pause }) => ({ i, text, pause })) },
  };
}

/** Kaggle'dan gelen .zip dosyasını kaydeder. chaptersOf(bookId) → { book, chapters } (temizlenmiş metin) */
export async function importStudio(file, chaptersOf, onStatus = () => {}) {
  let zip, m;
  try { zip = await openZip(await file.arrayBuffer()); m = JSON.parse(await zip.readText('manifest.json')); } catch { m = null; }
  if (m?.format !== 'storyteller-audio') throw new Error('This is not a Storyteller audio file. Choose the .zip made by the Kaggle notebook.');
  const src = await chaptersOf(m.book);
  if (!src) throw new Error(`The book “${m.title}” is not in this library.`);
  const chunks = studioChunks(buildModel(src.chapters[m.ch], src.book.lang || 'en'));
  if (fingerprint(chunks) !== m.print) throw new Error('The book text or language has changed since this audio was made. Save the text file again.');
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
  await db.put('kv', { print: m.print, have: [...have] }, metaKey(m.book, m.ch)); // en son: yarım kalan aktarım görünmez
  return { book: src.book, ch: m.ch, chapter: m.chapter, first: Math.min(...m.parts.map((p) => p.i)), sentence: chunks[Math.min(...m.parts.map((p) => p.i))].start, seconds: m.seconds };
}

/** ch verilmezse kitabın bütün stüdyo sesleri silinir. */
export async function deleteStudio(id, ch) {
  const tail = ch === undefined ? '' : `${ch}`;
  if (tail) { await db.del('kv', metaKey(id, ch)); await db.delPrefix('kv', `sa:${id}|${ch}|`); }
  else { await db.delPrefix('kv', `studio:${id}|`); await db.delPrefix('kv', `sa:${id}|`); }
}
