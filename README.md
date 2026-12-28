# ReelPilot

ReelPilot makes motivational Instagram Reels without your PC. It runs on a cloud server on a schedule:

1. Finds a motivational video by itself. It searches YouTube first. If YouTube blocks the server, it uses the free Archive.org public video library.
2. Downloads a source video and its caption track when one is available.
3. Picks a strong hook from the captions (or from audio energy when captions are missing).
4. Cuts a vertical 9:16 clip with zoom punches, color grade, opening flash, hook card, and animated word-by-word captions.
5. Writes an Instagram caption with a call to action, hashtags, and source credit.
6. Publishes the Reel through Meta's official Instagram API directly, or through Upload-Post with one API key.

It also has a web dashboard for setup, the Reel library, and run logs. You never need to press a button to make a Reel. The schedule does all the work.

## What you need

- An **always-on cloud host** with a persistent disk. The included `render.yaml` uses Render's paid Starter plan. Render's free plan sleeps, so it cannot run a schedule.
- An **Instagram Business or Creator account**. Personal accounts cannot publish through any API.
- One way to connect Instagram: either an **Upload-Post account and API key** (easier, no Meta token), or your own **Meta app with an Instagram user ID and access token**.
- A **public HTTPS URL** for the app. Instagram downloads the Reel from this URL, so the media route `/media/...` is public and unauthenticated. Dashboard pages and API routes stay behind the password.
- For YouTube downloads: **cookies or a residential proxy are often required on cloud servers**. YouTube frequently blocks data-center IPs with a "confirm you're not a bot" check. Add either one in **Settings → Source access**.

## Use the app

1. Open the app link and enter the dashboard password. The password is the `DASHBOARD_PASSWORD` value from your host (or from `.env` for a local preview).
2. Open **Settings** and finish **What to post**, **Edit style**, and **Post caption**. The defaults already search for motivational speeches and make bold 9:16 edits.
3. In **Instagram keys**, paste the keys from ONE service:
   - **Meta:** your Instagram user ID and access token.
   - **Upload-Post:** your profile name and API key. Create an account at upload-post.com and connect Instagram in **Manage Users** first. See the Upload-Post section below.
   ReelPilot picks the connection method from the keys you paste and finds the public app URL from the link you use. You do not need to enter the URL or login type.
4. Press **Save changes**. When you save keys for the first time, ReelPilot turns on **Publish automatically** and **Automation**. The status pill at the top changes to **Auto-posting live**. Press **Test saved connection** to check the keys.
5. Tick the source-rights confirmation once. ReelPilot will not publish without it. It starts as off on a new installation.
6. If YouTube blocks downloads on your server, paste a `cookies.txt` file and/or add a residential proxy under **Source access**.
7. In **Schedule**, choose how many **Videos per day** you want (1 to 8), your post times, and time zone. The engine stops at the daily number.
8. Optional: paste many YouTube links under **What to post → Your video links** (one link per line). Each run takes the first link and makes one Reel. When the list is empty, ReelPilot finds a video by itself.
9. Wait for your scheduled times, or restart the app. ReelPilot finds the video, edits it, and publishes it by itself. There is no **Run now** button.
10. Open **Reels** to watch a Reel, copy its caption, publish a ready Reel, retry a failed run, or open a published Reel on Instagram.

The pipeline runs one job at a time. A scheduled run waits in the queue if another Reel is still rendering. If the server restarts during a run, the job is marked failed and can be retried from the library.

## Deploy on Render (always on)

1. Put this folder in a Git repository that Render can access.
2. In Render, choose **New → Blueprint** and select the repository. Render reads `render.yaml`.
3. Create the service. Render generates `APP_SECRET` and `DASHBOARD_PASSWORD`.
4. Open the service's **Environment** page and copy the value of `DASHBOARD_PASSWORD`. You need it to sign in.
5. Open the app URL. Sign in with that password.
6. Complete **Settings → Instagram keys**: paste the keys from Meta or Upload-Post, tick the source-rights confirmation, and press **Save changes**. Render fills the public app URL from `RENDER_EXTERNAL_URL`, and ReelPilot turns on auto-publish and automation when you save keys for the first time.
7. Under **Source access**, add YouTube cookies and/or a residential proxy if YouTube blocks downloads.
8. Optional: change the post times, time zone, or videos per day.

