// Medya oynatıcı: parça kuyruğu, önceden üretim, kilit ekranı (Media Session), ±30 sn, hız, uyku zamanlayıcı.
import { db, saveMeta, coverSrc } from './db.js';
import { ENGINES, voicePrefs, engineSignature, silentWav, primeSpeech } from './engines.js';
import { cleanBook } from './clean.js';
import { loadStudio, studioBlob } from './studio.js';
import { addListening } from './stats.js';
import { buildModel, makeChunks, chunkIndexForSentence, estimateSeconds } from './text.js';
import { joinMp3, readMp3 } from './reel.js';

const REEL_SEC = 900; // tek parça çalınan ses (~8 MB)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STUDIO_ONLY = {
  id: 'studio', name: 'Studio voice', lockScreen: true, multilingual: true, concurrency: 1,
  async voices() { return []; },
  async synth() { throw new Error('No studio audio for this part yet. Tap the voice button and choose the other voice.'); },
};

export class Player extends EventTarget {
  constructor() {
    super();
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.setAttribute('playsinline', '');
    this.silenceUrl = URL.createObjectURL(silentWav(500));
    // blob: adresi iOS'ta uzun beklemeden sonra geçersizleşebiliyor
    const fr = new FileReader();
    fr.onload = () => { this.silenceUrl = fr.result; };
    fr.readAsDataURL(silentWav(500));
    this.playing = false;
    this.token = 0;
    this.urls = new Map();     // i -> Promise<url>
    this.blobJobs = new Map(); // i -> Promise<Blob>
    this.durations = new Map();
    this.inflight = 0;
    this.loadedIdx = -1;
    this.sleepAt = null;       // zaman damgası veya 'chapter'
    this.audio.addEventListener('ended', () => this.onEnded());
    this.audio.addEventListener('timeupdate', () => { if (this.playing) this.syncReel(); });
    this.audio.addEventListener('loadedmetadata', () => {
      if (!this.reel && this.loadedIdx >= 0 && isFinite(this.audio.duration)) this.durations.set(this.loadedIdx, this.audio.duration);
    });
    this.finished = false;     // kitap sonuna gelindi (%100)
    this.pausedAt = null;      // akıllı geri sarma için
    this.lastTick = Date.now();
    this.ownPauses = 0;
    this.audio.addEventListener('playing', () => { this.ownPauses = 0; if (this.loadedIdx >= 0) this.noteGap(); });
    this.audio.addEventListener('pause', () => {
      if (this.ownPauses > 0) { this.ownPauses--; return; }
      if (!this.audio.ended) this.systemPaused();
    });
    /* Arama, Siri, alarm: iOS bitince sesi kendisi başlatır ('play') ya da yalnızca haber verir (audioSession).
       Kulaklık/araba bağlantısının kopması kesinti sayılmaz; o durumda kendiliğinden devam edilmez. */
    this.sysPausedAt = 0;      // sistemin duraklattığı an
    this.interrupted = 0;      // bunun bir kesinti (arama vb.) olduğu biliniyorsa aynı an
    this.audio.addEventListener('play', () => {
      if (!this.playing && this.sysPausedAt && Date.now() - this.sysPausedAt < 7200000) this.play();
    });
    const session = this.session = navigator.audioSession;
    try { if (session) session.type = 'playback'; } catch {}
    session?.addEventListener?.('statechange', () => {
      if (session.state === 'interrupted') { if (Date.now() - this.sysPausedAt < 3000) this.interrupted = this.sysPausedAt; } else this.resumeInterrupted();
    });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') this.resumeInterrupted(); });
    // Ses çıkışı değişince (araba/Bluetooth/kulaklık bağlantısı kesildi) duraklat
    try {
      navigator.mediaDevices?.addEventListener('devicechange', () => {
        if (this.settings?.pauseOnDeviceChange !== false) this.interrupted = 0;
        if (this.playing && this.settings?.pauseOnDeviceChange !== false) {
          this.pause();
          this.emit('notice', 'Audio device changed, so playback was paused.');
        }
      });
    } catch {}
    setInterval(() => { this.checkSleep(); this.countListening(); }, 1000);
    this.setupMediaSession();
  }

