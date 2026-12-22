// Ücretsiz kitap bulucu: telifsiz Project Gutenberg kitapları, Internet Archive üzerinden.
// EPUB dosyaları tarayıcıya kapalı (CORS yok); aynı kitabın HTML/TXT sürümü açık, o yüzden içe aktarma onlardan yapılır.
import { importGutenberg } from './importers.js';
import { searchTr, downloadTr } from './vikikaynak.js';
import { LANGS } from './text.js';

const IA = 'https://archive.org';
const IA_LANG = {
  nl: 'dut OR nld OR Dutch', en: 'eng OR English', de: 'ger OR deu OR German', fr: 'fre OR fra OR French',
  es: 'spa OR Spanish', it: 'ita OR Italian', pt: 'por OR Portuguese', ru: 'rus OR Russian',
};
const PAGE = 24;

/** "Doyle, Arthur Conan, Sir, 1859-1930" → "Arthur Conan Doyle" */
export function cleanAuthor(c) {
  const parts = String([c].flat().find((x) => x && !/\[|\((translator|editor|illustrator)/i.test(x)) || [c].flat()[0] || '')
    .replace(/\[.*?\]|\(.*?\)/g, '').split(',').map((s) => s.trim())
    .filter((s) => s && !/\d{3,4}|^(sir|mrs?\.?|lady|lord|baron|graf|von)$/i.test(s));
  return parts.length > 1 ? `${parts[1]} ${parts[0]}` : parts[0] || '';
}

async function getJson(url) {
  let res;
  try { res = await fetch(url); } catch { throw new Error("Can't reach the free book catalogue. Check your internet connection."); }
  if (!res.ok) throw new Error(`The free book catalogue is not available right now (${res.status}).`);
  return res.json();
}

export async function searchFree(query, lang, page = 1, onStatus) {
  if (lang === 'tr') return searchTr(query, page, onStatus);
  const words = query.normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu) || [];
  const q = ['collection:gutenberg', 'mediatype:texts', `language:(${IA_LANG[lang]})`,
    ...words.map((w) => `(title:"${w}" OR creator:"${w}")`)].join(' AND ');
  const p = new URLSearchParams({ q, rows: PAGE, page, output: 'json' });
  for (const f of ['identifier', 'title', 'creator']) p.append('fl[]', f);
  p.append('sort[]', 'downloads desc');
  const { response } = await getJson(`${IA}/advancedsearch.php?${p}`);
  return {
    total: response.numFound, more: response.numFound > page * PAGE,
    books: response.docs.map((d) => ({ id: d.identifier, title: String([d.title].flat()[0]), author: cleanAuthor(d.creator),
      cover: `${IA}/services/img/${encodeURIComponent(d.identifier)}`, url: `${IA}/details/${encodeURIComponent(d.identifier)}` })),
  };
}

/** Kitabı indirir ve içe aktarma sonucuna çevirir. */
export async function downloadFree(b, lang, onStatus) {
  if (lang === 'tr') return downloadTr(b, onStatus);
  onStatus('Looking up files…');
  const meta = await getJson(`${IA}/metadata/${encodeURIComponent(b.id)}`);
  const names = (meta.files || []).map((f) => f.name);
  const base = `${IA}/download/${encodeURIComponent(b.id)}/`;
  const tries = [];
  const zip = names.find((n) => /^\d+-h\.zip$/.test(n));
  if (zip) { const s = zip.replace('.zip', ''); tries.push(['html', `${base}${zip}/${encodeURIComponent(`${s}/${s}.htm`)}`]); }
  for (const re of [/^\d+-0\.txt$/, /^pg\d+\.txt$/, /^\d+-8\.txt$/, /^\d+\.txt$/]) {
    const n = names.find((x) => re.test(x));
    if (n) tries.push(['txt', base + encodeURIComponent(n)]);
  }
  for (const [kind, url] of tries) {
    onStatus('Downloading…');
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      return await importGutenberg(await res.arrayBuffer(), kind, { title: b.title, author: b.author, lang });
    } catch (e) { console.warn(url, e); }
  }
  throw new Error('This book can’t be added directly. Use “Download file”, then add it with +.');
}

