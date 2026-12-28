# tryiton-live: Live Webcam Virtual Try-On for the Browser

Browser SDK for **TryItOn live try-on**. The shopper sees themselves wearing a garment in real time through their
webcam.

[![Live virtual try-on: outfits swap on a moving shopper in real time](https://raw.githubusercontent.com/tryiton-now/tryiton-live/main/.github/assets/live-try-on.webp)](https://tryiton.now/virtual-fitting-room)

```bash
npm install tryiton-live
```

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/tryiton-now/tryiton-live/main/.github/assets/live-architecture-dark.png">
  <img width="760" alt="Live try-on architecture. Your server keeps the API key and uses it to prepare garments and start sessions on the TryItOn API. It passes the start response, which holds no API key, to the shopper's browser. In the browser, tryiton-live opens the camera and streams the video over WebRTC to the media network, which returns the try-on video. The browser sends heartbeats, garment switches, failover and end to the TryItOn API with the session secret." src="https://raw.githubusercontent.com/tryiton-now/tryiton-live/main/.github/assets/live-architecture-light.png">
</picture>

Your server keeps the API key. It prepares garments and starts sessions, with an
[official SDK](https://docs.tryiton.now/docs/sdks) or plain HTTP. The browser gets only the start response: the
connection for one stream and a secret for that one session. The video never passes through TryItOn's servers.

## Server

```js
// Once per product, for example at catalog sync:
const { garment } = await post("/live/garments", { garment_image: "https://cdn.example.com/shirt.jpg" });

// When a shopper opens live try-on:
const start = await post("/live/sessions", {
  garment_id: garment.id,
  end_user_id: shopper.id,                    // one stream per shopper; a new start ends the old one
  allowed_origin: "https://shop.example.com", // locks the media token to your site
});
// Return `start` to the browser as is.
```

## Browser

```js
import { attachStream, connectLiveTryOn, openCamera } from "tryiton-live";

// Open the camera first. A session holds a credit from the moment it starts.
const camera = await openCamera();
const start = await fetch("/my-api/live-session", { method: "POST" }).then((r) => r.json());

const live = await connectLiveTryOn(start, {
  camera,
  onStream: (stream) => attachStream(video, stream), // plays it, iOS included
  disclosure: videoContainer,                       // "AI-modified video" label while live
  onSecondsLeft: (s) => (timer.textContent = `${s}s`),
  onEnd: ({ reason, session }) => console.log(reason, session?.creditsCharged),
});

await live.switchGarment(otherGarmentId); // same stream, no reconnect
await live.end();
```

`connectLiveTryOn` resolves when the try-on video arrives. If none arrives within `connectTimeoutMs` (30 s on the
primary stream and 45 s on the backup by default), it rejects with a `TryItOnLiveError` and the session ends.

### Realtime editing

When your server starts the session with a `prompt` instead of a garment, the stream shows the camera changed by
that prompt. Change it on the running stream:

```js
await live.setPrompt("Dye the hair pastel pink.");
await live.setPrompt("Put the cap from <Image1> on the person.", [referenceId]); // reference images
```

Each prompt replaces the last one, at most one every 2 seconds. A refused prompt rejects with `http_error` and
`apiName: "PromptBlocked"`, and the stream keeps its last prompt.
[Realtime Editing Quickstart](https://docs.tryiton.now/docs/guides/realtime-editing-quickstart).

### Unattended screens (auto-restart)

A kiosk or store mirror has nobody to press "start" again. With `autoRestart`, a session that ends with a failure
is followed by a new one. Only your server can start a session, so `getStart` asks it for a new start response:

```js
const stop = new AbortController();

let live = await connectLiveTryOn(start, {
  camera,
  onStream: (stream) => attachStream(video, stream),
  autoRestart: {
    getStart: () => fetch("/my-api/live-session", { method: "POST" }).then((r) => r.json()),
    signal: stop.signal, // stop.abort() ends the session and stops restarting
    onRestarting: ({ attempt, delayMs, reason }) => console.log(reason, attempt, delayMs),
    onRestarted: (next) => (live = next), // a new session: use it from now on
    onGiveUp: () => showOutOfOrder(),
  },
});
```

It restarts after an `error` or `stale` end: the stream broke or never connected, or heartbeats stopped getting
through. It never restarts after your app ends the session, after `time_limit`, `out_of_credits`, `budget` or
`superseded`, or after a camera or garment error. It waits 2 s before the first attempt and doubles the wait up to
`maxDelayMs` (60 s). After `maxAttempts` (5) failures in a row it gives up. A session that streams for 30 s resets
the count. The camera stays open between sessions. A failed first connect still rejects, and a restart follows.
[Kiosk guide](https://docs.tryiton.now/docs/guides/live-tryon-kiosk).

## Good to know

- **Billing.** 1 credit buys 5 seconds by default, counted from the first try-on frame. The SDK sends the billing
  heartbeat for you. A stream that fails to connect gets its credit back, up to 5 a day.
  [Billing rules](https://docs.tryiton.now/docs/concepts/live-tryon-billing). Bigger credit packs cost less per
  credit: see the [volume rates](https://docs.tryiton.now/docs/concepts/credits-and-pricing#volume-rates).
- **Vertical cameras.** On a mirror or kiosk with an upright camera, open the camera yourself and pass it as `camera`:
  `navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 720 }, height: { ideal: 1280 } } })`. `openCamera()`
  asks for a wide picture, which the browser cuts out of an upright one. Phones need nothing special.
- **Connect faster.** The primary stream gives up if no camera video reaches it within about 15 seconds of your server
  starting the session. Open the camera before your server starts the session (as above). Call `preloadLive()` when
  the page loads to download the players early. It creates no session and bills nothing. `connectLiveTryOn` also
  starts the download itself, but by then the clock is running.
- **Backup stream.** If the primary stream fails before the first frame, the SDK moves the same session to the backup
  and connects again. `onFailover` tells you. Your server can also opt in to starting on the backup.
  [Backup stream](https://docs.tryiton.now/docs/api-reference/live-sessions#backup-stream).
- **AI disclosure.** The EU AI Act (Art. 50) requires telling viewers the video is AI-modified. The `disclosure`
  option shows a small label over the video while it plays. `showAiDisclosure()` places it anywhere.
  [AI disclosure](https://docs.tryiton.now/docs/guides/live-tryon-quickstart#show-the-ai-disclosure).
- **iOS Safari.** Play the stream with `attachStream`. The session ends when the page is hidden, so start a new one
  when the shopper comes back. [iOS Safari](https://docs.tryiton.now/docs/guides/live-tryon-quickstart#ios-safari).
- **Bundlers.** Nothing to set up. There are no worker files to copy. Each stream's player loads at run time from
  its own host, so your bundle stays small.
- **Content Security Policy.** Both streams load a player script and open WebRTC connections. Allow the hosts
  listed in the [quickstart](https://docs.tryiton.now/docs/guides/live-tryon-quickstart#content-security-policy).

## Errors

`TryItOnLiveError.code` is one of `camera_denied`, `camera_unavailable`, `garment_required`, `busy`,
`connect_failed`, `heartbeat_failed` or `http_error` (with `status` and the API's `apiName`).

## Demo

```bash
npm install && npm run build:demo
TRYITON_API_KEY=... node examples/basic/server.mjs
```

Then open http://localhost:5173. It needs a camera. For the auto-restart kiosk, open
http://localhost:5173/kiosk.html?garment= followed by a garment image URL.

## Documentation

- [Live try-on quickstart](https://docs.tryiton.now/docs/guides/live-tryon-quickstart)
- [Live API reference](https://docs.tryiton.now/docs/api-reference/live-tryon)
- [Camera and privacy](https://docs.tryiton.now/docs/guides/live-tryon-camera-privacy)
