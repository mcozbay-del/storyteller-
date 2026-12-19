// Kelime modu: dokunulan kelimenin çevirisi ve kelime defteri.
import { db } from './db.js';

const cache = new Map();

/** Ücretsiz MyMemory çeviri servisi (anahtarsız, günlük sınırlı). */
export async function translate(text, from, to) {
  const key = `${from}|${to}|${text}`;
  if (cache.has(key)) return cache.get(key);
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${from}|${to}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Could not reach the translation service');
  const j = await res.json();
  const main = (j.responseData?.translatedText || '').trim();
  const alts = [];
  for (const m of j.matches || []) {
    const t = (m.translation || '').trim();
    if (t && t.toLowerCase() !== main.toLowerCase() && !alts.some((a) => a.toLowerCase() === t.toLowerCase()) && t.length < 60) alts.push(t);
    if (alts.length >= 3) break;
  }
  const out = { main: /MYMEMORY WARNING/i.test(main) ? '' : main, alts };
  cache.set(key, out);
  return out;
}

export function externalLinks(word, from, to) {
  const w = encodeURIComponent(word);
  const links = [{ name: 'Google Translate', url: `https://translate.google.com/?sl=${from}&tl=${to}&text=${w}` }];
  if (from === 'nl') {
    links.push({ name: 'Van Dale', url: `https://www.vandale.nl/gratis-woordenboek/nederlands/betekenis/${w}` });
    links.push({ name: 'Woorden.org', url: `https://www.woorden.org/woord/${w}` });
  }
  links.push({ name: 'Wiktionary', url: `https://${from}.wiktionary.org/wiki/${w}` });
  return links;
}

export function wordId(lang, word) { return `${lang}:${word.toLowerCase()}`; }

export async function saveWord(entry) {
  const id = wordId(entry.lang, entry.word);
  const old = await db.get('words', id);
  await db.put('words', { ...old, ...entry, id, added: old?.added || Date.now(), count: (old?.count || 0) + 1 });
}

export async function allWords() {
  return (await db.all('words')).sort((a, b) => b.added - a.added);
}

export function wordsToCsv(words) {
  const esc = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
  const rows = [['word', 'translation', 'language', 'sentence', 'book', 'date']];
  for (const w of words) rows.push([w.word, w.translation, w.lang, w.sentence, w.bookTitle, new Date(w.added).toLocaleDateString()]);
  return '\ufeff' + rows.map((r) => r.map(esc).join(';')).join('\n');
}
