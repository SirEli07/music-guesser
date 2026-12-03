# 🎧 Music Guesser

A multiplayer "name that song" game for phones. One phone hosts and everyone else joins with a 4-letter code or a QR scan.
No laptop, no server, no App Store, no installs.

Every phone plays the same song at the same moment and shows 4 options: the answer plus 3 songs by the same artist
(or the same genre if the artist doesn't have enough songs). A faster correct answer scores more (1000 → 100 points), and a wrong answer scores 0.
Once everyone has answered, the song plays for 2 more seconds and the next one starts.

**Modes:** **Blend** (answers from players' own songs, taking turns between players), **Popular** (current top-100 chart), and **Random** (anything; the hardest).
The host picks the mode, guess time (5–30 s) and number of songs.

## Playing

1. Open the game's web address in Safari. *Optional:* tap **Share → Add to Home Screen** and it opens full-screen like an app.
2. One person taps **Host a game**. Their screen shows a code and a QR code.
3. Everyone else scans the QR code with the Camera app, or opens the address and types the code.
4. The host keeps their screen on and the app open until the game ends; they're running the game.

## Adding your songs (for Blend)

Tap **My songs**:
- **Spotify or Apple Music, free and no sign-in:** on any playlist or album tap **⋯ → Share → Copy link**, then tap *Paste playlist link*.
  Good picks are Spotify's *On Repeat* / *Your Top Songs 2025* or Apple Music's *Replay 2025*. The playlist's public page is read through a
  free relay ([r.jina.ai](https://jina.ai/reader), with backups), because browsers can't read Spotify or Apple pages directly.
- **Apple Music most-played:** an optional iOS Shortcut reads your most-played songs on the phone itself.
- **Anyone:** search for songs or artists and tap ＋.

## How it works

- The whole app is static files in [`docs/`](docs). GitHub Pages hosts it for free over HTTPS.
- **The host's phone runs the game** ([`game.js`](docs/game.js)). Other phones connect directly to it with WebRTC ([`net.js`](docs/net.js)).
  The free [PeerJS](https://peerjs.com) cloud service only introduces the phones to each other using the room code.
  This works on the same Wi-Fi and usually across cellular too.
- **Music:** free 30-second previews from Apple's iTunes Search API ([`music.js`](docs/music.js)), requested by the host's phone.
- **Staying in sync:** each phone measures its clock offset from the host's clock. The host says "song starts at time T" 3.5 s ahead, so every phone
  loads the clip during the countdown and starts it at T.

## Editing

There's no build step: edit the files in `docs/` and push. To preview on a computer, serve the `docs` folder (for example
`python3 -m http.server -d docs 8080`) and open two browser tabs, one on `localhost:8080` and one on `127.0.0.1:8080`, so they act like two different phones.

- `tools/make_icons.py` regenerates the app icons.
- `tools/make_shortcut.py` rebuilds the Apple Music shortcut. Sign it on a Mac with
  `shortcuts sign -m anyone -i build/unsigned.shortcut -o "docs/Music Guesser.shortcut"`.
- One-tap shortcut install: on an iPhone that has the shortcut, open Shortcuts, long-press it → **Share → Copy iCloud Link**, and paste the link into `SHORTCUT_ICLOUD` in `docs/app.js`.
  Until then, the button downloads the signed file instead.

## Playlist relay (`relay/`)

Browsers can't read Spotify / Apple Music / Amazon Music pages directly, so playlist links are
fetched through a small Cloudflare Worker (free plan): `relay/worker.js`, deployed at
`https://music-guesser-relay.music-guesser-relay.workers.dev`. It only answers the game's own site
and only fetches those music sites. Public relays remain as a fallback.

To update it after editing `relay/worker.js`:

```bash
cd relay && npx wrangler deploy
```
