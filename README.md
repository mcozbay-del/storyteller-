# 📚 Storyteller

A web app (PWA) for listening to your own ebooks (EPUB, PDF, TXT) on iPhone.
Books are stored **only on your phone**: no server, no account.

## Features (v1)
- **Studio voice:** the app has a book or chapter voiced for free on your own Kaggle account (Chatterbox), downloads it and plays it offline
- Library home screen with covers and a progress bar per book; hold and drag to set your own order, group by language
- Player: play/pause, ±30 s, chapter list, speed (0.75×–2×), sleep timer, resumes from the last sentence
- **Lock screen and AirPods controls** (Piper and cloud voices)
- The sentence being read is highlighted; tap a sentence to read from there
- Dialogue is detected automatically; characters can get their own voice
- **Word mode**: tap a word to see its translation, save it to your word list, export as CSV
- **Free books**: search public-domain books (Project Gutenberg) and add them with one tap
- Bookmarks with notes, search in book, text size and page colours
- Speed per book, time left, smart rewind after a long pause
- Library search, sorting and filters; daily listening goal and streak
- Flashcards for saved words (spaced repetition)
- 6 voice engines:

| Engine | Cost | Lock screen | Notes |
|---|---|---|---|
| Piper (on device) | Free, unlimited | ✅ | Default. Each voice is downloaded once |
| iPhone voice | Free | ❌ | Screen on only. Download Premium voices in iOS settings |
| Azure Neural | 0.5M characters/month free | ✅ | Very natural, some voices have emotion styles |
| OpenAI | Paid | ✅ | Most theatrical with style instructions |
| ElevenLabs | Limited free / paid | ✅ | Very expressive |
| Gemini TTS | ~10 requests/day free | ✅ | For testing |

## Setup (GitHub Pages)
1. Repo **Settings › Pages › Source: Deploy from a branch › main / (root)** → Save.
2. After 1–2 minutes the app is at `https://mcozbay-del.github.io/storyteller-/`

## Add to iPhone home screen
1. Open the address in **Safari**.
2. Share › **Add to Home Screen** › Add.
3. Open the app from the home-screen icon (lock-screen controls work best this way).

## Tips
- Add books with **+** (picked from the Files app).
- For gap-free listening on the lock screen, tap **⬇︎ Prepare chapter** in the player and keep the app open until it's done. Then you can lock the screen.
- Wrong book language detected? Book card › **⋯ › Edit book details** (also title, author and cover).
- The word-mode translation language can be changed in Settings (default: Turkish).

## Free Azure key (optional)
1. Create a free account at https://portal.azure.com (card verification may be required).
2. **Create a resource › Speech** → Pricing tier: **Free F0**, Region: e.g. **West Europe**.
3. On **Keys and Endpoint**, copy **KEY 1** and the **Location/Region**.
4. In the app: Settings › Azure Neural › enter the key and region (e.g. `westeurope`).

## Sharing
Just send the address. Everyone's books, words and API keys stay on their own phone.

## Known limits
- Scanned (image-only) PDFs have no text and can't be read; EPUB always gives better results.
- PDF chapters come from the PDF's table of contents; without one, every 15 pages becomes a part.
- The iPhone voice engine stops on the lock screen (iOS limitation).
- Translations use the free MyMemory service (daily limit).

## Tech
Plain JavaScript, no build step. Libraries load at runtime from jsDelivr:
`pdfjs-dist` (PDF), `@diffusionstudio/vits-web` (Piper). The EPUB reader is built in.
