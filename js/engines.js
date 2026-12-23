// Ses motorları. Hepsi aynı arayüzü kullanır:
//   voices(lang, cfg)  -> [{id, name}]
//   synth(chunk, ctx)  -> Blob (ses dosyası)   [system motoru hariç; o doğrudan konuşur]
// API anahtarları sadece bu telefonda (IndexedDB) saklanır ve doğrudan ilgili servise gönderilir.

const VITS_URL = 'https://cdn.jsdelivr.net/npm/@diffusionstudio/vits-web/+esm';

/* ---------------- WAV yardımcıları ---------------- */
export function makeWav(int16, sampleRate) {
  const buf = new ArrayBuffer(44 + int16.length * 2);
  const v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + int16.length * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, int16.length * 2, true);
  new Int16Array(buf, 44).set(int16);
  return new Blob([buf], { type: 'audio/wav' });
}

export function silentWav(ms, sampleRate = 22050) {
  return makeWav(new Int16Array(Math.round((sampleRate * ms) / 1000)), sampleRate);
}

/** Mono 16-bit WAV'ın sonuna sessizlik ekler (paragraf arası nefes payı). */
async function padWav(blob, ms) {
  if (!ms) return blob;
  const ab = await blob.arrayBuffer();
  const v = new DataView(ab);
  let off = 12, rate = 22050, channels = 1, bits = 16, dataOff = -1, dataLen = 0;
  while (off + 8 <= ab.byteLength) {
    const id = String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
    const len = v.getUint32(off + 4, true);
    if (id === 'fmt ') { channels = v.getUint16(off + 10, true); rate = v.getUint32(off + 12, true); bits = v.getUint16(off + 22, true); }
    if (id === 'data') { dataOff = off + 8; dataLen = Math.min(len, ab.byteLength - dataOff); break; }
    off += 8 + len + (len % 2);
  }
  if (dataOff < 0 || bits !== 16 || channels !== 1) return blob;
  const samples = new Int16Array(ab.slice(dataOff, dataOff + dataLen - (dataLen % 2)));
  const pad = Math.round((rate * ms) / 1000);
  const out = new Int16Array(samples.length + pad);
  out.set(samples);
  return makeWav(out, rate);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const xmlEsc = (s) => s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);

async function httpError(res, service) {
  let msg = '', code = '';
  try {
    msg = await res.text();
    const j = JSON.parse(msg);
    const e = j.error || j.detail || j;
    msg = typeof e === 'string' ? e : e.message || msg;
    code = `${e.code || ''} ${e.status || ''} ${e.type || ''}`;
  } catch {}
  msg = String(msg).slice(0, 180);
  const why = msg ? ` (${msg})` : '';
  if (res.status === 402 || /insufficient_quota|billing|payment/i.test(code + msg)) {
    return new Error(`${service}: this voice or account needs a paid plan or credit${why}`);
  }
  if (res.status === 401 || res.status === 403 || /api key not valid/i.test(msg)) return new Error(`${service}: the API key was not accepted${why}`);
  if (res.status === 404) return new Error(`${service}: model or voice not found. Clear the Model field in Settings to use the default${why}`);
  if (res.status === 429) return new Error(`${service}: free or rate limit reached, try again later${why}`);
  return new Error(`${service} error ${res.status}${why}`);
}

/** Anahtar kontrolü + zaman aşımı + anlaşılır ağ hatası. */
async function cloudFetch(service, cfg, url, init) {
  if (!String(cfg?.key || '').trim()) throw new Error(`${service}: enter your API key in Settings first.`);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 90000);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    if (!res.ok) throw await httpError(res, service);
    return await res.blob(); // gövde de zaman aşımına dahil
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`${service} did not answer in time. Try again.`);
    if (e instanceof TypeError) throw new Error(`Can't reach ${service}. Check your internet connection.`);
    throw e;
  } finally { clearTimeout(timer); }
}

/** İlerleme olmadan `ms` geçerse hata verir (Piper bazen sessizce takılır). */
function watchdog(ms, message, run) {
  return new Promise((resolve, reject) => {
    let t;
    const kick = () => { clearTimeout(t); t = setTimeout(() => reject(new Error(message)), ms); };
    kick();
    run(kick).then(resolve, reject).finally(() => clearTimeout(t));
  });
}

