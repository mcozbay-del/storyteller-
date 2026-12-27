// Kitabı kullanıcının kendi Kaggle hesabında seslendirir (kaggle/studio.py).
// Akış: gizli notebook başlat → notebook sesi gizli bir dataset'e koyar → uygulama açıkken parçaları indirir.
// Notebook çıktısı tarayıcıya kapalı. Dataset indirmesi başka siteye yönlendirir ve iPhone Safari bunu
// (anahtar başlığı yüzünden) engeller. Bu yüzden kaggle/links.py geçici bağlantıları gizli bir notebook'a
// yazar; uygulama onu okuyup dosyaları düz GET ile indirir. DownloadDataset'i buradan ÇAĞIRMA.
import { saveMeta } from './db.js';
import { bookChunks, importStudio, studioHave } from './studio.js';
import { estimateSeconds } from './text.js';
import { narrator } from './narrators.js';

const API = 'https://api.kaggle.com/v1/';
const NB_LANGS = new Set('ar da de el en es fi fr he hi it ja ko ms nl no pl pt ru sv sw tr zh'.split(' '));
export const kaggleSpeaks = (lang) => NB_LANGS.has(lang);
/** Kaggle'da 1 saniyede üretilen ses (iki T4). Ölçülen: varsayılan ses ~0,9, örnek kayıtlı seslendiriciler ~0,52, Türkçe model ~6-8 */
const rate = (voice) => (narrator(voice).engine === 'yazgi' ? 6 : !voice || voice === 'default' ? 0.9 : 0.52);
export const waitSeconds = (audio, voice) => audio / rate(voice) + 420;
/** Verilen ekran kartı süresine (en çok bir oturum) sığan ses */
const fits = (voice, gpu = Infinity) => Math.min(36000, gpu - 900) * rate(voice);

class KaggleError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

async function call(cfg, method, body) {
  let r;
  try {
    r = await fetch(API + method, { method: 'POST', headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch { throw new KaggleError('Could not reach Kaggle. Check your internet connection.', 0); }
  if (r.ok) return r;
  const msg = await r.json().then((j) => j.error?.message || j.message, () => '');
  if (r.status === 401) throw new KaggleError('Kaggle did not accept the token. Create a new one in Kaggle Settings › API.', 401);
  if (r.status === 429) throw new KaggleError('Kaggle is busy. Try again in a minute.', 429);
  throw new KaggleError(`Kaggle error ${r.status}${msg ? ': ' + msg : ''}`, r.status);
}

/** Anahtarın sahibini bulur; bulunamazsa null (kullanıcı adını elle yazar). */
export async function findUser(cfg) {
  try { const j = await (await call(cfg, 'security.OAuthService/IntrospectToken', { token: cfg.key })).json(); return j.active !== false && j.username || null; } catch { return null; }
}

const secs = (v) => parseFloat(v) || 0;
/** Bu hafta kalan ekran kartı süresi (saniye) */
export async function gpuLeft(cfg) {
  const q = (await (await call(cfg, 'kernels.KernelsApiService/GetAcceleratorQuotaStatistics', {})).json()).gpuQuota;
  return Math.max(0, secs(q?.totalTimeAllowed) - secs(q?.timeUsed) - secs(q?.timeReserved));
}

/**
 * Henüz sesi olmayan parçalar. scope: 'book' | 'rest' (bu bölümden sona) | 'chapter'
 * remake: başka seslendiriciyle okunmuş parçalar da yeniden yapılır; other: böyle parça sayısı
 */
export async function planJob(book, chapters, scope, ch, voice = 'default', remake = false, gpu = Infinity) {
  const max = fits(voice, gpu);
  const out = [];
  let seconds = 0, skipped = 0, other = 0;
  for (let c = scope === 'book' ? 0 : ch; c < (scope === 'chapter' ? ch + 1 : chapters.length); c++) {
    const { chunks, print } = bookChunks(chapters[c], book.lang);
    const have = await studioHave(book.id, c, print);
    const parts = [];
    chunks.forEach((x, i) => {
      if (x.scene || !/[\p{L}\p{N}]/u.test(x.text)) return; // okunacak bir şey yok
      if (have.has(i)) { if (have.get(i) === voice) return; other++; if (!remake) return; }
      const s = estimateSeconds(x.text);
      if (seconds + s > max) { skipped += s; return; }
      seconds += s;
      parts.push({ i, text: x.text, pause: x.pauseAfter || 0 });
    });
    if (parts.length) out.push({ ch: c, chapter: chapters[c].title, print, parts });
  }
  return { chapters: out, seconds, skipped, other, voice, parts: out.reduce((n, c) => n + c.parts.length, 0) };
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}
const pack = async (text) => b64(new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()));

async function loadBytes(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error('Could not load the voice.');
  return b64(new Uint8Array(await r.arrayBuffer()));
}
const loadText = (path) => fetch(path).then((r) => { if (!r.ok) throw new Error('Could not load the Kaggle program.'); return r.text(); });
const writeFile = async (path, text) => `open("${path}","wb").write(gzip.decompress(base64.b64decode("${await pack(text)}")))`;

/** Kodu kullanıcının hesabında gizli bir notebook olarak çalıştırır */
async function runNotebook(cfg, slug, lines, opts) {
  const nb = { cells: [{ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: ['import base64, gzip, subprocess, sys', ...lines].join('\n') }],
    metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }, language_info: { name: 'python' } }, nbformat: 4, nbformat_minor: 4 };
  const r = await (await call(cfg, 'kernels.KernelsApiService/SaveKernel', {
    slug: `${cfg.user}/${slug}`, newTitle: slug, text: JSON.stringify(nb), language: 'python', kernelType: 'notebook', isPrivate: true, enableInternet: true, ...opts,
  })).json();
  if (r.error) throw new Error('Kaggle: ' + r.error);
}

