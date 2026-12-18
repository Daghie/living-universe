'use strict';

// overlay-baseline: keep the public xeve-patch overlay's baseline pin honest.
//
// The overlay ships as a diff against one stock EveJS release ("baselineTag" in
// tools/overlay/overlay.config.json). The manifest records each modified file's
// baseline SHA-256 so the installer can refuse a tree that is not that release.
//
// The pin describes the PUBLIC release named by sourceRef (main/prod), not the tree
// you are standing in: it stays at stock-0.12.6 after the 261126.2 port because the
// shipped overlay files (packaging/patches/files) are still the main@0.12.6 ones.
// Bumping it to a newer tag while those files are unchanged makes the installer accept
// a newer stock tree and then lay the old files over it -- the exact failure the base
// pin refuses. Move the pin only in a public release commit, together with a
// build-overlay rebuild (docs/RELEASING.md step 3).
//
// This tool keeps the pin honest by checking it:
//
//   node tools/xeve-port/overlay-baseline.js --check <stock-tag> [--source <ref>] [--archive <zip>]
//   node tools/xeve-port/overlay-baseline.js --bump <stock-tag> --dry-run [--archive <release.zip>]
//
// --check recomputes every manifest baseline hash from the tag and fails on a
// mismatch, a missing path, or a config/manifest identity that names another release.
// --source additionally verifies the installed hashes against a source ref (release
// builds); it is not part of the baseline pin. Run it after build-overlay.js:
// `--check <tag> --source <sourceRef>` is the post-build assert.
//
// --bump reports the identity changes a move to <stock-tag> would need and writes
// nothing. The release commit sets baselineTag/evejsVersion by hand (docs/RELEASING.md
// step 3), then `node tools/overlay/build-overlay.js` regenerates manifest.json,
// packaging/patches/files and their installed hashes. A --bump without --dry-run is
// refused and names build-overlay.js. With --archive, the zip must be the release
// itself: it must carry config/version.json with the tag's evejsVersion, or be listed
// in a SHA256SUMS. An outer download bundle (which nests the inner release zip under
// the same EveJS-<version>.zip name) is refused instead of being hashed as if it were
// the release.
//
// Exit codes: 0 clean; 1 mismatch/refusal; 2 usage/ref error.

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const REPO_ROOT = process.env.XEVE_PORT_REPO
  ? path.resolve(process.env.XEVE_PORT_REPO)
  : path.resolve(__dirname, '..', '..');
const DEFAULT_CONFIG = path.join(__dirname, '..', 'overlay', 'overlay.config.json');
const DEFAULT_MANIFEST = path.join(__dirname, '..', '..', 'packaging', 'patches', 'manifest.json');

function die(message, code = 2) {
  const err = new Error(message);
  err.exitCode = code;
  throw err;
}

function revParse(ref) {
  const r = spawnSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (r.status !== 0) die(`no such ref: ${ref}`, 2);
  return r.stdout.trim();
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { args._.push(a); continue; }
    const key = a.slice(2);
    if (['check', 'bump', 'dry-run', 'json', 'help'].includes(key)) args[key] = true;
    else if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) die(`--${key} needs a value`, 2);
    else args[key] = argv[++i];
  }
  return args;
}

function usage() {
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 45).join('\n').replace(/^\/\/ ?/gm, ''));
}

function sha256Upper(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
}

// --- zip reading (no dependency; release zips are plain, not zip64) -----------------

function readZipEntries(file) {
  const name = path.basename(file);
  const buf = fs.readFileSync(file);
  let eocd = -1;
  const floor = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue;
    if (i + 22 + buf.readUInt16LE(i + 20) === buf.length) { eocd = i; break; }
  }
  if (eocd < 0) die(`${name} is not a zip (no end-of-central-directory record)`, 1);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) die(`${name}: zip64 archives are not supported`, 1);
  if (cdOffset + cdSize > buf.length) die(`${name}: corrupt central directory`, 1);
  const entries = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) die(`${name}: corrupt central directory entry ${i}`, 1);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      die(`${name}: zip64 entries are not supported`, 1);
    }
    const entryName = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(entryName, { method, compSize, size, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { file, name, buf, entries };
}

function readZipEntryText(zip, entry) {
  const { buf } = zip;
  const off = entry.localOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) die(`${zip.name}: corrupt local header`, 1);
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const start = off + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + entry.compSize);
  if (entry.method === 0) return data.toString('utf8');
  if (entry.method !== 8) die(`${zip.name}: unsupported zip compression method ${entry.method}`, 1);
  try { return zlib.inflateRawSync(data).toString('utf8'); }
  catch (e) { die(`${zip.name}: cannot inflate a zip entry: ${e.message}`, 1); }
}