/* ---------------- Ortak üslup talimatı (OpenAI / Gemini) ---------------- */
export const DEFAULT_TONE =
  'You are a captivating audiobook narrator. Read with warmth and real emotion, follow the mood of the scene ' +
  '(suspense, joy, sadness, humour), vary your pace and use natural pauses. Speak in the language of the text with native pronunciation.';
const DIALOGUE_TONE = 'This is a line spoken by a character in the story: act it out with the emotion the words suggest.';

/* ---------------- 1) iPhone sesi (Web Speech) ---------------- */
function waitVoices() {
  return new Promise((resolve) => {
    const v = speechSynthesis.getVoices();
    if (v.length) return resolve(v);
    const t = setTimeout(() => resolve(speechSynthesis.getVoices()), 1500);
    speechSynthesis.addEventListener('voiceschanged', () => { clearTimeout(t); resolve(speechSynthesis.getVoices()); }, { once: true });
  });
}

let activeUtterance = null; // iOS: referans tutulmazsa onend hiç gelmeyebilir

/** iOS konuşmayı yalnızca dokunma anında başlatır: bunu tıklama içinde, await'ten ÖNCE çağır. */
export function primeSpeech() {
  if (!('speechSynthesis' in window)) return;
  try {
    speechSynthesis.resume();
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0.01;
    speechSynthesis.speak(u);
    speechSynthesis.getVoices();
  } catch {}
}

const system = {
  id: 'system',
  name: 'iPhone voice',
  desc: 'Free and offline. Silent mode (ring switch) mutes it. Sounds more natural with an "Enhanced/Premium" voice from Settings › Accessibility › Spoken Content › Voices. Stops on the lock screen.',
  lockScreen: false,
  multilingual: false,
  chunk: { maxChars: 1 },
  async voices(lang) {
    if (!('speechSynthesis' in window)) return [];
    const all = await waitVoices();
    return all
      .filter((v) => v.lang.toLowerCase().replace('_', '-').startsWith(lang))
      .map((v) => ({ id: v.voiceURI, name: `${v.name}${/enhanced|premium|geliştirilmiş|verbeterd|erweitert/i.test(v.name + v.voiceURI) ? ' ★' : ''}` }));
  },
  /** Konuşur; bitince resolve. */
  speak(chunk, ctx) {
    return new Promise((resolve, reject) => {
      const all = speechSynthesis.getVoices();
      const u = new SpeechSynthesisUtterance(chunk.text);
      const vid = chunk.dlg && ctx.voice.dlg ? ctx.voice.dlg : ctx.voice.main;
      const voice = all.find((v) => v.voiceURI === vid) || all.find((v) => v.lang.toLowerCase().replace('_', '-').startsWith(ctx.lang));
      if (voice) { u.voice = voice; u.lang = voice.lang; } else u.lang = ctx.lang;
      u.rate = Math.min(2, Math.max(0.5, ctx.speed * (chunk.excl ? 1.05 : 1)));
      u.pitch = chunk.dlg && !ctx.voice.dlg ? 1.08 : 1;
      let started = false, done = false;
      const finish = (err) => {
        if (done) return; done = true; clearTimeout(watchdog);
        if (activeUtterance === u) activeUtterance = null;
        err ? reject(err) : resolve();
      };
      u.onstart = () => { started = true; };
      u.onend = () => finish();
      u.onerror = (e) => (e.error === 'interrupted' || e.error === 'canceled' ? finish() : finish(new Error(e.error)));
      // iOS bazen hiç başlamaz ve hiçbir olay göndermez: takılı kalmamak için bekçi
      const watchdog = setTimeout(() => {
        if (!started) { speechSynthesis.cancel(); finish(new Error('The iPhone voice did not start. Turn off silent mode, then tap ▶︎ again.')); }
      }, 6000);
      activeUtterance = u;
      speechSynthesis.resume();
      speechSynthesis.speak(u);
    });
  },
};

