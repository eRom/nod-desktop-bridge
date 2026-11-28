![nod-desktop-bridge](media/cover.webp)

# nod-desktop-bridge

Lets a self-hosted [Nod](https://github.com/n8n-io/nod) server use the apps of a Mac (clicks, typing, screenshots) through Nod's own Computer use, with Nod's own safety rules and a second layer of refusals on the Mac.

Nod's documentation says that a source install and a self-hosted server do not offer [Computer use](https://nod.n8n.io/docs/connect/computer-use/). This project fills that gap: a small service on your Mac, reached over your Tailscale network, drives the Mac for the server.

This is a community project. It is not affiliated with, endorsed by or supported by n8n GmbH. There is no guaranteed support. It is tested with Nod `nod-v0.10.3` only; other versions may need the patch adapted (see [Adapting the patch to a new Nod version](#adapting-the-patch-to-a-new-nod-version)).

## How it works

```text
Nod server (Docker)              your tailnet                 your Mac
-----------------------          ---------------------        ---------------------------------------------
server with the patch    ---->   HTTPS + bearer token  ---->   tailscale serve :8456
(server/desktop-bridge.patch)    tcp:8456 only                    -> bridge service on 127.0.0.1:7912
                                                                      -> refusal filter (guard)
                                                                      -> Nod's computer-helper.mjs
                                                                      -> agent-desktop -> macOS accessibility
```

- The patch adds a provider to the Nod server. Instead of driving a local desktop, the server sends each Computer use step to the bridge URL, with a token.
- The bridge is a signed macOS app (`NodDesktopBridge.app`) started by launchd. It listens on `127.0.0.1:7912` and is published on the tailnet by `tailscale serve` on port 8456. A second listener on `127.0.0.1:7913` is used for the helper self-test during alignment. It is never published.
- The helper is Nod's own `computer-helper.mjs`, read from the official Nod repository at the exact tag or commit your server runs. `agent-desktop` is installed at the version Nod pins for that reference. The server and the Mac must run the same helper: the bridge answers `409 VERSION_MISMATCH` to a server that expects another one, and the server shows that as a `STOPPED` message.

## Requirements

On the Mac:

- macOS 15 or later (the installer uses the `trash` command, which ships with macOS 15 and later), with an administrator account at the keyboard for the first installation (a dialog asks for your password to trust the signing certificate, and you grant two permissions by clicking).
- An Apple silicon Mac (arm64). The `agent-desktop` binaries the installer downloads are arm64 only: `install.ts` stops with exit 2 and `UNSUPPORTED_ARCH` on any other architecture, before any step of the full installation (`--bridge-only` does not check the architecture).
- [bun](https://bun.sh) 1.4.
- The Xcode command line tools (`xcode-select --install`; `swiftc` builds a small clipboard helper).
- [Tailscale](https://tailscale.com) connected, with MagicDNS and HTTPS certificates enabled for the tailnet, and the `tailscale` command line tool on the PATH.

On the server:

- A Nod server installed [from source](https://nod.n8n.io/docs/deploy/self-host/) (a git checkout, with its Docker Compose stack). The examples call the checkout `<nod-source-dir>` and its stack folder `<nod-source-dir>/deployment/self-host`.
- `sh`, `git`, `sed`, `awk`, `sha256sum` or `shasum`, and Docker. Nothing else: the server script needs no runtime.
- Tailscale on the server host, joined to the same tailnet as the Mac and tagged `tag:nod-server`. The tag must be declared in `tagOwners` in the tailnet policy, and the host joins with `tailscale up --advertise-tags=tag:nod-server`. The Mac's MagicDNS name (`my-mac.example.ts.net` in the examples) must resolve inside the server container: `check` looks it up there.
- A copy of this repository (a clone is enough) to get `server/nod-desktop-bridge.sh` and `server/desktop-bridge.patch`.

On the network:

- The server must reach the Mac on `tcp:8456`, and nothing else. Example grant for a Tailscale policy file, where the server carries the tag `tag:nod-server`. It only restricts something if the default allow-all rule of the policy (the grant from `*` to `*`) has been removed, because grants add up: with that rule in place, every device of the tailnet reaches the Mac on every port.

```jsonc
"tagOwners": { "tag:nod-server": ["autogroup:admin"] },
"hosts": { "my-mac": "<tailnet IP of the Mac>" },
"grants": [
  { "src": ["tag:nod-server"], "dst": ["my-mac"], "ip": ["tcp:8456"] }
]
```

- Nod's workspace container, where the model's shell runs, must not be able to reach the bridge. `check` tests this (see [Security](#security)). Nod's stock workspace network already rejects `100.64.0.0/10` (Tailscale addresses) and the private ranges (`src/providers/docker/workspace-network.sh` in Nod), so an unmodified stack passes. The check matters if you changed that network.

## Installation

### 1. On the Mac

Find the reference your server runs: a release tag such as `nod-v0.10.3` (recommended, only tags are tested) or a full 40-character commit sha. In the Nod checkout on the server, `git describe --tags --exact-match --match 'nod-v[0-9]*' HEAD` or `git rev-parse HEAD` gives it. The `--match` matters: the Nod repository also has `desktop-v*` and `runtime-*` tags, sometimes on the same commit, and the installer rejects them.

```sh
git clone https://github.com/eRom/nod-desktop-bridge.git
cd nod-desktop-bridge
bun scripts/install.ts nod-v0.10.3 --dry-run   # prints the plan, runs nothing
bun scripts/install.ts nod-v0.10.3
```

The command can be run again, so a run that stopped (for example because Tailscale was not connected) is resumed by running the same command. Each step checks what is already in place and only changes what differs, with one exception: the bundle. Its code signature carries a signing time, so every run rebuilds the bundle, reinstalls it and restarts the service. The permissions are kept, because the same certificate signs it. In order, it:

1. creates and trusts the local signing certificate `nod-desktop-bridge-cert`;
2. creates the token in the macOS keychain (service `nod-desktop-bridge`, account `token`). It is never printed;
3. builds and signs `~/Applications/NodDesktopBridge.app`;
4. creates the data folders (mode 0700) in `~/Library/Application Support/nod-desktop-bridge` and `~/Library/Logs/nod-desktop-bridge`;
5. installs `agent-desktop` at the version Nod pins for your reference;
6. loads the LaunchAgent `io.github.erom.nod-desktop-bridge` (only that label is touched);
7. aligns the helper on your reference (read from GitHub, self-tested, then activated);
8. publishes the bridge with `tailscale serve --bg --https=8456 http://127.0.0.1:7912`.

It ends by printing the bridge URL (for example `https://my-mac.example.ts.net:8456`) and the steps left.

`bun scripts/install.ts --bridge-only` redeploys the Mac service alone (certificate, token, bundle, folders, LaunchAgent, health). It does not align the helper and does not touch `tailscale serve`.

### 2. On the server

On the Mac, copy the token to the clipboard without displaying it:

```sh
bun scripts/token.ts --copy
```

In the `.env` of the Nod stack (`<nod-source-dir>/deployment/self-host/.env`), add these two lines, pasting the token, then copy something else to clear the clipboard:

```dotenv
NOD_DESKTOP_BRIDGE_URL=https://my-mac.example.ts.net:8456
NOD_DESKTOP_BRIDGE_TOKEN=<paste the token here>
```

Then, on the server, from a clone of this repository, put the patch on the Nod checkout and rebuild the server the official way (add `--profile https` to the Compose commands if you use that profile). Use an absolute path for `<nod-source-dir>`:

```sh
sh server/nod-desktop-bridge.sh apply <nod-source-dir>
cd <nod-source-dir>/deployment/self-host
docker compose up -d --build --wait
```

`apply` refuses a checkout that has changes it does not explain (exit 2). It writes a version lock, `src/providers/remote-desktop.lock.json`, with the Nod reference and the sha256 of the helper in the checkout. Running it again on an already patched checkout changes nothing.

### 3. Permissions and check

Open Nod, go to **Settings > Computer use**, turn it on, and allow **Accessibility** and **Screen Recording** for the Mac with the **Allow** buttons. This is the reliable way: the bridge itself requests each permission, so macOS registers the right identity. Do not rely on the + button of System Settings: it can fail to register a bundle whose identifier changed. If System Settings already lists an older `NodDesktopBridge` entry, remove it with the - button first, then use **Allow** in Nod. Permissions belong to the app bundle and survive updates as long as the same certificate signs it.

Then, on the server:

```sh
sh server/nod-desktop-bridge.sh check <nod-source-dir>
```

`check` runs a smoke test inside the server container (Computer use enabled, platform darwin, Accessibility granted, the `apps` request answered through the bridge), then proves that the workspace container cannot reach the bridge. If the stack lives elsewhere, add `--stack <dir>`. It needs the `.env` and Docker, never the token itself.

To see the state of the service from the Mac at any time:

```sh
bun scripts/status.ts
```

It prints the body of `GET /v1/health` on one line (`ok`, `helperSha256`, `nodRef`, `agentDesktopVersion`, `paused`, `permissions`) and exits 0 when the service is healthy. The token is read from the keychain and never printed.

## Updating

Update this repository on both machines first (`git pull` on the Mac and on the server). The server reads `server/desktop-bridge.patch` from its own clone: a stale one makes `apply` fail with `PATCH_DRIFT`. On the Mac, if the pull changed the bridge, run `bun scripts/install.ts --bridge-only` before step 1: the running service is still the old build, and `align.ts --check` tests the new helper against it, so it would keep failing with `HELPER_DRIFT`.

Then follow Nod's own [update procedure for a source installation](https://nod.n8n.io/docs/deploy/server-operations/#update-a-source-installation), with the bridge steps around it. Everything that can fail comes before the rebuild, which is the step that migrates Nod's database.

1. Mac: check that the new helper runs on the bridge, and that the patch still applies to the new tag. Nothing is activated, the server has not moved.

   ```sh
   bun scripts/align.ts <nod-tag> --check
   bun scripts/upstream.ts checkout <nod-tag>
   ```

   The second command needs git and bun only. It clones the tag into `.upstream/nod` (the clone stays there) and applies the patch of this repository to it. If the patch no longer applies it stops with an error: do not go on, adapt the patch first (see [Adapting the patch to a new Nod version](#adapting-the-patch-to-a-new-nod-version)). Otherwise the patch applies to the new tag, and `apply` on the server should not fail with `PATCH_DRIFT` after the server was stopped. It still can if the server checkout has local changes, so check `git status` in the Nod checkout on the server before step 2.

2. Server: official backup, take the patch off, update, put the patch back, rebuild.

   ```sh
   cd <nod-source-dir>/deployment/self-host
   sh backup.sh /absolute/path/to/nod-backup-<date>
   sh <path-to-this-repo>/server/nod-desktop-bridge.sh revert <nod-source-dir>
   docker compose stop   # add --profile https here and on the last line when HTTPS is enabled
   cd <nod-source-dir>
   git fetch origin --tags
   git checkout <nod-tag>
   sh <path-to-this-repo>/server/nod-desktop-bridge.sh apply <nod-source-dir>
   cd deployment/self-host
   docker compose up -d --build --wait
   ```

   If `apply` still exits 3 (`PATCH_DRIFT`), the server is stopped and the checkout is on the new tag without the patch. Either go back to the version that worked (the tag your server ran before), with the patch of this repository if it still applies to it:

   ```sh
   cd <nod-source-dir>
   git checkout <previous-nod-tag>
   sh <path-to-this-repo>/server/nod-desktop-bridge.sh apply <nod-source-dir>
   cd deployment/self-host
   docker compose up -d --build --wait
   ```

   or run the new tag without the bridge, by skipping `apply` and running only the last `docker compose up -d --build --wait`. In both cases Computer use stays unavailable on the new tag until the patch is adapted and `apply` succeeds.

3. Mac: align the helper on the new tag and restart the service.

   ```sh
   bun scripts/align.ts <nod-tag>
   ```

4. Server: verify.

   ```sh
   sh <path-to-this-repo>/server/nod-desktop-bridge.sh check <nod-source-dir>
   ```

Between steps 2 and 3 the server and the Mac run different helpers, so every Computer use step is refused cleanly with `STOPPED: The Mac bridge runs another computer use version, so this step did not run.` This is intended. It ends at step 3.

Exit codes:

- `align.ts`: 0 ok, 2 preflight (bad reference or service unreachable), 4 `HELPER_DRIFT`, 6 `SWAP_FAILED`, 64 usage.
- `server/nod-desktop-bridge.sh`: 0 ok, 2 `PREFLIGHT`, 3 `PATCH_DRIFT`, 7 `SMOKE_FAILED` (also used for `SANDBOX_REACHES_BRIDGE`), 64 usage.
- `install.ts`: 0 ok, 2 invalid reference or unsupported architecture (`UNSUPPORTED_ARCH`), the exit code of the alignment when it fails (2, 4 or 6), 64 usage, and 1 on any other failure (Tailscale included).
- `token.ts`: 0 ok, 1 failure (no token, clipboard), 64 usage. `status.ts`: 0 healthy, 1 otherwise.
- `upstream.ts`: 2 on a usage error, 1 when a git step fails, and for `test` the exit code of node.

## Rotating the token

Do this if the token may have leaked, or to change it for any reason. On the Mac:

```sh
security delete-generic-password -s nod-desktop-bridge -a token
bun scripts/install.ts --bridge-only
bun scripts/token.ts --copy
```

The second command creates a new token (the keychain no longer has one) and restarts the service on it: the service reads the token only when it starts. If it ends with `BRIDGE_UNHEALTHY`, the service still runs with the old token: restart it with `launchctl kickstart -k gui/$(id -u)/io.github.erom.nod-desktop-bridge` and check with `bun scripts/status.ts`. The third command puts the new token on the clipboard.

Then, on the server, replace the value of `NOD_DESKTOP_BRIDGE_TOKEN` in `<nod-source-dir>/deployment/self-host/.env` with the pasted token (copy something else afterwards to clear the clipboard) and recreate the server container so that it reads the new value:

```sh
cd <nod-source-dir>/deployment/self-host
docker compose up -d --force-recreate server
```

Until then the server is refused with `STOPPED: ... refused the server's token`. Run `sh server/nod-desktop-bridge.sh check <nod-source-dir>` to confirm.

## Stopping

From the gentlest to the hardest:

1. In Nod, turn off **Settings > Computer use**. The step in progress is cancelled and the next ones are refused.
2. Press Stop on the thread, in any Nod client.
3. Stop the service on the Mac:

   ```sh
   launchctl bootout gui/$(id -u)/io.github.erom.nod-desktop-bridge
   ```

   Bring it back with `bun scripts/install.ts --bridge-only`. The service is not loaded after `bootout`, so `launchctl kickstart` does nothing until then. To only restart a running service, use `launchctl kickstart -k gui/$(id -u)/io.github.erom.nod-desktop-bridge`.

There is no keyboard shortcut on the Mac to stop it.

## Local rules

Nod can be told "never use X" (see [Keep Nod out of an app](https://nod.n8n.io/docs/connect/computer-use/#keep-nod-out-of-an-app)). That list lives on the server. The Mac has its own, kept outside this repository, for apps the bridge must never drive whatever the server says:

```text
/Library/Application Support/nod-desktop-bridge/blocked-apps.txt
```

The file must belong to root. This is deliberate: the bridge does not trust a file that its own user could rewrite, or that a stolen token could rewrite by driving an app with a Save panel. Create and edit it with sudo, never through the bridge.

- **Format**: one identifier per line, preferably the bundle id (`com.example.personal`, given by `osascript -e 'id of app "App Name"'`), otherwise the app name (`Personal App`). Blank lines and lines starting with `#` are ignored, and spaces around a line are removed. Case and Unicode normalization do not matter. A name ending in `.app` also matches the app without the extension. A line cannot contain `/` and a name is at most 200 characters. A comment at the end of a line makes the line invalid (see below): put comments on their own line.
- **Effect**: any operation aimed at that app (including `open` and `locate`, or an action on a reference taken from it) is refused with `POLICY_DENIED: <id> is on this Mac's local blocklist.`.
- **Live**: the file is read again at most once per second. A change applies without restarting the service.
- **Trust check, at every read**: every part of the path, from `/Library` down to the file, must belong to root, must not be a symbolic link, and must not be writable by the group or others. The file must be a regular file and the other parts directories. A file created with `sudo` and default permissions (`root:wheel`, 644) passes.
- **Missing file or folder**: no personal rule, the service works normally.
- **Unreadable file, invalid line (neither a bundle id nor an app name), or failed trust check**: the service fails closed. Every targeted operation is refused with `POLICY_DENIED: The Mac bridge could not read its local blocklist (<path>).`. `apps`, `permissions`, `request` and `cancel` stay available.

Example:

```text
# Personal apps of this Mac
com.example.personal
# An app name is compared with the name of the running app and the name of its .app file.
# A closed app whose displayed name differs from its .app file (localized name) is only
# recognized by its bundle id: prefer the bundle id.
Personal App
```

To add an app:

```sh
sudo mkdir -p '/Library/Application Support/nod-desktop-bridge'
sudo nano '/Library/Application Support/nod-desktop-bridge/blocked-apps.txt'
```

## Security

What stays with the Nod server: Nod's own policy for Computer use (its approvals, the apps it never uses, the "keep out" list). The bridge does not replace it.

What the bridge refuses on its own, before anything reaches the helper:

- the blocks Nod itself applies, copied from `nod-v0.10.3` into `bridge/src/guard-rules.ts`: terminals, apps that run scripts or commands, system settings and security tools (System Settings, Keychain Access, Activity Monitor, Disk Utility), the system shell and search, the file manager, password managers, crypto wallets, system keyboard shortcuts and system menu items. Nod itself. Browsers and code editors are view-only: they can be looked at, not acted on;
- additions of this project: Spotlight, AI agent apps that can run shell commands, virtual machine and container managers, remote desktop and remote shell clients, and Phi Browser (`com.phibrowser.*`) as view-only;
- anything it cannot identify: an unknown operation, an app that is not running (for `open` and `locate`: a bundle id that is not installed, any installed app is accepted), a reference that was not seen in a snapshot or that belongs to another app, an action without its checked control;
- every app on the [local blocklist](#local-rules).

Consequences:

- A stolen token does not give a shell through the apps the bridge knows about: it refuses the known terminals, script runners, AI agent apps, virtual machines and remote clients. The lists are lists of known apps. An app that can run commands but is not on them is not blocked (Nod's own [Computer use limits](https://nod.n8n.io/docs/connect/computer-use/#limits) say the same): add it to the [local blocklist](#local-rules). The token is also not harmless: the allowed apps can still be driven with it. Treat it like a password.
- The token is stored in the macOS keychain. It is never printed, never put on a command line and never written to a log. `bun scripts/token.ts --copy` goes through the clipboard so that it never appears on the screen.
- The bridge is reachable on your tailnet only (`tailscale serve`, not Funnel), over HTTPS, with a bearer token compared in constant time.
- The sandbox must not reach the bridge. The model's shell runs in Nod's workspace container. If that container could call the bridge, the model could skip Nod's policy and rely on the bridge's filter alone. `check` tries to connect to the bridge from the workspace container and fails with `SANDBOX_REACHES_BRIDGE` if it can. Nod's stock workspace network already blocks Tailscale and private ranges, so the default stack passes. If you changed it, closing the path depends on your server (firewall, Docker network, Tailscale rules).
- The request log, `~/Library/Logs/nod-desktop-bridge/requests.jsonl`, holds one line per request: time, operation, bundle, outcome, duration. It never holds the typed text or the content of a window.
- If the helper cannot be loaded, the service starts paused and answers `503 PAUSED` instead of running without it.

## FileVault and restarts

With FileVault on and no automatic login, nothing runs in the graphical session after a restart until you log in, and the Accessibility API needs a session. The LaunchAgent starts by itself once you log in, with its permissions. Until then, Computer use requests fail.

## Troubleshooting

Start with `bun scripts/status.ts` on the Mac. It tells you whether the service answers, which helper it runs, whether it is paused and which permissions are granted.

| Code or symptom | Meaning | What to do |
|---|---|---|
| `PATCH_DRIFT` (exit 3, from `apply`) | The patch does not apply to this Nod reference. On a first installation the checkout is left as it was. During an update the server is already stopped and the checkout is on the new tag without the patch. | Before an update, `bun scripts/upstream.ts checkout <nod-tag>` on the Mac tells you in advance. After the failure, go back to the previous tag (`git checkout <previous-nod-tag>`, `apply`, `docker compose up -d --build --wait`) or run the new tag without the bridge (skip `apply`), then [adapt the patch](#adapting-the-patch-to-a-new-nod-version). |
| `HELPER_DRIFT` (exit 4, from `align.ts`) | The helper of this Nod reference needs something the bridge does not provide, or could not be staged and self-tested. The active helper is untouched. | Read the lines above the code. Update this repository (`git pull`), run `bun scripts/install.ts --bridge-only` so the running service is the new build, and run the check again. If it still fails, the bridge has no support for that Nod version yet: wait for one or adapt `bridge/src/helper-contract.ts`. |
| `SWAP_FAILED` (exit 6, from `align.ts`) | Activating the new helper or restarting the service failed on the Mac. | Fix the Mac side as the message says, then run `align.ts` again. Until then the service may be paused. |
| `SMOKE_FAILED` (exit 7, from `check`) | The smoke test failed. The reason follows the code. | Computer use not enabled: turn it on in Nod. Accessibility not granted: see the permission line below. Missing URL or token: fix the `.env` and rebuild. Bridge call failed: see `BRIDGE_UNREACHABLE`. |
| `SMOKE_FAILED` with `could not test the sandbox: ... does not resolve in the server container` | The server container cannot resolve the Mac's name from `NOD_DESKTOP_BRIDGE_URL`. | Make the MagicDNS name resolve from the server host and its containers (Tailscale running on the server host, same tailnet, the right name in the `.env`), then run `check` again. |
| `SMOKE_FAILED` with `apps through the bridge failed` or `STOPPED: ... unreachable` | The server cannot reach the bridge. | Check that the server host is on the tailnet with the `tag:nod-server` tag, the grant on `tcp:8456`, the name in `NOD_DESKTOP_BRIDGE_URL`, then `BRIDGE_UNREACHABLE` below. |
| `SMOKE_FAILED` with `printed no result` | The smoke test crashed before printing its line (the container is not running or not rebuilt with the patch). | Read the lines printed after it, run `docker compose ps` and `docker compose up -d --build --wait` in the stack folder, then run `check` again. |
| `align.ts` exit 2 | Bad reference (not `nod-vX.Y.Z` or a full 40-character sha), or the bridge service does not answer. | Fix the reference, or install and start the bridge (`bun scripts/install.ts --bridge-only`), then run again. |
| `STOPPED: ... the Mac bridge is paused` | No helper is loaded on the Mac (`status.ts` shows `paused: true`). | Run `bun scripts/align.ts <the reference your server runs>`. |
| `STOPPED: ... version lock is missing` | The server has no `src/providers/remote-desktop.lock.json`. | Run `apply` on the Nod checkout, then rebuild. |
| `SANDBOX_REACHES_BRIDGE` (exit 7, from `check`) | The workspace container reached the bridge. | Close that network path, then run `check` again. Do not use Computer use before. |
| `VERSION_MISMATCH` (HTTP 409 from the bridge, shown by the server as `STOPPED: ... another computer use version`) | The helper the bridge runs is not the one the server expects. No action reaches the Mac. | Compare `helperSha256` from `bun scripts/status.ts` with the one in `<nod-source-dir>/src/providers/remote-desktop.lock.json`, then run `bun scripts/align.ts <the reference your server runs>`. |
| `BRIDGE_UNREACHABLE` | `status.ts`: the service does not answer on its local port. Server side: `STOPPED: ... unreachable`. | On the Mac, check `launchctl print gui/$(id -u)/io.github.erom.nod-desktop-bridge` and `~/Library/Logs/nod-desktop-bridge/service.err.log`, then `bun scripts/install.ts --bridge-only`. If the service is healthy, check the grant on tcp:8456, `tailscale serve status` on the Mac, and `NOD_DESKTOP_BRIDGE_URL` in the server `.env`. `STOPPED: ... refused the server's token` means the `.env` token differs from the keychain token. |
| `OWNER_ACTIVE` | You were using the Mac and Nod's helper gave up rather than take the focus. | Normal. Try again when you pause. |
| `TAILSCALE_MISSING` | The `tailscale` command line tool is not on the PATH. | Install it or put it on the PATH, then run `install.ts` again. |
| `TAILSCALE_NOT_CONNECTED` | Tailscale is not running or has no DNS name for this Mac. | `tailscale up`, enable MagicDNS, then run `install.ts` again. |
| `TAILSCALE_HTTPS_DISABLED` | The tailnet has no HTTPS certificate domain. | Enable HTTPS certificates in the Tailscale admin console, then run `install.ts` again. |
| `SERVE_PORT_TAKEN` | Port 8456 already serves something else on this Mac. | Look at `tailscale serve status` and free the port. |
| Permission lost (`accessibility` or `screen` shows `denied`, smoke test fails) | macOS dropped a permission. | Use the **Allow** buttons in Nod's **Settings > Computer use** so that the bridge requests the permission itself (the + button of System Settings can fail to register a bundle whose identifier changed). If System Settings shows an older `NodDesktopBridge` entry, remove it with the - button first, then use **Allow** in Nod. Then run `check`. A changed certificate `nod-desktop-bridge-cert` drops the permissions, and macOS can also reset them. On some macOS versions the list is split (for example "System & App Protection Override"): look for the app there as well. |

## Adapting the patch to a new Nod version

When `apply` fails with `PATCH_DRIFT`, the patch has to follow the new Nod source. On a machine with git and node 24.21 or later (the `engines` field of Nod's `package.json` at `nod-v0.10.3`; node is only used by these patch tests):

```sh
bun scripts/upstream.ts checkout <nod-tag> [dir]   # shallow clone of the tag into .upstream/nod, then applies the current patch
bun scripts/upstream.ts test [dir]                 # runs the patch tests with node
bun scripts/upstream.ts save [dir]                 # writes the result to server/desktop-bridge.patch
```

If the current patch does not apply, `checkout` stops with an error and leaves the clone in place. Make the changes by hand in the clone (the patch adds `src/providers/remote-desktop.ts` and `tests/remote-desktop.test.ts` and changes `src/server/composition.ts`), run `test`, then `save`. `save` records the changes of `src` and `tests` and leaves the version lock out.

Then copy the blocks of `src/server/computer-use.ts` that `bridge/src/guard-rules.ts` mirrors from the new tag (each is marked "Copied from Nod"), and run `bun test` in this repository.

## License

Apache License 2.0, see [LICENSE](LICENSE). This project contains material from Nod, Copyright 2026 n8n GmbH, also under Apache 2.0: see [NOTICE](NOTICE) for what and where.
