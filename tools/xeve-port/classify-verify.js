"use strict";

function classify(r) {
  const t = r.out;
  if (/ISOLATED_SERVICE_DENIED|ERR_ACCESS_DENIED|outside the owned test area/.test(t))
    return ["ENV", "isolation refused an external path or service; inspect the script before allowing it"];
  if (/cannot prepare a scratch world: SNAPSHOT_DIR_NOT_CONFIGURED:/.test(t))
    return ['ENV', 'needs a configured snapshot directory'];
  if (/cannot prepare a scratch world: SOURCE_NOT_FOUND:/.test(t))
    return ['ENV', 'no gameStore database to snapshot (run tools/DatabaseCreator)'];
  const first = (re, dflt) => { const m = re.exec(t); return m ? m[1] : dflt; };
  if (/Cannot find module/.test(t)) return ['ENV', 'MODULE_NOT_FOUND: ' + first(/Cannot find module '([^']+)'/, '?')];
  if (/unable to open database file/.test(t)) return ['ENV', 'no gameStore database (run tools/DatabaseCreator)'];
  if (/requires a seeded gameStore/.test(t)) return ['ENV', 'needs a seeded gameStore'];
  // A stale epoch that is the one THIS run acquired is the process fencing itself, not
  // contention - and it has to be caught before the two ownership rules below, both of which
  // would blame another process. `verifyFamilyEstateLogistics.js` did exactly this for weeks:
  // it tore its own store down with the 100 ms space-runtime tick still armed, every tick
  // after that failed against a released owner, and the runner told the reader to stop the
  // game server. Two sessions did that on a machine with nothing else running. The
  // acquisition line names the epoch it took, so the two cases are distinguishable.
  const acquiredEpochs = new Set(
    [...t.matchAll(/acquired persistence owner ([\w-]+) epoch=(\d+)/g)].map((m) => m[1] + ' ' + m[2]),
  );
  const selfFenced = acquiredEpochs.size === 0 ? null :
    [...t.matchAll(/persistence owner ([\w-]+) epoch (\d+) is stale or inactive/g)]
      .map((m) => m[1] + ' ' + m[2])
      .find((key) => acquiredEpochs.has(key));
  if (selfFenced && !/AssertionError|is not a function|is not defined/.test(t))
    return ['TEARDOWN', 'the script fenced itself - ' + selfFenced.replace(' ', ' epoch ') +
      ' went stale while this run still held it, so it is the script\'s own teardown and no other process'];
  // GAMESTORE_PROCESS_OWNERSHIP_VIOLATION is spelled out because `/OWNER_ROLE/i` does not match
  // `OWNERSHIP` and the constant fell through to PORT for a whole afternoon on 2026-08-28. It is
  // only safe to call ENV now that verifyXEveCore no longer produces it by pointing at the real
  // store too late - a script that fails this way today is genuinely contending for the lease.
  if (/durable owner is|owner lease|OWNER_ROLE|GAMESTORE_PROCESS_OWNERSHIP_VIOLATION/i.test(t))
    return ['ENV', 'gameStore ownership/lease'];
  // A held persistence lease is the single most common way to run this suite wrong, and it used
  // to fall through to PORT - the one classification the docs tell you to act on. The message
  // names another live process, so it can never be a disagreement with the merged code.
  // The role is interpolated (`world`, `standalone`, `world-supervisor`), so match around it.
  if (/persistence owner [\w-]+ is active in another instance|PERSISTENCE_OWNER_ACTIVE/i.test(t))
    return ['ENV', 'another process holds the gameStore lease (stop the game server, wait a minute)'];
  // `[MarketDaemonClient] Connected to market daemon RPC at 127.0.0.1:40111` is a SUCCESS line,
  // and a bare /market daemon/i matched it - so any script that reached a live daemon and then
  // failed for an unrelated reason was reported as needing a daemon that the same log proves was
  // up. Every genuine failure has its own wording ("market daemon RPC connect timeout",
  // "Market daemon unavailable", ECONNREFUSED), so dropping the one success line is enough.
  const withoutDaemonSuccess = t.replace(/^.*Connected to market daemon RPC.*$/gm, '');
  if (/ECONNREFUSED|MARKET_DAEMON|market daemon/i.test(withoutDaemonSuccess))
    return ['ENV', 'needs a running service (market daemon / server)'];
  // These read state the Living Universe runtime only materializes once the server has run.
  // A freshly generated database has no actors and no portrait images.
  if (/living-universe actors/i.test(t)) return ['ENV', 'needs a populated world (run the server once)'];
  if (/portrait source \d+ is missing/.test(t)) return ['ENV', 'needs the portrait image store (run the server once)'];
  // The verification finished, then beforeExit tripped. LU's scripts close the SQLite handle in
  // their own teardown (_closeSqliteForTests), and 0.12.6's shutdown() then finds it already
  // closed and sets a non-zero exit code. The assertions all passed - only the exit code is wrong.
  if (/shutdown finalization failed|must be called before use/.test(t) &&
      !/AssertionError|is not a function|is not defined/.test(t)) {
    return ['TEARDOWN', 'verification passed; beforeExit shutdown failed after the script closed SQLite'];
  }
  if (/is not a function/.test(t)) return ['PORT', first(/([\w.]+ is not a function)/, 'is not a function')];
  if (/is not defined/.test(t)) return ['PORT', first(/(\w+ is not defined)/, 'is not defined')];
  if (/Cannot read properties of (?:undefined|null) \(reading '([^']+)'\)/.test(t))
    return ['PORT', "reads '" + first(/reading '([^']+)'/, '?') + "' of undefined"];
  // An assertion that fired is a behavioural disagreement - the thing this suite exists to catch.
  const am = /AssertionError[^:]*: ([\s\S]*?)(?:\r?\n\s{4}at |\r?\n\r?\n)/.exec(t);
  if (am) return ['PORT', am[1].replace(/\s+/g, ' ').trim().slice(0, 150)];
  const em = /^((?:[A-Za-z]*Error)\b.*)$/m.exec(t);
  if (em) return ['PORT', em[1].trim().slice(0, 150)];
  return ['PORT', (t.split(/\r?\n/).filter(Boolean).pop() || '(no output)').slice(0, 150)];
}

module.exports = { classify };
