import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildPayloadFromDir, payloadSha256 } from '../src/remote/payload.mjs';

// The GCE boot script (src/remote/providers/gce-startup.sh), traced. It runs here as
// an ordinary user with every system command stubbed: metadata comes from a fake
// curl, systemctl/sshd only record, and the provisioning library it downloads is a
// RECORDING stand-in for src/remote-provision.sh (served, like the real one, as
// metadata and checked against its sha256). The real library's steps are covered by
// test/remote-provision.mjs; here the point is the boot script's own rules: what it
// verifies before it sources or installs anything, the order, that it provisions
// once per configuration, that sshd takes the key from the IAP range only, that the
// host key is published, and the idle poweroff's fail-closed rule.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'src', 'remote', 'providers', 'gce-startup.sh');
const REAL_LIB = join(ROOT, 'src', 'remote-provision.sh');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const CLIENT_KEY = `ssh-ed25519 ${Buffer.alloc(51, 3).toString('base64')}`;
const HOST_KEY = `ssh-ed25519 ${Buffer.alloc(51, 4).toString('base64')}`;

function fixture() {
  const t = mkdtempSync(join(tmpdir(), 'tg-gce-boot-')); chmodSync(t, 0o700);
  const d = (p) => { mkdirSync(join(t, p), { recursive: true }); return join(t, p); };
  const [stubs, md, units, sbin, ssh, state] = ['stubs', 'md', 'units', 'sbin', 'ssh', 'state'].map(d);
  const trace = join(t, 'trace');
  writeFileSync(join(ssh, 'ssh_host_ed25519_key.pub'), `${HOST_KEY} root@vm\n`);
  const rec = (name) => `#!/bin/bash\necho "${name} $*" >> "${trace}"\n`;
  for (const c of ['systemctl', 'sshd']) { writeFileSync(join(stubs, c), rec(c)); chmodSync(join(stubs, c), 0o755); }
  // The fake metadata server: GET attributes/<key> from files; PUT guest attributes is recorded.
  writeFileSync(join(stubs, 'curl'), `#!/bin/bash
put=0; data=""; url=""
while [ $# -gt 0 ]; do case "$1" in -X) [ "$2" = PUT ] && put=1; shift;; --data) data="$2"; shift;; -H) shift;; -*) ;; *) url="$1";; esac; shift; done
if [ $put = 1 ]; then echo "PUT \${url#*/instance/} $data" >> "${trace}"; exit 0; fi
k="\${url##*/attributes/}"; [ -f "${md}/$k" ] || exit 22; cat "${md}/$k"
`);
  chmodSync(join(stubs, 'curl'), 0o755);
  // The recording stand-in for remote-provision.sh in library mode.
  const lib = `# stand-in for src/remote-provision.sh (library mode)
TGR_STATE="${state}"; CI_USER="\${CI_USER:-ci}"
for f in tgr_install_base_packages tgr_install_node tgr_create_ci_user tgr_write_worker_json tgr_write_recover_unit tgr_write_sshd; do
  eval "$f() { echo \\"$f \\$*\\" >> \\"${trace}\\"; }"
done
${/^tgr_authorized_keys\(\) \{[\s\S]*?^\}/m.exec(readFileSync(REAL_LIB, 'utf8'))[0]}
TGR_WRAPPER=/usr/local/libexec/tracegate-remote-worker
tgr_install_payload() { echo "tgr_install_payload $(ls "$1" | tr '\\n' ' ')$2" >> "${trace}"; printf '%s' "$STUB_POLICY"; }
if [ "\${TRACEGATE_REMOTE_PROVISION_LIB:-}" = 1 ]; then return 0; fi
echo "stand-in sourced without library mode" >> "${trace}"; exit 9
`;
  const tgz = buildPayloadFromDir();
  const meta = {
    'tracegate-remote-provision-b64': Buffer.from(lib).toString('base64'),
    'tracegate-remote-provision-sha': sha(Buffer.from(lib)),
    'tracegate-remote-payload-b64': tgz.toString('base64'),
    'tracegate-remote-payload-sha': sha(tgz),
    'tracegate-remote-policy-sha': payloadSha256(),
    'tracegate-remote-runner-id': 'gce-gate',
    'tracegate-remote-client-key': CLIENT_KEY,
    'tracegate-remote-gate-spec': '{"install":[{"run":"npm ci","cwd":"."}],"command":{"run":"npm test","cwd":"."},"evidenceFile":null}',
    'tracegate-remote-node-version': process.versions.node,
    'tracegate-remote-node-sha256': 'c'.repeat(64),
    'tracegate-remote-extra-packages': 'jq rsync',
    'tracegate-remote-retire': 'old-idle.timer old-recover.service',
  };
  const setMd = (m) => { rmSync(md, { recursive: true, force: true }); mkdirSync(md); for (const [k, v] of Object.entries(m)) if (v !== undefined) writeFileSync(join(md, k), v); };
  setMd(meta);
  const boot = (env = {}) => {
    rmSync(trace, { force: true });
    const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: {
      PATH: `${stubs}:/usr/bin:/bin:/usr/sbin:/sbin`, STUB_POLICY: payloadSha256(),
      TRACEGATE_GCE_METADATA_URL: 'http://metadata.test/computeMetadata/v1/instance', TRACEGATE_GCE_UNITS_DIR: units,
      TRACEGATE_GCE_SBIN: sbin, TRACEGATE_GCE_NODE: process.execPath, TRACEGATE_GCE_SSH_DIR: ssh, ...env } });
    return { status: r.status, stderr: r.stderr, lines: existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [] };
  };
  return { t, meta, setMd, boot, units, sbin, state, stubs, trace, cleanup: () => rmSync(t, { recursive: true, force: true }) };
}
const first = (lines, re) => lines.findIndex((l) => re.test(l));

