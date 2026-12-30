#!/bin/bash
# Tracegate remote gate: the boot script of a Google Compute Engine worker
# (docs/remote-gate.md, "Google Compute Engine"). GCE runs it as root at every boot
# from the instance's `startup-script` metadata; `tracegate remote provision-gce`
# writes it there together with everything below. It provisions once per
# configuration, then on every boot re-asserts sshd and publishes the host key.
#
# The provisioning steps are src/remote-provision.sh's, sourced in library mode
# (TRACEGATE_REMOTE_PROVISION_LIB=1). GCE hands a boot script ONE metadata value, so
# that file travels as metadata too, checked against its sha256.
#
# Inputs: instance metadata (none of it is a secret; the VM's service account has no
# roles and no scopes, so the VM holds no credentials):
#   tracegate-remote-provision-b64 / -sha   base64 of src/remote-provision.sh, its sha256
#   tracegate-remote-payload-b64 / -sha     base64 of the worker payload (.tgz), its sha256
#   tracegate-remote-policy-sha             the policy pin the controllers hold; the
#                                           installed payload must hash to it
#   tracegate-remote-runner-id              the runner id
#   tracegate-remote-client-key             the controllers' ed25519 PUBLIC keys, one per
#                                           line (one per machine that may gate here)
#   tracegate-remote-gate-spec              the gate as JSON (install steps + one command)
#   tracegate-remote-gate-env               optional: extra gate environment, JSON ({})
#   tracegate-remote-node-version / -node-sha256
#                                           optional: install this Node (linux-x64)
#   tracegate-remote-extra-packages         optional: apt packages the gate needs
#   tracegate-remote-max-gate-min           optional: the worker's limit for one gate (120)
#   tracegate-remote-idle-min               optional: power off after this many idle minutes (15)
#   tracegate-remote-auto-upgrades          optional: 1 (default) daily security upgrades
#   tracegate-remote-setup-b64 / -setup-sha
#                                           optional: the project's own root setup script
#                                           (services, tools apt cannot give), its sha256
#   tracegate-remote-retire                 optional: systemd units a previous provisioning
#                                           left, disabled and stopped at every boot
# Output: the guest attribute tracegate-remote/host-key = this VM's ed25519 PUBLIC
# host key, read by the operator over the authenticated GCE API.
#
# sshd accepts the client key only from Google's IAP TCP-forwarding range: the
# controller reaches the VM through `gcloud compute start-iap-tunnel`, never directly.
set -euo pipefail

MD="${TRACEGATE_GCE_METADATA_URL:-http://metadata.google.internal/computeMetadata/v1/instance}"
IAP_RANGE=35.235.240.0/20
UNITS_DIR="${TRACEGATE_GCE_UNITS_DIR:-/etc/systemd/system}"
SBIN="${TRACEGATE_GCE_SBIN:-/usr/local/sbin}"
PINNED_NODE="${TRACEGATE_GCE_NODE:-/usr/local/bin/node}"
SSH_DIR="${TRACEGATE_GCE_SSH_DIR:-/etc/ssh}"  # (the TRACEGATE_GCE_* overrides exist for test/remote-gce-startup.mjs)

die() { echo "tracegate gce-startup: $*" >&2; exit 1; }
md() { curl -fsS -H 'Metadata-Flavor: Google' "$MD/attributes/$1"; }          # required
mdo() { curl -fsS -H 'Metadata-Flavor: Google' "$MD/attributes/$1" 2>/dev/null || printf '%s' "${2:-}"; } # optional
sha_ok() { echo "$1  $2" | sha256sum -c - >/dev/null 2>&1; }

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

# Units a previous provisioning left (e.g. an older idle-poweroff timer that does not
# know this worker's jobs) go first, before anything slow can be powered off under it.
RETIRE="$(mdo tracegate-remote-retire)"
for u in $RETIRE; do
  [[ "$u" =~ ^[A-Za-z0-9@._-]{1,128}\.(service|timer|socket|path)$ ]] || die "tracegate-remote-retire: $u is not a unit name"
  systemctl disable --now "$u" 2>/dev/null || true
done

# The provisioning library, checked before it is sourced.
PROVISION_SHA="$(md tracegate-remote-provision-sha)"
[[ "$PROVISION_SHA" =~ ^[a-f0-9]{64}$ ]] || die "tracegate-remote-provision-sha: 64 lowercase hex"
md tracegate-remote-provision-b64 | base64 -d > "$WORK/remote-provision.sh"
sha_ok "$PROVISION_SHA" "$WORK/remote-provision.sh" || die "remote-provision.sh does not match tracegate-remote-provision-sha"
# shellcheck disable=SC1091
TRACEGATE_REMOTE_PROVISION_LIB=1 . "$WORK/remote-provision.sh"

