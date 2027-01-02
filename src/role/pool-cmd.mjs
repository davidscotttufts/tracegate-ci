// `tracegate pool …`: the devices in the pool and their capabilities (pool.mjs).
import { EX, settings } from './index.mjs';
import { doctor } from '../deploy/doctor.mjs';
import { describePeers, positionals, print, removePoolDevice, run, setPoolDevice, setPoolSetting, snapshot } from './pool-cli.mjs';
import { approve, join } from './pool-join.mjs';

/** `tracegate pool show | set peers equal | unset peers | join --capabilities c | approve <device> | device set <name> --capabilities c | device remove <name>`. */
export function poolCli(sub, argv, o = {}) {
  const words = positionals(argv);
  return run(() => {
    if (sub === 'show' || sub === undefined) { print(snapshot(o), { json: o.json }); return EX.OK; }
    if (sub === 'join') {
      const r = join(o);
      if (o.json) { console.log(JSON.stringify(r, null, 2)); return EX.OK; }
      if (r.deployConfig && !o['no-doctor']) { console.log('\ntracegate deploy doctor:'); doctor(undefined, {}); }
      return EX.OK;
    }
    if (sub === 'approve') {
      const r = approve(words[1], o);
      if (r.payload) return EX.OK;
      console.log(`${r.device.name}: approved with ${r.device.capabilities.join(', ') || 'no capabilities'} (signed by ${r.device.admit.by}). Each device it deploys from checks that signature against its own approvers.`);
      return EX.OK;
    }
    if (sub === 'device' && words[1] === 'set') { const { pool } = setPoolDevice(words[2], o); const k = Object.keys(pool.devices).find((x) => x.toLowerCase() === String(words[2]).toLowerCase()); console.log(`${k}: ${pool.devices[k].capabilities.join(', ') || 'no capabilities'}`); return EX.OK; }
    if (sub === 'set') { const { pool } = setPoolSetting(words[1], words[2], o); console.log(describePeers(pool.settings)); return EX.OK; }
    if (sub === 'unset') { const { pool } = setPoolSetting(words[1], null, o); console.log(describePeers(pool.settings)); return EX.OK; }
    if (sub === 'device' && words[1] === 'remove') { removePoolDevice(words[2], o); console.log(`${words[2]}: removed from the pool`); return EX.OK; }
    console.error('usage: tracegate pool show [--json] | join --capabilities gate,deploy [--kind k] [--note n] [--skip-github] [--no-doctor] | approve <device> [--key ~/.ssh/id_ed25519] [--signature file] [--print-payload] | device set <name> --capabilities gate,deploy|none [--kind k] [--note n] | device remove <name> [--reason "…"] | set peers equal [--reason "…"] | unset peers [--reason "…"]');
    return EX.USAGE;
  });
}
