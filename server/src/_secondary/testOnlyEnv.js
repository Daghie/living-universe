"use strict";

// b24: ONE gate for test-only environment variables (short order durations, faster datacore accrual, ...).
//
// A test-only variable is honoured only when the server runs from a source checkout: a real `.git` at the
// repository root, i.e. a directory holding HEAD (a clone) or a file whose "gitdir:" target holds HEAD (a
// worktree). A bogus file or empty directory named .git does not count. A player install has none. Anywhere
// else it is refused with one WARN and the caller keeps its real behaviour. Such variables are never config
// keys, so no profile can carry them.
//
// readTestOnlyEnv(name, { parse, env, root, exists, warn }) -> the parsed value, or null when the variable is
// unset/empty, invalid (parse returned undefined or threw) or refused (no checkout). It logs one line per call
// when the variable is set (refused or honoured), so callers read it ONCE per process and keep the answer.
//   parse(raw) -> value | undefined   (undefined = invalid; `describe` names the accepted form in the WARN)

const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "../../..");

function isSourceCheckout({ root = REPO_ROOT } = {}) {
  const dotGit = path.join(root, ".git");
  let stat;
  try { stat = fs.statSync(dotGit); } catch { return false; }
  if (stat.isDirectory()) return fs.existsSync(path.join(dotGit, "HEAD"));
  if (!stat.isFile()) return false;
  let text;
  try { text = fs.readFileSync(dotGit, "utf8"); } catch { return false; }
  const match = /^gitdir:[ \t]*(\S.*?)[ \t]*$/m.exec(text);
  return Boolean(match) && fs.existsSync(path.join(path.resolve(root, match[1]), "HEAD"));
}

function readTestOnlyEnv(name, { parse = raw => raw, describe = "a valid value", env = process.env,
  root = REPO_ROOT, exists, warn } = {}) {
  const raw = env[name];
  if (raw === undefined || raw === "") return null;
  const say = warn || (message => require("../utils/logger").warn(message));
  let value;
  try { value = parse(String(raw)); } catch { value = undefined; }
  if (value === undefined || value === null) {
    say(`[TestOnlyEnv] ${name}=${raw} refused: ${describe} is required; real behaviour applies`);
    return null;
  }
  // `exists` is a test seam only: it answers for the whole checkout probe.
  if (!(exists ? exists(path.join(root, ".git")) : isSourceCheckout({ root }))) {
    say(`[TestOnlyEnv] ${name} refused: test-only, honoured in a source checkout, not in an install; real behaviour applies`);
    return null;
  }
  say(`[TestOnlyEnv] ${name}=${raw}: TEST ONLY, honoured in this source checkout`);
  return value;
}

// A whole number in [min, max], else undefined (for parse).
const integerIn = (min, max) => raw => {
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : undefined;
};

module.exports = { readTestOnlyEnv, isSourceCheckout, integerIn, REPO_ROOT };
