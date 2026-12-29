import { db, getSettings, saveSettings, saveMeta, applyMeta, saveCover, deleteMeta, coverSrc } from './db.js';
import { importFile, placeholderCover } from './importers.js';
import { Player } from './player.js';
import { ENGINES, ENGINE_ORDER, DEFAULT_TONE, voicePrefs, loadVits, silentWav } from './engines.js';
import { initExtras } from './extras.js';
import { initDiscover } from './discover.js';
import { deleteStudio, studioProgress } from './studio.js';
import { kaggleSpeaks, waitSeconds, findUser, gpuLeft, planJob, startJob, checkJob, continueJob, jobUrl, needsTidy } from './kaggle.js';
import { narrator, narratorsFor } from './narrators.js';
import { cleanBook } from './clean.js';
import { fmtDuration } from './stats.js';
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

const state = { settings: {}, books: [], current: null, wordMode: false };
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
  s.replaceChildren(h('div', { class: 'grab' }), ...content.filter(Boolean));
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
  else if (hash === '#/discover') { show('discover'); discover.render(); }
  else if (hash === '#/settings') { show('settings'); renderSettings(); }
  else { show('library'); renderLibrary(); }
}
window.addEventListener('hashchange', route);
$$('[data-back]').forEach((b) => b.addEventListener('click', () => history.length > 1 ? history.back() : (location.hash = '#/')));
$('#go-words').onclick = () => (location.hash = '#/words');
$('#go-discover').onclick = $('#empty-discover').onclick = () => (location.hash = '#/discover');
$('#go-settings').onclick = () => (location.hash = '#/settings');
$('#back').onclick = () => (location.hash = '#/');

const coverUrl = (book) => coverSrc(book.id);
/** Kapak resmi açılamıyorsa (bozuk dosya) bir kez addan kapak yapıp yerine koyar. */
const coverFixed = new Set();
async function fixCover(id, img) {
  if (!id || !img.getAttribute('src') || coverFixed.has(id)) return;
  coverFixed.add(id);
  const b = await freshBook({ id });
  if (!b.title) return;
  await saveCover(id, await placeholderCover(b.title, b.author)).catch(() => {});
  img.src = coverSrc(id);
}
for (const s of ['#p-cover', '#mini-cover']) $(s).onerror = (e) => fixCover(state.current?.id, e.target);

/** Kitapta bir konuma git (gerekirse önce kitabı aç). */
async function goTo(b, ch, sent, cv = 2) {
  closeSheet();
  if (state.current?.id !== b.id) await openBook(b.id);
  const target = '#/book/' + encodeURIComponent(b.id);
  if (location.hash !== target) location.hash = target;
  await player.gotoPosition(ch, player.toCurrent(ch, sent, cv), false);
  highlight(true); updatePlayerUi();
  toast(`Moved to chapter ${ch + 1}. Tap ▶︎ to continue.`);
}

const extras = initExtras({ h, openSheet, closeSheet, toast, state, player, goTo, fmtLang, onStats: () => ($('#stats-line').textContent = extras.statsLine()) });

/* ================= Kütüphane ================= */
const lib = { q: '', filter: 'all', sort: 'recent' };
const isDone = (b) => !!b.progress?.finished;
function visibleBooks() {
  const q = lib.q.trim().toLocaleLowerCase();
  const list = state.books.filter((b) =>
    (!q || `${b.title} ${b.author || ''}`.toLocaleLowerCase().includes(q)) &&
    (lib.filter === 'all' || (lib.filter === 'done') === isDone(b) && (lib.filter !== 'reading' || (b.progress?.pct || 0) > 0)));
  if (lib.sort === 'title') list.sort((a, b) => a.title.localeCompare(b.title));
  if (lib.sort === 'author') list.sort((a, b) => (a.author || '~').localeCompare(b.author || '~'));
  if (lib.sort === 'added') list.sort((a, b) => b.added - a.added);
  if (lib.sort === 'manual') { const at = new Map(manualOrder().map((id, i) => [id, i])); list.sort((a, b) => at.get(a.id) - at.get(b.id)); }
  return list;
}
/** Elle verilen sıra; sonradan eklenen kitaplar sona gelir. */
function manualOrder() {
  const have = new Set(state.books.map((b) => b.id)), saved = (state.settings.libOrder || []).filter((id) => have.has(id));
  const known = new Set(saved);
  return [...saved, ...state.books.filter((b) => !known.has(b.id)).sort((a, b) => a.added - b.added).map((b) => b.id)];
}
/** Ekrandaki yeni sırayı kaydeder; süzgeç yüzünden görünmeyen kitaplar yerinde kalır. */
async function saveOrder(shown, before) {
  const on = new Set(shown), next = [...shown];
  state.settings.libOrder = before.map((id) => (on.has(id) ? next.shift() : id));
  state.settings.libSort = lib.sort = $('#lib-sort').value = 'manual';
  await saveSettings(state.settings);
}
function showGroupPill() { $('#lib-group').classList.toggle('on', !!state.settings.libGroup); $('#lib-group').setAttribute('aria-pressed', !!state.settings.libGroup); }
$('#lib-group').onclick = () => { state.settings.libGroup = !state.settings.libGroup; saveSettings(state.settings); showGroupPill(); drawGrid(); };
$('#lib-q').oninput = (e) => { lib.q = e.target.value; drawGrid(); };
$('#lib-sort').onchange = (e) => {
  lib.sort = state.settings.libSort = e.target.value;
  saveSettings(state.settings); drawGrid();
  if (lib.sort === 'manual') toast('Hold a book and drag it to change the order.', 4000);
};
$$('#lib-filter [data-f]').forEach((b) => (b.onclick = () => {
  lib.filter = b.dataset.f;
  $$('#lib-filter [data-f]').forEach((x) => x.classList.toggle('on', x === b));
  drawGrid();
}));
$('#stats-line').onclick = () => extras.statsSheet();

