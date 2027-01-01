// `tracegate pool …`: the devices in the pool and their capabilities (pool.mjs).
import { EX, settings } from './index.mjs';
import { positionals, print, removePoolDevice, run, setPoolDevice, snapshot } from './pool-cli.mjs';

/** `tracegate pool show | who | listen [--install|--uninstall|--status] | join --capabilities c | device set <name> --capabilities c | device remove <name>`. */
export function poolCli(sub, argv, o = {}) {
  const words = positionals(argv);
  if (sub === 'listen') {
    return import('./pool-listen.mjs').then((m) => {
      const action = o.install ? 'install' : o.uninstall ? 'uninstall' : o.status ? 'status' : null;
      return action ? m.serviceCli(action, o) : m.poolListen(o);
    });
  }
  if (sub === 'who') return import('./pool-listen.mjs').then((m) => m.who(o));
  return run(() => {
    if (sub === 'show' || sub === undefined) { print(snapshot(o), { json: o.json }); return EX.OK; }
    if (sub === 'join') {
      const { s, pool } = setPoolDevice(settings().host, o);
      const d = pool.devices[Object.keys(pool.devices).find((k) => k.toLowerCase() === s.host.toLowerCase())];
      console.log(`${s.host}: in the pool with ${d.capabilities.join(', ') || 'no capabilities'}`);
      return EX.OK;
    }
    if (sub === 'device' && words[1] === 'set') { const { pool } = setPoolDevice(words[2], o); const k = Object.keys(pool.devices).find((x) => x.toLowerCase() === String(words[2]).toLowerCase()); console.log(`${k}: ${pool.devices[k].capabilities.join(', ') || 'no capabilities'}`); return EX.OK; }
    if (sub === 'device' && words[1] === 'remove') { removePoolDevice(words[2], o); console.log(`${words[2]}: removed from the pool`); return EX.OK; }
    console.error('usage: tracegate pool show [--json] | who [--json] | listen [--every s] [--bus url] | listen --install|--uninstall|--status [--dry-run] | join --capabilities gate,deploy [--kind k] [--note n] | device set <name> --capabilities gate,deploy|none [--kind k] [--note n] | device remove <name> [--reason "…"]');
    return EX.USAGE;
  });
}
