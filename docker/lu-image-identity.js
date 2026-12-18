"use strict";
const fs = require("node:fs");
const path = require("node:path");
const FILE = "docker/lu-image-identity.json";
function normalized(value) {
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalized(value[key])]));
  return value;
}
function metadata(root) {
  const read = rel => JSON.parse(fs.readFileSync(path.join(root, rel), "utf8").replace(/^\uFEFF/, ""));
  const stamp = path.join(root, "config/lu-version.json");
  const version = read("config/version.json");
  if (typeof version.evejsVersion !== "string" || !version.evejsVersion) throw new Error("Missing image EveJS version");
  return { format: 1, version, luStamp: fs.existsSync(stamp) ? read("config/lu-version.json") : null };
}
function recordImageIdentity(root) {
  const file = path.join(root, FILE);
  fs.writeFileSync(file, JSON.stringify(metadata(root), null, 2) + "\n", { flag: "wx", mode: 0o644 });
}
function assertImageIdentity(root) {
  const expected = JSON.parse(fs.readFileSync(path.join(root, FILE), "utf8"));
  if (expected.format !== 1 || JSON.stringify(normalized(expected)) !== JSON.stringify(normalized(metadata(root)))) {
    throw new Error("The mounted config/version.json or config/lu-version.json differs from this image. Use an image built from the matching release/configuration; do not edit stamps to force world compatibility. No host settings were changed.");
  }
  return true;
}
if (require.main === module) {
  try {
    const root = path.resolve(__dirname, "..");
    if (process.argv[2] === "record") recordImageIdentity(root);
    else if (process.argv[2] === "check") assertImageIdentity(root);
    else throw new Error("Expected record (image build only) or check");
  } catch (error) { process.stderr.write(`[LU image] ${error.message}\n`); process.exitCode = 2; }
}
module.exports = { recordImageIdentity, assertImageIdentity, FILE };
