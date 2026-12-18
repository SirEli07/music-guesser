# Music Guesser — Handoff

> **Keep this file current.** Any agent that changes the project updates the relevant sections
> and adds a line to the [Changelog](#changelog) in the same commit. Last updated: **v14 (2026-12-18)**.

## 1. What it is

A multiplayer "name that song" game for iPhones, played in Safari or added to the Home Screen
(a PWA). No App Store and no server of our own for the game itself.

- One phone **hosts** (and plays). Others **join** with a 4-letter code or by scanning a QR code.
- Every round, all phones play the same 30-second preview clip **at the same moment**, and each
  player picks from **4 options**: the answer plus 3 wrong songs, preferably by the same artist.
- **Scoring:** correct = 1000 down to 100 points depending on speed; wrong or no answer = 0.
- After everyone answers (or time runs out) the song plays **2 more seconds** (reveal), then the next song starts.
- The host picks the guess time (**5–30 s**) and the number of songs (5/10/15/20).
- **Modes:**
  - **Blend:** answers come from the players' own songs, taking turns between players.
  - **Popular:** current Apple charts (overall plus 8 genre charts).
  - **Random:** random catalog songs (hardest).
- Players add songs ("My songs") by:
  - pasting a **Spotify**, **Apple Music** or **Amazon Music** playlist link;
  - an iOS **Shortcut** that copies their Apple Music most-played songs;
  - **search**.

**Live site:** https://sireli07.github.io/music-guesser/
**Repo:** https://github.com/SirEli07/music-guesser (public; branch `main`; GitHub Pages serves `docs/`)

## 2. The user and how they work

- The owner tests on real iPhones, often two phones (one host, one guest), and reports
  problems in plain words ("stutters", "yellow bar", "says nothing copied").
- They want easy setup: no terminal, no paid services, no logins to music services.
- They have **approved publishing**: commit to `main` and push to update the live site. They expect
  each fix to go live, with a short plain-language report of what changed and what wasn't tested on a phone.
- **Version label rule:** every screen shows a faint `vN` at the bottom (`VERSION` in `docs/app.js`).
  **Bump it with every published change** (see §6) and tell the user the new number. They use it to
  check which build their phones are running ("close the app fully and reopen until it says vN").
- **Keep this handoff.md updated** with every change.

## 3. Architecture

```
iPhone (host)                       iPhone (guest)
┌──────────────────────────┐        ┌──────────────────────┐
│ app.js  UI + audio       │        │ app.js UI + audio    │
│ game.js Game (authority) │◄──────►│ net.js joinSession   │
│ net.js  hostSession      │ WebRTC │                      │
│ music.js Apple lookups   │ (PeerJS│                      │
└──────────┬───────────────┘  data) └──────────────────────┘
           │ fetch
           ├─► itunes.apple.com (search / lookup / RSS charts) — direct, CORS allowed
           ├─► audio-ssl.itunes.apple.com previews (CORS *) — every phone downloads clips itself
           └─► our Cloudflare relay ─► Spotify / Apple Music / Amazon playlist pages
```

- **Fully static site** (`docs/`), plain ES modules with no build step. External libraries come from unpkg:
  - PeerJS 1.5.4 (WebRTC data channels);
  - qrcode-generator 1.4.4.
- **The host phone is the server.** `Game` (game.js) runs only on the host. Guests send actions and
  receive their own view of the state (`viewFor`). The host plays through the same `Game.action` API.
- **Networking:**
  - Room code = PeerJS peer id `music-guesser-v1-XXXX`, using the free public PeerJS cloud for matchmaking.
  - Clock sync: guests ping every 2 s; the offset comes from the lowest-RTT sample of the last 12.
  - Guest watchdog: 6 s of silence → drop the connection and reconnect.
  - The host marks a guest away after 15 s without a ping.
  - Reconnect re-sends the *current* song list (`me.favs()` is a function; this was a past bug).
- **Music data:** Apple's free iTunes Search API, ~20 requests/min per IP.
  - The rate limiter in music.js allows 18 per 60 s, de-duplicates requests and caches results.
  - Background (lobby warm-up) lookups may use only half of that budget, so a game that starts right away still has room.

## 4. Files

| Path | What it does |
|---|---|
| `docs/index.html` | Shell: PWA meta, PeerJS script, `#banner` (reconnecting), `#app`, `#toast`, `#ver` (version label). Loads `app.js?v=N`. |
| `docs/app.js` | All UI screens (home, songs, lobby, round, reveal, final), audio engine, clipboard and paste import, sessions wiring. `VERSION` const at top. |
| `docs/game.js` | `Game` class: players, settings, prep loop (keeps 3 questions ready), Blend decks, warm-up loop, scoring, round flow, per-player views, lobby readiness (`prepOf`). |
| `docs/music.js` | iTunes API with rate limiter and cache, relay fallback, charts (Popular), random, artist pools, favorite resolution, question building (distractors), playlist-link parsing and import (Spotify, Apple, Amazon). |
| `docs/net.js` | `hostSession` / `joinSession` (PeerJS), ping/pong clock sync, watchdog, `routeOf` (wifi / direct / relay detection, shown in the guest lobby). |
| `docs/style.css` | All styles (dark theme). |
| `docs/sw.js` | Service worker: network-first with `cache: 'no-cache'`, offline fallback. Cache name `music-guesser-vN`. |
| `docs/manifest.webmanifest`, `docs/icon-*.png` | PWA install. Icons are made by `tools/make_icons.py`. |
| `docs/Music Guesser.shortcut` | Signed iOS Shortcut (made by `tools/make_shortcut.py`, signed with `shortcuts sign -m anyone`). **See §9: currently deleted in the working tree.** |
| `relay/worker.js`, `relay/wrangler.toml` | Cloudflare Worker relay (see §7). |
| `tools/` | Python helpers to regenerate icons and the shortcut. |
| `README.md` | User-facing setup notes, plus the relay deploy command. |
| `.claude/launch.json` | Local preview: `python3 -m http.server 8080 --directory docs` (config name `site`). |

## 5. Key behaviors and why they exist (hard-won; don't regress)

### Audio (app.js)
- **Web Audio, not `<audio>`.** Each clip is `fetch`ed in full and decoded (`decodeAudioData`), then
  started at an exact time on the audio clock: `src.start(when, offset)`.
  - The old `<audio>` approach seeked to correct drift, which made iPhones **stutter horribly**.
  - The next round's clip is pre-downloaded (`round.next`), and covers are pre-loaded (`round.art`, `round.nextArt`).
- **Unlocking sound on iPhone:** `unlockAudio()` runs on the Host / Join / Start taps. It:
  - creates and resumes the AudioContext;
  - sets `navigator.audioSession.type = 'playback'` (plays with the silent switch on, Safari 17+);
  - loops a silent WAV through `<audio>` (helps older iOS).
- If the context is suspended (after switching apps, a phone call), a **"🔊 Tap for sound"** button appears.
- Reveal stops audio with a short fade at `reveal.endAt`.

### Blend (game.js and music.js)
- **Per-session shuffled decks** (`deckFor`): each player's songs are shuffled per session.
  - Songs played recently go to the bottom (`localStorage mg_recent_favs`, last 400).
  - Played cards leave the deck, so there are no repeats until the deck is empty, including across "Play again".
  - Tested: 29 songs over 3 games with 0 repeats.
- **Turn-taking:** `prepared % fans.length`.
- **Pick preference:** exact favorite song > another song by that artist ("By an artist from X's songs") > the same, but played recently.
- **Per-question budget:** ≤3 new artist lookups and ≤2 targeted song searches.
- **Fallback:** if Blend fails twice, it uses a chart song labelled "From the charts".
- **Artist pool:** one search, `attribute=artistTerm`, limit 200.
  - Filtered to credited artists, and removes instrumental, karaoke, sped-up, slowed and a cappella versions.
  - Serves both the favorite lookup and the wrong answers.
- **Lobby warm-up (`warmLoop`):** every 4 s, looks up the next artist in each player's deck.
  - Uses at most half the request budget.
  - Skips artists whose lookup failed, retrying them after 2 min.
  - Errors can't kill the loop.
- **Readiness bar** (lobby, Blend only):
  - A player is ready when they have 3 exact songs, or 3 artists looked up, or every artist has been tried.
  - A faint line shows "N artists looked up · F failed · Apple busy ×R · N via backup", plus the last error.
- **Lookup fallback:** 20 s timeout per request. Two direct failures in a row → switch to "relay first" (relays in `LOOKUP_RELAYS`).
  - Caveat: Apple refuses search requests from Cloudflare (429), and Jina blocks AT&T home networks.
  - So the backup is weak on the owner's network. Direct lookups from the phone normally work.

### Popular / Random
- Popular uses the legacy RSS feed `itunes.apple.com/{cc}/rss/topsongs/limit=100[/genre=N]/json`. The new RSS feed lacks CORS.
  - Charts: `['', 14, 18, 6, 21, 15, 20, 17, 12]`.
  - The overall chart loads first; the others load in the background.
- Songs from recent games are avoided (`mg_recent`, last 200 track ids) when ≥15 fresh songs remain.

### Playlist import (music.js `importPlaylist`)
- **Paste flow:** "Paste playlist link" button → iOS shows its own **Paste** bubble (unavoidable).
  - The app uses `navigator.clipboard.read()` and checks `text/uri-list`, then `text/plain`, then `text/html`.
  - Reason: iPhone Safari's `readText()` returns `""` for links copied from Spotify, Apple Music or Amazon.
  - If nothing readable comes back, a manual paste box appears.
- **Spotify:**
  - Fetches the embed page `open.spotify.com/embed/playlist/ID`.
  - Reads tracks from `__NEXT_DATA__` (objects with `uri` `spotify:track:`, plus `title` and `subtitle`).
  - **Max 100 tracks per playlist** (a Spotify limit); users paste several playlists.
- **Apple Music:**
  - Reads `serialized-server-data` (objects with `title` and `artistName`).
  - Falls back to ld+json.
- **Amazon Music:**
  - Appends `?ssr=true` so Amazon sends the server-rendered page (normally it builds the page with JavaScript).
  - Parses the row labels `aria-label="Title by Artist, …"`, using the ld+json `MusicPlaylist` track names to split title from artist.
  - Accepts `music.amazon.*/playlists|user-playlists|albums/ID`, `amazon.com/music/player/...` and short `a.co` / `amzn.to` links.
  - Tested on a real 60-track playlist.
- **Relay order for pages:** our Cloudflare relay → Jina → allorigins `/get` → allorigins `/raw` → codetabs.
- Max 1000 songs stored per phone (`localStorage mg_songs`, items `{title, artist, src}`).
  - `src` values: `spotify`, `applelist`, `apple` (shortcut), `amazon`, `search`.

### UI details
- The reconnect banner shows only after 2.5 s of disconnection.
- The toast is fully hidden when idle. A dark empty toast once showed as a "black orb" above the home bar.
- The guest lobby shows "Connection to host: same Wi-Fi / direct / relay, N ms".
- Reveal shows a `.from` pill: "From X’s songs", "By an artist from X’s songs" or "From the charts".

## 6. Releasing (do this for every change)

1. Edit files under `docs/`.
2. Bump the version everywhere. With N = old version and M = new version:
   ```bash
   cd docs && grep -rl "?v=N" . | xargs sed -i '' 's/?v=N/?v=M/g' \
     && sed -i '' 's/music-guesser-vN/music-guesser-vM/' sw.js \
     && sed -i '' 's/^const VERSION = N;/const VERSION = M;/' app.js
   ```
   The `?v=` tags exist because a cached old module mixed with a new one once broke Blend.
3. Test locally (§8).
4. Commit to `main` and push. End commit messages with the co-author line the session asks for.
5. Wait for Pages: `gh api repos/SirEli07/music-guesser/pages/builds/latest --jq '.status + " " + .commit'` should show `built <sha>`.
6. Check the live version: `curl -s 'https://sireli07.github.io/music-guesser/app.js?v=M' | grep -m1 "VERSION ="`.
7. Update this file (Changelog plus any changed sections), then tell the user the new `vM`.

## 7. Cloudflare relay

- `relay/worker.js` is deployed on the owner's free Cloudflare account as **`music-guesser-relay`**
  at `https://music-guesser-relay.music-guesser-relay.workers.dev`. The account's workers.dev subdomain is `music-guesser-relay`.
- It is referenced in `docs/music.js` as `MY_RELAY`.
- Usage: `GET /?url=<encoded https URL>`.
  - Only answers the origins `https://sireli07.github.io`, `http://localhost:8080` and `http://127.0.0.1:8080`.
  - Only fetches allow-listed hosts: Apple, Spotify, Amazon and short-link domains. Anything else gets a 403.
  - Caches iTunes search results for 1 h.
- **Deploy:** `cd relay && npx wrangler deploy` (Node is installed; Wrangler is fetched by npx).
  - Wrangler is logged in on this Mac.
  - If the login expired, run `npx wrangler login`. Known Mac quirk: Wrangler's OAuth callback listens only on `[::1]:8976`,
    while the browser redirect goes to `localhost`/`127.0.0.1`. Bridging 127.0.0.1:8976 → [::1]:8976 with a tiny Python
    socket forwarder made it work.
- Adding a new site to import from? Add its host to `HOSTS` in worker.js and redeploy.
- Free plan: 100k requests/day.

## 8. Testing locally

- Start the preview server (`site` in `.claude/launch.json`) on port 8080.
- **Two players on one machine:** open `http://localhost:8080` (host) and `http://127.0.0.1:8080/#CODE`
  (guest). They are different origins, so each tab has its own `localStorage`, which means a different player id and song list.
- Changing only the `#hash` doesn't reload the page. Use `location.reload()` to pick up new code.
- The browser automation JS tool runs in an **isolated world**. To patch page globals (`fetch`,
  `navigator.clipboard`, `AudioBufferSourceNode.prototype.start`), inject a `<script>` element.
  - `window.mgInfo()` (page world) returns the guest connection info: rtt, route, pings, pongs, quietMs.
- **Useful simulations used before:**
  - make `fetch` to `itunes.apple.com/search` reject (Apple blocking);
  - hang the first fetch (to check timeouts);
  - fake a clipboard with only `text/uri-list`.
- Back up `localStorage.mg_songs` before replacing it with test songs, and restore it afterwards.
- **Not testable here:** real iPhone audio (silent switch, stutter), real two-phone WebRTC over cellular/Wi-Fi,
  and the iOS Paste bubble. The iOS Simulator (Safari) can load `http://127.0.0.1:8080`, but typing into it was unreliable.
  Always tell the user what was and wasn't verified on a phone.

## 9. Open issues / ideas

- **`docs/Music Guesser.shortcut` is deleted in the working tree** (not committed). The app still links to it
  (`SHORTCUT_URL` in app.js), so "Get the shortcut" would 404 if that deletion were pushed. Ask the owner whether it was intentional.
  Either restore it (`git checkout -- "docs/Music Guesser.shortcut"`) or remove the shortcut option from the UI.
  `SHORTCUT_ICLOUD` can hold an iCloud share link for one-tap install.
- **Blend's backup route for blocked Apple searches is weak:**
  - Cloudflare gets 429 from Apple.
  - Jina blocks AT&T (AS7018) networks.
  - Other public relays are flaky.
- Only the 30-second previews from Apple can play. Songs missing from Apple's catalog are replaced by another song from the same artist.
- No automated tests. Verification is manual in two browser tabs.
- WebRTC needs both phones to reach each other directly; there's no TURN server. Cellular-to-Wi-Fi may fail or be slow.
  The guest lobby shows the route.

## Changelog

| Version | Change |
|---|---|
| v1–v3 | Initial game; playlist-link import (Spotify/Apple) through public relays; shortcut download fix; Blend fixes; silent-switch playback; `?v=` cache tags. |
| v4–v5 | Blend uses players' own songs (artist pools); faster prep; more Popular variety; guest watchdog and reconnect fix; dual-deck preload. |
| v6 | Web Audio scheduled playback (no stutter); preloaded covers; first Blend song from lists; hidden idle toast. |
| v7 | Faint version label at the bottom. |
| v8 | Lobby warm-up limited to half the request budget, so Blend starts instantly. |
| v9 | Lobby Blend readiness bar. |
| v10 | Lookup timeouts; skip failing artists; per-player progress and lookup counter. |
| v11 | Relay fallback for blocked Apple lookups; error text shown; warm-up can't die. |
| v12 | Per-session shuffled Blend decks (no repeats across games); no second paste box. |
| v13 | Paste reads copied links via `clipboard.read()` (`text/uri-list`). |
| v14 | Amazon Music playlist import; own Cloudflare relay for playlist pages. |
| (docs) | Added this handoff.md (2026-12-18). |