  /** Çalmayı biz değil sistem durdurdu. */
  systemPaused() {
    if (!this.playing || this.engine?.id === 'system') return;
    this.syncReel();
    this.playing = false; this.pausedAt = this.sysPausedAt = Date.now(); this.token++; this.waiting = false; this.audio.loop = false;
    this.interrupted = this.session?.state === 'interrupted' ? this.sysPausedAt : 0;
    this.emit('waiting', false);
    this.emit('state'); this.updateSession();
    this.saveProgress(); this.addHistory();
  }

  /** Kesinti bittiyse (en çok 30 dk önce başlamışsa) kaldığı yerden sürdürür. */
  resumeInterrupted() {
    clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => { // iOS'un kendi başlatmasına öncelik ver
      if (!this.playing && this.interrupted && this.session?.state !== 'interrupted' && Date.now() - this.interrupted < 1800000) this.play();
    }, 700);
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  /* ---------- Kitap / bölüm yükleme ---------- */
  async open(book, content, settings) {
    this.stop();
    this.book = book;
    this.raw = content;
    this.cleaned = cleanBook(content.chapters);
    this.content = { ...content, chapters: this.cleaned.chapters };
    this.settings = settings;
    this.coverUrl = coverSrc(book.id) || null;
    const pr = await this.latestProgress(book);
    const { pagesChanged, joinChanged } = this.cleaned;
    if (pagesChanged || joinChanged) {
      if (joinChanged ? (book.cleaned || 0) < 2 : !book.cleaned) { // ilk kez: önbellekteki sesler eski metne ait
        await db.delPrefix('audio', book.id + '|').catch(() => {});
        book.chapterChars = this.content.chapters.map((c) => c.paragraphs.reduce((n, p) => n + p.length + 1, 0));
        book.totalChars = book.chapterChars.reduce((a, b) => a + b, 0);
        book.cleaned = 2;
        await saveMeta(book.id, { cleaned: 2, chapterChars: book.chapterChars, totalChars: book.totalChars }).catch(() => {});
        await db.put('books', book).catch(() => {});
      }
    }
    if ((pr.cv || 0) < 2) { pr.sent = this.toCurrent(pr.ch || 0, pr.sent || 0, pr.cv); pr.cv = 2; }
    book.progress = pr;
    await this.loadChapter(pr.ch || 0, pr.sent || 0);
    // Eski sürümler biten kitabı ~%99,8'de bırakıyordu: son parçadaysa bitmiş say
    const atEnd = pr.pct > 99 && this.ch === content.chapters.length - 1 && this.idx === this.chunks.length - 1;
    this.finished = !!pr.finished || atEnd;
    this.pausedAt = pr.at && !this.finished ? pr.at : null;
  }

  /** Metnin eski bir hâline göre kaydedilmiş konumu bugünkü metne çevirir. */
  toCurrent(ch, sent, cv) { return this.content.chapters[ch] ? this.cleaned.toCurrent(ch, sent, cv, this.book.lang || 'en') : sent; }

  /** Kitaba özel hız; yoksa genel hız. */
  get speed() { return this.book?.speed || this.settings?.speed || 1; }

  /** Kitap adı/kapak değişince kilit ekranını yenile. */
  async refreshBookInfo() {
    this.coverUrl = coverSrc(this.book.id) || null;
    this.updateSession();
  }

  /** Üç kayıt yerinden (kitap kaydı, küçük IDB kaydı, localStorage) en yenisini seç. */
  async latestProgress(book) {
    const cands = [book.progress];
    try { cands.push(await db.get('kv', 'prog:' + book.id)); } catch {}
    try { cands.push(JSON.parse(localStorage.getItem('prog:' + book.id) || 'null')); } catch {}
    const best = cands.filter(Boolean).sort((a, b) => (b.at || 0) - (a.at || 0))[0];
    let hist = [];
    try { hist = JSON.parse(localStorage.getItem('hist:' + book.id) || '[]'); } catch {}
    if (!hist.length) { try { hist = (await db.get('kv', 'hist:' + book.id)) || []; } catch {} }
    this.history = hist;
    return best || { ch: 0, sent: 0 };
  }

  async applySettings(settings) {
    const wasPlaying = this.playing;
    this.stop();
    this.next = null;
    this.settings = settings;
    const fin = this.finished;
    if (this.book) { await this.loadChapter(this.ch, this.currentSentence()); this.finished = fin; }
    if (wasPlaying) this.play();
  }

