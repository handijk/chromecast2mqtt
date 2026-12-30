# Changelog

## 0.2.1

### Fixed

- `player_state` `stop` with nothing playing was answered `ok: false` ("nothing is playing that
  can be controlled" on the idle screen, a TypeError from castv2-client for an app without a media
  session), so whoever sends a stop to be sure got a failure each time. The device is now asked
  what plays: with nothing playing the stop is answered `ok: true` and nothing is sent. It still
  fails when that is not known (not connected, no report yet, an app whose media session cannot
  be joined). A stop for a device that is not connected now says so, instead of "nothing is
  playing that can be controlled".

## 0.2.0

### Added

- Command results: every `set/<device>/<item>` is answered once on `result/<device>/<item>` with
  `{"ok": true, "ts": ...}` or `{"ok": false, "error": "...", "ts": ...}`, not retained. Until now
  a failed command left one warn line in the log and nothing on MQTT.
- A lint rule: a `catch` or `.catch()` takes the error and uses it.

### Fixed

- A device that ended its connection without an error (a reboot, an update) stayed `online` with
  its last volume and title, and every command to it failed, until chromecast2mqtt was restarted:
  castv2-client does not pass that close on. The connection is now seen to end, and comes back.
- A request the device never answers ends after 15 s, and at once when the connection goes. Such
  a command waited for ever.
- `quit` never worked: with a media app it failed inside castv2-client, with any other app it did
  nothing and logged "app closed". It now asks the device to stop the app that runs, with or
  without media, and fails with "no app is running" on the idle screen.
- `online` is set to `false` for every device when chromecast2mqtt stops, and a `true` left on the
  broker by a run that was killed is set right by the next run.
- A device that does not answer the status request after connecting is no longer shown as online
  with an unknown volume and app: the connection is dropped and tried again.
- Said in the log instead of dropped: a media status or a position poll that fails, what mdns
  cannot do (a group it cannot join, a packet it cannot read; once per reason), a device mdns
  announces without an address. An mdns socket that cannot be opened ends the process with that
  reason instead of a stack trace.

## 0.1.0

### Added

- Cast devices found with mdns or pinned with `--devices`, each with a Cast v2 connection that is
  kept open and reconnected.
- Status items per device: `online`, `volume`, `muted`, `app`, `app_id`, `idle`, `player_state`,
  `title`, `artist`, `album`, `content_type`, `content_id`, `duration`, `position`, `image`, and
  the device's `name`, `model`, `address`, `id`.
- Commands: `set/<device>/volume`, `muted`, `player_state` (play, pause, stop), `seek`, `play` (a
  url, or `{url, content_type, title, image, stream_type}`), `quit`.
- Home Assistant discovery: one device per cast device with volume, mute, what plays and the
  transport buttons.
- Docker image (`ghcr.io/handijk/chromecast2mqtt`), systemd installer (`--install`).
