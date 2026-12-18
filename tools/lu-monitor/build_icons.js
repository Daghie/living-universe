"use strict";

/**
 * Build the fitting view's icon cache.
 *
 * The fitting ring draws CCP's own art -- module icons, ship renders, slot
 * frames -- and every byte of it is already on this machine, inside the client
 * shared cache. Nothing here downloads anything and nothing here needs the
 * internet. What it needs is a chain of four lookups, and resolving that chain
 * costs a 150 MB parse of types.jsonl, so it is done once here rather than on
 * every panel start:
 *
 *   modules and charges   types.jsonl `iconID`
 *                           -> icons.jsonl `iconFile`   ("res:/ui/texture/icons/7_64_15.png")
 *                           -> tq/resfileindex.txt      ("02/0231f3db...")
 *                           -> ResFiles/02/0231f3db...  (a plain PNG)
 *
 *   ships                 types.jsonl `graphicID`
 *                           -> graphics.jsonl `iconFolder`
 *                           -> <folder>/<graphicID>_64.png and _512.jpg
 *                           -> the same resfileindex hop
 *
 * The output holds the ResFiles-relative path and nothing else, so serving an
 * icon at runtime is one map lookup and a read stream. The resfiles are stored
 * uncompressed -- the bytes on disk start with the PNG or JPEG magic -- so
 * there is no decode step either.
 *
 *   node build_icons.js icons.json
 *   node build_icons.js icons.json --client "G:\Eve-SP-Lab\client\EVE Online - 3396210"
 *
 * Run once per client build, like build_names.js. The output is regenerable and
 * is not source.
 *
 * The client cache is the one input that is not in this tree and not in git, so
 * its absence is reported and exits non-zero rather than writing a cache that
 * would resolve every icon to a file that is not there. The panel treats a
 * missing icons.json as "draw the text fitting view", which is what the fitting
 * tab looked like before any of this existed.
 */

const fs = require("fs");
const path = require("path");

const TREE_ROOT = path.join(__dirname, "..", "..");
const SDE_ROOT = path.join(TREE_ROOT, "_local", "sde");

// Where a stock ClientSETUP install puts the shared cache. Only a hint: the
// --client flag and EVEJS_CLIENT_PATH both win, and both are what a machine
// that keeps its client elsewhere uses.
const CLIENT_PATH_HINTS = [
  "G:\\Eve-SP-Lab\\client\\EVE Online - 3396210",
  "C:\\EVE\\SharedCache",
];

// The chrome. These are the genuine fitting-window and ship-UI textures, named
// by the part of the path that identifies them: "fitting/slotactive" is
// res:/ui/texture/classes/fitting/slotactive.png. Listing them rather than
// sweeping the two folders keeps the cache to the 40-odd files the page draws
// instead of all 234, and makes a rename in a future client build a build-time
// warning rather than a silently blank ring.
const CHROME_FILES = [
  // The ring itself.
  "fitting/fittingbase",
  "fitting/fittingbase_basecircle",
  "fitting/fittingbase_overlay",
  "fitting/fittingbase_gauge",
  "fitting/fittingbase_dotproduct",
  "fitting/fittingcirclestencil",
  // Slot frames, in the four states a slot can be in.
  "fitting/moduleframe",
  "fitting/moduleframedots",
  "fitting/moduleslotfill",
  "fitting/modulewarningframe",
  "fitting/slotactive",
  "fitting/slotpassive",
  "fitting/slottaken",
  "fitting/slotleft",
  "fitting/slotoverheated",
  "fitting/slotwarningicon",
  // Hardpoint pips and the slot-family filter icons, which double as the
  // legend for each arc.
  "fitting/iconturrethardpoint",
  "fitting/iconlauncherhardpoint",
  "fitting/filtericonhighslot",
  "fitting/filtericonmediumslot",
  "fitting/filtericonlowslot",
  "fitting/filtericonrigslot",
  "fitting/filtericondrones",
  "fitting/filtericonresources",
  "fitting/filtericonskills",
  // Ship UI. The capacitor cells and the module slot art the in-space HUD
  // draws, which is what makes the ring look like the game rather than like a
  // web page imitating it.
  "shipui/mainbgcircle",
  "shipui/mainunderlay",
  "shipui/slotmain",
  "shipui/slotbase",
  "shipui/slotglow",
  "shipui/slothilite",
  "shipui/slotsolidbackground",
  "shipui/slotquantityunderlay",
  "shipui/slotstackunderlay",
  "shipui/capacitorcell",
  "shipui/capacitorcellglow",
  "shipui/gauge1",
  "shipui/gauge2",
  "shipui/gauge3",
  "shipui/gaugefill",
  "shipui/slotdamage_base",
];

