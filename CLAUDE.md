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
- **Kaggle:** he agreed (Dec 2026) that text to be voiced goes to his own private Kaggle account. Each person enters their own Kaggle token in the app, where it stays on the phone like the other keys; never put one in this repo. A job starts only after the user confirms it for a book.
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
| `js/clean.js` | Removes page numbers/running headers left in scanned books and rejoins split words. Runs in memory on open; stored content stays raw. It also joins paragraphs broken mid-sentence. Positions carry a text version (`cv`: none = raw, 1 = page numbers removed, 2 = paragraphs joined); older ones go through `player.toCurrent()`. Changing the cleaning rules shifts positions and invalidates studio audio: add a new `cv` step |
| `js/stats.js` | Listening time per day (localStorage `stats`), streak |
| `js/extras.js` | Bookmarks (`kv` `bm:ID`), search in book, reader appearance, word flashcards (Leitner), stats sheet |
| `js/discover.js` | Free book finder (`#/discover`): Project Gutenberg items on archive.org |
| `js/vikikaynak.js` | Turkish source for the finder: tr.wikisource.org API; whole collections/chapters in one `action=parse` call (low rate limit, honour `Retry-After`) |
| `js/studio.js` | Studio voice storage: chunk grid, fingerprint, import of audio packages into `kv` (`sa:`, `studio:`). Changing `GRID` or chunking breaks existing audio |
| `js/reel.js` | Joins consecutive studio MP3s into one ~15 min stream (frames appended, own Xing header), so iOS sees no source change at each sentence while locked. `player.reel` maps time to chunk; never seek inside a reel (VBR), build a new one from the target chunk |
| `js/kaggle.js` | Starts a private Kaggle notebook running `kaggle/studio.py` (Chatterbox or yazgı-tts-1 + Whisper check, two T4s), polls it and downloads the audio. The notebook saves audio to a private Kaggle dataset, because notebook output has no CORS and dataset downloads do. Status calls are limited to a few per minute (429); dataset downloads are not |
| `sw.js` | Service worker: network-first app shell, cache-first jsDelivr |

Runtime CDN libraries: `pdfjs-dist@4.10.38`, `@diffusionstudio/vits-web` (Piper). API keys are stored only in the browser and sent directly to each service.

## Rules when changing code
- **Bump `VERSION` in `sw.js` on every release** so iPhones pick up the update (currently `v1.12.1`).
- **iOS quirks that must keep working:**
  - The audio element is "unlocked" with a silent WAV inside the tap.
  - `speechSynthesis` must start inside the tap: call `primeSpeech()` before any `await`.
  - The Settings voice test must start `testAudio` (silent loop) inside the tap, then swap the source; otherwise slow engines are blocked.
  - While the next chunk is generating, a silent loop keeps the audio session alive.
  - The audio `pause` event from the system (car/Bluetooth disconnect, calls) must stop playback. Our own pauses are counted in `ownPauses`.
- **Progress is saved in three places:** localStorage `prog:ID`, IDB `kv` `prog:ID`, and the book record every ~20 s. On open, the newest wins. Don't remove the localStorage copy: it fixed progress loss when iOS killed the app in the background.
- **Book details** (title, author, language, speed, cover) are saved with `saveMeta`/`saveCover` in small records (`meta:ID` in localStorage + `kv`, `cover:ID` as bytes) and overlaid by `applyMeta` whenever a book is read. Never rely only on rewriting the `books` record: on the owner's iPhone edits there were lost.
- **Listening history:** the last 20 positions, written on pause, chapter change and app hide.
- **Shared origin:** other apps of the owner (e.g. nieuws-b1) live on the same `github.io` origin and share Cache Storage. Only delete our own caches (`vX.Y.Z`).
- **Free books / CORS:** archive.org sends no CORS header for `.epub` or `.zip` files, but does for `.txt` and for files *inside* a zip (`…/ID-h.zip/ID-h%2FID-h.htm`). So the finder imports the HTML/TXT edition.
- **Speed is per book** (`book.speed`, falls back to `settings.speed`).
- Keep the app working offline for already-imported books.
- Test with a headless browser at iPhone size (390×844) where possible. Engines can be mocked by patching `ENGINES.piper.synth` to return `silentWav()`.

