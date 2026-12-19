import { db, getSettings, saveSettings } from './db.js';
import { importFile } from './importers.js';
import { Player } from './player.js';
import { ENGINES, ENGINE_ORDER, DEFAULT_TONE, voicePrefs, loadVits } from './engines.js';
import { LANGS } from './text.js';
import { translate, externalLinks, saveWord, allWords, wordsToCsv, wordId } from './dict.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : String(k));
  return el;
}
const fmtLang = (l) => LANGS[l] || l;

const state = { settings: {}, books: [], current: null, wordMode: false, coverUrls: new Map() };
const player = new Player();
window.__player = player; // hata ayıklama için

/* ================= Genel ================= */
let toastTimer;
function toast(msg, ms = 2800) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => (t.hidden = true), ms);
}

function openSheet(...content) {
  const s = $('#sheet');
  s.replaceChildren(h('div', { class: 'grab' }), ...content);
  s.hidden = false; $('#sheet-bg').hidden = false;
  requestAnimationFrame(() => s.classList.add('open'));
}
function closeSheet() {
  const s = $('#sheet');
  s.classList.remove('open');
  $('#sheet-bg').hidden = true;
  setTimeout(() => { if (!s.classList.contains('open')) s.hidden = true; }, 220);
}
$('#sheet-bg').addEventListener('click', closeSheet);

function show(view) {
  for (const v of $$('.view')) v.hidden = v.id !== 'v-' + view;
  window.scrollTo(0, 0);
}

function route() {
  const hash = location.hash || '#/';
  closeSheet();
  if (hash.startsWith('#/book/')) openBook(decodeURIComponent(hash.slice(7)));
  else if (hash === '#/words') { show('words'); renderWords(); }
  else if (hash === '#/settings') { show('settings'); renderSettings(); }
  else { show('library'); renderLibrary(); }
}
window.addEventListener('hashchange', route);
$$('[data-back]').forEach((b) => b.addEventListener('click', () => history.length > 1 ? history.back() : (location.hash = '#/')));
$('#go-words').onclick = () => (location.hash = '#/words');
$('#go-settings').onclick = () => (location.hash = '#/settings');
$('#back').onclick = () => (location.hash = '#/');

function coverUrl(book) {
  if (!book.cover) return '';
  if (!state.coverUrls.has(book.id)) state.coverUrls.set(book.id, URL.createObjectURL(book.cover));
  return state.coverUrls.get(book.id);
}

/* ================= Kütüphane ================= */
async function loadBooks() {
  state.books = (await db.all('books')).sort((a, b) => (b.progress?.at || b.added) - (a.progress?.at || a.added));
}

async function renderLibrary() {
  await loadBooks();
  const grid = $('#grid');
  grid.replaceChildren();
  $('#empty').hidden = state.books.length > 0;
  for (const b of state.books) {
    const pct = Math.round(b.progress?.pct || 0);
    grid.append(
      h('div', { class: 'card' },
        h('button', { class: 'cover', onclick: () => (location.hash = '#/book/' + encodeURIComponent(b.id)) },
          h('img', { src: coverUrl(b), alt: b.title, loading: 'lazy' }),
          h('span', { class: 'lang' }, (b.lang || '?').toUpperCase()),
          pct > 0 ? h('div', { class: 'cbar' }, h('div', { style: `width:${pct}%` })) : null,
        ),
        h('div', { class: 'meta' },
          h('div', { class: 'meta-text' },
            h('b', {}, b.title),
            h('span', {}, b.author || (pct ? `%${pct}` : 'Yeni')),
          ),
          h('button', { class: 'more', 'aria-label': 'Seçenekler', onclick: () => bookMenu(b) }, '⋯'),
        ),
      ),
    );
  }
  updateMini();
}