/* ---------------- 2) Piper (telefonda, ücretsiz) ---------------- */
let vitsPromise;
export function loadVits() {
  if (!vitsPromise) vitsPromise = import(VITS_URL).catch((e) => { vitsPromise = null; throw e; });
  return vitsPromise;
}
const PIPER_FALLBACK = {
  tr: ['tr_TR-dfki-medium', 'tr_TR-fahrettin-medium', 'tr_TR-fettah-medium'],
  nl: ['nl_NL-mls-medium', 'nl_BE-nathalie-medium', 'nl_BE-rdh-medium'],
  en: ['en_US-hfc_female-medium', 'en_US-lessac-medium', 'en_US-ryan-medium', 'en_GB-alba-medium'],
  de: ['de_DE-thorsten-medium', 'de_DE-kerstin-low'],
  fr: ['fr_FR-siwis-medium', 'fr_FR-upmc-medium'],
  es: ['es_ES-davefx-medium', 'es_MX-ald-medium'],
  it: ['it_IT-riccardo-x_low'],
  pt: ['pt_BR-faber-medium'],
  ru: ['ru_RU-irina-medium', 'ru_RU-denis-medium'],
};
let piperVoiceList;
const piper = {
  id: 'piper',
  name: 'Piper (on device)',
  desc: 'Free and unlimited. Audio is generated on the phone; each voice is downloaded once on first use (~20–70 MB). Works on the lock screen.',
  lockScreen: true,
  multilingual: false,
  chunk: { maxChars: 1 },
  concurrency: 1,
  async voices(lang) {
    try {
      if (!piperVoiceList) {
        const tts = await loadVits();
        const v = await tts.voices();
        piperVoiceList = (Array.isArray(v) ? v : Object.values(v)).map((x) => x.key || x.id || x).filter((k) => typeof k === 'string');
      }
      const list = piperVoiceList.filter((k) => k.toLowerCase().startsWith(lang + '_'));
      if (list.length) return list.map((k) => ({ id: k, name: prettyPiper(k) }));
    } catch (e) { console.warn('Piper ses listesi alınamadı', e); }
    return (PIPER_FALLBACK[lang] || []).map((k) => ({ id: k, name: prettyPiper(k) }));
  },
  async synth(chunk, ctx) {
    const tts = await loadVits().catch(() => { throw new Error("Can't load Piper. The first use needs an internet connection."); });
    const voiceId = chunk.dlg && ctx.voice.dlg ? ctx.voice.dlg : ctx.voice.main;
    if (!voiceId) throw new Error('No Piper voice selected for this language (Settings).');
    const wav = await watchdog(90000, 'Piper did not respond. Close and reopen the app, or choose another voice.',
      (kick) => tts.predict({ text: chunk.text, voiceId }, (p) => { kick(); ctx.onDownload?.(p); }));
    return padWav(wav, chunk.pauseAfter);
  },
};
function prettyPiper(k) {
  const [loc, name, q] = k.split('-');
  return `${(name || k).replace(/_/g, ' ')} · ${loc} · ${q || ''}`;
}

