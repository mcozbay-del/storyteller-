// Stüdyo sesi için seçilebilen seslendiriciler. Örnek kayıtlar yapay seslerdir (Kokoro, Apache-2.0); gerçek bir kişinin sesi değildir.
// ref: modele verilen kısa kayıt · sample: seçim ekranında dinletilen Türkçe örnek · ex/cfg: anlatım canlılığı ve sıkılığı
// engine 'yazgi': yalnızca Türkçe için eğitilmiş model (yazgı-tts-1, Apache-2.0, yapay sesler); kelime sonlarını yutmaz, duygusu daha az
const YAZGI = [['kerem', 'Kerem', 'male-01', 'deep, warm narrator'], ['selim', 'Selim', 'male-04', 'low and soft'], ['nermin', 'Nermin', 'female-02', 'low, strong and calm'], ['derya', 'Derya', 'female-04', 'clear and relaxed']]
  .map(([id, name, voice, note]) => ({ id, name, voice, note: `Clear Turkish: ${note}`, engine: 'yazgi', lang: 'tr', sample: `voices/${id}-tr.mp3` }));
export const NARRATORS = [
  ...YAZGI,
  { id: 'default', name: 'Standard', note: 'Very lively, but can swallow word endings', sample: 'voices/default-tr.mp3' },
  { id: 'onyx', name: 'Onyx', note: 'The deepest voice', ref: 'voices/onyx.mp3', sample: 'voices/onyx-tr.mp3', ex: 0.8, cfg: 0.3 },
  { id: 'michael', name: 'Michael', note: 'Deep and warm', ref: 'voices/michael.mp3', sample: 'voices/michael-tr.mp3', ex: 0.8, cfg: 0.3 },
  { id: 'lewis', name: 'Lewis', note: 'Deep and calm', ref: 'voices/lewis.mp3', sample: 'voices/lewis-tr.mp3', ex: 0.8, cfg: 0.3 },
  { id: 'george', name: 'George', note: 'Deep, British stage style', ref: 'voices/george.mp3', sample: 'voices/george-tr.mp3', ex: 0.8, cfg: 0.3 },
  { id: 'fenrir', name: 'Fenrir', note: 'Strong and lively', ref: 'voices/fenrir.mp3', sample: 'voices/fenrir-tr.mp3', ex: 0.8, cfg: 0.3 },
];
export const narrator = (id) => NARRATORS.find((n) => n.id === id) || NARRATORS.find((n) => n.id === 'default');
export const narratorsFor = (lang) => NARRATORS.filter((n) => !n.lang || n.lang === lang);