/* Basılı tut ve sürükle: kitabın yerini değiştirir (dil grubu açıkken yalnızca kendi grubunda). */
{
  const grid = $('#grid');
  let hold = null, drag = null, swallow = 0;
  const cancelHold = () => { clearTimeout(hold?.timer); hold = null; };
  const place = () => {
    const { ghost, card, x, y, dx, dy } = drag;
    ghost.style.left = x - dx + 'px'; ghost.style.top = y - dy + 'px';
    const over = document.elementFromPoint(x, y)?.closest('.card');
    if (!over || over === card || over.parentNode !== grid || (state.settings.libGroup && over.dataset.lang !== card.dataset.lang)) return;
    const r = over.getBoundingClientRect(), cards = [...grid.children];
    // Yalnızca kartın ortasını geçince yer değiştir (titremeyi önler)
    const forward = cards.indexOf(over) > cards.indexOf(card), c = card.getBoundingClientRect();
    const sameRow = Math.abs(r.top - c.top) < 10;
    if (sameRow && (forward ? x < r.left + r.width * 0.35 : x > r.right - r.width * 0.35)) return;
    over[forward ? 'after' : 'before'](card);
  };
  const scrollEdge = () => {
    if (!drag) return;
    const e = 90, v = drag.y < e ? drag.y - e : drag.y > innerHeight - e ? drag.y - innerHeight + e : 0;
    if (v) { scrollBy(0, v / 6); place(); }
    drag.raf = requestAnimationFrame(scrollEdge);
  };
  const start = () => {
    const { card, x, y } = hold;
    hold = null;
    if (!card.isConnected) return;
    const before = [...new Set([...visibleBooks().map((b) => b.id), ...manualOrder()])];
    const r = card.getBoundingClientRect(), ghost = card.cloneNode(true);
    ghost.classList.add('ghost'); ghost.style.width = r.width + 'px';
    document.body.append(ghost); card.classList.add('held');
    drag = { card, ghost, x, y, dx: x - r.left, dy: y - r.top, before: lib.sort === 'manual' ? manualOrder() : before, was: [...grid.querySelectorAll('.card')].map((c) => c.dataset.id).join() };
    navigator.vibrate?.(15);
    place(); scrollEdge();
  };
  const end = async (keep) => {
    cancelHold();
    if (!drag) return;
    const { card, ghost, raf, before, was } = drag;
    drag = null; swallow = Date.now();
    cancelAnimationFrame(raf); ghost.remove(); card.classList.remove('held');
    const ids = [...grid.querySelectorAll('.card')].map((c) => c.dataset.id);
    if (!keep) drawGrid();
    else if (ids.join() !== was) { await saveOrder(ids, before); toast('Order saved'); }
  };
  grid.addEventListener('pointerdown', (e) => {
    const card = e.target.closest('.card');
    if (!card || drag || e.button || e.target.closest('.more')) return;
    cancelHold();
    hold = { card, x: e.clientX, y: e.clientY, timer: setTimeout(start, 420) };
  });
  document.addEventListener('pointermove', (e) => {
    if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > 9) cancelHold();
    if (drag) { drag.x = e.clientX; drag.y = e.clientY; place(); }
  });
  document.addEventListener('pointerup', () => end(true));
  document.addEventListener('pointercancel', () => end(false));
  document.addEventListener('touchmove', (e) => { if (drag) e.preventDefault(); }, { passive: false }); // sürüklerken sayfa kaymasın
  grid.addEventListener('contextmenu', (e) => { if (hold || drag || Date.now() - swallow < 600) e.preventDefault(); });
  grid.addEventListener('click', (e) => { if (Date.now() - swallow < 400) { e.stopPropagation(); e.preventDefault(); } }, true);
}

async function loadBooks() {
  state.books = (await Promise.all((await db.all('books')).map(applyMeta))).sort((a, b) => (b.progress?.at || b.added) - (a.progress?.at || a.added));
}

async function renderLibrary() {
  await loadBooks();
  $('#empty').hidden = state.books.length > 0;
  $('#lib-tools').hidden = !state.books.length;
  $('#stats-line').textContent = extras.statsLine();
  for (const b of state.books) {
    // Kapağı kaybolmuş/okunamayan kitaba addan yeni kapak yap
    if (!b.cover) { try { b.cover = await placeholderCover(b.title, b.author); if (b.cover) await saveCover(b.id, b.cover); } catch (e) { console.warn(e); } }
    try {
      const lp = JSON.parse(localStorage.getItem('prog:' + b.id) || 'null');
      if (lp && (!b.progress || lp.at > (b.progress.at || 0))) b.progress = lp;
    } catch {}
  }
  drawGrid();
  updateMini();
}

function drawGrid() {
  const grid = $('#grid');
  let list = visibleBooks(), lastLang = null;
  if (state.settings.libGroup) { // dil grupları: kitabı çok olan dil önce, grup içinde seçili sıra
    const n = {};
    for (const b of list) n[b.lang] = (n[b.lang] || 0) + 1;
    list = list.map((b, i) => [b, i]).sort(([a, i], [b, j]) => n[b.lang] - n[a.lang] || fmtLang(a.lang || '?').localeCompare(fmtLang(b.lang || '?')) || i - j).map(([b]) => b);
  }
  grid.replaceChildren();
  if (!list.length && state.books.length) grid.append(h('p', { class: 'muted' }, 'No books match.'));
  for (const b of list) {
    const pct = Math.round(b.progress?.pct || 0);
    if (state.settings.libGroup && b.lang !== lastLang) {
      lastLang = b.lang;
      grid.append(h('h3', { class: 'grid-head' }, fmtLang(b.lang || '?') + ' ', h('small', {}, String(list.filter((x) => x.lang === b.lang).length))));
    }
    grid.append(
      h('div', { class: 'card', 'data-id': b.id, 'data-lang': b.lang || '?' },
        h('button', { class: 'cover', onclick: () => (location.hash = '#/book/' + encodeURIComponent(b.id)) },
          h('img', { src: coverUrl(b), alt: b.title, onerror: (e) => fixCover(b.id, e.target) }),
          h('span', { class: 'lang' }, (b.lang || '?').toUpperCase()),
          pct > 0 ? h('div', { class: 'cbar' }, h('div', { style: `width:${pct}%` })) : null,
        ),
        h('div', { class: 'meta' },
          h('div', { class: 'meta-text' },
            h('b', {}, b.title),
            h('span', {}, [isDone(b) ? '✓ Finished' : pct ? `${pct}%` : 'New', b.author].filter(Boolean).join(' · ')),
          ),
          h('button', { class: 'more', 'aria-label': 'Options', onclick: () => bookMenu(b) }, '⋯'),
        ),
      ),
    );
  }
}

async function freshBook(b) {
  // Oynatıcıdaki kitap en güncel olanıdır; değilse veritabanından yeniden oku (eski kopyayla ilerlemeyi ezme)
  if (state.current?.id === b.id) return state.current;
  return (await applyMeta(await db.get('books', b.id))) || b;
}

function bookMenu(b) {
  const inPlayer = state.current?.id === b.id && !$('#v-player').hidden;
  openSheet(
    h('h3', {}, b.title),
    h('button', { class: 'sheet-btn primary', onclick: () => historySheet(b) }, '🕘 Listening history'),
    h('button', { class: 'sheet-btn', onclick: () => extras.bookmarksSheet(b) }, '🔖 Bookmarks'),
    inPlayer ? h('button', { class: 'sheet-btn', onclick: () => extras.searchSheet(b) }, '🔍 Search in book') : null,
    inPlayer ? h('button', { class: 'sheet-btn', onclick: () => voiceSheet() }, '🎙 Voice for this book') : null,
    inPlayer ? h('button', { class: 'sheet-btn', onclick: () => extras.readerSheet() }, 'Aa Text & appearance') : null,
    h('button', { class: 'sheet-btn', onclick: () => editBookSheet(b) }, '✎ Edit book details'),
    h('button', { class: 'sheet-btn', onclick: async () => {
      if (!confirm('Start this book from the beginning?')) return;
      const fb = await freshBook(b);
      const zero = { ch: 0, sent: 0, pct: 0, at: Date.now() };
      fb.progress = zero; await db.put('books', fb); await db.put('kv', zero, 'prog:' + fb.id);
      try { localStorage.setItem('prog:' + fb.id, JSON.stringify(zero)); } catch {}
      if (state.current?.id === fb.id) { await player.gotoChapter(0, false); }
      closeSheet(); renderLibrary(); toast('Will start from the beginning');
    } }, '↺ Start over'),
    h('button', { class: 'sheet-btn danger', onclick: async () => {
      if (!confirm(`Delete "${b.title}"? This cannot be undone.`)) return;
      if (state.current?.id === b.id) { player.stop(); state.current = null; }
      await db.del('books', b.id); await db.del('content', b.id); await db.delPrefix('audio', b.id + '|');
      await db.del('kv', 'prog:' + b.id); await db.del('kv', 'hist:' + b.id); await db.del('kv', 'bm:' + b.id); await deleteMeta(b.id); await deleteStudio(b.id);
      try { localStorage.removeItem('prog:' + b.id); localStorage.removeItem('hist:' + b.id); } catch {}
      closeSheet(); renderLibrary(); toast('Book deleted');
    } }, '🗑 Delete book'),
  );
}