function bookMenu(b) {
  const langSel = h('select', { onchange: async (e) => {
    b.lang = e.target.value; await db.put('books', b);
    if (state.current?.id === b.id) { player.book.lang = b.lang; await player.applySettings(state.settings); renderReader(); }
    toast(`Dil: ${fmtLang(b.lang)}`); renderLibrary();
  } }, Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === b.lang }, v)));
  openSheet(
    h('h3', {}, b.title),
    h('label', { class: 'row' }, h('span', {}, 'Kitabın dili'), langSel),
    h('button', { class: 'sheet-btn', onclick: async () => {
      b.progress = null; await db.put('books', b);
      if (state.current?.id === b.id) { await player.gotoChapter(0, false); }
      closeSheet(); renderLibrary(); toast('Baştan başlayacak');
    } }, '↺ Baştan başla'),
    h('button', { class: 'sheet-btn danger', onclick: async () => {
      if (!confirm(`"${b.title}" silinsin mi? Bu işlem geri alınamaz.`)) return;
      if (state.current?.id === b.id) { player.stop(); state.current = null; }
      await db.del('books', b.id); await db.del('content', b.id); await db.delPrefix('audio', b.id + '|');
      closeSheet(); renderLibrary(); toast('Kitap silindi');
    } }, '🗑 Kitabı sil'),
  );
}

$('#file').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  for (const f of files) {
    try {
      toast(`${f.name} ekleniyor…`, 0);
      const res = await importFile(f, (m) => toast(`${f.name}: ${m}`, 0));
      const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())).replace(/\|/g, '');
      const chapterChars = res.chapters.map((c) => c.paragraphs.reduce((n, p) => n + p.length + 1, 0));
      await db.put('content', { id, chapters: res.chapters });
      await db.put('books', {
        id, title: res.title, author: res.author, lang: res.lang, format: res.format, cover: res.cover,
        added: Date.now(), chapterTitles: res.chapters.map((c) => c.title), chapterChars,
        totalChars: chapterChars.reduce((a, b) => a + b, 0), progress: null,
      });
      toast(`✓ ${res.title} eklendi (${res.chapters.length} bölüm, ${fmtLang(res.lang)})`);
    } catch (err) {
      console.error(err);
      toast(`✗ ${f.name}: ${err.message}`, 6000);
    }
  }
  renderLibrary();
});

function updateMini() {
  const b = state.current;
  $('#mini').hidden = !b;
  if (!b) return;
  $('#mini-cover').src = coverUrl(b);
  $('#mini-title').textContent = b.title;
  $('#mini-ch').textContent = player.content?.chapters[player.ch]?.title || '';
  $('#mini-play').textContent = player.playing ? '❚❚' : '▶︎';
}
$('#mini-play').onclick = (e) => { e.stopPropagation(); player.toggle(); };
$('#mini').onclick = () => state.current && (location.hash = '#/book/' + encodeURIComponent(state.current.id));

/* ================= Oynatıcı ================= */
async function openBook(id) {
  show('player');
  if (state.current?.id !== id) {
    const book = await db.get('books', id);
    const content = await db.get('content', id);
    if (!book || !content) { toast('Kitap bulunamadı'); location.hash = '#/'; return; }
    state.current = book;
    await player.open(book, content, state.settings);
  }
  const b = state.current;
  $('#p-title').textContent = b.title;
  $('#p-author').textContent = b.author || fmtLang(b.lang);
  $('#p-cover').src = coverUrl(b);
  renderReader();
  updatePlayerUi();
  highlight(true);
}

