"use strict";

// Literal capability census, including same-directory and lazy runtime imports.
// Aliased/destructured or computed access still needs review; this is not a call graph.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(file) : file.endsWith(".js") ? [file] : [];
  });
}
const rows = [];
for (const file of walk(path.join(root, "server/src"))) {
  const source = fs.readFileSync(file, "utf8");
  if (!/(?:require|lazyRequire)\([\s\S]{0,100}?["'][^"']*(?:space\/runtime|\.\.?\/runtime)["']/.test(source)) continue;
  const methods = [...new Set([...source.matchAll(/spaceRuntime\s*\.\s*(\w+)/g)].map((m) => m[1]))].sort();
  rows.push({ file: path.relative(root, file).replace(/\\/g, "/"), methods });
}
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  console.log(`# Runtime capability census\n\nLiteral imports: ${rows.length}. Generated with \`node tools/runtime-capability-census.js\`.\n`);
  for (const row of rows) console.log(`- ${row.file}: ${row.methods.join(", ") || "indirect or aliased access; review manually"}`);
}
