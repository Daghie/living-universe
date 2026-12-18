"use strict";

// Release asset for the LU Standard Market (script only; NOTHING is uploaded).
//   node tools/standard-market/make-release-asset.js --standard-market <folder: market.sqlite + SHA256SUMS> --out <NEW folder> [--expect-sha <64 hex>]
// Writes <out>/market.sqlite.zst plus two one-line sums files:
//   market.sqlite.zst.sha256  (<sha of the .zst>  market.sqlite.zst)
//   market.sqlite.sha256      (<sha of the raw file>  market.sqlite; check after decompressing)
// then proves the round trip: `zstd -t`, and a decompress whose SHA-256 equals the sealed file's.
// Any failure (carry file missing or wrong SHA, zstd missing, round trip differs) exits 1 and leaves no asset.

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { verifyFolder, sha256File } = require("../lu-update/standardMarket.js");

function fail(message) {
  const e = new Error(message);
  e.red = true;
  throw e;
}

function makeAsset({ standardMarketDir, out, expectSha = null, zstd = "zstd" }) {
  const carry = verifyFolder(path.resolve(standardMarketDir), { expectSha });
  if (!carry.ok) fail(`${carry.code}: ${carry.message}`);
  if (fs.existsSync(out) && fs.readdirSync(out).length) fail(`--out must be a new or empty folder: ${out}`);
  fs.mkdirSync(out, { recursive: true });
  const asset = path.join(out, "market.sqlite.zst");
  const cleanup = () => { fs.rmSync(out, { recursive: true, force: true }); };
  try {
    const c = spawnSync(zstd, ["-19", "-T0", "-q", "--no-progress", "-o", asset, carry.file], { encoding: "utf8" });
    if (c.error || c.status !== 0) fail(`zstd compress failed: ${c.error ? c.error.message : c.stderr}`);
    const t = spawnSync(zstd, ["-t", "-q", asset], { encoding: "utf8" });
    if (t.error || t.status !== 0) fail(`zstd -t failed: ${t.error ? t.error.message : t.stderr}`);
    const d = spawnSync(zstd, ["-d", "-c", "-q", asset], { maxBuffer: 1 << 30 });
    if (d.error || d.status !== 0) fail(`zstd -d failed: ${d.error ? d.error.message : d.stderr}`);
    const back = crypto.createHash("sha256").update(d.stdout).digest("hex");
    if (back !== carry.sha256) fail(`The decompressed asset has SHA-256 ${back}, expected ${carry.sha256}.`);
    const zstSha = sha256File(asset);
    // One line per file so `sha256sum -c` (Linux) and a plain compare of the first token (Windows) both work.
    fs.writeFileSync(path.join(out, "market.sqlite.zst.sha256"), `${zstSha}  market.sqlite.zst\n`);
    fs.writeFileSync(path.join(out, "market.sqlite.sha256"), `${carry.sha256}  market.sqlite\n`);
    return { out, zstSha, rawSha: carry.sha256, size: fs.statSync(asset).size };
  } catch (e) {
    cleanup();
    throw e;
  }
}

if (require.main === module) {
  const a = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, "")] = argv[i + 1];
  try {
    const r = makeAsset({ standardMarketDir: a["standard-market"], out: a.out, expectSha: a["expect-sha"] || null });
    process.stdout.write(`Asset ready: ${r.out}/market.sqlite.zst (${r.size} bytes) sha256 ${r.zstSha}; raw ${r.rawSha}\n`);
  } catch (e) {
    process.stderr.write(`RED: ${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { makeAsset };
