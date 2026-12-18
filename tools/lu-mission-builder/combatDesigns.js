"use strict";

// Mission builder v1 (#565): the hand-made LU combat designs (six in v1, thirteen since combat mix B2, 22 Nov 2026). Design:
// internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 2.5. Words: combatText.js.
//
// Each design has three jobs (66 designs in the content-ID plan since the 12 Dec 2026 variety batch, 39 before, design index = base * 3 + job):
//   clear   every wave destroyed (stock encounter-clear completion);
//   destroy one target structure destroyed (a killableStructure entry + completion.objectiveTargets);
//   recover the commander drops a can with one mission item when killed (stock container_on_trigger_kill),
//           brought back to the agent (killMission.objectiveTypeID).
// Waves name ROLES, not ships. The build tool turns a role into a hull class for the level (ROLE_HULL), takes
// that faction's stock mission-rat ships of that class (rosters.js) and adds ships until the site's summed
// hit points reach the stock median of its level (envelope.js; owner Q1 = A: 70-130 %). `weight` is a wave's
// share of the site's hit points. The commander (last wave of the last room) is the recover job's trigger.
// Decor: each room copies the exact props of one stock security room of the same pirate faction, chosen by
// the keywords below (most matching props wins, ties by template and room key), so the scenery is real
// client content of that faction. A room's `fallback` words (combat mix B2) count only when no unused room of
// the faction matches its own `decor` words, so a big debris field never beats a small room of the right kind.
// Target (destroy job): a stock Large Collidable Structure (group 319) whose hit points (shield + armour + hull)
// stay inside TARGET_HP_CAP for its tier (review B2 MUST 1, 22 Nov 2026: v1's range; the build fails otherwise).
// A target is a type name, or { typeID, label } when the stock name is not fit to show (the label is the words' name).

const JOBS = Object.freeze(["clear", "destroy", "recover"]);

// role -> hull class per level (index 1-5). Chosen so the average hit points per ship match the stock
// missions of the level (stock median EHP / NPC: L1 ~160 frigates, L2 ~790, L3 ~2,900, L4 ~13,800,
// L5 ~31,000), so a site meets about as many ships as a stock one, not a swarm of light hulls.
// b31 (owner order 52, design DESIGN-missions-variety-20261123.md ADDENDUM 52 B2): each level has its own enemy
// classes. L2 heavy = cruiser (L2 meets frigates, destroyers and cruisers); L4 screens alternate frigate and cruiser
// tacklers (a list = the role's ships take the classes in turn). L1 stays frigates, with a destroyer boss on "brawl"
// sites, only from the faction's own stock L1 roster (Sansha has none: frigate boss).
const ROLE_HULL = Object.freeze({
  screen: [null, "frigate", "frigate", "frigate", ["frigate", "cruiser"], "cruiser"],
  line: [null, "frigate", "destroyer", "cruiser", "battlecruiser", "battleship"],
  heavy: [null, "frigate", "cruiser", "battlecruiser", "battleship", "battleship"],
  commander: [null, "frigate", "cruiser", "battlecruiser", "battleship", "battleship"],
});
// An L1 destroyer (~950 EHP) is most of an L1 site (~1,275 EHP), so the boss may take up to this share there; the
// rest of the site is fewer frigates. Brawl sites only: the other L1 sites keep the all-frigate shape.
const L1_DESTROYER_BOSS_SHARE = 0.8;

// b31 Variety V1 (owner orders 43/44, design section 1/4): each job of a base has its OWN site (same rooms and decor,
// so the picker's layout rule is unchanged) with its own flavour; the three jobs of a base always get three different
// flavours, rotated by base and faction so a flavour is not tied to a job.
//   mixed  the design's roles as written, the most used stock ships first;
//   swarm  lighter mains (line -> screen; heavies kept: the L2 cruiser), smallest ships first: more, smaller ships;
//   brawl  heavier mains from L3 (line -> heavy; screens kept: L4 tacklers; at L2 the line stays destroyers so a 3-wave
//          site still meets 2 classes), biggest ships first, and the L1 destroyer boss.
// Each variant also starts the ship rotation at its own offset, so the same base does not show the same rat names.
const FLAVOURS = Object.freeze(["mixed", "swarm", "brawl"]);
const FLAVOUR_ROLES = Object.freeze({
  mixed: Object.freeze({}),
  swarm: Object.freeze({ line: "screen" }),
  brawl: Object.freeze({ line: "heavy" }),
});
function flavourOf(baseIndex, job, factionIndex) {
  const fixed = DESIGNS[baseIndex] && DESIGNS[baseIndex].flavour; // variety batch: a design may fix its own flavour
  if (fixed) return fixed;
  return FLAVOURS[(JOBS.indexOf(job) + baseIndex + factionIndex) % FLAVOURS.length];
}
function l1DestroyerBoss(flavour) {
  return flavour === "brawl";
}

