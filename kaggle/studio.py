# Storyteller stüdyo sesi: Kaggle'da çalışır, uygulama (js/kaggle.js) her iş için gizli notebook'un içine koyar.
import os, sys, json, glob, time, zipfile, logging, re, subprocess
os.environ["TQDM_DISABLE"] = "1"; os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
import numpy as np

# ---------- Metin hazırlığı ----------
BIR = ["", "bir", "iki", "üç", "dört", "beş", "altı", "yedi", "sekiz", "dokuz"]
ON = ["", "on", "yirmi", "otuz", "kırk", "elli", "altmış", "yetmiş", "seksen", "doksan"]
def tr_sayi(n):
    if n == 0: return "sıfır"
    r = []
    for b, ad in ((10**9, "milyar"), (10**6, "milyon"), (1000, "bin")):
        if n >= b:
            k = n // b; n %= b
            r.append(ad if ad == "bin" and k == 1 else tr_sayi(k) + " " + ad)
    if n >= 100: r.append("yüz" if n < 200 else BIR[n // 100] + " yüz"); n %= 100
    if n >= 10: r.append(ON[n // 10]); n %= 10
    if n: r.append(BIR[n])
    return " ".join(r)
SIRA = {"bir": "birinci", "iki": "ikinci", "üç": "üçüncü", "dört": "dördüncü", "beş": "beşinci", "altı": "altıncı", "yedi": "yedinci", "sekiz": "sekizinci", "dokuz": "dokuzuncu", "on": "onuncu", "yirmi": "yirminci", "otuz": "otuzuncu", "kırk": "kırkıncı", "elli": "ellinci", "altmış": "altmışıncı", "yetmiş": "yetmişinci", "seksen": "sekseninci", "doksan": "doksanıncı", "yüz": "yüzüncü", "bin": "bininci", "milyon": "milyonuncu", "milyar": "milyarıncı"}
def tr_sira(n):
    w = tr_sayi(n).split(); w[-1] = SIRA.get(w[-1], w[-1]); return " ".join(w)
def sayilar(t, dil):
    """Rakamları yazıya çevirir: 7'sinde → yedisinde. Model rakamları sık sık yanlış okuyor."""
    if dil == "tr":
        t = re.sub(r"(?<=\d)\.(?=\d{3}(?!\d))", "", t)
        t = re.sub(r"%\s?(\d+)", r"yüzde \1", t)
        t = re.sub(r"\b(\d{1,12}),(\d{1,3})\b", lambda m: tr_sayi(int(m[1])) + " virgül " + tr_sayi(int(m[2])), t)
        t = re.sub(r"\b(\d{1,4})\.(?=\s+[a-zçğıöşü])", lambda m: tr_sira(int(m[1])), t)
        return re.sub(r"\d{1,12}(?:['’](?=[a-zçğıöşü]))?", lambda m: tr_sayi(int(re.sub(r"\D", "", m[0]))), t)
    try:
        from num2words import num2words
        def cevir(m):
            n = int(m[0]); return num2words(n, lang=dil, **({"to": "year"} if 1100 <= n < 2000 else {}))
        return re.sub(r"(?<![\w.,])\d{1,9}(?![\w]|[.,]\d)", cevir, t)
    except Exception: return t
def duz(t, dil):
    t = sayilar(t, dil).replace("İ", "i").replace("I", "ı" if dil == "tr" else "i").lower()
    t = t.translate(str.maketrans("âîû", "aiu"))
    return re.sub(r"[\W_]+", "", t)
def fark_orani(a, b):
    """Harf hata oranı (0 = birebir aynı)."""
    d = np.arange(len(b) + 1)
    for i, x in enumerate(a, 1):
        yeni = [i]
        for j, y in enumerate(b, 1): yeni.append(min(yeni[-1] + 1, d[j] + 1, d[j - 1] + (x != y)))
        d = yeni
    return d[-1] / max(1, len(a))
def bol(t, n=280):
    """Çok uzun cümleyi virgül veya boşluktan böl (model tek seferde ~40 sn üretebilir)."""
    r = []
    while len(t) > n:
        k = max(t.rfind(c, 80, n) for c in ",;:") + 1 or t.rfind(" ", 80, n) or n
        if k <= 0: k = n
        r.append(t[:k].strip()); t = t[k:].strip()
    return r + ([t] if t else [])

# ---------- Ses düzeltme ----------
def kirp(w, sr):
    """Konuşma dışındaki nefes/hışırtıyı baştan ve sondan keser, kenarları yumuşatır."""
    a = sr // 100; n = len(w) // a
    if n < 20: return w
    e = 20 * np.log10(np.sqrt((w[:n * a].reshape(n, a) ** 2).mean(1)) + 1e-6)
    e = np.convolve(np.pad(e, 1, mode="edge"), np.ones(3) / 3, "valid")
    ust = np.percentile(e, 95); guclu = np.where(e > ust - 10)[0]
    if not len(guclu): return w
    # Ana konuşmadan 0,35 sn'den uzun boşlukla ayrılmış kısa son patlama konuşma değildir
    grup = np.split(guclu, np.where(np.diff(guclu) > 35)[0] + 1)
    while len(grup) > 1 and len(grup[-1]) < 6: grup.pop()
    while len(grup) > 1 and len(grup[0]) < 6: grup.pop(0)
    i, j = grup[0][0], grup[-1][-1]
    while i > 0 and e[i - 1] > ust - 32 and grup[0][0] - i < 20: i -= 1
    while j < n - 1 and e[j + 1] > ust - 28 and j - grup[-1][-1] < 25: j += 1
    w = w[max(0, i - 3) * a:min(n, j + 4) * a].copy()
    f, g = min(len(w) // 4, sr // 100), min(len(w) // 3, sr * 6 // 100)
    w[:f] *= np.linspace(0, 1, f); w[-g:] *= np.linspace(1, 0, g) ** 1.5
    return w
def seviye(w, sr):
    """10 ms'lik dilimlerde ses düzeyi (dB)."""
    a = sr // 100; n = len(w) // a
    e = 20 * np.log10(np.sqrt((w[:n * a].reshape(n, a) ** 2).mean(1)) + 1e-6)
    return np.convolve(np.pad(e, 1, mode="edge"), np.ones(3) / 3, "valid")
def kuyruk(w, sr, ref, oku):
    """Kısaldıkça yeniden bakar: uzun hışırtıda ilk dinleme yanıltabiliyor."""
    for _ in range(3):
        n = kuyruk1(w, sr, ref, oku)
        if n >= len(w): break
        w = w[:n]
    return len(w)
def kuyruk1(w, sr, ref, oku):
    """Model bazen cümle bittikten sonra durmayıp hışırtı üretir. Sondan kısaltarak dinletir:
    metin hâlâ eksiksiz duyuluyorsa kesilen yer konuşma değildir. oku(liste) → sade metinler.
    Dönüş: konuşmanın bittiği örnek sayısı (kesilecek bir şey yoksa len(w))."""
    sn = len(w) / sr; e = seviye(w, sr); ust = np.percentile(e, 90)
    ses = np.where(e > ust - 40)[0]
    if sn < 1 or len(ref) < 4 or not len(ses): return len(w)
    son = min(sn, (ses[-1] + 1) / 100)  # sondaki sessiz duraklama hariç
    def saglam(kes):
        kes = [k for k in kes if son - k > 0.5]
        if not kes: return []
        y = oku([w] + [w[:int((son - k) * sr)] for k in kes]); tam = fark_orani(ref, y[0])
        # Son harfler de duyulmalı: yarım kalan son sözcük kabul edilmez
        return [k for k, m in zip(kes, y[1:]) if fark_orani(ref, m) <= tam + 1e-9 and m[-3:] == ref[-3:]]
    en = 0
    for k, adim in ((saglam([0.3, 0.6, 1.0, 1.5, 2.2, 3.0, 4.0, 5.5, 7.5, 10.0]), 0), (None, 1)):
        if adim:
            if not en: break
            ust_k = next((x for x in (0.6, 1.0, 1.5, 2.2, 3.0, 4.0, 5.5, 7.5, 10.0) if x > en), en + 1)
            k = saglam(list(np.arange(en + 0.1, ust_k, 0.1)))
        en = max([en] + k)
    if en < 0.35: return len(w)
    # Whisper yarım son heceyi tamamlayabiliyor: kesim, sonraki 0,7 sn içindeki en sessiz 0,1 sn'lik aralığa konur.
    # Son hecenin ardındaki sessizlik daha derinse (hışırtı yoksa) hiçbir şey kesilmemiş olur.
    d = np.convolve(np.pad(np.maximum(e, ust - 45), 5, mode="edge"), np.ones(10) / 10, "valid")
    i = int((son - en) * 100); d = d[i:i + 70]
    if len(d) < 5: return len(w)
    j = i + int(np.where(d <= d.min() + 2)[0][0])
    # Aralık yeterince sessiz değilse konuşmanın ortasıdır; dokunma
    if d.min() > ust - 14 or son - j / 100 < 0.15: return len(w)
    return min(len(w), (j + 1) * sr // 100)
def kes(w, sr, son):
    if son >= len(w): return w
    w = w[:son].copy(); g = min(son, sr * 5 // 100); w[-g:] *= np.linspace(1, 0, g); return w
def tempo(w, sr, oran):
    """Perdeyi bozmadan yavaşlatır/hızlandırır."""
    r = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "f32le", "-ar", str(sr), "-ac", "1", "-i", "-", "-af", f"atempo={oran:.3f}", "-f", "f32le", "-"], input=w.astype("float32").tobytes(), capture_output=True)
    return np.frombuffer(r.stdout, "float32").copy() if r.returncode == 0 and r.stdout else w

DOGAL, HEDEF = 18.0, 15.0  # saniyede harf (boşluk dahil): modelin kendi hızı ve dinlemesi rahat hız

def isci(job, no, adet, klasor):
    import torch, soundfile as sf, librosa
    from transformers import WhisperForConditionalGeneration, WhisperProcessor
    logging.disable(logging.WARNING)
    dev = "cuda" if torch.cuda.is_available() else "cpu"; dt = torch.float16 if dev == "cuda" else torch.float32
    # İki kart aynı anda kurulursa ortak dosyalarda çakışıp biri çöküyor: sırayla yükle
    import fcntl
    kilit = open("/tmp/yukleme.kilit", "w"); fcntl.flock(kilit, fcntl.LOCK_EX)
    ses_ornegi = job.get("voice") or {}  # {file, ex, cfg}: örnek kayıtlı seslendirici · {engine: "yazgi", name}: Türkçe model
    yazgi = ses_ornegi.get("engine") == "yazgi"; dil = job["lang"]
    if yazgi:
        from huggingface_hub import snapshot_download
        from yazgi_tts import YazgiTTS, RATE
        model = YazgiTTS(snapshot_download(YAZGI, revision=YAZGI_SURUM, allow_patterns=YAZGI_DOSYA), device=dev); sr = RATE
    else:
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS
        model = ChatterboxMultilingualTTS.from_pretrained(device=dev); sr = model.sr
    ad = os.environ.get("KONTROL_MODELI", "openai/whisper-large-v3-turbo")
    kulak_p = WhisperProcessor.from_pretrained(ad); kulak = WhisperForConditionalGeneration.from_pretrained(ad, dtype=dt).to(dev).eval()
    def oku(L):
        x = kulak_p([librosa.resample(w, orig_sr=sr, target_sr=16000) for w in L], sampling_rate=16000, return_tensors="pt").input_features.to(dev, dt)
        with torch.inference_mode(): y = kulak.generate(x, language=dil, task="transcribe", max_new_tokens=400)
        return [duz(t, dil) for t in kulak_p.batch_decode(y, skip_special_tokens=True)]
    ex, cfg = 0.5, 0.5
    if ses_ornegi and not yazgi:
        ex, cfg = ses_ornegi["ex"], ses_ornegi["cfg"]; model.prepare_conditionals(ses_ornegi["file"], exaggeration=ex)
    def uret(t):
        """En çok 4 kez dener; doğru okunan ve hızı makul olanı seçer."""
        en_iyi = None; ref = duz(t, dil); kisa = len(ref) < 10
        for d in range(4):
            w = kirp(model.generate(t, language_id=dil, exaggeration=ex, cfg_weight=cfg if d < 2 else min(cfg, 0.3), temperature=0.8 if d < 2 else 0.65).squeeze(0).numpy(), sr)
            hata = fark_orani(ref, oku([w])[0]); w = kes(w, sr, kuyruk(w, sr, ref, oku))  # cümleden sonraki hışırtı
            hiz = len(t) / (len(w) / sr)
            puan = hata * 5 + max(0, abs(np.log(hiz / DOGAL)) - (0.8 if kisa else 0.25))
            if en_iyi is None or puan < en_iyi[0]: en_iyi = (puan, w, hata, hiz)
            if hata <= 0.06 and (6 if kisa else 11) < hiz < 24: break
        _, w, hata, hiz = en_iyi
        if hiz > HEDEF * 1.04: w = tempo(w, sr, max(0.78, HEDEF / hiz))
        w = w * min(4.0, 0.1 / max(1e-4, float(np.sqrt((w ** 2).mean())))); w = w * min(1.0, 0.95 / max(1e-4, abs(w).max()))
        return w, hata, d + 1
    def uret_tr(t):
        """Türkçe model: kelimeleri tam söyler, sayıları kendi okur. Yanlış duyulursa en çok 3 kez dener."""
        en_iyi = None; ref = duz(t, dil)
        for d in range(3):
            w = model.say(t, voice=ses_ornegi["name"], seed=d + 1); hata = fark_orani(ref, oku([w])[0])
            if en_iyi is None or hata < en_iyi[1]: en_iyi = (w, hata)
            if hata <= 0.04: break
        w, hata = en_iyi
        w = w * min(4.0, 0.1 / max(1e-4, float(np.sqrt((w ** 2).mean())))); w = w * min(1.0, 0.95 / max(1e-4, abs(w).max()))
        return w, hata, d + 1
    kilit.close()
    print(f"kart {no + 1} hazır", flush=True)
    for p in job["parts"][no::adet]:
        yol0 = f"{klasor}/{p['no']:06d}"
        if os.path.exists(yol0 + ".json"): continue  # yeniden başlatıldıysa kaldığı yerden
        try:
            r = [uret_tr(p["text"])] if yazgi else [uret(x) for x in bol(sayilar(p["text"], dil))]
            es = np.zeros(int(sr * 0.15), "float32"); dizi = []
            for k, x in enumerate(r): dizi += ([es] if k else []) + [x[0]]
            ses = np.concatenate(dizi + [np.zeros(int(sr * p["pause"] / 1000), "float32")]).astype("float32")
            yol = yol0
            sf.write(yol + ".mp3", ses, sr, format="MP3", subtype="MPEG_LAYER_III")
            bilgi = {"no": p["no"], "sn": len(ses) / sr, "hata": max(x[1] for x in r), "deneme": max(x[2] for x in r)}
        except Exception as e:
            bilgi = {"no": p["no"], "atlandi": str(e)[:200]}
        with open(yol0 + ".tmp", "w") as f: json.dump(bilgi, f)
        os.rename(yol0 + ".tmp", yol0 + ".json")

PY = os.environ.get("STUDYO_PY", "/tmp/tts/bin/python")
KUR = """
uv venv -q --clear --python 3.11 /tmp/tts
uv pip install -q --python /tmp/tts/bin/python "chatterbox-tts==0.1.7" "setuptools<81" num2words
"""
# yazgı-tts-1 (Apache-2.0): yalnızca Türkçe; sürüm sabit
YAZGI, YAZGI_SURUM, YAZGI_DOSYA = "erkamk/yazgi-tts-1", "744c2a5101cc53c482fcc9a6202287b359d55017", ["config.json", "model.pt", "codec.pt", "voices/*"]
KUR_YAZGI = f"uv pip install -q --python /tmp/tts/bin/python 'yazgi-tts[hub] @ https://huggingface.co/{YAZGI}/resolve/{YAZGI_SURUM}/dist/yazgi_tts-0.1.0-py3-none-any.whl'"
def yukle(depo, ref):
    if os.environ.get("STUDYO_TEST"): print("depo:", sorted(os.listdir(depo)), flush=True); return
    for d in range(4):
        r = subprocess.run([sys.executable, "-W", "ignore", "-c", f"import kagglehub; kagglehub.dataset_upload({ref!r}, {depo!r}, version_notes='audio')"], capture_output=True, text=True)
        if r.returncode == 0: return
        print("Yükleme denemesi olmadı:", r.stderr[-1500:], flush=True); time.sleep(30 * (d + 1))
    raise RuntimeError("Ses Kaggle deposuna kaydedilemedi.")

def baglantilar(job, index):
    """Uygulamanın indirebilmesi için bağlantıları bırakır; olmazsa uygulama kendisi yeniden ister."""
    if os.environ.get("STUDYO_TEST") or not job.get("links"): return
    try:
        r = subprocess.run([sys.executable, "-W", "ignore", "/tmp/links.py", job["dataset"], job["links"], job["run"], str(len(index["files"]))] + (["--done"] if index["done"] else []), capture_output=True, text=True, timeout=600)
        print((r.stdout + r.stderr)[-600:], flush=True)
    except Exception as e: print("Bağlantılar bırakılamadı:", e, flush=True)

def ana(is_yolu):
    t0 = time.time(); job = json.load(open(is_yolu, encoding="utf-8")); klasor, depo = "/tmp/parcalar", "/tmp/depo"
    for d in (klasor, depo):
        os.makedirs(d, exist_ok=True)
        for f in glob.glob(d + "/*"): os.remove(f)
    J = []
    for b in job["chapters"]:
        L = b["parts"]
        for a, c in zip(L, L[1:] + [None]):
            a["text"] = re.sub(r"^[\s•·*—–-]+", "", re.sub(r"\s+", " ", a["text"])).strip()
            # Cümle ortasında bölünmüş parça: uzun duraklama ve nokta tonlaması olmasın
            if a["text"] and not re.search(r"[.!?…:;,\"'”’»)]$", a["text"]) and c and c["i"] == a["i"] + 1 and c["text"].lstrip()[:1].islower():
                a["text"] += ","; a["pause"] = 40
            if re.search(r"\w", a["text"]): J.append({**a, "ch": b["ch"], "no": len(J)})
    json.dump({"lang": job["lang"], "voice": job.get("voice"), "parts": J}, open("/tmp/is.json", "w"))
    bolum = {b["ch"]: b for b in job["chapters"]}
    kart = len(subprocess.run("nvidia-smi -L", shell=True, capture_output=True, text=True).stdout.strip().splitlines())
    if not kart and not os.environ.get("STUDYO_TEST"): sys.exit("❌ Kaggle ekran kartı vermedi.")
    kart = max(1, min(kart, len(J))); print(f"{len(J)} parça, {kart} ekran kartı", flush=True)
    index0 = {"run": job["run"], "total": len(J), "ready": 0, "seconds": 0, "done": False, "files": []}
    if not os.environ.get("STUDYO_TEST"):
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "uv"], check=True)
        subprocess.run(KUR, shell=True, check=True, executable="/bin/bash")
        yazgi = (job.get("voice") or {}).get("engine") == "yazgi"
        if yazgi: subprocess.run(KUR_YAZGI, shell=True, check=True, executable="/bin/bash")
        model_indir = f"s({YAZGI!r}, revision={YAZGI_SURUM!r}, allow_patterns={YAZGI_DOSYA!r})" if yazgi else "s('ResembleAI/chatterbox', allow_patterns=['ve.pt','t3_mtl23ls_v2.safetensors','s3gen.pt','grapheme_mtl_merged_expanded_v1.json','conds.pt','Cangjie5_TC.json'])"
        # Modelleri bir kez indir (iki işçi aynı anda indirmesin)
        subprocess.run([PY, "-W", "ignore", "-c", f"from huggingface_hub import snapshot_download as s; {model_indir}; s('openai/whisper-large-v3-turbo', allow_patterns=['*.json','*.txt','model.safetensors'])"], check=True, stderr=subprocess.DEVNULL)
    json.dump(index0, open(depo + "/index.json", "w")); yukle(depo, job["dataset"])  # depo sorunu varsa hemen ortaya çıksın
    t1 = time.time(); log = [open(f"/tmp/isci{k}.log", "w") for k in range(kart)]
    baslat = lambda k: subprocess.Popen([PY, "-W", "ignore", __file__, "--isci", str(k), str(kart), klasor], env={**os.environ, "CUDA_VISIBLE_DEVICES": str(k)}, stdout=log[k], stderr=subprocess.STDOUT)
    P = [baslat(k) for k in range(kart)]; hak = [3] * kart
    R, bitti, index = {}, set(), index0
    def paketle(son):
        """Hazır parçaları bölüm bölüm küçük paketlere koyup Kaggle deposuna yükler."""
        yeni = [J[n] for n in sorted(R) if n not in bitti]
        k = 0
        while k < len(yeni):
            grup, boy = [], 0
            while k < len(yeni) and boy < 8e6 and (not grup or grup[0]["ch"] == yeni[k]["ch"]):
                p = yeni[k]; k += 1; bitti.add(p["no"])
                if "sn" in R[p["no"]]: grup.append(p); boy += os.path.getsize(f"{klasor}/{p['no']:06d}.mp3")
            if not grup: continue
            b = bolum[grup[0]["ch"]]; ad = f"p{len(index['files']) + 1:04d}.bin"; sn = sum(R[p["no"]]["sn"] for p in grup)
            man = {"format": "storyteller-audio", "v": 1, "book": job["book"], "title": job["title"], "lang": job["lang"], "ch": b["ch"], "chapter": b["chapter"], "print": b["print"], "seconds": sn, "voice": (job.get("voice") or {}).get("id", "default"),
                "parts": [{"i": p["i"], "file": f"{p['i']:05d}.mp3", "err": round(R[p["no"]]["hata"], 3)} for p in grup]}
            with zipfile.ZipFile(f"{depo}/{ad}", "w", zipfile.ZIP_STORED) as z:
                z.writestr("manifest.json", json.dumps(man, ensure_ascii=False))
                for p in grup: z.write(f"{klasor}/{p['no']:06d}.mp3", f"{p['i']:05d}.mp3"); os.remove(f"{klasor}/{p['no']:06d}.mp3")
            index["files"].append(ad); index["ready"] += len(grup); index["seconds"] += sn
        index["done"] = son
        json.dump(index, open(depo + "/index.json", "w"))
        try: yukle(depo, job["dataset"])
        except RuntimeError as e:
            if son: raise
            print(e, "Sonra yeniden denenecek.", flush=True); return
        print(f"📦 {index['ready']}/{len(J)} parça hazır, {index['seconds']/60:.1f} dk ses", flush=True)
        baglantilar(job, index)
    boy = [len(p["text"]) for p in J]; toplam = sum(boy); son_yazi = 0; hedef = 5 * 60
    while True:
        for k, p in enumerate(P):
            if p.poll() not in (0, None) and hak[k]:
                hak[k] -= 1; print(f"kart {k + 1} durdu, yeniden başlatılıyor", flush=True); time.sleep(5); P[k] = baslat(k)
        calisan = any(p.poll() is None for p in P)
        for f in glob.glob(klasor + "/*.json"):
            n = int(os.path.basename(f)[:6])
            if n not in R: R[n] = json.load(open(f))
        g = time.time() - t1
        if len(R) - son_yazi >= 25 or not calisan:
            son_yazi = len(R); biten = sum(boy[n] for n in R)
            print(f"{len(R)}/{len(J)} parça · {sum(r.get('sn', 0) for r in R.values())/60:.1f} dk ses · geçen {g/60:.0f} dk · kalan ~{g/max(1, biten)*(toplam-biten)/60:.0f} dk", flush=True)
        if not calisan: break
        if time.time() - t0 > job.get("maxSec", 39600):
            print("Süre sınırı: kalan parçalar sonraki işe bırakıldı.", flush=True)
            for p in P: p.kill()
            break
        if sum(R[n].get("sn", 0) for n in R if n not in bitti) >= hedef: paketle(False); hedef = (90 if (job.get("voice") or {}).get("engine") == "yazgi" else 20) * 60  # hızlı modelde sık yükleme işi yavaşlatır
        time.sleep(3)
    for n, r in R.items():
        if "atlandi" in r: print(f"Parça {n} atlandı: {r['atlandi']}")
    if any(p.returncode not in (0, None, -9) for p in P):
        for k in range(kart): print(f"--- kart {k+1} ---\n" + open(f"/tmp/isci{k}.log").read()[-1500:])
    if not any("sn" in r for r in R.values()): sys.exit("❌ Hiç ses üretilemedi.")
    paketle(True); g = time.time() - t0
    print(f"✅ Bitti: {index['seconds']/60:.1f} dakikalık ses, toplam {g/60:.1f} dakika, tam anlaşılmayan parça: {sum(r.get('hata', 0) > .15 for r in R.values())}")

if __name__ == "__main__":
    if sys.argv[1] == "--isci": isci(json.load(open("/tmp/is.json")), int(sys.argv[2]), int(sys.argv[3]), sys.argv[4])
    else: ana(sys.argv[1])