The disk is mounted at `/app/data`. It holds the SQLite database, generated Reels, and the optional cookie file. Do not scale this service to more than one instance, because the scheduler runs inside the web process.

## Deploy on Railway (always on, data survives redeploys)

Everything ReelPilot stores lives in one folder: `DATA_DIR`. In the Docker image it is `/app/data`. It holds the SQLite database, the rendered Reels, and the YouTube cookie file. A Railway volume mounted at `/app/data` keeps these files across redeploys and restarts. Without a volume, each deploy starts with an empty folder.

1. Create a Railway account and start the Hobby plan. Hobby costs US$5/month and includes US$5 of usage. A volume costs US$0.15 per GB per month.
2. Create a project from the repository, or run `railway init` and `railway up` in this folder. Railway builds the included `Dockerfile`.
3. Attach a volume: right-click the service, choose **Attach Volume**, set **Mount Path** to `/app/data`, and keep at least 5 GB.
4. Add the variables: `APP_SECRET` (32 or more random hex characters), `DASHBOARD_PASSWORD` (10 or more characters), `NODE_ENV=production`, `DATA_DIR=/app/data`, `PORT=3000`.
5. Open **Settings → Networking** and click **Generate Domain**. Set the target port to `3000`.
6. Add the variable `PUBLIC_BASE_URL` and set it to the generated `https://....up.railway.app` address.
7. Open the address, sign in with `DASHBOARD_PASSWORD`, and paste your Instagram keys in **Settings**.
8. To check the volume, press **Redeploy** in Railway. Your settings, keys, and Reels must still be there.

Do not run more than one replica. The scheduler runs inside the web process.

### Look at the app on Render's free plan (test only)

The file `render-free.yaml` is a Blueprint for Render's free plan. It has no disk, so the database, keys, and Reels are erased on every sleep, restart, or redeploy. The free plan also sleeps after 15 minutes without traffic, so the schedule only works if something opens the app every few minutes.

1. Put the folder in a GitHub repository.
2. In Render, choose **New → Blueprint** and select the repository.
3. Set the Blueprint Path to `render-free.yaml`.
4. Apply the Blueprint. Open the service's **Environment** page and copy `DASHBOARD_PASSWORD`.
5. Open the app URL and sign in. Paste your Instagram keys in **Settings**, tick the rights confirmation, and set `Asia/Tashkent` as the time zone.
6. To keep it awake, add a free uptime checker (for example cron-job.org) that opens `https://<your-service>.onrender.com/api/health` every 5 minutes.
7. After any restart, sign in again and repeat step 5, because the free plan has no disk.

### Cloud backup on a host without a disk (free plan)

ReelPilot can copy its database and rendered Reels to a free Supabase Storage bucket. After a sleep, restart, or deploy, the fresh instance restores the history and Reels from that bucket.

If Supabase keys are not set, ReelPilot uses a private GitHub repository instead (`GITHUB_BACKUP_REPO=owner/name` plus `GITHUB_BACKUP_TOKEN`). ReelPilot creates the repository itself when it is missing. Each sync writes one fresh commit, and the newest 40 Reels are kept (`GITHUB_BACKUP_KEEP_MEDIA`). Files up to 30 MB are backed up (`GITHUB_MAX_FILE_MB`).

Add these variables to the service environment:

- `SUPABASE_URL` — the project URL, for example `https://abcdefgh.supabase.co`
- `SUPABASE_SERVICE_ROLE_KEY` — the `service_role` key from **Project Settings → API**
- `SUPABASE_BUCKET` — optional bucket name, default `reelpilot` (ReelPilot creates it)

How it works:

- After each change, the database is saved as `reelpilot.db` about 4 seconds later. The service also saves every 30 seconds and on shutdown.
- Each rendered Reel and thumbnail in `data/media` is uploaded once to `media/<file name>`.
- At startup, if the local database is missing, ReelPilot downloads it before opening it.
- A Reel is downloaded from the bucket the first time someone opens its `/media/...` link on the fresh instance.
- ReelPilot opens its own `/api/health` URL every 8 minutes. This keeps a free Render service awake during a long render, because the free plan stops a service after 15 minutes without HTTP traffic. With cloud backup on, it pings only while a job is queued or running. With cloud backup off, it pings all the time, so the data on the instance is not lost when the service sleeps. Set `KEEP_AWAKE=off` to stop the pings.
- Note: a free Render instance uses about 744 of the 750 free hours each month when it stays awake all the time. One service fits in the free plan; a second always-on service does not.
- If the server restarts in the middle of a job, the job goes back to the queue one time and starts again by itself. A second restart marks it failed, and you can press Retry.

Limits: the free bucket holds 1 GB, and each file must be at most 45 MB (`CLOUD_MAX_FILE_MB` changes the limit). Uploaded source videos are not copied to the bucket, so after a restart a half-finished upload cannot be retried; upload the file again. YouTube cookies that you set in the environment stay available. The sidebar shows "saved in cloud backup" when this backup is on.

### Other hosts

Run the Docker image on any always-on host (Railway, Fly.io, a VPS, and so on):

```bash
docker build -t reelpilot .
docker run -d --name reelpilot -p 3000:3000 \
  -e APP_SECRET="$(openssl rand -hex 32)" \
  -e DASHBOARD_PASSWORD='choose-a-strong-password-here' \
  -v reelpilot-data:/app/data \
  reelpilot
```

Set `PUBLIC_BASE_URL` to the public HTTPS URL if the host does not provide one. Mount a persistent volume at `/app/data`.

### Temporary link for a local or preview machine

If ReelPilot runs on a machine with no public address, start the link keeper in a second terminal:

```bash
npm run link
```

It opens a free Cloudflare quick tunnel to port `3002` (set `PORT` to change the port) and saves the link in the app. It checks the link every 15 seconds. When the link stops, it opens a new one and saves it by itself. Set `CLOUDFLARED_BIN` if `cloudflared` is not in your PATH.

Quick tunnel links are temporary. They stop when the machine sleeps or restarts. For a link that never changes, use an always-on host as above.

## Easy Instagram connection with Upload-Post (no Meta token)

Upload-Post is a posting service. It runs its own approved Meta app, so you skip Meta app creation, App Review, and token management. You still need an Instagram Business or Creator account.

