// Kitap içe aktarma: EPUB, PDF ve TXT. Sonuç: { meta, chapters:[{title, paragraphs}] , cover: Blob|null }
import { openZip } from './zip.js';
import { detectLang } from './text.js';

const PDFJS_VER = '4.10.38';
const PDFJS = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.min.mjs`;
const PDFJS_WORKER = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VER}/build/pdf.worker.min.mjs`;

export async function importFile(file, onStatus = () => {}) {
  const name = file.name.toLowerCase();
  const buf = await file.arrayBuffer();
  let res;
  if (name.endsWith('.epub')) res = await importEpub(buf, onStatus);
  else if (name.endsWith('.pdf')) res = await importPdf(buf, onStatus);
  else if (name.endsWith('.txt')) res = importTxt(new TextDecoder().decode(buf));
  else throw new Error('Supported formats: EPUB, PDF, TXT');
  res.chapters = res.chapters.filter((c) => c.paragraphs.join('').trim().length > 0);
  if (!res.chapters.length) throw new Error('No readable text found (it may be a scanned PDF).');
  if (!res.title) res.title = file.name.replace(/\.[^.]+$/, '');
  const allText = res.chapters.slice(0, 6).map((c) => c.paragraphs.join(' ')).join(' ');
  res.lang = normLang(res.lang) || detectLang(allText);
  res.ownCover = !!res.cover;
  if (!res.cover) res.cover = await placeholderCover(res.title, res.author);
  return res;
}

function normLang(l) {
  if (!l) return null;
  const m = String(l).trim().toLowerCase().match(/^[a-z]{2}/);
  return m ? m[0] : null;
}

/* ---------------- EPUB ---------------- */
function resolvePath(base, href) {
  const clean = href.split('#')[0];
  const parts = (base ? base.split('/').slice(0, -1) : []).concat(clean.split('/'));
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return out.join('/');
}

function parseXml(text, type = 'application/xml') {
  const doc = new DOMParser().parseFromString(text, type);
  if (doc.getElementsByTagName('parsererror').length && type !== 'text/html') {
    return new DOMParser().parseFromString(text, 'text/html');
  }
  return doc;
}

function byLocal(root, name) {
  return [...root.getElementsByTagName('*')].filter((e) => (e.localName || e.nodeName).toLowerCase() === name);
}