export function initDiscover({ h, toast, state, saveBook, openBook }) {
  const $ = (id) => document.getElementById(id);
  let seq = 0;
  const cur = { q: '', lang: null, page: 1 };

  const link = (name, url, note) => h('a', { class: 'dlink', href: url, target: '_blank', rel: 'noopener' }, h('b', {}, name + ' ↗'), h('small', {}, note));
  function moreSites(lang) {
    const L = [];
    if (lang === 'nl') L.push(link('DBNL', 'https://www.dbnl.org/', 'Dutch literature; many titles as EPUB'));
    if (lang === 'tr') L.push(link('Vikikaynak', 'https://tr.wikisource.org/', 'Browse all Turkish texts on the site'));
    if (lang === 'en') L.push(link('Standard Ebooks', 'https://standardebooks.org/ebooks', 'Beautifully edited English classics; choose “Compatible epub”'));
    L.push(link('Project Gutenberg', 'https://www.gutenberg.org/', 'The full, newest catalogue; choose EPUB'));
    return h('div', { class: 'dmore' }, h('h3', {}, 'More free books'),
      h('p', { class: 'muted' }, 'These open in the browser. Download the EPUB, come back here and add it with +.'), L);
  }

  function row(b) {
    const have = () => state.books.find((x) => x.sourceId === b.id);
    const status = h('small', { class: 'muted' });
    const btn = h('button', { class: 'chip' }, have() ? 'Open' : '＋ Add');
    btn.onclick = async () => {
      const old = have();
      if (old) { openBook(old.id); return; }
      btn.disabled = true;
      try {
        const res = await downloadFree(b, cur.lang, (m) => (status.textContent = m));
        await saveBook(res, { sourceId: b.id });
        status.textContent = `✓ Added (${res.chapters.length} chapters)`;
        btn.textContent = 'Open';
      } catch (e) { status.textContent = ''; toast('⚠︎ ' + e.message, 6000); }
      btn.disabled = false;
    };
    return h('div', { class: 'drow' },
      b.cover ? h('img', { src: b.cover, alt: '', loading: 'lazy' }) : h('span', { class: 'dicon' }, b.category ? '📚' : '📄'),
      h('div', { class: 'dtext' }, h('b', {}, b.title), h('span', { class: 'muted' }, b.author),
        h('a', { href: b.url, target: '_blank', rel: 'noopener' }, b.cover ? 'Download file ↗' : 'View on Vikikaynak ↗'), status),
      btn);
  }

  async function run(reset = true) {
    const mine = ++seq;
    const list = $('d-list'), info = $('d-info'), more = $('d-more');
    if (reset) { cur.page = 1; list.replaceChildren(); $('d-sites').replaceChildren(moreSites(cur.lang)); }
    more.hidden = true;
    if (cur.lang !== 'tr' && !IA_LANG[cur.lang]) { info.textContent = `The built-in catalogue has no ${LANGS[cur.lang]} books. Try the sites below.`; return; }
    info.textContent = 'Searching…';
    try {
      const r = await searchFree(cur.q, cur.lang, cur.page, (m) => { if (mine === seq) info.textContent = m; });
      if (mine !== seq) return; // daha yeni bir arama var
      list.append(...r.books.map(row));
      info.textContent = r.total ? `${r.total} free books` : r.books.length || cur.page > 1 ? 'Free Turkish texts from Vikikaynak. 📚 adds a whole collection as one book.' : 'Nothing found. Try fewer words or another language.';
      more.hidden = !r.more;
    } catch (e) { if (mine === seq) info.textContent = '⚠︎ ' + e.message; }
  }

  function render() {
    if (cur.lang) return; // geri dönünce sonuçlar kalsın
    cur.lang = 'nl';
    const sel = $('d-lang');
    sel.replaceChildren(...Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === cur.lang }, v)));
    sel.onchange = () => { cur.lang = sel.value; run(); };
    let t;
    $('d-q').oninput = (e) => { clearTimeout(t); t = setTimeout(() => { cur.q = e.target.value; run(); }, 500); };
    $('d-more').onclick = () => { cur.page++; run(false); };
    run();
  }
  return { render };
}