function renderReader() {
  const r = $('#reader');
  const chap = player.content.chapters[player.ch];
  const frag = document.createDocumentFragment();
  frag.append(h('h2', { class: 'ch-title' }, chap.title));
  let p = null, lastP = -1;
  player.sentences.forEach((s, i) => {
    if (s.scene) { frag.append(h('p', { class: 'scene' }, '✦ ✦ ✦')); lastP = s.p; p = null; return; }
    if (s.p !== lastP || !p) { p = h('p'); frag.append(p); lastP = s.p; }
    p.append(h('span', { class: 's' + (s.dlg ? ' dlg' : ''), 'data-i': i }, s.t), ' ');
  });
  if (player.ch + 1 < player.content.chapters.length) {
    frag.append(h('button', { class: 'next-ch', onclick: () => player.gotoChapter(player.ch + 1) }, `Sonraki bölüm: ${player.content.chapters[player.ch + 1].title} ›`));
  }
  r.replaceChildren(frag);
  r.classList.toggle('word-mode', state.wordMode);
  r.lang = player.book.lang;
}

let userScrollAt = 0;
['touchmove', 'wheel'].forEach((ev) => $('#reader').addEventListener(ev, () => (userScrollAt = Date.now()), { passive: true }));

function highlight(force = false) {
  const r = $('#reader');
  $$('.s.cur', r).forEach((e) => e.classList.remove('cur'));
  const c = player.chunks?.[player.idx];
  if (!c) return;
  let first = null;
  for (let i = c.start; i < c.end; i++) {
    const el = r.querySelector(`.s[data-i="${i}"]`);
    if (el) { el.classList.add('cur'); first = first || el; }
  }
  if (first && (force || Date.now() - userScrollAt > 5000) && !$('#v-player').hidden) {
    first.scrollIntoView({ block: 'center', behavior: force ? 'auto' : 'smooth' });
  }
}

function updatePlayerUi() {
  if (!player.book) return;
  const playBtn = $('#c-play');
  playBtn.textContent = player.playing ? '❚❚' : '▶︎';
  playBtn.classList.toggle('busy', !!player.waiting);
  $('#p-chapter').textContent = `${player.ch + 1}/${player.content.chapters.length} · ${player.content.chapters[player.ch].title}`;
  const pct = player.progressPct();
  $('#p-pct').textContent = `%${pct.toFixed(1)} okundu`;
  $('#pbar-fill').style.width = pct + '%';
  $('#c-speed').textContent = `${state.settings.speed || 1}×`;
  const eng = ENGINES[state.settings.engine || 'piper'];
  $('#p-engine').textContent = `🔊 ${eng.name}`;
  const prep = $('#c-prepare');
  prep.hidden = eng.id === 'system';
  $('#c-words').classList.toggle('on', state.wordMode);
  updateMini();
}

player.addEventListener('state', updatePlayerUi);
player.addEventListener('chunk', () => { highlight(); updatePlayerUi(); });
player.addEventListener('chapter', () => { if (!$('#v-player').hidden) renderReader(); updatePlayerUi(); $('#c-prepare').textContent = '⬇︎ Bölümü hazırla'; });
player.addEventListener('waiting', (e) => {
  $('#c-play').classList.toggle('busy', e.detail);
  $('#waiting-bar').hidden = !e.detail;
});
player.addEventListener('error', (e) => toast('⚠︎ ' + e.detail, 7000));
player.addEventListener('finished', () => toast('📕 Kitap bitti!', 5000));
player.addEventListener('download', (e) => {
  const p = e.detail;
  if (p?.total) $('#waiting-text').textContent = `Ses modeli indiriliyor (ilk sefer) %${Math.round((p.loaded / p.total) * 100)}`;
});
player.addEventListener('prepare', (e) => {
  const { done, total, finished } = e.detail;
  const b = $('#c-prepare');
  if (finished) b.textContent = '✓ Bölüm hazır';
  else if (done < total) b.textContent = `⬇︎ Hazırlanıyor ${done}/${total}`;
  else b.textContent = '⬇︎ Bölümü hazırla';
});
player.addEventListener('sleep', (e) => {
  $('#c-sleep').textContent = e.detail === 'chapter' ? '☾ Bölüm sonu' : e.detail ? '☾ ' + Math.ceil((e.detail - Date.now()) / 60000) + ' dk' : '☾ Uyku';
  if (e.detail === null) $('#c-sleep').classList.remove('on'); else $('#c-sleep').classList.add('on');
});
player.addEventListener('sleeptick', (e) => { $('#c-sleep').textContent = '☾ ' + Math.ceil(e.detail / 60000) + ' dk'; });