async function importEpub(buf, onStatus) {
  onStatus('Opening EPUB…');
  const zip = await openZip(buf);
  const container = await zip.readText('META-INF/container.xml');
  if (!container) throw new Error('container.xml missing in EPUB');
  const rootfile = byLocal(parseXml(container), 'rootfile')[0];
  const opfPath = rootfile.getAttribute('full-path');
  const opf = parseXml(await zip.readText(opfPath));

  const metaText = (n) => (byLocal(opf, n)[0]?.textContent || '').trim();
  const title = metaText('title');
  const author = metaText('creator');
  const lang = metaText('language');

  const manifest = new Map();
  for (const it of byLocal(opf, 'item')) {
    manifest.set(it.getAttribute('id'), {
      href: resolvePath(opfPath, it.getAttribute('href')),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || '',
    });
  }
  const spine = byLocal(opf, 'itemref')
    .filter((r) => r.getAttribute('linear') !== 'no')
    .map((r) => manifest.get(r.getAttribute('idref')))
    .filter(Boolean);

  // Kapak
  let coverItem = [...manifest.values()].find((m) => m.props.includes('cover-image'));
  if (!coverItem) {
    const metaCover = byLocal(opf, 'meta').find((m) => m.getAttribute('name') === 'cover');
    if (metaCover) coverItem = manifest.get(metaCover.getAttribute('content'));
  }
  if (!coverItem) {
    coverItem = [...manifest.entries()].find(
      ([id, m]) => m.type.startsWith('image/') && /cover/i.test(id + m.href),
    )?.[1];
  }
  let cover = null;
  if (coverItem && coverItem.type.startsWith('image/')) {
    const bytes = await zip.readBytes(coverItem.href);
    if (bytes) cover = new Blob([bytes], { type: coverItem.type });
  }

  // İçindekiler başlıkları
  const tocTitles = new Map();
  const nav = [...manifest.values()].find((m) => m.props.includes('nav'));
  if (nav) {
    const navDoc = parseXml(await zip.readText(nav.href), 'application/xhtml+xml');
    for (const a of byLocal(navDoc, 'a')) {
      const h = a.getAttribute('href');
      if (h) {
        const key = resolvePath(nav.href, h);
        if (!tocTitles.has(key)) tocTitles.set(key, a.textContent.trim());
      }
    }
  }
  const ncx = [...manifest.values()].find((m) => m.type === 'application/x-dtbncx+xml');
  if (ncx && !tocTitles.size) {
    const ncxDoc = parseXml(await zip.readText(ncx.href));
    for (const np of byLocal(ncxDoc, 'navpoint')) {
      const src = byLocal(np, 'content')[0]?.getAttribute('src');
      const label = byLocal(np, 'text')[0]?.textContent.trim();
      if (src && label) {
        const key = resolvePath(ncx.href, src);
        if (!tocTitles.has(key)) tocTitles.set(key, label);
      }
    }
  }

  const chapters = [];
  for (let i = 0; i < spine.length; i++) {
    const item = spine[i];
    if (!/html|xml/.test(item.type)) continue;
    onStatus(`Reading chapters ${i + 1}/${spine.length}`);
    const html = await zip.readText(item.href);
    if (!html) continue;
    let doc = new DOMParser().parseFromString(html, 'application/xhtml+xml');
    if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(html, 'text/html');
    const body = doc.body || byLocal(doc, 'body')[0] || doc.documentElement;
    const paragraphs = extractParagraphs(body);
    if (!paragraphs.length) continue;
    // Kapak/künye gibi görselli boş sayfaları kapak için yedek olarak kullan
    let ctitle = tocTitles.get(item.href);
    if (!ctitle) {
      const h = byLocal(body, 'h1')[0] || byLocal(body, 'h2')[0] || byLocal(body, 'h3')[0];
      ctitle = h ? h.textContent.trim() : '';
    }
    chapters.push({ title: ctitle || `Chapter ${chapters.length + 1}`, paragraphs });
  }
  // Çok kısa ardışık parçaları (başlık sayfası vb.) bir sonrakiyle birleştir
  const merged = [];
  for (const c of chapters) {
    const len = c.paragraphs.join(' ').length;
    const prev = merged[merged.length - 1];
    if (prev && prev._short) {
      prev.paragraphs.push(...c.paragraphs);
      prev._short = len < 150;
      if (/^Chapter \d+$/.test(prev.title) && !/^Chapter \d+$/.test(c.title)) prev.title = c.title;
      continue;
    }
    merged.push({ ...c, _short: len < 150 });
  }
  merged.forEach((c) => delete c._short);
  return { title, author, lang, cover, chapters: merged, format: 'epub' };
}

const BLOCK = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'section', 'article',
  'tr', 'pre', 'dd', 'dt', 'figcaption', 'header', 'footer', 'aside', 'table', 'ul', 'ol', 'body',
]);
const SKIP = new Set(['script', 'style', 'head', 'title', 'svg', 'math', 'rt', 'rp']);

function extractParagraphs(root) {
  const out = [];
  let buf = '';
  const flush = () => {
    const t = buf.replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
    buf = '';
  };
  const walk = (node) => {
    for (const ch of node.childNodes) {
      if (ch.nodeType === 3) { buf += ch.nodeValue; continue; }
      if (ch.nodeType !== 1) continue;
      const tag = (ch.localName || ch.nodeName).toLowerCase();
      if (SKIP.has(tag)) continue;
      if (tag === 'br') { buf += ' '; continue; }
      if (tag === 'hr') { flush(); out.push('* * *'); continue; }
      if (tag === 'sup' && /^\s*\d+\s*$/.test(ch.textContent)) continue; // dipnot numaraları
      if (BLOCK.has(tag)) { flush(); walk(ch); flush(); }
      else walk(ch);
    }
  };
  walk(root);
  flush();
  return out;
}

/* ---------------- PDF ---------------- */
let pdfjsPromise;
async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS).then((m) => {
      m.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      return m;
    });
  }
  return pdfjsPromise;
}