// A release zip carries config/version.json for the tag it belongs to. A download
// bundle nests that zip (same basename) beside a SHA256SUMS that lists the inner
// file's hash, so its own bytes are not the release: refuse it unless its sha256 is
// what a SHA256SUMS (beside the archive or inside it) lists for that name.
function validateReleaseArchive(file, version) {
  const zip = readZipEntries(file);
  const problems = [];
  const versionEntry = zip.entries.get('config/version.json');
  if (versionEntry) {
    let info = null;
    try { info = JSON.parse(readZipEntryText(zip, versionEntry).replace(/^\uFEFF/, '')); }
    catch (e) { problems.push(`${zip.name}: config/version.json is not valid JSON: ${e.message}`); }
    if (info) {
      const got = String(info.evejsVersion || '');
      if (got !== version) problems.push(`${zip.name}: config/version.json evejsVersion "${got}" != stock tag version "${version}"`);
    }
  } else {
    const sha = sha256Upper(zip.buf);
    const sums = [];
    for (const sibling of ['SHA256SUMS', 'SHA256SUMS.txt']) {
      const p = path.join(path.dirname(file), sibling);
      if (fs.existsSync(p)) sums.push({ from: p, text: fs.readFileSync(p, 'utf8') });
    }
    for (const [entryName, entry] of zip.entries) {
      if (/^(.*\/)?SHA256SUMS(\.txt)?$/.test(entryName)) {
        sums.push({ from: `${zip.name}:${entryName}`, text: readZipEntryText(zip, entry) });
      }
    }
    let listed = null;
    let listedFrom = null;
    for (const s of sums) {
      for (const line of s.text.split(/\r?\n/)) {
        const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
        if (m && path.basename(m[2].trim()) === zip.name) { listed = m[1].toUpperCase(); listedFrom = s.from; }
      }
    }
    if (listed === null) {
      problems.push(`${zip.name}: no config/version.json inside (an outer download bundle? pass the inner EveJS-<version>.zip) and no SHA256SUMS lists it`);
    } else if (listed !== sha) {
      problems.push(`${zip.name}: sha256 ${sha} != SHA256SUMS entry ${listed} in ${listedFrom}; the outer bundle and the inner zip can share the name ${zip.name} - pass the inner zip`);
    }
  }
  if (problems.length) die(problems.join('; '), 1);
}

function readJson(file, what) {
  if (!fs.existsSync(file)) die(`no ${what} at ${file}`, 2);
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { die(`${what} is not valid JSON: ${e.message}`); }
}

function tagVersion(tag) {
  const r = spawnSync('git', ['cat-file', 'blob', `${tag}:config/version.json`], { cwd: REPO_ROOT });
  if (r.status !== 0) die(`${tag} has no config/version.json; not a stock release tag`, 2);
  let info;
  try { info = JSON.parse(r.stdout.toString('utf8').replace(/^\uFEFF/, '')); }
  catch (e) { die(`${tag}:config/version.json is not valid JSON: ${e.message}`); }
  if (!info.evejsVersion) die(`${tag}:config/version.json has no evejsVersion`);
  return String(info.evejsVersion);
}

