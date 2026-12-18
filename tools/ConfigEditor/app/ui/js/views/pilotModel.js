// Pilot working copy: the rules for skills, items and ships that the server's
// save validation expects (see core/editorCore.js validateDatabaseSave).

import { clone, equal, fmt } from "../dom.js";

// Mirrors server/src/services/account/walletBalanceLimit.js (10 trillion ISK).
export const MAX_WALLET = 10_000_000_000_000;
const SP_TABLE = [0, 250, 1415, 8000, 45255, 256000];
const CATEGORY_SHIP = 6;
const FLAG_HANGAR = 4;
const FLAG_CARGO = 5;
const FLAG_SPACE = 0;

export function spForLevel(rank, level) {
  const safeLevel = Math.max(0, Math.min(5, Number(level) || 0));
  const safeRank = Number(rank) > 0 ? Number(rank) : 1;
  return Math.round(SP_TABLE[safeLevel] * safeRank);
}

export class PilotDraft {
  constructor(detail) {
    this.detail = detail;
    this.characterId = String(detail.characterId);
    this.original = {
      accountName: detail.accountName,
      account: clone(detail.account),
      character: clone(detail.character),
      skills: clone(detail.skills),
      items: clone(detail.items),
    };
    this.reset();
    this.nextItemId = Number(detail.nextItemIdSeed) || 990000001;
    this.labels = Object.fromEntries((detail.itemsList || []).map((item) => [item.itemKey, item.locationLabel]));
  }

  reset() {
    Object.assign(this, clone(this.original));
  }

  get summary() {
    return this.detail.summary;
  }

  // ---- Derived -----------------------------------------------------------------------

  skillPoints() {
    return Object.values(this.skills).reduce((total, skill) => total + (Number(skill.skillPoints) || 0), 0);
  }

  ships() {
    return Object.values(this.items).filter((item) => Number(item.categoryID) === CATEGORY_SHIP)
      .sort((a, b) => this.itemName(a).localeCompare(this.itemName(b)));
  }

  goods() {
    return Object.values(this.items).filter((item) => Number(item.categoryID) !== CATEGORY_SHIP)
      .sort((a, b) => this.itemName(a).localeCompare(this.itemName(b)));
  }

  itemName(item) {
    return item.shipName || item.itemName || `Item ${item.itemID}`;
  }

  isActiveShip(item) {
    return String(item.itemID) === String(this.character.shipID);
  }

  locationLabel(item) {
    const locationID = String(item.locationID ?? "");
    if (locationID && locationID === String(this.character.stationID)) return `Station hangar · ${this.summary.stationName}`;
    if (locationID && locationID === String(this.character.solarSystemID)) return `In space · ${this.summary.solarSystemName}`;
    if (locationID === this.characterId) return "Character";
    const container = this.items[locationID];
    if (container) return `Cargo · ${this.itemName(container)}`;
    return this.labels[String(item.itemID)] || `Location ${locationID}`;
  }

  // Before saving, the character's total must equal the sum of its skills.
  finalize() {
    this.character.skillPoints = Math.round(this.skillPoints());
    return {
      characterId: this.characterId,
      originalAccountKey: this.detail.originalAccountKey,
      accountName: String(this.accountName || "").trim(),
      account: this.account,
      character: this.character,
      skills: this.skills,
      items: this.items,
    };
  }

  // ---- Change tracking -------------------------------------------------------------------