RUNNER_ID="$(md tracegate-remote-runner-id)"
CLIENT_KEY="$(md tracegate-remote-client-key)"
GATE_SPEC="$(md tracegate-remote-gate-spec)"
PAYLOAD_SHA="$(md tracegate-remote-payload-sha)"
EXPECT_POLICY="$(md tracegate-remote-policy-sha)"
GATE_ENV_JSON="$(mdo tracegate-remote-gate-env '{}')"
NODE_VERSION="$(mdo tracegate-remote-node-version)"
NODE_SHA256="$(mdo tracegate-remote-node-sha256)"
EXTRA_PACKAGES="$(mdo tracegate-remote-extra-packages)"
MAX_GATE_MIN="$(mdo tracegate-remote-max-gate-min 120)"
IDLE_MIN="$(mdo tracegate-remote-idle-min 15)"
AUTO_UPGRADES="$(mdo tracegate-remote-auto-upgrades 1)"
SETUP_SHA="$(mdo tracegate-remote-setup-sha)"
export AUTO_UPGRADES

[[ "$RUNNER_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "tracegate-remote-runner-id: letters, digits, . _ - (max 64)"
tgr_authorized_keys "$IAP_RANGE" "$CLIENT_KEY" >/dev/null || die "tracegate-remote-client-key: ssh-ed25519 public keys, one per line"
[[ "$PAYLOAD_SHA" =~ ^[a-f0-9]{64}$ ]] || die "tracegate-remote-payload-sha: 64 lowercase hex"
[[ "$EXPECT_POLICY" =~ ^[a-f0-9]{64}$ ]] || die "tracegate-remote-policy-sha: 64 lowercase hex"
[[ "$MAX_GATE_MIN" =~ ^[0-9]{1,4}$ ]] && [ "$MAX_GATE_MIN" -ge 1 ] || die "tracegate-remote-max-gate-min: minutes"
[[ "$IDLE_MIN" =~ ^[0-9]{1,4}$ ]] && [ "$IDLE_MIN" -ge 5 ] || die "tracegate-remote-idle-min: minutes (at least 5)"
[ "$AUTO_UPGRADES" = 0 ] || [ "$AUTO_UPGRADES" = 1 ] || die "tracegate-remote-auto-upgrades: 0 or 1"
if [ -n "$SETUP_SHA" ]; then
  [[ "$SETUP_SHA" =~ ^[a-f0-9]{64}$ ]] || die "tracegate-remote-setup-sha: 64 lowercase hex"
  md tracegate-remote-setup-b64 | base64 -d > "$WORK/setup.sh"
  sha_ok "$SETUP_SHA" "$WORK/setup.sh" || die "the setup script does not match tracegate-remote-setup-sha"
elif [ -n "$(mdo tracegate-remote-setup-b64)" ]; then
  die "tracegate-remote-setup-b64 needs tracegate-remote-setup-sha"
fi
for p in $EXTRA_PACKAGES; do [[ "$p" =~ ^[a-z0-9][a-z0-9.+-]*$ ]] || die "tracegate-remote-extra-packages: $p"; done
if [ -n "$NODE_VERSION" ]; then
  [[ "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "tracegate-remote-node-version: e.g. 22.13.1"
  [[ "$NODE_SHA256" =~ ^[a-f0-9]{64}$ ]] || die "tracegate-remote-node-sha256: the tarball's sha256 (SHASUMS256.txt)"
fi

# Provision again only when the configuration or the payload changes: a new payload
# needs a metadata update and a restart, nothing else (every step is idempotent).
KEY="gce-1:$PAYLOAD_SHA:$PROVISION_SHA:$EXPECT_POLICY:$RUNNER_ID:$CI_USER:$GATE_SPEC:$GATE_ENV_JSON:$MAX_GATE_MIN:$NODE_VERSION:$EXTRA_PACKAGES:$IDLE_MIN:$AUTO_UPGRADES:$SETUP_SHA"
if [ "$(cat "$TGR_STATE/provisioned-version" 2>/dev/null)" != "$KEY" ]; then
  # shellcheck disable=SC2086
  tgr_install_base_packages $EXTRA_PACKAGES
  if [ -n "$NODE_VERSION" ] && [ "$("$PINNED_NODE" --version 2>/dev/null)" != "v$NODE_VERSION" ]; then
    tgr_install_node "$NODE_VERSION" "$NODE_SHA256"
  fi
  NODE="$( [ -n "$NODE_VERSION" ] && echo "$PINNED_NODE" || command -v node || true)"
  [ -n "$NODE" ] && [ "$("$NODE" -p 'process.versions.node.split(".")[0] >= 22')" = true ] \
    || die "Node >= 22 is required (set tracegate-remote-node-version and -node-sha256)"
  tgr_create_ci_user
  if [ -n "$SETUP_SHA" ]; then CI_USER="$CI_USER" bash "$WORK/setup.sh" || die "the project's setup script failed"; fi

  md tracegate-remote-payload-b64 | base64 -d > "$WORK/payload.tgz"
  sha_ok "$PAYLOAD_SHA" "$WORK/payload.tgz" || die "the payload does not match tracegate-remote-payload-sha"
  install -d -m 700 "$WORK/payload" && tar -xzf "$WORK/payload.tgz" -C "$WORK/payload"
  POLICY="$(tgr_install_payload "$WORK/payload" "$NODE")"
  [ "$POLICY" = "$EXPECT_POLICY" ] || die "the installed payload's policy pin is ${POLICY:0:12}, expected ${EXPECT_POLICY:0:12}"
  tgr_write_worker_json "$RUNNER_ID" "$POLICY" "$NODE" "$GATE_SPEC" "$GATE_ENV_JSON" "$MAX_GATE_MIN" systemd-run
  tgr_write_recover_unit "$NODE"

  # Power off after IDLE_MIN minutes with no gate unit, no worker or runner process
  # and no SSH session of the gate account. Fail closed: only a positive "nothing is
  # running" counts as idle; a failed query is busy (a gate must never be powered off
  # under it). A guest poweroff is a GCE stop: no CPU charge while stopped.
  cat > "$SBIN/tracegate-remote-idle" <<EOF
#!/bin/bash
STAMP="\${TRACEGATE_IDLE_STAMP:-/run/tracegate-remote-idle-since}"
busy=0
units=\$(systemctl --machine=$CI_USER@ --user list-units --state=active --no-legend 'tracegate-gate-*' 2>/dev/null) || busy=1
[ -n "\$units" ] && busy=1
pgrep -u $CI_USER -f 'tracegate-remote/main\\.mjs' >/dev/null && busy=1
pgrep -u $CI_USER -f '^sshd' >/dev/null && busy=1
if [ "\$busy" = 1 ] || [ ! -f "\$STAMP" ]; then date +%s > "\$STAMP"; exit 0; fi
[ \$(( \$(date +%s) - \$(cat "\$STAMP") )) -ge $((IDLE_MIN * 60)) ] && systemctl poweroff
exit 0
EOF
  chmod 755 "$SBIN/tracegate-remote-idle"
  printf '[Unit]\nDescription=Tracegate remote gate: idle poweroff check\n[Service]\nType=oneshot\nExecStart=%s/tracegate-remote-idle\n' "$SBIN" > "$UNITS_DIR/tracegate-remote-idle.service"
  printf '[Unit]\nDescription=Tracegate remote gate: idle poweroff timer\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=1min\n[Install]\nWantedBy=timers.target\n' > "$UNITS_DIR/tracegate-remote-idle.timer"
  systemctl daemon-reload
  systemctl enable tracegate-remote-recover.service tracegate-remote-idle.timer

  install -d -m 700 "$TGR_STATE" && echo "$KEY" > "$TGR_STATE/provisioned-version" && echo "$POLICY" > "$TGR_STATE/policy"
fi

# Every boot: the listed keys, one forced command, from the IAP range only.
tgr_write_sshd "$IAP_RANGE" "$CLIENT_KEY"
rm -f "$SSH_DIR/sshd_config.d/01-tracegate-remote-port.conf"
sshd -t
systemctl disable --now ssh.socket 2>/dev/null || true
systemctl enable ssh.service
systemctl restart ssh.service
systemctl start tracegate-remote-idle.timer
curl -fsS -X PUT -H 'Metadata-Flavor: Google' --data "$(cut -d' ' -f1,2 "$SSH_DIR/ssh_host_ed25519_key.pub")" \
  "$MD/guest-attributes/tracegate-remote/host-key"
echo "tracegate gce-startup: ready (runner $RUNNER_ID, policy ${EXPECT_POLICY:0:12})"
