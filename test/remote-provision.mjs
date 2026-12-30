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
  assert.deepEqual(r.stdout.trim().split('\n').sort(), ['tgr_authorized_keys', 'tgr_create_ci_user', 'tgr_install_base_packages', 'tgr_install_node',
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
  assert.match(text, /AuthorizedKeysFile \/etc\/ssh\/authorized_keys\/%u/);
  for (const rule of ['PasswordAuthentication no', 'PermitRootLogin no', 'PermitTTY no', 'DisableForwarding yes', 'HostKeyAlgorithms ssh-ed25519']) {
    assert(text.includes(rule), rule);
  }
});

test('authorized_keys: every client key line carries the forced command and the source range; a bad line refuses all', () => {
  const run = (keys) => bash(['-c', `TRACEGATE_REMOTE_PROVISION_LIB=1 . "${SCRIPT}" && tgr_authorized_keys 10.0.0.0/8 "$KEYS"`], { KEYS: keys });
  const pre = 'restrict,command="/usr/local/libexec/tracegate-remote-worker",from="10.0.0.0/8" ';
  assert.equal(run('ssh-ed25519 AAAA a@one').stdout, `${pre}ssh-ed25519 AAAA a@one\n`);
  const two = run('ssh-ed25519 AAAA a@one\r\n\nssh-ed25519 BBBB b@two\n');
  assert.equal(two.status, 0, two.stderr);
  assert.equal(two.stdout, `${pre}ssh-ed25519 AAAA a@one\n${pre}ssh-ed25519 BBBB b@two\n`, 'no key is written without its restrictions');
  for (const bad of ['', '\n \n', 'ssh-rsa AAAA', 'ssh-ed25519 AAAA a\nssh-rsa BBBB b', 'ssh-ed25519 AAAA a\ncommand="id" ssh-ed25519 BBBB b', 'ssh-ed25519 AAAA "x"',
    '# ssh-ed25519 AAAA a', '#ssh-ed25519 AAAA a\nssh-ed25519 BBBB b', 'command="id" ssh-ed25519 AAAA a', 'no-pty ssh-ed25519 AAAA a',
    ' ssh-ed25519 AAAA a', '\tssh-ed25519 AAAA a', 'ssh-ed25519\tAAAA a', 'ssh-ed25519  AAAA a', 'ssh-ed25519', 'ssh-ed25519 AAAA!',
    'ssh-ed25519 AAAA a\rssh-ed25519 BBBB b', 'ssh-ed25519 AAAA a\r\r\nssh-ed25519 BBBB b', 'ssh-ed25519 AAAA a\tb', 'ssh-ed25519 AAAA a\x1bb',
    'ssh-ed25519 AAAA a\n\\', 'cert-authority ssh-ed25519 AAAA a', 'ssh-ed25519-cert-v01@example.com AAAA a']) {
    const r = run(bad);
    assert.notEqual(r.status, 0, JSON.stringify(bad)); assert.equal(r.stdout, '', JSON.stringify(bad));
  }
});

test('authorized_keys: whatever the text, every line written is one restricted key', () => {
  const parts = ['ssh-ed25519 AAAA', 'ssh-ed25519', 'AAAA', ' ', '\t', '\r', '\n', '\r\n', '#', '"', '\\', ',', 'command="id"', 'no-pty', '%s', '$(id)', '`id`', '=', 'a@one', '\u00e9', '\u2028'];
  let seed = 7; const pick = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const texts = Array.from({ length: 300 }, () => {
    let s = pick(2) ? 'ssh-ed25519 AAAA a@one' : '';
    for (let i = pick(8); i >= 0; i--) s += pick(3) ? parts[pick(parts.length)] : '\nssh-ed25519 BBBB b@two';
    return s;
  });
  // One bash for all of them: NUL-separated in, a marked block per text out.
  const r = spawnSync('bash', ['-c', `TRACEGATE_REMOTE_PROVISION_LIB=1 . "${SCRIPT}"; while IFS= read -r -d '' k; do if o="$(tgr_authorized_keys 10.0.0.0/8 "$k" 2>/dev/null)"; then printf 'OK\\n%s\\0' "$o"; else printf 'NO\\n%s\\0' "$o"; fi; done`],
    { input: texts.map((s) => `${s}\0`).join(''), encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() } });
  const blocks = r.stdout.split('\0').slice(0, -1);
  assert.equal(blocks.length, texts.length, r.stderr);
  const line = /^restrict,command="\/usr\/local\/libexec\/tracegate-remote-worker",from="10\.0\.0\.0\/8" ssh-ed25519 [A-Za-z0-9+/]+=*( [^"]*)?$/;
  let ok = 0;
  blocks.forEach((b, i) => {
    if (b.startsWith('NO\n')) { assert.equal(b, 'NO\n', JSON.stringify(texts[i])); return; }
    ok++;
    for (const l of b.slice(3).split('\n')) assert.match(l, line, JSON.stringify(texts[i]));
  });
  assert(ok > 20 && ok < texts.length - 20, `both outcomes are exercised (${ok} accepted)`);
});
