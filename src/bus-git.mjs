// The release bus in a git remote: `"bus": "git+<remote>[#<ref prefix>]"` (default prefix
// refs/tracegate/bus). A collaborator who can push to the repository can use the bus, with no
// cloud account. The same contract as the other stores (src/bus.mjs):
//   <prefix>/state            one ref; its commit holds state.json. The commit sha is the
//                             generation, and a write is a push with --force-with-lease=<ref>:<sha>,
//                             so of two writers exactly one wins and the other re-reads.
//   <prefix>/events/<name>    one ref per event, its commit holding event.json. Created with
//                             --force-with-lease=<ref>: (the ref must not exist): create-only, so
//                             a second push of the same name is refused.
//   <prefix>/presence/<host>  a heartbeat, overwritten with force.
// Reads keep a local cache repository (fetched event commits never change), so a reader that
// remembers what it has seen fetches only the new ones. Every git call shares the caller's one
// deadline, never prompts (GIT_TERMINAL_PROMPT=0), and throws on failure: src/bus.mjs turns that
// into { ok: false, why }. Events older than `keepDays` are deleted from the remote at most once
// a day, best effort.
//
// Custom refs are not covered by branch protection: anyone who can push to the repository can
// write, or delete, these refs. Give write access only to people you would trust with the bus.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY_MS = 24 * 3600_000;
// A ref component holds only these; anything else (a host name with a space, say) is %-encoded.
const enc = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`).replace(/^\./, '%2E');
const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const EVENT_STAMP = /^(\d{8}T\d{6}Z)-/;
const stampMs = (name) => { const m = EVENT_STAMP.exec(name); if (!m) return null; const t = m[1]; return Date.parse(`${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(9, 11)}:${t.slice(11, 13)}:${t.slice(13, 15)}Z`); };

export function defaultCacheDir(remote, prefix, env = process.env, ledger = null) {
  const id = crypto.createHash('sha256').update(`${remote}#${prefix}`).digest('hex').slice(0, 16);
  const base = ledger ? path.join(ledger, 'git-bus') : path.join(env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state'), 'tracegate', 'git-bus');
  return path.join(base, id);
}

/** Parse `git+<remote>[#<prefix>]`. */
export function parseGitBusUrl(url) {
  const rest = String(url).slice(4); const i = rest.lastIndexOf('#');
  const remote = i >= 0 ? rest.slice(0, i) : rest;
  const raw = i >= 0 && rest.slice(i + 1) ? rest.slice(i + 1) : 'refs/tracegate/bus';
  return { remote, prefix: (raw.startsWith('refs/') ? raw : `refs/${raw}`).replace(/\/+$/, '') };
}

