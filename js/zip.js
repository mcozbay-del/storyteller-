// Minimal ZIP reader (EPUB dosyaları için). Harici kütüphane gerektirmez.
// Deflate açma işi tarayıcının DecompressionStream('deflate-raw') özelliğiyle yapılır (iOS 16.4+).

const td = new TextDecoder('utf-8');

async function inflateRaw(bytes) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function openZip(arrayBuffer) {
  const buf = new Uint8Array(arrayBuffer);
  const dv = new DataView(arrayBuffer);
  // End of central directory kaydını sondan ara
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Geçerli bir ZIP/EPUB dosyası değil');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = td.decode(buf.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, csize, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }

  async function readBytes(name) {
    let e = entries.get(name);
    if (!e) {
      // büyük/küçük harf ve URL kodlaması farklarını tolere et
      const want = safeDecode(name).toLowerCase();
      for (const [k, v] of entries) if (safeDecode(k).toLowerCase() === want) { e = v; break; }
    }
    if (!e) return null;
    const lo = e.localOff;
    const nLen = dv.getUint16(lo + 26, true);
    const xLen = dv.getUint16(lo + 28, true);
    const start = lo + 30 + nLen + xLen;
    const data = buf.subarray(start, start + e.csize);
    if (e.method === 0) return data;
    if (e.method === 8) return inflateRaw(data);
    throw new Error('Desteklenmeyen sıkıştırma: ' + e.method);
  }

  return {
    names: [...entries.keys()],
    readBytes,
    async readText(name) {
      const b = await readBytes(name);
      return b ? td.decode(b) : null;
    },
  };
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}
