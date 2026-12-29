#!/usr/bin/env node
'use strict';
// One window for the whole stack.
//
// The server, the market daemon and the monitor each used to open a console of their own, and two
// of the three came up with a title nobody chose -- `cmd.exe` for one, the full path to
// `market-server.exe` for the other. Three anonymous windows is three chances to close the wrong
// one.
//
// This launches a command in a named tab of a single shared Windows Terminal window. Where Windows
// Terminal is not installed it falls back to exactly what the launchers did before -- a separate
// console -- but with the title set. Nothing here is required for the stack to run; a machine
// without `wt.exe` sees the old arrangement, better labelled.
//
//   node tools/dev-terminal.js probe
//   node tools/dev-terminal.js tab --title "LU Server" --cwd server -- npm start
//   node tools/dev-terminal.js tab --title "LU Server" --print -- npm start
//
// `probe` exits 0 when a tabbed window is available, 1 when it is not, so a batch file can ask
// before deciding whether to re-host itself. `--print` writes the command line it would run and
// launches nothing, which is what the test suite reads.
//
// Windows only in effect: off Windows `probe` fails and `tab` runs the command in the foreground,
// because there is no console to open and the caller still wants the work done.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const DEFAULT_WINDOW = 'LU-Dev';

// Set in every command this launches, and the signal each launcher reads to know it is already
// running in a tab and must not ask for another one.
const HOSTED_FLAG = 'LU_DEV_TAB';

// The stack's four tabs. The colour travels on the command line and needs nothing installed; the
// icon can only come from a profile, because `new-tab` has no `--icon` -- pass it one and Windows
// Terminal answers with its help dialog and runs nothing at all. `install-profiles` writes these
// into the Windows Terminal settings, and until it has been run the tabs are named and coloured
// but wear the default profile's icon.
const TABS = {
  'LU Server': { icon: '🌌', color: '#1F6FEB' },
  'LU Market': { icon: '📈', color: '#D29922' },
  'LU Monitor': { icon: '📡', color: '#8250DF' },
  'LU Play': { icon: '🚀', color: '#2DA44E' },
};

// --- Locating Windows Terminal -------------------------------------------------------------
//
// `wt.exe` is normally an app execution alias under WindowsApps rather than a file on PATH, and on
// a machine where the alias is turned off it is only inside the package directory. Check all three
// rather than assuming the common one.

// An app execution alias is a zero-byte reparse point that only the loader can follow, so the
// usual existence checks lie about it: `fs.statSync` throws EACCES and `fs.existsSync` answers
// false for a `wt.exe` that runs perfectly well. `fs.accessSync` uses a different call and gets it
// right, and the lstat fallback covers the alias without breaking on an ordinary file.
function isLaunchable(candidate) {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch { /* fall through to the reparse-point check */ }
  try {
    return fs.lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

function resolveWindowsTerminal() {
  const override = process.env.LU_DEV_TERMINAL;
  if (override) {
    if (override.toLowerCase() === 'off') return null;
    return isLaunchable(override) ? override : null;
  }
  if (process.platform !== 'win32') return null;

  const candidates = [];
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) candidates.push(path.join(dir, 'wt.exe'));

  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe'));
  }

  for (const candidate of candidates) {
    if (isLaunchable(candidate)) return candidate;
  }

  // The package directory, for a machine with the execution alias disabled. Several versions can
  // be installed side by side, so take the newest by name.
  const programFiles = process.env.ProgramFiles;
  if (programFiles) {
    const windowsApps = path.join(programFiles, 'WindowsApps');
    try {
      const matches = fs.readdirSync(windowsApps)
        .filter((name) => name.startsWith('Microsoft.WindowsTerminal_'))
        .sort()
        .reverse();
      for (const name of matches) {
        const candidate = path.join(windowsApps, name, 'wt.exe');
        if (isLaunchable(candidate)) return candidate;
      }
    } catch { /* WindowsApps is unreadable without elevation on some machines */ }
  }

  return null;
}

