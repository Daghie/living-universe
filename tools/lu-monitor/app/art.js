// The client's own art, and the three helpers that draw with it.
//
// This was the Fitting tab's, and every other view reached across for `thumb`
// and `fitLabel`. It is a layer rather than a view, so it is one now. The
// manifest is fetched once, by whichever of the inspector and Economy asks
// first; `artProblem` is what each says when the cache is missing.

// The manifest, fetched once. `art.available` decides between icons and names.
export let art = null;

export const HOLD_ICONS = {
  cargo: "fitting/filtericonresources",
  drone: "fitting/filtericondrones",
  fuel: "fitting/statsicons/fuel",
};

export function artURL(kind, key) {
  return kind + "/" + encodeURIComponent(String(key));
}

// A thumbnail for a type, or "" when there is no art.
//
// A background image rather than an <img> keeps a 404 silent: a type with no
// icon leaves the frame empty instead of drawing a broken-image glyph. And when
// the whole feature is off the element is omitted rather than drawn empty, so a
// panel with no client cache shows a list of names rather than a column of
// empty squares.
export function thumb(className, kind, key) {
  if (!art || !art.available || !key) return "";
  return '<span class="' + className + '" style="background-image:url(' +
    artURL(kind, key) + ')"></span>';
}

// One named fitting-window or ship-UI texture, or "".
//
// Checked against what the cache actually holds rather than assumed: a future
// client build that renamed one would otherwise leave an element requesting a
// 404 on every repaint.
export function chrome(className, name) {
  if (!art || !art.available || art.chrome.indexOf(name) < 0) return "";
  return '<span class="' + className + '" style="background-image:url(' +
    artURL("chrome", name) + ')"></span>';
}

// The same art, on a canvas.
//
// `thumb` and `chrome` above hand the browser a URL and let CSS do the rest. A
// 2D context cannot: drawImage needs a decoded bitmap, decoding is
// asynchronous, and a frame paint is not. So the painter asks for a bitmap it
// may not get yet, draws its own fallback when the answer is null, and is
// called back when the decode lands.
//
// Three states per URL, and the third is the one that earns the cache: a type
// with no icon is a 404, and a 404 retried every frame would be one request per
// marker per repaint forever. A miss is remembered exactly as hard as a hit.
const bitmaps = new Map();

export function artBitmap(kind, key, onReady) {
  if (!art || !art.available || !key) return null;
  const name = String(key);
  // Chrome is the one kind whose keys are a fixed vocabulary the cache either
  // has or does not, and asking for one it does not have is a 404 we can skip
  // before it is made. Same check `chrome()` does, same reason.
  if (kind === "chrome" && art.chrome.indexOf(name) < 0) return null;
  const url = artURL(kind, name);
  if (bitmaps.has(url)) return bitmaps.get(url);
  // No Image constructor outside a browser. The panel tests load these modules
  // headless, and recording the miss is what makes the canvas painters there
  // draw their vector fallback instead of reaching for a DOM that is not there.
  if (typeof Image === "undefined") {
    bitmaps.set(url, null);
    return null;
  }
  // Pending reads as a miss, which is the whole contract: the caller draws its
  // fallback this frame and the onReady schedules the frame that draws the art.
  bitmaps.set(url, null);
  const image = new Image();
  image.onload = () => {
    bitmaps.set(url, image);
    if (onReady) onReady();
  };
  image.onerror = () => { bitmaps.set(url, null); };
  image.src = url;
  return null;
}

// Not m3: the contracts tab defines its own further up, and whichever came
// last would quietly format for both tabs.
export function fitM3(value) {
  const n = Number(value) || 0;
  if (n >= 1000000) return (n / 1000000).toFixed(2) + "M m³";
  if (n >= 10000) return Math.round(n).toLocaleString() + " m³";
  return n.toLocaleString(undefined, { maximumFractionDigits: 1 }) + " m³";
}

// A role, a phase or a job arrives as the key it is matched on --
// `highsec_pirate`, `gate_camp` -- because that is what the filter compares.
// Only the label is prettied; the value stays what the server said.
export function fitLabel(value) {
  const text = String(value === null || value === undefined ? "" : value).replace(/_/g, " ").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

export async function loadArt() {
  if (art) return;
  try {
    const response = await fetch("api/art", { cache: "no-store" });
    art = response.ok ? await response.json() : { available: false, chrome: [] };
  } catch (error) {
    art = { available: false, chrome: [] };
  }
  if (!art.chrome) art.chrome = [];
}

// Why there are no pictures, for the places that draw them: the widened Fit
// tab's ring and Economy's footnote. "" when the art is there.
export function artProblem() {
  if (!art || art.available) return "";
  return art.problem || "No client art, so the ring draws names. Build it with: node build_icons.js icons.json";
}