/* ---------- Kitabın sesi: ayarlardaki motor veya stüdyo sesi (Kaggle) ---------- */
const kaggleCfg = () => (state.settings.kaggle = state.settings.kaggle || {});
const cleanChapters = async (id) => {
  if (state.current?.id === id && player.content) return player.content.chapters;
  const content = await db.get('content', id);
  return content ? cleanBook(content.chapters).chapters : null;
};
const studioSource = async (id) => {
  const book = await freshBook({ id }), chapters = await cleanChapters(id);
  return chapters && book.title ? { book, chapters } : null;
};
const hasStudio = async (id) => (await db.keys('kv')).some((k) => String(k).startsWith(`studio:${id}|`));

function kaggleFields(onReady) {
  const cfg = kaggleCfg();
  const key = h('input', { type: 'password', value: cfg.key || '', placeholder: 'KGAT_…', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const user = h('input', { type: 'text', value: cfg.user || '', placeholder: 'your Kaggle username', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const msg = h('small', { class: 'muted' }, 'Kaggle Settings › API › Generate New Token. The username is in your Kaggle profile address. The token stays on this phone and is sent only to Kaggle.');
  const btn = h('button', { class: 'sheet-btn primary', onclick: async () => {
    const c = { key: key.value.trim(), user: user.value.trim().replace(/^.*kaggle\.com\/|^@/, '').replace(/\/.*$/, '').toLowerCase() };
    if (!c.key) { toast('Paste the Kaggle token.'); return; }
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      let left = null;
      try { left = await gpuLeft(c); } catch (e) { if (e.status !== 429) throw e; } // 429: anahtar kabul edildi, yalnızca sık soruldu
      c.user = (await findUser(c)) || c.user;
      if (!c.user) { toast('Enter your Kaggle username too.', 5000); return; }
      Object.assign(cfg, c); await saveSettings(state.settings);
      toast(`✓ Kaggle connected as ${c.user}` + (left === null ? '' : ` · ${fmtDuration(left)} of free GPU time left this week`), 6000);
      onReady?.();
    } catch (e) { toast('⚠︎ ' + e.message, 8000); }
    finally { btn.disabled = false; btn.textContent = 'Connect Kaggle'; }
  } }, 'Connect Kaggle');
  return [h('label', { class: 'field' }, h('span', {}, 'Kaggle token'), key), h('label', { class: 'field' }, h('span', {}, 'Kaggle username'), user), msg, btn];
}

async function voiceSheet() {
  const b = state.current;
  if (!b) return;
  const kg = b.kg, ready = await hasStudio(b.id), engine = ENGINES[state.settings.engine || 'piper'].name;
  const running = kg?.state === 'running', auto = !!kg?.next;
  const all = ready ? await studioProgress(b, player.content.chapters) : [];
  const pctBook = bookPct(all);
  const pick = async (on) => {
    b.useStudio = on;
    await saveMeta(b.id, { useStudio: on });
    await player.applySettings(state.settings); renderReader(); updatePlayerUi(); highlight(true); closeSheet();
    toast(on ? '🎙 Studio voice selected' : `🔊 ${engine} selected`);
  };
  const waitLeft = running ? Math.max(0, waitSeconds(kg.audio, kg.voice) - (Date.now() - (kg.startAt || kg.at)) / 1000) : 0;
  const status = running ? (ready ? `${pctBook}% of the book is ready. ` : 'Not ready yet. ') + (kg.queued ? 'Waiting in the Kaggle queue for a free GPU.' : waitLeft > 60 ? `About ${fmtDuration(waitLeft)} left in this round.` : 'This round is almost done.')
    : auto ? `${pctBook}% of the book is ready. ` + (kg.wait ? 'The free Kaggle time of this week is used up. It continues by itself next week.' : 'The next round starts by itself.')
    : kg?.state === 'error' ? '⚠︎ ' + kg.error
    : ready ? (pctBook === 100 ? 'The whole book is ready' : `${pctBook}% of the book is ready`) : 'Not made yet';
  const option = (on, icon, name, sub, disabled) => h('button', { class: 'engine' + (on ? ' on' : ''), disabled, onclick: () => pick(icon === '🎙') },
    h('div', { class: 'ehead' }, h('b', {}, `${icon} ${name}`), on ? h('span', { class: 'badges' }, h('i', { class: 'ok' }, 'selected')) : null), h('small', {}, sub));
  openSheet(
    h('h3', {}, 'Voice for this book'),
    h('div', { class: 'engines' },
      option(!b.useStudio, '🔊', engine, 'The voice engine chosen in Settings'),
      option(!!b.useStudio, '🎙', 'Studio voice', status, !ready)),
    ready ? h('p', { class: 'muted' }, `Parts without studio voice are read by ${engine}.`) : null,
    ready ? h('button', { class: 'sheet-btn', onclick: () => studioListSheet(all) }, '☰ Chapters: ready and missing') : null,
    running || auto ? h('p', { class: 'muted' }, 'You can close the app. New audio is downloaded' + (auto ? ' and the next round is started' : '') + ' whenever Storyteller is open.') : null,
    running || auto ? h('button', { class: 'sheet-btn', onclick: async () => { closeSheet(); toast('Checking Kaggle…', 0); toast(await pollKaggle(true) || 'No new audio yet.', 5000); } }, '↻ Check now') : null,
    running || kg?.state === 'error' ? h('a', { class: 'sheet-btn', href: jobUrl(kg), target: '_blank', rel: 'noopener' }, running ? '↗ Open on Kaggle (to stop it)' : '↗ See what happened on Kaggle') : null,
    auto ? h('button', { class: 'sheet-btn', onclick: async () => {
      const fb = await freshBook(b); // indirme bu arada kaydı değiştirmiş olabilir
      if (fb.kg) { fb.kg.next = null; b.kg = fb.kg; await saveMeta(b.id, { kg: fb.kg }); }
      closeSheet(); toast(running ? 'It stops after this round.' : 'No new round will start.', 4000);
    } }, running ? '◼︎ Stop after this round' : '◼︎ Do not continue') : null,
    running || auto ? null : h('button', { class: 'sheet-btn primary', onclick: () => makeStudioSheet() }, ready || kg?.state === 'error' ? '🎙 Continue studio voice…' : '🎙 Make studio voice…'),
    h('button', { class: 'sheet-btn', onclick: () => { closeSheet(); location.hash = '#/settings'; } }, '⚙︎ Voice engine settings'),
    ready && !running ? h('button', { class: 'sheet-btn danger', onclick: async () => {
      if (!confirm('Delete all studio audio of this book from this phone?')) return;
      await deleteStudio(b.id); b.useStudio = false; b.kg = null; await saveMeta(b.id, { useStudio: false, kg: null });
      await player.applySettings(state.settings); renderReader(); updatePlayerUi(); highlight(true); closeSheet(); toast('Studio audio deleted');
    } }, '🗑 Delete studio audio') : null,
  );
}

const bookPct = (all) => { const t = all.reduce((n, c) => n + c.seconds, 0), r = all.reduce((n, c) => n + c.ready, 0); return r >= t ? 100 : Math.min(99, Math.floor(r / t * 100)); };

/** Hangi bölümlerin stüdyo sesi hazır, hangileri eksik */
function studioListSheet(all) {
  const left = all.reduce((n, c) => n + c.seconds - c.ready, 0), full = all.filter((c) => c.have === c.total).length;
  openSheet(
    h('h3', {}, `Studio voice: ${bookPct(all)}%`),
    h('p', { class: 'muted' }, `${full} of ${all.length} chapters are complete.` + (left > 0 ? ` About ${fmtDuration(left)} of audio is missing.` : '')),
    h('div', { class: 'chlist' }, all.map((c) => h('button', { class: 'chitem', onclick: () => { closeSheet(); player.gotoChapter(c.ch, true); } },
      h('span', { class: 'num' }, c.have === c.total ? '✓' : c.have ? `${Math.max(1, Math.floor(c.have / c.total * 100))}%` : '–'),
      h('span', {}, c.title, h('br'), h('small', { class: 'muted' }, c.have === c.total ? `Ready · ${fmtDuration(c.seconds)}` : c.have ? `${c.total - c.have} of ${c.total} parts missing` : `Missing · ${fmtDuration(c.seconds)}`))))),
  );
}

/** Onay ekranı: ne kadar ses, ne kadar bekleme. İş yalnızca buradaki düğmeyle başlar. */
async function makeStudioSheet() {
  const b = state.current;
  if (!kaggleSpeaks(b.lang || 'en')) { toast('The studio voice does not speak this language.', 5000); return; }
  if (!kaggleCfg().key || !kaggleCfg().user) {
    openSheet(h('h3', {}, 'Connect Kaggle (once)'), h('p', { class: 'muted' }, 'Kaggle makes the studio voice for free on your own account.'), ...kaggleFields(() => makeStudioSheet()));
    return;
  }
  const info = h('p', { class: 'muted' }, '…');
  let plan = null;
  const start = h('button', { class: 'sheet-btn primary', disabled: true, onclick: async () => {
    start.disabled = true; start.textContent = 'Starting…';
    try {
      const many = scope.value !== 'chapter';
      const kg = await startJob(b, plan, kaggleCfg(), many ? { scope: scope.value, ch: player.ch, remake: remake.checked } : null);
      if (state.current && state.current.id === b.id) state.current.kg = kg;
      closeSheet(); updatePlayerUi();
      toast(`🎙 Started on Kaggle. ${plan.skipped ? 'This round is ready' : 'Ready'} in about ${fmtDuration(waitSeconds(plan.seconds, plan.voice))}. You can close the app.`, 7000);
    } catch (e) { start.disabled = false; start.textContent = 'Start on Kaggle'; toast('⚠︎ ' + e.message, 9000); }
  } }, 'Start on Kaggle');
  const refresh = async () => {
    start.disabled = true;
    plan = await planJob(b, player.content.chapters, scope.value, player.ch, who.value, remake.checked);
    remakeRow.hidden = !plan.other;
    remakeText.textContent = `Also remake the ${plan.other} parts already made in another voice`;
    info.textContent = !plan.parts ? scope.value === 'chapter' ? 'Studio voice is already made for this chapter.' : 'Studio voice is already made for all of it.'
      : `${fmtDuration(plan.seconds + plan.skipped)} of audio is missing, about ${Math.ceil((plan.seconds + plan.skipped) * 0.0085)} MB on this phone. Parts you already have are not made again.`
        + (plan.skipped ? ` It is made in about ${Math.ceil((plan.seconds + plan.skipped) / plan.seconds)} rounds of ${fmtDuration(waitSeconds(plan.seconds, plan.voice))}. Each new round starts by itself when you open Storyteller. When the free time of the week is used up, it continues the next week.` : ` Ready in about ${fmtDuration(waitSeconds(plan.seconds, plan.voice))}.`);
    start.disabled = !plan.parts;
  };
  const scope = h('select', { onchange: refresh },
    h('option', { value: 'chapter' }, `This chapter: ${player.content.chapters[player.ch].title}`),
    player.ch ? h('option', { value: 'rest' }, 'From this chapter to the end') : null,
    h('option', { value: 'book' }, 'Whole book'));
  // Seslendirici: her kitap için hatırlanır, örneği dinlenebilir
  const demo = new Audio();
  const choices = narratorsFor(b.lang || 'en'), chosen = choices.some((n) => n.id === b.narrator) ? b.narrator : choices[0].id; // Türkçede ilk: net Türkçe ses
  const who = h('select', { onchange: () => { b.narrator = who.value; saveMeta(b.id, { narrator: who.value }).catch(() => {}); demo.pause(); play.textContent = '▶︎ Listen'; note.textContent = narrator(who.value).note; refresh(); } },
    choices.map((n) => h('option', { value: n.id, selected: n.id === chosen }, n.name)));
  const note = h('small', { class: 'muted' }, narrator(who.value).note);
  const play = h('button', { class: 'pill', type: 'button', onclick: () => {
    if (!demo.paused) { demo.pause(); play.textContent = '▶︎ Listen'; return; }
    player.pause(); demo.src = narrator(who.value).sample; play.textContent = '❚❚ Stop';
    demo.play().catch(() => { play.textContent = '▶︎ Listen'; toast('⚠︎ Could not play the sample.', 4000); });
  } }, '▶︎ Listen');
  demo.onended = () => { play.textContent = '▶︎ Listen'; };
  demo.ontimeupdate = () => { if (!play.isConnected || $('#sheet').hidden) demo.pause(); }; // pencere kapanınca sus
  const remake = h('input', { type: 'checkbox', onchange: () => refresh() }), remakeText = h('span', {});
  const remakeRow = h('label', { class: 'check-row', hidden: true }, remake, remakeText);
  const quota = h('p', { class: 'muted' });
  gpuLeft(kaggleCfg()).then((s) => (quota.textContent = `Free Kaggle GPU time left this week: ${fmtDuration(s)}`)).catch((e) => { if (e.status === 401) quota.textContent = '⚠︎ ' + e.message; });
  openSheet(
    h('h3', {}, 'Make studio voice'),
    h('label', { class: 'field' }, h('span', {}, b.title), scope),
    h('label', { class: 'field' }, h('span', {}, 'Narrator'), h('div', { class: 'who-row' }, who, play), note),
    remakeRow,
    info, quota,
    h('p', { class: 'muted' }, 'The text and the audio are kept private on your own Kaggle account.'),
    start,
  );
  refresh();
}

/** Son beklenmedik ses kesilmeleri (varsa) */
function gapNote() {
  let l = [];
  try { l = JSON.parse(localStorage.getItem('gaps') || '[]').filter((g) => Date.now() - g.at < 3 * 86400e3); } catch {}
  return l.length ? h('p', { class: 'muted center' }, 'Playback gaps: ' + l.map((g) => `${new Date(g.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} (${g.sec} s, ${g.why})`).join(' · ')) : null;
}

/** Süren Kaggle işlerini denetler; uygulama açıkken dakikada bir çalışır. */
let polling = false;
async function pollKaggle(manual = false) {
  if (polling || !navigator.onLine || !kaggleCfg().key) return manual ? 'Already checking…' : '';
  polling = true;
  let msg = '';
  try {
    const metas = Object.keys(localStorage).filter((k) => k.startsWith('meta:') && /"state":"(running|done|error)"/.test(localStorage.getItem(k)));
    for (const id of metas.map((k) => k.slice(5))) {
      const book = await freshBook({ id });
      const tidying = needsTidy(book.kg);
      if (!book.title || (book.kg?.state !== 'running' && !tidying && !book.kg?.next)) continue;
      try {
        const step = (t) => { if (manual) toast(t, 0); };
        const changed = await checkJob(book, kaggleCfg(), studioSource, step);
        // Bütün kitap istendiyse tur bitince kalanı kendiliğinden başlat
        let went = null;
        if (book.kg.next && book.kg.state !== 'running') {
          if (changed && state.current?.id === id) await player.refreshStudio();
          const src = await studioSource(id);
          went = await continueJob(book, src.chapters, kaggleCfg(), manual);
          if (went && state.current?.id === id) { state.current.kg = book.kg; updatePlayerUi(); }
          if (went) {
            const pct = bookPct(await studioProgress(src.book, src.chapters));
            msg = `🎙 “${book.title}”: ${pct}% of the book is ready. ` + { started: 'The next round has started.', waiting: 'The free Kaggle time of this week is used up. It continues by itself next week.', complete: 'Nothing is missing.', stopped: 'The last round made no audio, so it stopped.' }[went];
            if (!manual) toast(msg, 7000);
            continue;
          }
        }
        if (!changed) {
          if (Date.now() - (book.kg.linkAt || 0) < 600000) msg = 'New audio is waiting on Kaggle. The download starts in a few minutes.';
          continue;
        }
        msg = tidying ? `🎙 Studio voice of “${book.title}”: hiss between sentences removed.` : book.kg.state === 'done' ? `🎙 Studio voice of “${book.title}” is ready. Tap the voice button to choose it.`
          : book.kg.state === 'error' ? `⚠︎ Studio voice of “${book.title}”: ${book.kg.error}` : book.kg.queued ? `🎙 “${book.title}” is waiting in the Kaggle queue for a free GPU. It starts by itself.` : !book.kg.ready ? `🎙 Kaggle is working on “${book.title}”.` : `🎙 “${book.title}”: ${Math.floor(book.kg.ready / book.kg.total * 100)}% of this round is ready`;
        if (state.current?.id === id) { await player.refreshStudio(); updatePlayerUi(); }
        if (!manual) toast(msg, 7000);
      } catch (e) { console.warn(e); if (manual || (e.status === undefined || e.status === 401)) msg = '⚠︎ ' + e.message; }
    }
  } finally { polling = false; }
  return msg;
}
setInterval(() => { if (document.visibilityState === 'visible') pollKaggle(); }, 60000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pollKaggle(); });

/** Seçilen görseli kapak boyutuna küçültür. */
async function imageToCover(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const k = Math.min(1, 600 / img.naturalWidth);
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
    if (!blob) throw new Error();
    return blob;
  } catch { throw new Error('This image could not be opened.'); }
  finally { URL.revokeObjectURL(url); }
}

/** Kitap adı, yazar, dil ve kapak. Değişiklikler "Save" ile kaydedilir. */
function editBookSheet(b) {
  let cover = null, previewUrl = null;
  const title = h('input', { type: 'text', value: b.title, autocomplete: 'off', maxlength: 200 });
  const author = h('input', { type: 'text', value: b.author || '', autocomplete: 'off', maxlength: 200 });
  const langs = { ...(LANGS[b.lang] ? {} : { [b.lang]: b.lang }), ...LANGS };
  const lang = h('select', {}, Object.entries(langs).map(([k, v]) => h('option', { value: k, selected: k === b.lang }, v)));
  const img = h('img', { src: coverUrl(b), alt: 'Cover' });
  const setCover = (blob) => {
    cover = blob;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    img.src = previewUrl = URL.createObjectURL(blob);
  };
  const file = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async () => {
    if (!file.files[0]) return;
    try { setCover(await imageToCover(file.files[0])); } catch (e) { toast('⚠︎ ' + e.message, 5000); }
    file.value = '';
  } });
  // Kapağı kitabın kendi dosyasından al (dosya yeniden eklenmez, yalnızca kapağı okunur)
  const bookFile = h('input', { type: 'file', hidden: true, onchange: async () => {
    const f = bookFile.files[0];
    bookFile.value = '';
    if (!f) return;
    toast('Reading the cover…', 0);
    try {
      const res = await importFile(f);
      if (!res.ownCover) throw new Error('This file has no cover image.');
      setCover(await imageToCover(res.cover)); toast('Cover found. Tap Save to keep it.', 4000);
    } catch (e) { toast('⚠︎ ' + e.message, 6000); }
  } });
  const save = h('button', { class: 'sheet-btn primary', onclick: async () => {
    const name = title.value.trim();
    if (!name) { toast('Enter a title.'); title.focus(); return; }
    save.disabled = true;
    try {
      const fb = await freshBook(b);
      const newLang = fb.lang !== lang.value;
      const meta = { title: name, author: author.value.trim(), lang: lang.value };
      // Önce kalıcı küçük kayıtlar; büyük kitap kaydı yazılamasa da bilgiler korunur
      await saveMeta(fb.id, meta);
      if (cover) await saveCover(fb.id, cover);
      Object.assign(fb, meta, cover ? { cover } : null);
      await db.put('books', fb).catch((e) => console.warn(e));
      if (state.current?.id === fb.id) {
        if (newLang) await player.applySettings(state.settings);
        await player.refreshBookInfo();
        showBookInfo(fb);
        if (newLang) renderReader();
        updatePlayerUi();
      }
      closeSheet(); await renderLibrary(); toast('✓ Book details saved');
    } catch (e) { save.disabled = false; toast('⚠︎ ' + e.message, 5000); }
  } }, 'Save');
  openSheet(
    h('h3', {}, 'Edit book details'),
    h('div', { class: 'editcover' }, img, h('div', {},
      h('label', { class: 'sheet-btn' }, '🖼 Choose cover', file),
      h('button', { class: 'sheet-btn', onclick: async () => setCover(await placeholderCover(title.value.trim() || b.title, author.value.trim())) }, 'Make cover from title'),
      h('label', { class: 'sheet-btn' }, 'Get cover from book file (EPUB, PDF)', bookFile))),
    h('label', { class: 'field' }, h('span', {}, 'Title'), title),
    h('label', { class: 'field' }, h('span', {}, 'Author'), author),
    h('label', { class: 'field' }, h('span', {}, 'Book language (used for the voice)'), lang),
    save,
  );
}