$('#c-play').onclick = () => player.toggle();
$('#c-back').onclick = () => player.seekSeconds(-30);
$('#c-fwd').onclick = () => player.seekSeconds(30);
$('#p-engine').onclick = () => (location.hash = '#/settings');
$('#c-prepare').onclick = () => {
  if (player.preparing) return;
  toast('Bölüm arka planda hazırlanıyor. Bitince ekranı kilitlesen de kesintisiz çalar.', 4500);
  player.prepareChapter();
};
$('#c-words').onclick = () => {
  state.wordMode = !state.wordMode;
  $('#reader').classList.toggle('word-mode', state.wordMode);
  updatePlayerUi();
  toast(state.wordMode ? 'Kelime modu açık: bir kelimeye dokun' : 'Kelime modu kapalı');
};

$('#c-speed').onclick = () => {
  const speeds = [0.75, 0.85, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2];
  openSheet(h('h3', {}, 'Okuma hızı'), h('div', { class: 'pills' }, speeds.map((s) =>
    h('button', { class: 'pill' + ((state.settings.speed || 1) === s ? ' on' : ''), onclick: async () => {
      state.settings.speed = s; await saveSettings(state.settings); player.setSpeed(s); closeSheet();
    } }, s + '×'))));
};

$('#c-sleep').onclick = () => {
  const opts = [[0, 'Kapalı'], [10, '10 dk'], [15, '15 dk'], [30, '30 dk'], [45, '45 dk'], [60, '60 dk'], ['chapter', 'Bölüm sonunda']];
  openSheet(h('h3', {}, 'Uyku zamanlayıcı'), h('div', { class: 'pills' }, opts.map(([v, l]) =>
    h('button', { class: 'pill', onclick: () => { player.setSleep(v); closeSheet(); toast(v ? `Uyku: ${l}` : 'Uyku zamanlayıcı kapalı'); } }, l))));
};

$('#c-chapters').onclick = () => {
  const list = h('div', { class: 'chlist' }, player.content.chapters.map((c, i) =>
    h('button', { class: 'chitem' + (i === player.ch ? ' on' : ''), onclick: () => { closeSheet(); player.gotoChapter(i); } },
      h('span', { class: 'num' }, i + 1), h('span', {}, c.title))));
  openSheet(h('h3', {}, 'Bölümler'), list);
  requestAnimationFrame(() => list.querySelector('.on')?.scrollIntoView({ block: 'center' }));
};

$('#p-menu').onclick = () => bookMenu(state.current);

/* ---------- Metne dokunma: cümle veya kelime ---------- */
$('#reader').addEventListener('click', (e) => {
  const span = e.target.closest('.s');
  if (!span) return;
  const i = Number(span.dataset.i);
  const sentence = player.sentences[i].t;
  const lang = player.book.lang;
  const target = state.settings.targetLang || 'tr';
  if (state.wordMode) {
    const word = wordAtPoint(e.clientX, e.clientY) || '';
    if (!word) return;
    wordSheet(word, sentence, i, lang, target);
  } else {
    openSheet(
      h('p', { class: 'quote' }, sentence),
      h('button', { class: 'sheet-btn primary', onclick: () => { closeSheet(); player.jumpToSentence(i, true); } }, '▶︎ Buradan oku'),
      lang !== target ? sentenceTranslateBtn(sentence, lang, target) : null,
    );
  }
});