/** next: { scope, ch, remake } verilirse iş bitince kalan parçalar için yeni tur kendiliğinden başlar (continueJob) */
export async function startJob(book, plan, cfg, next = null) {
  if (!cfg?.key || !cfg.user) throw new Error('Connect your Kaggle account first.');
  // Kaggle'da notebook ile dataset aynı adı taşıyamaz
  const id = book.id.replace(/[^a-z0-9]/gi, '').slice(0, 10).toLowerCase();
  const slug = 'storyteller-' + id, data = 'storyteller-voice-' + id;
  const run = Date.now().toString(36);
  const job = { run, dataset: `${cfg.user}/${data}`, links: linksSlug({ slug }), book: book.id, title: book.title, lang: book.lang || 'en', maxSec: 39600, chapters: plan.chapters };
  const who = narrator(plan.voice), extra = [];
  if (who.engine) job.voice = { id: who.id, engine: who.engine, name: who.voice };
  if (who.ref) {
    job.voice = { id: who.id, file: '/tmp/voice.mp3', ex: who.ex, cfg: who.cfg };
    extra.push(`open("/tmp/voice.mp3","wb").write(base64.b64decode("${await loadBytes(who.ref)}"))`);
  }
  await runNotebook(cfg, slug, [
    await writeFile('/tmp/job.json', JSON.stringify(job)),
    await writeFile('/tmp/studio.py', await loadText('kaggle/studio.py')),
    await writeFile('/tmp/links.py', await loadText('kaggle/links.py')),
    ...extra,
    'subprocess.run([sys.executable, "-W", "ignore", "/tmp/studio.py", "/tmp/job.json"], check=True)',
  ], { enableGpu: true, machineShape: 'NvidiaTeslaT4', sessionTimeoutSeconds: 42000 });
  const kg = { run, slug, data, user: cfg.user, auto: true, clean: true, state: 'running', at: Date.now(), total: plan.parts, ready: 0, audio: plan.seconds, got: [], voice: plan.voice, next };
  book.kg = kg;
  await saveMeta(book.id, { kg });
  return kg;
}