// --- Command line construction ---------------------------------------------------------------
//
// Both paths are handed to their target as one verbatim string rather than as an argument array,
// because `wt.exe` and `cmd.exe` each re-parse the line with rules of their own and Node's
// CRT-style quoting does not survive either intact.
//
// Nothing here wraps the command in an outer layer of quotes. `cmd /c "<line>"` looks like the
// obvious way to pass a command along, but cmd's rule for those outer quotes depends on what is
// inside them, and a command that carries quotes of its own -- which `npm start` in a path with a
// space does -- comes out the far side mangled. Handing cmd an unquoted remainder and letting it
// tokenise normally is the only form that survives. The working directory travels as a spawn
// option rather than as a `cd` for the same reason.

function quoteForCmd(arg) {
  if (arg === '') return '""';
  if (!/[\s"^&|<>()%!,;=]/.test(arg)) return arg;
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

// wt reads a bare `;` as "end of this subcommand", including inside the trailing command line, so
// a semicolon meant for the command must not reach it bare. It honours double quotes when it
// splits, and `quoteForCmd` already quotes anything containing one, so no further escaping is
// needed -- and `\;`, which the documentation offers for an unquoted line, is actively wrong here:
// wt leaves the backslash in place inside quotes and `node -e` gets a syntax error.

// `wt -d "C:\dir\"` loses the closing quote to the trailing backslash and the directory is read as
// part of the next argument. Drop the separator; `C:\` keeps one, since a bare drive letter is not
// a directory.
function trimTrailingSeparator(dir) {
  const trimmed = dir.replace(/[\\/]+$/, '');
  return trimmed.length >= 2 && /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
}

// `title` and `start` both read the rest of the line raw, so a title cannot carry cmd's operators.
// Nothing passes one today; this keeps a future caller from silently losing half its command.
function sanitizeTitle(title) {
  return title.replace(/[&<>|^"]/g, '-');
}

// A command that ends is a tab that closes, taking the reason with it. `|| pause` holds the tab
// open on a non-zero exit only, which is how the launchers already behave.
//
// The leading `call` is load-bearing. When the remainder after `cmd /c` begins with a quote, cmd
// applies a rule of its own to the outermost pair and a command whose *program* is quoted -- which
// every `node.exe` under `C:\Program Files` is -- arrives at the far end split down the middle.
// Anything unquoted in front of it stops the rule firing, and `call` is the one that is also the
// right way to invoke the batch files two of these callers pass.
// `LU_DEV_TAB` is set inside the command rather than inherited, because inheritance does not
// reach here. Windows Terminal gives a new tab *the terminal's* environment, not the environment
// of the process that asked for the tab -- its own `--inheritEnvironment` help says as much. So a
// launcher that exports a "you are already in a tab" flag and then asks for a tab exports it into
// the void whenever the terminal was already running, and the copy in the tab re-hosts itself, and
// asks for another tab, forever. Setting it in the command line is the only hand-off that is not
// at the mercy of which process happened to start Windows Terminal.
function innerCommandLine(command, hold) {
  const line = `set ${HOSTED_FLAG}=1&call ${command.map(quoteForCmd).join(' ')}`;
  return hold ? `${line} || pause` : line;
}

function buildTabCommand(options) {
  const { terminal, window, title, cwd, command, hold } = options;
  const args = ['-w', window, 'new-tab', '--title', sanitizeTitle(title), '--suppressApplicationTitle'];
  const known = TABS[title];
  if (known) {
    // Naming a profile that is not installed is safe -- Windows Terminal falls back to the default
    // one and still runs the command -- so this is passed whether or not `install-profiles` has
    // been run. Without the profile the tab simply has no icon.
    args.push('-p', title, '--tabColor', known.color);
  }
  if (cwd) args.push('-d', trimTrailingSeparator(cwd));
  const head = args.map(quoteForCmd).join(' ');
  // The tab gets a shell of its own so `|| pause` has somewhere to run and a crash stays readable.
  return { file: terminal, line: `${head} cmd.exe /d /c ${innerCommandLine(command, hold)}` };
}

function buildWindowCommand(options) {
  const { title, command, hold } = options;
  // `start`, as EveJS's own StartServer.bat does it, not node's `detached`: that one makes a new
  // process group in which Windows switches Ctrl+C off, and gives cmd no console at all, so the
  // title and the `pause` after a crash went nowhere (seen on real Windows 11, 29 Dec 2026). A
  // server or market in such a window could only be closed with the X. The carets keep `&` and `||`
  // for the inner cmd; everything else that cmd would act on is already in quotes.
  const inner = innerCommandLine(command, hold)
    .replace(`${HOSTED_FLAG}=1&call `, `${HOSTED_FLAG}=1^&call `).replace(/ \|\| pause$/, ' ^|^| pause');
  return {
    file: process.env.ComSpec || 'cmd.exe',
    line: `/d /c start "${sanitizeTitle(title)}" cmd.exe /d /c ${inner}`,
  };
}

function plan(options) {
  const terminal = options.terminal === undefined ? resolveWindowsTerminal() : options.terminal;
  const built = terminal
    ? Object.assign({ mode: 'tab' }, buildTabCommand(Object.assign({}, options, { terminal })))
    : Object.assign({ mode: 'window' }, buildWindowCommand(options));
  built.cwd = options.cwd || '';
  return built;
}

// --- The launch log ----------------------------------------------------------------------------
//
// Always on, because the failure this catches leaves nothing else behind. Windows Terminal answers
// a command line it cannot parse by opening its own help dialog and running nothing -- naming
// neither the launcher that asked nor what it asked for. The launchers call this from four places,
// most of them already inside a tab, so by the time anyone looks the evidence has gone with the
// window. Reproducing it on demand has already failed once; a record that is always there is worth
// more than one that has to be switched on in advance by somebody who knows the right shell's
// syntax for an environment variable.

const LOG_LIMIT_BYTES = 256 * 1024;

function launchLogPath() {
  if (process.env.LU_DEV_TERMINAL_LOG) return process.env.LU_DEV_TERMINAL_LOG;
  return path.join(path.dirname(__dirname), 'server', 'logs', 'dev-terminal.log');
}

function appendLaunchLog(entry) {
  const logPath = launchLogPath();
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    // Kept to the recent past rather than rotated. What matters is the last few launches, and a
    // launcher should not grow a file management problem.
    let existing = '';
    try {
      existing = fs.readFileSync(logPath, 'utf8');
    } catch { /* first launch */ }
    if (existing.length + entry.length > LOG_LIMIT_BYTES) {
      existing = existing.slice(-Math.floor(LOG_LIMIT_BYTES / 2));
    }
    fs.writeFileSync(logPath, existing + entry);
  } catch { /* a launcher must not fail because its own logging could not write */ }
}

// --- Installing the profiles -------------------------------------------------------------------
//
// Tab icons are a profile setting and nothing else, so giving the tabs icons means writing into
// Windows Terminal's own settings file. That file belongs to the user, not to this repository, so
// this is a command somebody runs deliberately rather than something a launcher does on the quiet.

function settingsCandidates() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return [];
  return [
    path.join(localAppData, 'Packages', 'Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localAppData, 'Packages', 'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localAppData, 'Microsoft', 'Windows Terminal', 'settings.json'),
  ];
}

function resolveSettingsPath(explicit) {
  if (explicit) return explicit;
  for (const candidate of settingsCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// Windows Terminal writes plain JSON but documents the file as accepting comments, and a
// hand-edited one usually has them. Strip them to parse; the rewrite loses them, which is what the
// backup is for.
function stripJsonComments(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (inString) {
      out += char;
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += char;
  }
  return out;
}

// Stable across runs so re-installing updates the profile in place instead of adding a fifth. A
// name-derived v5-shaped UUID does that without keeping state anywhere.
function profileGuid(name) {
  const digest = crypto.createHash('sha1').update(`lu-dev-terminal:${name}`).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}}`;
}

function buildProfiles(repoRoot) {
  return Object.entries(TABS).map(([name, tab]) => ({
    guid: profileGuid(name),
    name,
    icon: tab.icon,
    tabColor: tab.color,
    startingDirectory: repoRoot,
    hidden: false,
  }));
}

function installProfiles(options) {
  const settingsPath = resolveSettingsPath(options.settings);
  if (!settingsPath) {
    process.stderr.write(
      'dev-terminal: no Windows Terminal settings.json found. Looked in:\n'
      + settingsCandidates().map((candidate) => `  ${candidate}\n`).join('')
      + 'Install Windows Terminal, or pass --settings <path>.\n');
    process.exit(1);
  }

  const original = fs.readFileSync(settingsPath, 'utf8');
  let settings;
  try {
    settings = JSON.parse(stripJsonComments(original));
  } catch (error) {
    process.stderr.write(`dev-terminal: could not parse ${settingsPath}\n  ${error.message}\n`);
    process.exit(1);
  }

  // The rewrite drops comments and reformats, so the previous file is kept verbatim beside it.
  const backupPath = `${settingsPath}.lu-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.writeFileSync(backupPath, original);

  if (Array.isArray(settings.profiles)) settings.profiles = { list: settings.profiles };
  if (!settings.profiles || typeof settings.profiles !== 'object') settings.profiles = {};
  if (!Array.isArray(settings.profiles.list)) settings.profiles.list = [];

  const list = settings.profiles.list;
  const added = [];
  const updated = [];
  for (const profile of buildProfiles(path.dirname(__dirname))) {
    const existing = list.findIndex((entry) => entry && entry.name === profile.name);
    if (existing === -1) {
      list.push(profile);
      added.push(profile.name);
    } else {
      // Merge rather than replace: anything the user set on the profile themselves survives.
      list[existing] = Object.assign({}, list[existing], profile);
      updated.push(profile.name);
    }
  }

  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 4)}\n`);

  process.stdout.write(`${settingsPath}\n`);
  if (added.length) process.stdout.write(`  added   ${added.join(', ')}\n`);
  if (updated.length) process.stdout.write(`  updated ${updated.join(', ')}\n`);
  process.stdout.write(`  backup  ${backupPath}\n`);
  process.stdout.write('\nOpen a new tab to see the icons; running tabs keep the profile they started with.\n');
}

// --- CLI ---------------------------------------------------------------------------------------

function usage(stream, code) {
  stream.write([
    'usage:',
    '  node tools/dev-terminal.js probe',
    '  node tools/dev-terminal.js tab --title <title> [--cwd <dir>] [--hold] [--print] -- <command...>',
    '  node tools/dev-terminal.js install-profiles [--settings <path>]',
    '',
    'install-profiles writes a Windows Terminal profile per tab, each carrying an icon, because an',
    'icon can only come from a profile. It backs the settings file up first. Without it the tabs',
    'are still named and coloured, just not iconned.',
    '',
    'options:',
    '  --title <title>  the tab or window title. Required.',
    '  --cwd <dir>      working directory for the command.',
    '  --hold           keep the tab open when the command exits non-zero.',
    '  --print          write the command line and launch nothing.',
    '',
    'environment:',
    '  LU_DEV_TERMINAL      path to wt.exe, or "off" to force separate windows.',
    `  LU_DEV_WINDOW        name of the shared window. Default ${DEFAULT_WINDOW}.`,
    '  LU_DEV_TERMINAL_LOG  where to record launches. Default server/logs/dev-terminal.log.',
    '',
  ].join('\n'));
  process.exit(code);
}

function parseArgs(argv) {
  const options = { title: '', cwd: '', hold: false, print: false, command: [] };
  let index = 0;
  while (index < argv.length) {
    const arg = argv[index];
    if (arg === '--') { options.command = argv.slice(index + 1); break; }
    if (arg === '--hold') { options.hold = true; index += 1; continue; }
    if (arg === '--print') { options.print = true; index += 1; continue; }
    if (arg === '--title' || arg === '--cwd') {
      const value = argv[index + 1];
      if (value === undefined) {
        process.stderr.write(`dev-terminal: ${arg} needs a value\n`);
        usage(process.stderr, 2);
      }
      options[arg === '--title' ? 'title' : 'cwd'] = value;
      index += 2;
      continue;
    }
    process.stderr.write(`dev-terminal: unknown option ${arg}\n`);
    usage(process.stderr, 2);
  }
  return options;
}

function runTab(argv) {
  const options = parseArgs(argv);
  if (!options.title) {
    process.stderr.write('dev-terminal: --title is required\n');
    usage(process.stderr, 2);
  }
  if (options.command.length === 0) {
    process.stderr.write('dev-terminal: no command given after --\n');
    usage(process.stderr, 2);
  }

  // Off Windows there is no console to open. Run the command where we stand rather than refusing,
  // so a POSIX caller still gets the work done.
  if (process.platform !== 'win32' && !options.print) {
    const result = cp.spawnSync(options.command[0], options.command.slice(1), {
      cwd: options.cwd || undefined,
      stdio: 'inherit',
    });
    process.exit(result.status === null ? 1 : result.status);
  }

  const built = plan({
    window: process.env.LU_DEV_WINDOW || DEFAULT_WINDOW,
    title: options.title,
    cwd: options.cwd ? path.resolve(options.cwd) : '',
    command: options.command,
    hold: options.hold,
  });

  if (options.print) {
    process.stdout.write(`${built.mode}\n${built.file}\n${built.line}\n`);
    return;
  }

  appendLaunchLog(`${new Date().toISOString()} ${built.mode} ${options.title}\n`
    + `  ${built.file}\n  ${built.line}\n`);

  // A window of its own: `start` returns as soon as the window is open. It is waited for, because
  // node ends a child that is not detached together with itself.
  if (built.mode === 'window') {
    const result = cp.spawnSync(built.file, [built.line], {
      cwd: built.cwd || undefined,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
    });
    process.exit(result.status === null ? 1 : result.status);
  }

  // Detached: the launcher that called this has no reason to outlive the tab it opened, and
  // several of them exit immediately afterwards.
  // `windowsVerbatimArguments` still wants an array; it joins it with spaces and adds no quoting
  // of its own, which is exactly the one-element hand-off this needs.
  const child = cp.spawn(built.file, [built.line], {
    cwd: built.cwd || undefined,
    detached: true,
    stdio: 'ignore',
    windowsVerbatimArguments: true,
  });
  child.unref();
}

function main(argv) {
  const command = argv[0];
  if (!command || command === '--help' || command === '-h') usage(process.stdout, command ? 0 : 2);

  if (command === 'probe') {
    const terminal = resolveWindowsTerminal();
    // Logged either way. A launcher whose probe fails opens no tab and writes no launch line, and
    // "nothing in the log" would otherwise read the same as "the log is not working".
    appendLaunchLog(`${new Date().toISOString()} probe ${terminal || 'no terminal found'}\n`);
    if (!terminal) process.exit(1);
    process.stdout.write(`${terminal}\n`);
    return;
  }

  if (command === 'tab') {
    runTab(argv.slice(1));
    return;
  }

  if (command === 'install-profiles') {
    const rest = argv.slice(1);
    const at = rest.indexOf('--settings');
    if (at !== -1 && rest[at + 1] === undefined) {
      process.stderr.write('dev-terminal: --settings needs a value\n');
      usage(process.stderr, 2);
    }
    installProfiles({ settings: at === -1 ? '' : rest[at + 1] });
    return;
  }

  process.stderr.write(`dev-terminal: unknown command ${command}\n`);
  usage(process.stderr, 2);
}

if (require.main === module) main(process.argv.slice(2));

module.exports = {
  plan, resolveWindowsTerminal, isLaunchable, quoteForCmd, trimTrailingSeparator,
  TABS, profileGuid, buildProfiles, stripJsonComments,
};