1. Create an account at [upload-post.com](https://www.upload-post.com/). The Free plan includes 10 uploads per month, which is enough to test. Paid plans for unlimited uploads start at $16/month billed yearly ($24/month billed monthly). Prices checked on 26 December 2026. One Reel counts as one upload.
2. Open **Manage Users** in Upload-Post. Create a profile or use the existing one. Copy its profile name (the `user` value).
3. Connect Instagram to that profile. Sign in with your Instagram account and approve all requested permissions. A Facebook Page is not required.
4. Open **API Keys** and generate a key. Copy it.
5. In ReelPilot, open **Settings → Instagram keys**. Paste the Upload-Post profile name and API key. Press **Save changes**, then **Test saved connection**.
6. Upload-Post fetches the Reel from the app link. ReelPilot sets this URL by itself.

If the test says Instagram is not connected, connect it in Upload-Post Manage Users. If it says the profile is not found, check the profile name. Upload-Post allows 50 Instagram posts per connected account in 24 hours.

## Instagram setup (direct Meta API)

Paste your Meta keys in **Settings → Instagram keys** to use the official "Instagram API with Instagram Login" flow directly:

- API host: `graph.instagram.com`
- API version: `v27.0`
- Permissions: `instagram_business_basic` and `instagram_business_content_publish`
- Token: an Instagram User access token for a Business or Creator account

If your Meta app uses Facebook Login for Business instead, paste the Facebook Page-linked token. ReelPilot tests `graph.instagram.com` first and then `graph.facebook.com`, so you do not need to choose the login type.

Quick Meta steps:

1. Create an app at [developers.facebook.com](https://developers.facebook.com/).
2. Add the Instagram product and the required permissions.
3. Add your Instagram account as an app tester if the app is in development mode.
4. Generate an access token for your Instagram account.
5. Paste the Instagram professional account ID and access token in **Settings → Instagram keys**.
6. Press **Save changes**, then **Test saved connection**.

Only professional accounts can publish through the API. Personal accounts cannot.

Meta's flow is: create a Reel container with a public `video_url`, wait for `status_code=FINISHED`, then call `media_publish`. ReelPilot follows that flow and polls the container.

## YouTube access on cloud servers

`yt-dlp` is installed in the Docker image. Search usually works from cloud servers, but downloads are often bot-gated. Options:

- **YouTube cookies:** export a `cookies.txt` file in Netscape format from a browser signed in to YouTube, then paste its contents in **Settings → Source access**. Cookies are encrypted in the database. Using an account with yt-dlp can get that account limited or blocked, so a secondary account is safer.
- **Cookies as environment variables:** set `YT_COOKIES` (the cookies.txt text, or its base64) or `YT_COOKIES_B64` in the host panel. The app uses these cookies when no cookies are saved in the dashboard. On the free Render plan the database is erased on every restart, so environment variables are the only way to keep cookies. Set `YT_PROXY` for a residential proxy the same way.
- **Residential proxy:** enter an `http://`, `https://`, or `socks5://` proxy URL. A residential address is much less likely to be blocked than a data-center address.

Each run tries up to three YouTube videos. If YouTube blocks all of them, ReelPilot automatically uses the free Archive.org public video library instead. That library needs no keys and allows downloads from cloud servers. The Reel shows the Archive.org page as its source credit. If all sources fail, the run fails with a clear message in the Reel library. The schedule stays on and tries again at the next slot.

## Source rights

YouTube videos belong to their creators. YouTube's terms do not allow downloading videos unless you have permission. ReelPilot requires an explicit rights confirmation before publishing. Use your own videos, videos you have written permission to reuse, or other licensed material. This confirmation is a safeguard, not legal advice.

## Local development

```bash
npm install
cp .env.example .env   # then set APP_SECRET and DASHBOARD_PASSWORD in .env
# yt-dlp is needed for YouTube search and download:
python3 -m pip install --user --break-system-packages "yt-dlp[default]" yt-dlp-ejs
npm start
```

Open `http://localhost:3000`.

Run the pipeline smoke test (synthetic source, no accounts needed):

```bash
npm run smoke
```

The smoke test checks caption parsing, hook selection, a real FFmpeg render, and both publishing flows (direct Instagram API and Upload-Post) with mocked APIs.

## API and security notes

- The dashboard uses a signed, HTTP-only session cookie. Password sign-in is rate-limited.
- Saved Instagram tokens, Upload-Post API keys, YouTube cookies, and proxy credentials are encrypted with AES-256-GCM using `APP_SECRET`. Never change `APP_SECRET` after saving secrets, or they must be entered again.
- `/media/*` and `/fonts/*` are public. `/media/*` must be public for Meta to fetch the video. Filenames are random. Do not upload private material you would not want at an unlisted URL.
- Mutating `/api/*` requests from other origins are rejected.
- `GET /api/health` is public for host health checks.
- Instagram publishing uses the Instagram API version from `IG_API_VERSION` (default `v27.0`).

## Files

- `src/server.js` — web server, auth, API routes, static media
- `src/scheduler.js` — time-zone-aware cron jobs and a watchdog
- `src/worker.js` — one-at-a-time job queue with restart recovery
- `src/pipeline/` — YouTube discovery/download, captions, highlight selection, FFmpeg edit, post captions, Instagram publishing
- `public/` — dashboard HTML, CSS, and JavaScript
- `assets/fonts/` — OFL-licensed Anton, Archivo Black, and Inter fonts used in Reels and the UI
- `Dockerfile`, `render.yaml` — always-on cloud deployment
