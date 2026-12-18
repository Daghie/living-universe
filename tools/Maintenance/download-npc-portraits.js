#!/usr/bin/env node
"use strict";

/**
 * download-npc-portraits.js
 *
 * Downloads CCP's portraits for NPC characters (mission agents and the CEOs and
 * founders of NPC corporations) from CCP's public image service into this
 * install's portrait folder, <storeRoot>/images/Character. Without them those
 * characters show the "hi" placeholder.
 *
 * The images belong to CCP and are never shipped with EvEJS; each install
 * downloads its own copy.
 *
 * - It never overwrites a file, so player portraits are always safe.
 * - It skips what is already there, so it can be stopped and run again.
 * - It touches no game data and the server may be running.
 *
 * Native:  GetNpcPortraits.bat in this folder, or
 *          node tools/Maintenance/download-npc-portraits.js [options]
 * Docker:  docker compose run --rm --no-deps maintenance npc-portraits [options]
 *
 * Options:
 *   --sizes all|512|256,512   which sizes to download (default: all)
 *   --connections <1-16>      downloads at once (default: 8)
 *   --dry-run                 count what is missing, download nothing
 *   --limit <n>               only the first n characters (for testing)
 */

const fs = require("fs");
const path = require("path");

const SERVER_SRC = path.join(__dirname, "..", "..", "server", "src");

const ALL_SIZES = Object.freeze([32, 64, 128, 256, 512, 1024]);
// NPC characters live in this range. Anything outside it could be a player,
// whose portrait this tool must never touch.
const NPC_CHARACTER_ID_MIN = 3_000_000;
const NPC_CHARACTER_ID_MAX = 3_999_999;
const IMAGE_SERVICE = "https://images.evetech.net";
const USER_AGENT = "EvEJS-NPC-Portraits";
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 4;
const MAX_PORTRAIT_BYTES = 4 * 1024 * 1024;

function isNpcCharacterID(value) {
  return Number.isSafeInteger(value) &&
    value >= NPC_CHARACTER_ID_MIN &&
    value <= NPC_CHARACTER_ID_MAX;
}

function parseSizes(text) {
  const value = String(text || "all").trim().toLowerCase();
  if (value === "all") return [...ALL_SIZES];
  const sizes = value.split(/[,;\s]+/).filter(Boolean).map(Number);
  if (sizes.length === 0) throw new Error("--sizes needs at least one size");
  for (const size of sizes) {
    if (!ALL_SIZES.includes(size)) {
      throw new Error(`size ${size} is not one of ${ALL_SIZES.join(", ")}`);
    }
  }
  return [...new Set(sizes)].sort((left, right) => left - right);
}

function parseArgs(argv) {
  const options = { sizes: [...ALL_SIZES], connections: 8, dryRun: false, limit: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`${argument} needs a value`);
      index += 1;
      return argv[index];
    };
    if (argument === "--sizes") options.sizes = parseSizes(next());
    else if (argument === "--connections") {
      const connections = Number(next());
      if (!Number.isInteger(connections) || connections < 1 || connections > 16) {
        throw new Error("--connections must be a whole number from 1 to 16");
      }
      options.connections = connections;
    } else if (argument === "--limit") {
      const limit = Number(next());
      if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be 1 or more");
      options.limit = limit;
    } else if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`unknown option ${argument}`);
  }
  return options;
}

function tableRecords(payload) {
  if (!payload || typeof payload !== "object") return {};
  return payload.records && typeof payload.records === "object" ? payload.records : payload;
}

// Agents come from the agent catalog the server itself uses. NPC corporation
// CEOs and founders come from the corporations seed table; player
// corporations live in the database and are filtered out by the ID range.
function collectNpcCharacterIDs({ agents, corporationsPayload }) {
  const ids = new Set();
  for (const agent of agents || []) {
    const agentID = Number(agent && agent.agentID);
    if (isNpcCharacterID(agentID)) ids.add(agentID);
  }
  for (const record of Object.values(tableRecords(corporationsPayload))) {
    if (!record || typeof record !== "object") continue;
    for (const field of ["ceoID", "creatorID"]) {
      const characterID = Number(record[field]);
      if (isNpcCharacterID(characterID)) ids.add(characterID);
    }
  }
  return [...ids].sort((left, right) => left - right);
}

function loadNpcCharacterIDs() {
  const agentAuthority = require(path.join(SERVER_SRC, "services/agent/agentAuthority"));
  const { readStaticJsonTable } = require(path.join(
    SERVER_SRC,
    "services/_shared/staticJsonTableReader",
  ));
  const corporations = readStaticJsonTable("corporations");
  return collectNpcCharacterIDs({
    agents: agentAuthority.listAgents(),
    corporationsPayload: corporations.success ? corporations.data : null,
  });
}

// One job per missing file. A .jpg or .png already there, whoever put it
// there, counts as present.
function planDownloads({ characterIDs, sizes, targetDir }) {
  const present = new Set(fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : []);
  const jobs = [];
  for (const size of sizes) {
    for (const characterID of characterIDs) {
      const fileName = `${characterID}_${size}.jpg`;
      if (present.has(fileName) || present.has(`${characterID}_${size}.png`)) continue;
      jobs.push({ characterID, size, fileName });
    }
  }
  return { jobs, alreadyPresent: characterIDs.length * sizes.length - jobs.length };
}

function isCompleteJpeg(bytes) {
  const length = bytes.length;
  return length >= 100 &&
    bytes[0] === 0xff && bytes[1] === 0xd8 &&
    bytes[length - 2] === 0xff && bytes[length - 1] === 0xd9;
}

