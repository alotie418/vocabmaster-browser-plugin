# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

VocabMaster — an English vocabulary learning **browser extension** (Chrome MV3, with a Safari
Web Extension wrapper). Select text on any page to translate it via Gemini, save words to a
personal vocabulary library in Cloudflare D1 (via a Worker), and practice with flashcards and
AI-generated grammar exercises. Target user: Chinese native speaker at intermediate English level; all UI text is
in Chinese.

Note: an earlier single-file Web App (`vocab-master.html`) mentioned in old docs was never part
of this repository. The extension is the entire project.

## Architecture

No framework, no build step. Load the repo root as an unpacked extension in Chrome
(`chrome://extensions` → Load unpacked) and reload after editing.

All UI surfaces send messages to the background service worker; **no frontend calls external
APIs directly**:

```
content/content.js   selection bubble (closed Shadow DOM, styles inlined in JS)
popup/popup.js       5 tabs: translate / library / flashcards / grammar / settings
practice.js          full-page practice tab (opened via chrome.tabs.create)
        │ chrome.runtime.sendMessage
        ▼
background/service-worker.js   message router (ES module)
        ├─ lib/gemini.js      Gemini API calls
        ├─ lib/api.js         REST client for the vocab Worker API (see worker/)
        └─ googleTTS()        translate.google.com/translate_tts (unofficial endpoint)

worker/              Cloudflare Worker (vocabmaster-api) + D1 — the backend.
                     Deployed separately with wrangler; the extension only talks to it.
```

Message types handled by the service worker: `TRANSLATE`, `TRANSLATE_SENTENCE`, `SAVE_WORD`,
`GET_WORDS`, `UPDATE_MASTERY`, `UPDATE_REVIEW`, `UPDATE_WORD` (user edit of a word's
fields — not a review, so it does NOT touch dailyStats/badge), `DELETE_WORD`,
`TEST_CONNECTION`, `IMPORT_WORDS`, `CLEAR_LIBRARY`, `ENRICH_WORDS`, `GENERATE_GRAMMAR`, `TTS`,
`JUDGE_SENTENCE`, `GET_DAILY_STATS` (today's review count + streak), `GET_VOCAB_SET` (light
word list for on-page highlighting). Responses are `{ ok, data?/error? }`. Long tasks
broadcast `IMPORT_PROGRESS` / `ENRICH_PROGRESS` back.

The library list (`renderWordList` in `lib/ui-shared.js`) opens a detail+edit modal on row
click (`openWordDetail`): view full fields, edit translation/meaning_en/pos/examples, a
free-text personal `note`, and `tags` (chip editor), saved via `UPDATE_WORD` (whitelisted
to those fields). Tags organize words into decks: `GET /words?tag=` filters (delimiter-LIKE),
and the library / flashcard / quiz each have a tag `<select>` (populated by
`refreshTagOptions`) that passes `options.tag` through to the Worker.

Practice surfaces (full-page `practice.html`): 单词库 / 闪卡 (SRS) / 测验 / 发音 / 语法 / 数据.
- **测验 (quiz)**: active recall — 看中文选英文 / 看英文选中文 / 听音拼写. Pure question
  generation in `lib/quiz.js`; auto-grades (correct→good, wrong→again) via `UPDATE_REVIEW`.