async function importPdf(buf, onStatus) {
  onStatus('Loading PDF reader…');
  const pdfjs = await loadPdfjs();
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
  let title = '', author = '', lang = '';
  try {
    const md = await pdf.getMetadata();
    title = (md.info?.Title || '').trim();
    author = (md.info?.Author || '').trim();
    lang = md.info?.Language || '';
  } catch {}

  // Kapak: ilk sayfanın görüntüsü
  let cover = null;
  try {
    const page = await pdf.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 480 / vp1.width });
    const canvas = document.createElement('canvas');
    canvas.width = vp.width; canvas.height = vp.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    cover = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
  } catch {}

  // Sayfa metinleri → satırlar
  const pages = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    if (i % 5 === 1) onStatus(`Reading pages ${i}/${pdf.numPages}`);
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    pages.push(itemsToLines(tc.items));
  }

  // Bölüm başlangıçları: önce PDF ana hattı (outline)
  let starts = [];
  try {
    const outline = await pdf.getOutline();
    if (outline && outline.length >= 2) {
      for (const o of outline) {
        let dest = o.dest;
        if (typeof dest === 'string') dest = await pdf.getDestination(dest);
        if (!Array.isArray(dest)) continue;
        const idx = await pdf.getPageIndex(dest[0]);
        starts.push({ page: idx, title: o.title.trim() });
      }
      starts.sort((a, b) => a.page - b.page);
    }
  } catch { starts = []; }

  if (starts.length < 2) {
    const re = /^(chapter|bölüm|hoofdstuk|kapitel|chapitre|capítulo|capitolo|part|kısım|deel)\b\s*[\w\divxlc]*|^[IVXLC]{1,6}\.?$|^\d{1,3}\.?$/i;
    starts = [];
    pages.forEach((lines, pi) => {
      const firsts = lines.slice(0, 3).map((l) => l.text.trim());
      const hit = firsts.find((t) => t.length < 40 && re.test(t) && !/^\d{1,3}$/.test(t));
      if (hit) starts.push({ page: pi, title: hit });
    });
    if (starts.length < 2) {
      starts = [];
      for (let p = 0; p < pages.length; p += 15) starts.push({ page: p, title: `Part ${starts.length + 1} (p. ${p + 1})` });
    }
  }
  if (starts[0].page > 0) starts.unshift({ page: 0, title: 'Beginning' });

  const chapters = [];
  for (let c = 0; c < starts.length; c++) {
    const from = starts[c].page;
    const to = c + 1 < starts.length ? starts[c + 1].page : pages.length;
    if (to <= from) continue;
    const lines = pages.slice(from, to).flat();
    chapters.push({ title: starts[c].title, paragraphs: linesToParagraphs(lines) });
  }
  return { title, author, lang, cover, chapters, format: 'pdf' };
}

function itemsToLines(items) {
  const lines = [];
  let cur = null;
  for (const it of items) {
    if (!('str' in it)) continue;
    const y = it.transform[5], x = it.transform[4], h = Math.abs(it.transform[3]) || it.height || 10;
    if (!cur || Math.abs(cur.y - y) > h * 0.5) {
      if (cur) lines.push(cur);
      cur = { y, x, h, text: it.str, right: x + (it.width || 0) };
    } else {
      cur.text += (cur.text && !cur.text.endsWith(' ') && !it.str.startsWith(' ') && x - cur.right > h * 0.15 ? ' ' : '') + it.str;
      cur.right = x + (it.width || 0);
    }
    if (it.hasEOL && cur) { lines.push(cur); cur = null; }
  }
  if (cur) lines.push(cur);
  // Sayfa numarası / boş satırları at
  return lines.filter((l) => l.text.trim() && !/^\s*[-–]?\s*\d{1,4}\s*[-–]?\s*$/.test(l.text));
}