function wordAtPoint(x, y) {
  let node, offset;
  if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    if (!r) return null;
    node = r.startContainer; offset = r.startOffset;
  } else if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    if (!p) return null;
    node = p.offsetNode; offset = p.offset;
  }
  if (!node || node.nodeType !== 3) return null;
  const text = node.nodeValue;
  const isW = (c) => /[\p{L}\p{M}'’-]/u.test(c);
  let s = offset, e = offset;
  while (s > 0 && isW(text[s - 1])) s--;
  while (e < text.length && isW(text[e])) e++;
  return text.slice(s, e).replace(/^['’-]+|['’-]+$/g, '');
}

function sentenceTranslateBtn(sentence, lang, target) {
  const out = h('p', { class: 'trans' });
  const btn = h('button', { class: 'sheet-btn', onclick: async () => {
    btn.disabled = true; out.textContent = 'Çevriliyor…';
    try { out.textContent = (await translate(sentence, lang, target)).main || '—'; } catch (err) { out.textContent = err.message; }
  } }, `Cümleyi çevir (${fmtLang(target)})`);
  return h('div', {}, btn, out);
}

async function wordSheet(word, sentence, sentIdx, lang, target) {
  const trans = h('div', { class: 'trans big' }, 'Çevriliyor…');
  const alts = h('div', { class: 'alts' });
  let translation = '';
  const saved = await db.get('words', wordId(lang, word));
  const saveBtn = h('button', { class: 'sheet-btn primary', onclick: async () => {
    await saveWord({ word, lang, translation, sentence, bookId: player.book.id, bookTitle: player.book.title });
    saveBtn.textContent = '✓ Kaydedildi'; saveBtn.disabled = true;
  } }, saved ? '✓ Zaten kayıtlı (tekrar kaydet)' : '＋ Kelime defterine kaydet');
  openSheet(
    h('div', { class: 'wordhead' }, h('b', {}, word), h('small', {}, fmtLang(lang))),
    trans, alts,
    h('p', { class: 'quote small' }, sentence),
    saveBtn,
    h('div', { class: 'links' }, externalLinks(word, lang, target).map((l) => h('a', { href: l.url, target: '_blank', rel: 'noopener' }, l.name))),
    h('button', { class: 'sheet-btn', onclick: () => { closeSheet(); player.jumpToSentence(sentIdx, true); } }, '▶︎ Bu cümleden oku'),
  );
  if (lang === target) { trans.textContent = 'Çeviri dili kitabın diliyle aynı (Ayarlar › Kelime modu).'; trans.classList.remove('big'); return; }
  try {
    const r = await translate(word.toLowerCase(), lang, target);
    translation = r.main;
    trans.textContent = r.main || '—';
    alts.textContent = r.alts.length ? 'Diğer: ' + r.alts.join(', ') : '';
  } catch (err) { trans.textContent = err.message; }
}

/* ================= Kelime defteri ================= */
async function renderWords() {
  const words = await allWords();
  const langs = [...new Set(words.map((w) => w.lang))];
  const sel = $('#w-lang');
  const cur = sel.value || 'all';
  sel.replaceChildren(h('option', { value: 'all' }, 'Tüm diller'), ...langs.map((l) => h('option', { value: l, selected: l === cur }, fmtLang(l))));
  sel.onchange = renderWords;
  const list = words.filter((w) => sel.value === 'all' || w.lang === sel.value);
  $('#w-count').textContent = `${list.length} kelime`;
  const box = $('#w-list');
  box.replaceChildren();
  if (!list.length) box.append(h('p', { class: 'muted' }, 'Henüz kelime yok. Oynatıcıda "Aa Kelime modu"nu açıp bir kelimeye dokun.'));
  for (const w of list) {
    box.append(h('div', { class: 'witem' },
      h('div', { class: 'wtop' }, h('b', {}, w.word), h('span', {}, w.translation || ''),
        h('button', { class: 'more', 'aria-label': 'Sil', onclick: async () => { await db.del('words', w.id); renderWords(); } }, '✕')),
      w.sentence ? h('p', { class: 'quote small' }, w.sentence) : null,
      h('small', { class: 'muted' }, `${fmtLang(w.lang)} · ${w.bookTitle || ''}`),
    ));
  }
  $('#w-export').onclick = async () => {
    const blob = new Blob([wordsToCsv(list)], { type: 'text/csv' });
    const file = new File([blob], 'kelimeler.csv', { type: 'text/csv' });
    if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: 'Kelimeler' }); return; } catch {} }
    const a = h('a', { href: URL.createObjectURL(blob), download: 'kelimeler.csv' }); a.click();
  };
}