async function historySheet(b) {
  let hist = [];
  if (state.current?.id === b.id) hist = player.history || [];
  else {
    try { hist = JSON.parse(localStorage.getItem('hist:' + b.id) || '[]'); } catch {}
    if (!hist.length) hist = (await db.get('kv', 'hist:' + b.id)) || [];
  }
  const fmt = (t) => new Date(t).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });
  openSheet(
    h('h3', {}, 'Listening history'),
    hist.length ? h('p', { class: 'muted' }, 'Saved each time playback stops. Tap one to continue from there.')
      : h('p', { class: 'muted' }, 'No history yet. It fills up as you pause, change chapters or close the app.'),
    h('div', { class: 'chlist' }, hist.map((e) => h('button', { class: 'chitem hist', onclick: () => goTo(b, e.ch, e.sent, e.cv || 0) },
      h('span', { class: 'num' }, `${Math.round(e.pct || 0)}%`),
      h('span', {}, h('b', {}, `Ch ${e.ch + 1} · ${fmt(e.at)}`), h('br'), h('small', { class: 'muted' }, `“${e.text}…”`)),
    ))),
  );
}

/** İçe aktarılan kitabı kütüphaneye yazar. */
async function saveBook(res, extra = {}) {
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random())).replace(/\|/g, '');
  const chapterChars = res.chapters.map((c) => c.paragraphs.reduce((n, p) => n + p.length + 1, 0));
  await db.put('content', { id, chapters: res.chapters });
  await db.put('books', {
    id, title: res.title, author: res.author, lang: res.lang, format: res.format, cover: res.cover,
    added: Date.now(), chapterTitles: res.chapters.map((c) => c.title), chapterChars,
    totalChars: chapterChars.reduce((a, b) => a + b, 0), progress: null, ...extra,
  });
  await loadBooks();
}

