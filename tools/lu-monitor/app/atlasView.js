// ---- the Atlas's stage ----
// The page's one map view, and nothing else.
//
// A module of its own so that territoryMap.js and author.js can import the view
// they paint on without importing the controller that switches between them:
// atlas.js imports both of those, and a cycle through it would make which of
// the three finished evaluating first decide whether the stage had hooks.

import { createMapView } from "./map.js";

export const atlas = createMapView({
  stage: "atlasstage",
  canvas: "atlascanvas",
  tip: "atlastip",
  key: "atlaskey",
  zoom: "atlaszoom",
  hits: "atlashits",
  search: "atlasq",
  jumpsToggle: "atlasjumps",
});
