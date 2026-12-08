# The Food Journal

**A daily food journal, with LLM nutrition and recipe estimation**

Turn free text about food into structured, validated nutrition data. A prompt-first web app with optional AI estimation and recipe generation from OpenRouter or any local OpenAI-compatible model.

**Live app:** [the-food-journal-two.vercel.app](https://the-food-journal-two.vercel.app)

<p align="center">
  <img src="screenshots/journal-today.jpg" alt="The Food Journal Today view: 1,925 of 2,200 calories with a macro ring, protein, carbs and fat totals, the day's six entries and an adjustable daily target">
</p>

<p align="center"><sub><b>Today.</b> Calories against the goal, macros plated, and the day's menu — one record, read at a glance.</sub></p>

Jump to: [Features](#features) · [File layout](#file-layout) · [Tech stack](#tech-stack) · [Quick start](#quick-start) · [Deploy](#deploy) · [Configuration](#configuration) · [Web interface](#web-interface) · [Journals](#journals) · [Accounts](#accounts-optional) · [Local models](#local-models-no-cloud-calls) · [Tests](#tests) · [Model evaluation](#model-evaluation)

## Features

- **Today** — calories against your goal, a macro ring and protein/carbs/fat totals, the day's menu, and an editable daily target
- **Log a meal** — describe a meal in one line and get one editable row per food, with server-recomputed totals (`/api/parse`) and the exact call behind them — provider, model, latency, token counts and the response JSON, under **The call**
- **Create a meal** — list ingredients and get three recipe ideas with per-serving macros and optional local images (`/api/leftover-alchemist`); each idea logs straight to the record with a serving stepper, and the batch closes with **The call** — the model, latency, token counts, full response JSON, plus each image call's time and cache status
- **History** — every entry grouped by day with per-day totals, search, and edit or delete per entry
- **Manual entry** — add a row by hand when you already know the numbers, or when the model is unreachable
- Every parsed name and number stays editable, and failures surface as typed messages with a retry
- Each browser gets its own journal, kept in MongoDB Atlas and reached with an id this browser holds (`app/journal/store.py`)
- **Optional accounts** — sign in with Google or email/password, carry a device journal into the account, and reach the same journal from another browser; auth stays off unless configured
- A committed evaluation harness scores `/api/parse` against reference calorie ranges

## File layout

The application is a package (`app/`) with the browser app under `web/`. Each folder owns one concern, so a change to recipes does not sit in the same file as a change to static routes.

```text
app/
  config.py            paths, request limits, typed settings, live .env reload
  logging_config.py    rotating model and image logs
  main.py              FastAPI factory, router wiring, server entry point
  runtime.py           lazy serverless runtime: database, transport, auth, sync, logging
  journal/store.py     per-browser journals: validation, Mongo documents, revision guard
  auth/firebase.py     Firebase Admin token verification and verified-UID account ids
  services/            llm.py, nutrition.py, recipes.py, images.py, transport.py
  web/
    dependencies.py    JSON body rules, same-origin guard, journal/LLM helpers
    http.py            one JSON response shape, API headers, exception handlers
    schemas.py         Pydantic request/response models behind /docs
    static.py          /assets mount plus explicit page and legacy asset routes
    routers/           health.py, runtime.py (/api/config), journal.py, ai.py, images.py, auth.py
web/
  pages/               nutriparse.html, food-journal.html
  css/nutriparse/      base, compose, results, recipes, journal
  css/food-journal/    base, layout, compose, journal, responsive, fonts
  js/nutriparse.js     Compose module: DOM refs, state, copy, mode and view switches
  js/nutriparse/       boot entry plus request, estimate, recipes, inspector, journal, samples
  js/food-journal.js   Food Journal module entry: today, compose, history, goal, alchemist
  js/journal-store.js  shared journal API as ES modules; both pages import it
  js/auth/             shared sign-in dialog, Firebase client, and session resolution
  js/config-client.js  server-driven AI timeouts, kept as a classic script for the Node test
  js/config-module.js  ES-module interface to config-client.js
  fonts/               self-hosted woff2 for the Food Journal, with OFL licences
scripts/
  seed_demo.py         seeds the nutriparse_demo database with demo entries
  setup_image_generator.bat / start_image_generator.bat  CUDA image service
  start_llm.bat        starts a local llama.cpp server with the expected settings
tests/                 store, asset-link, settings, FastAPI, browser config-loader, and JS type-check tests
evals/                 parse evaluation harness, fixtures, and committed results
screenshots/           the screenshots used in this README
requirements.txt       backend dependencies (FastAPI, Uvicorn, pydantic-settings, httpx, pymongo, firebase-admin)
requirements-dev.txt   adds mongomock for the store tests
package.json            dev-only Node manifest for the JavaScript type check
tsconfig*.json          TypeScript options and script graphs for both pages
image-cache/           generated recipe PNGs keyed by content hash (ignored by Git; delete to clear)
```

New files are served from `/assets/`, which mounts only `web/`; source, `.env`, and journals stay outside the reachable tree. The public URLs are stable: the Food Journal at `/` and `/food-journal.html`, the older Compose page at `/nutriparse.html`, and `/nutriparse.css`, `/journal-client.js`, and `/food-journal.css` as compatibility aliases.

## Tech stack

| Layer | What The Food Journal uses |
| --- | --- |
| Language | Python 3.10+ for the API, store, and evaluation harness; vanilla JavaScript in the browser |
| Backend | FastAPI on Uvicorn, with Starlette and Pydantic underneath; one shared `httpx` async client for provider calls |
| Frontend | HTML5, CSS, and plain JavaScript — no framework, bundler, or build step |
| LLM providers | OpenRouter by default; any OpenAI-compatible endpoint for local inference — Ollama, llama.cpp, LM Studio, vLLM |
| Image generation | stable-diffusion.cpp CUDA build serving SDXL-Turbo through an AUTOMATIC1111-compatible API |
| Persistence | MongoDB Atlas (`pymongo`), one document per journal — anonymous device or Firebase account — with validation and an optimistic-concurrency counter |
| Configuration | One typed `pydantic-settings` object for `.env` and the process environment, with process variables taking priority and mtime-based live reload |
| Testing | Python `unittest` for the store and routes, Node's runner for the browser config loader, and TypeScript `checkJs` for the browser scripts |

## Quick start

Python 3.10+ and a MongoDB Atlas connection string are required. Node.js 18+ is optional, only for the JavaScript type check.

```powershell
python -m pip install -r requirements.lock
cp .env.example .env      # set MONGODB_URI; the AI key is optional
python -m app.main
```

Open http://localhost:8100; interactive API docs are at `/docs`. `python -m app.main --demo` serves the demo journal, which `scripts/seed_demo.py` seeds with a week of sample entries. For automatic reloads, run Uvicorn directly — it skips the banner, the missing-key warning, and the `--demo` flag:

```powershell
python -m uvicorn app.main:app --reload --port 8100
```

`python -m app.main` binds `HOST` and `PORT` from the environment, defaulting to `localhost:8100`. Running Uvicorn directly uses its own `--host`/`--port` flags.

## Deploy

The live app linked at the top of this README runs on Vercel Hobby as one FastAPI function from `app/main.py`, backed by MongoDB Atlas M0. The function has a 300-second timeout, runs in the Singapore region, and serves static files itself. See [docs/vercel.md](docs/vercel.md) for setup, environment variables, checks and the deployment notes.

Render Free remains an alternative: one free web service backed by Atlas M0. No Dockerfile, persistent disk, or server-side AI key is needed.

### MongoDB Atlas

Create a free M0 cluster in AWS Singapore. Add a database user with read/write access to the `calorie-tracker` database, and allow network access from `0.0.0.0/0` because Vercel and Render egress IPs rotate. Copy the `mongodb+srv://...` connection string; it goes into the host environment, never into Git.

### Render

Prefer **New → Blueprint** with the committed `render.yaml`; Render reads the build and start commands, the region, and the environment, and prompts for `MONGODB_URI`. If you create the service by hand, use these settings:

| Setting | Value |
| --- | --- |
| Region | Singapore |
| Branch | `main` |
| Build command | `pip install -r requirements.lock` |
| Start command | `uvicorn app.main:app --host 0.0.0.0 --port $PORT --proxy-headers --forwarded-allow-ips=*` |
| Health check path | `/health` |
| Instance type | Free |

### Production environment

| Variable | Value |
| --- | --- |
| `MONGODB_URI` | the Atlas `mongodb+srv://...` string, set in the dashboard |
| `MONGODB_DB` | `calorie-tracker` |
| `LLM_PROVIDER` | `openrouter` |
| `OPENROUTER_MODEL` | `nvidia/nemotron-3.5-super-vl:free` |
| `OPENROUTER_FREE_TRIES` | `3` |
| `OPENROUTER_FREE_DAILY_CAP` | `45` |
| `OPENROUTER_API_KEY` | the owner's key, pasted in the dashboard (never in `render.yaml`) |
| `LOCAL_IMAGE_GENERATION_ENABLED` | `false` |
| `LOG_TO_STDOUT` | `true` |
| `AUTH_ENABLED` | `true` in `render.yaml`; set `false` to deploy the anonymous app |
| `FIREBASE_API_KEY` | the Firebase web app's public API key, prompted by Render |
| `FIREBASE_AUTH_DOMAIN` | the Firebase auth domain, for example `your-project.firebaseapp.com` |
| `FIREBASE_PROJECT_ID` | the Firebase project id |
| `FIREBASE_APP_ID` | the Firebase web app id |
| `FIREBASE_ADMIN_CREDENTIALS_JSON` | the service-account JSON on one line, prompted by Render; never committed |
| `USER_KEY_SECRET` | a base64 32-byte secret that seals signed-in users' OpenRouter keys; generate with `python -c "import base64,os;print(base64.b64encode(os.urandom(32)).decode())"` |

Production sets a key so visitors can try the AI before signing up, and that key is rationed (see Configuration); a visitor who runs out is asked for their own free key, which costs nothing.

### Deploy checks

- `GET /health` returns `{"status":"ok"}`; it returns 503 when Atlas is unreachable.
- A manual entry survives a page reload and a redeploy.
- Estimate works after pasting an OpenRouter key.
- Cook reports images unavailable instead of failing.
- `GET /api/auth/config` returns `{"enabled":false}` with auth off, and only the four public browser fields plus `enabled` with auth on.
- Signing in on a second browser shows the same account journal after its next read.

### Free-tier limits

On Render Free, the service spins down after 15 minutes idle and takes 30–60 seconds to wake. It runs one instance only, so the journal store must tolerate no shared cache. Atlas M0 has no point-in-time restore. An anonymous journal id is a bearer capability, not authentication: anyone holding it can read and write that journal, and a device journal consumed by an account returns 410 to anonymous readers. Account journals are reached only with a verified Firebase token, and claim/combine require MongoDB multi-document transactions — Atlas M0 qualifies as a replica set, but a standalone local `mongod` does not. The AI allowance on the deployment key is 3 calls per browser per UTC day and 45 per day in total; clearing the journal id gives that browser a new allowance, and `$10` of OpenRouter credit raises OpenRouter's own cap to 1,000/day for the same code.

## Configuration

Runtime settings live in `.env` (start from `.env.example`) and are parsed into one typed `app.config.Settings` object. Process environment variables override the file, including the image options and the legacy `OPENROUTER_TOKEN` / `OPEN_ROUTER_API_KEY` aliases. The server compares the file's mtime on each request, so most edits apply to the next request without a restart. Auth settings are the exception: `AUTH_ENABLED` and the five Firebase values are read once when the app starts. A long-lived server reads them in the lifespan; a serverless host reads them on the first request that needs them. Changing one requires a restart. Invalid values stop startup with a message naming the setting; `LLM_TIMEOUT` is the exception and falls back to the provider default (30 s for parsing and 45 s for recipes on OpenRouter, 180 s for a local model).

`MONGODB_URI` is required and `MONGODB_DB` defaults to `calorie-tracker`. Keep the connection string in the environment or a local `.env`, never in Git; a missing URI stops a long-lived server at startup, and fails the first request that needs the database on a serverless host. The client is created on first use (at startup when the lifespan runs) and closed on shutdown when the host runs it. There is no startup ping.

`HOST` and `PORT` bind `python -m app.main` (defaults `localhost` and `8100`). `LOG_TO_STDOUT=true` sends the model and image logs to stdout instead of `logs/`; it is off locally.

Both pages read the effective parse, cook, and image timeouts from `GET /api/config` at startup, which also reports the active provider and model. Each client waits 10 seconds longer than the server's value, so a slow provider gets the server's error rather than a premature client abort. If the config call fails, AI calls use a 300-second safety net; journal reads and writes are unaffected.

Model and image calls share one `httpx` client: at most three model calls and one image generation run at a time. A 429 or 5xx response is retried up to three total attempts with 0.5 s and then 1.5 s between them; other 4xx responses are not retried. Journal writes use a revision-guarded read-modify-write that retries three times before returning 503, and cross-site writes are refused. Uvicorn runs with `--proxy-headers` and trusts `X-Forwarded-*` from the host's proxy.

`OPENROUTER_FREE_TRIES` and `OPENROUTER_FREE_DAILY_CAP` ration the deployment's OpenRouter key: a browser gets that many AI calls per UTC day, and the whole deployment gets at most the daily cap. Either set to `0` turns the ration off, and the deployment key then serves calls unrationed as it would without this feature, bound only by OpenRouter's own quota; remove `OPENROUTER_API_KEY` to make every visitor paste their own key. The count is per browser (keyed by `X-Journal-Id`), not per person, so clearing storage earns a fresh allowance but abandons that journal. A key the visitor pastes bypasses the ledger entirely and is never counted against the shared budget. The model must be free (`openrouter/free` or a `:free` slug) or OpenRouter's free quota does not apply and the rationed key fails.

## Web interface

`/` serves the Food Journal, which is the main app: Today, Log a meal, Create a meal, History, and Goal, all reading and writing the journal store. The older Compose page is still served at `/nutriparse.html`, and `/food-journal.html` is an alias for the main app.

**Today** opens on the day so far: calories against your goal with a macro ring, protein/carbs/fat totals and entry count, the day's menu itemised, and the daily target with a link to adjust it.

**Log a meal** turns a description ("grilled chicken bowl with rice, black beans, corn, avocado, and salsa") into one row per item. Every parsed name and number stays editable before it reaches the record, totals are summed from the rows you can see, and **Add a row by hand** seeds one blank row for numbers you already know. The result card closes with **The call**: the provider, model, latency, token counts and the raw response JSON behind the estimate, collapsed until opened. Rows typed by hand or opened from the archive have no call, so the strip stays hidden.

<p align="center">
  <img src="screenshots/journal-log-meal.jpg" alt="The Food Journal Log a meal tab: the meal 'grilled chicken bowl with rice, black beans, corn, avocado, and salsa' parsed into six editable rows — chicken, rice, black beans, corn, avocado and salsa — with portion, calories, protein, carbs and fat, totalling 662 kcal">
</p>

<p align="center"><sub><b>Log a meal.</b> One line in, one editable row per food out, totals recomputed from the rows you can see.</sub></p>

**Create a meal** turns an ingredient list into three recipe ideas with steps and per-serving macros, with images generated by the local service; each idea logs straight to the record with a serving stepper. The batch closes with the same **The call** ledger: provider, model, latency, tokens and the raw JSON that produced all three recipes, then a separate **Images** band listing each recipe's image call — generated or served from cache, timed in the browser because the image API returns no model metadata. With image generation disabled the band stays hidden, so the ledger never claims a call that did not happen.

<p align="center">
  <img src="screenshots/journal-create-meal.jpg" alt="The Food Journal Create a meal tab: the ingredients 'salmon, avocado, mango, cherry tomatoes, lime' turned into three colourful salmon recipe cards — pan-seared salmon with mango-avocado salsa, salmon tacos with avocado-mango slaw, and a poached salmon rice bowl — each with a generated image, per-serving calories and macros, ingredient list and numbered steps">
</p>

<p align="center"><sub><b>Create a meal.</b> Three ideas from the fridge, plated with per-serving macros and steps — and one click to log a serving.</sub></p>

**History** is the read side of the same store: every entry grouped by day with per-day totals, a search box, and an edit or delete per entry. **Goal** edits the daily target with presets.

<p align="center">
  <img src="screenshots/journal-history.jpg" alt="The Food Journal History tab: entries grouped by day with per-day totals, edit and delete actions, and a search box, reading the same store as the other tabs">
</p>

<p align="center"><sub><b>History.</b> Every day in order, totals at a glance, each entry editable — the archive behind Today.</sub></p>

The older Compose page keeps its `?sample=1` / `?sample=cook` previews and `?view=journal` shortcut.

## Journals

While signed out, each browser owns one anonymous **device journal**. On the first visit the page creates a 32-hex id with `crypto.getRandomValues`, stores it in `localStorage` under `np_journal_id`, and sends it as `X-Journal-Id` on every journal request. The id is the only key: clearing browser storage loses that journal, and two browsers never share one. History's **Restore or delete this journal** panel (or `?journal=<id>`) opens and manages it. Signed-in writes use the account journal derived from the verified Firebase UID instead (see [Accounts](#accounts-optional)).

| Endpoint | Body | Returns |
| --- | --- | --- |
| `GET /api/journal` | — | the whole document; an unknown but well-formed id is created with the default goal |
| `POST /api/journal/entries` | `{"entries": [ … ]}` | the document including the new rows, each with a server-assigned id |
| `PUT /api/journal/entries/<id>` | `{"entries": [ … ]}` | the document with that row replaced; the first new row keeps the id |
| `DELETE /api/journal/entries/<id>` | — | the document without that row |
| `POST /api/journal/goal` | `{"calorie_goal": 2200}` | the document with the new goal |
| `DELETE /api/journal` | — | an empty document; only the calling journal is wiped |

Every request needs an `X-Journal-Id`; a missing or malformed one is refused with 400 rather than defaulting to another journal. `app/journal/store.py` holds the rules: validation, id assignment, creation on the first write, and revision-guarded writes. Journal writes also check the request's `Origin` against its own `Host`, so an https reverse proxy works without deriving a port from the scheme. Rows saved by an earlier version in `localStorage` under `ct_data` migrate once on first load; two tabs loading at the same instant can produce duplicates.

## Accounts (optional)

Accounts are off by default. With `AUTH_ENABLED=false` the app is the pre-auth app: `GET /api/auth/config` returns `{"enabled":false}`, the Sign in button stays hidden, and every anonymous journal route behaves exactly as before. The committed Render Blueprint sets `AUTH_ENABLED=true`, so a Blueprint deployment offers accounts once the prompted Firebase values are supplied; set it back to `false` to deploy without them.

When accounts are on, a quiet **Sign in** button sits at the right of the masthead. One dialog handles Google, email/password sign-in, account creation, and password reset. Creating an account asks for an email and one password with a minimum of 8 characters and a Show/Hide toggle. Wrong credentials share one generic message, and password reset gives the neutral "If an account exists, a reset link is on its way" response. The account menu shows the display name, email, sync state, and **Sign out**. Once signed in, the masthead shows only the initials bubble; the account menu reports **Synced** only after the account journal has been read successfully.

### Firebase console setup

1. Create a Firebase project and add a web app. Copy the four public browser values (`apiKey`, `authDomain`, `projectId`, `appId`); they are identifiers, not secrets.
2. In **Authentication → Sign-in method**, enable Email/Password and Google.
3. In **Authentication → Settings**, enable **One account per email address** and email-enumeration protection where the project offers it.
4. In **Authentication → Settings → Password policy**, require a minimum of 8 characters, matching the dialog. A stricter policy rejects passwords the dialog accepts.
5. Under **Authentication → Settings → Authorized domains**, keep `localhost` for development and add the hostnames in use, for example `the-food-journal-two.vercel.app` and `food-journal.onrender.com`; add any custom domain too. Google sign-in fails from a domain that is not listed.
6. Under **Authentication → Templates → Password reset**, set the sender name/address. Leave the reset email action URL at Firebase's default hosted reset page: the app calls `sendPasswordResetEmail` without a custom action URL and has no reset-code handler, so pointing the action URL at the app origin would land on an unhandled page. If you add a handler later, set the action URL to the deployed origin and authorize that domain.
7. Under **Project settings → Service accounts**, choose **Generate new private key** for a service account. The console's default account usually carries broad Editor permissions; for least privilege, instead create a dedicated service account in Google Cloud IAM with only **Firebase Authentication Admin** (or a custom role containing `firebaseauth.users.get`, which revocation checks use) and download its JSON key. Do not grant Firestore, Storage, or project-owner roles. Download the JSON once and keep it out of Git: never commit it, put it in `.env.example`, or put it in `render.yaml`.

With **One account per email address**, each email maps to one Firebase user and the sign-in order matters. If a password account exists first, **Continue with Google** for the same address is refused with "This email is already linked to a different sign-in method. Use that method instead."; sign in with the password. If the Google account exists first, email/password sign-in reports the generic wrong-credentials message and **Create an account** reports that the email already has an account; use Google. The server derives the journal from the verified Firebase UID and never merges users by email. Any collision Firebase cannot resolve stays a sign-in error and never creates a second journal silently.

### Local setup

Set the six values in `.env` (or the process environment) and restart:

```env
AUTH_ENABLED=true
FIREBASE_API_KEY=<web API key>
FIREBASE_AUTH_DOMAIN=<project>.firebaseapp.com
FIREBASE_PROJECT_ID=<project>
FIREBASE_APP_ID=<web app id>
FIREBASE_ADMIN_CREDENTIALS_JSON=<downloaded service-account JSON on one line>
```

The first four are public browser identifiers. `FIREBASE_ADMIN_CREDENTIALS_JSON` is the server-only service-account JSON; paste it on one line or supply it through the host's secret settings, and never log or commit it. With `AUTH_ENABLED=true`, startup fails and names every missing value; validation is skipped entirely when auth is off. Auth settings are read once at startup, or on first use when the host skips the lifespan: changing any of them requires a restart, unlike the other `.env` values that reload between requests. The server verifies each ID token with Firebase Admin, including signature, expiry, issuer, audience, revocation, and disabled-user checks, and never logs passwords, `Authorization` headers, ID tokens, credential JSON, or auth request bodies. `GET /api/auth/config` exposes only the four public browser fields plus `enabled`, never the admin credential.

### Render

`render.yaml` sets `AUTH_ENABLED=true` and declares all five Firebase variables with `sync: false`, so Render prompts for them at Blueprint creation and none has a committed `value`. Paste the four public identifiers and the service-account JSON into those prompts; the JSON is stored only in Render's environment. An enabled deployment with a blank Firebase value fails startup by design. To run without accounts, set `AUTH_ENABLED=false` in the Blueprint (or in the dashboard for a hand-created service) and redeploy.

### What an account changes

Signed out, each browser keeps its anonymous **device journal** under a random 32-hex id. Signed in, the server derives an **account journal** named `account:<uid>` from the verified token; a client cannot choose another account's id. Account journals and device journals are otherwise the same document: goal, entries, and revision guard.

When an account is first linked, an empty account adopts the device journal's entries and goal automatically. When both sides already have entries, **Two journals found** shows each side's entry count and daily target and offers:

- **Combine journals** keeps every entry from both sides, preserves entry ids, and retains the account's existing daily target. Similar-looking rows are not removed automatically.
- **Use account journal** keeps the account journal and leaves the device journal untouched for signed-out use.
- **Not now** leaves the device journal active and stays signed out.

Claim and combine run in one MongoDB transaction, so either both journals change or neither does. A device journal consumed by an account answers anonymous readers with 410. **Sign out** after **Use account journal** restores the preserved device journal. **Sign out** after a claim or combine starts a fresh anonymous journal, because the old device journal was consumed. Deleting a synced journal deletes its entries, not the Firebase account.

There is no realtime sync. Another browser sees account changes on its next read or page load; nothing pushes while both pages sit open, and there is no cross-device cursor. Each write keeps the existing revision guard and retries against the latest document, but simultaneous edits to different fields are not merged. Account deletion, an email-verification gate, and profile editing are not part of this feature.

Claim and combine need a MongoDB deployment that supports multi-document transactions: Atlas M0 qualifies as a three-node replica set, while a standalone local `mongod` does not.

### Two-browser check

Use a test Firebase project and a test-only Atlas database; never point these checks at production journals.

1. Start the app with `AUTH_ENABLED=true` and the Firebase values set. Open two browsers, or a normal and a private window.
2. In the first browser, stay signed out, add an entry, then create an account and finish the claim. The entry appears in the account journal.
3. In the second browser, open the app, sign in to the same account, and confirm the entry appears after the page loads.
4. Add an entry in the second browser, reload the first, and confirm the new entry appears on that next read; no live update arrives while both pages stay open.
5. Sign out in the first browser after the claim and confirm it starts a fresh empty anonymous journal. Repeat with **Use account journal** and confirm the preserved device journal returns on sign out.
6. Set `AUTH_ENABLED=false`, restart, and confirm the Sign in button is gone, `GET /api/auth/config` returns `{"enabled":false}`, and anonymous logging, editing, and deleting work exactly as before.

## AI suggestions setup

AI nutrition estimation needs an OpenRouter API key. A visitor can paste their own into the app: it stays in that browser tab, is sent only with Estimate and Cook, and is gone when the tab closes. A deployment can also set `OPENROUTER_API_KEY` (and optionally `OPENROUTER_MODEL`, default `nvidia/nemotron-3.5-super-vl:free`) so visitors need no key; a key pasted in the app overrides it for that tab. The value is never logged or returned to the browser. Recipe images do not use this key. Free models may log or train on the prompts sent to them; prompts sent with a visitor's own key run under that visitor's account and privacy settings instead.

USER_KEY_SECRET seals signed-in users' OpenRouter keys. Rotating it requires each user to save their key again. Deleting an account does not delete its row in the user_keys collection; remove it by hand when an account is removed.

### Local models (no cloud calls)

Set `LLM_PROVIDER=local` and point `LLM_BASE_URL` at any server that speaks the OpenAI `/chat/completions` API. Nothing in the backend is tied to one runtime: llama.cpp, Ollama, LM Studio, vLLM, and hosted gateways all receive the same request.

```env
LLM_PROVIDER=local
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=qwen3.5:4b
```

| Server | Base URL |
| --- | --- |
| Ollama | `http://localhost:11434/v1` |
| LM Studio | `http://localhost:1234/v1` |
| llama.cpp | `http://localhost:8080/v1` |
| vLLM | `http://localhost:8000/v1` |

`LLM_MODEL` is the tag for Ollama and the model ID or alias elsewhere. Local servers usually need no key; set `LLM_API_KEY` only for a gateway that enforces one.

#### llama.cpp

`scripts/start_llm.bat` wraps the server command and serves `http://localhost:8080/v1`. Install the `llama` CLI (`irm https://llama.app/install.ps1 | iex`) or a [release build](https://github.com/ggml-org/llama.cpp/releases), and put a GGUF model under `models\<name>\`. A `Q4_K_M` quant is the usual starting point — roughly 5–6 GB for a 9B model:

```powershell
llama serve -m models\qwen3.5-9b\qwen3.5-9b-Q4_K_M.gguf `
  --alias qwen3.5-9b -c 8192 -ngl 99 --host 127.0.0.1 --port 8080 `
  --jinja --reasoning off
```

Point `.env` at `http://localhost:8080/v1` with `LLM_MODEL=qwen3.5-9b` and `LLM_REASONING_EFFORT=` empty (llama.cpp does not read it). `--alias` is the name the UI reports. `-ngl 99` offloads every layer to the GPU; drop or lower it on CPU-only or tight-VRAM machines. `--reasoning off` matters with thinking models: without it Qwen3.5 spent thousands of tokens before answering, turning a 7-second parse into a 100-second one.

#### Ollama

```powershell
ollama pull qwen3.5:9b
ollama serve
```

```env
LLM_PROVIDER=local
LLM_BASE_URL=http://localhost:11434/v1
LLM_MODEL=qwen3.5:9b
```

Ollama keeps the model loaded between calls and names keep their `name:tag` form. If an older build rejects `response_format`, set `LLM_JSON_MODE=false`.

#### Tuning local inference

| Symptom | Lever |
| --- | --- |
| First call is slow, later ones are fast | Expected — the first request loads the model |
| `context overflow` or truncated JSON | Raise the context size (`-c`); 8192 leaves headroom |
| Out of VRAM | llama.cpp: lower `-ngl` or `-c`, use a smaller quant, or add quantized KV cache |
| Thinking model returns empty content | `--reasoning off` (or `LLM_REASONING_EFFORT=none` where supported) |
| HTTP 400 mentioning `response_format` | Set `LLM_JSON_MODE=false`; fenced JSON is still stripped |
| HTTP 404 from the model call | `LLM_BASE_URL` is missing `/v1` |

`LLM_TIMEOUT` overrides the request timeout (defaults: 30 for nutrition and 45 for recipes on OpenRouter, 180 for local models). Recipe images are unaffected and still use the local image service. Because `evals/results.json` is a snapshot of one model on one date, re-run the evaluation after changing the model or quant.

## Recipe images (optional, NVIDIA CUDA)

Recipe images use an AUTOMATIC1111-compatible `/sdapi/v1/txt2img` service. On an NVIDIA GPU, run `scripts/setup_image_generator.bat` once — it downloads the stable-diffusion.cpp CUDA build and Stability AI's SDXL-Turbo checkpoint (about 7.8 GB) — then start `scripts/start_image_generator.bat` before creating a meal. The service binds to `127.0.0.1:7860`, produces 640×480 images in 6 steps in a few seconds each on an 8 GB laptop GPU, and needs 20–40 seconds for its first load.

SDXL-Turbo and a local model can share the same GPU. The start script loads the image weights as q8_0 (visually lossless at 6 steps) and caps the server at 2 GiB (`MAX_VRAM`), so a loaded 4B model and a 640×480 request — padded to 640×512 — both fit on an 8 GB laptop GPU. Warm generations take about 3.5–4 seconds; the first one after starting the server takes longer while it loads and quantizes. With the full-precision model instead, a loaded local model leaves too little VRAM for the 640×512 UNet buffers and `/api/recipe-image` answers HTTP 500; either set `LOCAL_IMAGE_HEIGHT=448` or raise `MAX_VRAM` when the GPU is free.

Before returning recipes, the server connects to the image endpoint's host and port. If nothing is listening, the ideas come back with `image_unavailable`, so the cards use their plate studies immediately instead of showing developing frames for calls that cannot succeed.

Image size and steps come from `LOCAL_IMAGE_WIDTH`, `LOCAL_IMAGE_HEIGHT`, and `LOCAL_IMAGE_STEPS`. If you replace SDXL-Turbo with a regular checkpoint such as SD 1.5, set `LOCAL_IMAGE_STEPS=20` and adjust `--cfg-scale` in the start script. The service is optional: if stopped, recipe ideas still load without images. Set `LOCAL_IMAGE_GENERATION_ENABLED=false` to disable image requests, or override `LOCAL_IMAGE_API_URL` to use another address.

Generated PNGs are cached under a SHA-256 hash of the normalized prompt, width, height, and steps, and reused by later runs. `POST /api/recipe-image` returns `{"image": "/api/recipe-image/<hash>.png", "cached": false}`, and the image route serves files with a one-year immutable cache header. Files live in `image-cache/` (ignored by Git); delete that directory while the server is stopped to clear it.

Text-model requests are logged to `logs/llm.log` and image requests to `logs/image_generation.log`, with request ID, duration, and outcome. Failed calls also record the upstream status and a truncated, sanitised error excerpt; prompts are not logged on success, and credentials and image data are never logged. Each log rotates at 2 MB, keeping five backups.

## Tests

The journal store runs against `mongomock`, with no database server needed: validation, portions, reads that create nothing, legacy ids, malformed documents, goal changes, isolation, revision-race retries, and concurrent writers. The FastAPI suite covers the journal round trip, id validation and isolation, same-origin checks behind an https proxy, the OpenAPI schemas, `/api/config`, model-output rules, transport retries and concurrency caps, and the recipe-image cache. The browser config loader runs under Node's built-in runner and skips when Node is absent.

```powershell
python -m pip install -r requirements-dev.txt
python -m unittest discover -s tests
```

The browser code has no build step, so TypeScript's `checkJs` mode catches misspelled imports and shared globals:

```powershell
npm ci
npm run check:js
```

Each page is checked as its own ES-module graph; `tests/test_assets.py` also verifies every relative import resolves to a real file. The Node packages are development-only, and the Python test command runs the check when the tooling is installed.

## Model evaluation

`evals/` holds a committed harness that scores `/api/parse` against fixed meals with reference calorie ranges, so prompt changes can be compared and "the model under-counts" can be measured.

```powershell
python -m app.main                  # in one terminal
python evals/run_parse_eval.py      # in another
python evals/run_parse_eval.py --check-fixtures   # offline: validate the cases only
```

Thirteen cases, twelve with a calorie reference and one non-food refusal check. Rows that a model splits are summed before comparison, so a correct split is not punished. The runner reports within-range rate, mean signed error, mean absolute error, item detection, refusals, latency and tokens, and writes `evals/results.md` plus `evals/results.json`; see `evals/README.md` for method and limits.

The committed run is a snapshot of the local model (`qwen3.5:9b`, 21 October 2026): 10 of 12 scored meals landed inside their reference range, with a mean signed error of −4.4%. The errors concentrate in energy-dense food — two slices of pepperoni pizza at 300 kcal against 450–700 — and a meal can total in range while an item inside it is wrong: "2 rotis, dal, and a lassi" lands at 470 kcal against 420–650, with the roti row at 140 against 180–260.
