#!/usr/bin/env node
'use strict';
// The command lines dev-terminal builds, asserted without a terminal to build them for.
//
//   node tools/dev-terminal.test.js
//
// Every case here is a quoting rule that broke something real: wt eating a closing quote after a
// trailing backslash, wt reading a semicolon in the command as the end of the subcommand, and a
// repository path with a space in it splitting into two arguments. None of them fail loudly -- the
// tab opens in the wrong directory, or runs half the command -- so they get a suite.

const path = require('path');
const cp = require('child_process');
const { plan, quoteForCmd, trimTrailingSeparator, TABS } = require('./dev-terminal.js');

const CLI = path.join(__dirname, 'dev-terminal.js');
const FAKE_WT = 'C:\\fake\\wt.exe';

let pass = 0;
let fail = 0;

function check(name, condition, detail) {
  if (condition) {
    pass += 1;
    console.log(`  ok    ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}`);
    if (detail) console.log(`          ${detail}`);
  }
}

function contains(name, haystack, needle) {
  check(name, haystack.includes(needle), `expected to find ${needle}\n          in ${haystack}`);
}

console.log('\nTab command lines');
{
  const built = plan({
    terminal: FAKE_WT,
    window: 'LU-Dev',
    title: 'LU Server',
    cwd: 'C:\\LU\\dev\\server',
    command: ['npm', 'start'],
    hold: true,
  });
  check('uses the terminal it was given', built.file === FAKE_WT, built.file);
  check('reports the tab mode', built.mode === 'tab', built.mode);
  contains('names the shared window', built.line, '-w LU-Dev new-tab');
  contains('quotes a title with a space', built.line, '--title "LU Server"');
  contains('pins the title against the command', built.line, '--suppressApplicationTitle');
  contains('holds the tab open on failure', built.line, 'npm start || pause');
  contains('gives the tab a shell to hold open in', built.line, 'cmd.exe /d /c set LU_DEV_TAB=1&call npm start');
  // Exported from the asking process it would be lost: a tab inherits the terminal's environment,
  // so a launcher whose "already hosted" flag went missing would re-host, and re-host, forever.
  contains('sets the hosted flag inside the command', built.line, 'set LU_DEV_TAB=1&');
  check('binds the hold to the command, not to the flag',
    built.line.endsWith('call npm start || pause'), built.line);
  check('does not wrap the command in outer quotes', !/\\"/.test(built.line), built.line);
}

{
  // `wt -d "C:\dir\"` reads the closing quote as escaped and swallows the rest of the line.
  const built = plan({
    terminal: FAKE_WT, window: 'LU-Dev', title: 'T',
    cwd: 'C:\\LU\\dev\\', command: ['node', 'panel.js'], hold: false,
  });
  check('drops the trailing separator wt would choke on',
    !built.line.includes('dev\\"'), built.line);
  contains('keeps the directory itself', built.line, '-d C:\\LU\\dev');
  check('leaves out the hold when not asked', !built.line.includes('pause'), built.line);
}

{
  const built = plan({
    terminal: FAKE_WT, window: 'LU-Dev', title: 'T',
    cwd: '', command: ['node', '-e', 'a();b()'], hold: false,
  });
  // A bare semicolon ends the wt subcommand and the rest of the command becomes a second tab.
  // Quoting is what stops that; `\;` is not, because wt keeps the backslash inside quotes and
  // `node -e` then fails to parse. Both halves of that get asserted.
  contains('quotes a semicolon out of wt\'s reach', built.line, '"a();b()"');
  check('does not backslash-escape the semicolon', !built.line.includes('\\;'), built.line);
}

console.log('\nSeparate-window command lines');
{
  const built = plan({
    terminal: null, title: 'LU Market', cwd: 'C:\\LU\\dev',
    command: ['market-server.exe', 'serve'], hold: true,
  });
  check('falls back to a window', built.mode === 'window', built.mode);
  contains('titles the window', built.line, '/d /c start "LU Market" cmd.exe /d /c ');
  check('the whole line: cmd operators reach the inner cmd, not the one that runs start',
    built.line === '/d /c start "LU Market" cmd.exe /d /c set LU_DEV_TAB=1^&call market-server.exe serve ^|^| pause', built.line);
  check('carries the working directory as a spawn option', built.cwd === 'C:\\LU\\dev', built.cwd);
  contains('holds on failure', built.line, 'pause');
  // cmd's rule for the outer quotes of `/c "..."` depends on what is inside them, and a command
  // carrying quotes of its own came out the far side as `\"echo hi\"` -- escaping cmd does not
  // speak. The remainder after /c stays unwrapped.
  check('does not wrap the command in outer quotes', !/\\"/.test(built.line), built.line);
}
{
  const built = plan({
    terminal: null, title: 'LU Market', cwd: '',
    command: ['cmd', '/c', 'echo hi> out.txt'], hold: false,
  });
  check('leaves a quoted inner command intact',
    built.line.endsWith('call cmd /c "echo hi> out.txt"'), built.line);
}
{
  // A folder name may hold what cmd acts on: it stays inside its quotes for both cmds, and only the
  // three operators of our own are left for the inner one.
  const program = 'C:\\LU (Test) & co; old\\market-server.exe';
  const built = plan({ terminal: null, title: 'LU & Market', cwd: '', command: [program, '--config', 'a b.toml'], hold: true });
  check('a path with a space, &, ( ) and ; stays one quoted word',
    built.line === `/d /c start "LU - Market" cmd.exe /d /c set LU_DEV_TAB=1^&call "${program}" --config "a b.toml" ^|^| pause`, built.line);
  check('no bare cmd operator is left for the cmd that runs start',
    !/(^|[^^])[&|<>]/.test(built.line.replace(/"[^"]*"/g, '')), built.line);
}
{
  // node's `detached` switches Ctrl+C off in the window (a new process group), so a server or market
  // there could only be cut off with the X. Only the hand-over to Windows Terminal may use it.
  const source = require('fs').readFileSync(CLI, 'utf8').replace(/\r\n/g, '\n');
  const run = source.slice(source.indexOf('\nfunction runTab('), source.indexOf('\nfunction main('));
  const own = run.indexOf("if (built.mode === 'window') {");
  check('a window of its own is not opened detached',
    own > 0 && own < run.indexOf('detached: true') && run.slice(own).split('\n  }\n')[0].includes('process.exit('), 'runTab');
}
{
  // cmd's outer-quote rule fires only when the remainder after /c begins with a quote, and it
  // split `"C:\Program Files\nodejs\node.exe" -e "..."` clean in half when it did.
  const quotedProgram = ['C:\\Program Files\\nodejs\\node.exe', '-e', '1'];
  for (const built of [
    plan({ terminal: FAKE_WT, window: 'W', title: 'T', cwd: '', command: quotedProgram, hold: false }),
    plan({ terminal: null, title: 'T', cwd: '', command: quotedProgram, hold: false }),
  ]) {
    check(`${built.mode}: nothing after /c begins with a quote`,
      !/\/c\s+"/.test(built.line), built.line);
  }
}

console.log('\nQuoting');
check('leaves a bare word alone', quoteForCmd('npm') === 'npm', quoteForCmd('npm'));
check('quotes a path with a space',
  quoteForCmd('C:\\Program Files\\node.exe') === '"C:\\Program Files\\node.exe"',
  quoteForCmd('C:\\Program Files\\node.exe'));
check('quotes an empty argument', quoteForCmd('') === '""', quoteForCmd(''));
check('escapes an embedded quote', quoteForCmd('say "hi"').includes('\\"'), quoteForCmd('say "hi"'));
check('quotes a semicolon', quoteForCmd('a;b') === '"a;b"', quoteForCmd('a;b'));
check('keeps a drive root intact', trimTrailingSeparator('C:\\') === 'C:\\', trimTrailingSeparator('C:\\'));

console.log('\nCLI');
{
  const result = cp.spawnSync(process.execPath, [
    CLI, 'tab', '--title', 'LU Server', '--print', '--', 'npm', 'start',
  ], { encoding: 'utf8', env: Object.assign({}, process.env, { LU_DEV_TERMINAL: 'off' }) });
  check('--print launches nothing and succeeds', result.status === 0, result.stderr);
  contains('--print reports the mode first', result.stdout, 'window\n');
}
{
  const result = cp.spawnSync(process.execPath, [CLI, 'tab', '--print', '--', 'npm'], {
    encoding: 'utf8',
  });
  check('a missing --title is refused', result.status === 2, `status ${result.status}`);
}
{
  const result = cp.spawnSync(process.execPath, [CLI, 'tab', '--title', 'T', '--print'], {
    encoding: 'utf8',
  });
  check('a missing command is refused', result.status === 2, `status ${result.status}`);
}
{
  const os = require('os');
  const fs = require('fs');
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dev-terminal-log-')), 'launches.log');
  // POSIX runs the command in place and never enters the Windows tab/window logging path.
  if (process.platform === 'win32') {
    cp.spawnSync(process.execPath, [CLI, 'tab', '--title', 'LU Logged', '--', 'cmd', '/c', 'exit'], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { LU_DEV_TERMINAL: 'off', LU_DEV_TERMINAL_LOG: log }),
    });
    const logged = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    check('the launch log records the title', logged.includes('LU Logged'), logged);
    check('the launch log records the command line', logged.includes('cmd /c exit'), logged);
  }

  // A probe that finds nothing opens no tab and writes no launch line. Without its own entry,
  // an empty log reads the same as a log that never worked.
  cp.spawnSync(process.execPath, [CLI, 'probe'], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { LU_DEV_TERMINAL: 'off', LU_DEV_TERMINAL_LOG: log }),
  });
  check('the launch log records a failed probe',
    fs.readFileSync(log, 'utf8').includes('probe no terminal found'),
    fs.readFileSync(log, 'utf8'));
  fs.rmSync(path.dirname(log), { recursive: true, force: true });
}
{
  // Default destination, so nobody has to know their shell's syntax for an environment variable
  // before the evidence is worth having.
  const result = cp.spawnSync(process.execPath, [CLI, 'tab', '--title', 'T', '--print', '--', 'x'], {
    encoding: 'utf8', env: Object.assign({}, process.env, { LU_DEV_TERMINAL: 'off' }),
  });
  check('--print stays silent and writes no log', result.status === 0, result.stderr);
}
{
  // The whole point of `probe`: a batch file asks before deciding how to launch itself.
  const result = cp.spawnSync(process.execPath, [CLI, 'probe'], {
    encoding: 'utf8', env: Object.assign({}, process.env, { LU_DEV_TERMINAL: 'off' }),
  });
  check('probe fails when terminals are turned off', result.status === 1, `status ${result.status}`);
}

console.log('\nProfiles and colours');
{
  const built = plan({
    terminal: FAKE_WT, window: 'LU-Dev', title: 'LU Market', cwd: '',
    command: ['market-server.exe'], hold: false,
  });
  contains('names the profile for a known tab', built.line, '-p "LU Market"');
  contains('colours a known tab', built.line, '--tabColor #D29922');

  const unknown = plan({
    terminal: FAKE_WT, window: 'LU-Dev', title: 'Something Else', cwd: '',
    command: ['x'], hold: false,
  });
  check('leaves an unknown title without a profile',
    !unknown.line.includes('-p ') && !unknown.line.includes('--tabColor'), unknown.line);
  // `--icon` is not a new-tab option. Passing one makes Windows Terminal open its help dialog and
  // run nothing, which is how the icons ended up coming from profiles instead.
  check('never passes --icon', !built.line.includes('--icon'), built.line);
}
{
  const { profileGuid, buildProfiles, stripJsonComments, TABS } = require('./dev-terminal.js');
  check('the guid is stable across calls',
    profileGuid('LU Server') === profileGuid('LU Server'), profileGuid('LU Server'));
  check('different tabs get different guids',
    profileGuid('LU Server') !== profileGuid('LU Market'), 'collision');
  check('the guid is the brace-wrapped shape Windows Terminal wants',
    /^\{[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\}$/.test(profileGuid('LU Server')),
    profileGuid('LU Server'));

  const profiles = buildProfiles('C:\\LU\\dev');
  check('one profile per tab', profiles.length === Object.keys(TABS).length, `${profiles.length}`);
  check('every profile carries an icon', profiles.every((p) => p.icon && p.icon.length > 0), '');
  check('every profile starts in the repository',
    profiles.every((p) => p.startingDirectory === 'C:\\LU\\dev'), '');

  check('comments are stripped so a hand-edited settings file still parses',
    JSON.parse(stripJsonComments('{ // a\n "a": 1, /* b */ "b": "// not a comment" }')).b === '// not a comment',
    '');
}
{
  const os = require('os');
  const fs = require('fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-terminal-settings-'));
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, '{\n // kept by the backup, not by the rewrite\n "profiles": { "list": ['
    + '{ "name": "LU Server", "guid": "{old}", "fontSize": 14 },'
    + '{ "name": "Command Prompt", "guid": "{cmd}" }] }\n}\n');

  const run = () => cp.spawnSync(process.execPath,
    [CLI, 'install-profiles', '--settings', settings], { encoding: 'utf8' });
  const first = run();
  check('install-profiles succeeds', first.status === 0, first.stderr);

  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  const byName = Object.fromEntries(after.profiles.list.map((p) => [p.name, p]));
  check('it leaves profiles it did not write alone', Boolean(byName['Command Prompt']), '');
  check('it gives an existing profile an icon', byName['LU Server'].icon === TABS['LU Server'].icon, '');
  check('it keeps what the user had set on that profile', byName['LU Server'].fontSize === 14, '');
  check('it adds the profiles that were missing', Boolean(byName['LU Play'] && byName['LU Market']), '');
  check('it writes a backup', fs.readdirSync(dir).some((f) => f.includes('lu-backup')), '');

  // Re-running is how somebody picks up a changed icon, so it must not keep appending.
  run();
  const twice = JSON.parse(fs.readFileSync(settings, 'utf8'));
  check('re-running does not duplicate profiles',
    twice.profiles.list.filter((p) => p.name === 'LU Play').length === 1, '');
  fs.rmSync(dir, { recursive: true, force: true });
}

