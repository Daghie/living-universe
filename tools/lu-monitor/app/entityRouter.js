// Which entity the inspector is showing, as text and as history.
//
// Pure on purpose: no DOM, no fetch, no module state. The inspector, the link
// helper and the deep-link boot all speak in refs, and a ref that parses one way
// in a link and another way in the address bar is a link that opens the wrong
// thing. One parser, tested without a page, is how that stays impossible.
//
// A ref is `<type>:<id>` with the server's own ID. Display names are never a
// key: two corporations can share a name and a fleet has none at all.

export const ENTITY_TYPES = ["system", "fleet", "pilot", "corp", "base", "crew", "hunt", "faction", "battle"];

const NUMERIC = /^[1-9]\d{0,15}$/;
// A base is one corporation's office at one station, so its ID is both halves.
const BASE = /^[1-9]\d{0,15}-[1-9]\d{0,15}$/;
// Flight, actor, contract and hunt IDs are the runtime's strings. Anything
// printable is accepted except the characters a hash or a ref uses as syntax.
const TOKEN = /^[^\s/?#%]{1,160}$/;

const ID_RULES = {
  system: NUMERIC,
  corp: NUMERIC,
  base: BASE,
  fleet: TOKEN,
  pilot: TOKEN,
  crew: TOKEN,
  hunt: TOKEN,
  // The server's faction ID (500001 is the Caldari State), never its name.
  faction: NUMERIC,
  // `g<first killID>` for a fight on grid, `e<encounterID>` for one off grid.
  battle: TOKEN,
};

const ID_WORDS = {
  system: "a system ID is a positive number",
  corp: "a corporation ID is a positive number",
  base: "a base ID is <stationID>-<corporationID>",
  fleet: "a fleet ID has no spaces or slashes",
  pilot: "a pilot ID has no spaces or slashes",
  crew: "a crew ID has no spaces or slashes",
  hunt: "a hunt ID has no spaces or slashes",
  faction: "a faction ID is a positive number",
  battle: "a battle ID has no spaces or slashes",
};

const TAB = /^[a-z][a-z0-9-]{0,31}$/;

const refused = (reason) => ({ ok: false, reason });

function checkEntity(type, id) {
  if (!ENTITY_TYPES.includes(type)) {
    return refused(type ? "no entity type called \"" + type + "\"" : "no entity type");
  }
  const text = id === null || id === undefined ? "" : String(id);
  if (!text) return refused("no " + type + " ID");
  if (!ID_RULES[type].test(text)) return refused("\"" + text + "\" is not a " + type + " ID: " + ID_WORDS[type]);
  return { ok: true, type, id: text };
}

export function formatRef(type, id) {
  return type + ":" + id;
}

export function parseRef(text) {
  const raw = String(text === null || text === undefined ? "" : text);
  const colon = raw.indexOf(":");
  if (colon < 0) return refused("\"" + raw + "\" is not <type>:<id>");
  return checkEntity(raw.slice(0, colon), raw.slice(colon + 1));
}

function decode(part) {
  try { return decodeURIComponent(part); } catch (error) { return null; }
}

// `#/<type>/<id>[/<tab>][?ws=<workspace>]`. An empty hash is not an error:
// it is a page opened without a link, which boots the way it always has.
export function parseHash(hash) {
  const raw = String(hash === null || hash === undefined ? "" : hash).replace(/^#/, "");
  if (!raw || raw === "/") return { ok: false, empty: true, reason: "" };
  const query = raw.indexOf("?");
  const pathPart = query < 0 ? raw : raw.slice(0, query);
  const params = new URLSearchParams(query < 0 ? "" : raw.slice(query + 1));
  if (!pathPart.startsWith("/")) return refused("the link does not start with #/");
  const ws = params.get("ws") || "";
  if (ws && !TAB.test(ws)) return refused("\"" + ws + "\" is not a workspace name");
  // `#/?ws=population` names a workspace and no entity: still "no entity", but
  // the shell reads `ws` off it.
  if (pathPart === "/") return { ok: false, empty: true, reason: "", ws };
  const parts = pathPart.slice(1).split("/");
  if (parts.length < 2 || parts.length > 3) {
    return refused("the link is not #/<type>/<id>[/<tab>]");
  }
  const type = decode(parts[0]);
  const id = decode(parts[1]);
  if (type === null || id === null) return refused("the link is not valid URL text");
  const entity = checkEntity(type, id);
  if (!entity.ok) return entity;
  const tab = parts.length === 3 ? decode(parts[2]) : "";
  if (tab === null || (tab && !TAB.test(tab))) return refused("\"" + parts[2] + "\" is not a tab name");
  return { ok: true, type: entity.type, id: entity.id, tab, ws };
}

export function formatHash({ type, id, tab, ws }) {
  return "#/" + encodeURIComponent(type) + "/" + encodeURIComponent(id) +
    (tab ? "/" + encodeURIComponent(tab) : "") +
    (ws ? "?ws=" + encodeURIComponent(ws) : "");
}

export const HISTORY_LIMIT = 50;

// Browser-style history over entities. Each entry remembers the tab it was
// left on, so going back to a pilot lands on their cargo if that is where you
// were, not on the first tab again.
export function createHistory(limit = HISTORY_LIMIT) {
  const entries = [];
  let index = -1;
  const same = (entry, type, id) => entry && entry.type === type && entry.id === String(id);

  return {
    open(type, id, tab = "") {
      const now = entries[index];
      if (same(now, type, id)) return now;
      entries.splice(index + 1);
      entries.push({ type, id: String(id), tab: tab || "" });
      if (entries.length > limit) entries.splice(0, entries.length - limit);
      index = entries.length - 1;
      return entries[index];
    },
    back() {
      if (index > 0) index -= 1;
      return entries[index] || null;
    },
    forward() {
      if (index < entries.length - 1) index += 1;
      return entries[index] || null;
    },
    current() {
      return entries[index] || null;
    },
    setTab(tab) {
      if (entries[index]) entries[index].tab = tab || "";
    },
    canBack() {
      return index > 0;
    },
    canForward() {
      return index >= 0 && index < entries.length - 1;
    },
    // The last `n` entries up to and including the current one, oldest first:
    // the trail that led here, which is what a breadcrumb reads left to right.
    crumbs(n) {
      if (index < 0) return [];
      return entries.slice(Math.max(0, index - n + 1), index + 1);
    },
    size() {
      return entries.length;
    },
  };
}