  async loadChapter(ch, sent = 0) {
    this.finished = false;
    this.pausedAt = null;
    this.token++;
    this.chapterToken = (this.chapterToken || 0) + 1;
    this.revokeAll(); this.dropReels();
    ch = Math.max(0, Math.min(ch, this.content.chapters.length - 1));
    const next = this.next?.key === `${this.book.id}|${ch}` ? this.next : null;
    this.next = null;
    const c = (next && await next.built.catch(() => null)) || await this.buildChapter(ch);
    this.blobJobs = new Map(next?.first ? [[0, next.first]] : []); // önceki bölümün süren işleri karışmasın
    this.ch = ch;
    Object.assign(this, c);
    this.idx = chunkIndexForSentence(this.chunks, sent);
    if (next?.reel && this.idx === 0) this.nextReel = { from: 0, job: next.reel };
    this.durations.clear();
    this.loadedIdx = -1;
    this.emit('chapter');
    this.emit('chunk');
    this.updateSession();
    this.purgeAudio();
  }

  async buildChapter(ch) {
    const lang = this.book.lang || 'en', settings = this.settings;
    const sentences = buildModel(this.content.chapters[ch], lang);
    let engine = ENGINES[settings.engine || 'piper'];
    const studio = this.book.useStudio ? await loadStudio(this.book.id, ch, sentences) : null;
    // iPhone sesi dosya üretemez; stüdyo sesi olan bölümde yalnızca hazır parçalar çalınır
    if (studio && engine.id === 'system') engine = STUDIO_ONLY;
    const voice = await this.resolveVoice(engine);
    const sig = engineSignature(settings, engine.id, lang) + (studio ? '-st' : '');
    return { sentences, engine, studio, voice, sig, chunks: studio ? studio.chunks : makeChunks(sentences, engine.chunk) };
  }

  /** Bölüm biterken sonrakini ve ilk sesini hazırlar: arka planda boşluk kalırsa iOS uygulamayı durdurur. */
  prepareNext() {
    const ch = this.ch + 1, key = `${this.book.id}|${ch}`;
    if (ch >= this.content.chapters.length || this.next?.key === key || this.sleepAt === 'chapter') return;
    const next = this.next = { key, built: this.buildChapter(ch) };
    next.built.then(async (c) => {
      if (c.engine.id === 'system' || !c.chunks.length) return;
      // Bu bölümün son sesleri üretilirken araya girme (Piper aynı anda tek iş yapar)
      while (this.next === next && this.inflight > 0) await sleep(100);
      if (this.next !== next) return;
      if (this.canReel(0, c)) { next.reel = this.makeReel(0, c, ch); return; }
      const job = next.first = this.makeBlob(c, ch, 0);
      job.catch(() => { next.first = null; if (this.blobJobs.get(0) === job) this.blobJobs.delete(0); });
    }).catch(() => { if (this.next === next) this.next = null; });
  }

  async resolveVoice(engine = this.engine) {
    const lang = this.book.lang || 'en';
    const prefs = { ...voicePrefs(this.settings, engine.id, lang) };
    if (!prefs.main) {
      try {
        const list = await engine.voices(lang, this.settings[engine.id] || {});
        const pick = list.find((v) => /medium/.test(v.id)) || list.find((v) => /★/.test(v.name)) || list[0];
        prefs.main = pick?.id;
      } catch (e) { console.warn(e); }
    }
    return prefs;
  }

  /** Yeni stüdyo sesi indirildi: çalmayı bozmadan kullanıma al. */
  async refreshStudio() {
    this.next = this.nextReel = null;
    if (!this.book?.useStudio) return;
    if (this.studio) { const s = await loadStudio(this.book.id, this.ch, this.sentences); if (s && this.studio) this.studio.have = s.have; }
    else if (!this.playing) await this.applySettings(this.settings);
  }

  /** Şu anki parça hazır stüdyo sesinden mi? */
  get onStudio() { return !!this.studio?.have.has(this.idx); }

  currentSentence() { return this.chunks?.[this.idx]?.start || 0; }

  /* ---------- Ses üretimi ve önbellek ---------- */
  ctxFor(i, c = this) {
    return {
      cfg: this.settings[c.engine.id] || {},
      voice: c.voice,
      lang: this.book.lang || 'en',
      speed: this.speed,
      prevText: c.chunks[i - 1]?.text.slice(-300),
      nextText: c.chunks[i + 1]?.text.slice(0, 300),
      onDownload: (p) => this.emit('download', p),
    };
  }