/* ---------------- 3) Azure (ayda 0,5M karakter ücretsiz) ---------------- */
const azureVoiceCache = new Map();
const AZ_STYLES = {
  narration: ['narration-relaxed', 'storytelling', 'narration-professional'],
  narrationExcl: ['excited', 'cheerful'],
  dialogue: ['chat', 'friendly'],
  dialogueExcl: ['excited', 'shouting', 'cheerful'],
  question: ['chat'],
};
/** "West Europe", "westeurope ", ya da endpoint URL'si → "westeurope" */
export function azureRegion(r) {
  let x = String(r || '').trim().toLowerCase();
  const m = x.match(/https?:\/\/([a-z0-9]+)\./);
  if (m) x = m[1];
  return x.replace(/[^a-z0-9]/g, '');
}
async function azureFetch(cfg, path, init = {}) {
  const region = azureRegion(cfg.region);
  const key = String(cfg.key || '').trim();
  let res;
  try {
    res = await fetch(`https://${region}.tts.speech.microsoft.com${path}`, {
      ...init, headers: { 'Ocp-Apim-Subscription-Key': key, ...(init.headers || {}) },
    });
  } catch {
    throw new Error(`Can't reach Azure for region "${region}". Check the region spelling (e.g. westeurope) and your internet connection.`);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`Azure rejected the key. Use KEY 1 from your Speech resource, and make sure region "${region}" matches the resource's Location.`);
  if (!res.ok) throw await httpError(res, 'Azure');
  return res;
}
async function azureList(cfg) {
  const key = `${azureRegion(cfg.region)}|${String(cfg.key).trim()}`;
  if (!azureVoiceCache.has(key)) {
    const res = await azureFetch(cfg, '/cognitiveservices/voices/list');
    azureVoiceCache.set(key, await res.json());
  }
  return azureVoiceCache.get(key);
}
const azure = {
  id: 'azure',
  name: 'Azure Neural',
  desc: 'Very natural voices, some with emotion styles. Free F0 tier: 0.5 million characters per month (about one novel). When the limit is reached you are throttled, not charged.',
  lockScreen: true,
  multilingual: false,
  needs: ['key', 'region'],
  chunk: { maxChars: 600 },
  concurrency: 2,
  async voices(lang, cfg) {
    if (!cfg?.key || !cfg?.region) return [];
    const list = await azureList(cfg); // hata mesajı ayarlarda gösterilir
    return list
      .filter((v) => v.Locale.toLowerCase().startsWith(lang))
      .map((v) => ({
        id: v.ShortName,
        name: `${v.LocalName || v.DisplayName} · ${v.Locale} · ${v.Gender === 'Female' ? 'F' : 'M'}${v.StyleList?.length ? ' · 🎭' : ''}`,
      }));
  },
  async synth(chunk, ctx) {
    const cfg = ctx.cfg;
    const voiceName = chunk.dlg && ctx.voice.dlg ? ctx.voice.dlg : ctx.voice.main;
    if (!voiceName) throw new Error('No Azure voice selected (Settings).');
    let style = null;
    if (cfg.styles !== false) {
      try {
        const v = (await azureList(cfg)).find((x) => x.ShortName === voiceName);
        const supported = v?.StyleList || [];
        const want = chunk.dlg ? (chunk.excl ? AZ_STYLES.dialogueExcl : chunk.q ? AZ_STYLES.question : AZ_STYLES.dialogue)
          : chunk.excl ? AZ_STYLES.narrationExcl : AZ_STYLES.narration;
        style = want.find((s) => supported.includes(s)) || null;
      } catch {}
    }
    const locale = voiceName.split('-').slice(0, 2).join('-');
    const body = xmlEsc(chunk.text).replace(/\n\n/g, '<break time="450ms"/>');
    const rate = chunk.excl ? '+4%' : '0%';
    let inner = `<prosody rate="${rate}">${body}</prosody>`;
    if (style) inner = `<mstts:express-as style="${style}">${inner}</mstts:express-as>`;
    const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${locale}"><voice name="${voiceName}">${inner}<break time="${chunk.pauseAfter || 0}ms"/></voice></speak>`;
    const res = await azureFetch(cfg, '/cognitiveservices/v1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3' },
      body: ssml,
    });
    return new Blob([await res.arrayBuffer()], { type: 'audio/mpeg' });
  },
};

/* ---------------- 4) OpenAI (ücretli) ---------------- */
const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer', 'verse'];
const openai = {
  id: 'openai',
  name: 'OpenAI',
  desc: 'Paid. With style instructions it gives one of the most theatrical readings. Reads all languages with one voice.',
  lockScreen: true,
  multilingual: true,
  needs: ['key'],
  chunk: { maxChars: 700 },
  concurrency: 2,
  async voices() { return OPENAI_VOICES.map((v) => ({ id: v, name: v })); },
  async synth(chunk, ctx) {
    const cfg = ctx.cfg;
    const voice = (chunk.dlg && ctx.voice.dlg) || ctx.voice.main || 'nova';
    const instructions = (cfg.tone || DEFAULT_TONE) + (chunk.dlg ? ' ' + DIALOGUE_TONE : '');
    const blob = await cloudFetch('OpenAI', cfg, 'https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { Authorization: `Bearer ${String(cfg.key).trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.model || 'gpt-4o-mini-tts', voice, input: chunk.text, instructions, response_format: 'mp3' }),
    });
    return new Blob([blob], { type: 'audio/mpeg' });
  },
};