// Every stats icon, unfiltered. There are 34 of them, they are 1-2 KB each, and
// which ones the cargo and hold readouts want is a page decision -- pinning that
// list here would mean a rebuild every time the page grows a row.
const CHROME_STATS_ICONS = [
  "activedefenses", "aligntime", "alphastrike", "armorhp", "armorrepairrate",
  "bandwidth", "controlrange", "dronedps", "dronerange", "emresistance",
  "explosiveresistance", "fuel", "hullrepairrate", "inertiamodifier",
  "kineticresistance", "magneticsensorstrength", "mass", "maximumlockedtargets",
  "missiledps", "passivedefenses", "passiveshieldrecharge", "scanresolution",
  "sensorstrength", "shieldboostrate", "shieldhp", "signatureradius",
  "structurehp", "thermalresistance", "turretdps", "warpspeed",
];

// The client's own window icons -- the marks on the neocom and on every window
// title bar -- which the territory map draws as one of its three marker styles.
// These live under a different prefix from everything above: the fitting art is
// res:/ui/texture/classes/..., these are res:/ui/texture/windowicons/....
//
// Pinned rather than swept, unlike the stats icons. There are two hundred of
// them and the map's vocabulary is fifteen words long; a sweep would cache a
// hundred and eighty-five paths nothing asks for and, worse, would turn a
// renamed icon from a build-time warning into a marker that is silently blank.
const CHROME_WINDOW_ICONS = [
  // Bases: the seat, then the five trades.
  "corporation", "miningledger", "industry", "concord", "fleet", "securitystatus",
  // Fleets: what the wing is carrying or what it is for. The mining fleet gets
  // the ore hold rather than the ledger, so the wing and the outpost that sent
  // it stay two different marks.
  "orehold", "cargo", "criminal", "stop",
  // The fallback, and the client's own word for it.
  "other",
];

function parseArguments(argv) {
  const options = { output: null, client: null, quiet: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--client") options.client = argv[index + 1], index += 1;
    else if (argument === "--quiet") options.quiet = true;
    else if (argument.startsWith("--")) {
      process.stderr.write(`unknown argument: ${argument}\n`);
      process.exit(2);
    } else if (options.output === null) options.output = argument;
  }
  return options;
}

/**
 * Newest `eve-online-static-data-<build>-jsonl` directory under _local/sde,
 * matching how build_names.js and the server itself discover the SDE.
 */
function resolveSdeDirectory() {
  try {
    return fs.readdirSync(SDE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() &&
        /^eve-online-static-data-\d+-jsonl$/i.test(entry.name))
      .map((entry) => path.join(SDE_ROOT, entry.name))
      .sort((left, right) => right.localeCompare(left))[0] || null;
  } catch (_error) {
    return null;
  }
}

/**
 * The client shared cache root -- the directory holding both `tq` and
 * `ResFiles`.
 *
 * EVEJS_CLIENT_PATH is what tools/ClientSETUP/scripts/EvEJSConfig.bat sets, and
 * it points one level deeper, at `<root>\tq`. Accepting either spelling means
 * the person who already configured the launcher does not configure a second
 * path here.
 */
function resolveClientRoot(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  const fromEnvironment = String(process.env.EVEJS_CLIENT_PATH || "").trim();
  if (fromEnvironment) candidates.push(fromEnvironment);
  candidates.push(...CLIENT_PATH_HINTS);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    // Either spelling: the cache root, or the `tq` inside it.
    for (const root of [resolved, path.dirname(resolved)]) {
      if (fs.existsSync(path.join(root, "tq", "resfileindex.txt")) &&
        fs.existsSync(path.join(root, "ResFiles"))) {
        return root;
      }
    }
  }
  return null;
}

