# 📚 Sesli Kitaplık

Kendi e-kitaplarını (EPUB, PDF, TXT) iPhone'da sesli dinlemeni sağlayan bir web uygulaması (PWA).
Kitaplar **sadece telefonunda** saklanır; sunucu yok, hesap yok.

## Özellikler (v1)
- Kapaklı kütüphane ekranı, kitap başına ilerleme çubuğu
- Oynatıcı: oynat/duraklat, ±30 sn, bölüm listesi, hız (0.75×–2×), uyku zamanlayıcı, kaldığın cümleden devam
- **Kilit ekranı ve AirPods kontrolü** (Piper ve bulut sesleri)
- Okunan cümle metinde vurgulanır; bir cümleye dokununca oradan okur
- Diyaloglar otomatik algılanır, karakterler için ayrı ses seçilebilir
- **Kelime modu**: kelimeye dokun, çevirisini gör, kelime defterine kaydet, CSV olarak dışa aktar
- 6 ses motoru:

| Motor | Ücret | Kilit ekranı | Not |
|---|---|---|---|
| Piper (telefonda) | Ücretsiz, sınırsız | ✅ | Varsayılan. Ses ilk kullanımda bir kez indirilir |
| iPhone sesi | Ücretsiz | ❌ | Ekran açıkken. Premium sesleri iOS ayarlarından indir |
| Azure Neural | Ayda 0,5M karakter ücretsiz | ✅ | Çok doğal, bazı seslerde duygu stilleri |
| OpenAI | Ücretli | ✅ | Üslup talimatı ile en oyunculu anlatım |
| ElevenLabs | Kısıtlı ücretsiz / ücretli | ✅ | Çok duygulu |
| Gemini TTS | Günde ~10 istek ücretsiz | ✅ | Deneme amaçlı |

## Kurulum (GitHub Pages)
1. GitHub'da yeni bir repo aç, örn. `sesli-kitaplik` (Public).
2. Bu klasördeki tüm dosyaları repoya yükle (**Add file › Upload files**; klasör yapısı aynı kalsın).
3. **Settings › Pages › Source: Deploy from a branch › main / (root)** → Save.
4. 1–2 dakika sonra adres: `https://KULLANICI_ADIN.github.io/sesli-kitaplik/`

## iPhone ana ekrana ekleme
1. Adresi **Safari**'de aç.
2. Paylaş düğmesi › **Ana Ekrana Ekle** › Ekle.
3. Uygulamayı ana ekrandaki simgeden aç (kilit ekranı kontrolü bu şekilde en iyi çalışır).

## Kullanım ipuçları
- **+** ile kitap ekle (Dosyalar uygulamasından seçilir).
- Kilit ekranında kesintisiz dinlemek için oynatıcıda **⬇︎ Bölümü hazırla**'ya bas, bitene kadar uygulama açık kalsın. Sonra ekranı kilitleyebilirsin.
- Kitabın dili yanlış algılandıysa: kitap kartında **⋯ › Kitabın dili**.
- Kelime modunda çeviri dili Ayarlar'dan değiştirilebilir (varsayılan Türkçe).

## Azure ücretsiz anahtarı (isteğe bağlı)
1. https://portal.azure.com adresinde ücretsiz hesap aç (kart doğrulaması istenebilir).
2. **Create a resource › Speech** → Pricing tier: **Free F0**, Region: örn. **West Europe**.
3. Kaynak açılınca **Keys and Endpoint** sayfasından **KEY 1** ve **Location/Region** değerini kopyala.
4. Uygulamada Ayarlar › Azure Neural › anahtarı ve bölgeyi (örn. `westeurope`) gir.

## Paylaşım
Adresi arkadaşlarına göndermen yeterli. Herkesin kitapları, kelimeleri ve API anahtarları kendi telefonunda kalır.

## Bilinen sınırlar
- Taranmış (resim) PDF'lerde metin olmadığı için okunamaz; EPUB her zaman daha iyi sonuç verir.
- PDF'lerde bölümler, PDF'in içindekiler bilgisine göre bölünür; yoksa her 15 sayfa bir bölüm olur.
- iPhone sesi motoru kilit ekranında durur (iOS kısıtı).
- Çeviri için ücretsiz MyMemory servisi kullanılır (günlük sınırı var).

## Teknik
Saf JavaScript, derleme adımı yok. Kütüphaneler çalışma anında jsDelivr'den yüklenir:
`pdfjs-dist` (PDF), `@diffusionstudio/vits-web` (Piper). EPUB okuyucu yerleşiktir.
