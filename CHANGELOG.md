# Changelog

All notable changes to `tryiton-live` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.8.1] - 2026-12-28

### Fixed

- Firefox no longer waits out the connect timeout before the session switches to the backup stream. The primary stream's
  engine asked for a microphone while joining, which made Firefox show a permission prompt and stalled the join until
  it was answered. The SDK never uses a microphone, so it no longer asks.
- A vertical camera you open yourself and pass as `camera` keeps its full picture. The primary stream's engine used to cut
  it down to a square, which could cut off the top of the head.

## [0.8.0] - 2026-12-19

### Added

- `preloadLive()` downloads the players before a session needs them. Call it when your page loads. `connectLiveTryOn`
  now also starts the download as soon as it is called, in parallel with the camera and the garment, instead of after
  them.
- A failover tells the server why the stream failed and how far it got, and an end that never streamed sends the same
  steps. Both are optional diagnostics. Nothing in your integration changes.

### Fixed

- The backup stream now works on older browsers and older Android WebViews that lack `AbortSignal.timeout` and
  `AbortSignal.any`. It used to fail at once there, so a session whose primary stream failed had no backup.
- A primary stream that cannot reach its signaling server is tried once more on a fresh connection before the session
  switches to the backup.

## [0.7.0] - 2026-12-16

### Added

- `autoRestart` option for unattended screens. When a session ends with `error` or `stale`, the SDK asks your server
  for a new start response (`getStart`) and connects it. It backs off (`initialDelayMs`, `maxDelayMs`), gives up after
  `maxAttempts` failures in a row, and resets the count after a session that streamed for 30 s. Ends your app chose,
  `time_limit`, `out_of_credits`, `budget`, `superseded` and camera or garment errors never restart.
- `onRestarting`, `onRestarted` (hands you the new session) and `onGiveUp` callbacks, and an AbortSignal (`signal`)
  that ends the current session and stops restarting. The camera stays open between sessions.
- `AutoRestartOptions`, `LiveRestartInfo` and `LiveGiveUpInfo` types.
- Demo: `examples/basic/kiosk.html`, a full-screen kiosk with auto-restart.

Without `autoRestart`, nothing changes.

### Changed

- The streams are named `"primary"` and `"backup"`. `LIVE_PROVIDERS` is now `["primary", "backup"]`: send it as
  `providers` from your server (the SDK sends it on a failover too). With it the start response answers
  `connection.stream` (what the device joins) and `connection.failover`. `session.provider` and `onFailover` report
  `"primary"` or `"backup"`. The `model` in `connection` is now an id such as `"stream-primary"`.
- `primarySdkUrl` and `backupSdkUrl` replace `viduSdkUrl` and `ikawnSdkUrl`, which still work.

### Deprecated

- The older response shape (`connection.vidu`, `connection.ikawn`, `connection.backup`, and the older codes in
  `provider`). The SDK still reads it, so a server that sends no `providers` or the older codes keeps working. Upgrade
  your server SDK's `providers` to `["primary", "backup"]` when you move to this version.

## [0.6.1] - 2026-12-16

### Changed

- README: live try-on on the API now buys 5 seconds per credit by default. No code changes.

## [0.6.0] - 2026-12-16

### Added

- Realtime editing. A start response with an `edit` input (a session started with a `prompt`) connects like a
  try-on session. `live.setPrompt(prompt, images?)` changes the edit on the running stream and resolves with the new
  `EditInput`.
- Edit sessions fail over to the backup stream like try-on sessions, and a prompt changed during the failover is
  kept.
- `EditInput` and `StreamInput` types. `LiveStartResponse.edit` and `LiveSessionSummary.kind` are optional.

## [0.5.1] - 2026-12-16

### Fixed

- `LiveConnection.backup` also accepts `"vidu"`, so a start response typed by the `tryiton` server SDK passes to
  `connectLiveTryOn` without a TypeScript error.

## [0.5.0] - 2026-12-05

New backup stream. 0.4 keeps working, but only 0.5 gets the new backup.

### Changed

- The primary stream is now `"vidu"`, and the backup is a new stream, `"ikawn"`. A session that fails before its first
  frame moves to the other stream on its own, in either direction (same session, `POST /live/sessions/:id/failover`
  with the streams this SDK plays). `onFailover` reports `from` and `to`.
