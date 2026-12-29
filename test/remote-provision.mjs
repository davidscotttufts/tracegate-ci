import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The provider-neutral worker provisioning script. Nothing here changes the
// machine: it checks the script parses, that sourcing it as a library (a cloud
// provider's boot script does this) defines the steps and runs none of them, and
// that it refuses to run without root or a config. The steps themselves need a
// disposable Debian/Ubuntu host (docs/remote-gate.md).
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'remote-provision.sh');
const bash = (args, env = {}) => spawnSync('bash', args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } });

test('the script parses', () => assert.equal(bash(['-n', SCRIPT]).status, 0));

test('as a library it defines every step and runs nothing', () => {
  const r = bash(['-c', `TRACEGATE_REMOTE_PROVISION_LIB=1 . "${SCRIPT}" && declare -F | awk '{print $3}' | grep '^tgr_'`]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n').sort(), ['tgr_create_ci_user', 'tgr_install_base_packages', 'tgr_install_node',
    'tgr_install_payload', 'tgr_write_recover_unit', 'tgr_write_sshd', 'tgr_write_worker_json']);
});

test('it refuses without a config, and without root', { skip: process.getuid?.() === 0 && 'running as root' }, () => {
  let r = bash([SCRIPT]);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /usage: sudo tracegate remote install-worker/);
  const dir = mkdtempSync(join(tmpdir(), 'tg-provision-'));
  try {
    writeFileSync(join(dir, 'conf'), 'RUNNER_ID=x\n');
    r = bash([SCRIPT, join(dir, 'conf')]);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /run as root/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the forced command and sshd rules: one key, one command, one source range, keys only from /etc', () => {
  const text = spawnSync('cat', [SCRIPT], { encoding: 'utf8' }).stdout;
  assert.match(text, /restrict,command="%s",from="%s" %s/);
  assert.match(text, /AuthorizedKeysFile \/etc\/ssh\/authorized_keys\/%u/);
  for (const rule of ['PasswordAuthentication no', 'PermitRootLogin no', 'PermitTTY no', 'DisableForwarding yes', 'HostKeyAlgorithms ssh-ed25519']) {
    assert(text.includes(rule), rule);
  }
});