export function gitBusStore(remote, prefix = 'refs/tracegate/bus', { deadline = Date.now() + 10_000, cacheDir = defaultCacheDir(remote, prefix), keepDays = 30, now = Date.now } = {}) {
  const stateRef = `${prefix}/state`;
  const evRef = (name) => `${prefix}/events/${enc(String(name).replace(/\.json$/, ''))}`;
  const prRef = (host) => `${prefix}/presence/${enc(host)}`;
  let ready = false;
  const git = (args, input) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('timed out');
    if (!ready) {
      if (!fs.existsSync(path.join(cacheDir, 'HEAD'))) {
        fs.mkdirSync(cacheDir, { recursive: true });
        const i = spawnSync('git', ['init', '-q', '--bare', cacheDir], { encoding: 'utf8', timeout: left });
        if (i.status !== 0 && !fs.existsSync(path.join(cacheDir, 'HEAD'))) throw new Error(`git init: ${(i.stderr || '').trim()}`);
      }
      ready = true;
    }
    const r = spawnSync('git', ['-C', cacheDir, '-c', 'user.name=tracegate', '-c', 'user.email=tracegate@localhost', '-c', 'commit.gpgsign=false', ...args],
      { input, encoding: 'utf8', timeout: Math.max(1, deadline - Date.now()), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', SSH_ASKPASS: 'echo' } });
    if (r.error) throw new Error(r.error.code === 'ETIMEDOUT' ? 'timed out' : r.error.message);
    return r;
  };
  const why = (r) => (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n').filter((l) => !/^hint:/.test(l)).pop()?.slice(0, 200) ?? `exit ${r.status}`;
  const must = (r, what) => { if (r.status !== 0) throw new Error(`${what}: ${why(r)}`); return r.stdout; };
  /** A commit holding one file, with an optional parent. */
  const commitOf = (file, data, parent, msg) => {
    const blob = must(git(['hash-object', '-w', '--stdin'], JSON.stringify(data)), 'git hash-object').trim();
    const tree = must(git(['mktree'], `100644 blob ${blob}\t${file}\n`), 'git mktree').trim();
    const c = must(git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', msg]), 'git commit-tree').trim();
    if (!/^[0-9a-f]{40,64}$/.test(c)) throw new Error('git commit-tree failed');
    return c;
  };
  /** The remote's refs under a glob: Map(ref → sha). One call. */
  const lsRemote = (glob) => {
    const out = must(git(['ls-remote', remote, glob]), `git ls-remote ${remote}`);
    return new Map(out.split('\n').filter(Boolean).map((l) => l.split('\t')).filter((x) => x.length === 2).map(([sha, ref]) => [ref, sha]));
  };
  const have = (sha) => git(['cat-file', '-e', `${sha}^{commit}`]).status === 0;
  /** Fetch these refs' commits into the cache, in one call (only those not there yet). */
  const fetchRefs = (refs) => {
    if (!refs.length) return;
    // A private destination per call: two readers sharing the cache never race on a ref name.
    const tag = `${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
    const spec = refs.map((r, i) => `+${r}:refs/tg/${tag}/${i}`);
    for (let i = 0; i < spec.length; i += 200) must(git(['fetch', '-q', '--no-tags', remote, ...spec.slice(i, i + 200)]), `git fetch ${remote}`);
    const del = git(['for-each-ref', '--format=delete %(refname)', `refs/tg/${tag}/`]).stdout;
    if (del) git(['update-ref', '--stdin'], del); // the objects stay; the temporary names go
  };
  const blobOf = (sha, file) => { const c = git(['show', `${sha}:${file}`]); if (c.status !== 0) throw new Error(`${sha.slice(0, 12)} has no ${file}`); return c.stdout; };

  let known = new Map(); // event name (with .json) → sha, from the last listing
  const listEvents = () => {
    known = new Map([...lsRemote(`${prefix}/events/*`)].map(([ref, sha]) => [`${dec(ref.slice(prefix.length + 8))}.json`, sha]));
    return known;
  };
  const ensure = (names) => fetchRefs(names.filter((n) => known.has(n) && !have(known.get(n))).map((n) => evRef(n)));

  /** Delete event refs older than keepDays, at most once a day per cache. Best effort. */
  const prune = () => {
    const mark = path.join(cacheDir, 'tracegate-last-prune');
    let last = 0; try { last = Number(fs.readFileSync(mark, 'utf8')) || 0; } catch { /* never */ }
    if (now() - last < DAY_MS) return 0;
    try { fs.writeFileSync(mark, String(now())); } catch { /* read-only cache: prune next time */ }
    const cutoff = now() - keepDays * DAY_MS;
    const old = [...listEvents().keys()].filter((n) => { const t = stampMs(n); return t !== null && t < cutoff; });
    for (let i = 0; i < old.length; i += 100) {
      const p = git(['push', '-q', remote, ...old.slice(i, i + 100).map((n) => `:${evRef(n)}`)]);
      if (p.status !== 0) return i; // the rest next time
    }
    return old.length;
  };

  return {
    kind: 'git',
    read() {
      const sha = lsRemote(stateRef).get(stateRef);
      if (!sha) return { gen: '', data: null };
      if (!have(sha)) fetchRefs([stateRef]);
      if (!have(sha)) return this.read(); // replaced between the listing and the fetch
      return { gen: sha, data: JSON.parse(blobOf(sha, 'state.json')) };
    },
    write(gen, data) {
      const c = commitOf('state.json', data, gen || null, 'bus state');
      // The lease: the ref must still be `gen` (empty: must not exist yet), or the push is refused.
      const p = git(['push', '-q', '--porcelain', `--force-with-lease=${stateRef}:${gen || ''}`, remote, `${c}:${stateRef}`]);
      if (p.status === 0) return true;
      if (/stale info|rejected|fetch first|non-fast-forward|already exists/i.test(`${p.stdout}${p.stderr}`)) return false;
      throw new Error(`git push ${remote}: ${why(p)}`);
    },
    event(name, data) {
      const c = commitOf('event.json', data, null, `bus event ${name}`);
      const p = git(['push', '-q', '--porcelain', `--force-with-lease=${evRef(name)}:`, remote, `${c}:${evRef(name)}`]);
      if (p.status !== 0) {
        if (/stale info|rejected|already exists/i.test(`${p.stdout}${p.stderr}`)) throw new Error(`EEXIST: event ${name} already exists`);
        throw new Error(`git push ${remote}: ${why(p)}`);
      }
      try { prune(); } catch { /* best effort */ }
    },
    events(n) {
      const names = [...listEvents().keys()].sort().slice(-n);
      ensure(names);
      return names.map((x) => { try { return JSON.parse(blobOf(known.get(x), 'event.json')); } catch { return null; } }).filter(Boolean);
    },
    eventNames() { return [...listEvents().keys()].sort(); },
    // { data } read; { bad } read but not JSON (skip it); { failed } not read (try again).
    readEvent(name) {
      const n = path.basename(name);
      try {
        if (!known.has(n)) listEvents();
        if (!known.has(n)) return { failed: 'no such event' };
        // One fetch for every listed event not cached yet: a reader catching up reads them next.
        if (!have(known.get(n))) ensure([...known.keys()]);
        const text = blobOf(known.get(n), 'event.json');
        try { return { data: JSON.parse(text) }; } catch { return { bad: 'not JSON' }; }
      } catch (e) { return { failed: e.message }; }
    },
    putPresence(host, data) {
      const c = commitOf('presence.json', data, null, `bus presence ${host}`);
      must(git(['push', '-q', '--force', remote, `${c}:${prRef(host)}`]), `git push ${remote}`);
    },
    presence() {
      const refs = lsRemote(`${prefix}/presence/*`);
      fetchRefs([...refs].filter(([, sha]) => !have(sha)).map(([ref]) => ref));
      return [...refs].map(([ref, sha]) => {
        const t = git(['log', '-1', '--format=%cI', sha]).stdout.trim();
        return t ? { host: dec(ref.slice(prefix.length + 10)), at: new Date(t).toISOString() } : null;
      }).filter(Boolean);
    },
    prune,
  };
}
