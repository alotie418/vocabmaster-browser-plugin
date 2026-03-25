# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

VocabMaster — an English vocabulary learning tool combining a **Web App** and a **browser extension**.
Target user: Chinese native speaker at intermediate English level, actively studying.

## Architecture

**Web App** (`vocab-master.html`): Single self-contained HTML file — all HTML, CSS, and JS in one file. No framework, no build tools, no server needed. Open directly in a browser.

**Browser Extension** (planned): Chrome + Safari via shared Manifest V3 Web Extension code. Will share the same Supabase backend and Gemini API integration.

## Tech Stack

- **Frontend**: Vanilla HTML/CSS/JS, single-file architecture
- **AI Translation**: Gemini 2.0 Flash via Google AI Studio REST API
- **Database**: Supabase (PostgreSQL), free tier
- **Pronunciation**: Web Speech API (browser-native, US English)

## Key API Details

**Gemini 2.0 Flash endpoint:**
```
POST https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key={API_KEY}
```
Response path: `data.candidates[0].content.parts[0].text`

The prompt must request strict JSON (no markdown code fences) with fields:
`word / phonetic / pos / translation / meaning_en / freq_rank / examples[]`

## Known Naming Quirk

The localStorage key and JS variable for the Gemini API key is named `anthropicKey` (historical). It actually stores a Gemini key (`AIza...`). Rename to `geminiKey` if refactoring.

## localStorage Config Keys

| Key | Purpose |
|-----|---------|
| `supaUrl` | Supabase Project URL |
| `supaKey` | Supabase anon key |
| `anthropicKey` | Gemini API Key (see naming quirk above) |
| `userName` | User identifier, used as `user_id` in Supabase |

## Supabase Table Schema

```sql
create table vocab (
  id uuid default gen_random_uuid() primary key,
  user_id text not null,
  word text not null,
  phonetic text,
  pos text,
  translation text,
  meaning_en text,
  examples jsonb,
  context text,
  freq_rank int,
  mastery int default 0,       -- 0=unknown, 1=fuzzy, 2=mastered
  created_at timestamptz default now()
);
```

## Development

No build step. Edit `vocab-master.html` and open/refresh in a browser. To test Supabase or Gemini integration, configure the four localStorage keys via the app's settings UI.

## Constraints

- Gemini free tier: 1500 requests/day, 15 requests/min
- Supabase free tier: 500MB database, 50K requests/month
- All UI text aimed at Chinese-speaking users (interface in Chinese)

## Browser Extension Notes (for future development)

1. `manifest.json` must target Chrome MV3 and be compatible with Safari Web Extension conversion
2. Extension reads page selection as context, calls the same Gemini API
3. Writes to the same Supabase `vocab` table with matching `user_id`
4. Popup UI should reuse the translation result card style from the Web App
