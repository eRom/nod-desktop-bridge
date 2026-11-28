#!/bin/sh
# nod-desktop-bridge.sh - deploy, remove and verify the desktop bridge patch on a Nod server.
#
# Usage:
#   nod-desktop-bridge.sh apply  <nod-source-dir> [--patch <file>]
#   nod-desktop-bridge.sh revert <nod-source-dir>
#   nod-desktop-bridge.sh check  <nod-source-dir> [--stack <dir>]
#
# apply   puts the patch on a clean or already patched checkout of Nod and writes the version lock
#         (src/providers/remote-desktop.lock.json). A different deployed patch is replaced; if the new
#         one does not apply, the deployed one is put back and the exit code is 3.
# revert  takes the deployed patch and the lock off the checkout.
# check   runs the smoke test inside the server container, then proves the sandbox container cannot
#         reach the bridge. It needs docker, the compose stack and its .env, never the bridge token.
#
# Exit codes: 0 ok, 2 PREFLIGHT, 3 PATCH_DRIFT, 7 SMOKE_FAILED (and SANDBOX_REACHES_BRIDGE), 64 usage.
# Needs only: sh, git, sed, awk, sha256sum or shasum; docker for check.

set -eu

LOCK_REL=src/providers/remote-desktop.lock.json
HELPER_REL=desktop/main/computer-helper.mjs
DEPLOYED_NAME=nod-desktop-bridge.deployed.patch

say() { printf 'nod-desktop-bridge: %s\n' "$*"; }
warn() { printf 'nod-desktop-bridge: %s\n' "$*" >&2; }

# die <exit code> <label> <message...>
die() {
  die_code=$1
  die_label=$2
  shift 2
  warn "$die_label: $*"
  exit "$die_code"
}

usage() {
  warn 'usage: nod-desktop-bridge.sh apply <nod-source-dir> [--patch <file>]'
  warn '       nod-desktop-bridge.sh revert <nod-source-dir>'
  warn '       nod-desktop-bridge.sh check <nod-source-dir> [--stack <dir>]'
  exit 64
}

# Prints the lines of a captured output, each prefixed, at most 10 of them.
warn_lines() {
  printf '%s\n' "$1" | sed -n '1,10p' | while IFS= read -r warn_line; do
    warn "  $warn_line"
  done
}

require_git() {
  command -v git >/dev/null 2>&1 || die 2 PREFLIGHT 'git is not installed on this host'
}

# Sets SRC to the physical path of the checkout root; refuses anything else (a subdirectory would
# apply the patch from the wrong root, half of it, and still exit 0).
resolve_src() {
  [ -n "$1" ] || usage
  [ -d "$1" ] || die 2 PREFLIGHT "not a directory: $1"
  SRC=$(cd "$1" && pwd -P)
  src_top=$(git -C "$SRC" rev-parse --show-toplevel 2>/dev/null) || die 2 PREFLIGHT "$SRC is not a git checkout"
  [ "$src_top" = "$SRC" ] || die 2 PREFLIGHT "$SRC is not the root of its git checkout (the root is $src_top)"
}