const discover = initDiscover({ h, toast, state, saveBook, openBook: (id) => (location.hash = '#/book/' + encodeURIComponent(id)) });

$('#file').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  for (const f of files) {
    try {
      toast(`Adding ${f.name}…`, 0);
      const res = await importFile(f, (m) => toast(`${f.name}: ${m}`, 0));
      await saveBook(res);
      toast(`✓ Added ${res.title} (${res.chapters.length} chapters, ${fmtLang(res.lang)})`);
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
  if ($('#mini-cover').getAttribute('src') !== coverUrl(b)) $('#mini-cover').src = coverUrl(b);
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
    const book = await applyMeta(await db.get('books', id));
    const content = await db.get('content', id);
    if (!book || !content) { toast('Book not found'); location.hash = '#/'; return; }
    state.current = book;
    await player.open(book, content, state.settings);
  }
  const b = state.current;
  showBookInfo(b);
  renderReader();
  updatePlayerUi();
  highlight(true);
}

function showBookInfo(b) {
  $('#p-title').textContent = b.title;
  $('#p-author').textContent = b.author || fmtLang(b.lang);
  $('#p-cover').src = coverUrl(b);
}

function renderReader() {
  const r = $('#reader');
  const chap = player.content.chapters[player.ch];
  const frag = document.createDocumentFragment();
  // Bölümün ilk paragrafı zaten başlıksa onu başlık olarak göster (iki kez yazma)
  const titleInText = (chap.paragraphs[0] || '').trim() === chap.title.trim();
  if (!titleInText) frag.append(h('h2', { class: 'ch-title' }, chap.title));
  let p = null, lastP = -1;
  player.sentences.forEach((s, i) => {
    if (s.scene) { frag.append(h('p', { class: 'scene' }, '✦ ✦ ✦')); lastP = s.p; p = null; return; }
    if (s.p !== lastP || !p) { p = s.p === 0 && titleInText ? h('h2', { class: 'ch-title' }) : h('p'); frag.append(p); lastP = s.p; }
    p.append(h('span', { class: 's' + (s.dlg ? ' dlg' : ''), 'data-i': i }, s.t), ' ');
  });
  if (player.ch + 1 < player.content.chapters.length) {
    frag.append(h('button', { class: 'next-ch', onclick: () => player.gotoChapter(player.ch + 1) }, `Next chapter: ${player.content.chapters[player.ch + 1].title} ›`));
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
  const left = player.timeLeft();
  $('#p-pct').textContent = player.finished ? '✓ Finished · 100%'
    : `${pct.toFixed(1)}% · ${fmtDuration(left.chapter)} left in chapter · ${fmtDuration(left.book)} in book`;
  $('#pbar-fill').style.width = pct + '%';
  $('#c-speed').textContent = `${player.speed}×`;
  const eng = ENGINES[state.settings.engine || 'piper'];
  $('#p-engine').textContent = player.onStudio ? '🎙 Studio voice' : `🔊 ${eng.name}`;
  const prep = $('#c-prepare');
  prep.hidden = eng.id === 'system' || player.engine?.id === 'studio';
  $('#c-words').classList.toggle('on', state.wordMode);
  updateMini();
}

player.addEventListener('state', updatePlayerUi);
player.addEventListener('chunk', () => { highlight(); updatePlayerUi(); });
player.addEventListener('chapter', () => { if (!$('#v-player').hidden) renderReader(); updatePlayerUi(); $('#c-prepare').textContent = '⬇︎ Prepare chapter'; });
player.addEventListener('waiting', (e) => {
  $('#c-play').classList.toggle('busy', e.detail);
  $('#waiting-bar').hidden = !e.detail;
});
player.addEventListener('error', (e) => toast('⚠︎ ' + e.detail, 7000));
player.addEventListener('notice', (e) => toast(e.detail, 5000));
player.addEventListener('finished', () => toast('📕 The end!', 5000));
player.addEventListener('download', (e) => {
  const p = e.detail;
  if (p?.total) $('#waiting-text').textContent = `Downloading voice model (first time) ${Math.round((p.loaded / p.total) * 100)}%`;
});
player.addEventListener('prepare', (e) => {
  const { done, total, finished } = e.detail;
  const b = $('#c-prepare');
  if (finished) b.textContent = '✓ Chapter ready';
  else if (done < total) b.textContent = `⬇︎ Preparing ${done}/${total}`;
  else b.textContent = '⬇︎ Prepare chapter';
});
player.addEventListener('sleep', (e) => {
  $('#c-sleep').textContent = e.detail === 'chapter' ? '☾ End of chapter' : e.detail ? '☾ ' + Math.ceil((e.detail - Date.now()) / 60000) + ' min' : '☾ Sleep';
  if (e.detail === null) $('#c-sleep').classList.remove('on'); else $('#c-sleep').classList.add('on');
});
player.addEventListener('sleeptick', (e) => { $('#c-sleep').textContent = '☾ ' + Math.ceil(e.detail / 60000) + ' min'; });

$('#c-play').onclick = () => player.toggle();
$('#c-back').onclick = () => player.seekSeconds(-30);
$('#c-fwd').onclick = () => player.seekSeconds(30);
$('#p-engine').onclick = () => voiceSheet();
$('#c-prepare').onclick = () => {
  if (player.preparing) return;
  toast('Preparing the chapter in the background. Once done, it plays without gaps even with the screen locked.', 4500);
  player.prepareChapter();
};
$('#c-words').onclick = () => {
  state.wordMode = !state.wordMode;
  $('#reader').classList.toggle('word-mode', state.wordMode);
  updatePlayerUi();
  toast(state.wordMode ? 'Word mode on: tap a word' : 'Word mode off');
};

$('#c-speed').onclick = () => {
  const speeds = [0.75, 0.85, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2];
  const val = h('b', {}, player.speed + '×');
  openSheet(h('h3', {}, 'Reading speed'), h('div', { class: 'pills' }, speeds.map((s) =>
    h('button', { class: 'pill' + (player.speed === s ? ' on' : ''), onclick: () => { player.setSpeed(s); closeSheet(); } }, s + '×'))),
    h('label', { class: 'row' }, h('span', {}, 'Fine tune'), val),
    h('input', { type: 'range', min: 0.5, max: 2.5, step: 0.05, value: player.speed,
      oninput: (e) => { val.textContent = Number(e.target.value) + '×'; }, onchange: (e) => player.setSpeed(Number(e.target.value)) }),
    h('p', { class: 'muted' }, 'Saved for this book only.'));
};

$('#c-sleep').onclick = () => {
  const opts = [[0, 'Off'], [10, '10 min'], [15, '15 min'], [30, '30 min'], [45, '45 min'], [60, '60 min'], ['chapter', 'End of chapter']];
  openSheet(h('h3', {}, 'Sleep timer'), h('div', { class: 'pills' }, opts.map(([v, l]) =>
    h('button', { class: 'pill', onclick: () => { player.setSleep(v); closeSheet(); toast(v ? `Sleep: ${l}` : 'Sleep timer off'); } }, l))));
};

$('#c-chapters').onclick = () => {
  const list = h('div', { class: 'chlist' }, player.content.chapters.map((c, i) =>
    h('button', { class: 'chitem' + (i === player.ch ? ' on' : ''), onclick: () => { closeSheet(); player.gotoChapter(i); } },
      h('span', { class: 'num' }, i + 1), h('span', {}, c.title))));
  openSheet(h('h3', {}, 'Chapters'), list);
  requestAnimationFrame(() => list.querySelector('.on')?.scrollIntoView({ block: 'center' }));
};

$('#c-bookmark').onclick = () => extras.bookmarksSheet(state.current);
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
      h('button', { class: 'sheet-btn primary', onclick: () => { closeSheet(); player.jumpToSentence(i, true); } }, '▶︎ Read from here'),
      h('button', { class: 'sheet-btn', onclick: () => { closeSheet(); extras.addBookmark(i); } }, '🔖 Bookmark'),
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
    btn.disabled = true; out.textContent = 'Translating…';
    try { out.textContent = (await translate(sentence, lang, target)).main || '—'; } catch (err) { out.textContent = err.message; }
  } }, `Translate sentence (${fmtLang(target)})`);
  return h('div', {}, btn, out);
}