/** Biten turdan sonra kalanı başlatır. Dönüş: 'started' | 'waiting' (haftalık süre bitti) | 'complete' | 'stopped' | null */
export async function continueJob(book, chapters, cfg, now = false) {
  const kg = book.kg;
  if (!kg?.next || kg.state === 'running' || (!now && Date.now() < (kg.retryAt || 0))) return null;
  const save = async (patch) => { Object.assign(kg, patch); await saveMeta(book.id, { kg }); };
  if (!kg.ready) { await save({ next: null, wait: false }); return 'stopped'; } // hiç ses üretmeyen tur yinelenmez
  await save({ retryAt: Date.now() + 5 * 60e3 }); // hata olursa 5 dk sonra yeniden
  const { scope, ch, remake } = kg.next;
  const plan = (gpu) => planJob(book, chapters, scope, ch, kg.voice, remake, gpu);
  if (!(await plan()).parts) { await save({ next: null, wait: false }); return 'complete'; }
  const left = await gpuLeft(cfg);
  if (left < 3600) { const first = !kg.wait; await save({ wait: true, retryAt: Date.now() + 30 * 60e3 }); return first || now ? 'waiting' : null; }
  await startJob(book, await plan(left), cfg, kg.next);
  return 'started';
}

const linksSlug = (kg) => kg.slug.replace(/^storyteller-/, 'storyteller-links-');
const LINK_LIFE = 70 * 3600e3; // bağlantılar 72 saat geçerli
/** Kaggle'ın bıraktığı bağlantılar: { run, at, index, links }; yoksa null */
async function readLinks(cfg, kg) {
  try {
    const j = await (await call(cfg, 'kernels.KernelsApiService/GetKernel', { userName: kg.user, kernelSlug: linksSlug(kg) })).json();
    const src = JSON.parse(j.blob.source).cells[0].source;
    const l = JSON.parse(Array.isArray(src) ? src.join('') : src);
    return l.run === kg.run && Date.now() - l.at < LINK_LIFE ? l : null;
  } catch (e) { if (e instanceof KaggleError && e.status !== 403 && e.status !== 404) throw e; return null; }
}
/** Dataset'te bu işe ait, henüz indirilmemiş ve bağlantısı olmayan paket var mı? */
async function waitingFiles(cfg, kg, links) {
  try {
    const j = await (await call(cfg, 'datasets.DatasetApiService/ListDatasetFiles', { ownerSlug: kg.user, datasetSlug: kg.data })).json();
    return (j.datasetFiles || []).filter((f) => /\.bin$/.test(f.name) && !kg.got.includes(f.name) && !links?.links[f.name] && Date.parse(f.creationDate) > kg.at);
  } catch (e) { if (e.status === 403 || e.status === 404) return []; throw e; } // depo henüz yok
}

/* v1.11: eski işlerin cümle sonu hışırtıları Kaggle'da temizlendi; düzeltilmiş paketler bir kez indirilir (ses yeniden üretilmez). */
export const needsTidy = (kg) => kg?.state === 'done' && !kg.clean && !tidyTried.has(kg.run) && Date.now() - kg.doneAt < 6 * 86400e3;
const tidyTried = new Set(); // uygulama açılışı başına bir deneme
async function tidy(book, cfg, chaptersOf) {
  const kg = book.kg;
  tidyTried.add(kg.run); // hata olsa da her dakika yeniden deneme
  const l = await readLinks(cfg, kg), files = (l?.index.fixed || []).filter((n) => !kg.got.includes(n));
  for (const name of files) {
    const r = await fetch(l.links[name]);
    if (!r.ok) return false;
    await importStudio(await r.blob(), chaptersOf);
    kg.got = [...kg.got, name];
  }
  if (l?.index.fixed) { kg.clean = true; await saveMeta(book.id, { kg }); }
  return files.length > 0;
}

