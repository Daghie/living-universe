"use strict";

// Some rules in this suite are only checkable against source text -- "this file
// must call that one exactly once", "this orchestration must not reach for a
// ledger shortcut". They are real rules, but matching raw file text makes every
// one of them fire on a comment or a string that merely mentions the thing,
// which turns "explain why the shortcut is banned" into a test failure.
//
// `readCode` returns the file with comments and string bodies blanked out, so a
// match means the code does it. Newlines survive, so a reported offset still
// lines up with the file.

const fs = require("node:fs");

function blank(text) {
  return text.replace(/[^\n]/g, " ");
}

// `keepStrings` is for the one rule that has to read a literal out of the code --
// a service's own name is `super("account")`, and blanking the body blanks the
// answer. Comments still go, which is the half that matters there: a service name
// quoted in a comment is not a declaration.
//
// A single left-to-right scan: at any point we are in code, a line comment, a
// block comment, or one of the three string forms. Regex cannot do this, because
// a `//` inside a string and a quote inside a comment both have to be ignored.
function stripCommentsAndStrings(source, { keepStrings = false } = {}) {
  let out = "";
  let index = 0;
  const length = source.length;
  while (index < length) {
    const character = source[index];
    const next = source[index + 1];
    if (character === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      const stop = end === -1 ? length : end;
      out += blank(source.slice(index, stop));
      index = stop;
      continue;
    }
    if (character === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? length : end + 2;
      out += blank(source.slice(index, stop));
      index = stop;
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      const quote = character;
      let cursor = index + 1;
      while (cursor < length) {
        if (source[cursor] === "\\") {
          cursor += 2;
          continue;
        }
        if (source[cursor] === quote) {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      if (keepStrings) {
        out += source.slice(index, cursor);
        index = cursor;
        continue;
      }
      // Keep the quotes so `"` still reads as a string boundary, blank the body.
      out += quote + blank(source.slice(index + 1, Math.max(index + 1, cursor - 1))) + quote;
      index = cursor;
      continue;
    }
    out += character;
    index += 1;
  }
  return out;
}

// Regular expression literals are left alone deliberately. Telling `/re/` from a
// division needs a parser, and no rule in this suite has wanted one.
function readCode(filePath, options) {
  return stripCommentsAndStrings(fs.readFileSync(filePath, "utf8"), options);
}

module.exports = { readCode, stripCommentsAndStrings };