async function wordSheet(word, sentence, sentIdx, lang, target) {
  const trans = h('div', { class: 'trans big' }, 'Translating…');
  const alts = h('div', { class: 'alts' });
  let translation = '';
  const saved = await db.get('words', wordId(lang, word));
  const saveBtn = h('button', { class: 'sheet-btn primary', onclick: async () => {
    await saveWord({ word, lang, translation, sentence, bookId: player.book.id, bookTitle: player.book.title });
    saveBtn.textContent = '✓ Saved'; saveBtn.disabled = true;
  } }, saved ? '✓ Already saved (save again)' : '＋ Save to word list');
  openSheet(
    h('div', { class: 'wordhead' }, h('b', {}, word), h('small', {}, fmtLang(lang))),
    trans, alts,
    h('p', { class: 'quote small' }, sentence),
    saveBtn,
    h('div', { class: 'links' }, externalLinks(word, lang, target).map((l) => h('a', { href: l.url, target: '_blank', rel: 'noopener' }, l.name))),
    h('button', { class: 'sheet-btn', onclick: () => { closeSheet(); player.jumpToSentence(sentIdx, true); } }, '▶︎ Read from this sentence'),
  );
  if (lang === target) { trans.textContent = 'Translation language is the same as the book (Settings › Word mode).'; trans.classList.remove('big'); return; }
  try {
    const r = await translate(word.toLowerCase(), lang, target);
    translation = r.main;
    trans.textContent = r.main || '—';
    alts.textContent = r.alts.length ? 'Also: ' + r.alts.join(', ') : '';
  } catch (err) { trans.textContent = err.message; }
}

