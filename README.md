# Claude Usage — GNOME top-bar applet

Shows your Claude subscription rate-limit utilisation in the GNOME top bar:

- **5-hour limit** — % of the rolling 5-hour window used, with reset countdown
- **Weekly limit** — % of the 7-day window used, with reset date
- per-model weekly rows (Opus / Sonnet) appear automatically when your plan reports them

The panel button shows one number (default: the 5-hour %), colour-coded:
green < 50 %, orange < 80 %, red ≥ 80 %.

![panel](docs/panel.png)

## How it works

It reuses the credentials Claude Code already stores on this machine:

1. Reads the OAuth access token from `~/.claude/.credentials.json`.
2. Calls `GET https://api.anthropic.com/api/oauth/usage` — the same endpoint
   the `/usage` command in Claude Code uses.
3. If the access token is expired, it refreshes it via
   `POST https://platform.claude.com/v1/oauth/token` (the standard Claude Code
   OAuth refresh) and writes the rotated token back to the credentials file.

No tokens are ever logged. Nothing is sent anywhere except Anthropic's own
endpoints. There is no separate API key — it rides on your existing Claude Code
login.

> **Note:** this relies on an undocumented endpoint and the on-disk credential
> format. Both could change in a future Claude Code release; if the panel shows
> `!`, run `claude` once to re-login and check the logs.

## Requirements

- GNOME Shell 45–48 (developed on 46)
- libsoup 3 (`Soup-3.0` typelib — present on any modern GNOME)
- An active Claude Code login (`~/.claude/.credentials.json` must exist)

## Install

```bash
./install.sh
```

Then reload the shell and enable:

- **X11:** `Alt`+`F2` → type `r` → `Enter`, then
  `gnome-extensions enable claude-usage@extensions`
- **Wayland:** log out and back in, then
  `gnome-extensions enable claude-usage@extensions`

Open settings with `gnome-extensions prefs claude-usage@extensions`.

## Settings

| Setting            | Default     | Notes                                            |
|--------------------|-------------|--------------------------------------------------|
| Refresh interval   | 300 s       | 30–3600 s                                        |
| Panel metric       | 5-hour      | 5-hour / weekly / whichever is higher            |
| Show percentage    | on          | toggles the number beside the icon               |

## Troubleshooting

```bash
# follow the shell log
journalctl -f -o cat /usr/bin/gnome-shell | grep -i claude-usage
```

- **`Not logged in`** — `~/.claude/.credentials.json` missing; run `claude`.
- **`Auth expired`** — refresh failed; run `claude` to re-login.
- **`stale`** in the dropdown — a poll failed (network); last value is kept and
  it retries on the next tick.

## Uninstall

```bash
gnome-extensions disable claude-usage@extensions
rm -rf ~/.local/share/gnome-shell/extensions/claude-usage@extensions
```
