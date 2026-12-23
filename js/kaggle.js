// Kitabı kullanıcının kendi Kaggle hesabında seslendirir (kaggle/studio.py).
// Akış: gizli notebook başlat → notebook sesi gizli bir dataset'e koyar → uygulama açıkken parçaları indirir.
// (Notebook çıktısı tarayıcıya kapalı, dataset indirmeleri açık; bu yüzden dataset kullanılır.)
import { saveMeta } from './db.js';
import { bookChunks, importStudio, studioHave } from './studio.js';
import { estimateSeconds } from './text.js';

const API = 'https://api.kaggle.com/v1/';
const NB_LANGS = new Set('ar da de el en es fi fr he hi it ja ko ms nl no pl pt ru sv sw tr zh'.split(' '));
export const kaggleSpeaks = (lang) => NB_LANGS.has(lang);
/** Kaggle'da 1 saniyede üretilen ses (iki T4, ölçülen ~0,9) ve başlangıç hazırlığı */
export const waitSeconds = (audio) => audio / 0.9 + 420;
export const MAX_AUDIO = 9 * 3600; // bir oturuma sığan ses (Kaggle oturumu en çok 12 saat)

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

/** Henüz sesi olmayan parçalar. scope: 'book' | 'rest' (bu bölümden sona) | 'chapter' */
export async function planJob(book, chapters, scope, ch) {
  const out = [];
  let seconds = 0, skipped = 0;
  for (let c = scope === 'book' ? 0 : ch; c < (scope === 'chapter' ? ch + 1 : chapters.length); c++) {
    const { chunks, print } = bookChunks(chapters[c], book.lang);
    const have = await studioHave(book.id, c, print);
    const parts = [];
    chunks.forEach((x, i) => {
      if (x.scene || !x.text.trim() || have.has(i)) return;
      const s = estimateSeconds(x.text);
      if (seconds + s > MAX_AUDIO) { skipped += s; return; }
      seconds += s;
      parts.push({ i, text: x.text, pause: x.pauseAfter || 0 });
    });
    if (parts.length) out.push({ ch: c, chapter: chapters[c].title, print, parts });
  }
  return { chapters: out, seconds, skipped, parts: out.reduce((n, c) => n + c.parts.length, 0) };
}

async function pack(text) {
  const bytes = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}

export async function startJob(book, plan, cfg) {
  if (!cfg?.key || !cfg.user) throw new Error('Connect your Kaggle account first.');
  // Kaggle'da notebook ile dataset aynı adı taşıyamaz
  const id = book.id.replace(/[^a-z0-9]/gi, '').slice(0, 10).toLowerCase();
  const slug = 'storyteller-' + id, data = 'storyteller-voice-' + id;
  const run = Date.now().toString(36);
  const job = { run, dataset: `${cfg.user}/${data}`, book: book.id, title: book.title, lang: book.lang || 'en', maxSec: 39600, chapters: plan.chapters };
  const program = await fetch('kaggle/studio.py').then((r) => { if (!r.ok) throw new Error('Could not load the Kaggle program.'); return r.text(); });
  const code = [
    'import base64, gzip, subprocess, sys',
    `open("/tmp/job.json","wb").write(gzip.decompress(base64.b64decode("${await pack(JSON.stringify(job))}")))`,
    `open("/tmp/studio.py","wb").write(gzip.decompress(base64.b64decode("${await pack(program)}")))`,
    'subprocess.run([sys.executable, "-W", "ignore", "/tmp/studio.py", "/tmp/job.json"], check=True)',
  ].join('\n');
  const nb = { cells: [{ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: code }],
    metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }, language_info: { name: 'python' } }, nbformat: 4, nbformat_minor: 4 };
  const r = await (await call(cfg, 'kernels.KernelsApiService/SaveKernel', {
    slug: `${cfg.user}/${slug}`, newTitle: slug, text: JSON.stringify(nb), language: 'python', kernelType: 'notebook',
    isPrivate: true, enableGpu: true, enableInternet: true, machineShape: 'NvidiaTeslaT4', sessionTimeoutSeconds: 42000,
  })).json();
  if (r.error) throw new Error('Kaggle: ' + r.error);
  const kg = { run, slug, data, user: cfg.user, state: 'running', at: Date.now(), total: plan.parts, ready: 0, audio: plan.seconds, got: [] };
  book.kg = kg;
  await saveMeta(book.id, { kg });
  return kg;
}

async function readIndex(cfg, kg) {
  try {
    const j = await (await call(cfg, 'datasets.DatasetApiService/DownloadDataset', { ownerSlug: kg.user, datasetSlug: kg.data, fileName: 'index.json' })).json();
    return j.run === kg.run ? j : null; // eski işin deposu
  } catch (e) { if (e.status === 403 || e.status === 404) return null; throw e; } // depo henüz yok
}

const lastStatus = new Map();
/**
 * Süren işi denetler, hazır paketleri indirip kitaba ekler. Değişiklik olduysa true.
 * chaptersOf: importStudio ile aynı; onStep: kısa durum yazısı
 */
export async function checkJob(book, cfg, chaptersOf, onStep = () => {}) {
  const kg = book.kg;
  if (!kg || kg.state !== 'running' || !cfg?.key) return false;
  const save = async (patch) => { Object.assign(kg, patch); await saveMeta(book.id, { kg }); };
  const idx = await readIndex(cfg, kg);
  let changed = false;
  for (const name of idx?.files || []) {
    if (kg.got.includes(name)) continue;
    onStep(`Downloading studio voice ${kg.got.length + 1}/${idx.files.length}`);
    const r = await call(cfg, 'datasets.DatasetApiService/DownloadDataset', { ownerSlug: kg.user, datasetSlug: kg.data, fileName: name });
    const res = await importStudio(await r.blob(), chaptersOf);
    await save({ got: [...kg.got, name], ready: kg.ready + res.parts });
    changed = true;
  }
  if (idx?.done) { await save({ state: 'done', doneAt: Date.now() }); return true; }
  // Durum sorgusunun sınırı dakikada birkaç istek: seyrek sor
  if (Date.now() - (lastStatus.get(book.id) || 0) > 180000) {
    lastStatus.set(book.id, Date.now());
    const s = await (await call(cfg, 'kernels.KernelsApiService/GetKernelSessionStatus', { userName: kg.user, kernelSlug: kg.slug })).json();
    if (/ERROR|CANCEL/.test(s.status || '')) { await save({ state: 'error', error: s.failureMessage || (/CANCEL/.test(s.status) ? 'The job was stopped on Kaggle.' : 'The job failed on Kaggle.') }); return true; }
    if (/COMPLETE/.test(s.status || '')) {
      // Bitti ama depo henüz görünmüyor olabilir; 15 dk bekle
      if (!kg.endSeen) await save({ endSeen: Date.now() });
      else if (Date.now() - kg.endSeen > 900000) { await save({ state: 'error', error: 'Kaggle finished without audio.' }); return true; }
    }
  }
  return changed;
}

export const jobUrl = (kg) => `https://www.kaggle.com/code/${kg.user}/${kg.slug}`;
