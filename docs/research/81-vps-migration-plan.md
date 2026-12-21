# 81 — Paper host move to a VPS (#2206)

**Plan, decision for David (2026-12-21, [#2206](https://github.com/dd-jp/samurai-trading-system/issues/2206), Q12, D1).** Paper has recorded downtime faults: no cycle on nine weekdays, and three lost Saxo sessions, each caused by the Mac running nothing for over an hour. Q12 says move to a cloud VM when that happens. This doc is the move, ready to run once David picks option 1 on #2206. If he picks option 2 (stay on the Mac with a keep-awake fix), this doc is parked and nothing in it runs.

No code change is needed for the move itself. Every job is already a plain Node process run on a schedule. Signals and the Saxo login callback bind loopback by code, and the dashboard does by default (`HOST` overrides it; leave it unset). The stores come back from R2 through Litestream (doc 73). The only new files are the systemd units in `ops/systemd/`, which mirror `ops/launchd/` with three differences:

- the keepalive logs to `data/logs/saxo-keepalive.log`, not `/tmp`; <!-- cite-exempt: untracked — runtime log on the host -->
- the keepalive unit sets `PATH`;
- the units restart after 30 s and allow 120 s to stop, matching the plists' `ThrottleInterval` and `ExitTimeOut`.

One decision does come with the move: signals ingress and auth (§3).

## 1. What David provides

1. **A VPS account and one server.** Daily swing needs no low latency, so any region works. Recommended: a UK region (for example DigitalOcean London or a UK Linode), so Saxo and Alpaca see a UK login IP, as they do from the Mac today. Size: 2 vCPU, 2 GB RAM, 40 GB disk, Ubuntu 24.04 LTS. DuckDB and the bar store are the memory users, and 1 GB is tight. Check current prices; they were about $12–18 a month at last look.
2. **An SSH key** for the server. Password login stays off.
3. **Nothing new from any venue.** The same `.env.local`, Saxo token files, R2 bucket, healthchecks.io check and Telegram bot move as they are.

## 2. What moves

| Mac (launchd) | VPS (systemd) | Schedule |
|---|---|---|
| `com.samurai.v2-paper` | `samurai-v2-paper.service` + `.timer` | Mon–Fri 07:30 Europe/London; `Persistent=true` runs a missed slot at boot, as launchd does on wake |
| `com.samurai.saxo-keepalive` | `samurai-saxo-keepalive.service` + `.timer` | every 10 minutes |
| `com.samurai.v2-signals` | `samurai-v2-signals.service` | always on, restart on exit |
| `com.samurai.v2-telegram` | `samurai-v2-telegram.service` | always on, restart on exit |

Files to copy across:

- `.env.local`;
- the Saxo token directory (mode 0700, files 0600);
- the local bar store under `data/bars`;
- the CFD catalogue `data/saxo-cfd-catalogue.json` and its archive directory. Without the catalogue, every CFD route is refused until a cycle refreshes it. <!-- cite-exempt: untracked — gitignored local data -->

The paper and research stores are not copied. They are restored from R2 (§5 step 4), which also runs the restore drill on real data.

## 3. Signals ingress and auth — David

Doc 66 ruling 7 (2026-09-30): signals have no auth "until the VPS move brings an auth service", and the server binds loopback until then. On the VPS the sender can no longer post to the Mac's loopback. Either:

1. **Keep loopback, tunnel in.** The sender posts through `ssh -L 8789:127.0.0.1:8789 samurai@<vps>` (8789 is `V2_SIGNALS_PORT`'s default; the local port must also be 8789, since the server refuses any other `Host` port), and auth stays deferred. No code change. **Recommended for paper**, since the tunnel is SSH-key authenticated.
2. **Build the auth service first** and open the port behind it. That is a code change, and its own ticket, before cutover.

This is David's call, and it needs an answer on #2206 before the cutover.

## 4. Single-host rule

**Never run the jobs on both hosts at once.** Two hosts would break three things:

- Two keepalives rotate the same Saxo refresh token. The second host's refresh is rejected and its session is lost; whether Saxo also revokes the first host's chain is unverified (doc 74). Either way, getting it back needs a human login.
- Two Telegram pollers get 409 Conflict from Telegram, so phone halt, resume and flatten may not reach Samurai.
- Two paper cycles write to two diverging stores. Each replicates onto the same R2 path, which doc 73 lists as not measured.

The cutover therefore unloads every Mac job before the VPS starts any.

## 5. Cutover runbook

Run this after the US close (21:00 London) and before the next 07:30, so the signals service is not managing open US brackets mid-session.

1. **Server setup.**
   - Create the user with `adduser --disabled-password samurai`, so its home is `/home/samurai`, as the units assume.
   - Add the SSH key, turn off password login, and allow only SSH in `ufw`. No other inbound port is opened.
   - Install git, and Node v26.5.0 (the Mac's pinned version) at `/usr/bin/node`.
   - Install Litestream 0.5.17 to `~/.local/bin/litestream`, checking the sha256 against the release `checksums.txt`. On Linux the binary differs from the Mac's, so doc 73's hash does not apply. Record the new one.
   - Set the server timezone with `timedatectl set-timezone Europe/London`.
2. **Code.** Clone the repo to `/home/samurai/samurai-trading-system`, check out the commit the Mac runs, run `npm ci`, and, as `samurai`, run `mkdir -p data/logs`. systemd does not create the parent directory of an `append:` log, so without it every unit fails before Node starts. systemd opens the log files as root, so they are root-owned; that is fine for appends.
3. **Stop the Mac.**
   - For all four labels, run `launchctl bootout gui/$(id -u)/<label>`, then `launchctl disable gui/$(id -u)/<label>`. A bootout alone is undone at the next login or reboot.
   - Run `npm run v2:backup` once, so R2 holds the final state.
   - Move the Mac's `.env.local` and Saxo token directory aside, for example to `~/samurai-archive/mac-host/`, so a stray launch fails closed instead of running.
4. **Move state.**
   - `scp` `.env.local` and the token directory to the VPS, keeping their modes.
   - `rsync -a` `data/bars/` and the catalogue files to the VPS.
   - Run `grep /Users/ .env.local` on the VPS, and fix any Mac-only path, such as `SAMURAI_RESEARCH_STORE` or `LITESTREAM_BIN`.
   - On the VPS, run `npm run v2:restore`. Expect `restored` for both stores. If either says `no replica to restore`, stop: running anything else would create an empty store and block a later restore.
   - Run `npm run v2:trials -- --anchor <latest #2114 anchor>` and expect `anchor ok`.
5. **Units.**
   - Copy `ops/systemd/*` to `/etc/systemd/system/` and run `systemctl daemon-reload`.
   - Enable the two timers and the two services with `systemctl enable --now`.
   - Check `systemctl list-timers 'samurai-*'` for the next 07:30.
6. **First checks, the same day.**
   - The keepalive log shows a refresh within 10 minutes.
   - `data/logs/v2-telegram.log` shows the poller running, with no `v2_telegram_poll_conflict` (one would mean a second poller is still live). <!-- cite-exempt: untracked — runtime log on the host -->
   - The signals port answers `curl` from the VPS itself and refuses from outside.
7. **The next morning.**
   - The 07:30 cycle completes.
   - The healthchecks.io ping arrives, once David has unpaused the check (paused since 2026-09-27, doc 73).
   - The cycle's Litestream backup is logged.

## 6. Operating differences

- **Saxo human login.** The callback stays on loopback. Run `ssh -L 8080:localhost:8080 samurai@<vps>`. The listener binds the redirect URI's host, `localhost`, which may resolve to `::1` on the VPS, so tunnel to `localhost`, not `127.0.0.1`. Then run `npm run saxo:login` on the VPS, and open the printed URL in the Mac's browser. The redirect URI registered with Saxo, `http://localhost:8080/callback` by default, is unchanged.
- **Dashboard.** Use the same tunnel on the dashboard port. It is never exposed publicly.
- **IP restriction.** The VPS has a static IP, which the Mac on home broadband does not. That makes the doc 76 "IP-restricted where the venue offers it" boxes possible to tick if either venue offers allow-lists.
- **Dead-man's switch.** Unchanged. Once it is unpaused, healthchecks.io alerts when the 07:30 ping is missing, whatever the host.
- **The Mac.** It stays as the restore and fallback host. To roll back: stop the VPS units, run `npm run v2:backup` there, then reverse step 4.

## 7. Kill line

From #2206: **5 weekdays in a row with a completed cycle and no `saxo_session_lost`** on the VPS. If that fails for a reason the host itself causes (not a venue outage), stop and bring it to David.