## Status / history
- v1.0: library, player, six engines, word mode
- v1.1: English UI
- v1.2: iPhone voice start fix; Azure region normalising and clear errors
- v1.3: reliable progress saving, pause on audio-device change, listening history
- v1.4: 100% at the end of a book, voice test fix and clearer engine errors, free book finder, bookmarks, search, reader themes, per-book speed, smart rewind, time left, library filters, listening stats, word flashcards
- v1.5: Turkish books in the free book finder (Vikikaynak). Z-Library was requested and declined (unlicensed copies)
- v1.5.1: page numbers in scanned books are no longer shown or read
- v1.6: edit book details (title, author, language, cover)
- v1.6.1: edited book details survive closing the app
- v1.7: studio voice (Kaggle + Chatterbox), manual export/import
- v1.8: paragraphs broken mid-sentence are joined on open (`joinBroken`; positions carry `cv: 2`), covers kept as bytes, Kaggle voice trims noise, spells out numbers and checks itself with Whisper
- v1.9: studio voice made automatically: confirm once, the app starts Kaggle, downloads the audio and lets you choose it per book
- v1.9.1: covers shown as data URLs (`coverSrc`), never as `blob:` addresses, which iOS drops in the background; cover can be read from the book file
- v1.10: library order by hold-and-drag ("My order"), group by language; sort choice is remembered
- v1.10: studio audio is downloaded without redirects (`kaggle/links.py` writes signed links to a private notebook; Safari blocks Kaggle's redirect when an Authorization header is sent)
- v1.11: narrator choice for the studio voice (`js/narrators.js`, synthetic reference clips in `voices/`, made with Kokoro, Apache-2.0); the job cuts the hiss the model sometimes adds after a sentence (`kuyruk` in `kaggle/studio.py`)
- v1.11.1: next chapter is prepared ahead and silence plays in the gap, so iOS does not suspend playback in the background; playback continues after a call (`systemPaused`, `resumeInterrupted`), but not after headphones disconnect

## Open items / to verify on a real iPhone
- Does iOS fire `devicechange` when the **car Bluetooth** disconnects? If not, look for another signal (e.g. a `pause` from Media Session or route change).
- Tapping the lock-screen player opens another home-screen web app (Nieuws B1). Reported by other developers as an iOS bug (Apple FB25262874); no known fix from web code.
- v1.4 voice test fix is not yet confirmed on a real iPhone.
- v1.12: “Whole book” studio jobs continue by themselves: when a round ends, the app (while open) starts the next one with only the missing parts, waits when the weekly GPU time is used up (`continueJob`, `kg.next`), chapter list of ready/missing audio, realistic times (narrators with a reference voice run at ~0.52x real time, the default voice ~0.9x). Clear Turkish narrators (Kerem, Selim, Nermin, Derya) use `yazgı-tts-1` (Apache-2.0, pinned revision, Turkish only) on Kaggle: ~6-8x real time, 2 of 150 word endings damaged against 11 with Chatterbox/Lewis. A job can wait an hour in the Kaggle GPU queue (`kg.queued`)
- v1.12.1: studio voice plays as one continuous stream (`js/reel.js`) because playback kept stopping in the background between sentences; unexpected gaps over 4 s are logged (`gaps` in localStorage) and shown at the bottom of Settings
- Piper library (vits-web) builds a new model session per sentence and needs OPFS `createWritable`; possible memory/re-download problem on iPhone.
- Azure works for him now (confirmed Dec 2026).
- PDF chapter detection quality on real books.
- Ideas not yet requested: better Piper voice defaults, backup/restore.