  ensureBlob(i) {
    if (this.blobJobs.has(i)) return this.blobJobs.get(i);
    const jobs = this.blobJobs, job = this.makeBlob(this, this.ch, i);
    jobs.set(i, job);
    job.then(() => jobs.delete(i), () => jobs.delete(i));
    return job;
  }

  /** c: bölümün kurulumu (buildChapter sonucu ya da oynatıcının kendisi) */
  async makeBlob(c, ch, i) {
    const x = c.chunks[i], bookId = this.book.id, engine = c.engine, key = `${bookId}|${c.sig}|${ch}|${i}`;
    const ctx = this.ctxFor(i, c); // beklerken bölüm değişebilir
    if (x.scene) return silentWav(x.pauseAfter);
    if (c.studio?.have.has(i)) return studioBlob(bookId, ch, i);
    let blob = await db.get('audio', key).catch(() => null);
    if (!blob) {
      blob = await engine.synth(x, ctx);
      db.put('audio', blob, key).catch(() => {});
    }
    return blob;
  }

  /* Kesintisiz ses: art arda gelen stüdyo parçaları tek dosya gibi çalınır (reel.js). Böylece ekran kilitliyken
     her cümlede kaynak değişmez. Reel içinde ileri/geri sarılmaz; başka yere gitmek yeni reel kurar. */
  canReel(i, c = this) { return !!c.studio?.have.has(i) && !c.chunks[i].scene; }

  async makeReel(from, c = this, ch = this.ch) {
    const id = this.book.id, items = [];
    let sec = 0, end = from;
    const quiet = (x) => x.scene || !/[\p{L}\p{N}]/u.test(x.text); // sahne arası, yalnızca noktalama
    while (sec < REEL_SEC && end < c.chunks.length) {
      const part = [];
      for (; part.length < 16 && end < c.chunks.length && (this.canReel(end, c) || quiet(c.chunks[end])); end++) part.push(end);
      if (!part.length) break;
      const got = await Promise.all(part.map(async (i) => {
        if (!this.canReel(i, c)) return { i, ms: c.chunks[i].pauseAfter || 300 };
        const mp3 = await studioBlob(id, ch, i).then((b) => b.arrayBuffer()).then((b) => readMp3(new Uint8Array(b))).catch(() => null);
        return mp3 && { i, mp3 };
      }));
      const bad = got.indexOf(null); // okunamayan parça: reel orada biter
      for (const x of bad < 0 ? got : got.slice(0, bad)) { items.push(x); sec += x.mp3 ? x.mp3.sec : x.ms / 1000; }
      if (bad >= 0) break;
    }
    const r = items[0]?.mp3 && joinMp3(items);
    return r ? { from, last: Math.max(...r.starts.keys()), starts: r.starts, sec: r.sec, url: URL.createObjectURL(r.blob) } : null;
  }

  reelFrom(i) {
    if (this.nextReel?.from !== i) { this.nextReel?.job.then((r) => r && URL.revokeObjectURL(r.url)).catch(() => {}); this.nextReel = { from: i, job: this.makeReel(i) }; }
    return this.nextReel.job;
  }

  dropReels() {
    if (this.reel) URL.revokeObjectURL(this.reel.url);
    this.nextReel?.job.then((r) => r && URL.revokeObjectURL(r.url)).catch(() => {});
    this.reel = this.nextReel = null;
  }

  /** Çalan reel'de hangi parçada olunduğunu bulur. */
  syncReel() {
    const r = this.reel;
    if (!r || this.loadedIdx < 0) return;
    const t = this.audio.currentTime + 0.03;
    let i = this.idx;
    while (i < r.last && t >= r.starts.get(i + 1)) i++;
    while (i > r.from && t < r.starts.get(i)) i--;
    if (i !== this.idx) {
      this.idx = this.loadedIdx = i;
      this.emit('chunk');
      this.saveProgress();
      this.pump();
      if (i >= this.chunks.length - 4) this.prepareNext();
    }
    if (this.playing && this.audio.currentTime > 3 && r.last + 1 < this.chunks.length && this.canReel(r.last + 1)) this.reelFrom(r.last + 1); // sıradaki hazır beklesin
  }

  /** Çalan parçanın içindeki süre */
  get chunkTime() { return this.loadedIdx < 0 ? 0 : Math.max(0, this.audio.currentTime - (this.reel?.starts.get(this.loadedIdx) || 0)); }