const lastStatus = new Map();
/**
 * Süren işi denetler, hazır paketleri indirip kitaba ekler. Değişiklik olduysa true.
 * chaptersOf: importStudio ile aynı; onStep: kısa durum yazısı
 */
export async function checkJob(book, cfg, chaptersOf, onStep = () => {}) {
  const kg = book.kg;
  if (!kg || !cfg?.key) return false;
  if (kg.state === 'done' && needsTidy(kg)) return tidy(book, cfg, chaptersOf);
  if (kg.state !== 'running') return false;
  const save = async (patch) => { Object.assign(kg, patch); await saveMeta(book.id, { kg }); };
  const found = await readLinks(cfg, kg), idx = found?.index;
  let changed = false, stale = false;
  for (const name of idx?.files || []) {
    if (kg.got.includes(name)) continue;
    onStep(`Downloading studio voice ${kg.got.length + 1}/${idx.files.length}`);
    let r;
    try { r = await fetch(found.links[name]); } catch { throw new KaggleError('The download stopped. It will be tried again.', 0); }
    if (!r.ok) { stale = true; break; }
    const res = await importStudio(await r.blob(), chaptersOf);
    await save({ got: [...kg.got, name], ready: kg.ready + res.parts });
    changed = true;
  }
  if (idx?.done && !stale) { await save({ state: 'done', doneAt: Date.now() }); return true; }
  // Bağlantı eksik ya da süresi geçmişse küçük bir yardımcı notebook (ekran kartsız) yenilerini yazar
  const waiting = stale ? [{ creationDate: 0 }] : await waitingFiles(cfg, kg, found);
  if (waiting.length) {
    const old = waiting.some((f) => Date.now() - (Date.parse(f.creationDate) || 0) > 600000); // notebook kendisi bırakıyor olabilir
    if ((!kg.auto || old) && Date.now() - (kg.linkAt || 0) > 600000) {
      onStep('Preparing the download on Kaggle…');
      await runNotebook(cfg, kg.slug.replace(/^storyteller-/, 'storyteller-linkmaker-'), [
        await writeFile('/tmp/links.py', await loadText('kaggle/links.py')),
        `subprocess.run([sys.executable, "-W", "ignore", "/tmp/links.py", "${kg.user}/${kg.data}", "${linksSlug(kg)}", "${kg.run}"], check=True)`,
      ], { enableGpu: false, sessionTimeoutSeconds: 1200 });
      await save({ linkAt: Date.now() });
    }
    return changed;
  }
  // Durum sorgusunun sınırı dakikada birkaç istek: seyrek sor
  if (Date.now() - (lastStatus.get(book.id) || 0) > 180000) {
    lastStatus.set(book.id, Date.now());
    const s = await (await call(cfg, 'kernels.KernelsApiService/GetKernelSessionStatus', { userName: kg.user, kernelSlug: kg.slug })).json();
    // Boş durum = Kaggle'ın ekran kartı sırasında. Kalan süre, iş gerçekten başlayınca sayılır (kg.at dosya tarihleri için kalır)
    const queued = !s.status || /QUEUED/.test(s.status);
    if (queued !== !!kg.queued) { await save({ queued, ...(queued ? {} : { startAt: Date.now() }) }); changed = true; }
    if (/ERROR|CANCEL/.test(s.status || '')) { await save({ state: 'error', ...(/CANCEL/.test(s.status) ? { next: null } : {}), error: s.failureMessage || (/CANCEL/.test(s.status) ? 'The job was stopped on Kaggle.' : 'The job failed on Kaggle.') }); return true; }
    if (/COMPLETE/.test(s.status || '')) {
      // Bitti ama depo henüz görünmüyor olabilir; 15 dk bekle
      if (!kg.endSeen) await save({ endSeen: Date.now() });
      else if (Date.now() - kg.endSeen > 900000) { await save({ state: 'error', error: 'Kaggle finished without audio.' }); return true; }
    }
  }
  return changed;
}

export const jobUrl = (kg) => `https://www.kaggle.com/code/${kg.user}/${kg.slug}`;