test('the script parses, and every tgr_* step it calls is one the real library defines', () => {
  assert.equal(spawnSync('bash', ['-n', SCRIPT]).status, 0);
  const defined = spawnSync('bash', ['-c', `TRACEGATE_REMOTE_PROVISION_LIB=1 . "${REAL_LIB}" && declare -F | awk '{print $3}'`], { encoding: 'utf8' }).stdout.split('\n');
  const called = [...new Set(readFileSync(SCRIPT, 'utf8').match(/\btgr_[a-z_]+/g))];
  assert(called.length >= 7, called.join(' '));
  for (const f of called) assert(defined.includes(f), `${f} is not defined by src/remote-provision.sh`);
});

test('first boot: retire, then provision in order, then sshd from the IAP range, then the host key', () => {
  const f = fixture();
  try {
    const { status, stderr, lines } = f.boot();
    assert.equal(status, 0, stderr);
    const order = [/^systemctl disable --now old-idle\.timer$/, /^systemctl disable --now old-recover\.service$/,
      /^tgr_install_base_packages jq rsync$/, /^tgr_create_ci_user\s*$/, /^tgr_install_payload .*\bmain\.mjs\b.* /,
      new RegExp(`^tgr_write_worker_json gce-gate ${payloadSha256()} ${process.execPath.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')} \\{"install".* \\{\\} 120 systemd-run$`),
      /^tgr_write_recover_unit /, /^systemctl daemon-reload$/, /^systemctl enable tracegate-remote-recover\.service tracegate-remote-idle\.timer$/,
      new RegExp(`^tgr_write_sshd 35\\.235\\.240\\.0/20 ${CLIENT_KEY.replace(/[+/]/g, '\\$&')}$`), /^sshd -t$/, /^systemctl restart ssh\.service$/,
      /^systemctl start tracegate-remote-idle\.timer$/, new RegExp(`^PUT guest-attributes/tracegate-remote/host-key ${HOST_KEY.replace(/[+/]/g, '\\$&')}$`)];
    const at = order.map((re) => first(lines, re));
    assert(at.every((i) => i >= 0), `missing step ${order[at.indexOf(-1)]}\n${lines.join('\n')}`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, `out of order:\n${lines.join('\n')}`);
    assert.equal(first(lines, /^tgr_install_node/), -1, 'the pinned Node is already installed');
    assert.equal(lines.filter((l) => l.startsWith('tgr_write_sshd')).length, 1, 'one sshd source range');
    assert(existsSync(join(f.state, 'provisioned-version')));
    assert.equal(readFileSync(join(f.state, 'policy'), 'utf8').trim(), payloadSha256());
    const idle = readFileSync(join(f.sbin, 'tracegate-remote-idle'), 'utf8');
    assert.match(idle, /-ge 900 \] && systemctl poweroff/);
    assert.match(readFileSync(join(f.units, 'tracegate-remote-idle.timer'), 'utf8'), /OnUnitActiveSec=1min/);
  } finally { f.cleanup(); }
});

