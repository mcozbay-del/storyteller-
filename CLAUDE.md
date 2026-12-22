# Storyteller: project context for Claude

## What this is
An iPhone home-screen web app (PWA) hosted on GitHub Pages: https://mcozbay-del.github.io/storyteller-/
The owner (Caner) uploads his own ebooks (EPUB, PDF, TXT). The app shows a cover-grid library and reads
the chosen book aloud with an expressive narrator, through a media player he can pause and resume later.

## Owner's requirements and decisions (keep these unless he says otherwise)
- **Talk to the owner in Turkish.** The **app UI is English** (menus, buttons, messages, README). Code comments may be Turkish.
- **iPhone first** (Safari / home-screen PWA). Other devices later, only if he asks.
- **Free only.** No paid service may be required. Paid engines (OpenAI, ElevenLabs) are optional choices in Settings.
- **Lock-screen and car control are essential:** playback must keep going with the screen locked and respond to lock-screen, AirPods and car controls.
- **Non-robotic voice.** He uses **Azure Neural on the free F0 tier** (0.5M chars/month; throttled, not billed). Piper (on device) is the free fallback; it works but he finds the Turkish voices weak.
- **Books stay on the device** (IndexedDB). Nothing about books goes into the repo. No server.
- **Shareable:** others just open the link; each person's books, words and API keys stay on their own phone.
- **Any language** for books. Dutch matters most for study: **word mode** (tap a word → translation → save to word list, CSV export) and visible, highlighted text.
- **No chapter summaries** (he declined this feature).
- All six engines stay selectable: Piper, iPhone voice, Azure, OpenAI, ElevenLabs, Gemini.

## Architecture (plain JS, no build step, no npm)
| File | Role |
|---|---|
| `index.html` | Views: library, player, words, settings; sheet + toast |
| `css/app.css` | Dark warm theme, iOS safe areas |
| `js/app.js` | UI, hash routing (`#/`, `#/book/ID`, `#/words`, `#/settings`), import flow, settings, word mode, listening history sheet |
| `js/player.js` | `Player` class: chunk queue, prefetch, IDB audio cache, Media Session (lock screen), ±30 s, speed, sleep timer, progress + history saving |
| `js/engines.js` | Voice engines with one interface: `voices(lang, cfg)`, `synth(chunk, ctx) → Blob` (system engine uses `speak()`); WAV helpers |
| `js/text.js` | Sentence split (`Intl.Segmenter`), dialogue detection (quotes and Turkish/Dutch dash style), chunking, language detection |
| `js/importers.js` | EPUB (own zip reader + DOMParser), PDF (pdf.js from jsDelivr), TXT; covers; chapter detection |
| `js/zip.js` | Minimal ZIP reader using `DecompressionStream('deflate-raw')` |
| `js/db.js` | IndexedDB stores: `books`, `content`, `audio` (cache), `words`, `kv` (settings, `prog:ID`, `hist:ID`) |
| `js/dict.js` | MyMemory translation (free, no key), word list, CSV |
| `sw.js` | Service worker: network-first app shell, cache-first jsDelivr |

Runtime CDN libraries: `pdfjs-dist@4.10.38`, `@diffusionstudio/vits-web` (Piper). API keys are stored only in the browser and sent directly to each service.

## Rules when changing code
- **Bump `VERSION` in `sw.js` on every release** so iPhones pick up the update (currently `v1.3.0`).
- **iOS quirks that must keep working:**
  - The audio element is "unlocked" with a silent WAV inside the tap.
  - `speechSynthesis` must start inside the tap: call `primeSpeech()` before any `await`.
  - While the next chunk is generating, a silent loop keeps the audio session alive.
  - The audio `pause` event from the system (car/Bluetooth disconnect, calls) must stop playback. Our own pauses are counted in `ownPauses`.
- **Progress is saved in three places:** localStorage `prog:ID`, IDB `kv` `prog:ID`, and the book record every ~20 s. On open, the newest wins. Don't remove the localStorage copy: it fixed progress loss when iOS killed the app in the background.
- **Listening history:** the last 20 positions, written on pause, chapter change and app hide.
- Keep the app working offline for already-imported books.
- Test with a headless browser at iPhone size (390×844) where possible. Engines can be mocked by patching `ENGINES.piper.synth` to return `silentWav()`.

## Status / history
- v1.0: library, player, six engines, word mode
- v1.1: English UI
- v1.2: iPhone voice start fix; Azure region normalising and clear errors
- v1.3: reliable progress saving, pause on audio-device change, listening history

## Open items / to verify on a real iPhone
- Does iOS fire `devicechange` when the **car Bluetooth** disconnects? If not, look for another signal (e.g. a `pause` from Media Session or route change).
- Azure works for him now (confirmed Dec 2026).
- PDF chapter detection quality on real books.
- Ideas not yet requested: bookmarks, per-book speed, better Piper voice defaults, flashcards for saved words.