function linesToParagraphs(lines) {
  if (!lines.length) return [];
  const widths = lines.map((l) => l.right - l.x).sort((a, b) => a - b);
  const typical = widths[Math.floor(widths.length * 0.8)] || 1;
  const xs = lines.map((l) => l.x).sort((a, b) => a - b);
  const leftMargin = xs[Math.floor(xs.length * 0.2)] || 0;
  const paras = [];
  let buf = '';
  let prev = null;
  for (const l of lines) {
    const text = l.text.replace(/\s+/g, ' ').trim();
    let newPara = false;
    if (prev) {
      const gap = prev.y - l.y;
      const prevShort = prev.right - prev.x < typical * 0.82 && /[.!?…:"”»]$/.test(prev.text.trim());
      const indented = l.x - leftMargin > l.h * 0.9;
      if (gap > prev.h * 1.9 || gap < 0 || prevShort || indented) newPara = true;
    }
    if (newPara && buf) { paras.push(buf.trim()); buf = ''; }
    if (buf.endsWith('-') && /^[a-zçğıöşüäëïéèà]/.test(text)) buf = buf.slice(0, -1) + text;
    else buf += (buf ? ' ' : '') + text;
    prev = l;
  }
  if (buf.trim()) paras.push(buf.trim());
  return paras;
}

/* ---------------- Project Gutenberg (HTML veya TXT) ---------------- */
function decodeText(buf) {
  const head = new TextDecoder('latin1').decode(buf.slice(0, 2000));
  const declared = head.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1];
  try { return new TextDecoder(declared || 'utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('windows-1252').decode(buf); }
}
/** Gutenberg'in lisans başlığını ve sonunu at, yalnızca kitabı bırak. */
function trimGutenberg(paras) {
  const start = paras.findIndex((p) => /\*\*\*\s*START OF (THE|THIS) PROJECT GUTENBERG/i.test(p));
  let end = paras.findIndex((p, i) => i > start && /\*\*\*\s*END OF (THE|THIS) PROJECT GUTENBERG|^End of (the )?Project Gutenberg/i.test(p));
  if (end < 0) end = paras.length;
  return paras.slice(start + 1, end);
}
const MARK = '\u0001';
function markHeadings(root) { root.querySelectorAll('h1, h2, h3').forEach((e) => e.prepend(MARK)); }
function splitByHeadings(paras, firstTitle) {
  const chapters = [];
  let cur = { title: firstTitle, paragraphs: [], body: false };
  for (const p of paras) {
    const heading = p.startsWith(MARK);
    const t = p.replaceAll(MARK, '').trim();
    if (!t) continue;
    if (heading) {
      if (cur.body) { chapters.push(cur); cur = { title: t, paragraphs: [], body: false }; }
      cur.title = t.slice(0, 120); // art arda başlıklarda ("CARMEN" + "I.") sonuncusu bölüm adı olur
    } else cur.body = true;
    cur.paragraphs.push(t);
  }
  if (cur.paragraphs.length) chapters.push(cur);
  return chapters.map(({ title, paragraphs }) => ({ title, paragraphs }));
}
export async function importGutenberg(buf, kind, meta) {
  const text = decodeText(buf);
  let chapters = [];
  if (kind === 'html') {
    const doc = new DOMParser().parseFromString(text, 'text/html');
    doc.querySelectorAll('.pagenum, .pageno, .pagebreak, .fnanchor').forEach((e) => e.remove());
    markHeadings(doc);
    chapters = splitByHeadings(trimGutenberg(extractParagraphs(doc.body)), 'Beginning');
    if (chapters.length === 1 && chapters[0].paragraphs.length > 120) chapters = splitParts(chapters[0].paragraphs);
  } else {
    chapters = importTxt(trimGutenberg(text.replace(/\r/g, '').split(/\n\s*\n/)).join('\n\n')).chapters;
  }
  chapters = chapters.filter((c) => c.paragraphs.join('').trim());
  if (chapters.reduce((n, c) => n + c.paragraphs.join(' ').length, 0) < 1000) throw new Error('No readable text found.');
  return { ...meta, chapters, format: kind, cover: await placeholderCover(meta.title, meta.author) };
}
/** Sondaki kaynakça ve telif notu okunmasın. */
function trimWiki(paras) {
  const isHead = (p) => p.startsWith(MARK) && /^(Kaynakça|Kaynak(lar)?|Dipnot(lar)?|Notlar|Dış bağlantılar)\b/i.test(p.replaceAll(MARK, '').trim());
  const isNote = (p) => /^(Kaynakça|Kaynak)\s*:?$|kamu malı|koruma süresi|telif hakk?[ıl]/i.test(p.replaceAll(MARK, ''));
  const tail = Math.max(0, paras.length - 8);
  let cut = paras.findIndex((p, i) => isHead(p) || (i >= tail && isNote(p)));
  if (cut < 0) cut = paras.length;
  return paras.slice(0, cut);
}

/* ---------------- Vikikaynak: her .st-ch bir sayfa (bölüm veya hikâye) ---------------- */
export async function importWikisource(htmls, { title, lang, root }) {
  const chapters = [];
  const authors = new Set();
  for (const html of htmls) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const sections = [...doc.querySelectorAll('.st-ch')];
    for (const el of sections) {
      const name = el.getAttribute('title');
      const a = el.querySelector('#header_author_text')?.textContent.trim();
      if (a) authors.add(a);
      el.querySelectorAll('.noprint, .ws-noexport, .licenseContainer, .licensetpl, .reference, .references, .mw-editsection, .pagenum, .toc, .error').forEach((x) => x.remove());
      markHeadings(el);
      const paras = trimWiki(extractParagraphs(el));
      const isRoot = name === root;
      if (isRoot && sections.length > 1 && paras.join(' ').length < 1500) continue; // yalnızca içindekiler sayfası
      const short = name.startsWith(root + '/') ? name.slice(root.length + 1) : name;
      if (isRoot) { chapters.push(...splitByHeadings(paras, short)); continue; }
      const text = paras.map((p) => p.replaceAll(MARK, '').trim()).filter(Boolean);
      if (text.join('').length < 40) continue;
      chapters.push({ title: short, paragraphs: text[0] === short ? text : [short, ...text] });
    }
  }
  if (chapters.reduce((n, c) => n + c.paragraphs.join(' ').length, 0) < 200) throw new Error('This page has no readable text.');
  // Bölümsüz uzun roman: gezinme ve "Prepare chapter" için parçalara ayır
  for (let i = chapters.length - 1; i >= 0; i--) {
    const c = chapters[i];
    if (c.paragraphs.length <= 120 || c.paragraphs.join(' ').length < 60000) continue;
    chapters.splice(i, 1, ...splitParts(c.paragraphs).map((x) => (chapters.length > 1 ? { ...x, title: `${c.title} · ${x.title}` } : x)));
  }
  const author = authors.size === 1 ? [...authors][0] : '';
  return { title, author, lang, chapters, format: 'html', cover: await placeholderCover(title, author) };
}
function splitParts(all) {
  const out = [];
  for (let i = 0; i < all.length; i += 80) out.push({ title: `Part ${out.length + 1}`, paragraphs: all.slice(i, i + 80) });
  return out;
}

/* ---------------- TXT ---------------- */
function importTxt(text) {
  const paras = text.replace(/\r/g, '').split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const re = /^(chapter|bölüm|hoofdstuk|kapitel|chapitre|capítulo)\b.{0,40}$/i;
  const chapters = [];
  let cur = { title: 'Beginning', paragraphs: [] };
  for (const p of paras) {
    if (re.test(p) && cur.paragraphs.length) { chapters.push(cur); cur = { title: p, paragraphs: [] }; }
    else if (re.test(p)) cur.title = p;
    else cur.paragraphs.push(p);
  }
  chapters.push(cur);
  if (chapters.length === 1 && paras.length > 120) {
    const all = chapters[0].paragraphs; chapters.length = 0;
    for (let i = 0; i < all.length; i += 80) chapters.push({ title: `Part ${chapters.length + 1}`, paragraphs: all.slice(i, i + 80) });
  }
  return { title: '', author: '', lang: '', cover: null, chapters, format: 'txt' };
}

/* ---------------- Kapak yoksa ---------------- */
export async function placeholderCover(title, author) {
  const c = document.createElement('canvas');
  c.width = 400; c.height = 600;
  const g = c.getContext('2d');
  let h = 0;
  for (const ch of title) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const grad = g.createLinearGradient(0, 0, 400, 600);
  grad.addColorStop(0, `hsl(${h},45%,32%)`);
  grad.addColorStop(1, `hsl(${(h + 40) % 360},50%,16%)`);
  g.fillStyle = grad; g.fillRect(0, 0, 400, 600);
  g.strokeStyle = 'rgba(255,255,255,.35)'; g.lineWidth = 3; g.strokeRect(24, 24, 352, 552);
  g.fillStyle = '#fff'; g.textAlign = 'center';
  g.font = '600 38px Georgia, serif';
  wrap(g, title, 200, 230, 320, 46);
  if (author) { g.font = '24px Georgia, serif'; g.fillStyle = 'rgba(255,255,255,.8)'; g.fillText(author.slice(0, 30), 200, 520); }
  return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
}
function wrap(g, text, x, y, maxW, lh) {
  const words = text.split(/\s+/); let line = ''; let lines = [];
  for (const w of words) {
    const t = line ? line + ' ' + w : w;
    if (g.measureText(t).width > maxW && line) { lines.push(line); line = w; } else line = t;
  }
  if (line) lines.push(line);
  lines = lines.slice(0, 6);
  const top = y - ((lines.length - 1) * lh) / 2;
  lines.forEach((l, i) => g.fillText(l, x, top + i * lh));
}
