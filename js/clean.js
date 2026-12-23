// Taranmış/PDF'ten çevrilmiş kitaplarda metnin içinde kalan sayfa numaralarını ve sayfa üstbilgilerini ayıklar.
// Kayıtlı içerik değişmez: temizlik kitap açılırken bellekte yapılır, konumlar `mapSentence` ile çevrilir.
import { buildModel } from './text.js';

const ENDS = /[.!?…:;"'”’»)\]*]\s*$/;        // cümle/paragraf gerçekten bitmiş
const HYPHEN = /\p{L}[-\u00AD\u2010]\s*$/u;    // satır sonunda bölünmüş kelime
const LOWER = /^\s*\p{Ll}/u;

/** "14", "- 14 -", "Semerkant 14", "14 Semerkant" → { n, key } */
function pageMark(p) {
  if (p.length > 70) return null;
  const t = p.trim();
  let m = t.match(/^[-–—[(|\s]*(\d{1,4})[-–—\])|\s]*$/);
  if (m) return { n: +m[1], key: '' };
  m = t.match(/^(\d{1,4})[\s|·–—-]+(\D{2,})$/);
  if (m) return { n: +m[1], key: m[2].trim().toLowerCase() };
  m = t.match(/^(\D{2,}?)[\s|·–—-]+(\d{1,4})$/);
  if (m) return { n: +m[2], key: m[1].trim().toLowerCase() };
  return null;
}

/** En uzun artan alt dizi: sayfa numaraları kitap boyunca artar, metindeki rastgele sayılar artmaz. */
function increasing(list) {
  const tails = [], prev = new Array(list.length).fill(-1);
  list.forEach((x, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[tails[mid]].n < x.n) lo = mid + 1; else hi = mid; }
    if (lo) prev[i] = tails[lo - 1];
    tails[lo] = i;
  });
  const out = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) out.unshift(list[i]);
  return out;
}

/** { chapters, changed, map: ch -> (eski paragraf -> yeni paragraf) } */
export function cleanPages(chapters) {
  const groups = new Map();
  let pos = 0;
  chapters.forEach((c, ch) => c.paragraphs.forEach((p, i) => {
    const m = pageMark(p);
    if (m) {
      const before = c.paragraphs[i - 1], after = c.paragraphs[i + 1];
      const cut = !!before && !!after && (HYPHEN.test(before) || (!ENDS.test(before) && LOWER.test(after)));
      if (!groups.has(m.key)) groups.set(m.key, []);
      groups.get(m.key).push({ ch, i, n: m.n, pos, cut });
    }
    pos += p.length;
  }));
  const drop = new Set();
  for (const list of groups.values()) {
    const seq = increasing(list);
    if (seq.length < 8) continue;
    // Bölüm numaralarından ayır: sayfalar kısa aralıklıdır ve sık sık cümleyi ortadan böler
    const gaps = seq.slice(1).map((x, k) => (x.pos - seq[k].pos) / (x.n - seq[k].n)).sort((a, b) => a - b);
    if (gaps[gaps.length >> 1] > 5000 || seq.filter((x) => x.cut).length < seq.length * 0.15) continue;
    for (const x of seq) drop.add(`${x.ch}:${x.i}`);
  }
  if (!drop.size) return { chapters, changed: false, map: null };

  // Sayfa numarasına komşu, sürekli tekrarlanan kısa satırlar (kitap/yazar adı) üstbilgidir
  const near = new Map();
  for (const k of drop) {
    const [ch, i] = k.split(':').map(Number);
    for (const j of [i - 1, i + 1]) {
      const t = chapters[ch].paragraphs[j]?.trim();
      if (t && t.length < 60 && !/[.!?…]$/.test(t) && !/^[*\s·•]+$/.test(t)) near.set(t, [...(near.get(t) || []), `${ch}:${j}`]);
    }
  }
  for (const ks of near.values()) if (ks.length >= 5) ks.forEach((k) => drop.add(k));

  const map = [];
  const out = chapters.map((c, ch) => {
    const paras = [], idx = [];
    let gap = false;
    c.paragraphs.forEach((p, i) => {
      if (drop.has(`${ch}:${i}`)) { gap = true; idx.push(Math.max(0, paras.length - 1)); return; }
      const last = paras.length - 1;
      if (gap && last >= 0 && LOWER.test(p) && HYPHEN.test(paras[last])) paras[last] = paras[last].replace(/[-\u00AD\u2010]\s*$/, '') + p.trimStart();
      else if (gap && last >= 0 && LOWER.test(p) && !ENDS.test(paras[last])) paras[last] = paras[last].trimEnd() + ' ' + p.trimStart();
      else paras.push(p);
      idx.push(paras.length - 1);
      gap = false;
    });
    if (!paras.length) { map.push(null); return c; } // boş bölüm bırakma
    map.push(idx);
    return { ...c, paragraphs: paras };
  });
  return { chapters: out, changed: true, map };
}