/* ================= Kelime defteri ================= */
async function renderWords() {
  const words = await allWords();
  const langs = [...new Set(words.map((w) => w.lang))];
  const sel = $('#w-lang');
  const cur = sel.value || 'all';
  sel.replaceChildren(h('option', { value: 'all' }, 'All languages'), ...langs.map((l) => h('option', { value: l, selected: l === cur }, fmtLang(l))));
  sel.onchange = renderWords;
  const list = words.filter((w) => sel.value === 'all' || w.lang === sel.value);
  $('#w-count').textContent = `${list.length} words`;
  $('#w-practice').hidden = !list.length;
  $('#w-practice').onclick = () => extras.practice(sel.value);
  const box = $('#w-list');
  box.replaceChildren();
  if (!list.length) box.append(h('p', { class: 'muted' }, 'No words yet. Turn on "Aa Words" in the player and tap a word.'));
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
    const file = new File([blob], 'words.csv', { type: 'text/csv' });
    if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: 'Words' }); return; } catch {} }
    const a = h('a', { href: URL.createObjectURL(blob), download: 'words.csv' }); a.click();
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
let testReady = null; // üretilmiş ama iOS'un çaldırmadığı test sesi
async function renderSettings() {
  testReady = null;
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
          e.lockScreen ? h('i', { class: 'ok' }, '🔒 lock screen') : h('i', { class: 'warn' }, 'stops when locked'),
          id === 'piper' || id === 'system' ? h('i', { class: 'ok' }, 'free') : id === 'azure' ? h('i', { class: 'ok' }, 'free tier') : h('i', {}, 'key needed'))),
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
      field('Azure Speech key', 'key', 'password'),
      field('Region', 'region', 'text', 'westeurope'),
      h('label', { class: 'row' }, h('span', {}, 'Emotion styles (voices marked 🎭)'),
        h('input', { type: 'checkbox', checked: cfg.styles !== false, onchange: async (e) => { cfg.styles = e.target.checked; await save(); } })),
      h('small', { class: 'muted' }, 'Create a free (F0) "Speech" resource in the Azure portal and enter its key and region here. Step-by-step guide in the README.'),
    );
  } else if (engId === 'openai') {
    cfgBox.append(field('OpenAI API key', 'key', 'password'), field('Model', 'model', 'text', 'gpt-4o-mini-tts'), toneField(cfg, save));
  } else if (engId === 'eleven') {
    cfgBox.append(field('ElevenLabs API key', 'key', 'password'), field('Model', 'model', 'text', 'eleven_multilingual_v2'));
  } else if (engId === 'gemini') {
    cfgBox.append(field('Gemini API key (AI Studio)', 'key', 'password'), field('Model', 'model', 'text', 'gemini-3.8-flash-tts'), toneField(cfg, save));
  } else if (engId === 'piper') {
    cfgBox.append(h('small', { class: 'muted' }, 'Voices are downloaded once from Hugging Face and stay on the phone. The first read may take a few seconds.'));
  } else if (engId === 'system') {
    cfgBox.append(h('small', { class: 'muted' }, 'For a better voice: iPhone Settings › Accessibility › Spoken Content › Voices › pick the language › download an "Enhanced" or "Premium" voice. It shows with ★ in the list.'));
  }
  if (eng.needs?.length) cfgBox.append(h('small', { class: 'muted' }, '🔐 The key is stored only on this phone and sent directly to that service.'));

  // Ses seçimi
  const langSel = h('select', { onchange: (e) => { settingsLang = e.target.value; renderSettings(); } },
    Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === settingsLang }, v)));
  const vkey = eng.multilingual ? '*' : settingsLang;
  s.voices = s.voices || {};
  s.voices[engId] = s.voices[engId] || {};
  const pref = s.voices[engId][vkey] = s.voices[engId][vkey] || {};
  const mainSel = h('select', { disabled: true }, h('option', {}, 'Loading…'));
  const dlgSel = h('select', { disabled: true }, h('option', {}, 'Loading…'));
  const voiceMsg = h('small', { class: 'muted' });
  const testBtn = h('button', { class: 'sheet-btn primary', onclick: () => testVoice(engId, settingsLang, testBtn) }, '▶︎ Test voice');
  const voiceBox = h('div', { class: 'card-box' },
    eng.multilingual ? h('small', { class: 'muted' }, 'This engine reads every language with the same voice. Test sentence language:') : h('small', { class: 'muted' }, 'Voice choices are saved per language. Language:'),
    langSel,
    h('label', { class: 'field' }, h('span', {}, 'Narrator voice'), mainSel),
    engId === 'gemini' ? null : h('label', { class: 'field' }, h('span', {}, 'Dialogue voice (characters)'), dlgSel),
    voiceMsg, testBtn);

  // Diğer
  const targetSel = h('select', { onchange: async (e) => { s.targetLang = e.target.value; await saveSettings(s); } },
    Object.entries(LANGS).map(([k, v]) => h('option', { value: k, selected: k === (s.targetLang || 'tr') }, v)));
  const storageInfo = h('small', { class: 'muted' }, '…');
  navigator.storage?.estimate?.().then((est) => {
    storageInfo.textContent = `Storage used: ${(est.usage / 1048576).toFixed(0)} MB`;
  }).catch(() => {});

  body.replaceChildren(
    h('h3', {}, 'Voice engine'), engineList,
    h('h3', {}, eng.name + ' settings'), cfgBox,
    h('h3', {}, 'Voice'), voiceBox,
    h('h3', {}, 'Studio voice (Kaggle)'), h('div', { class: 'card-box' }, ...kaggleFields()),
    h('h3', {}, 'Playback'),
    h('div', { class: 'card-box' },
      h('label', { class: 'row' }, h('span', {}, 'Pause when car / Bluetooth / headphones disconnect'),
        h('input', { type: 'checkbox', checked: s.pauseOnDeviceChange !== false, onchange: async (e) => { s.pauseOnDeviceChange = e.target.checked; await saveSettings(s); } })),
      h('label', { class: 'row' }, h('span', {}, 'Smart rewind: go back a few seconds after a long pause'),
        h('input', { type: 'checkbox', checked: s.smartRewind !== false, onchange: async (e) => { s.smartRewind = e.target.checked; await saveSettings(s); } }))),
    h('h3', {}, 'Word mode'),
    h('div', { class: 'card-box' }, h('label', { class: 'field' }, h('span', {}, 'Translate to'), targetSel)),
    h('h3', {}, 'Storage'),
    h('div', { class: 'card-box' }, storageInfo,
      h('button', { class: 'sheet-btn', onclick: async () => { await db.clear('audio'); toast('Audio cache cleared'); renderSettings(); } }, 'Clear audio cache'),
      engId === 'piper' ? h('button', { class: 'sheet-btn', onclick: async () => {
        try { const t = await loadVits(); await t.flush(); toast('Downloaded Piper voices deleted'); } catch (e) { toast(e.message); }
      } }, 'Delete downloaded Piper voices') : null),
    gapNote(),
    h('p', { class: 'muted center' }, 'Storyteller v1.12.1 · books and keys stay on this device'),
  );

  // Ses listesini doldur
  try {
    const voices = await eng.voices(settingsLang, cfg);
    if (!voices.length) {
      voiceMsg.textContent = eng.needs?.length && !cfg.key ? 'Enter the API key first.'
        : engId === 'azure' && !cfg.region ? 'Enter the region first (e.g. westeurope).'
        : engId === 'system' ? 'No iPhone voice for this language. Download one in iPhone Settings › Accessibility › Spoken Content › Voices.'
        : 'No voices found for this language.';
      mainSel.replaceChildren(h('option', {}, '—'));
      dlgSel.replaceChildren(h('option', {}, '—'));
      return;
    }
    mainSel.replaceChildren(...voices.map((v) => h('option', { value: v.id, selected: v.id === pref.main }, v.name)));
    if (!pref.main) mainSel.selectedIndex = Math.max(0, voices.findIndex((v) => /medium/.test(v.id)));
    dlgSel.replaceChildren(h('option', { value: '' }, 'Same as narrator'), ...voices.map((v) => h('option', { value: v.id, selected: v.id === pref.dlg }, v.name)));
    mainSel.disabled = dlgSel.disabled = false;
    mainSel.onchange = async () => { pref.main = mainSel.value; await save(); };
    dlgSel.onchange = async () => { pref.dlg = dlgSel.value || undefined; await save(); };
    if (!pref.main) { pref.main = mainSel.value; await saveSettings(s); }
  } catch (err) {
    voiceMsg.textContent = '⚠︎ ' + err.message;
    voiceMsg.style.color = '#ff9a8a';
    mainSel.replaceChildren(h('option', {}, '—'));
    dlgSel.replaceChildren(h('option', {}, '—'));
  }
}

