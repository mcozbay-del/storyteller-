// Ek özellikler: yer imleri, kitapta arama, okuma görünümü, kelime kartları, dinleme istatistikleri.
import { db, saveSettings } from './db.js';
import { buildModel } from './text.js';
import { allWords } from './dict.js';
import { listeningStats, fmtDuration } from './stats.js';

const DAY = 86400000;
const BOX_DAYS = [0, 1, 3, 7, 16, 35]; // Leitner kutuları

export function initExtras({ h, openSheet, closeSheet, toast, state, player, goTo, fmtLang, onStats }) {
  /* ---------- Yer imleri ---------- */
  const bmKey = (id) => 'bm:' + id;
  const getBookmarks = async (id) => (await db.get('kv', bmKey(id))) || [];

  async function addBookmark(sent = player.currentSentence()) {
    // Bekleme sırasında bölüm değişebilir: konumu hemen yakala
    const id = player.book.id;
    const entry = { cv: 1, id: Date.now(), ch: player.ch, sent, at: Date.now(), pct: player.progressPct(),
      title: player.content.chapters[player.ch].title, text: (player.sentences[sent]?.t || '').slice(0, 160) };
    const list = await getBookmarks(id);
    if (list.some((b) => b.ch === entry.ch && b.sent === entry.sent)) { toast('Already bookmarked'); return; }
    list.push(entry);
    await db.put('kv', list, bmKey(id));
    toast('🔖 Bookmark added');
  }

  async function bookmarksSheet(b) {
    const list = (await getBookmarks(b.id)).sort((x, y) => x.ch - y.ch || x.sent - y.sent);
    const save = () => db.put('kv', list, bmKey(b.id));
    openSheet(
      h('h3', {}, 'Bookmarks'),
      state.current?.id === b.id
        ? h('button', { class: 'sheet-btn primary', onclick: async () => { await addBookmark(); bookmarksSheet(b); } }, '＋ Bookmark this moment') : null,
      list.length ? null : h('p', { class: 'muted' }, 'No bookmarks yet. You can also tap a sentence and choose “Bookmark”.'),
      h('div', { class: 'chlist' }, list.map((e) => h('div', { class: 'bmrow' },
        h('button', { class: 'chitem', onclick: () => goTo(b, e.ch, e.sent, e.cv || 0) },
          h('span', {}, h('b', {}, `Ch ${e.ch + 1} · ${e.title}`),
            h('small', { class: 'serif muted' }, `“${e.text}”`),
            e.note ? h('small', { class: 'bmnote' }, '✎ ' + e.note) : null)),
        h('button', { class: 'more', 'aria-label': 'Note', onclick: async () => {
          const n = prompt('Note', e.note || '');
          if (n === null) return;
          e.note = n.trim(); await save(); bookmarksSheet(b);
        } }, '✎'),
        h('button', { class: 'more', 'aria-label': 'Delete bookmark', onclick: async () => {
          list.splice(list.indexOf(e), 1); await save(); bookmarksSheet(b);
        } }, '✕')))),
    );
  }

  /* ---------- Kitapta arama ---------- */
  function searchSheet(b) {
    const MAX = 80;
    const out = h('div', { class: 'chlist' });
    const info = h('p', { class: 'muted' }, 'Type at least 2 letters.');
    let timer;
    const run = (q) => {
      const lang = b.lang || 'en';
      const low = (s) => s.toLocaleLowerCase(lang);
      const needle = low(q.trim());
      out.replaceChildren();
      if (needle.length < 2) { info.textContent = 'Type at least 2 letters.'; return; }
      let n = 0;
      outer: for (const [ch, c] of player.content.chapters.entries()) {
        let model = null; // cümlelere bölme pahalı: yalnızca eşleşen bölümde
        for (const [p, par] of c.paragraphs.entries()) {
          if (!low(par).includes(needle)) continue;
          model = model || buildModel(c, lang);
          for (const [i, s] of model.entries()) {
            if (s.p !== p) continue;
            const at = low(s.t).indexOf(needle);
            if (at < 0) continue;
            const from = Math.max(0, at - 40);
            out.append(h('button', { class: 'chitem', onclick: () => goTo(b, ch, i) },
              h('span', { class: 'num' }, ch + 1),
              h('span', { class: 'serif' }, (from ? '…' : '') + s.t.slice(from, at), h('mark', {}, s.t.slice(at, at + needle.length)),
                s.t.slice(at + needle.length, at + needle.length + 70))));
            if (++n >= MAX) break outer;
          }
        }
      }
      info.textContent = n >= MAX ? `First ${MAX} results` : `${n} result${n === 1 ? '' : 's'}`;
    };
    const input = h('input', { type: 'search', placeholder: 'Search in this book', autocomplete: 'off', autocapitalize: 'off',
      oninput: () => { clearTimeout(timer); timer = setTimeout(() => run(input.value), 250); } });
    openSheet(h('h3', {}, 'Search'), input, info, out);
    input.focus();
  }

  /* ---------- Okuma görünümü ---------- */
  function applyReader() {
    const r = state.settings.reader || {};
    const el = document.getElementById('reader');
    el.dataset.theme = r.theme || 'dark';
    el.dataset.font = r.font || 'serif';
    el.style.fontSize = (r.size || 19) + 'px';
    el.style.lineHeight = r.line || 1.7;
  }
  function readerSheet() {
    const r = state.settings.reader = state.settings.reader || {};
    const set = async (k, v) => { r[k] = v; applyReader(); await saveSettings(state.settings); };
    const pills = (k, def, opts) => h('div', { class: 'pills' }, opts.map(([v, l]) =>
      h('button', { class: 'pill' + ((r[k] || def) === v ? ' on' : ''), onclick: async () => { await set(k, v); readerSheet(); } }, l)));
    openSheet(
      h('h3', {}, 'Text & appearance'),
      h('label', { class: 'field' }, h('span', {}, 'Text size'),
        h('input', { type: 'range', min: 15, max: 32, step: 1, value: r.size || 19, oninput: (e) => set('size', Number(e.target.value)) })),
      h('p', { class: 'muted' }, 'Page colour'), pills('theme', 'dark', [['dark', 'Dark'], ['black', 'Black'], ['sepia', 'Sepia'], ['light', 'Light']]),
      h('p', { class: 'muted' }, 'Font'), pills('font', 'serif', [['serif', 'Serif'], ['sans', 'Sans']]),
      h('p', { class: 'muted' }, 'Line spacing'), pills('line', 1.7, [[1.45, 'Tight'], [1.7, 'Normal'], [2, 'Wide']]),
    );
  }

  /* ---------- Kelime kartları (aralıklı tekrar) ---------- */
  async function practice(lang) {
    const now = Date.now();
    const words = (await allWords()).filter((w) => w.translation && (lang === 'all' || w.lang === lang));
    const queue = words.filter((w) => (w.due || 0) <= now).sort((a, b) => (a.due || 0) - (b.due || 0)).slice(0, 20);
    if (!queue.length) {
      const next = Math.min(...words.map((w) => w.due || 0));
      toast(words.length ? `All done for now. Next cards: ${new Date(next).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short' })}`
        : 'Save some words with a translation first.', 4500);
      return;
    }
    const total = queue.length;
    let known = 0;
    const next = () => {
      const w = queue[0];
      if (!w) {
        openSheet(h('h3', {}, '🎉 Finished'), h('p', { class: 'muted' }, `${total} words practised. Words you know come back later, the others sooner.`),
          h('button', { class: 'sheet-btn primary', onclick: closeSheet }, 'Done'));
        return;
      }
      const answer = async (ok) => {
        queue.shift();
        w.box = ok ? Math.min((w.box || 0) + 1, BOX_DAYS.length - 1) : 0;
        w.due = ok ? Date.now() + BOX_DAYS[w.box] * DAY : Date.now();
        await db.put('words', w);
        if (ok) known++; else queue.push(w);
        next();
      };
      const back = h('div', { hidden: true },
        h('div', { class: 'trans big center' }, w.translation),
        h('div', { class: 'two' },
          h('button', { class: 'sheet-btn', onclick: () => answer(false) }, '↺ Again'),
          h('button', { class: 'sheet-btn primary', onclick: () => answer(true) }, '✓ I knew it')));
      const reveal = h('button', { class: 'sheet-btn primary', onclick: () => { back.hidden = false; reveal.hidden = true; } }, 'Show answer');
      openSheet(h('p', { class: 'muted center' }, `${known + 1} / ${total} · ${fmtLang(w.lang)}`),
        h('div', { class: 'flash' }, w.word),
        w.sentence ? h('p', { class: 'quote small' }, w.sentence) : null, reveal, back);
    };
    next();
  }

  /* ---------- Dinleme istatistikleri ---------- */
  const goal = () => state.settings.dailyGoal || 30;
  function statsLine() {
    const s = listeningStats();
    return `🎧 ${fmtDuration(s.today)} of ${goal()} min today` + (s.streak ? ` · 🔥 ${s.streak} day${s.streak > 1 ? 's' : ''}` : '');
  }
  function statsSheet() {
    const s = listeningStats();
    const row = (l, v) => h('div', { class: 'row' }, h('span', {}, l), h('b', {}, v));
    openSheet(
      h('h3', {}, 'Listening stats'),
      row('Today', `${fmtDuration(s.today)} of ${goal()} min`),
      row('Last 7 days', fmtDuration(s.week)),
      row('Streak', `${s.streak} day${s.streak === 1 ? '' : 's'}`),
      row('Total', fmtDuration(s.total)),
      h('p', { class: 'muted' }, 'Daily goal'),
      h('div', { class: 'pills' }, [10, 20, 30, 45, 60, 90].map((m) => h('button', { class: 'pill' + (goal() === m ? ' on' : ''),
        onclick: async () => { state.settings.dailyGoal = m; await saveSettings(state.settings); onStats(); statsSheet(); } }, m + ' min'))),
      h('p', { class: 'muted' }, 'Counted since version 1.4, only on this phone.'),
    );
  }

  return { addBookmark, bookmarksSheet, searchSheet, readerSheet, applyReader, practice, statsLine, statsSheet };
}