function blobAt(ref, p) {
  const r = spawnSync('git', ['cat-file', 'blob', `${ref}:${p}`], { cwd: REPO_ROOT, maxBuffer: 1024 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

function baselineFields(tag, p) {
  const blob = blobAt(tag, p);
  if (blob === null) return null;
  return { sha256: sha256Upper(blob), size: blob.length };
}

function load(args) {
  const cfgFile = args.config ? path.resolve(args.config) : DEFAULT_CONFIG;
  const manFile = args.manifest ? path.resolve(args.manifest) : DEFAULT_MANIFEST;
  return { cfgFile, manFile, cfg: readJson(cfgFile, 'overlay config'), manifest: readJson(manFile, 'overlay manifest') };
}

function identityProblems(cfg, manifest, tag, version) {
  const problems = [];
  if (cfg.baselineTag !== tag) problems.push(`overlay.config.json baselineTag is "${cfg.baselineTag}", expected "${tag}"`);
  if (String(cfg.evejsVersion) !== version) problems.push(`overlay.config.json evejsVersion is "${cfg.evejsVersion}", expected "${version}"`);
  const rel = manifest.release || {};
  if (String(rel.evejs) !== version) problems.push(`manifest release.evejs is "${rel.evejs}", expected "${version}"`);
  if (!rel.archiveName) problems.push('manifest release.archiveName is empty');
  if (!/^[0-9a-fA-F]{64}$/.test(String(rel.archiveSha256 || ''))) problems.push('manifest release.archiveSha256 is not a SHA-256 hex digest');
  return problems;
}

function check(args) {
  const tag = args._[0];
  if (!tag) die('--check needs the stock tag to check, e.g. --check stock-261126.2', 2);
  revParse(tag);
  const version = tagVersion(tag);
  const { cfgFile, manFile, cfg, manifest } = load(args);
  const problems = identityProblems(cfg, manifest, tag, version);
  const mismatches = [];
  let modifiedEntries = 0;
  let addedEntries = 0;
  let installedChecked = 0;
  const source = args.source || null;
  if (source) revParse(source);

  for (const entry of manifest.files || []) {
    if (entry.kind === 'modified') {
      modifiedEntries++;
      const want = baselineFields(tag, entry.path);
      if (!want) { mismatches.push(`${entry.path}: not present in ${tag}`); continue; }
      const got = entry.baseline || {};
      if (String(got.sha256 || '').toUpperCase() !== want.sha256) {
        mismatches.push(`${entry.path}: manifest baseline ${got.sha256 || '(empty)'} != ${tag} blob ${want.sha256}`);
      } else if (Number(got.size) !== want.size) {
        mismatches.push(`${entry.path}: manifest baseline size ${got.size} != ${tag} blob ${want.size}`);
      }
    } else if (entry.kind === 'added') {
      addedEntries++;
      const b = entry.baseline || {};
      if (b.sha256 !== '' || Number(b.size) !== 0) mismatches.push(`${entry.path}: added entry carries a baseline (${b.sha256}, ${b.size})`);
    } else {
      mismatches.push(`${entry.path}: unknown entry kind "${entry.kind}"`);
    }
    if (source) {
      const blob = blobAt(source, entry.path);
      if (blob === null) { mismatches.push(`${entry.path}: not present in source ${source}`); continue; }
      const got = entry.installed || {};
      if (String(got.sha256 || '').toUpperCase() !== sha256Upper(blob) || Number(got.size) !== blob.length) {
        mismatches.push(`${entry.path}: installed hash/size does not match source ${source}`);
      } else installedChecked++;
    }
  }

  if (args.archive) {
    const archiveFile = path.resolve(args.archive);
    if (!fs.existsSync(archiveFile)) die(`no such --archive file: ${archiveFile}`);
    const want = sha256Upper(fs.readFileSync(archiveFile));
    const got = String((manifest.release || {}).archiveSha256 || '').toUpperCase();
    if (want !== got) mismatches.push(`manifest release.archiveSha256 ${got} != ${path.basename(archiveFile)} ${want}`);
    const name = path.basename(archiveFile);
    if ((manifest.release || {}).archiveName && manifest.release.archiveName !== name) {
      mismatches.push(`manifest release.archiveName "${manifest.release.archiveName}" != "${name}"`);
    }
  }

  const pass = !problems.length && !mismatches.length;
  if (args.json) {
    console.log(JSON.stringify({ command: 'check', tag, version, cfgFile, manFile, identityProblems: problems, mismatches, modifiedEntries, addedEntries, installedChecked, pass }, null, 2));
  } else {
    console.log(`tag        ${tag} (EveJS ${version})`);
    console.log(`config     ${cfgFile}`);
    console.log(`manifest   ${manFile} (${modifiedEntries} modified, ${addedEntries} added entries)`);
    for (const p of problems) console.log(`IDENTITY  ${p}`);
    for (const m of mismatches.slice(0, 30)) console.log(`MISMATCH  ${m}`);
    if (mismatches.length > 30) console.log(`... and ${mismatches.length - 30} more mismatches`);
    if (source) console.log(`source     ${source}: ${installedChecked} installed entries verified`);
    console.log(pass ? 'result     PASS' : 'result     FAIL');
  }
  return pass ? 0 : 1;
}

function bump(args) {
  const tag = args._[0];
  if (!tag) die('--bump needs the stock tag, e.g. --bump stock-261130.2', 2);
  if (!args['dry-run']) {
    die('--bump is report-only: set baselineTag/evejsVersion in tools/overlay/overlay.config.json in the release commit, run `node tools/overlay/build-overlay.js` to regenerate packaging/patches/manifest.json and files/, then assert with `--check <tag> --source <sourceRef>` (docs/RELEASING.md step 3)', 1);
  }
  revParse(tag);
  const version = tagVersion(tag);
  const { cfg, manifest } = load(args);

  // The top-level manifest is a diff against one release. A baseline bump can move a
  // path between "modified" (stock has it) and "added" (stock does not), exactly as
  // build-overlay's classify() would after a real port. Reconcile the kind so the pin
  // stays expressible; the shipped file set itself is still build-overlay's job.
  const changes = [];
  const reclassified = [];
  const dropped = [];
  const files = [];
  for (const entry of manifest.files || []) {
    const want = baselineFields(tag, entry.path);
    if (entry.kind === 'modified') {
      if (want) {
        const before = entry.baseline || {};
        if (String(before.sha256 || '').toUpperCase() !== want.sha256 || Number(before.size) !== want.size) {
          changes.push(entry.path);
          entry.baseline = { sha256: want.sha256, size: want.size };
        }
      } else {
        entry.kind = 'added';
        entry.baseline = { sha256: '', size: 0 };
        reclassified.push(`${entry.path}: modified -> added (absent from ${tag})`);
      }
      files.push(entry);
    } else if (entry.kind === 'added') {
      if (want) {
        const installedSha = String((entry.installed || {}).sha256 || '').toUpperCase();
        if (installedSha && installedSha === want.sha256) {
          dropped.push(`${entry.path}: identical to ${tag}, no longer shipped`);
          continue;
        }
        entry.kind = 'modified';
        entry.baseline = { sha256: want.sha256, size: want.size };
        reclassified.push(`${entry.path}: added -> modified (present in ${tag})`);
      }
      files.push(entry);
    } else {
      files.push(entry);
    }
  }
  manifest.files = files;

  const cfgChanges = [];
  if (cfg.baselineTag !== tag) { cfgChanges.push(`baselineTag ${cfg.baselineTag} -> ${tag}`); cfg.baselineTag = tag; }
  if (String(cfg.evejsVersion) !== version) { cfgChanges.push(`evejsVersion ${cfg.evejsVersion} -> ${version}`); cfg.evejsVersion = version; }

  let archiveName;
  let archiveSha256;
  let archiveNote;
  if (args.archive) {
    const archiveFile = path.resolve(args.archive);
    if (!fs.existsSync(archiveFile)) die(`no such --archive file: ${archiveFile}`, 1);
    validateReleaseArchive(archiveFile, version);
    archiveName = path.basename(archiveFile);
    archiveSha256 = sha256Upper(fs.readFileSync(archiveFile));
    archiveNote = `archiveSha256 from ${archiveName}`;
  } else {
    archiveName = `EveJS-${version}.zip`;
    archiveSha256 = String((manifest.release || {}).archiveSha256 || '');
    archiveNote = 'dry run: archive hash not recomputed (pass --archive <release.zip> to check one)';
  }

  const rel = manifest.release || (manifest.release = {});
  const releaseChanges = [];
  if (String(rel.evejs) !== version) { releaseChanges.push(`release.evejs ${rel.evejs} -> ${version}`); rel.evejs = version; }
  if (rel.archiveName !== archiveName) { releaseChanges.push(`release.archiveName -> ${archiveName}`); rel.archiveName = archiveName; }
  if (archiveSha256) rel.archiveSha256 = archiveSha256;

  if (args.json) {
    console.log(JSON.stringify({ command: 'bump', dryRun: !!args['dry-run'], tag, version, baselineHashesChanged: changes.length, changedPaths: changes, reclassified, dropped, configChanges: cfgChanges, releaseChanges, archiveNote }, null, 2));
  } else {
    console.log(`tag        ${tag} (EveJS ${version})`);
    console.log(`baseline   ${changes.length} manifest baseline hash/size value(s) would change`);
    for (const c of changes.slice(0, 30)) console.log(`  ~ ${c}`);
    if (changes.length > 30) console.log(`  ... and ${changes.length - 30} more`);
    for (const c of reclassified) console.log(`kind       ${c}`);
    for (const c of dropped) console.log(`dropped    ${c}`);
    for (const c of cfgChanges) console.log(`config     ${c}`);
    for (const c of releaseChanges) console.log(`release    ${c}`);
    console.log(`note       ${archiveNote}`);
    console.log('result     DRY RUN, nothing written');
  }

  return 0;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) { usage(); return 0; }
  if (args.bump) return bump(args);
  return check(args);
}

try {
  process.exitCode = main(process.argv);
} catch (e) {
  console.error(`overlay-baseline: ${e.message}`);
  process.exitCode = e.exitCode || 2;
}
