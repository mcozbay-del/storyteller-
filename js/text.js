// Metin modeli: cümlelere ayırma, diyalog tespiti, dil tahmini ve seslendirme parçaları.

export const LANGS = {
  tr: 'Türkçe', nl: 'Nederlands', en: 'English', de: 'Deutsch', fr: 'Français',
  es: 'Español', it: 'Italiano', pt: 'Português', ru: 'Русский', ar: 'العربية',
};

const STOP = {
  tr: ['ve', 'bir', 'bu', 'da', 'de', 'için', 'ile', 'çok', 'ama', 'gibi', 'daha', 'ne', 'o', 'ben', 'sen', 'değil', 'olan', 'kadar'],
  nl: ['de', 'het', 'een', 'en', 'van', 'ik', 'je', 'dat', 'niet', 'is', 'op', 'met', 'zijn', 'maar', 'hij', 'ze', 'er', 'wat'],
  en: ['the', 'and', 'of', 'to', 'a', 'in', 'is', 'that', 'it', 'was', 'he', 'for', 'with', 'his', 'she', 'you', 'not', 'had'],
  de: ['der', 'die', 'und', 'in', 'den', 'von', 'zu', 'das', 'mit', 'sich', 'des', 'auf', 'ist', 'nicht', 'ein', 'eine', 'ich', 'er'],
  fr: ['le', 'la', 'les', 'de', 'des', 'et', 'un', 'une', 'est', 'que', 'il', 'elle', 'pas', 'dans', 'pour', 'je', 'vous', 'qui'],
  es: ['el', 'la', 'de', 'que', 'y', 'en', 'los', 'se', 'del', 'las', 'un', 'por', 'con', 'no', 'una', 'su', 'para', 'es'],
  it: ['il', 'di', 'che', 'e', 'la', 'un', 'non', 'per', 'una', 'del', 'le', 'si', 'è', 'con', 'lo', 'ma', 'mi', 'gli'],
  pt: ['o', 'de', 'que', 'e', 'do', 'da', 'em', 'um', 'para', 'não', 'uma', 'os', 'no', 'se', 'na', 'por', 'mais', 'as'],
};