# Sets DEPLOYED to the copy of the deployed patch, kept inside the git directory (it may be a worktree).
resolve_deployed() {
  DEPLOYED=$(git -C "$SRC" rev-parse --git-path "$DEPLOYED_NAME")
  case "$DEPLOYED" in
    /*) ;;
    *) DEPLOYED=$SRC/$DEPLOYED ;;
  esac
}

# Same rule as the NOD_REF pattern nod-v<d>.<d>.<d>, without regular expressions.
is_release_tag() {
  case "$1" in
    nod-v*) ;;
    *) return 1 ;;
  esac
  release_rest=${1#nod-v}
  case "$release_rest" in
    '' | *[!0-9.]* | .* | *. | *..*) return 1 ;;
  esac
  case "$release_rest" in
    *.*.*.*) return 1 ;;
    *.*.*) return 0 ;;
  esac
  return 1
}

# Prints the release tag of HEAD, or else its full commit sha. The official repository also carries
# desktop-v* and runtime-* tags, sometimes on the same commit: only nod-v* counts.
nod_ref() {
  ref_tag=$(git -C "$SRC" describe --tags --exact-match --match 'nod-v[0-9]*' HEAD 2>/dev/null || true)
  if is_release_tag "$ref_tag"; then
    printf '%s\n' "$ref_tag"
    return 0
  fi
  ref_sha=$(git -C "$SRC" rev-parse HEAD 2>/dev/null) || return 1
  case "$ref_sha" in
    *[!0-9a-f]*) return 1 ;;
  esac
  [ ${#ref_sha} -eq 40 ] || return 1
  printf '%s\n' "$ref_sha"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    return 1
  fi
}

# Prints the git status --porcelain lines a patch leaves behind, deduced from its headers:
# modified file " M path", created file "?? path" (git apply leaves it untracked), deleted file " D path".
expected_status() {
  awk '
    /^diff --git a\/.+ b\/.+$/ {
      pos = 0
      rest = $0
      while ((i = index(rest, " b/")) > 0) { pos += i; rest = substr(rest, i + 1) }
      path = substr($0, pos + 3)
      if (!(path in state)) order[++count] = path
      state[path] = " M"
      next
    }
    path != "" && /^new file mode/ { state[path] = "??"; next }
    path != "" && /^deleted file mode/ { state[path] = " D"; next }
    END { for (k = 1; k <= count; k++) print state[order[k]] " " order[k] }
  ' "$1"
}

# True when the working tree is exactly HEAD plus the deployed patch, content included. The status
# set and a reverse check alone miss a hand edit outside the hunks of an already patched file, so
# the patch is applied to a throwaway index and the working tree is compared with it.
deployed_matches_tree() {
  match_index=$(mktemp "${TMPDIR:-/tmp}/nod-desktop-bridge-index.XXXXXX") || return 1
  match_ok=no
  if GIT_INDEX_FILE=$match_index git -C "$SRC" read-tree HEAD 2>/dev/null \
    && GIT_INDEX_FILE=$match_index git -C "$SRC" apply --cached "$DEPLOYED" 2>/dev/null \
    && GIT_INDEX_FILE=$match_index git -C "$SRC" diff --quiet; then
    match_ok=yes
  fi
  rm -f "$match_index"
  [ "$match_ok" = yes ]
}

# Sets STATE to clean, patched (exactly what the deployed patch leaves, and it reverses) or other,
# and ENTRIES to the changed paths outside the lock.
tree_state() {
  state_raw=$(git -C "$SRC" status --porcelain --untracked-files=all) || die 2 PREFLIGHT "git status failed in $SRC"
  ENTRIES=$(printf '%s\n' "$state_raw" | grep -vxF "?? $LOCK_REL" || true)
  STATE=other
  if [ -z "$ENTRIES" ]; then
    STATE=clean
  elif [ -f "$DEPLOYED" ]; then
    state_want=$(expected_status "$DEPLOYED" | LC_ALL=C sort)
    state_have=$(printf '%s\n' "$ENTRIES" | LC_ALL=C sort)
    if [ -n "$state_want" ] && [ "$state_want" = "$state_have" ] && git -C "$SRC" apply -R --check "$DEPLOYED" 2>/dev/null && deployed_matches_tree; then
      STATE=patched
    fi
  fi
}

refuse_foreign_changes() {
  warn 'PREFLIGHT: the checkout has changes the deployed patch does not explain, nothing was touched:'
  warn_lines "$ENTRIES"
  exit 2
}

# Takes the deployed patch off and proves the tree is clean afterwards; anything left is a foreign
# change, so the patch goes back on and nothing is lost.
take_deployed_off() {
  git -C "$SRC" apply -R "$DEPLOYED" || die 3 PATCH_DRIFT 'could not take the deployed patch off'
  tree_state
  if [ "$STATE" != clean ]; then
    git -C "$SRC" apply "$DEPLOYED" || warn 'PATCH_DRIFT: could not put the deployed patch back, run revert and apply again'
    warn 'PREFLIGHT: taking the deployed patch off leaves changes that are not its own, the patch was put back:'
    warn_lines "$ENTRIES"
    exit 2
  fi
}

write_lock() {
  mkdir -p "$SRC/${LOCK_REL%/*}"
  printf '%s\n' "$1" >"$SRC/$LOCK_REL"
}

cmd_apply() {
  [ $# -ge 1 ] || usage
  apply_src=$1
  shift
  apply_patch=
  while [ $# -gt 0 ]; do
    case "$1" in
      --patch)
        [ $# -ge 2 ] || usage
        apply_patch=$2
        shift 2
        ;;
      *) usage ;;
    esac
  done
  [ -n "$apply_patch" ] || apply_patch=$(cd "$(dirname "$0")" && pwd -P)/desktop-bridge.patch
  [ -s "$apply_patch" ] || die 2 PREFLIGHT "patch file missing or empty: $apply_patch"
  apply_patch=$(cd "$(dirname "$apply_patch")" && pwd -P)/$(basename "$apply_patch")

  require_git
  resolve_src "$apply_src"
  [ -f "$SRC/$HELPER_REL" ] || die 2 PREFLIGHT "$HELPER_REL not found in $SRC: this is not a Nod checkout"
  apply_ref=$(nod_ref) || die 2 PREFLIGHT "cannot read the commit of $SRC"
  apply_helper_sha=$(sha256_file "$SRC/$HELPER_REL") || die 2 PREFLIGHT 'neither sha256sum nor shasum is installed'
  case "$apply_helper_sha" in
    *[!0-9a-f]* | '') die 2 PREFLIGHT 'could not hash the computer helper' ;;
  esac
  [ ${#apply_helper_sha} -eq 64 ] || die 2 PREFLIGHT 'could not hash the computer helper'
  apply_lock=$(printf '{"nodRef":"%s","helperSha256":"%s"}' "$apply_ref" "$apply_helper_sha")

  resolve_deployed
  tree_state
  [ "$STATE" != other ] || refuse_foreign_changes

  if [ "$STATE" = patched ] && cmp -s "$DEPLOYED" "$apply_patch"; then
    if [ ! -f "$SRC/$LOCK_REL" ] || [ "$(cat "$SRC/$LOCK_REL")" != "$apply_lock" ]; then
      write_lock "$apply_lock"
    fi
    say "patch already deployed on $apply_ref"
    exit 0
  fi

  apply_reverted=no
  if [ "$STATE" = patched ]; then
    take_deployed_off
    apply_reverted=yes
  fi

  restore_deployed() {
    if [ "$apply_reverted" = yes ]; then
      git -C "$SRC" apply "$DEPLOYED" || warn "PATCH_DRIFT: could not put the deployed patch back, run revert and apply again"
    fi
  }

  if ! apply_err=$(git -C "$SRC" apply --check "$apply_patch" 2>&1); then
    restore_deployed
    warn "PATCH_DRIFT: $apply_patch does not apply to $apply_ref"
    warn_lines "$apply_err"
    [ "$apply_reverted" = no ] || warn 'the previously deployed patch is back in place'
    exit 3
  fi

  cp "$apply_patch" "$DEPLOYED.tmp"
  if ! apply_err=$(git -C "$SRC" apply "$apply_patch" 2>&1); then
    rm -f "$DEPLOYED.tmp"
    restore_deployed
    warn "PATCH_DRIFT: applying $apply_patch failed"
    warn_lines "$apply_err"
    exit 3
  fi
  mv -f "$DEPLOYED.tmp" "$DEPLOYED"
  write_lock "$apply_lock"
  say "patch deployed on $apply_ref (helper sha256 $(printf '%s' "$apply_helper_sha" | cut -c1-12))"
}

cmd_revert() {
  [ $# -eq 1 ] || usage
  require_git
  resolve_src "$1"
  resolve_deployed
  tree_state
  case "$STATE" in
    clean)
      rm -f "$SRC/$LOCK_REL" "$DEPLOYED"
      say 'nothing to revert, the checkout is clean'
      ;;
    patched)
      take_deployed_off
      rm -f "$SRC/$LOCK_REL" "$DEPLOYED"
      say 'deployed patch removed'
      ;;
    *) refuse_foreign_changes ;;
  esac
}

# The smoke test runs inside the server container, which holds its own environment: no secret leaves it.
# It prints one JSON line { ok, detail }.
smoke_source() {
  cat <<'NOD_SMOKE_EOF'
import http from 'node:http';

const finish = (ok, detail) => {
  console.log(JSON.stringify({ ok, detail }));
  process.exit(0);
};

const origin = new URL(process.env.NOD_PUBLIC_URL || `http://localhost:${process.env.PORT || 4310}`);
const status = await new Promise((resolve) => {
  const request = http.get(
    {
      hostname: '127.0.0.1',
      port: process.env.PORT || 4310,
      path: '/api/computer-use',
      headers: { host: origin.host, authorization: `Bearer ${process.env.NOD_AUTH_TOKEN}` },
      timeout: 10000,
    },
    (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => {
        try {
          resolve({ code: response.statusCode, json: JSON.parse(body) });
        } catch {
          resolve({ code: response.statusCode });
        }
      });
    },
  );
  request.on('timeout', () => request.destroy(new Error('timeout')));
  request.on('error', (error) => resolve({ error: error.message }));
});

if (status.error) finish(false, `GET /api/computer-use failed: ${status.error}`);
if (status.code !== 200 || !status.json) finish(false, `GET /api/computer-use answered HTTP ${status.code}`);
const { enabled, platform, permissions } = status.json;
if (enabled !== true) finish(false, 'computer use is not enabled (Settings > Computer use)');
if (platform !== 'darwin') finish(false, `platform is ${platform}, expected darwin`);
if (permissions?.accessibility !== 'granted') finish(false, `accessibility is ${permissions?.accessibility}, expected granted`);

const { remoteDesktopControl } = await import('/app/src/providers/remote-desktop.ts');
const control = remoteDesktopControl();
if (!control) finish(false, 'NOD_DESKTOP_BRIDGE_URL or NOD_DESKTOP_BRIDGE_TOKEN is missing in the server environment');
try {
  const { apps } = await control.request({ op: 'apps' });
  if (!Array.isArray(apps) || apps.length === 0) finish(false, 'the bridge answered apps with an empty list');
  finish(true, `enabled, darwin, accessibility granted, ${apps.length} apps`);
} catch (error) {
  finish(false, `apps through the bridge failed: ${error instanceof Error ? error.message : String(error)}`);
}
NOD_SMOKE_EOF
}

compose() {
  docker compose --file compose.yaml --env-file .env "$@"
}

cmd_check() {
  [ $# -ge 1 ] || usage
  check_src=$1
  shift
  check_stack=
  while [ $# -gt 0 ]; do
    case "$1" in
      --stack)
        [ $# -ge 2 ] || usage
        check_stack=$2
        shift 2
        ;;
      *) usage ;;
    esac
  done
  [ -d "$check_src" ] || die 2 PREFLIGHT "not a directory: $check_src"
  [ -n "$check_stack" ] || check_stack=$check_src/deployment/self-host

  command -v docker >/dev/null 2>&1 || die 2 PREFLIGHT 'docker is not installed on this host'
  [ -d "$check_stack" ] || die 2 PREFLIGHT "stack folder not found: $check_stack"
  cd "$check_stack"
  [ -f compose.yaml ] || die 2 PREFLIGHT "no compose.yaml in $check_stack"
  [ -f .env ] || die 2 PREFLIGHT "no .env in $check_stack"

  check_url=$(sed -n 's/^NOD_DESKTOP_BRIDGE_URL=//p' .env | tr -d '\r' | tail -n 1)
  case "$check_url" in
    '"'*'"') check_url=${check_url#'"'}; check_url=${check_url%'"'} ;;
    "'"*"'") check_url=${check_url#"'"}; check_url=${check_url%"'"} ;;
  esac
  [ -n "$check_url" ] || die 2 PREFLIGHT "NOD_DESKTOP_BRIDGE_URL is not set in $check_stack/.env"
  case "$check_url" in
    http://* | https://*) ;;
    *) die 2 PREFLIGHT 'NOD_DESKTOP_BRIDGE_URL must start with http:// or https://' ;;
  esac
  check_url=${check_url%/}
  check_scheme=${check_url%%://*}
  check_authority=${check_url#*://}
  check_authority=${check_authority%%/*}
  check_authority=${check_authority##*@}
  case "$check_authority" in
    *:*)
      check_host=${check_authority%:*}
      check_port=${check_authority##*:}
      ;;
    *)
      check_host=$check_authority
      if [ "$check_scheme" = https ]; then check_port=443; else check_port=80; fi
      ;;
  esac
  case "$check_host" in
    '' | *[!A-Za-z0-9.-]*) die 2 PREFLIGHT 'the bridge host must be a DNS name or an IPv4 address' ;;
  esac
  case "$check_port" in
    '' | *[!0-9]*) die 2 PREFLIGHT 'the bridge port must be a number' ;;
  esac

  check_errors=$(mktemp "${TMPDIR:-/tmp}/nod-desktop-bridge.XXXXXX")
  trap 'rm -f "$check_errors"' EXIT

  check_smoke=$(smoke_source)
  smoke_code=0
  smoke_out=$(compose exec -T server node --import tsx --input-type=module -e "$check_smoke" </dev/null 2>"$check_errors") || smoke_code=$?
  smoke_last=$(printf '%s\n' "$smoke_out" | tail -n 1)
  smoke_ok='{"ok":true,"detail":"'
  smoke_ko='{"ok":false,"detail":"'
  case "$smoke_last" in
    "$smoke_ok"*'"}')
      smoke_detail=${smoke_last#"$smoke_ok"}
      say "smoke test ok: ${smoke_detail%'"}'}"
      ;;
    "$smoke_ko"*'"}')
      smoke_detail=${smoke_last#"$smoke_ko"}
      die 7 SMOKE_FAILED "${smoke_detail%'"}'}"
      ;;
    *)
      warn "SMOKE_FAILED: the smoke test printed no result (exit $smoke_code)"
      warn_lines "$(tail -n 3 "$check_errors")"
      exit 7
      ;;
  esac

  # The sandbox must not reach the bridge. The address is resolved where the server resolves it and
  # handed to curl with --resolve, so the answer does not depend on the sandbox's public DNS. The lookup asks
  # for IPv4 only: lookup returns a single address, and the server reaches the bridge over IPv4.
  check_lookup='require("node:dns").lookup(process.argv[1],{family:4},(error,address)=>{if(error)process.exit(1);console.log(address)})'
  check_ip=$(compose exec -T server node -e "$check_lookup" "$check_host" </dev/null 2>/dev/null | tail -n 1)
  case "$check_ip" in
    '' | *[!0-9a-fA-F:.]*) die 7 SMOKE_FAILED "could not test the sandbox: $check_host does not resolve in the server container" ;;
  esac
  curl_code=0
  # -q and --noproxy keep a .curlrc or a proxy variable in the container from failing the connection
  # before curl tries the bridge, which would make the check pass by construction.
  curl_time=$(compose exec -T workspace curl -q --noproxy '*' -sS --connect-timeout 5 -m 5 -o /dev/null -w '%{time_connect}' --resolve "$check_host:$check_port:$check_ip" "$check_url/v1/health" </dev/null 2>"$check_errors") || curl_code=$?
  # time_connect is zero until the TCP connection is established: a timeout (28) after it means the
  # sandbox did reach the bridge and the bridge was only slow to answer.
  case "$curl_time" in
    '' | *[!0.,]*) ;;
    *) curl_time= ;;
  esac
  case "$curl_code" in
    7) say "sandbox cannot reach the bridge (curl exit $curl_code)" ;;
    28)
      [ -z "$curl_time" ] || die 7 SANDBOX_REACHES_BRIDGE "the sandbox container connected to $check_host:$check_port and then timed out: the bridge is exposed to it"
      say "sandbox cannot reach the bridge (curl exit $curl_code)"
      ;;
    0 | 35 | 52 | 56 | 60) die 7 SANDBOX_REACHES_BRIDGE "the sandbox container reached $check_host:$check_port (curl exit $curl_code): the bridge is exposed to it" ;;
    *)
      warn "SMOKE_FAILED: could not test the sandbox (curl exit $curl_code)"
      warn_lines "$(tail -n 3 "$check_errors")"
      exit 7
      ;;
  esac
}

[ $# -ge 1 ] || usage
subcommand=$1
shift
case "$subcommand" in
  apply) cmd_apply "$@" ;;
  revert) cmd_revert "$@" ;;
  check) cmd_check "$@" ;;
  *) usage ;;
esac
