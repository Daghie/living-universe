"use strict";

// The client code delivered at login (LU Command and its corp window) has to fit
// under the login payload cap (clientLoginDelivery, 256 KiB after deflate and base64). Comments and
// blank lines are about a sixth of it and mean nothing to the client, so their
// text is dropped before it is packed. Each dropped line stays as an empty line,
// so line numbers in the client's tracebacks still match the source files (a run
// of empty lines costs almost nothing after deflate). Nothing else changes: a
// line inside a string is kept as it is, and so is a coding declaration.

const CODING = /^#.*coding[:=]/;
const TRIPLES = ['"""', "'''"];

// Where a line leaves the tokenizer: the string still open at its end (a triple
// quote, or a single quote continued with a trailing backslash), or null.
// Comments and single-line strings are skipped, so a quote inside either does
// not open anything; a backslash escapes the next character in any string.
function scanLine(line, open) {
  let i = 0;
  while (i < line.length) {
    if (open) {
      if (line[i] === "\\") { i += 2; continue; }
      if (line.startsWith(open, i)) { i += open.length; open = null; continue; }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (ch === "#") break;
    const triple = TRIPLES.find((quote) => line.startsWith(quote, i));
    if (triple) { open = triple; i += 3; continue; }
    if (ch === '"' || ch === "'") { open = ch; i += 1; continue; }
    i += 1;
  }
  // A single-quoted string ends with its line unless the line ends in a backslash.
  if (open && open.length === 1 && !line.endsWith("\\")) open = null;
  return open;
}

function stripPython(source) {
  const out = [];
  let open = null; // the quote a string is open with at the start of the line, or null
  for (const raw of String(source || "").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const text = line.trim();
    if (!open && (text === "" || (text.startsWith("#") && !CODING.test(text)))) {
      out.push("");
      continue;
    }
    open = scanLine(line, open);
    out.push(open ? raw : line);
  }
  // Trailing empty lines carry no line numbers anyone will see.
  while (out.length && out[out.length - 1] === "") out.pop();
  return out.join("\n");
}

module.exports = { stripPython };