export function detectLang(text) {
  const sample = text.slice(0, 20000);
  if (/[а-яё]/i.test(sample) && (sample.match(/[а-яё]/gi) || []).length > 200) return 'ru';
  if ((sample.match(/[\u0600-\u06FF]/g) || []).length > 200) return 'ar';
  const words = sample.toLowerCase().match(/[\p{L}']+/gu) || [];
  const freq = new Map();
  for (const w of words) freq.set(w, (freq.get(w) || 0) + 1);
  let best = 'en', bestScore = -1;
  for (const [lang, list] of Object.entries(STOP)) {
    let score = 0;
    for (const w of list) score += freq.get(w) || 0;
    if (lang === 'tr') score += (sample.match(/[ğışİĞŞ]/g) || []).length * 2;
    if (score > bestScore) { bestScore = score; best = lang; }
  }
  return best;
}

const SCENE_RE = /^\s*(?:[*#~•·◆◇✻❖§=_-]\s*){1,7}\s*$/;
const DASH_RE = /^\s*[—–―]|^\s*-\s/;
const PAIRS = { '“': '”', '„': '“', '«': '»', '»': '«', '‹': '›', '「': '」' };

function splitSentences(par, lang) {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    const seg = new Intl.Segmenter(lang || undefined, { granularity: 'sentence' });
    const out = [];
    for (const s of seg.segment(par)) if (s.segment.trim()) out.push({ text: s.segment, index: s.index });
    return out;
  }
  const out = [];
  const re = /[^.!?…]+(?:[.!?…]+["'”»’)]*\s*|$)/g;
  let m;
  while ((m = re.exec(par)) && m[0]) { if (m[0].trim()) out.push({ text: m[0], index: m.index }); }
  return out;
}

// Paragraftaki her karakterin tırnak içinde olup olmadığını işaretler
function quoteMask(par) {
  const mask = new Uint8Array(par.length);
  let inside = false, closer = null;
  for (let i = 0; i < par.length; i++) {
    const c = par[i];
    if (!inside) {
      if (PAIRS[c]) { inside = true; closer = PAIRS[c]; mask[i] = 1; continue; }
      if (c === '"') { inside = true; closer = '"'; mask[i] = 1; continue; }
    } else {
      mask[i] = 1;
      if (c === closer) { inside = false; closer = null; }
    }
  }
  return mask;
}

/** Bölümü cümle listesine çevirir. */
export function buildModel(chapter, lang) {
  const sentences = [];
  chapter.paragraphs.forEach((par, p) => {
    if (SCENE_RE.test(par)) {
      sentences.push({ t: '', p, scene: true, dlg: false, paraEnd: true });
      return;
    }
    const dashPar = DASH_RE.test(par);
    const mask = dashPar ? null : quoteMask(par);
    const parts = splitSentences(par, lang);
    parts.forEach((s, i) => {
      const t = s.text.trim();
      // Tireli diyalogda küçük harfle başlayan cümle anlatıcı etiketidir ("dedi kız.")
      let dlg = dashPar && !(i > 0 && /^\p{Ll}/u.test(t));
      if (!dashPar) {
        let inside = 0;
        for (let k = s.index; k < s.index + s.text.length; k++) inside += mask[k];
        dlg = inside / Math.max(1, s.text.length) > 0.5;
      }
      const tail = t.replace(/["'”»’)\]\s]+$/, '');
      sentences.push({
        t, p, dlg,
        excl: /!$/.test(tail),
        q: /\?$/.test(tail),
        paraEnd: i === parts.length - 1,
      });
    });
  });
  return sentences;
}

/**
 * Cümleleri seslendirme parçalarına böler.
 * opts.maxChars: parça başına en fazla karakter (1 = her cümle ayrı)
 * opts.crossParagraph: paragraf sınırını aşabilir mi
 * opts.splitDialogue: diyalog/anlatım değişince yeni parça
 */
export function makeChunks(sentences, opts) {
  const { maxChars = 1, crossParagraph = false, splitDialogue = true } = opts;
  const chunks = [];
  let cur = null;
  const flush = () => { if (cur) { chunks.push(cur); cur = null; } };
  sentences.forEach((s, i) => {
    if (s.scene) {
      flush();
      chunks.push({ start: i, end: i + 1, text: '', scene: true, pauseAfter: 1400 });
      return;
    }
    const newPar = cur && sentences[cur.end - 1].p !== s.p;
    const needNew =
      !cur ||
      (newPar && !crossParagraph) ||
      (splitDialogue && cur.dlg !== s.dlg) ||
      cur.text.length + s.t.length > maxChars;
    if (needNew) {
      flush();
      cur = { start: i, end: i + 1, text: speakable(s.t), dlg: s.dlg, excl: s.excl, q: s.q };
    } else {
      cur.text += (newPar ? '\n\n' : ' ') + speakable(s.t);
      cur.end = i + 1;
      cur.excl = cur.excl || s.excl;
    }
    if (cur) cur.pauseAfter = s.paraEnd ? 380 : 120;
  });
  flush();
  if (chunks.length) chunks[chunks.length - 1].pauseAfter = 900;
  return chunks;
}

// Seslendirmede okunmaması gereken işaretleri temizle
function speakable(t) {
  return t.replace(/^[—–―-]\s*/, '').replace(/([.!?…])\s[—–―]\s/g, '$1 ').replace(/\s[—–―]\s/g, ', ').replace(/[*_#]+/g, '');
}

export function chunkIndexForSentence(chunks, sentIdx) {
  for (let i = 0; i < chunks.length; i++) if (sentIdx < chunks[i].end) return i;
  return Math.max(0, chunks.length - 1);
}

/** Konuşma süresi tahmini (saniye) — henüz üretilmemiş parçalar için */
export function estimateSeconds(text) {
  return Math.max(0.6, text.length / 14);
}