/* ================= Ayarlar ================= */
const SAMPLES = {
  tr: 'Kapı yavaşça gıcırdayarak açıldı. “Kim var orada?” diye fısıldadı genç kız, kalbi küt küt atarken.',
  nl: 'De deur ging langzaam krakend open. “Wie is daar?” fluisterde het meisje, terwijl haar hart bonsde.',
  en: 'The door creaked slowly open. “Who’s there?” the girl whispered, her heart pounding.',
  de: 'Die Tür öffnete sich langsam knarrend. „Wer ist da?“, flüsterte das Mädchen mit klopfendem Herzen.',
  fr: 'La porte s’ouvrit lentement en grinçant. « Qui est là ? » chuchota la jeune fille, le cœur battant.',
  es: 'La puerta se abrió lentamente, chirriando. «¿Quién anda ahí?», susurró la chica con el corazón acelerado.',
  it: 'La porta si aprì lentamente cigolando. «Chi c’è?» sussurrò la ragazza, col cuore in gola.',
  pt: 'A porta abriu-se devagar, rangendo. — Quem está aí? — sussurrou a rapariga, com o coração aos saltos.',
  ru: 'Дверь медленно со скрипом открылась. «Кто там?» — прошептала девушка, и её сердце бешено забилось.',
};

let settingsLang = null;
async function renderSettings() {
  const s = state.settings;
  const engId = s.engine || 'piper';
  const eng = ENGINES[engId];
  settingsLang = settingsLang || state.current?.lang || 'tr';
  const body = $('#settings-body');
  const save = async () => { await saveSettings(s); if (player.book) await player.applySettings(s); };

  // Motor seçimi
  const engineList = h('div', { class: 'engines' }, ENGINE_ORDER.map((id) => {
    const e = ENGINES[id];
    return h('button', { class: 'engine' + (id === engId ? ' on' : ''), onclick: async () => { s.engine = id; await save(); renderSettings(); } },
      h('div', { class: 'ehead' }, h('b', {}, e.name),
        h('span', { class: 'badges' },
          e.lockScreen ? h('i', { class: 'ok' }, '🔒 kilit ekranı') : h('i', { class: 'warn' }, 'kilit ekranında durur'),
          id === 'piper' || id === 'system' ? h('i', { class: 'ok' }, 'ücretsiz') : id === 'azure' ? h('i', { class: 'ok' }, 'ücretsiz katman') : h('i', {}, 'anahtar gerekli'))),
      h('small', {}, e.desc));
  }));

  // Motor yapılandırması
  s[engId] = s[engId] || {};
  const cfg = s[engId];
  const cfgBox = h('div', { class: 'card-box' });
  const field = (label, key, type = 'text', placeholder = '') =>
    h('label', { class: 'field' }, h('span', {}, label),
      h('input', { type, value: cfg[key] || '', placeholder, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
        onchange: async (e) => { cfg[key] = e.target.value.trim(); await save(); renderSettings(); } }));
  if (engId === 'azure') {
    cfgBox.append(
      field('Azure Speech anahtarı', 'key', 'password'),
      field('Bölge (region)', 'region', 'text', 'westeurope'),
      h('label', { class: 'row' }, h('span', {}, 'Duygu stilleri (destekleyen seslerde 🎭)'),
        h('input', { type: 'checkbox', checked: cfg.styles !== false, onchange: async (e) => { cfg.styles = e.target.checked; await save(); } })),
      h('small', { class: 'muted' }, 'Azure portalında ücretsiz (F0) "Speech" kaynağı oluştur; anahtarı ve bölgeyi buraya yaz. README’de adım adım anlatılıyor.'),
    );
  } else if (engId === 'openai') {
    cfgBox.append(field('OpenAI API anahtarı', 'key', 'password'), field('Model', 'model', 'text', 'gpt-4o-mini-tts'), toneField(cfg, save));
  } else if (engId === 'eleven') {
    cfgBox.append(field('ElevenLabs API anahtarı', 'key', 'password'), field('Model', 'model', 'text', 'eleven_multilingual_v2'));
  } else if (engId === 'gemini') {
    cfgBox.append(field('Gemini API anahtarı (AI Studio)', 'key', 'password'), field('Model', 'model', 'text', 'gemini-3.8-flash-tts'), toneField(cfg, save));
  } else if (engId === 'piper') {
    cfgBox.append(h('small', { class: 'muted' }, 'Sesler Hugging Face’ten bir kez indirilir ve telefonda kalır. İlk okumada birkaç saniye bekleme olabilir.'));
  } else if (engId === 'system') {
    cfgBox.append(h('small', { class: 'muted' }, 'Daha iyi ses için: iPhone Ayarlar › Erişilebilirlik › Seslendirilen İçerik › Sesler › dili seç › "Geliştirilmiş" veya "Premium" sesi indir. Listede ★ ile görünür.'));
  }
  if (eng.needs?.length) cfgBox.append(h('small', { class: 'muted' }, '🔐 Anahtar sadece bu telefonda saklanır ve doğrudan ilgili servise gönderilir.'));

  // Ses seçimi
  const langSel = h('select', { onchange: (e) => { settingsLang = e.target.value; renderSettings(); } },
    Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === settingsLang }, v)));
  const vkey = eng.multilingual ? '*' : settingsLang;
  s.voices = s.voices || {};
  s.voices[engId] = s.voices[engId] || {};
  const pref = s.voices[engId][vkey] = s.voices[engId][vkey] || {};
  const mainSel = h('select', { disabled: true }, h('option', {}, 'Yükleniyor…'));
  const dlgSel = h('select', { disabled: true }, h('option', {}, 'Yükleniyor…'));
  const voiceMsg = h('small', { class: 'muted' });
  const testBtn = h('button', { class: 'sheet-btn primary', onclick: () => testVoice(engId, settingsLang, testBtn) }, '▶︎ Sesi dene');
  const voiceBox = h('div', { class: 'card-box' },
    eng.multilingual ? h('small', { class: 'muted' }, 'Bu motor tüm dilleri aynı sesle okur. Deneme cümlesinin dili:') : h('small', { class: 'muted' }, 'Ses tercihleri dile göre kaydedilir. Dil:'),
    langSel,
    h('label', { class: 'field' }, h('span', {}, 'Anlatıcı sesi'), mainSel),
    engId === 'gemini' ? null : h('label', { class: 'field' }, h('span', {}, 'Diyalog sesi (karakterler)'), dlgSel),
    voiceMsg, testBtn);

  // Diğer
  const targetSel = h('select', { onchange: async (e) => { s.targetLang = e.target.value; await saveSettings(s); } },
    Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === (s.targetLang || 'tr') }, v)));
  const storageInfo = h('small', { class: 'muted' }, '…');
  navigator.storage?.estimate?.().then((est) => {
    storageInfo.textContent = `Kullanılan alan: ${(est.usage / 1048576).toFixed(0)} MB`;
  }).catch(() => {});

  body.replaceChildren(
    h('h3', {}, 'Ses motoru'), engineList,
    h('h3', {}, eng.name + ' ayarları'), cfgBox,
    h('h3', {}, 'Ses seçimi'), voiceBox,
    h('h3', {}, 'Kelime modu'),
    h('div', { class: 'card-box' }, h('label', { class: 'field' }, h('span', {}, 'Çeviri dili'), targetSel)),
    h('h3', {}, 'Depolama'),
    h('div', { class: 'card-box' }, storageInfo,
      h('button', { class: 'sheet-btn', onclick: async () => { await db.clear('audio'); toast('Ses önbelleği temizlendi'); renderSettings(); } }, 'Ses önbelleğini temizle'),
      engId === 'piper' ? h('button', { class: 'sheet-btn', onclick: async () => {
        try { const t = await loadVits(); await t.flush(); toast('İndirilen Piper sesleri silindi'); } catch (e) { toast(e.message); }
      } }, 'İndirilen Piper seslerini sil') : null),
    h('p', { class: 'muted center' }, 'Sesli Kitaplık v1 · kitaplar ve anahtarlar sadece bu cihazda'),
  );

  // Ses listesini doldur
  try {
    const voices = await eng.voices(settingsLang, cfg);
    if (!voices.length) {
      voiceMsg.textContent = eng.needs?.length && !cfg.key ? 'Önce API anahtarını gir.' : 'Bu dil için ses bulunamadı.';
      mainSel.replaceChildren(h('option', {}, '—'));
      dlgSel.replaceChildren(h('option', {}, '—'));
      return;
    }
    mainSel.replaceChildren(...voices.map((v) => h('option', { value: v.id, selected: v.id === pref.main }, v.name)));
    if (!pref.main) mainSel.selectedIndex = Math.max(0, voices.findIndex((v) => /medium/.test(v.id)));
    dlgSel.replaceChildren(h('option', { value: '' }, 'Anlatıcıyla aynı'), ...voices.map((v) => h('option', { value: v.id, selected: v.id === pref.dlg }, v.name)));
    mainSel.disabled = dlgSel.disabled = false;
    mainSel.onchange = async () => { pref.main = mainSel.value; await save(); };
    dlgSel.onchange = async () => { pref.dlg = dlgSel.value || undefined; await save(); };
    if (!pref.main) { pref.main = mainSel.value; await saveSettings(s); }
  } catch (err) {
    voiceMsg.textContent = '⚠︎ ' + err.message;
  }
}

