# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

VocabMaster — an English vocabulary learning **browser extension** (Chrome MV3). Select text
on any page to translate it via Gemini, save words to a
personal vocabulary library in Cloudflare D1 (via a Worker), and practice with flashcards and
AI-generated grammar exercises. Target user: Chinese native speaker at intermediate English level; all UI text is
in Chinese.

Note: an earlier single-file Web App (`vocab-master.html`) mentioned in old docs was never part
of this repository. The extension is the entire project.

## Architecture

No framework, no build step. Load the repo root as an unpacked extension in Chrome
(`chrome://extensions` → Load unpacked) and reload after editing. The only third-party code is
the pre-built pdf.js in `lib/vendor/` (committed as-is, not built here) used by the 阅读 tab's
PDF upload.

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
`GET_WORDS`, `UPDATE_MASTERY`, `UPDATE_REVIEW` (carries `isNew: true` when the card had never
been reviewed — counts against the daily new-word quota), `UPDATE_WORD` (user edit of a word's
fields — not a review, so it does NOT touch dailyStats/badge), `DELETE_WORD`, `BULK_WORDS`
(batch delete/tag/untag/reset via the Worker's `/words/bulk`), `TEST_CONNECTION`,
`IMPORT_WORDS` (accepts `skipEnrich: true` to save fast and defer Gemini backfill),
`CLEAR_LIBRARY`, `ENRICH_WORDS` / `ENRICH_STOP` / `ENRICH_STATUS` (alarm-driven resumable
enrich queue, see below), `ENRICH_ONE` (re-generate one word's AI data from the detail modal),
`ANALYZE_ARTICLE` / `TRANSLATE_ARTICLE` / `ANALYZE_ARTICLE_GRAMMAR` (精读 tab: read a passage
directly → words+phrases / sentence translation / grammar points; each chunks the passage via
`splitPassage`), `GENERATE_GRAMMAR` (optional `words` param — article study passes the
passage's vocab, else samples the library), `TTS`, `JUDGE_SENTENCE`,
`GET_DAILY_STATS` (today's review count, `todayNew`, `todayGrammar`, `todaySentence`, streak),
`GET_DUE_COUNTS` (due reviews + remaining new-word quota — the badge/session workload; also
returns `newAvailable`/`todayNew`/`configuredNewLimit` so the full-page coach can safely adapt
inside, but never exceed, the user's configured quota; includes `sentenceDue`),
`GET_REVIEW_HISTORY` (per-day `{r, n, c}` map — reviews / new / mature-correct — for the
heatmap and retention metric),
`GET_TRANSLATE_HISTORY` / `CLEAR_TRANSLATE_HISTORY` (recently looked-up words, `storage.local`
`translateHistory`, ≤50, deduped by word — the popup 翻译 tab's 最近查询 list), `GET_VOCAB_SET`
(light word list for on-page highlighting; filters out words <3 chars and `lib/stopwords.js`
function words), and the grammar-point library (语法点库, `grammar_points` D1 table):
`SAVE_GRAMMAR_POINTS` (batch; dedup server-side; returns affected rows incl. ids; kicks the
`grammarGenTick` exercise backfill), `GET_GRAMMAR_POINTS` (options: due/sort/limit/offset/
`slim` = drop big JSON columns), `UPDATE_GRAMMAR_POINT` (whitelisted to
explanation/examples/exercises/topic — records 错题, never touches SRS/dailyStats),
`DELETE_GRAMMAR_POINT`, `GENERATE_GRAMMAR_FOR_POINT` (on-demand exercises for one point;
takes the full point object, merges into its pool via `capExercisePool`, PATCHes),
`UPDATE_GRAMMAR_REVIEW` (grammar SRS write-back: SM-2 fields + mutated exercises array in one
PATCH; bumps `dailyStats.count`/`grammarCount` — never `newCount`/`reviewHistory`, whose
new-word-quota and retention semantics are strictly vocab; re-kicks `grammarGenTick` when the
pool runs low), `GENERATE_GRAMMAR_LESSON` (full lesson — explanation + bilingual examples +
starter exercises — for an uncollected syllabus point; client previews then saves), and the
first-class sentence library:
`SAVE_SENTENCES` (batch save/dedup and create both initial skill schedules),
`GET_SENTENCE_SKILLS` (one row per sentence × skill, optionally due-filtered),
`UPDATE_SENTENCE_REVIEW` (scheduled reconstruction/dictation write-back + daily count),
`UPDATE_SENTENCE_SKILL` (non-review production latch after a delayed check), and
`DELETE_SENTENCE` (sentence plus both skill rows).
Responses are `{ ok, data?/error? }`. Long tasks broadcast `IMPORT_PROGRESS` /
`ENRICH_PROGRESS` / `ANALYZE_PROGRESS` back.

**New/review split (Anki-style)**: a word is "new" until its first review
(`last_reviewed IS NULL`). Due sessions = due review cards (capped by `dailyReviewLimit`,
`GET /words?state=review&due=`) followed by new cards (oldest first, capped by the remaining
`dailyNewLimit` quota) — composed by `fetchDueSession` in `lib/ui-shared.js`, used by the
flashcard/quiz/pronounce due modes in both popup and practice pages. The toolbar badge and
"今日待复习" labels show this combined workload via `GET_DUE_COUNTS`.

**Enrich queue**: `ENRICH_WORDS` no longer loops inline — it stores `enrichState` in
`chrome.storage.local` and a 1-minute `enrichTick` alarm processes ~12 incomplete words per
tick (4s apart, Gemini rate limit), re-deriving remaining work from `/words/incomplete` each
tick so a killed service worker resumes automatically. Words failing 3 times are skipped.

**Grammar-point library (语法点库)**: grammar points captured from 阅读 close-reading (per-point
入库 / 全部入库 buttons in `paintGrammar`), 语法 free practice (`createGrammarCapture` in
lib/ui-shared.js — 入库 button on the point card; wrong answers auto-attach as 错题 to the saved
point, or offer a one-tap save), stored in the `grammar_points` D1 table with the same SM-2
columns as vocab. Each point carries an `exercises` JSON pool (≤12 entries, `lib/grammar-pool.js`
pure helpers: `capExercisePool`/`attachMiss`/`freshCount`; missed entries double as the 错题本,
capped at 6, kept longest). A `grammarGenTick` alarm queue (clone of the enrich queue) backfills
each point's pool with `callGrammarPointExercises` (2 fill + 1 correct + 1 compose per call);
"needs exercises" = <2 fresh entries. `lib/grammar-topics.js` is the preset syllabus (13 topics
with standard sub-point names); AI prompts constrain `topic` to its slugs and push short standard
point names so the per-user NOCASE unique index dedups repeats. The practice 语法 tab lists the
library (slim fetch, topic chip + mastery + delete).

**Grammar review (语法复习)**: due grammar points (`fetchDueGrammarSession` in lib/ui-shared.js,
due + `due_date.asc`, session cap 20) are reviewed at the top of the practice 语法 tab
(`startGrammarReview`). The exercise IS the recall test (no flip/self-grade): pick order =
oldest 错题 → the mastery-unlocking compose (when `produced=0 && interval>=3`) → freshest unused
non-compose → least-served → live `GENERATE_GRAMMAR_FOR_POINT`. Auto-grade correct→`good` /
wrong→`again` (wrong re-flags the entry `missed`); `produced` latches only on a compose pass
(JUDGE_SENTENCE `correct`), mirroring vocab's production-gated mastery; one grade per point per
session (first graded action wins). `renderGrammarCardHtml`/`bindGrammarCard` take
`mode:'review'`, which makes 改错 answerable: typed input graded by `similarity` ≥0.85 AND
closer-to-corrected-than-to-error (plain similarity can't discriminate — the error sentence is
already ~90% similar). Grammar due counts ride `GET_DUE_COUNTS` (`grammarDue`, badge total, 今日
tile + quick-start, flashcard/popup 待复习 labels) with a `.catch(()=>({total:0}))` so an old
Worker degrades to vocab-only counts; the 数据 tab shows a grammar summary line
(`grammarStatLine`).

The practice 语法 tab is driven by one full fetch (`refreshGrammarHub` → `grammarRows` →
paint review-bar / topic-map / library / mistakes). **专题地图**: per-topic tiles (收录 x/subs ·
掌握 m + mini mastery bar) aggregated client-side; tile → syllabus subs marked
collected/uncollected (loose containment match `pointMatchesSub`), 学习 on an uncollected sub
→ `GENERATE_GRAMMAR_LESSON` preview → save with `source:'syllabus'` (due now, enters the
queue). **错题重刷**: all `missed` entries rendered as review-mode cards; a correct answer
clears the flag via `UPDATE_GRAMMAR_POINT` — deliberately NOT a review (no SRS/dailyStats
effects; the due queue is the scheduled channel). **每日造句挑战** (今日 tab): once per day
(`storage.local.composeChallengeDay`), targets a due `produced=0` point (else any `mastery<2`),
serves its compose exercise; a pass grades `good` with `produced:true` via
`UPDATE_GRAMMAR_REVIEW`; failed tries can retry without penalty.

**First-class sentences**: `sentences` stores each English sentence/translation once, while
`sentence_skills` stores independent `reconstruct` and `dictation` SM-2 rows. Apply
`scripts/migrate-add-sentences.sql` before deploying the matching Worker. 阅读逐句翻译 has
per-row/全部收藏 controls and an expandable 句子库 with both mastery badges and delete.
`GET_DUE_COUNTS.sentenceDue` feeds the badge/dashboard, and the daily coach interleaves due
sentence skills with vocab and grammar. Reconstruction prompts from Chinese; dictation plays
the whole English sentence. Both require typed output, use normalized similarity ≥0.85,
support progressive first-letter hints, and schedule independently. A newly passed skill gets
an in-session delayed check; passing that check never advances SRS twice, but can latch
`produced/mastery` through `UPDATE_SENTENCE_SKILL`.

The library list (`renderWordList` in `lib/ui-shared.js`) is paginated (50/page,
`limit`+`offset`, 加载更多 button) and opens a detail+edit modal on row click
(`openWordDetail`): view full fields, an AI 补全 button (`ENRICH_ONE`), edit
translation/meaning_en/pos/examples, a free-text personal `note`, and `tags` (chip editor),
saved via `UPDATE_WORD` (whitelisted to those fields). A 批量 toggle switches the list into
bulk mode (checkboxes + `BULK_WORDS` action bar: 打标签/移标签/重置进度/删除). Filters:
search/pos/freq/mastery/tag. Tags organize words into decks: `GET /words?tag=` filters
(delimiter-LIKE), and the library / flashcard / quiz / pronounce tag `<select>`s (populated
by `refreshTagOptions`) pass `options.tag` through to the Worker.

Practice surfaces (full-page `practice.html`): 今日 / 单词库 / 闪卡 (SRS) / 句子记词 /
测验 / 发音 / 阅读 / 语法 / 数据.
- **今日 (dashboard, default tab)**: streak greeting, workload tiles (待复习 / 可学新词 /
  已复习 / 新词进度), last-7-days heat strip, and a one-click **今日学习教练**. The coach
  builds one ordered plan from the due vocab session plus due grammar points, keeps the SRS
  order, and inserts a grammar point after every four vocab items. `lib/daily-plan.js` chooses
  the modality from card state. New items now use an **active-recall learning loop**: with a
  sentence, the learner predicts meaning from context, sees one compact encode view, then types
  the hidden word/whole phrase; without a sentence, retrieval starts from the Chinese cue.
  Hints progressively reveal letter shapes, lower a correct grade to `hard`, and do not count as
  independent recall. Every correctly learned new item gets an unscheduled delayed recall after
  several intervening tasks; passing that check does NOT advance SRS a second time, while failure
  resets the real schedule and requeues another attempt. Multi-word phrases are detected from
  text/POS and clozed as one chunk. Mature but unproduced cards alternate active spelling/
  pronunciation, leeches use spelling, and the rest use flashcard recall. Coach writes await
  `UPDATE_REVIEW` / `UPDATE_GRAMMAR_REVIEW` before advancing, expose retry on sync failure,
  requeue forgotten vocab later in the same plan, and preserve progress while the user visits
  another practice tab. Active-recall response time, hint count, and independent success are
  kept locally in `dailyLearningTelemetry` (last 500 events); the completion card reports
  independent recall rather than only raw review count. The full-page coach alone calls
  `fetchDueSession({adaptive:true})`: `lib/adaptive-plan.js` reduces the remaining new-item
  allowance when mature-card retention is below 85%, today's review backlog reaches the user's
  `dailyReviewLimit`, or the next seven days (vocab + sentence skills) are already crowded. It
  never raises the configured limit. Candidate new items are ranked by captured context/examples, phrase value, frequency,
  user tags, and an age bonus so old cards are not starved. The decision and reason appear above
  the task card. Popup/free-practice due sessions keep the explicit configured quota and original
  oldest-first order. The old per-mode quick starts remain under 自由选择练习.
- **阅读 (article close-reading)**: paste an article → 「开始精读」runs three AI passes in
  sequence (each fills its block when ready): ① `ANALYZE_ARTICLE` — the AI reads the passage
  directly (no client tokenizing) and returns `[{term,kind:'word'|'phrase',translation,pos,
  freq_rank}]`, so phrasal verbs / idioms / collocations are caught; deduped against the
  library, checklist入库 via `IMPORT_WORDS` `skipEnrich` + enrich queue (phrases go into the
  `word` column). ② `TRANSLATE_ARTICLE` — sentence-by-sentence `[{en,zh}]`. ③
  `ANALYZE_ARTICLE_GRAMMAR` — `[{point,explanation,example}]`. A「用本文出练习」button reuses
  `GENERATE_GRAMMAR {words}` + the grammar-card renderer to quiz on the article's vocab.
  `lib/gemini.js` provides `callArticleVocab`/`callArticleTranslation`/`callArticleGrammar`
  (all take the full config, route via `requestAI`). The three passes run **concurrently**
  (`Promise.all`) and each block renders independently. `splitPassage` chunks long text on
  sentence boundaries; grammar analysis runs up to 3 chunks and dedupes points by name.
  Each finished session is snapshotted to `storage.local` `readingHistory` (≤10, newest first)
  and replayable view-only from the 历史精读 dropdown (`paintVocab`/`paintTranslation`/
  `paintGrammar` are pure painters shared by live analysis and replay). **PDF upload**: the
  上传 PDF button extracts text with pdf.js (`lib/vendor/pdf.min.mjs` + `pdf.worker.min.mjs`,
  the project's only vendored dependency, dynamic-imported lazily on first use so it never
  weighs down page load; workerSrc via `chrome.runtime.getURL`, same-origin so no
  `web_accessible_resources` needed) and drops it into the reading textarea (≤30 pages).
- **测验 (quiz)**: active recall — 看中文选英文 / 看英文选中文 / 听音拼写 / 例句填空 (cloze,
  needs examples; `buildClozeQuestion`/`clozeSentence`) / 听写整句 (dictation, graded by
  `similarity` from lib/pronunciation.js at ≥0.85). Pure question generation in `lib/quiz.js`;
  auto-grades (correct→good, wrong→again) via `UPDATE_REVIEW`.
- **发音 (pronounce)**: spoken production. `webkitSpeechRecognition` (en-US, 3 alternatives)
  hears the user read the target word; `lib/pronunciation.js` (pure/testable: Levenshtein
  `similarity`/`scorePronunciation`/`bestScore`, reusing `normalizeSpelling` from quiz.js)
  scores the transcript vs. target at a lenient ≥0.8 ratio. Pass → `persistReview(word,'good')`;
  **wrong is NOT auto-`again`** (don't penalize mic/accent) — a manual 标记已掌握 gives credit,
  guarded by a `pronPersisted` flag so a passed word can't be double-reviewed. Graceful
  degradation when `SpeechRecognition` is absent (e.g. Safari): hide 录音, show a listen &
  self-rate (读对了 / 不会) flow. The mic is aborted (`stopPronRec`) on tab switch, round
  (re)start, and advance. Only in `practice.html` (an extension page can prompt for mic).
  While recording, a live mic level meter (`getUserMedia` + AnalyserNode, released in
  `stopPronMeter`) shows whether the browser hears anything, and the button narrates
  `onaudiostart`/`onspeechstart`. A recognition that ends with **no result and no error**
  (the silent signature of a muted/OS-blocked mic) shows a targeted hint — macOS mic
  permission if speech was never heard, network otherwise — and after 2 consecutive
  no-result rounds (`pronNoResultStreak`) the self-rate fallback appears alongside 录音.
- **数据 (stats)**: today's reviews, streak, total words, due count, mastery distribution,
  plus a **memory retention** metric (`c / (r − n)` over the last 30 days — correct answers
  on mature cards ÷ mature reviews; healthy band ~85–90%; `UPDATE_REVIEW` carries `correct`,
  `doRecordReview` tallies `c` for non-new correct answers), a **顽固词 (leech) board**
  (`GET_WORDS sort=lapses.desc`, filtered to `lapses ≥ 4`; each row has an「AI 换记法」button →
  `ENRICH_ONE {reform:true}` which overwrites mnemonic/examples/synonyms/root but keeps the
  meaning), a 26-week review heatmap (from `reviewHistory`), a 7-day due forecast, and a
  cumulative library growth curve (client-side from `created_at`).
- **Habit loop**: `UPDATE_REVIEW` bumps `chrome.storage.local` `dailyStats`
  (day/count/newCount/grammarCount/streak) and the per-day `reviewHistory` map (pruned at
  ~400 days); `UPDATE_GRAMMAR_REVIEW` bumps count/grammarCount only (`recordReview(kind,…)`);
  a `chrome.alarms` tick + save/review/clear refresh the toolbar badge with today's workload
  (`GET_DUE_COUNTS`; needs the `alarms` permission). Due sessions are capped by
  `dailyReviewLimit` (reviews) and `dailyNewLimit` (new words).
- **Web highlight** (content script, `highlightSaved` = 'on'): fetches `GET_VOCAB_SET`, wraps
  whole-word matches of not-yet-mastered words in `<span class="vocabmaster-hl">` (TreeWalker +
  guarded MutationObserver; skips inputs/editable/script/our host); hover shows the translation
  (`title`), click opens the translation bubble.

Spaced repetition (SRS): flashcard grading uses SM-2 (`lib/srs.js`, Anki 4-button
again/hard/good/easy). Each grade computes the next schedule client-side and persists it via
`UPDATE_REVIEW` → `dbUpdateWord`. The vocab row carries `due_date/interval/ease/reps/lapses/
last_reviewed/produced`; `mastery = masteryFor(interval, produced)` — 已掌握 (2) needs BOTH a
long interval (≥7d) AND at least one **verified production** (`produced=1`), so recognition-only
answers (multiple-choice cn2en/en2cn/cloze, flashcard self-grade) cap at 学习中 (1). `produced`
latches on when a correct **production** review lands: quiz spell/dict, or pronunciation pass /
self-rate (`persistReview(word, grade, produced)` / `computeNextReview(…, {produced})`). The
Worker mirrors `masteryFor`; imports claiming `mastery≥2` backfill `produced=1`. The flashcard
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
  `lib/quiz.js` / `lib/stopwords.js` (shared function-word set for highlight + 阅读 filtering).
- Plain scripts exposing globals: `lib/speech.js` (`speak()`) and `lib/csv.js` (`parseCSV()`),
  loaded via `<script>` tags and via `content_scripts` order in the manifest (speech.js before
  content.js). Don't convert these to modules without updating every loader. `content/content.js`
  is also a plain script (not a module).
- `lib/ui-shared.js` is an ES module with UI helpers shared by popup.js and practice.js
  (escapeHtml, word list, flashcards, grammar cards, enrichment). `lib/srs.js` (SM-2) and
  `lib/quiz.js` (quiz question generation) are pure/testable.

## Tech Stack & Key APIs

- **AI**: pluggable provider layer in `lib/gemini.js` — `requestAI` routes every `call*`
  function (all take the full `config` object) to one of two protocols:
  - **Gemini native** (default, `aiProvider: 'gemini'`):
    `POST https://generativelanguage.googleapis.com/v1beta/models/{aiModel}:generateContent?key={geminiKey}`,
    model switchable via `aiModel` (default `gemini-2.5-flash`).
    Flash models set `generationConfig.thinkingConfig.thinkingBudget = 0` (thinking off);
    pro models can't disable thinking so the config is omitted for them.
    Response parsing must skip thought parts: `parts.find(p => p.text !== undefined && !p.thought)`,
    and check `finishReason === 'MAX_TOKENS'` and HTTP 429.
  - **OpenAI-compatible** (`aiProvider: deepseek|moonshot|qwen|glm|doubao|minimax|custom`):
    `POST {aiBaseUrl}/chat/completions` with `Bearer {aiApiKey}` (key optional — local
    Ollama), body `{model, messages, temperature, max_tokens}`. Checks
    `finish_reason === 'length'`, strips a leading `<think>` block (reasoning models).
    `AI_PRESETS` (exported, used by the settings form) prefills Gemini / DeepSeek / Kimi /
    通义千问 / 智谱 GLM / 豆包(火山方舟) / MiniMax; `custom` covers OpenAI, Claude
    (OpenAI-compat layer), OpenRouter, Ollama. All three added Chinese providers are plain
    OpenAI-compatible (standard `choices[0].message.content`), so no per-provider branch in
    `requestOpenAI` — only the preset + host_permissions differ. Provider-specific notes:
    GLM's base is `/api/paas/v4` (not `/v1`); 豆包/Ark takes a Model ID directly in the
    `model` field (no self-created `ep-` endpoint id) but the model must be 开通'd in the Ark
    console (and defaults to `doubao-1-5-pro-32k`, not a seed-1.6 thinking model, to avoid
    reasoning tokens truncating answers under small `max_tokens`); MiniMax keys are
    region-bound (`api.minimaxi.com` = 国内, `api.minimax.io` = 国际 — both in host_permissions).
    Preset hosts are in manifest `host_permissions`; custom endpoints get a runtime
    `chrome.permissions.request` (against `optional_host_permissions`) when settings save.
  - Prompts request strict JSON (no markdown fences) with fields:
    `word / phonetic / pos / translation / meaning_en / freq_rank / examples[{en,zh}]`.
  - Batch pacing via `aiDelayMs(config)`: 4s for Gemini free tier, 1.5s otherwise.
  - `hasAIConfig(config)` (lib/storage.js) is the "AI is usable" gate; the translation
    cache key includes the active model so switching providers never serves stale entries.
  - Only ONE provider is active at a time (the settings dropdown). The popup keeps
    per-provider credential memory in `chrome.storage.sync` `aiProfiles` (popup-only
    convenience — switching restores each provider's own base/model/key); the flat
    `aiBaseUrl/aiModel/aiApiKey` always hold the ACTIVE provider's values, which is all
    the service worker reads.
- **Database**: Cloudflare D1 (SQLite) behind a Cloudflare Worker (`worker/`), free tier
  (5GB, 5M reads/day, 100K writes/day, never pauses). The Worker authenticates every request
  with `Authorization: Bearer <API_TOKEN>` (a wrangler secret). D1 database name:
  `vocabmaster`, id `affe71ab-6fcb-47a6-a634-8f33358b952e`.
- **Pronunciation**: `TTS` message → `fetchTTS()` in the service worker tries a fallback chain
  of unofficial free MP3 endpoints: Youdao dictionary (`dict.youdao.com/dictvoice`, real human
  recordings, `type=2` = US; best for vocabulary) → Google Translate TTS
  (`translate.google.com/translate_tts`). Base64 MP3 returns to the page; on total failure the
  handler returns `{ ok:false }` and `lib/speech.js` falls back to the Web Speech API
  (`speechSynthesis`). Host permissions cover both `dict.youdao.com` and `translate.google.com`.
  (Microsoft Edge neural TTS was evaluated and rejected: its WebSocket endpoint now needs an
  Edge User-Agent and no Origin header, neither settable from a browser extension.)

## Config Keys (chrome.storage.sync, via lib/storage.js)

| Key | Purpose |
|-----|---------|
| `apiUrl` | Worker URL, e.g. `https://vocabmaster-api.xxx.workers.dev` |
| `apiToken` | Must match the Worker's `API_TOKEN` secret |
| `geminiKey` | Gemini API Key (`AIza...`), used when `aiProvider` is `gemini` |
| `userName` | User identifier, used as `user_id` in D1 |
| `aiProvider` | `gemini` (default) / `deepseek` / `moonshot` / `qwen` / `glm` / `doubao` / `minimax` / `custom` |
| `aiBaseUrl` | OpenAI-compatible endpoint base, e.g. `https://api.deepseek.com/v1` (non-gemini) |
| `aiModel` | Model name for either protocol, e.g. `gemini-2.5-flash` (gemini default) / `deepseek-chat` |
| `aiApiKey` | Key for the OpenAI-compatible endpoint (optional for local Ollama) |
| `selectionTrigger` | Selection-translation mode: `auto` (default) / `icon` / `off` |
| `highlightSaved` | Web highlight of saved words: `off` (default) / `on` |
| `dailyReviewLimit` | Max due cards per review session, string; `'60'` default, `'0'` = unlimited |
| `dailyNewLimit` | Max new (never-reviewed) words introduced per day, string; `'20'` default, `'0'` = unlimited |
| `theme` | `system` (default) / `light` / `dark` |
| `reviewReminder` | Daily OS notification when words are due: `off` (default) / `on` |
| `reminderHour` | Hour (0-23) to fire the reminder, string; `'20'` default |

There is no `anthropicKey`, and the only `localStorage` use is `theme.js` caching the resolved
theme to avoid a flash (the app's data lives in `chrome.storage` / the Worker). Manifest
permissions: `activeTab`, `contextMenus`, `storage`, `scripting`, `alarms` (badge + reminder),
`notifications` (review reminder). `chrome.storage.local` holds `pendingSync`,
`translationCache`, `dailyStats`, `reviewHistory`, `enrichState` (resumable enrich queue),
and `lastReminderDay`.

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
  mastery INTEGER DEFAULT 0,    -- 0=unknown, 1=fuzzy, 2=mastered (interval≥7 AND produced=1)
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

CREATE TABLE grammar_points (        -- 语法点库, same SM-2 column set as vocab
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
  point TEXT NOT NULL,               -- 语法点名称（中文）
  topic TEXT,                        -- syllabus slug (lib/grammar-topics.js)
  explanation TEXT,
  examples TEXT,                     -- JSON [{en, zh}]
  exercises TEXT,                    -- JSON pool ≤12; wrong answers carry missed:true (错题本)
  source TEXT,                       -- 'reading' | 'practice' | 'syllabus'
  created_at TEXT NOT NULL,
  due_date TEXT, "interval" INTEGER DEFAULT 0, ease REAL DEFAULT 2.5,
  reps INTEGER DEFAULT 0, lapses INTEGER DEFAULT 0, last_reviewed TEXT,
  produced INTEGER DEFAULT 0,        -- 1 once a compose exercise passed AI judging
  mastery INTEGER DEFAULT 0
);
CREATE UNIQUE INDEX idx_grammar_user_point ON grammar_points(user_id, point COLLATE NOCASE);
CREATE INDEX idx_grammar_due ON grammar_points(user_id, due_date);
```

Word cards carry enrichment: Gemini returns `synonyms` / `root` (词根词缀) / `mnemonic`
(中文助记). These are packed into the single `notes` JSON column (`packNotes` /
`rowToWord` in the Worker; PATCH rewrites `notes` when any enrichment field is present, so
ENRICH/补全 can backfill them). Flashcard backs also show the saved `context` sentence with
the word highlighted (`highlightWord`), and every example has a read-aloud button.

The unique index enforces case-insensitive per-user dedup at the DB level; the Worker maps
violations to HTTP 409 with `code: "DUPLICATE"`. Worker routes: `GET/POST/DELETE /words`
(GET accepts `search/pos/freq/due/state/mastery/tag/sort/limit/offset`; `state=new|review`
splits on `last_reviewed IS NULL`), `GET /words/exists`, `GET /words/incomplete`,
`POST /words/batch` (INSERT OR IGNORE), `POST /words/bulk` (`{ids, action:
delete|tag|untag|reset, tag?}`, chunked db.batch), `PATCH/DELETE /words/:id`, `GET /health`;
grammar: `GET /grammar` (`due/sort/limit/offset/slim`), `POST /grammar` (batch INSERT OR
IGNORE, returns affected rows incl. deduped ones so clients get ids), `PATCH/DELETE
/grammar/:id`.
Deploy with `npx wrangler deploy` from `worker/`; set the token with
`npx wrangler secret put API_TOKEN`.

Migrations: `scripts/migrate-supabase-to-worker.mjs` (original Supabase→Worker, for reference)
plus SQL column adds `migrate-add-srs.sql` (SRS), `migrate-add-notes.sql` (enrichment `notes`),
`migrate-add-note.sql` (personal `note`), `migrate-add-tags.sql` (`tags`),
`migrate-add-produced.sql` (`produced` — production-gated mastery; backfills `produced=1` for
existing `mastery≥2`), and `migrate-add-grammar.sql` (the `grammar_points` table). The column-add
migrations are applied to production; apply `migrate-add-grammar.sql` (additive, safe before or
after the Worker deploy) when shipping the grammar library.

## Safari

The Xcode wrapper project (`safari/VocabMaster`, generated by
`safari-web-extension-converter`) was removed in 2026-07 — recover it from git history if
ever needed. To try the extension in Safari without it: Safari 设置 → 开发者 → 添加临时扩展,
pointed at the repo root (the same directory Chrome loads unpacked). The
`chrome.alarms?.` / `chrome.permissions` guards in the code keep the extension from crashing
on browsers that lack those APIs.

## Constraints

- Gemini free tier: 1500 requests/day, 15 requests/min — batch imports wait 4s between calls,
  and the MV3 service worker may be killed mid-import on very large batches (no resume).
- Cloudflare free tier: Workers 100K requests/day; D1 5GB, 5M row reads/day, 100K row
  writes/day. No inactivity pausing.
- All user-facing UI text in Chinese.

## Testing

The daily-plan recommendation rules have lightweight Node tests:
`node --test tests/daily-plan.test.mjs`. The remaining extension UI has no automated tests;
the Worker can be exercised locally with
`npx wrangler dev --local` (schema via `wrangler d1 execute vocabmaster --local --file=schema.sql`,
token via `worker/.dev.vars`). Configure the settings in the popup's 设置 tab and use 测试连接
(note: it spends one real Gemini request). Reload the extension after edits.
