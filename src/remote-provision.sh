#!/bin/bash
# Provision a Linux host (Debian/Ubuntu with systemd, including WSL2) as a Tracegate
# remote gate worker (docs/remote-gate.md). Provider-neutral: inputs come from a
# local config file, never from cloud metadata. A cloud provider's boot script can
# source this file with TRACEGATE_REMOTE_PROVISION_LIB=1 to get the tgr_* functions
# only, and run them from its own main.
#
#   sudo tracegate remote install-worker --config <file> [--force]
#   (which runs: sudo bash src/remote-provision.sh <file> [--force])
#
# Config (a shell file of KEY=value lines; none of it is a secret):
#   RUNNER_ID=gatebox                  runner identity; each controller's "runnerId"
#   CLIENT_KEY="ssh-ed25519 AAAA…"     the controllers' PUBLIC keys, one per line: one per
#                                      machine that may gate here, each made on its own machine
#   CLIENT_FROM=192.168.1.0/24         source range(s) sshd accepts that key from
#   GATE_SPEC='{"install":["npm ci"],"command":"npm test"}'
#                                      the gate, as JSON: install steps then ONE command,
#                                      each a string or {"run","cwd"}; "evidenceFile" optional.
#                                      Must equal the controllers' remote gate/install.
#   SSH_PORT=22                        sshd port (2222 when WSL shares Windows' ports)
#   CI_USER=ci                         the unprivileged account the gate runs as
#   SSHD_ALLOW_USERS=""                other accounts sshd must still admit (AllowUsers is
#                                      set to CI_USER plus these; their keys must then live
#                                      in /etc/ssh/authorized_keys/<user>)
#   NODE_VERSION= NODE_SHA256=         install this Node (linux-x64 tarball, checked by sha256);
#                                      empty: use the node already on PATH (>= 22)
#   EXTRA_PACKAGES=""                  apt packages the project's gate needs
#   GATE_ENV_JSON='{}'                 extra environment for the gate (the rest is fixed)
#   MAX_GATE_MIN=120                   the worker's own time limit for one gate
#   LAUNCHER=systemd-run               or `detach` (no systemd: the runner is a detached process)
#   EXPECT_POLICY=<64 hex>             refuse unless the installed payload hashes to this pin
#   AUTO_UPGRADES=0                    1: daily unattended security upgrades, no reboot
#
# Idempotent: re-running with the same config and payload re-asserts sshd and the
# services and skips the slow steps; a new payload (or --force) re-provisions.
set -euo pipefail

TGR_INSTALL=/usr/local/libexec/tracegate-remote
TGR_WRAPPER=/usr/local/libexec/tracegate-remote-worker
TGR_ETC=/etc/tracegate-remote
TGR_STATE=/var/lib/tracegate-remote
CI_USER="${CI_USER:-ci}"
CI_HOME="/home/$CI_USER"

tgr_install_base_packages() { # tgr_install_base_packages [extra packages…]
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  # python3: the Linux process table (subreaper holder, pidfd signals); git: the source.
  apt-get install -yq --no-install-recommends git python3 curl ca-certificates xz-utils \
    openssh-server dbus-user-session procps "$@"
  if [ "${AUTO_UPGRADES:-0}" = 1 ]; then
    apt-get install -yq --no-install-recommends unattended-upgrades apt-listchanges
    printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
  fi
}

tgr_install_node() { # tgr_install_node <version> <sha256>
  curl -fsSLo /tmp/tgr-node.tar.xz "https://nodejs.org/dist/v$1/node-v$1-linux-x64.tar.xz"
  echo "$2  /tmp/tgr-node.tar.xz" | sha256sum -c -
  tar -xJf /tmp/tgr-node.tar.xz -C /usr/local --strip-components=1 && rm -f /tmp/tgr-node.tar.xz
}

tgr_create_ci_user() {
  id "$CI_USER" >/dev/null 2>&1 || useradd -m -s /bin/bash "$CI_USER"
  usermod -p '*' "$CI_USER"   # no password, not locked: sshd without PAM refuses a locked account
  install -d -o "$CI_USER" -g "$CI_USER" -m 700 "$CI_HOME/gate" "$CI_HOME/gate/jobs" "$CI_HOME/gate/spool" \
    "$CI_HOME/gate/runner" "$CI_HOME/gate/logs" "$CI_HOME/.npm" "$CI_HOME/.cache"
  if [ "${LAUNCHER:-systemd-run}" = systemd-run ]; then
    loginctl enable-linger "$CI_USER"   # systemd --user for `systemd-run --user` launches
    # Restart the user manager so it starts with the user D-Bus installed above:
    # without it `systemd-run --user` fails.
    systemctl restart "user@$(id -u "$CI_USER").service"
  fi
}