/**
 * `res:/...` -> ResFiles-relative path, for every entry in the client's index.
 *
 * The file is 20 MB of comma-separated lines and the first two fields are the
 * only ones that matter here; the md5 and the two sizes after them are the
 * downloader's business. Keys are lowercased because the SDE and the index do
 * not agree on case for every path, and the client's own resolver is
 * case-insensitive.
 */
function loadResFileIndex(clientRoot) {
  const index = new Map();
  const text = fs.readFileSync(path.join(clientRoot, "tq", "resfileindex.txt"), "utf8");
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const comma = line.indexOf(",");
    if (comma <= 0) continue;
    const second = line.indexOf(",", comma + 1);
    if (second <= comma) continue;
    index.set(
      line.slice(0, comma).trim().toLowerCase(),
      line.slice(comma + 1, second).trim(),
    );
  }
  return index;
}

function loadJsonl(sdeDirectory, fileName) {
  const filePath = path.join(sdeDirectory, fileName);
  const records = new Map();
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record && record._key !== undefined) records.set(Number(record._key), record);
    } catch (_error) {
      // One malformed line costs one icon, not the cache.
    }
  }
  return records;
}

/**
 * types.jsonl streamed a line at a time.
 *
 * 150 MB and 52,591 records: readFileSync on it peaks around a gigabyte once V8
 * has the string and the parsed objects alive at the same time, so this yields
 * the four fields the cache wants and keeps nothing else.
 */