  changes() {
    const list = [];
    const before = this.original;
    if (this.accountName !== before.accountName) list.push(`Account renamed to ${this.accountName}`);
    if (this.isGM() !== Boolean(this.detail.summary.isGM)) list.push(this.isGM() ? "Made a GM" : "GM removed");
    if (Boolean(this.account.banned) !== Boolean(before.account.banned)) list.push(this.account.banned ? "Banned" : "Unbanned");
    const fields = {
      characterName: "Name",
      shipName: "Ship name",
      balance: "ISK",
      plexBalance: "PLEX",
      aurBalance: "AUR",
      securityStatus: "Security status",
      daysLeft: "Game time",
      description: "Bio",
    };
    for (const [key, label] of Object.entries(fields)) {
      if (!equal(this.character[key], before.character[key])) list.push(label);
    }
    const skillKeys = new Set([...Object.keys(this.skills), ...Object.keys(before.skills)]);
    let skillChanges = 0;
    for (const key of skillKeys) if (!equal(this.skills[key], before.skills[key])) skillChanges += 1;
    if (skillChanges) list.push(`${fmt(skillChanges)} ${skillChanges === 1 ? "skill" : "skills"}`);
    const itemKeys = new Set([...Object.keys(this.items), ...Object.keys(before.items)]);
    let itemChanges = 0;
    for (const key of itemKeys) if (!equal(this.items[key], before.items[key])) itemChanges += 1;
    if (itemChanges) list.push(`${fmt(itemChanges)} ${itemChanges === 1 ? "item" : "items"}`);
    const accountRest = { ...this.account, isGM: undefined, banned: undefined };
    const accountBefore = { ...before.account, isGM: undefined, banned: undefined };
    if (!equal(accountRest, accountBefore)) list.push("Account data");
    const known = new Set([...Object.keys(fields), "skillPoints"]);
    const characterRest = Object.fromEntries(Object.entries(this.character).filter(([key]) => !known.has(key)));
    const characterBefore = Object.fromEntries(Object.entries(before.character).filter(([key]) => !known.has(key)));
    if (!equal(characterRest, characterBefore)) list.push("Character data");
    return list;
  }

  // The account record may carry an explicit isGM flag or only role bits; the
  // roster's summary already resolved which applies.
  isGM() {
    return typeof this.account.isGM === "boolean" ? this.account.isGM : Boolean(this.detail.summary.isGM);
  }

  isDirty() {
    return this.accountName !== this.original.accountName ||
      !equal(this.account, this.original.account) ||
      !equal({ ...this.character, skillPoints: 0 }, { ...this.original.character, skillPoints: 0 }) ||
      !equal(this.skills, this.original.skills) ||
      !equal(this.items, this.original.items);
  }

  // ---- Skills ------------------------------------------------------------------------------

  setSkillLevel(catalogEntry, level) {
    const key = String(catalogEntry.typeID ?? catalogEntry.skillKey);
    const rank = Number(catalogEntry.skillRank) > 0 ? Number(catalogEntry.skillRank) : 1;
    const points = spForLevel(rank, level);
    const owner = Number(this.characterId);
    const existing = this.skills[key];
    const base = existing ? clone(existing) : {
      itemID: owner * 100000 + Number(key),
      typeID: Number(key),
      ownerID: owner,
      locationID: owner,
      flagID: 7,
      categoryID: 16,
      groupID: catalogEntry.groupID ?? null,
      groupName: catalogEntry.groupName || "",
      itemName: catalogEntry.itemName,
      published: catalogEntry.published !== false,
      virtualSkillLevel: null,
      skillRank: rank,
    };
    Object.assign(base, {
      skillLevel: level,
      trainedSkillLevel: level,
      effectiveSkillLevel: level,
      skillRank: base.skillRank ?? rank,
      skillPoints: points,
      trainedSkillPoints: points,
      inTraining: false,
      trainingStartSP: points,
      trainingDestinationSP: points,
      trainingStartTime: null,
      trainingEndTime: null,
    });
    this.skills[key] = base;
  }

  removeSkill(key) {
    delete this.skills[String(key)];
  }

  // ---- Items ---------------------------------------------------------------------------------

  mintItemId() {
    let id = this.nextItemId;
    while (this.items[String(id)]) id += 1;
    this.nextItemId = id + 1;
    return id;
  }

  locationOptions({ forShip = false, item = null } = {}) {
    const options = [];
    if (this.character.stationID) {
      options.push({ value: "station", label: `Station hangar · ${this.summary.stationName}`, locationID: Number(this.character.stationID), flagID: FLAG_HANGAR });
    }
    if (forShip && this.character.solarSystemID) {
      options.push({ value: "space", label: `In space · ${this.summary.solarSystemName}`, locationID: Number(this.character.solarSystemID), flagID: FLAG_SPACE });
    }
    if (!forShip) {
      for (const ship of this.ships()) {
        if (item && String(ship.itemID) === String(item.itemID)) continue;
        options.push({ value: `cargo:${ship.itemID}`, label: `Cargo · ${this.itemName(ship)}`, locationID: Number(ship.itemID), flagID: FLAG_CARGO });
      }
    }
    if (item) {
      const current = options.find((option) => option.locationID === Number(item.locationID) && option.flagID === Number(item.flagID));
      if (!current) {
        options.push({ value: "current", label: `Where it is now · ${this.locationLabel(item)}`, locationID: Number(item.locationID), flagID: Number(item.flagID) });
      }
    }
    return options;
  }