/* ---------------- 5) ElevenLabs (sınırlı ücretsiz / ücretli) ---------------- */
const elevenVoiceCache = new Map();
const eleven = {
  id: 'eleven',
  name: 'ElevenLabs',
  desc: 'Among the most expressive voices. The free plan is very limited; a novel usually needs a paid plan.',
  lockScreen: true,
  multilingual: true,
  needs: ['key'],
  chunk: { maxChars: 700 },
  concurrency: 2,
  async voices(_lang, cfg) {
    if (!cfg?.key) return [];
    if (!elevenVoiceCache.has(cfg.key)) {
      const j = JSON.parse(await (await cloudFetch('ElevenLabs', cfg, 'https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': cfg.key } })).text());
      elevenVoiceCache.set(cfg.key, (j.voices || []).map((v) => ({ id: v.voice_id, name: `${v.name}${v.labels?.accent ? ' · ' + v.labels.accent : ''}` })));
    }
    return elevenVoiceCache.get(cfg.key);
  },
  async synth(chunk, ctx) {
    const cfg = ctx.cfg;
    const voice = (chunk.dlg && ctx.voice.dlg) || ctx.voice.main;
    if (!voice) throw new Error('No ElevenLabs voice selected (Settings).');
    const blob = await cloudFetch('ElevenLabs', cfg, `https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: chunk.text,
        model_id: cfg.model || 'eleven_multilingual_v2',
        previous_text: ctx.prevText || undefined,
        next_text: ctx.nextText || undefined,
        voice_settings: { stability: 0.38, similarity_boost: 0.75, style: 0.35, use_speaker_boost: true },
      }),
    });
    return new Blob([blob], { type: 'audio/mpeg' });
  },
};

/* ---------------- 6) Gemini (ücretsiz katman çok sınırlı) ---------------- */
const GEMINI_VOICES = ['Kore', 'Puck', 'Charon', 'Aoede', 'Fenrir', 'Leda', 'Orus', 'Zephyr', 'Callirrhoe', 'Enceladus',
  'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Gacrux', 'Achird', 'Sulafat', 'Vindemiatrix', 'Schedar'];
const gemini = {
  id: 'gemini',
  name: 'Gemini TTS',
  desc: 'Very expressive, follows style instructions. Free tier allows ~10 requests per day: fine for testing, not for a novel.',
  lockScreen: true,
  multilingual: true,
  needs: ['key'],
  chunk: { maxChars: 3500, crossParagraph: true, splitDialogue: false },
  concurrency: 1,
  async voices() { return GEMINI_VOICES.map((v) => ({ id: v, name: v })); },
  async synth(chunk, ctx) {
    const cfg = ctx.cfg;
    const voiceName = ctx.voice.main || 'Kore';
    const model = cfg.model || 'gemini-3.8-flash-tts';
    const prompt = `${cfg.tone || DEFAULT_TONE} Give each character's dialogue its own expressive delivery.\n\n${chunk.text}`;
    const blob = await cloudFetch('Gemini', cfg, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': cfg.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
      }),
    });
    const j = JSON.parse(await blob.text());
    const part = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
    if (!part) throw new Error('Gemini returned no audio.');
    const bytes = b64ToBytes(part.inlineData.data);
    const rate = Number((part.inlineData.mimeType || '').match(/rate=(\d+)/)?.[1] || 24000);
    const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / 2));
    const pad = Math.round((rate * (chunk.pauseAfter || 0)) / 1000);
    const out = new Int16Array(pcm.length + pad); out.set(pcm);
    return makeWav(out, rate);
  },
};

export const ENGINES = { piper, system, azure, openai, eleven, gemini };
export const ENGINE_ORDER = ['piper', 'system', 'azure', 'openai', 'eleven', 'gemini'];

/** Seçili motor ve dile göre ses tercihlerini döndürür. */
export function voicePrefs(settings, engineId, lang) {
  const e = ENGINES[engineId];
  if (!e) return {};
  const key = e.multilingual ? '*' : lang;
  return settings.voices?.[engineId]?.[key] || {};
}

/** Önbellek anahtarı için motor+ses imzası */
export function engineSignature(settings, engineId, lang) {
  const v = voicePrefs(settings, engineId, lang);
  const cfg = settings[engineId] || {};
  const raw = [engineId, v.main, v.dlg, cfg.model, cfg.styles, cfg.tone].join('|');
  let h = 0;
  for (let i = 0; i < raw.length; i++) h = (h * 31 + raw.charCodeAt(i)) >>> 0;
  return engineId + '-' + h.toString(36);
}
