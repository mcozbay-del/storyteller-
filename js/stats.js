// Dinleme istatistikleri: gün başına saniye. Yalnızca bu telefonda (localStorage) tutulur.
const KEY = 'stats';
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } };

export function addListening(sec) {
  const s = read();
  const k = dayKey(new Date());
  s[k] = (s[k] || 0) + sec;
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {}
}

/** { today, week, total, streak, days:[{date, sec}] } — seri: art arda en az 1 dakika dinlenen günler */
export function listeningStats() {
  const s = read();
  const at = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d; };
  const sec = (n) => s[dayKey(at(n))] || 0;
  const days = Array.from({ length: 7 }, (_, n) => ({ date: at(n), sec: sec(n) }));
  let streak = 0;
  for (let n = sec(0) >= 60 ? 0 : 1; sec(n) >= 60; n++) streak++;
  return { today: sec(0), week: days.reduce((a, d) => a + d.sec, 0), total: Object.values(s).reduce((a, b) => a + b, 0), streak, days };
}

export function fmtDuration(sec) {
  const m = Math.round(sec / 60);
  if (m < 1) return sec > 0 ? '<1 min' : '0 min';
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}