  /** Beklenmedik durmaların kaydı (Settings'te görünür): sorunun yerini bulmak için */
  noteGap() {
    const gap = this.endedAt ? Date.now() - this.endedAt : 0, why = this.gapWhy;
    this.endedAt = 0;
    if (gap < 4000) return;
    try { localStorage.setItem('gaps', JSON.stringify([{ at: Date.now() - gap, sec: Math.round(gap / 1000), why }, ...JSON.parse(localStorage.getItem('gaps') || '[]')].slice(0, 8))); } catch {}
  }

  getUrl(i) {
    if (!this.urls.has(i)) {
      const p = this.ensureBlob(i).then((b) => URL.createObjectURL(b));
      p.catch(() => this.urls.delete(i));
      this.urls.set(i, p);
    }
    return this.urls.get(i);
  }

  pump() {
    if (this.engine.id === 'system') return;
    const conc = this.engine.concurrency || 1;
    const ahead = this.engine.id === 'piper' ? 6 : 3;
    const tok = this.token;
    for (let j = this.idx; j < Math.min(this.chunks.length, this.idx + ahead) && this.inflight < conc; j++) {
      if (this.urls.has(j) || this.canReel(j)) continue;
      this.inflight++;
      this.getUrl(j).catch(() => {}).finally(() => { this.inflight = Math.max(0, this.inflight - 1); if (tok === this.token) this.pump(); });
    }
    // eski URL'leri bırak
    for (const [j, p] of this.urls) {
      if (j < this.idx - 2) { p.then((u) => URL.revokeObjectURL(u)).catch(() => {}); this.urls.delete(j); }
    }
  }

  revokeAll() {
    for (const p of this.urls.values()) p.then((u) => URL.revokeObjectURL(u)).catch(() => {});
    this.urls.clear();
    this.inflight = 0;
  }

  async purgeAudio() {
    try {
      const prefix = `${this.book.id}|`;
      const keys = await db.keys('audio', IDBKeyRange.bound(prefix, prefix + '\uffff'));
      for (const k of keys) {
        const [, sig, ch] = k.split('|');
        if (sig !== this.sig || Math.abs(Number(ch) - this.ch) > 1) await db.del('audio', k);
      }
    } catch {}
  }

  /** Bölümün tamamını önceden üretir — kilit ekranında kesintisiz dinleme için. */
  async prepareChapter() {
    if (this.engine.id === 'system') return;
    const tok = this.chapterToken;
    const end = this.chunks.length;
    let next = this.idx;
    const total = end - next;
    let done = 0;
    let failed = false;
    this.preparing = true;
    this.emit('prepare', { done, total });
    const conc = this.engine.concurrency || 1;
    const worker = async () => {
      while (next < end && tok === this.chapterToken && !failed) {
        const i = next++;
        try { await this.ensureBlob(i); } catch (e) { failed = true; this.emit('error', e.message); return; }
        done++;
        this.emit('prepare', { done, total });
      }
    };
    await Promise.all(Array.from({ length: conc }, worker));
    this.preparing = false;
    this.emit('prepare', { done, total, finished: !failed && done === total });
  }

  /* ---------- Oynatma ---------- */
  play() {
    if (!this.book) return;
    this.finished = false;
    this.sysPausedAt = this.interrupted = 0;
    this.smartRewind();
    if (this.engine.id === 'system') { primeSpeech(); this.playing = true; this.emit('state'); this.updateSession(); this.playSystem(); return; }
    // iOS: dokunma anında ses öğesini "aç"
    if (!this.unlocked) {
      this.audio.src = this.silenceUrl;
      this.audio.play().catch(() => {});
      this.unlocked = true;
    }
    this.playing = true;
    this.emit('state');
    this.updateSession();
    if (this.loadedIdx === this.idx && this.audio.currentTime > 0 && !this.audio.ended) {
      this.audio.play().catch((e) => this.playFailed(e));
    } else {
      this.playCurrent();
    }
  }

