# Deploy to Vercel Hobby

The app runs as one Vercel Function built from `app/main.py`. `/assets/*` is
served by the same function by default; see [Static assets](#static-assets).
MongoDB Atlas and Firebase stay as they are. The committed `vercel.json`,
`.vercelignore` and `.python-version` are the deployment manifest.

Current production: **https://the-food-journal-two.vercel.app**

## Hobby limits

- The function runs for at most **300 seconds**. `vercel.json` sets
  `maxDuration` to 300, the Hobby maximum.
- Hobby is for **personal, non-commercial use**. Move to Pro if the app becomes
  commercial.
- Hobby has **no pre-warmed instances**. A quiet function starts cold on the
  next request. Fluid compute reuses a warm instance for nearby requests.

## Cold start

Expect **1.5–3 seconds** for the first request after idle, plus network time.
Warm requests skip that cost. The app lazy-imports `firebase_admin` and
`uvicorn`, and uses one Mongo client per function instance with
`maxPoolSize=5`.

## Static assets

Vercel promotes an `app.mount("/assets", StaticFiles(...))` directory to its
CDN only when the app has no top-level middleware. This app registers one
(`register_api_headers`) to set headers on `/api` and `/health` responses, so
phase 1 serves assets from the function. Fluid compute reuses that warm
instance, so the cost is a normal function request, not a new cold start for
each file.

CDN promotion is deferred. It needs either a `pyproject.toml` opt-in, which
makes that file the install manifest, or removal of the top-level middleware.
Both are larger changes than the first deployment needs. Revisit them after the
app is stable on Vercel.

## Project setup

1. Import the GitHub repository in the Vercel dashboard.
2. Vercel detects `app/main.py` and the `app` object. Keep the detected
   framework settings; do not set a custom build command.
3. Use **Python 3.12**, from the committed `.python-version`.
4. Set the function region to **Singapore**, near the Atlas cluster.

If you create the project from the CLI instead, set the preset and Fluid
compute before the first deploy:

```powershell
vercel project create the-food-journal --scope rjdiips-projects
vercel project update the-food-journal --scope rjdiips-projects --framework fastapi --fluid-compute
vercel link --yes --scope rjdiips-projects --project the-food-journal
```

`.vercelignore` keeps `.env`, `.venv`, `node_modules`, `logs`, `image-cache`,
`tests`, `evals`, `screenshots` and `.scratch` out of the function bundle.

## Environment variables

Set these in **Project → Settings → Environment Variables** for Production and
Preview. Never commit them.

| Variable | Value |
| --- | --- |
| `MONGODB_URI` | the Atlas `mongodb+srv://...` string |
| `MONGODB_DB` | `calorie-tracker` |
| `LLM_PROVIDER` | `openrouter` |
| `OPENROUTER_API_KEY` | the deployment key, for the rationed free tries |
| `OPENROUTER_MODEL` | `openrouter/free` |
| `OPENROUTER_FREE_TRIES` | `3` |
| `OPENROUTER_FREE_DAILY_CAP` | `45` |
| `AUTH_ENABLED` | `true` to offer accounts, `false` for anonymous only |
| `FIREBASE_API_KEY` | the Firebase web app's public API key |
| `FIREBASE_AUTH_DOMAIN` | the Firebase auth domain |
| `FIREBASE_PROJECT_ID` | the Firebase project id |
| `FIREBASE_APP_ID` | the Firebase web app id |
| `FIREBASE_ADMIN_CREDENTIALS_JSON` | the service-account JSON on one line |
| `USER_KEY_SECRET` | the output of `python -c "import base64,os;print(base64.b64encode(os.urandom(32)).decode())"`. Set it once per environment and keep it stable. Changing it makes every saved key unreadable; users must save their key again. |
| `LOG_TO_STDOUT` | `true` |
| `LOCAL_IMAGE_GENERATION_ENABLED` | `false` |

Do not set `HOST` or `PORT`; Vercel does not use them. With
`AUTH_ENABLED=true`, add the Vercel domain to Firebase **Authorized domains**.

`requirements.txt` is the install manifest. Vercel does not read
`requirements.lock`.

## Deploy

```powershell
npm install -g vercel
vercel dev
vercel
vercel --prod
```

`vercel dev` runs the function locally with the project environment. `vercel`
deploys a preview. Run the checks below against the preview before you promote
it.

## Git auto-deploy

Automatic deploys need the project connected to GitHub. If
`vercel git connect` returns `repo_not_found`, reconnect the team's GitHub
integration in **Team Settings → Git**. Until that succeeds, deploy from the
CLI after each commit:

```powershell
vercel --prod
```

## Web Analytics

Web Analytics is enabled on the Vercel project. `web/js/analytics.js` is
imported by `web/js/journal-store.js`, so both pages load
`/_vercel/insights/script.js`. Local development skips that request because
Vercel serves the script only on a deployment. The Analytics tab shows visitors
after the first visit.

## Post-deploy checks

- `GET /health` returns 200 with `{"status":"ok"}`.
- `/` and `/food-journal.html` load.
- `/assets/fonts/...` is served. By default it comes from the function, not the
  CDN.
- An anonymous journal round trip works: add, edit, delete a row, and set the
  calorie goal.
- `/api/parse` returns rows and totals.
- `/api/leftover-alchemist` returns recipes.
- With auth enabled, sign-in and sync work.
- `/api/recipe-image` is not called by Cook; a direct call returns 503 because
  local image generation is off.
- Function logs show no `logs/` write and no missing environment values.

## Measure the cold start

Install the timing helper once:

```powershell
npm install -g httpstat
```

Then run three requests:

```powershell
vercel httpstat /health
vercel httpstat /health
vercel httpstat /health
```

The first call may be cold; the next two should be warm. Also check the
cold-start percentage in the project's Observability tab.

Measured on 2026-12-08: first request after deploy about **2.4 s**; warm
requests about **0.4–0.65 s**. Function region: `sin1`. Function timeout:
300 s. Memory: 2048 MB.

## Rollback

Keep the Render service running during verification. To roll back, point the
custom domain back to Render. Both hosts share Atlas, so there is no data
migration. Avoid writes to the same journal from both hosts during the cutover,
then remove Render after a stable period.