function* streamTypes(sdeDirectory) {
  const filePath = path.join(sdeDirectory, "types.jsonl");
  const handle = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let carry = "";
    for (;;) {
      const read = fs.readSync(handle, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      const chunk = carry + buffer.toString("utf8", 0, read);
      const lines = chunk.split("\n");
      carry = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          yield JSON.parse(line);
        } catch (_error) { /* one line, one icon */ }
      }
    }
    if (carry.trim()) {
      try {
        yield JSON.parse(carry);
      } catch (_error) { /* trailing partial line */ }
    }
  } finally {
    fs.closeSync(handle);
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options.output) {
    process.stderr.write("usage: node build_icons.js <output.json> [--client <shared cache>]\n");
    process.exit(2);
  }
  const say = (line) => { if (!options.quiet) process.stderr.write(line + "\n"); };

  const sdeDirectory = resolveSdeDirectory();
  if (!sdeDirectory) {
    process.stderr.write(
      `No SDE under ${SDE_ROOT}. It is generated, not in git -- see\n` +
      "docs/SHIP-DOCTRINES.md for where item names come from.\n",
    );
    process.exit(1);
  }

  const clientRoot = resolveClientRoot(options.client);
  if (!clientRoot) {
    process.stderr.write(
      "No EVE client shared cache found. The icons are the client's own art and\n" +
      "live nowhere else, so there is nothing to build without it.\n\n" +
      "Point this at yours:\n" +
      "  node build_icons.js icons.json --client \"<...>\\EVE Online - 3396210\"\n\n" +
      "or set EVEJS_CLIENT_PATH, which tools/ClientSETUP/scripts/EvEJSConfig.bat\n" +
      "already sets for the launcher.\n",
    );
    process.exit(1);
  }
  say(`client:   ${clientRoot}`);
  say(`sde:      ${sdeDirectory}`);

  const resFiles = loadResFileIndex(clientRoot);
  say(`index:    ${resFiles.size} resfiles`);

  const iconFiles = loadJsonl(sdeDirectory, "icons.jsonl");
  const graphics = loadJsonl(sdeDirectory, "graphics.jsonl");
  say(`sde:      ${iconFiles.size} icons, ${graphics.size} graphics`);

  const resolve = (resPath) => resFiles.get(String(resPath || "").trim().toLowerCase()) || null;

  const icon = {};        // typeID -> 64px icon, modules and everything else
  const render = {};      // typeID -> 512px ship render, hulls only
  const missing = { iconID: 0, graphicID: 0, resfile: 0 };
  let typeCount = 0;

  for (const type of streamTypes(sdeDirectory)) {
    typeCount += 1;
    const typeID = Number(type._key);
    if (!Number.isFinite(typeID) || typeID <= 0) continue;

    // Ships first: a hull with a graphic wants its render, not the generic
    // group icon a few of them also carry.
    const graphic = type.graphicID ? graphics.get(Number(type.graphicID)) : null;
    const folder = graphic && graphic.iconFolder
      ? String(graphic.iconFolder).replace(/\/+$/, "")
      : null;
    if (folder) {
      const small = resolve(`${folder}/${type.graphicID}_64.png`);
      const large = resolve(`${folder}/${type.graphicID}_512.jpg`);
      if (small) icon[typeID] = small;
      if (large) render[typeID] = large;
      if (small || large) continue;
      missing.resfile += 1;
    } else if (type.graphicID) {
      missing.graphicID += 1;
    }

    if (type.iconID) {
      const entry = iconFiles.get(Number(type.iconID));
      const resolved = entry ? resolve(entry.iconFile) : null;
      if (resolved) icon[typeID] = resolved;
      else if (!entry) missing.iconID += 1;
      else missing.resfile += 1;
    }
  }

  const chrome = {};
  const chromeMissing = [];
  // Name in the cache, and the res: path it comes from. The two are the same
  // string for the fitting art and are not for the window icons, which is why
  // the pair is carried rather than a prefix being assumed at the bottom.
  const chromeWanted = [
    ...CHROME_FILES.map((name) => [name, `res:/ui/texture/classes/${name}.png`]),
    ...CHROME_STATS_ICONS.map((name) => [`fitting/statsicons/${name}`,
      `res:/ui/texture/classes/fitting/statsicons/${name}.png`]),
    ...CHROME_WINDOW_ICONS.map((name) => [`windowicons/${name}`,
      `res:/ui/texture/windowicons/${name}.png`]),
  ];
  for (const [name, resPath] of chromeWanted) {
    const resolved = resolve(resPath);
    if (resolved) chrome[name] = resolved;
    else chromeMissing.push(name);
  }

  // A renamed texture in a future client build must be loud: the ring would
  // draw without it and look subtly wrong rather than break, which is exactly
  // the failure nobody notices.
  if (chromeMissing.length > 0) {
    say(`warning:  ${chromeMissing.length} chrome textures are not in this ` +
      `client build: ${chromeMissing.join(", ")}`);
  }

  // The market groups' pictures: iconID -> 64px icon, for the ids marketTree.json uses (a missing tree just means none).
  const groupIcon = {};
  try {
    const tree = JSON.parse(fs.readFileSync(path.join(__dirname, "marketTree.json"), "utf8"));
    for (const row of Object.values(tree.groups || {})) {
      const iconID = Number(row && row[2]);
      if (!iconID || groupIcon[iconID]) continue;
      const entry = iconFiles.get(iconID);
      const resolved = entry ? resolve(entry.iconFile) : null;
      if (resolved) groupIcon[iconID] = resolved;
    }
  } catch (_error) { /* no market tree here: the groups stay without pictures */ }

  const clientBuild = /(\d{6,})/.exec(path.basename(clientRoot));
  const sdeBuild = /(\d{6,})/.exec(path.basename(sdeDirectory));
  const payload = {
    generatedAtMs: Date.now(),
    clientBuild: clientBuild ? clientBuild[1] : null,
    sdeBuild: sdeBuild ? sdeBuild[1] : null,
    // Recorded so the panel can say which cache a stale icons.json was built
    // against, and default to it when nothing else names one.
    clientRoot,
    icon,
    render,
    groupIcon,
    chrome,
  };

  fs.writeFileSync(options.output, JSON.stringify(payload), "utf8");
  say(
    `wrote ${options.output}: ${Object.keys(icon).length} icons, ` +
    `${Object.keys(render).length} ship renders, ` +
    `${Object.keys(chrome).length} chrome textures, from ${typeCount} types ` +
    `(${missing.iconID} unknown iconIDs, ${missing.graphicID} graphics with no ` +
    `icon folder, ${missing.resfile} not in this client build)`,
  );
}

if (require.main === module) {
  main();
}

module.exports = {
  resolveClientRoot, loadResFileIndex,
  CHROME_FILES, CHROME_STATS_ICONS, CHROME_WINDOW_ICONS,
};