- **发音 (pronounce)**: spoken production. `webkitSpeechRecognition` (en-US, 3 alternatives)
  hears the user read the target word; `lib/pronunciation.js` (pure/testable: Levenshtein
  `similarity`/`scorePronunciation`/`bestScore`, reusing `normalizeSpelling` from quiz.js)
  scores the transcript vs. target at a lenient ≥0.8 ratio. Pass → `persistReview(word,'good')`;
  **wrong is NOT auto-`again`** (don't penalize mic/accent) — a manual 标记已掌握 gives credit,
  guarded by a `pronPersisted` flag so a passed word can't be double-reviewed. Graceful
  degradation when `SpeechRecognition` is absent (e.g. Safari): hide 录音, show a listen &
  self-rate (读对了 / 不会) flow. The mic is aborted (`stopPronRec`) on tab switch, round
  (re)start, and advance. Only in `practice.html` (an extension page can prompt for mic).
- **数据 (stats)**: today's reviews, streak, total words, due count, mastery distribution.
- **Habit loop**: `UPDATE_REVIEW` bumps `chrome.storage.local` `dailyStats` (day/count/streak);
  a `chrome.alarms` tick + save/review/clear refresh the toolbar badge with today's due count
  (needs the `alarms` permission). Due sessions (flashcard + quiz) are capped to
  `dailyReviewLimit`.
- **Web highlight** (content script, `highlightSaved` = 'on'): fetches `GET_VOCAB_SET`, wraps
  whole-word matches of not-yet-mastered words in `<span class="vocabmaster-hl">` (TreeWalker +
  guarded MutationObserver; skips inputs/editable/script/our host); hover shows the translation
  (`title`), click opens the translation bubble.

Spaced repetition (SRS): flashcard grading uses SM-2 (`lib/srs.js`, Anki 4-button
again/hard/good/easy). Each grade computes the next schedule client-side and persists it via
`UPDATE_REVIEW` → `dbUpdateWord`. The vocab row carries `due_date/interval/ease/reps/lapses/
last_reviewed`; `mastery` is derived from interval for the library badge. The flashcard
"今日到期" mode requests `GET_WORDS` with `due=<ISO now>` (Worker filters `due_date <= ?`,
sorts `due_date.asc`); "今日待复习 N" comes from that query's `total`. The shared flashcard
controller lives in `lib/ui-shared.js` (`createFlashcardSession`) and re-tests forgotten
("again") cards later in the same session.

Failed saves are queued in `chrome.storage.local` under `pendingSync` **only on network
errors** (persistent API errors are surfaced to the user) and replayed after the next
successful save. `TRANSLATE` results are cached in `chrome.storage.local` under
`translationCache` (LRU, 200 entries, keyed by word + context prefix) and the response
carries `saved: true` when the word is already in the library.

Selection translation (content script) has three trigger modes stored in
`selectionTrigger`: `auto` (default, translate on select), `icon` (show a small 译 button
first), `off`. Selections that don't look like a word/phrase but are mostly ASCII and
≤300 chars get whole-sentence translation (`TRANSLATE_SENTENCE`) with tappable key-term
chips; selections inside inputs/contenteditable are ignored; wrapping punctuation is
stripped before lookup.

### Module conventions (mixed, be careful)

- ES modules: `background/service-worker.js` (`"type": "module"` in manifest), `popup/popup.js`,
  `practice.js`, and `lib/gemini.js` / `lib/api.js` / `lib/storage.js` / `lib/srs.js` /
  `lib/quiz.js`.
- Plain scripts exposing globals: `lib/speech.js` (`speak()`) and `lib/csv.js` (`parseCSV()`),
  loaded via `<script>` tags and via `content_scripts` order in the manifest (speech.js before
  content.js). Don't convert these to modules without updating every loader. `content/content.js`
  is also a plain script (not a module).
- `lib/ui-shared.js` is an ES module with UI helpers shared by popup.js and practice.js
  (escapeHtml, word list, flashcards, grammar cards, enrichment). `lib/srs.js` (SM-2) and
  `lib/quiz.js` (quiz question generation) are pure/testable.

## Tech Stack & Key APIs

- **AI**: Gemini 2.5 Flash via Google AI Studio REST API:
  `POST https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={API_KEY}`
  - All calls set `generationConfig.thinkingConfig.thinkingBudget = 0` (thinking off).
  - Response parsing must skip thought parts: `parts.find(p => p.text !== undefined && !p.thought)`,
    and check `finishReason === 'MAX_TOKENS'` and HTTP 429.
  - Prompts request strict JSON (no markdown fences) with fields:
    `word / phonetic / pos / translation / meaning_en / freq_rank / examples[{en,zh}]`.
- **Database**: Cloudflare D1 (SQLite) behind a Cloudflare Worker (`worker/`), free tier
  (5GB, 5M reads/day, 100K writes/day, never pauses). The Worker authenticates every request
  with `Authorization: Bearer <API_TOKEN>` (a wrangler secret). D1 database name:
  `vocabmaster`, id `affe71ab-6fcb-47a6-a634-8f33358b952e`.
- **Pronunciation**: Google Translate TTS fetched by the service worker (base64 MP3 back to the
  page), with Web Speech API as fallback — see `lib/speech.js` + `googleTTS()` in the service
  worker. The `translate.google.com` host permission exists for this.

## Config Keys (chrome.storage.sync, via lib/storage.js)

| Key | Purpose |
|-----|---------|
| `apiUrl` | Worker URL, e.g. `https://vocabmaster-api.xxx.workers.dev` |
| `apiToken` | Must match the Worker's `API_TOKEN` secret |
| `geminiKey` | Gemini API Key (`AIza...`) |
| `userName` | User identifier, used as `user_id` in D1 |
| `selectionTrigger` | Selection-translation mode: `auto` (default) / `icon` / `off` |
| `highlightSaved` | Web highlight of saved words: `off` (default) / `on` |
| `dailyReviewLimit` | Max due cards per review session, string; `'60'` default, `'0'` = unlimited |
| `theme` | `system` (default) / `light` / `dark` |
| `reviewReminder` | Daily OS notification when words are due: `off` (default) / `on` |
| `reminderHour` | Hour (0-23) to fire the reminder, string; `'20'` default |

There is no `anthropicKey`, and the only `localStorage` use is `theme.js` caching the resolved
theme to avoid a flash (the app's data lives in `chrome.storage` / the Worker). Manifest
permissions: `activeTab`, `contextMenus`, `storage`, `scripting`, `alarms` (badge + reminder),
`notifications` (review reminder). `chrome.storage.local` holds `pendingSync`,
`translationCache`, `dailyStats`, and `lastReminderDay`.

Theme: `lib/theme.js` (a plain script loaded first in popup.html/practice.html) resolves the
`theme` setting to `html[data-theme-resolved="dark"|"light"]`, which a dark CSS layer appended
to `popup.css`/`practice.css` keys on. The content bubble self-resolves (closed Shadow DOM) via
`getBubbleStyles(dark)`. Review reminders fire from the hourly `dueRefresh` alarm
(`maybeReviewReminder`) at/after `reminderHour` if words are due and none reviewed today.

## D1 Table Schema (worker/)

```sql
CREATE TABLE vocab (
  id TEXT PRIMARY KEY,          -- crypto.randomUUID() in the Worker
  user_id TEXT NOT NULL,
  word TEXT NOT NULL,
  phonetic TEXT,
  pos TEXT,
  translation TEXT,
  meaning_en TEXT,
  examples TEXT,                -- JSON text; the Worker API speaks arrays
  context TEXT,
  freq_rank INTEGER,
  mastery INTEGER DEFAULT 0,    -- 0=unknown, 1=fuzzy, 2=mastered (derived from interval)
  created_at TEXT NOT NULL,     -- ISO string, set by the Worker
  -- SM-2 spaced repetition:
  due_date TEXT,                -- ISO; new word defaults to created_at (due now)
  "interval" INTEGER DEFAULT 0, -- days to next review (quote the identifier in SQL)
  ease REAL DEFAULT 2.5,
  reps INTEGER DEFAULT 0,
  lapses INTEGER DEFAULT 0,
  last_reviewed TEXT,
  notes TEXT,                   -- JSON { synonyms:[], root, mnemonic }; the Worker
                                -- packs these on write and unpacks to top-level on read
  note TEXT,                    -- free-text personal note (flat, PATCH-only; kept
                                -- separate from `notes` so packNotes can't clobber it)
  tags TEXT                     -- decks: delimiter-wrapped '|work|toefl|' (normalizeTags);
                                -- the API speaks arrays (rowToWord splits on '|')
);
CREATE UNIQUE INDEX idx_vocab_user_word ON vocab(user_id, word COLLATE NOCASE);
CREATE INDEX idx_vocab_due ON vocab(user_id, due_date);
```

Word cards carry enrichment: Gemini returns `synonyms` / `root` (词根词缀) / `mnemonic`
(中文助记). These are packed into the single `notes` JSON column (`packNotes` /
`rowToWord` in the Worker; PATCH rewrites `notes` when any enrichment field is present, so
ENRICH/补全 can backfill them). Flashcard backs also show the saved `context` sentence with
the word highlighted (`highlightWord`), and every example has a read-aloud button.

The unique index enforces case-insensitive per-user dedup at the DB level; the Worker maps
violations to HTTP 409 with `code: "DUPLICATE"`. Worker routes: `GET/POST/DELETE /words`
(GET accepts `search/pos/freq/due/sort/limit/offset`), `GET /words/exists`,
`GET /words/incomplete`, `POST /words/batch` (INSERT OR IGNORE), `PATCH/DELETE /words/:id`,
`GET /health`. Deploy with `npx wrangler deploy` from `worker/`; set the token with
`npx wrangler secret put API_TOKEN`.

Migrations: `scripts/migrate-supabase-to-worker.mjs` (original Supabase→Worker, for reference)
plus SQL column adds `migrate-add-srs.sql` (SRS), `migrate-add-notes.sql` (enrichment `notes`),
`migrate-add-note.sql` (personal `note`), `migrate-add-tags.sql` (`tags`). All the SQL
migrations are already applied to production.

## Safari (safari/VocabMaster)

Xcode project generated by `safari-web-extension-converter`. The extension target's Resources
**reference** the repo root's shared code by relative path (`../../../`) — Chrome and Safari use
the same source; rebuild in Xcode to pick up changes. The native layer
(`SafariWebExtensionHandler`) is an unused echo stub; the host app is only an "enable the
extension" shell.

## Constraints

- Gemini free tier: 1500 requests/day, 15 requests/min — batch imports wait 4s between calls,
  and the MV3 service worker may be killed mid-import on very large batches (no resume).
- Cloudflare free tier: Workers 100K requests/day; D1 5GB, 5M row reads/day, 100K row
  writes/day. No inactivity pausing.
- All user-facing UI text in Chinese.

## Testing

No automated tests for the extension; the Worker can be exercised locally with
`npx wrangler dev --local` (schema via `wrangler d1 execute vocabmaster --local --file=schema.sql`,
token via `worker/.dev.vars`). Configure the settings in the popup's 设置 tab and use 测试连接
(note: it spends one real Gemini request). Reload the extension after edits.