- `connectTimeoutMs` defaults to 30 s on the primary stream and 45 s on the backup (it was 20 s).
- `connection.token` is always `null`.

### Added

- `LIVE_PROVIDERS`: the streams this version plays, in order. Send it as `providers` on your server's
  `POST /api/v1/live/sessions`.
- `IkawnConnection` type and `connection.ikawn`. The `ikawnSdkUrl` option sets where the backup stream's player loads
  from (default: its host's stable build, loaded at run time).

### Removed

- The old primary stream and its dependency. The package has no runtime dependencies now.
- `scripts/copy-media-worker.mjs`. No bundler needs a worker file any more, so drop the build step that ran it.

## [0.4.2] - 2026-12-04

### Changed

- No code changes. Shorter README with the live try-on diagram and links to the docs, a descriptive title, and richer npm description and keywords.

## [0.4.1] - 2026-12-04

### Changed

- README: live try-on loop. No code changes.

## [0.4.0] - 2026-12-03

Backup stream.

### Added

- Plays the backup stream (`"vidu"`), TryItOn's fallback when the primary stream fails. A session whose start
  response has `connection.backup: "vidu"` (the default) switches to the backup on its own when the primary stream
  fails before the first frame (same session, `POST /live/sessions/:id/failover`). With
  both streams in `providers` on your server's `POST /api/v1/live/sessions`, a start response can also point at
  the backup while the primary stream is down.
- `onFailover` option, `live.provider`, and the `viduSdkUrl` option (where the backup stream's RTC engine loads from; default
  `/vendor/aliyun-rtc-sdk-7.1.9.js` on the `apiBaseUrl` origin).
- `LiveConnection` and `ViduConnection` types. `connection.token` is `null` on the backup stream.

## [0.3.0] - 2026-11-27

iOS Safari fixes.

### Added

- `attachStream(video, stream)`: plays the try-on stream in your `<video>` and keeps it playing. It sets `muted` and
  `playsinline`, calls `play()` itself (iOS ignores `autoplay` in Low Power Mode) and resumes playback when the page
  is shown again (iOS pauses media in the background). Returns a function that stops watching the page.
- `endWhenHidden` option (default `true`).

### Changed

- The session now ends with reason `hidden` when the page is hidden (another tab, another app, a locked phone). A
  hidden page can't show the video and iOS pauses the camera, so the stream would only run, and bill, unseen.
  `pagehide` alone misses an app switch on iOS. Pass `endWhenHidden: false` to keep the old behavior.
- A `camera` whose video track already ended (iOS stops the camera while the page is hidden) is no longer used: the
  session opens a fresh camera instead, so you don't stream black frames. The session owns and stops that camera.

## [0.2.0] - 2026-11-27

### Added

- AI disclosure for the try-on video (EU AI Act Art. 50): `connectLiveTryOn(start, { disclosure: container })` shows
  an "AI-modified video" label over your video container while edited video is live and removes it when the session
  ends. `showAiDisclosure(container, { label, position, inset })` does the same for your own UI, and returns a
  function that removes it.

## [0.1.0] - 2026-11-26

First release: the browser side of TryItOn live (real-time webcam) try-on.

### Added

- `connectLiveTryOn(start, options)` streams a session your server started with `POST /api/v1/live/sessions`. It
  resolves at the first try-on frame and rejects with `TryItOnLiveError` otherwise.
- `openCamera()`, so you can get camera permission before your server starts a billed session.
- `LiveTryOnSession`: `switchGarment(id)` swaps garments on the running stream without reconnecting, and `end()` is
  idempotent.
- Billing heartbeats that start at the first try-on frame (the first decoded frame, not just a video track) and run
  on a fixed cadence. Each names the tick it settles (`seq`), so a retried heartbeat is never charged twice. Two
  failed heartbeats end the stream, so it never runs unbilled. Closing the page sends a keepalive end request.
- `connectTimeoutMs` (default 20 s): a stream that never produces video fails and ends the session. Only the credit
  held at start is charged.
- `debug: true` logs connection states, provider diagnostics and transport stats.
- `scripts/copy-media-worker.mjs` for bundlers that don't emit `new URL(…, import.meta.url)` workers, such as
  esbuild.
- A runnable demo in `examples/basic`.