const BULLET = /^[•·*]\s*(?=[—–-])/;
const OPENS = /^\s*["“«„]/;
/** Paragrafta açılıp kapanmamış tırnak var mı? */
const openQuote = (p) => (p.match(/"/g)?.length || 0) % 2 === 1 || (p.match(/[“«]/g)?.length || 0) > (p.match(/[”»]/g)?.length || 0);
const closesQuote = (p) => { const m = p.match(/["“”«»]/); return !!m && (m[0] === '"' ? p.split('"').length % 2 === 0 : /[”»]/.test(m[0])); };

/** Satır/sayfa sonu yüzünden cümle veya alıntı ortasında bölünmüş paragrafları birleştirir. */
export function joinBroken(chapters) {
  let changed = false;
  const map = [];
  const out = chapters.map((c, ch) => {
    const paras = [], idx = [];
    c.paragraphs.forEach((raw, i) => {
      const p = raw.replace(BULLET, '');
      if (p !== raw) changed = true;
      const k = paras.length - 1, last = paras[k];
      let joined = null;
      if (last && p.trim() && !/^[*\s·•]+$/.test(last)) {
        if (LOWER.test(p) && HYPHEN.test(last)) joined = last.replace(/[-\u00AD\u2010]\s*$/, '') + p.trimStart();
        else if (LOWER.test(p) && !ENDS.test(last)) joined = last.trimEnd() + ' ' + p.trimStart();
        // Alıntı ortasında bölünme; her paragrafı yeniden tırnakla açan uzun alıntılara dokunma
        else if (openQuote(last) && !OPENS.test(p) && closesQuote(p) && last.length + p.length < 1500) joined = last.trimEnd() + ' ' + p.trimStart();
      }
      if (joined) { paras[k] = joined; changed = true; } else paras.push(p);
      idx.push(paras.length - 1);
    });
    map.push(idx);
    return { ...c, paragraphs: paras };
  });
  return changed ? { chapters: out, changed, map } : { chapters, changed, map: null };
}

/** Bütün temizlik. Konum sürümleri (cv): yok = ham metin, 1 = sayfa numaraları ayıklanmış, 2 = paragraflar da birleşmiş. */
export function cleanBook(raw) {
  const pages = cleanPages(raw), joined = joinBroken(pages.chapters);
  return {
    chapters: joined.chapters, pagesChanged: pages.changed, joinChanged: joined.changed,
    toCurrent(ch, sent, cv = 0, lang = 'en') {
      if (!cv) sent = mapSentence(raw, pages, ch, sent, lang);
      return cv < 2 ? mapSentence(pages.chapters, joined, ch, sent, lang) : sent;
    },
  };
}

/** Temizlikten önceki cümle numarasını yenisine çevirir. */
export function mapSentence(raw, cleaned, ch, sent, lang) {
  const idx = cleaned.map?.[ch];
  if (!idx || !sent) return sent;
  const old = buildModel(raw[ch], lang);
  const s = old[Math.min(sent, old.length - 1)];
  if (!s) return 0;
  const model = buildModel(cleaned.chapters[ch], lang);
  const inPar = model.map((x, i) => i).filter((i) => model[i].p === idx[s.p]);
  const same = inPar.find((i) => model[i].t === s.t) ?? inPar.find((i) => s.t && model[i].t.includes(s.t.replace(BULLET, '').replace(/[-\u00AD\u2010]$/, '')));
  return same ?? inPar[0] ?? 0;
}