function toneField(cfg, save) {
  return h('label', { class: 'field' }, h('span', {}, 'Anlatım üslubu (talimat)'),
    h('textarea', { rows: 4, onchange: async (e) => { cfg.tone = e.target.value.trim(); await save(); } }, cfg.tone || DEFAULT_TONE));
}

const testAudio = new Audio();
async function testVoice(engId, lang, btn) {
  const eng = ENGINES[engId];
  const s = state.settings;
  const voice = { ...voicePrefs(s, engId, lang) };
  const text = SAMPLES[lang] || SAMPLES.en;
  btn.disabled = true; btn.textContent = 'Hazırlanıyor…';
  try {
    if (!voice.main) { const v = await eng.voices(lang, s[engId] || {}); voice.main = v[0]?.id; }
    const ctx = { cfg: s[engId] || {}, voice, lang, speed: s.speed || 1,
      onDownload: (p) => { if (p?.total) btn.textContent = `Ses indiriliyor %${Math.round((p.loaded / p.total) * 100)}`; } };
    const chunk = { text, dlg: false, pauseAfter: 0 };
    if (eng.speak) { speechSynthesis.cancel(); await eng.speak(chunk, ctx); }
    else {
      testAudio.src = URL.createObjectURL(await eng.synth(chunk, ctx));
      testAudio.playbackRate = s.speed || 1;
      await testAudio.play();
    }
  } catch (err) { toast('⚠︎ ' + err.message, 6000); }
  btn.disabled = false; btn.textContent = '▶︎ Sesi dene';
}

/* ================= Başlangıç ================= */
(async function init() {
  state.settings = await getSettings();
  if (!state.settings.engine) { state.settings.engine = 'piper'; state.settings.targetLang = 'tr'; state.settings.speed = 1; await saveSettings(state.settings); }
  route();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
