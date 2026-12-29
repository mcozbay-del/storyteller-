// Art arda gelen stüdyo seslerini (MP3) tek bir kesintisiz sese birleştirir. Her cümlede kaynak değişirse iOS,
// ekran kilitliyken aradaki boşlukta uygulamayı donduruyor. Yeniden kodlama yok: MP3 kareleri uç uca eklenir.
const KBPS2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]; // MPEG-2 Layer III
const KBPS1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]; // MPEG-1 Layer III
const RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000] };

function frame(b, o) {
  if (o + 4 > b.length || b[o] !== 0xff || (b[o + 1] & 0xe6) !== 0xe2) return null; // eşleme + Layer III
  const v = (b[o + 1] >> 3) & 3, k = (v === 3 ? KBPS1 : KBPS2)[b[o + 2] >> 4], rate = RATES[v]?.[(b[o + 2] >> 2) & 3];
  if (!k || !rate) return null;
  return { size: Math.floor((v === 3 ? 144000 : 72000) * k / rate) + ((b[o + 2] >> 1) & 1), sec: (v === 3 ? 1152 : 576) / rate, v, mono: (b[o + 3] >> 6) === 3 };
}
const side = (f) => (f.v === 3 ? (f.mono ? 17 : 32) : (f.mono ? 9 : 17)); // başlıktan sonraki yan bilgi

/** Bilgi karesi (Xing/Info) atılmış kareler: { data, sizes, sec, head } */
export function readMp3(b) {
  let o = 0;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) o = 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]);
  let start = o, sec = 0, head = null, f;
  const sizes = [];
  while ((f = frame(b, o)) && o + f.size <= b.length) {
    const tag = String.fromCharCode(...b.subarray(o + 4 + side(f), o + 8 + side(f)));
    if (!head && (tag === 'Xing' || tag === 'Info')) { o += f.size; start = o; continue; }
    head ||= { bytes: b.slice(o, o + 4), ...f };
    sizes.push(f.size); sec += f.sec; o += f.size;
  }
  return head && { data: b.subarray(start, o), sizes, sec, head };
}

/** items: [{ i, mp3 } | { i, ms }] (ms: sessizlik) → { blob, starts: Map(i → sn), sec }; biçim uyuşmazsa orada biter */
export function joinMp3(items) {
  const head = items.find((x) => x.mp3)?.mp3.head;
  if (!head) return null;
  const out = [], sizes = [], starts = new Map();
  let sec = 0;
  for (const x of items) {
    if (x.mp3) {
      const h = x.mp3.head;
      if (h.v !== head.v || h.sec !== head.sec || h.mono !== head.mono) break;
      starts.set(x.i, sec); out.push(x.mp3.data); sec += x.mp3.sec;
      for (const s of x.mp3.sizes) sizes.push(s);
    } else {
      const one = new Uint8Array(1024); // en düşük hızda boş kare = sessizlik
      one.set(head.bytes); one[1] |= 1; one[2] = (one[2] & 0x0c) | 0x10;
      const n = Math.max(1, Math.round(x.ms / 1000 / head.sec)), size = frame(one, 0).size;
      starts.set(x.i, sec); sec += n * head.sec;
      for (let k = 0; k < n; k++) { out.push(one.subarray(0, size)); sizes.push(size); }
    }
  }
  // Toplam süreyi bildiren bilgi karesi; olmazsa Safari süreyi yanlış tahmin eder
  const info = new Uint8Array(4096);
  info.set(head.bytes); info[1] |= 1; info[2] = (info[2] & 0x0c) | ((head.v === 3 ? 5 : 8) << 4);
  const size = frame(info, 0).size, dv = new DataView(info.buffer), at = 4 + side(head), bytes = sizes.reduce((a, b) => a + b, size);
  info.set([0x58, 0x69, 0x6e, 0x67], at); // "Xing"
  dv.setUint32(at + 4, 7); dv.setUint32(at + 8, sizes.length); dv.setUint32(at + 12, bytes);
  for (let k = 0, n = 0, acc = size; k < 100; k++) {
    while (n < Math.floor(k * sizes.length / 100)) acc += sizes[n++];
    info[at + 16 + k] = Math.min(255, Math.floor(acc / bytes * 256));
  }
  return { blob: new Blob([info.subarray(0, size), ...out], { type: 'audio/mpeg' }), starts, sec };
}