test('later boots with the same metadata only re-assert sshd and the host key; a new payload provisions again', () => {
  const f = fixture();
  try {
    assert.equal(f.boot().status, 0);
    let { status, lines } = f.boot();
    assert.equal(status, 0);
    assert.equal(first(lines, /^tgr_(install|create|write_worker)/), -1, lines.join('\n'));
    assert.notEqual(first(lines, /^tgr_write_sshd 35\.235\.240\.0\/20 /), -1);
    assert.notEqual(first(lines, /^PUT guest-attributes\/tracegate-remote\/host-key /), -1);

    f.setMd({ ...f.meta, 'tracegate-remote-node-version': '22.99.0' });
    ({ status, lines } = f.boot());
    assert.equal(status, 0);
    assert.notEqual(first(lines, /^tgr_install_node 22\.99\.0 c{64}$/), -1, 'a changed Node version provisions again, and installs it');
  } finally { f.cleanup(); }
});

test('the project setup script: checked, run once as part of provisioning, run again when it changes; a failure stops before sshd', () => {
  const f = fixture();
  const setup = (text) => ({ 'tracegate-remote-setup-b64': Buffer.from(text).toString('base64'), 'tracegate-remote-setup-sha': sha(Buffer.from(text)) });
  try {
    f.setMd({ ...f.meta, ...setup(`echo "setup one $CI_USER" >> "${f.trace}"\n`) });
    let { status, stderr, lines } = f.boot();
    assert.equal(status, 0, stderr);
    assert(first(lines, /^tgr_create_ci_user/) < first(lines, /^setup one ci$/) && first(lines, /^setup one ci$/) < first(lines, /^tgr_install_payload/), lines.join('\n'));
    ({ lines } = f.boot());
    assert.equal(first(lines, /^setup/), -1, 'not at every boot');
    f.setMd({ ...f.meta, ...setup(`echo "setup two" >> "${f.trace}"\n`) });
    ({ lines } = f.boot());
    assert.notEqual(first(lines, /^setup two$/), -1, 'a changed script provisions again');
    f.setMd({ ...f.meta, ...setup('exit 4\n') });
    ({ status, stderr, lines } = f.boot());
    assert.notEqual(status, 0); assert.match(stderr, /setup script failed/); assert.equal(first(lines, /^tgr_write_sshd/), -1);
    f.setMd({ ...f.meta, ...setup('true\n'), 'tracegate-remote-setup-sha': 'd'.repeat(64) });
    ({ status, stderr, lines } = f.boot());
    assert.notEqual(status, 0); assert.match(stderr, /setup script does not match/); assert.equal(first(lines, /^tgr_install/), -1);
    f.setMd({ ...f.meta, ...setup('true\n'), 'tracegate-remote-setup-sha': '' });
    ({ status, stderr, lines } = f.boot());
    assert.notEqual(status, 0); assert.match(stderr, /setup-b64 needs/); assert.equal(first(lines, /^tgr_install/), -1);
  } finally { f.cleanup(); }
});