function toneField(cfg, save) {
  return h('label', { class: 'field' }, h('span', {}, 'Narration style (instructions)'),
    h('textarea', { rows: 4, onchange: async (e) => { cfg.tone = e.target.value.trim(); await save(); } }, cfg.tone || DEFAULT_TONE));
}

const testAudio = new Audio();
const testSilence = URL.createObjectURL(silentWav(500));

/**
 * iOS sesi yalnızca dokunma anında başlatır. Yavaş motorlarda (Piper, OpenAI, Gemini…) ses hazır olduğunda
 * dokunma izni çoktan bitmiş olur; bu yüzden aynı ses öğesini dokunma anında sessizlikle açıp canlı tutuyoruz.
 */
async function testVoice(engId, lang, btn) {
  const eng = ENGINES[engId];
  const s = state.settings;
  if (player.playing) player.pause();
  if (testReady) {
    const url = testReady; testReady = null;
    btn.textContent = '▶︎ Test voice';
    testAudio.loop = false; testAudio.src = url;
    testAudio.play().catch((e) => toast('⚠︎ ' + e.message, 6000));
    return;
  }
  const ctx = { cfg: s[engId] || {}, voice: { ...voicePrefs(s, engId, lang) }, lang, speed: s.speed || 1,
    onDownload: (p) => { if (p?.total) btn.textContent = `Downloading voice ${Math.round((p.loaded / p.total) * 100)}%`; } };
  const chunk = { text: SAMPLES[lang] || SAMPLES.en, dlg: false, pauseAfter: 0 };
  btn.disabled = true; btn.textContent = 'Preparing…';
  let label = '▶︎ Test voice';
  try {
    if (eng.speak) {
      // await yok: konuşma dokunma anında başlamalı. Boşuna cancel() da iOS'ta sonraki konuşmayı yutabiliyor.
      if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
      await eng.speak(chunk, ctx);
    } else {
      testAudio.loop = true; testAudio.src = testSilence; testAudio.playbackRate = 1;
      testAudio.play().catch(() => {});
      if (!ctx.voice.main) ctx.voice.main = (await eng.voices(lang, ctx.cfg))[0]?.id;
      const url = URL.createObjectURL(await eng.synth(chunk, ctx));
      testAudio.loop = false; testAudio.src = url; testAudio.playbackRate = ctx.speed;
      try { await testAudio.play(); } catch (e) {
        if (e.name !== 'NotAllowedError') throw e;
        testReady = url; label = '▶︎ Ready: tap to listen';
      }
    }
  } catch (err) { testAudio.loop = false; testAudio.pause(); toast('⚠︎ ' + err.message, 9000); }
  btn.disabled = false; btn.textContent = label;
}

/* ---------- Uygulamadan çıkarken kaydet ---------- */
const flush = () => { if (player.book) { player.saveProgress(); player.addHistory(); } };
window.addEventListener('pagehide', flush);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

/* ================= Başlangıç ================= */
(async function init() {
  state.settings = await getSettings();
  if (!state.settings.engine) { state.settings.engine = 'piper'; state.settings.targetLang = 'tr'; state.settings.speed = 1; await saveSettings(state.settings); }
  lib.sort = $('#lib-sort').value = state.settings.libSort || 'recent';
  showGroupPill();
  extras.applyReader();
  route();
  setTimeout(() => pollKaggle(), 2500);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