// Write to a private temporary name, then hard-link it into place. The link
// fails if the final name exists, so a file that appeared meanwhile (a player
// upload, or a second copy of this tool) is never replaced, and a reader never
// sees half a file.
function saveWithoutOverwrite(targetDir, fileName, bytes) {
  const finalPath = path.join(targetDir, fileName);
  const temporaryPath = path.join(
    targetDir,
    `.${fileName}.${process.pid}.${Date.now()}.part`,
  );
  fs.writeFileSync(temporaryPath, bytes, { flag: "wx" });
  try {
    fs.linkSync(temporaryPath, finalPath);
    return "saved";
  } catch (error) {
    if (error.code === "EEXIST") return "present";
    // Drives without hard links (exFAT, some network shares): check, then
    // rename. Not race-proof, but nothing else writes NPC portraits.
    if (["EPERM", "ENOTSUP", "ENOSYS", "EXDEV"].includes(error.code)) {
      if (fs.existsSync(finalPath)) return "present";
      fs.renameSync(temporaryPath, finalPath);
      return "saved";
    }
    throw error;
  } finally {
    fs.rmSync(temporaryPath, { force: true });
  }
}

function portraitUrl(characterID, size) {
  return `${IMAGE_SERVICE}/characters/${characterID}/portrait?size=${size}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchPortrait(fetchImpl, job) {
  const response = await fetchImpl(portraitUrl(job.characterID, job.size), {
    headers: { "User-Agent": USER_AGENT },
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status !== 200) {
    const retry = response.status === 429 || response.status >= 500;
    return { problem: `HTTP ${response.status}`, retry };
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_PORTRAIT_BYTES || !isCompleteJpeg(bytes)) {
    return { problem: `not a complete JPEG (${bytes.length} bytes)`, retry: true };
  }
  return { bytes };
}

async function downloadAll({
  jobs,
  targetDir,
  connections = 8,
  fetchImpl = fetch,
  retryDelayMs = 1000,
  onProgress = () => {},
}) {
  fs.mkdirSync(targetDir, { recursive: true });
  const queue = [...jobs];
  const result = { saved: 0, present: 0, failed: [] };
  let finished = 0;

  async function worker() {
    while (queue.length > 0) {
      const job = queue.shift();
      let outcome = null;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
        try {
          outcome = await fetchPortrait(fetchImpl, job);
        } catch (error) {
          outcome = { problem: error.message || String(error), retry: true };
        }
        if (!outcome.problem || !outcome.retry || attempt === MAX_ATTEMPTS) break;
        await sleep(retryDelayMs * attempt);
      }
      if (outcome.problem) {
        result.failed.push(`${job.fileName}: ${outcome.problem}`);
      } else {
        result[saveWithoutOverwrite(targetDir, job.fileName, outcome.bytes)] += 1;
      }
      finished += 1;
      onProgress(finished, jobs.length, result);
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, connections) }, worker));
  return result;
}

function printHelp() {
  const header = fs.readFileSync(__filename, "utf8").match(/\/\*\*([\s\S]*?)\*\//)[1];
  console.log(header.replace(/^ \* ?/gm, "").trim());
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return 0;
  }

  const portraitStore = require(path.join(SERVER_SRC, "services/character/portraitImageStore"));
  const targetDir = portraitStore.getCharacterPortraitRoot();

  let characterIDs = loadNpcCharacterIDs();
  if (characterIDs.length === 0) {
    console.error("No NPC characters found. Is the static data installed?");
    return 1;
  }
  if (options.limit > 0) characterIDs = characterIDs.slice(0, options.limit);

  const { jobs, alreadyPresent } = planDownloads({
    characterIDs,
    sizes: options.sizes,
    targetDir,
  });
  console.log(`NPC portraits for ${characterIDs.length} characters, sizes ${options.sizes.join(", ")}`);
  console.log(`  folder: ${targetDir}`);
  console.log(`  already present: ${alreadyPresent}, to download: ${jobs.length}`);
  if (options.dryRun || jobs.length === 0) {
    console.log(options.dryRun ? "Dry run: nothing was downloaded." : "Nothing to download.");
    return 0;
  }

  const started = Date.now();
  const result = await downloadAll({
    jobs,
    targetDir,
    connections: options.connections,
    onProgress(done, total, sofar) {
      if (done % 500 === 0 || done === total) {
        const seconds = Math.round((Date.now() - started) / 1000);
        console.log(`  ${done}/${total}  (${sofar.failed.length} failed)  ${seconds}s`);
      }
    },
  });

  console.log(`Saved ${result.saved} portraits.`);
  if (result.failed.length > 0) {
    for (const line of result.failed.slice(0, 20)) console.log(`  failed: ${line}`);
    if (result.failed.length > 20) console.log(`  ... and ${result.failed.length - 20} more`);
    console.log(`${result.failed.length} downloads failed. Run the tool again to retry them.`);
  }
  console.log("No server restart is needed. Players who already saw the \"hi\" picture");
  console.log("must clear their EVE picture cache once (see doc/UPDATING.md).");
  return result.failed.length > 0 ? 1 : 0;
}

module.exports = {
  ALL_SIZES,
  collectNpcCharacterIDs,
  downloadAll,
  isCompleteJpeg,
  parseArgs,
  parseSizes,
  planDownloads,
  portraitUrl,
  saveWithoutOverwrite,
};

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`download-npc-portraits: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
