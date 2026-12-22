// Türkçe telifsiz eserler: Vikikaynak (tr.wikisource.org). API tarayıcıya açıktır (origin=*), istek sınırı düşüktür.
import { importWikisource } from './importers.js';

const SITE = 'https://tr.wikisource.org';
const COLLECTION = /(hik[aâ]yeleri|öyküleri|masalları|şiirleri|romanları|fabelleri|fıkraları)$/i;
const SKIP = /^(Anlam ayrımı|Telif bilgisi bulunmayan)/i; // yönlendirme sayfaları ve telifi belirsiz metinler
const BATCH = 30;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cats = (p) => (p.categories || []).map((c) => c.title.replace(/^[^:]+:/, ''));

async function api(params, onStatus = () => {}) {
  const body = new URLSearchParams({ format: 'json', formatversion: '2', ...params });
  for (let attempt = 0; ; attempt++) {
    let res;
    try { res = await fetch(`${SITE}/w/api.php?origin=*`, { method: 'POST', body }); }
    catch { throw new Error("Can't reach Vikikaynak. Check your internet connection."); }
    if (res.status === 429 && attempt === 0) {
      const wait = Math.min(60, Number(res.headers.get('Retry-After')) || 30);
      onStatus(`Vikikaynak is busy, trying again in ${wait} s…`);
      await sleep(wait * 1000);
      continue;
    }
    if (!res.ok) throw new Error(res.status === 429 ? 'Vikikaynak is busy. Try again in a minute.' : `Vikikaynak is not available right now (${res.status}).`);
    const j = await res.json();
    if (j.error) throw new Error('Vikikaynak: ' + (j.error.info || j.error.code));
    return j;
  }
}

export async function searchTr(query, page = 1, onStatus) {
  const size = 50;
  const j = await api({
    action: 'query', generator: 'search', gsrnamespace: '0', gsrlimit: String(size), gsroffset: String((page - 1) * size),
    gsrsearch: query.trim() || 'hikâye', prop: 'categories', cllimit: '500',
  }, onStatus);
  const pages = (j.query?.pages || []).sort((a, b) => a.index - b.index);
  const books = new Map(), sets = new Map();
  for (const p of pages) {
    const cs = cats(p);
    if (cs.some((c) => SKIP.test(c))) continue;
    for (const c of cs) if (COLLECTION.test(c)) sets.set(c, (sets.get(c) || 0) + 1);
    const title = p.title.split('/')[0]; // alt sayfa = bölüm; kitabın kendisini göster
    if (!books.has(title)) books.set(title, { id: 'trws:' + title, title, author: 'Vikikaynak', page: title, url: `${SITE}/wiki/${encodeURIComponent(title)}` });
  }
  const collections = [...sets].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([c]) => ({
    id: 'trws-cat:' + c, title: c, author: 'All in one book', category: c, url: `${SITE}/wiki/Kategori:${encodeURIComponent(c)}`,
  }));
  return { books: [...(page === 1 ? collections : []), ...books.values()], more: !!j.continue?.gsroffset };
}

export async function downloadTr(b, onStatus) {
  onStatus('Looking up chapters…');
  let titles;
  if (b.category) {
    const j = await api({ action: 'query', generator: 'categorymembers', gcmtitle: 'Kategori:' + b.category, gcmnamespace: '0', gcmlimit: '200', prop: 'categories', cllimit: '500' }, onStatus);
    titles = (j.query?.pages || []).filter((p) => !cats(p).some((c) => SKIP.test(c))).map((p) => p.title);
  } else {
    const j = await api({ action: 'query', list: 'allpages', apnamespace: '0', apprefix: b.page + '/', aplimit: '500', apfilterredir: 'nonredirects' }, onStatus);
    titles = [b.page, ...j.query.allpages.map((p) => p.title)];
  }
  titles.sort((x, y) => (x === b.page ? -1 : y === b.page ? 1 : x.localeCompare(y, 'tr', { numeric: true })));
  const htmls = [];
  for (let i = 0; i < titles.length; i += BATCH) {
    onStatus(titles.length > BATCH ? `Downloading ${Math.min(i + BATCH, titles.length)}/${titles.length}` : 'Downloading…');
    const text = titles.slice(i, i + BATCH).map((t) => `<div class="st-ch" title="${t.replace(/"/g, '&quot;')}">\n{{:${t}}}\n</div>`).join('\n');
    const j = await api({ action: 'parse', prop: 'text', contentmodel: 'wikitext', disablelimitreport: '1', disableeditsection: '1', title: b.page || 'Ana Sayfa', text }, onStatus);
    htmls.push(j.parse.text);
  }
  return importWikisource(htmls, { title: b.title, lang: 'tr', root: b.page });
}
