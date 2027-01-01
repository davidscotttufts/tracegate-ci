// `tracegate deploy …` (docs/guide.md#deploy-devices, docs/design/deploy-device.md).
//
//   run <project> [--sha s] [--wait-min n] [--json] [-- <allowed args>]   on the deploy device
//   listen [--once] [--catch-up] [--wait-min n] [--print-unit]           on the deploy device
//   doctor [<project>] [--json]                                          on the deploy device
//   request <project> --to <device>       anyone: a bus note "look at <project>'s tip now"
//   policy show [<project>] [--json] | policy set <project> auto|ask|off [--key f] [--reason r]
//   policy cosign <project> [--key f]                              a person adds their signature
//   approve <project> <sha> [--ttl 2h] [--key f] [--reason r]      a person, with a security key
//   approvals [--json]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EX, RoleError } from '../role/index.mjs';
import { applyMachineEnv, configPath, loadDeployConfig } from './config.mjs';
import { deviceMode } from './state.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const VALUED = new Set(['sha', 'wait-min', 'to', 'key', 'reason', 'ttl', 'user']);
const USAGE = `usage: tracegate deploy run <project> [--sha s] [--wait-min n] [--json] [-- <allowed args>]
       | listen [--once] [--catch-up] [--wait-min n] [--print-unit] | doctor [<project>] [--json]
       | request <project> --to <device>
       | policy show [<project>] | policy set <project> auto|ask|off [--key f] [--reason r] | policy cosign <project> [--key f]
       | approve <project> <sha> [--ttl 2h] [--key f] [--reason r] | approvals [--json]
       | signers show [--json] | signers pin <login>… | signers pin --all`;

function words(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (a.startsWith('--')) { if (!a.includes('=') && VALUED.has(a.slice(2))) i++; continue; }
    out.push(a);
  }
  return out;
}