  currentLocationValue(item, options) {
    const match = options.find((option) => option.locationID === Number(item.locationID) && option.flagID === Number(item.flagID));
    return match ? match.value : options[0] && options[0].value;
  }

  addShip(type, name, location) {
    const itemID = this.mintItemId();
    const label = String(name || "").trim() || type.name;
    this.items[String(itemID)] = {
      itemID,
      typeID: Number(type.typeID),
      ownerID: Number(this.characterId),
      locationID: location.locationID,
      flagID: location.flagID,
      quantity: -1,
      stacksize: 1,
      singleton: 1,
      groupID: type.groupID ?? null,
      categoryID: CATEGORY_SHIP,
      customInfo: "",
      itemName: label,
      mass: type.mass ?? 0,
      volume: type.volume ?? 0,
      capacity: type.capacity ?? 0,
      radius: type.radius ?? 0,
      spaceState: location.flagID === FLAG_SPACE ? defaultSpaceState(location.locationID) : null,
      conditionState: { damage: 0, charge: 1, armorDamage: 0, shieldCharge: 1, incapacitated: false },
      shipID: itemID,
      shipTypeID: Number(type.typeID),
      shipName: label,
    };
    return itemID;
  }

  addItem(type, quantity, location) {
    const itemID = this.mintItemId();
    const amount = Math.max(1, Math.round(Number(quantity) || 1));
    this.items[String(itemID)] = {
      itemID,
      typeID: Number(type.typeID),
      ownerID: Number(this.characterId),
      locationID: location.locationID,
      flagID: location.flagID,
      quantity: amount,
      stacksize: amount,
      singleton: 0,
      groupID: type.groupID ?? null,
      categoryID: type.categoryID ?? null,
      customInfo: "",
      itemName: type.name,
      mass: type.mass ?? 0,
      volume: type.volume ?? 0,
      capacity: type.capacity ?? 0,
      radius: type.radius ?? 0,
    };
    return itemID;
  }

  renameShip(item, name) {
    const label = String(name || "").trim();
    if (!label) return;
    item.shipName = label;
    item.itemName = label;
    if (this.isActiveShip(item)) this.character.shipName = label;
  }

  moveItem(item, location) {
    item.locationID = location.locationID;
    item.flagID = location.flagID;
    if (Number(item.categoryID) === CATEGORY_SHIP) {
      item.spaceState = location.flagID === FLAG_SPACE ? (item.spaceState || defaultSpaceState(location.locationID)) : null;
    }
  }

  setQuantity(item, quantity) {
    const amount = Math.max(1, Math.round(Number(quantity) || 1));
    item.quantity = amount;
    item.stacksize = amount;
  }

  // Removing a ship also removes everything inside it.
  removeItem(item) {
    const doomed = new Set([String(item.itemID)]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const candidate of Object.values(this.items)) {
        if (!doomed.has(String(candidate.itemID)) && doomed.has(String(candidate.locationID))) {
          doomed.add(String(candidate.itemID));
          grew = true;
        }
      }
    }
    for (const key of doomed) delete this.items[key];
    return doomed.size;
  }

  contentsOf(item) {
    return Object.values(this.items).filter((candidate) => String(candidate.locationID) === String(item.itemID));
  }
}

function defaultSpaceState(systemID) {
  return {
    systemID,
    position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    targetPoint: { x: 0, y: 0, z: 0 },
    speedFraction: 0,
    mode: "STOP",
    targetEntityID: null,
    followRange: 0,
    orbitDistance: 0,
    orbitNormal: { x: 0, y: 0, z: 1 },
    orbitSign: 1,
    warpState: null,
  };
}