test('refusals: a library, payload or policy that does not match, and bad inputs, stop before sshd and leave no state', () => {
  const cases = [
    [{ 'tracegate-remote-provision-sha': 'd'.repeat(64) }, {}, /remote-provision\.sh does not match/],
    [{ 'tracegate-remote-payload-sha': 'd'.repeat(64) }, {}, /the payload does not match/],
    [{}, { STUB_POLICY: 'e'.repeat(64) }, /policy pin is eeeeeeeeeeee, expected/],
    [{ 'tracegate-remote-client-key': 'ssh-rsa AAAA' }, {}, /client-key: ssh-ed25519 public keys, one per line/],
    [{ 'tracegate-remote-client-key': `${CLIENT_KEY} a\nssh-rsa AAAA b` }, {}, /client-key: ssh-ed25519 public keys, one per line/],
    [{ 'tracegate-remote-retire': 'evil;id.timer' }, {}, /not a unit name/],
    [{ 'tracegate-remote-runner-id': undefined }, {}, /^/],
    [{ 'tracegate-remote-idle-min': '1' }, {}, /idle-min/],
    [{ 'tracegate-remote-extra-packages': 'jq;rm' }, {}, /extra-packages/],
  ];
  for (const [md, env, re] of cases) {
    const f = fixture();
    try {
      f.setMd({ ...f.meta, ...md });
      const { status, stderr, lines } = f.boot(env);
      assert.notEqual(status, 0, `${JSON.stringify(md)} ${JSON.stringify(env)}: must refuse`);
      assert.match(stderr, re);
      assert.equal(first(lines, /^tgr_write_(sshd|worker_json)/), -1, `${JSON.stringify(md)}: nothing written:\n${lines.join('\n')}`);
      assert.equal(first(lines, /^PUT /), -1);
      assert(!existsSync(join(f.state, 'provisioned-version')));
    } finally { f.cleanup(); }
  }
});

test('idle poweroff: only a positive "nothing is running" for the whole window powers off; a failed query is busy', () => {
  const f = fixture();
  try {
    assert.equal(f.boot().status, 0);
    const idle = join(f.sbin, 'tracegate-remote-idle');
    const stamp = join(f.t, 'idle-since');
    writeFileSync(join(f.stubs, 'systemctl'), `#!/bin/bash
echo "systemctl $*" >> "${f.trace}"
if [ "$1" = --machine=ci@ ]; then [ "\${SYSTEMCTL_FAIL:-0}" = 1 ] && exit 1; printf '%s' "\${UNITS:-}"; fi
exit 0
`);
    writeFileSync(join(f.stubs, 'pgrep'), `#!/bin/bash
for a in "$@"; do last="$a"; done
[ -n "\${PGREP_MATCH:-}" ] && [ "$last" = "$PGREP_MATCH" ] && exit 0
exit 1
`);
    chmodSync(join(f.stubs, 'pgrep'), 0o755);
    const run = (env, sinceSecAgo) => {
      if (sinceSecAgo === null) rmSync(stamp, { force: true });
      else writeFileSync(stamp, `${Math.floor(Date.now() / 1000) - sinceSecAgo}\n`);
      rmSync(f.trace, { force: true });
      const r = spawnSync('bash', [idle], { encoding: 'utf8', env: { PATH: `${f.stubs}:/usr/bin:/bin`, TRACEGATE_IDLE_STAMP: stamp, ...env } });
      assert.equal(r.status, 0, r.stderr);
      const off = existsSync(f.trace) && readFileSync(f.trace, 'utf8').includes('systemctl poweroff');
      return { off, since: Number(readFileSync(stamp, 'utf8')) };
    };
    const now = () => Math.floor(Date.now() / 1000);
    assert.equal(run({}, 901).off, true, 'idle for 15 min: power off');
    assert.equal(run({}, 600).off, false, 'idle for 10 min: not yet');
    assert.equal(run({}, null).off, false, 'no stamp yet (just booted): start the window');
    for (const env of [{ UNITS: 'tracegate-gate-abc.service loaded active running' }, { SYSTEMCTL_FAIL: '1' },
      { PGREP_MATCH: 'tracegate-remote/main\\.mjs' }, { PGREP_MATCH: '^sshd' }]) {
      const r = run(env, 5000);
      assert.equal(r.off, false, `busy: ${JSON.stringify(env)}`);
      assert(r.since >= now() - 2, `busy restarts the idle window: ${JSON.stringify(env)}`);
    }
  } finally { f.cleanup(); }
});