/** `argv` is everything after `deploy`; `rest` is what followed a bare `--`. */
export async function deployCli(argv, o, rest = []) {
  const [sub, ...w] = words(argv);
  // Numeric flags: a number above zero, or a refusal (never NaN read as "no wait").
  for (const k of ['wait-min']) {
    if (o[k] === undefined) continue;
    const n = Number(o[k]);
    if (o[k] === true || !Number.isFinite(n) || n <= 0) { console.error(`tracegate deploy: --${k} must be a number above 0 (got ${JSON.stringify(o[k])})`); return 2; }
  }
  const waitMin = o['wait-min'] === undefined ? 0 : Number(o['wait-min']);
  // On a deploy device, its own store, bus and name apply to every subcommand.
  try { applyMachineEnv(loadDeployConfig({ required: false })); } catch { /* run/doctor report it */ }
  try {
    if (sub === 'run') {
      if (!w[0]) { console.error(USAGE); return 2; }
      const { runDeploy } = await import('./run.mjs');
      const r = await runDeploy(w[0], { sha: o.sha && o.sha !== true ? String(o.sha) : null, args: rest, waitMin });
      if (o.json) console.log(JSON.stringify(r, null, 2));
      else console.error(`tracegate deploy: ${r.project} ${r.verdict}${r.commit ? ` ${r.commit.slice(0, 12)}` : ''} (exit ${r.exitCode})${r.why ? `: ${r.why}` : ''}`);
      return r.exitCode;
    }
    if (sub === 'listen') {
      const l = await import('./listen.mjs');
      if (o['print-unit']) { console.log(l.systemdUnit({ cli: CLI, user: o.user && o.user !== true ? o.user : undefined, config: configPath(), cfg: loadDeployConfig({ required: false }) })); return 0; }
      return await l.listen({ ...o, waitMin });
    }
    if (sub === 'doctor') return (await import('./doctor.mjs')).doctor(w[0], o);
    if (sub === 'request') { const e = (await import('./listen.mjs')).request(w[0], o); console.log(`tracegate deploy: asked ${e.to} to look at ${w[0]}'s tip (a request, never an approval)`); return 0; }
    const pol = await import('./policy.mjs');
    if (sub === 'policy' && (w[0] === 'show' || w[0] === undefined)) {
      const p = pol.readPolicy();
      const cfg = loadDeployConfig({ required: false });
      const names = w[1] ? [w[1]] : Object.keys(p.projects).sort();
      const rows = names.map((n) => ({ project: n, stored: p.projects[n]?.mode ?? null, by: p.projects[n]?.updatedBy ?? null, at: p.projects[n]?.updatedAt ?? null,
        cosignedBy: (p.projects[n]?.cosigns ?? []).map((c) => c?.by).filter(Boolean),
        ...(cfg ? { here: deviceMode(cfg, n, p) } : {}) }));
      if (o.json) console.log(JSON.stringify(rows, null, 2));
      else if (!rows.length) console.log(`no deploy policy is set: every project is ${pol.DEFAULT_MODE}`);
      else for (const r of rows) console.log(`${r.project.padEnd(20)} ${String(r.stored ?? pol.DEFAULT_MODE).padEnd(5)} ${r.by ? `set by ${r.by} at ${r.at}` : '(default)'}${r.here ? `; on this device: ${r.here.mode}${r.here.why ? ` (${r.here.why})` : ''}` : ''}`);
      return 0;
    }
    if (sub === 'policy' && w[0] === 'set') {
      const p = pol.setPolicy(w[1], w[2], o);
      console.log(`tracegate deploy: ${w[1]} is ${p.projects[w[1]].mode} (signed)`);
      return 0;
    }
    if (sub === 'policy' && w[0] === 'cosign') {
      const p = pol.cosignPolicy(w[1], o);
      const e = p.projects[w[1]];
      console.log(`tracegate deploy: co-signed ${w[1]}'s policy (${e.mode}); ${(e.cosigns ?? []).length} co-signature(s). It counts on devices that accept you as a policy signer`);
      return 0;
    }
    if (sub === 'approve') {
      const a = pol.approve(w[0], w[1], o);
      console.log(`tracegate deploy: approved ${a.project} ${a.sha} until ${a.expiresAt} (signed; one deploy, this commit only)`);
      return 0;
    }
    if (sub === 'signers') {
      // GitHub signers: show what is pinned, or (a person) pin what GitHub lists now.
      const gs = await import('./github-signers.mjs');
      const cfg = loadDeployConfig();
      if (w[0] === 'pin') {
        const logins = o.all ? gs.githubLogins(cfg.trust) : w.slice(1);
        if (!logins.length) { console.error('tracegate deploy: signers pin <login>… | --all'); return 2; }
        for (const r of gs.pinSigners(cfg, logins)) console.log(`tracegate deploy: pinned ${r.keys.length} signing key(s) for ${r.login}@github${r.keys.length ? `: ${r.keys.map((k) => k.fingerprint).join(', ')}` : ''}`);
        return 0;
      }
      if (w[0] === 'show' || w[0] === undefined) {
        gs.refreshPins(cfg, { maxAgeMs: 0 });
        const pins = gs.showPins(cfg);
        const rows = gs.githubLogins(cfg.trust).map((l) => ({ login: l, ...(pins[l] ?? { keys: [], pending: [], status: 'never read' }) }));
        if (o.json) console.log(JSON.stringify(rows, null, 2));
        else if (!rows.length) console.log('no GitHub signers in deploy.json ("deployers": { "approvalSigners": ["github:<login>"] })');
        else for (const r of rows) console.log(`${r.login}@github  ${r.status}  ${r.keys.length} pinned${r.keys.length ? ` (${r.keys.map((k) => k.fingerprint).join(', ')})` : ''}${r.pending?.length ? `, ${r.pending.length} new on GitHub, not pinned` : ''}${r.removed?.length ? `, ${r.removed.length} removed on GitHub` : ''}${r.why ? ` [${r.why}]` : ''}`);
        return 0;
      }
    }
    if (sub === 'approvals') {
      const a = pol.readApprovals();
      if (o.json) console.log(JSON.stringify(a.approvals.map(({ signature, payload, ...x }) => x), null, 2));
      else for (const x of a.approvals) console.log(`${x.project.padEnd(20)} ${x.sha.slice(0, 12)} until ${x.expiresAt}${x.usedAt ? ` used ${x.usedAt} by ${x.usedBy}` : ''}  by ${x.by}`);
      return 0;
    }
    console.error(USAGE);
    return 2;
  } catch (e) {
    if (e instanceof RoleError) { console.error(`tracegate deploy: ${e.message}`); return e.exitCode; }
    console.error(`tracegate deploy: ${e.message}`);
    return e.exitCode ?? EX.USAGE;
  }
}