  pause() {
    this.syncReel(); this.endedAt = 0;
    if (this.playing) this.pausedAt = Date.now();
    this.sysPausedAt = this.interrupted = 0;
    this.playing = false;
    this.token++;
    this.waiting = false;
    if (this.engine?.id === 'system') speechSynthesis.cancel();
    else if (!this.audio.paused) { this.ownPauses++; this.audio.pause(); }
    this.emit('state');
    this.updateSession();
    this.saveProgress();
    this.addHistory();
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  stop() {
    if (this.playing) this.pause();
    this.sysPausedAt = this.interrupted = 0;
    this.audio.removeAttribute('src');
    this.dropReels();
    this.loadedIdx = -1;
  }

  playFailed(e) {
    console.warn(e);
    if (!this.playing) return;
    if (e?.name === 'AbortError') { this.systemPaused(); return; } // başlarken kesinti geldi
    this.playing = false;
    this.emit('state');
    this.updateSession();
    if (e?.name === 'NotAllowedError') this.emit('error', 'Tap ▶︎ to play.');
  }

  /** Ses hazır olana dek sessizlik çalar; ses oturumu kapanırsa iOS arka planda uygulamayı durdurur. */
  holdSilence() {
    if (this.waiting) return;
    this.waiting = true;
    this.emit('waiting', true);
    this.loadedIdx = -1;
    this.dropReel();
    this.audio.loop = true;
    this.audio.src = this.silenceUrl;
    this.audio.play().catch(() => {});
  }

  async playCurrent(retry = false) {
    const tok = ++this.token;
    if (this.idx >= this.chunks.length) return this.chapterEnded();
    this.emit('chunk');
    this.saveProgress();
    this.pump();
    if (this.idx >= this.chunks.length - 4) this.prepareNext();
    const at = this.idx;
    let reel = null;
    const urlP = !this.canReel(at) || retry === 'single' ? this.getUrl(at)
      : this.reelFrom(at).then((r) => { reel = r; return r ? r.url : this.getUrl(at); });
    urlP.catch(() => {});
    let url = await Promise.race([urlP.catch(() => null), sleep(120).then(() => undefined)]);
    if (url === undefined) {
      this.holdSilence();
      try { url = await urlP; } catch (e) { url = null; this.lastError = e; }
    }
    if (tok !== this.token || !this.playing) return;
    if (this.waiting) { this.waiting = false; this.audio.loop = false; this.emit('waiting', false); }
    if (!url) {
      let err = this.lastError;
      try { await urlP; } catch (e) { err = e; }
      this.pause();
      this.emit('error', err?.message || 'Could not generate audio');
      return;
    }
    this.dropReel();
    if (reel) { this.reel = reel; this.nextReel = null; for (const [i, s] of reel.starts) this.durations.set(i, (reel.starts.get(i + 1) ?? reel.sec) - s); }
    this.loadedIdx = this.idx;
    this.audio.src = url;
    const c = this.chunks[this.idx];
    const expressive = this.engine.id === 'piper' && c.excl && !this.onStudio ? 1.04 : 1;
    this.audio.playbackRate = this.speed * expressive;
    this.audio.defaultPlaybackRate = this.audio.playbackRate;
    try { await this.audio.play(); } catch (e) {
      if (tok !== this.token) return;
      // Uzun aradan sonra hazır ses adresi geçersiz kalmış olabilir: bir kez yeniden hazırla
      if (e?.name === 'NotSupportedError' && retry !== 'single') { this.urls.delete(this.idx); this.dropReels(); this.playCurrent(retry || !reel ? 'single' : true); return; }
      this.playFailed(e);
    }
  }

  onEnded() {
    if (!this.playing || this.waiting) return;
    if (this.loadedIdx !== this.idx) return;
    if (this.reel) { this.syncReel(); if (this.audio.currentTime > this.reel.sec - 3) this.idx = this.reel.last; }
    if (this.checkSleep()) return;
    this.endedAt = Date.now(); this.gapWhy = document.visibilityState === 'hidden' ? 'background' : 'open';
    this.idx++;
    this.playCurrent();
  }

  dropReel() { if (this.reel) { URL.revokeObjectURL(this.reel.url); this.reel = null; } }

  async playSystem() {
    const tok = ++this.token;
    const eng = this.engine;
    while (this.playing && tok === this.token) {
      if (this.idx >= this.chunks.length) { await this.chapterEnded(); return; }
      this.emit('chunk');
      this.saveProgress();
      const c = this.chunks[this.idx];
      try {
        if (c.scene) await sleep(c.pauseAfter);
        else await eng.speak(c, this.ctxFor(this.idx));
      } catch (e) { this.pause(); this.emit('error', 'iPhone voice error: ' + e.message); return; }
      if (tok !== this.token || !this.playing) return;
      if (this.checkSleep()) return;
      this.idx++;
    }
  }

  async chapterEnded() {
    if (this.sleepAt === 'chapter') { this.sleepAt = null; this.emit('sleep', null); this.pause(); return; }
    if (this.ch + 1 >= this.content.chapters.length) {
      this.idx = this.chunks.length - 1;
      this.loadedIdx = -1;
      this.finished = true;
      this.lastBookSave = 0; // kitap kaydına da hemen yaz
      this.pause();
      this.pausedAt = null;
      this.emit('chunk');
      this.emit('finished');
      return;
    }
    if (this.engine.id !== 'system') this.holdSilence();
    this.addHistory();
    await this.loadChapter(this.ch + 1, 0);
    if (!this.playing) return; // bu arada duraklatıldı
    if (this.engine.id !== 'system') { this.playCurrent(); return; }
    if (this.waiting) { this.waiting = false; this.ownPauses++; this.audio.pause(); this.audio.loop = false; this.emit('waiting', false); }
    this.playSystem();
  }

  /* ---------- Gezinme ---------- */
  dur(i) { return this.durations.get(i) ?? estimateSeconds(this.chunks[i]?.text || '') / this.speed; }

  /** Uzun aradan sonra birkaç saniye geriden başlat (hikâyeyi hatırlamak için). */
  smartRewind() {
    const gap = this.pausedAt ? Date.now() - this.pausedAt : 0;
    this.pausedAt = null;
    if (this.settings.smartRewind === false || gap < 60000) return;
    let sec = gap > 3600000 ? 30 : gap > 600000 ? 15 : 5;
    if (this.loadedIdx === this.idx && this.engine.id !== 'system') {
      if (!this.reel && this.audio.currentTime > sec) { this.audio.currentTime -= sec; return; }
      sec -= this.chunkTime;
    }
    let i = this.idx;
    while (i > 0 && sec > 0) { i--; sec -= this.dur(i); }
    this.idx = i;
    this.loadedIdx = -1;
  }

  /** Kalan süre tahmini (sn): bölüm ve kitap. Ölçülen gerçek okuma hızını kullanır. */
  timeLeft() {
    let chars = 0, secs = 0;
    for (const [i, d] of this.durations) { const n = this.chunks[i]?.text.length; if (n) { chars += n; secs += d; } }
    if (chars > 600 && secs > 0) this.charsPerSec = chars / secs;
    const cps = (this.charsPerSec || 14) * this.speed;
    if (this.finished) return { chapter: 0, book: 0 };
    let ch = 0;
    for (let i = this.idx; i < this.chunks.length; i++) ch += this.chunks[i].text.length;
    let rest = ch;
    const cc = this.book.chapterChars || [];
    for (let i = this.ch + 1; i < cc.length; i++) rest += cc[i];
    return { chapter: ch / cps, book: rest / cps };
  }

  /** Günlük dinleme süresi (yalnızca bu telefonda). */
  countListening() {
    const now = Date.now();
    const d = Math.min(now - this.lastTick, 90000); // kilitliyken zamanlayıcı seyrek çalışabilir
    this.lastTick = now;
    if (this.playing && !this.waiting) addListening(d / 1000);
  }

  seekSeconds(sec) {
    const wasPlaying = this.playing;
    if (wasPlaying) this.pause();
    let i = this.idx;
    if (sec < 0) {
      let acc = this.loadedIdx === i ? this.chunkTime : 0;
      while (i > 0 && acc < -sec) { i--; acc += this.dur(i); }
    } else {
      let acc = this.loadedIdx === i ? this.dur(i) - this.chunkTime : this.dur(i);
      while (i < this.chunks.length - 1 && acc < sec) { i++; acc += this.dur(i); }
      if (acc < sec && i === this.chunks.length - 1) i++;
    }
    this.jumpToChunk(i, wasPlaying);
  }

  jumpToChunk(i, autoplay = this.playing) {
    if (this.playing) this.pause();
    this.finished = false;
    this.pausedAt = null;
    if (i >= this.chunks.length) { this.idx = this.chunks.length; if (autoplay) { this.playing = true; this.chapterEnded(); } return; }
    this.idx = Math.max(0, i);
    this.loadedIdx = -1;
    this.emit('chunk');
    this.saveProgress();
    if (autoplay) this.play();
  }

  jumpToSentence(s, autoplay = true) { this.jumpToChunk(chunkIndexForSentence(this.chunks, s), autoplay); }

  async gotoChapter(ch, autoplay = this.playing) {
    if (this.playing) this.pause();
    await this.loadChapter(ch, 0);
    this.saveProgress();
    if (autoplay) this.play();
  }

  setSpeed(s) {
    this.book.speed = s;
    saveMeta(this.book.id, { speed: s }).catch(() => {});
    if (this.engine.id !== 'system') {
      this.audio.playbackRate = s;
      this.audio.defaultPlaybackRate = s;
    }
    this.emit('state');
  }

  /* ---------- Uyku zamanlayıcı ---------- */
  setSleep(minutes) {
    this.sleepAt = minutes === 'chapter' ? 'chapter' : minutes ? Date.now() + minutes * 60000 : null;
    this.emit('sleep', this.sleepAt);
  }
  checkSleep() {
    if (typeof this.sleepAt === 'number' && Date.now() >= this.sleepAt) {
      this.sleepAt = null;
      this.emit('sleep', null);
      if (this.playing) this.pause();
      return true;
    }
    if (typeof this.sleepAt === 'number') this.emit('sleeptick', this.sleepAt - Date.now());
    return false;
  }

  /* ---------- İlerleme ---------- */
  progressPct() {
    if (this.finished) return 100;
    const cc = this.book.chapterChars || [];
    const total = this.book.totalChars || 1;
    let before = 0;
    for (let i = 0; i < this.ch; i++) before += cc[i] || 0;
    const s = this.currentSentence();
    for (let i = 0; i < s && i < this.sentences.length; i++) before += this.sentences[i].t.length + 1;
    return Math.min(100, (before / total) * 100);
  }

  saveProgress() {
    if (!this.book || !this.chunks) return;
    const pr = { ch: this.ch, sent: this.currentSentence(), pct: this.progressPct(), at: Date.now(), cv: 2, finished: this.finished || undefined };
    this.book.progress = pr;
    const id = this.book.id;
    // 1) localStorage: senkron, uygulama arka planda kapansa bile en güvenilir kayıt
    try { localStorage.setItem('prog:' + id, JSON.stringify(pr)); } catch {}
    // 2) küçük IDB kaydı: hızlı tamamlanır
    db.put('kv', pr, 'prog:' + id).catch(() => {});
    // 3) kitap kaydı (kütüphane ekranı için), en fazla 20 sn'de bir
    if (!this.lastBookSave || pr.at - this.lastBookSave > 20000) {
      this.lastBookSave = pr.at;
      db.put('books', this.book).catch(() => {});
    }
  }

  /** Dinleme geçmişi: duraklatma, bölüm değişimi ve uygulamadan çıkışta kayıt. */
  addHistory() {
    if (!this.book || !this.chunks) return;
    const sent = this.currentSentence();
    const entry = { cv: 2, ch: this.ch, sent, at: Date.now(), title: this.content.chapters[this.ch]?.title || '',
      text: (this.sentences[sent]?.t || '').replace(/^["“«„—–-]+\s*/, '').slice(0, 90), pct: this.progressPct() };
    const hist = (this.history || []).filter((h) => !(h.ch === entry.ch && Math.abs(h.sent - entry.sent) < 3));
    hist.unshift(entry);
    this.history = hist.slice(0, 20);
    const id = this.book.id;
    try { localStorage.setItem('hist:' + id, JSON.stringify(this.history)); } catch {}
    db.put('kv', this.history, 'hist:' + id).catch(() => {});
  }

  async gotoPosition(ch, sent, autoplay = false) {
    if (this.playing) this.pause();
    if (ch !== this.ch) await this.loadChapter(ch, sent);
    this.jumpToSentence(sent, autoplay);
  }

  /* ---------- Kilit ekranı ---------- */
  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (a, h) => { try { ms.setActionHandler(a, h); } catch {} };
    set('play', () => this.play());
    set('pause', () => this.pause());
    set('seekbackward', () => this.seekSeconds(-30));
    set('seekforward', () => this.seekSeconds(30));
    set('previoustrack', () => this.seekSeconds(-30));
    set('nexttrack', () => this.seekSeconds(30));
    set('stop', () => this.pause());
  }

  updateSession() {
    if (!('mediaSession' in navigator) || !this.book) return;
    const chap = this.content.chapters[this.ch];
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: chap?.title || this.book.title,
        artist: this.book.author || '',
        album: this.book.title,
        artwork: this.coverUrl ? [{ src: this.coverUrl, sizes: '512x512', type: 'image/jpeg' }] : [],
      });
      navigator.mediaSession.playbackState = this.playing ? 'playing' : 'paused';
    } catch {}
  }
}