// The faction's own structure name prefix ("{F} Lookout").
const STRUCTURE_PREFIX = Object.freeze({ guristas: "Guristas", angels: "Angel", blood: "Blood Raider",
  sanshas: "Sansha", serpentis: "Serpentis", rogue_drones: "Drone" });

// Levels from which a design's target is its `high` structure (more hit points), below it its `low` one.
const TARGET_HIGH_FROM_LEVEL = 3;
const TARGET_GROUP_ID = 319; // Large Collidable Structure
const TARGET_HP_CAP = Object.freeze({ low: 3500, high: 25000 });

const DESIGNS = Object.freeze([
  {
    key: "listeningPost",
    rooms: [
      { key: "room:lu-entry", label: "Picket", decor: ["Debris", "Wreck", "Rock", "Lookout"] },
      { key: "room:lu-post", label: "Listening Post", decor: ["Lookout", "Bunker", "Telescope", "Beacon", "Landing Pad"] },
    ],
    waves: [
      { room: 0, label: "Picket", trigger: "on_load", roles: ["screen", "screen", "line"], weight: 4 },
      { room: 1, label: "Post Guard", trigger: "on_room_active", roles: ["line", "screen", "heavy"], weight: 5 },
      { room: 1, label: "Post Commander", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "{F} Lookout", high: "Radio Telescope" },
    itemTypeID: 2595, // Encoded Data Chip
  },
  {
    key: "supplyCacheRaid",
    rooms: [
      { key: "room:lu-cache", label: "Supply Cache", decor: ["Silo", "Storage", "Armory", "Cargo", "Container", "Depot"] },
    ],
    waves: [
      { room: 0, label: "Cache Guard", trigger: "on_load", roles: ["screen", "line", "screen"], weight: 5 },
      { room: 0, label: "Cache Reinforcements", trigger: "wave_cleared", roles: ["line", "heavy"], weight: 4 },
      { room: 0, label: "Cache Overseer", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Starbase Storage Facility", high: "Pressure Silo" },
    itemTypeID: 28975, // Cargo Manifest
  },
  {
    key: "smugglerWaystation",
    rooms: [
      { key: "room:lu-checkpoint", label: "Checkpoint", decor: ["Barricade", "Barrier", "Wall", "Battery", "Junction"] },
      { key: "room:lu-waystation", label: "Waystation", decor: ["Habitation", "Stargate", "Freight", "Landing Pad", "Cargo"] },
    ],
    waves: [
      { room: 0, label: "Checkpoint Guard", trigger: "on_load", roles: ["screen", "screen", "line"], weight: 4 },
      { room: 1, label: "Waystation Guard", trigger: "on_room_active", roles: ["line", "heavy", "screen"], weight: 5 },
      { room: 1, label: "Waystation Boss", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Habitation Module - Roadhouse", high: "Smuggler Stargate" },
    itemTypeID: 29150, // Encrypted Ship Log
  },
  {
    key: "hiddenShipyard",
    rooms: [
      { key: "room:lu-approach", label: "Approach", decor: ["Rock", "Asteroid", "Debris", "Cloud"] },
      { key: "room:lu-docks", label: "Outer Docks", decor: ["Landing Pad", "Freight", "Elevator", "Junction"] },
      { key: "room:lu-yard", label: "Shipyard", decor: ["Shipyard", "Assembly", "Construct", "Factory"] },
    ],
    waves: [
      { room: 0, label: "Yard Pickets", trigger: "on_load", roles: ["screen", "screen"], weight: 2 },
      { room: 1, label: "Dock Guard", trigger: "on_room_active", roles: ["line", "screen", "line"], weight: 3 },
      { room: 2, label: "Yard Defence", trigger: "on_room_active", roles: ["heavy", "line", "screen"], weight: 4 },
      { room: 2, label: "Yard Master", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Landing Pad", high: "Dirty Shipyard" },
    itemTypeID: 17893, // High-Tech Data Chip
  },
  {
    key: "convoyAmbush",
    rooms: [
      { key: "room:lu-convoy", label: "Convoy Muster", decor: ["Stationary", "Cargo", "Wreck", "Freight", "Debris"] },
    ],
    waves: [
      { room: 0, label: "Convoy Escort", trigger: "on_load", roles: ["screen", "line", "screen"], weight: 4 },
      { room: 0, label: "Convoy Main Body", trigger: "timer", delaySeconds: 60, roles: ["line", "heavy"], weight: 4 },
      { room: 0, label: "Convoy Rearguard", trigger: "wave_cleared", roles: ["heavy", "line"], weight: 1 },
      { room: 0, label: "Convoy Leader", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Stationary Tayra", high: "Cargo Rig" },
    itemTypeID: 27276, // Black Box
  },
  {
    key: "commandRelay",
    rooms: [
      { key: "room:lu-perimeter", label: "Perimeter", decor: ["Battery", "Wall", "Barrier", "Bunker"] },
      { key: "room:lu-outer", label: "Outer Relay", decor: ["Power", "Junction", "Elevator", "Lookout"] },
      { key: "room:lu-relay", label: "Command Relay", decor: ["Tower", "Bunker", "Telescope", "Relay", "Array"] },
    ],
    waves: [
      { room: 0, label: "Perimeter Guard", trigger: "on_load", roles: ["screen", "line"], weight: 2 },
      { room: 1, label: "Relay Guard", trigger: "on_room_active", roles: ["line", "heavy", "screen"], weight: 3 },
      { room: 2, label: "Relay Defence", trigger: "on_room_active", roles: ["heavy", "line", "heavy"], weight: 4 },
      { room: 2, label: "Relay Commander", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Scanner Post", high: "Broadcast Tower" },
    itemTypeID: 28190, // MicroLink Encoder/Decoder
  },
  // Combat mix B2 (owner order item 7, 22 Nov 2026): seven more designs, appended so every earlier ID stays put
  // (base index 6-12 = design index 18-38). Design: internal-docs/reviewers/missions/DESIGN-combat-missions-mix-B2-20261122.md.
  // A few rooms have fallback words (Debris, Cloud, Walkway) so the factions with few stock rooms (Sansha: 33) still find
// one; they count only when no unused room matches the room's own words (review B2 MUST 2).
  {
    key: "boosterLab",
    rooms: [
      { key: "room:lu-lab-approach", label: "Approach", decor: ["Rock", "Cloud", "Debris"] },
      { key: "room:lu-lab", label: "Booster Lab", decor: ["Habitation", "Storage", "Silo", "Factory", "Colony"] },
    ],
    waves: [
      { room: 0, label: "Lab Pickets", trigger: "on_load", roles: ["screen", "screen", "line"], weight: 3 },
      { room: 1, label: "Lab Guard", trigger: "on_room_active", roles: ["line", "heavy", "screen"], weight: 5 },
      { room: 1, label: "Lab Chemist", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Habitation Module - Residential", high: { typeID: 28616, label: "Laboratory" } }, // Gallentean Laboratory w/scientists, 8,400 hp
    itemTypeID: 11013, // Drug Contact List
  },
  {
    key: "gateCamp",
    rooms: [
      { key: "room:lu-gatecamp", label: "Gate Camp", decor: ["Stargate", "Barrier", "Battery", "Wall"] },
    ],
    waves: [
      { room: 0, label: "Camp Tacklers", trigger: "on_load", roles: ["screen", "line", "screen"], weight: 4 },
      { room: 0, label: "Camp Reinforcements", trigger: "timer", delaySeconds: 45, roles: ["line", "heavy"], weight: 4 },
      { room: 0, label: "Camp Heavies", trigger: "wave_cleared", roles: ["heavy", "line"], weight: 1 },
      { room: 0, label: "Camp Boss", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "{F} Battery", high: { typeID: 16852, label: "Tactical Outpost" } }, // Caldari Deadspace Tactical Outpost, 12,000 hp
    itemTypeID: 19730, // Communications Logs
  },
  {
    key: "miningColonyRaid",
    rooms: [
      { key: "room:lu-colony-belt", label: "Occupied Belt", decor: ["AstroFarm", "Drill", "Rock", "Asteroid"] },
      { key: "room:lu-colony", label: "Mining Colony", decor: ["Colony", "Micro-Colony", "Factory", "Construct"] },
    ],
    waves: [
      { room: 0, label: "Belt Raiders", trigger: "on_load", roles: ["screen", "screen"], weight: 2 },
      { room: 1, label: "Colony Occupiers", trigger: "on_room_active", roles: ["line", "screen", "line"], weight: 4 },
      { room: 1, label: "Colony Heavies", trigger: "wave_cleared", roles: ["heavy", "line"], weight: 3 },
      { room: 1, label: "Raid Leader", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Asteroid Deadspace Mining Post", high: "Asteroid Deadspace Mining Colony" }, // 500 / 24,000 hp
    itemTypeID: 29278, // Physical Samples
  },
  {
    key: "slaverCompound",
    rooms: [
      { key: "room:lu-compound-wall", label: "Outer Wall", decor: ["Wall", "Barricade", "Bunker", "Barrier"] },
      { key: "room:lu-compound-pens", label: "Holding Pens", decor: ["Habitation", "Bunker", "Chapel", "Elevator", "Corpse", "Armory"],
        fallback: ["Debris"] },
    ],
    waves: [
      { room: 0, label: "Wall Guard", trigger: "on_load", roles: ["screen", "line"], weight: 3 },
      { room: 1, label: "Pen Guard", trigger: "on_room_active", roles: ["line", "heavy", "screen"], weight: 5 },
      { room: 1, label: "Slavemaster", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "{F} Barricade", high: "{F} Bunker" },
    itemTypeID: 11635, // Personal Information Data
  },
  {
    key: "wreckYard",
    rooms: [
      { key: "room:lu-wreckyard", label: "Wreck Yard", decor: ["Wreck", "Ghost Ship", "Debris", "Superstructure"] },
    ],
    waves: [
      { room: 0, label: "Salvage Crew", trigger: "on_load", roles: ["screen", "screen", "line"], weight: 3 },
      { room: 0, label: "Salvage Escort", trigger: "timer", delaySeconds: 60, roles: ["line", "heavy"], weight: 4 },
      { room: 0, label: "Yard Heavies", trigger: "wave_cleared", roles: ["heavy"], weight: 2 },
      { room: 0, label: "Yard Boss", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Stationary Mammoth", high: "Asteroid Installation" }, // 1,800 / 16,000 hp
    itemTypeID: 2900, // Recovered Data Core
  },
  {
    key: "fuelDepot",
    rooms: [
      { key: "room:lu-depot-pumps", label: "Pumping Station", decor: ["Power", "Silo", "Junction", "Array"], fallback: ["Debris"] },
      { key: "room:lu-depot-tanks", label: "Fuel Tanks", decor: ["Storage", "Pressure Silo", "Silo", "Tank", "Gas/Storage"],
        fallback: ["Cloud", "Debris"] },
    ],
    waves: [
      { room: 0, label: "Pump Guard", trigger: "on_load", roles: ["screen", "line", "screen"], weight: 3 },
      { room: 1, label: "Tank Guard", trigger: "on_room_active", roles: ["heavy", "line"], weight: 4 },
      { room: 1, label: "Tank Reserve", trigger: "wave_cleared", roles: ["heavy", "line"], weight: 2 },
      { room: 1, label: "Depot Master", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    // high: the group 319 Gas/Storage Silo (15,500 hp; its stock name carries a mission tag), not 10788 (scenery, 100M hull)
    target: { low: "Starbase Auxiliary Power Array", high: { typeID: 19533, label: "Gas/Storage Silo" } },
    itemTypeID: 29936, // Accounting Records
  },
  {
    key: "asteroidHideout",
    rooms: [
      { key: "room:lu-hideout-approach", label: "Approach", decor: ["Hollow Asteroid", "Rock", "Cloud"] },
      { key: "room:lu-hideout-docks", label: "Docks", decor: ["Freight Pad", "Landing Pad", "Elevator", "Junction"],
        fallback: ["Walkway", "Debris"] },
      { key: "room:lu-hideout", label: "Hideout", decor: ["Asteroid Station", "Colony Tower", "Construct", "Colony"] },
    ],
    waves: [
      { room: 0, label: "Hideout Pickets", trigger: "on_load", roles: ["screen", "screen"], weight: 2 },
      { room: 1, label: "Dock Guard", trigger: "on_room_active", roles: ["line", "screen", "line"], weight: 3 },
      { room: 2, label: "Hideout Defence", trigger: "on_room_active", roles: ["heavy", "line", "heavy"], weight: 4 },
      { room: 2, label: "Hideout Boss", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: "Freight Pad", high: "Asteroid Colony" }, // 2,500 / 12,000 hp
    itemTypeID: 28896, // Router Encryption Key
  },
  // Variety batch (owner order 12 Dec 2026, plan "More variety for LU combat missions"): nine more designs, appended
  // (base index 13-21 = design index 39-65) so every earlier ID stays put. Each has a fixed `flavour` and/or `pattern`
  // where its story needs one, and `factions`: the pirate factions that run it (a drone hive is for drones only).
  // `markObjective` puts the job in the overview name of the target ("Distress Beacon [DESTROY]"), so a player who
  // never reads the briefing still sees what to shoot. Waves stay a FIXED list ending in one commander: a timer wave
  // never repeats, so no site can be farmed (Beacon Race: the last timer wave is the commander's "Last Stand").
  {
    key: "beaconRace",
    pattern: "trickle",
    maxRooms: 1,
    minWaves: 3,
    factions: ["guristas", "angels", "blood", "sanshas", "serpentis"],
    markObjective: true,
    rooms: [
      { key: "room:lu-beacon", label: "Beacon Field", decor: ["Beacon", "Debris", "Wreck", "Lookout"], fallback: ["Rock", "Cloud"] },
    ],
    waves: [
      { room: 0, label: "Beacon Pickets", trigger: "on_load", roles: ["screen", "screen", "line"], weight: 3 },
      { room: 0, label: "Reinforcements (more every 25 s)", trigger: "wave_cleared", roles: ["line", "screen", "line"], weight: 3 },
      { room: 0, label: "Heavy Reinforcements", trigger: "wave_cleared", roles: ["heavy", "line"], weight: 2 },
      { room: 0, label: "Last Stand", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 28854, label: "Distress Beacon" }, high: { typeID: 17140, label: "Distress Beacon" } },
    itemTypeID: 19730, // Communications Logs
  },
  {
    key: "siegeBattery",
    flavour: "brawl",
    factions: ["guristas", "angels", "blood", "sanshas"],
    markObjective: true,
    rooms: [
      { key: "room:lu-siege-approach", label: "Approach", decor: ["Debris", "Rock", "Wreck"], fallback: ["Cloud"] },
      { key: "room:lu-siege-line", label: "Battery Line", decor: ["Battery", "Wall", "Barrier", "Bunker"], fallback: ["Debris"] },
      { key: "room:lu-siege-command", label: "Gun Platform", decor: ["Bunker", "Tower", "Relay", "Array"], fallback: ["Battery", "Debris"] },
    ],
    waves: [
      { room: 0, label: "Outer Pickets", trigger: "on_load", roles: ["screen", "line"], weight: 2 },
      { room: 1, label: "Battery Crews", trigger: "on_room_active", roles: ["line", "heavy", "line"], weight: 4 },
      { room: 2, label: "Gun Platform Guard", trigger: "on_room_active", roles: ["heavy", "heavy", "line"], weight: 5 },
      { room: 2, label: "Siege Commander", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 17782, label: "Siege Battery" }, high: { typeID: 16848, label: "Siege Platform" } },
    itemTypeID: 28190, // MicroLink Encoder/Decoder
  },
  {
    key: "bloodPit",
    pattern: "trickle",
    maxRooms: 1,
    minWaves: 3,
    factions: ["angels", "blood", "sanshas", "serpentis"],
    markObjective: true,
    rooms: [
      { key: "room:lu-pit", label: "The Pit", decor: ["Wall", "Barrier", "Battery", "Chapel", "Habitation"], fallback: ["Debris", "Wreck"] },
    ],
    waves: [
      { room: 0, label: "Pit Fighters", trigger: "on_load", roles: ["screen", "screen", "line", "line", "line"], weight: 3 },
      { room: 0, label: "Pit Contenders", trigger: "wave_cleared", roles: ["line", "line"], weight: 3 },
      { room: 0, label: "Pit Champions", trigger: "wave_cleared", roles: ["heavy", "heavy"], weight: 4 },
      { room: 0, label: "Pit Master", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 17397, label: "Betting Hall" }, high: { typeID: 17393, label: "Pit Arena" } },
    itemTypeID: 11635, // Personal Information Data
  },
  {
    key: "blackMarket",
    flavour: "swarm",
    noScramBelow: 3,
    factions: ["guristas", "angels", "blood", "serpentis"],
    markObjective: true,
    rooms: [
      { key: "room:lu-bazaar-gate", label: "Bazaar Gate", decor: ["Landing Pad", "Freight", "Cargo", "Junction"], fallback: ["Debris", "Wreck"] },
      { key: "room:lu-bazaar", label: "Black Market", decor: ["Habitation", "Cargo", "Freight", "Storage", "Landing Pad"], fallback: ["Debris"] },
    ],
    waves: [
      { room: 0, label: "Gate Touts", trigger: "on_load", roles: ["screen", "screen", "line"], weight: 3 },
      { room: 1, label: "Stall Guards", trigger: "on_room_active", roles: ["screen", "line", "screen", "line"], weight: 5 },
      { room: 1, label: "Bazaar Fixer", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 17396, label: "Black Market Stall" }, high: { typeID: 29149, label: "Merchant's Yacht" } },
    itemTypeID: 28975, // Cargo Manifest
  },
  {
    key: "droneHive",
    flavour: "swarm",
    pattern: "trickle",
    maxRooms: 3,
    factions: ["rogue_drones"],
    markObjective: true,
    rooms: [
      { key: "room:lu-hive-approach", label: "Approach", decor: ["Rock", "Asteroid", "Cloud", "Debris"], fallback: ["Wreck"] },
      { key: "room:lu-hive-tunnels", label: "Hive Tunnels", decor: ["Hollow Asteroid", "Rock", "Cloud"], fallback: ["Asteroid", "Debris"] },
      { key: "room:lu-hive", label: "Hive Core", decor: ["Colony", "Micro-Colony", "Construct", "Asteroid Station"], fallback: ["Hollow Asteroid", "Rock"] },
    ],
    waves: [
      { room: 0, label: "Hive Workers", trigger: "on_load", roles: ["screen", "screen", "screen"], weight: 3 },
      { room: 1, label: "Hive Warriors", trigger: "on_room_active", roles: ["line", "screen", "line"], weight: 4 },
      { room: 2, label: "Hive Guard", trigger: "on_room_active", roles: ["heavy", "line", "line"], weight: 4 },
      { room: 2, label: "Hive Overseer", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 20182, label: "Hive Nest" }, high: { typeID: 16732, label: "Hive Core" } },
    itemTypeID: 29278, // Physical Samples
  },
  {
    key: "researchLab",
    factions: ["angels", "blood", "sanshas", "serpentis"],
    markObjective: true,
    rooms: [
      { key: "room:lu-lab-yard", label: "Lab Yard", decor: ["Debris", "Wreck", "Silo", "Storage"], fallback: ["Rock", "Cloud"] },
      { key: "room:lu-research", label: "Research Lab", decor: ["Factory", "Storage", "Silo", "Colony", "Habitation"], fallback: ["Debris"] },
    ],
    waves: [
      { room: 0, label: "Yard Guard", trigger: "on_load", roles: ["screen", "line"], weight: 2 },
      { room: 1, label: "Lab Guardians", trigger: "on_room_active", roles: ["line", "heavy", "screen"], weight: 5 },
      { room: 1, label: "Lab Warden", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 27063, label: "Research Annex" }, high: { typeID: 28616, label: "Research Laboratory" } },
    itemTypeID: 2900, // Recovered Data Core
  },
  {
    key: "ransomHulk",
    factions: ["guristas", "angels", "blood", "serpentis"],
    markObjective: true,
    rooms: [
      { key: "room:lu-ransom-approach", label: "Approach", decor: ["Debris", "Wreck", "Rock"], fallback: ["Cloud"] },
      { key: "room:lu-ransom", label: "Prison Hulk", decor: ["Habitation", "Armory", "Bunker", "Cargo"], fallback: ["Debris"] },
    ],
    waves: [
      { room: 0, label: "Escort Picket", trigger: "on_load", roles: ["screen", "line"], weight: 2 },
      { room: 1, label: "Hulk Guard", trigger: "on_room_active", roles: ["line", "heavy", "line"], weight: 5 },
      { room: 1, label: "Hulk Captain", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 17400, label: "Prison Hulk" }, high: { typeID: 17140, label: "Prison Hulk" } },
    itemTypeID: 11635, // Personal Information Data (the ransom ledger)
  },
  {
    key: "stolenArmory",
    factions: ["guristas", "angels", "blood", "serpentis"],
    markObjective: true,
    rooms: [
      { key: "room:lu-armory-yard", label: "Armory Yard", decor: ["Barricade", "Wall", "Battery", "Debris"], fallback: ["Rock"] },
      { key: "room:lu-armory", label: "Stolen Armory", decor: ["Silo", "Armory", "Storage", "Bunker"], fallback: ["Cargo", "Debris"] },
    ],
    waves: [
      { room: 0, label: "Yard Sentries", trigger: "on_load", roles: ["screen", "line"], weight: 2 },
      { room: 1, label: "Armory Guard", trigger: "on_room_active", roles: ["heavy", "line", "heavy"], weight: 5 },
      { room: 1, label: "Armory Master", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 16215, label: "Armory Annex" }, high: { typeID: 26240, label: "Stolen Arsenal" } },
    itemTypeID: 28975, // Cargo Manifest
  },
  {
    key: "cultSanctum",
    factions: ["blood", "sanshas"],
    markObjective: true,
    rooms: [
      { key: "room:lu-sanctum-approach", label: "Approach", decor: ["Debris", "Wreck", "Corpse"], fallback: ["Rock", "Cloud"] },
      { key: "room:lu-sanctum", label: "Sanctum", decor: ["Chapel", "Corpse", "Tower", "Habitation"], fallback: ["Bunker", "Debris"] },
    ],
    waves: [
      { room: 0, label: "Zealot Pickets", trigger: "on_load", roles: ["screen", "screen", "line"], weight: 3 },
      { room: 1, label: "Sanctum Guard", trigger: "on_room_active", roles: ["line", "heavy", "screen"], weight: 5 },
      { room: 1, label: "High Priest", trigger: "wave_cleared", roles: ["commander"], weight: 1, commander: true },
    ],
    target: { low: { typeID: 17395, label: "Cultist Dormitory" }, high: { typeID: 16731, label: "Sanctum Altar" } },
    itemTypeID: 17893, // High-Tech Data Chip
  },
]);

// b31 layouts per level (owner order 52 / order 63, design ADDENDUM 52 B2 table) + wave patterns (design section 4).
// Only triggers LU already ships: on_load, on_room_active, wave_cleared, timer.
//   rooms  L1 1 (pocket), L2 1-2, L3 2-3, L4/L5 3-4: 3 for the classic pattern, 4 for reinforce/trickle (coord Q-C4 = A,
//          owner order 63 table). A design with more rooms keeps its LAST rooms (the target and commander are there); one
//          with fewer gets "outer" approach rooms in front (own decor).
//   waves  L1 2, L2 3, L3 3-4, L4 4-5, L5 5, the commander included; every room keeps at least one wave besides it.
//          Waves of a room merge (lightest pair first) or split (heaviest first) to reach the count.
//   pattern (count-preserving; the three jobs of a base always differ):
//     classic    every later wave comes when the previous one is cleared; the lower wave count of the level;
//     reinforce  the last room's second wave (or the commander) arrives on a 30 s timer;
//     trickle    every later wave of the last room arrives on timers 25 s apart (only one later wave: it comes with
//                the room's first wave, all at once).
//   Timer waves only in the LAST room (no onward gate; R17 C2); a timer in a room with other waves arms when that room's
//   first wave spawns. First wave of room 0 = on_load, of every other room = on_room_active.
const PATTERNS = Object.freeze(["classic", "reinforce", "trickle"]);
const ALLOWED_TRIGGERS = Object.freeze(["on_load", "on_room_active", "wave_cleared", "timer"]);
const LEVEL_LAYOUT = Object.freeze({
  1: { rooms: [1, 1], waves: [2, 2] },
  2: { rooms: [1, 2], waves: [3, 3] },
  3: { rooms: [2, 3], waves: [3, 4] },
  4: { rooms: [3, 4], waves: [4, 5] },
  5: { rooms: [3, 4], waves: [5, 5] },
});
const OUTER_ROOMS = Object.freeze([
  { key: "room:lu-outer-1", label: "Approach", decor: ["Debris", "Rock", "Asteroid", "Wreck"], fallback: ["Cloud"] },
  { key: "room:lu-outer-2", label: "Outer Picket", decor: ["Beacon", "Barricade", "Wreck", "Debris"], fallback: ["Rock"] },
  { key: "room:lu-outer-3", label: "Forward Post", decor: ["Bunker", "Lookout", "Battery", "Wall"], fallback: ["Debris"] },
]);
function patternOf(baseIndex, job, factionIndex, level) {
  const fixed = DESIGNS[baseIndex] && DESIGNS[baseIndex].pattern; // variety batch: a design may fix its own pattern
  if (fixed) return fixed;
  return PATTERNS[(JOBS.indexOf(job) + baseIndex + factionIndex + level) % PATTERNS.length];
}

/** { rooms, waves } of one design at one level and pattern (pure; deterministic). Rooms carry `outer` (index) or `designRoom`. */
function levelLayout(design, level, pattern) {
  const spec = LEVEL_LAYOUT[level];
  const designRooms = design.rooms.length;
  // L4/L5: the higher room count for the non-classic patterns (a mix of 3- and 4-room sites per base)
  // Variety batch: a design may cap its rooms (`maxRooms`: a beacon field or a pit is one room at every level, so its
  // timer waves stay in that room) and set a wave floor (`minWaves`: a beacon race needs reinforcement waves at L1 too).
  const roomCap = Math.min(spec.rooms[1], Number(design.maxRooms) > 0 ? Number(design.maxRooms) : spec.rooms[1]);
  const roomFloor = level >= 4 && pattern !== "classic" ? roomCap : Math.min(spec.rooms[0], roomCap);
  const roomCount = Math.min(roomCap, Math.max(roomFloor, designRooms));
  const keepFrom = Math.max(0, designRooms - roomCount); // drop leading design rooms
  const outer = Math.max(0, roomCount - designRooms);
  const rooms = [
    ...OUTER_ROOMS.slice(0, outer).reverse().map((room, index) => ({ ...room, outer: OUTER_ROOMS.indexOf(room), index })),
    ...design.rooms.slice(keepFrom).map((room, index) => ({ ...room, designRoom: keepFrom + index })),
  ];
  const fillable = design.waves.filter((wave) => !wave.commander && wave.room >= keepFrom)
    .map((wave) => ({ ...wave, roles: [...wave.roles], room: wave.room - keepFrom + outer }));
  const commander = { ...design.waves.find((wave) => wave.commander), room: roomCount - 1 };
  for (let index = 0; index < outer; index += 1) {
    fillable.push({ room: index, label: `${rooms[index].label} Guard`,
      trigger: "on_load", roles: ["screen", "screen", "line"], weight: 3 });
  }
  // every room needs a wave: a kept room without one borrows a picket
  for (let room = 0; room < roomCount; room += 1) {
    if (!fillable.some((wave) => wave.room === room)) fillable.push({ room, label: `${rooms[room].label} Guard`, trigger: "on_load",
      roles: ["screen", "line"], weight: 2 });
  }
  fillable.sort((a, b) => a.room - b.room);
  const [low, high] = spec.waves;
  let wanted = (pattern === "classic" ? low : high) - 1;
  wanted = Math.max(wanted, roomCount, (Number(design.minWaves) || 0) - 1); // at least one wave per room
  while (fillable.length > wanted) {
    let best = -1;
    for (let index = 0; index + 1 < fillable.length; index += 1) {
      if (fillable[index].room !== fillable[index + 1].room) continue;
      const weight = fillable[index].weight + fillable[index + 1].weight;
      if (best < 0 || weight < fillable[best].weight + fillable[best + 1].weight) best = index;
    }
    if (best < 0) break;
    const [a, b] = fillable.splice(best, 2);
    fillable.splice(best, 0, { ...a, roles: [...a.roles, ...b.roles], weight: a.weight + b.weight });
  }
  while (fillable.length < wanted) {
    const heaviest = fillable.reduce((best, wave, index) => (wave.weight > fillable[best].weight ? index : best), 0);
    const wave = fillable[heaviest];
    const half = (part) => wave.roles.filter((_, index) => index % 2 === part);
    const second = half(1).length ? half(1) : [wave.roles[0]];
    fillable.splice(heaviest, 1, { ...wave, roles: half(0), weight: wave.weight / 2 },
      { ...wave, label: `${wave.label} Reserve`, roles: second, weight: wave.weight / 2, trigger: "wave_cleared" });
  }
  const waves = [...fillable, commander].map((wave) => {
    const out = { ...wave };
    delete out.delaySeconds;
    return out;
  });
  // triggers: room openers, then the pattern on the later waves of the last room
  waves.forEach((wave, index) => {
    const opener = waves.findIndex((other) => other.room === wave.room) === index;
    if (opener) wave.trigger = wave.room === 0 ? "on_load" : "on_room_active";
    else wave.trigger = "wave_cleared";
  });
  const lastRoom = roomCount - 1;
  const later = waves.map((wave, index) => [wave, index])
    .filter(([wave, index]) => wave.room === lastRoom && waves.findIndex((other) => other.room === lastRoom) !== index);
  if (pattern === "reinforce" && later.length) Object.assign(later[0][0], { trigger: "timer", delaySeconds: 30 });
  if (pattern === "trickle" && later.length === 1) {
    // one later wave only (L1, small L2): it comes WITH the room's first wave, so trickle never equals reinforce
    const opener = waves.find((wave) => wave.room === lastRoom);
    later[0][0].trigger = opener.trigger;
  } else if (pattern === "trickle") {
    // 25 s apart; a site with more than three later waves tightens the step so the last one still lands by 90 s
    const gap = later.length * 25 > 90 ? Math.floor(90 / later.length) : 25;
    later.forEach(([wave], step) => Object.assign(wave, { trigger: "timer", delaySeconds: gap * (step + 1) }));
  }
  return { rooms, waves };
}

function designIndex(baseIndex, job) {
  const jobIndex = JOBS.indexOf(job);
  if (jobIndex < 0) throw new Error(`lu-mission-builder: unknown job ${job}`);
  return baseIndex * JOBS.length + jobIndex;
}

function targetTier(level) {
  return level >= TARGET_HIGH_FROM_LEVEL ? "high" : "low";
}

// { name } (a stock type name, "{F}" filled) or { typeID, label } for this faction and level.
function targetSpec(design, factionKey, level) {
  const spec = design.target[targetTier(level)];
  if (typeof spec === "string") return { name: spec.replace("{F}", STRUCTURE_PREFIX[factionKey]) };
  return { typeID: spec.typeID, label: spec.label };
}

module.exports = { PATTERNS, ALLOWED_TRIGGERS, LEVEL_LAYOUT, OUTER_ROOMS, patternOf, levelLayout, JOBS, ROLE_HULL, L1_DESTROYER_BOSS_SHARE, l1DestroyerBoss, FLAVOURS, FLAVOUR_ROLES, flavourOf, STRUCTURE_PREFIX, TARGET_HIGH_FROM_LEVEL, TARGET_GROUP_ID, TARGET_HP_CAP, DESIGNS,
  designIndex, targetTier, targetSpec };