# tgr_install_payload <payload-dir> <node>: copies the reviewed files (root-owned,
# not writable by the gate's account) and writes the forced-command wrapper. Prints
# the installed payload's policy pin.
tgr_install_payload() {
  local src="$1" node="$2" new="$TGR_INSTALL.new"
  rm -rf "$new" && install -d -m 755 "$new"
  find "$src" -maxdepth 1 -type f ! -name '.*' -exec cp {} "$new/" \;
  chown -R root:root "$new" && chmod -R go-w "$new" && chmod 644 "$new"/*
  rm -rf "$TGR_INSTALL" && mv "$new" "$TGR_INSTALL"
  printf '#!/bin/sh\nexec %s %s/main.mjs worker\n' "$node" "$TGR_INSTALL" > "$TGR_WRAPPER"
  chmod 755 "$TGR_WRAPPER"
  "$node" --input-type=module -e "const m = await import('$TGR_INSTALL/payload.mjs'); process.stdout.write(m.payloadSha256('$TGR_INSTALL'))"
}

# tgr_write_worker_json <runnerId> <policySha256> <node> <gate-spec-json> <gate-env-json> <max-min> <launcher>
tgr_write_worker_json() {
  install -d -m 755 "$TGR_ETC"
  RUNNER_ID="$1" POLICY="$2" NODE="$3" GATE="$4" GENV="$5" MAXMIN="$6" LAUNCH="$7" CI_HOME="$CI_HOME" INSTALL="$TGR_INSTALL" \
  "$3" --input-type=module -e '
    const e = process.env; const h = e.CI_HOME;
    const env = { PATH: "/usr/local/bin:/usr/bin:/bin", npm_config_cache: `${h}/.npm`,
      GIT_AUTHOR_NAME: e.RUNNER_ID, GIT_AUTHOR_EMAIL: `ci@${e.RUNNER_ID}.invalid`,
      GIT_COMMITTER_NAME: e.RUNNER_ID, GIT_COMMITTER_EMAIL: `ci@${e.RUNNER_ID}.invalid`,
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LANG: "C.UTF-8", ...JSON.parse(e.GENV || "{}") };
    const { normalizeGateSpec } = await import(`${e.INSTALL}/result.mjs`);
    const config = { root: `${h}/gate/jobs`, spoolRoot: `${h}/gate/spool`, runnerRoot: `${h}/gate/runner`, logRoot: `${h}/gate/logs`,
      cacheRoot: `${h}/gate/cache`,
      trust: { runnerId: e.RUNNER_ID, policySha256: e.POLICY }, node: e.NODE, installDir: e.INSTALL, launcher: e.LAUNCH,
      timing: { maxMs: Number(e.MAXMIN) * 60000 }, env, gate: normalizeGateSpec(JSON.parse(e.GATE)) };
    process.stdout.write(JSON.stringify(config, null, 1) + "\n");' > "$TGR_ETC/worker.json"
  chmod 644 "$TGR_ETC/worker.json"
}

tgr_write_recover_unit() { # tgr_write_recover_unit <node>
  # Settle jobs a dead runner left, at every boot, before any connection.
  cat > /etc/systemd/system/tracegate-remote-recover.service <<EOF
[Unit]
Description=Tracegate remote gate: settle jobs left by a dead runner
After=network-online.target
Before=ssh.service
[Service]
Type=oneshot
User=$CI_USER
ExecStart=$1 $TGR_INSTALL/main.mjs recover
[Install]
WantedBy=multi-user.target
EOF
}

# tgr_authorized_keys <from-cidr> <client-ed25519-public-keys>: the gate account's
# authorized_keys, one line per key, EVERY line with the one forced command and the
# source range. A line that is anything but one ssh-ed25519 public key and a plain
# comment (options, `#`, a quote or a control character) refuses the whole value.
tgr_authorized_keys() {
  local LC_ALL=C from="$1" line out='' n=0 re='^ssh-ed25519 [A-Za-z0-9+/]+=*( [^"[:cntrl:]]*)?$'
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [ -n "${line//[[:space:]]/}" ] || continue
    [[ "$line" =~ $re ]] || { echo "tgr_authorized_keys: line $((n + 1)) is not one ssh-ed25519 public key" >&2; return 1; }
    out+="$(printf 'restrict,command="%s",from="%s" %s' "$TGR_WRAPPER" "$from" "$line")"$'\n'
    n=$((n + 1))
  done <<< "$2"
  [ "$n" -gt 0 ] || { echo "tgr_authorized_keys: no client key" >&2; return 1; }
  printf '%s' "$out"
}

# tgr_write_sshd <from-cidr> <client-ed25519-public-keys> [other allowed users…]: sshd
# accepts exactly the listed keys for the gate account, each for one forced command,
# from one source range. Keys come only from /etc/ssh/authorized_keys/<user>, which the gate
# (running as that account) cannot write. Does not restart sshd.
tgr_write_sshd() {
  local keys; keys="$(tgr_authorized_keys "$1" "$2")" || return 1; shift 2
  install -d -m 755 /etc/ssh/authorized_keys
  printf '%s\n' "$keys" > "/etc/ssh/authorized_keys/$CI_USER"
  chmod 644 "/etc/ssh/authorized_keys/$CI_USER"
  [ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/ssh/ssh_host_ed25519_key
  cat > /etc/ssh/sshd_config.d/00-tracegate-remote.conf <<EOF
HostKey /etc/ssh/ssh_host_ed25519_key
HostKeyAlgorithms ssh-ed25519
AllowUsers $CI_USER${*:+ $*}
AuthorizedKeysFile /etc/ssh/authorized_keys/%u
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PermitTTY no
DisableForwarding yes
PermitTunnel no
PermitUserEnvironment no
EOF
}

# Sourced for the functions above: stop here.
if [ "${TRACEGATE_REMOTE_PROVISION_LIB:-}" = 1 ]; then return 0 2>/dev/null || exit 0; fi

# ---- main: a fixed host, from a local config file -----------------------------
CONF="${1:-}"; FORCE="${2:-}"
die() { echo "tracegate remote install-worker: $*" >&2; exit 1; }
[ -n "$CONF" ] && [ -f "$CONF" ] || die "usage: sudo tracegate remote install-worker --config <file> [--force]"
[ "$(id -u)" = 0 ] || die "run as root (sudo)"
PAYLOAD_DIR="${TRACEGATE_REMOTE_PAYLOAD_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/remote}"
[ -f "$PAYLOAD_DIR/main.mjs" ] || die "no worker payload at $PAYLOAD_DIR"
command -v apt-get >/dev/null || die "this script provisions Debian/Ubuntu (apt-get); see docs/remote-gate.md for other hosts"

RUNNER_ID="" CLIENT_KEY="" CLIENT_FROM="" GATE_SPEC="" SSH_PORT=22 SSHD_ALLOW_USERS="" NODE_VERSION="" NODE_SHA256=""
EXTRA_PACKAGES="" GATE_ENV_JSON="{}" MAX_GATE_MIN=120 LAUNCHER=systemd-run EXPECT_POLICY="" AUTO_UPGRADES=0
# shellcheck disable=SC1090
. "$CONF"
CI_USER="${CI_USER:-ci}"; CI_HOME="/home/$CI_USER"
[[ "$RUNNER_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "RUNNER_ID: letters, digits, . _ - (max 64)"
[[ "$CI_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$CI_USER" != root ] || die "CI_USER: an unprivileged account name"
tgr_authorized_keys 0.0.0.0/0 "$CLIENT_KEY" >/dev/null || die "CLIENT_KEY: ssh-ed25519 public keys, one per line"
[[ "$CLIENT_FROM" =~ ^[0-9a-fA-F.:/,]+$ ]] || die "CLIENT_FROM: CIDR list, e.g. 192.168.1.0/24"
[[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] && [ "$SSH_PORT" -ge 1 ] && [ "$SSH_PORT" -le 65535 ] || die "SSH_PORT"
[[ "$MAX_GATE_MIN" =~ ^[0-9]{1,4}$ ]] && [ "$MAX_GATE_MIN" -ge 1 ] || die "MAX_GATE_MIN: minutes"
[ "$LAUNCHER" = systemd-run ] || [ "$LAUNCHER" = detach ] || die "LAUNCHER: systemd-run or detach"
[ -z "$EXPECT_POLICY" ] || [[ "$EXPECT_POLICY" =~ ^[a-f0-9]{64}$ ]] || die "EXPECT_POLICY: 64 lowercase hex"
for u in $SSHD_ALLOW_USERS; do [[ "$u" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "SSHD_ALLOW_USERS: $u"; done
if [ -n "$NODE_VERSION" ]; then
  [[ "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "NODE_VERSION: e.g. 22.13.1"
  [[ "$NODE_SHA256" =~ ^[a-f0-9]{64}$ ]] || die "NODE_SHA256: the tarball's sha256 (from SHASUMS256.txt)"
fi

# systemd must be PID 1 for the systemd-run launcher and the units below.
if [ "$LAUNCHER" = systemd-run ] && [ "$(ps -p 1 -o comm= 2>/dev/null | tr -d ' ')" != systemd ]; then
  cat >&2 <<'EOF'
tracegate remote install-worker: systemd is not PID 1 on this host.
  On WSL2, put these lines in /etc/wsl.conf (inside the distro):

    [boot]
    systemd=true

  then, from Windows PowerShell:   wsl.exe --shutdown
  reopen the distro and run this again. (Or set LAUNCHER=detach.)
EOF
  exit 1
fi

KEY="1:$(cat "$PAYLOAD_DIR"/*.mjs | sha256sum | cut -d' ' -f1):$RUNNER_ID:$CI_USER:$GATE_SPEC:$GATE_ENV_JSON:$MAX_GATE_MIN:$LAUNCHER:$NODE_VERSION"
if [ "$FORCE" = --force ] || [ "$(cat $TGR_STATE/provisioned-version 2>/dev/null)" != "$KEY" ]; then
  # shellcheck disable=SC2086
  tgr_install_base_packages $EXTRA_PACKAGES
  if [ -n "$NODE_VERSION" ] && [ "$(/usr/local/bin/node --version 2>/dev/null)" != "v$NODE_VERSION" ]; then
    tgr_install_node "$NODE_VERSION" "$NODE_SHA256"
  fi
  NODE="$( [ -n "$NODE_VERSION" ] && echo /usr/local/bin/node || command -v node || true)"
  [ -n "$NODE" ] && [ "$("$NODE" -p 'process.versions.node.split(".")[0] >= 22')" = true ] \
    || die "Node >= 22 is required (set NODE_VERSION and NODE_SHA256 to install one)"
  tgr_create_ci_user
  POLICY="$(tgr_install_payload "$PAYLOAD_DIR" "$NODE")"
  [ -z "$EXPECT_POLICY" ] || [ "$POLICY" = "$EXPECT_POLICY" ] || die "the payload's policy pin is ${POLICY:0:12}, expected ${EXPECT_POLICY:0:12}"
  tgr_write_worker_json "$RUNNER_ID" "$POLICY" "$NODE" "$GATE_SPEC" "$GATE_ENV_JSON" "$MAX_GATE_MIN" "$LAUNCHER"
  if command -v systemctl >/dev/null && [ "$(ps -p 1 -o comm= 2>/dev/null | tr -d ' ')" = systemd ]; then
    tgr_write_recover_unit "$NODE"
    systemctl daemon-reload
    systemctl enable tracegate-remote-recover.service
  fi
  install -d -m 700 "$TGR_STATE" && echo "$KEY" > "$TGR_STATE/provisioned-version" && echo "$POLICY" > "$TGR_STATE/policy"
fi
POLICY="$(cat "$TGR_STATE/policy")"

# Every run: one key, one forced command, one source range; sshd as a plain service.
# shellcheck disable=SC2086
tgr_write_sshd "$CLIENT_FROM" "$CLIENT_KEY" $SSHD_ALLOW_USERS
if [ "$SSH_PORT" = 22 ]; then rm -f /etc/ssh/sshd_config.d/01-tracegate-remote-port.conf
else printf 'Port %s\n' "$SSH_PORT" > /etc/ssh/sshd_config.d/01-tracegate-remote-port.conf; fi
sshd -t
if command -v systemctl >/dev/null && [ "$(ps -p 1 -o comm= 2>/dev/null | tr -d ' ')" = systemd ]; then
  # Ubuntu 24.04's ssh.socket ignores the configured Port: run sshd as a plain service.
  systemctl disable --now ssh.socket 2>/dev/null || true
  systemctl enable ssh.service
  systemctl restart ssh.service
else
  echo "tracegate remote install-worker: no systemd; restart sshd yourself to apply its config" >&2
fi

HOSTKEY="$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
cat <<EOF

tracegate remote install-worker: done (runner $RUNNER_ID, policy ${POLICY:0:12}, sshd port $SSH_PORT).
On each controller, the remote config (tracegate.config.json "remote" or
~/.config/tracegate/remote.json) needs:
  "host":          "$CI_USER@<this host's name or address>:$SSH_PORT"
  "runnerId":      "$RUNNER_ID"
  "policySha256":  "$POLICY"
  "publicHostKey": "$HOSTKEY"
Check the host key out of band before you pin it (docs/remote-gate.md).
EOF