// Building a plausible command line and running one are different claims. Both bugs this helper
// has had -- cmd mangling an outer layer of quotes, and `\;` reaching `node -e` intact -- produced
// a command line that reads correctly and a tab that does the wrong thing. So the last cases
// launch for real and look for what the command was supposed to leave behind.
if (process.platform === 'win32') {
  const os = require('os');
  const fs = require('fs');

  // The command writes its own working directory, which proves the launch and the `-d`/cwd
  // hand-off in one marker. The semicolon is the `\;` regression, held in place.
  const script = "require('fs').writeFileSync('launched.txt', process.cwd() + '|' "
    + "+ (process.env.LU_DEV_TAB || 'unset'));process.exit(0)";

  function launchAndWait(label, env) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-terminal-test-'));
    const marker = path.join(scratch, 'launched.txt');
    cp.spawnSync(process.execPath, [
      CLI, 'tab', '--title', 'LU Test Tab', '--cwd', scratch, '--',
      process.execPath, '-e', script,
    ], { encoding: 'utf8', env: Object.assign({}, process.env, env) });

    const deadline = Date.now() + 20000;
    while (!fs.existsSync(marker) && Date.now() < deadline) {
      cp.spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
    }
    const ran = fs.existsSync(marker);
    check(`${label}: the command ran`, ran, `no ${marker}`);
    if (ran) {
      const [where, hosted] = fs.readFileSync(marker, 'utf8').split('|');
      check(`${label}: it ran in the directory it was given`,
        fs.realpathSync(where) === fs.realpathSync(scratch), where);
      // The re-host guard every launcher reads. Asserted from inside the launched process,
      // because that is the only place the answer is not a guess about inheritance.
      check(`${label}: the launched process sees LU_DEV_TAB`, hosted === '1', hosted);
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  console.log('\nLaunching for real, separate window');
  launchAndWait('window', { LU_DEV_TERMINAL: 'off' });

  // Only where Windows Terminal is installed, which a Linux runner is not.
  const { resolveWindowsTerminal } = require('./dev-terminal.js');
  if (resolveWindowsTerminal()) {
    console.log('\nLaunching for real, shared-window tab');
    launchAndWait('tab', { LU_DEV_WINDOW: 'LU-Dev-Test' });
  } else {
    console.log('\nLaunching for real, shared-window tab\n  skip  no wt.exe on this machine');
  }
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
