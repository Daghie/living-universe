// Pilot hangar: ships (with their renders) and items, plus the pickers that
// add new ones.

import { h, clear, replace, fmt, debounce, highlight, append } from "../dom.js";
import { icon } from "../icons.js";
import { api, store } from "../api.js";
import { toast, confirm, modal, searchInput, segmented, select, stepper, textInput, empty, typeArt, field } from "../ui.js";
import { sound } from "../sound.js";

export function hangarTab(ctx) {
  const { draft, changed, rerender } = ctx;
  let itemQuery = "";
  const shipsHost = h("div.ship-grid.stagger");
  const itemsHost = h("div.item-table");
  const node = h("div.hangar",
    h("div.section-head",
      h("h2", "Ships", h("span.count", String(draft.ships().length))),
      h("div.grow"),
      h("button.btn.primary", { type: "button", onclick: () => shipPicker(draft, () => { changed(); rerender(); }) }, icon("plus"), h("span", "Add a ship"))),
    shipsHost,
    h("div.section-head", { style: { marginTop: "30px" } },
      h("h2", "Items", h("span.count", String(draft.goods().length))),
      h("div.grow"),
      draft.goods().length > 6 ? h("div", { style: { width: "260px" } }, searchInput({ placeholder: "Filter items", oninput: debounce((text) => { itemQuery = text; renderItems(); }, 80) })) : null,
      h("button.btn.primary", { type: "button", onclick: () => itemPicker(draft, () => { changed(); rerender(); }) }, icon("plus"), h("span", "Add items"))),
    itemsHost);

  function renderShips() {
    clear(shipsHost);
    const ships = draft.ships();
    if (!ships.length) {
      shipsHost.append(h("div.panel", empty("ship", "No ships", "This pilot owns no ships. Add one and it appears in their station hangar.")));
      return;
    }
    for (const ship of ships) {
      const active = draft.isActiveShip(ship);
      const contents = draft.contentsOf(ship);
      shipsHost.append(h("div.ship-card.card-hover", { class: active ? "active" : "" },
        h("div.ship-art", typeArt(ship.typeID, 512, "ship-render")),
        active ? h("span.chip.accent.ship-badge", icon("user"), "Flying now") : null,
        h("div.ship-body",
          h("b.ellipsis", draft.itemName(ship)),
          h("span.ellipsis", typeName(ship)),
          h("div.ship-loc", icon("location"), h("span.ellipsis", draft.locationLabel(ship))),
          contents.length ? h("div.ship-loc", icon("box"), h("span", `${fmt(contents.length)} ${contents.length === 1 ? "item" : "items"} aboard`)) : null),
        h("div.ship-actions",
          h("button.btn.sm", { type: "button", onclick: () => editShip(ship) }, icon("edit"), h("span", "Edit")),
          active ? null : h("button.btn.sm.icon.subtle-danger", { type: "button", "data-tip": "Remove this ship", onclick: () => removeShip(ship) }, icon("trash")))));
    }
  }

  function typeName(item) {
    const catalog = store.catalog;
    const match = catalog && catalog.ships.find((ship) => Number(ship.typeID) === Number(item.typeID));
    return match ? `${match.name} · ${match.groupName}` : `Type ${item.typeID}`;
  }

  function renderItems() {
    clear(itemsHost);
    const needle = itemQuery.toLowerCase();
    const goods = draft.goods().filter((item) => !needle || draft.itemName(item).toLowerCase().includes(needle));
    if (!goods.length) {
      itemsHost.append(h("div.panel", empty("box", needle ? "No items match" : "No items", needle ? "" : "Add modules, ammo, minerals or anything else from the full item list.")));
      return;
    }
    const table = h("div.panel.table");
    table.append(h("div.trow.thead", h("span"), h("span", "Item"), h("span", "Quantity"), h("span", "Location"), h("span")));
    for (const item of goods) {
      const options = draft.locationOptions({ item });
      const where = select({
        options,
        value: draft.currentLocationValue(item, options),
        onchange: (value) => {
          draft.moveItem(item, options.find((option) => option.value === value));
          changed();
        },
      });
      const amount = stepper({ value: Number(item.quantity) > 0 ? Number(item.quantity) : Number(item.stacksize) || 1, min: 1, max: 2_000_000_000, integer: true, step: (v) => (v >= 10000 ? 1000 : v >= 100 ? 10 : 1), onchange: (value) => { draft.setQuantity(item, value); changed(); } });
      table.append(h("div.trow",
        typeArt(item.typeID, 64, "art-icon"),
        h("div.item-name", h("b.ellipsis", highlight(draft.itemName(item), itemQuery)), h("span.faint", `Type ${item.typeID}${item.itemID ? ` · #${item.itemID}` : ""}`)),
        amount,
        where,
        h("button.btn.ghost.icon.sm.subtle-danger", { type: "button", "data-tip": "Remove", onclick: () => {
          draft.removeItem(item);
          changed();
          renderItems();
          toast("Item removed", `${draft.itemName(item)} is gone (unsaved).`, "info", 2200);
        } }, icon("trash"))));
    }
    itemsHost.append(table);
  }

  function editShip(ship) {
    const name = textInput({ value: draft.itemName(ship) });
    const options = draft.locationOptions({ forShip: true, item: ship });
    let location = draft.currentLocationValue(ship, options);
    const active = draft.isActiveShip(ship);
    modal({
      title: draft.itemName(ship),
      size: "wide",
      body: h("div.ship-edit",
        h("div.ship-edit-art", typeArt(ship.typeID, 512, "ship-render")),
        h("div.col", { style: { gap: "16px" } },
          field("Ship name", name, "The name shown in game."),
          active
            ? h("div.callout", icon("info"), h("div", h("b", "This is the ship they're flying"), h("p", "Its location follows the pilot, so it can't be moved here.")))
            : field("Where it is", segmentedOrSelect(options, location, (value) => { location = value; })),
          h("div.facts", h("div.fact", icon("box"), h("span.faint", "Type"), h("b", typeName(ship))), h("div.fact", icon("key"), h("span.faint", "Item ID"), h("b.selectable", String(ship.itemID)))))),
      actions: [
        { label: "Cancel", kind: "ghost" },
        { label: "Apply", kind: "primary", icon: "check", run: () => {
          draft.renameShip(ship, name.value);
          if (!active) draft.moveItem(ship, options.find((option) => option.value === location));
          changed();
          rerender();
        } },
      ],
    });
  }

  async function removeShip(ship) {
    const contents = draft.contentsOf(ship).length;
    const ok = await confirm({
      title: `Remove ${draft.itemName(ship)}?`,
      text: contents ? `The ship and the ${fmt(contents)} ${contents === 1 ? "item" : "items"} in its cargo are removed. Nothing is written until you save.` : "The ship is removed from this pilot. Nothing is written until you save.",
      confirmLabel: "Remove ship",
      danger: true,
    });
    if (!ok) return;
    draft.removeItem(ship);
    changed();
    rerender();
  }

  store.loadCatalog().then(() => renderShips(), () => renderShips());
  renderShips();
  renderItems();
  return node;
}

function segmentedOrSelect(options, value, onchange) {
  if (options.length <= 2) return segmented(options.map((option) => ({ value: option.value, label: option.label.split(" · ")[0] })), value, onchange);
  return select({ options, value, onchange });
}

// ---- Ship picker -------------------------------------------------------------------------

function shipPicker(draft, done) {
  const grid = h("div.hull-grid");
  const side = h("div.hull-side");
  const groupsHost = h("div.hull-groups");
  let ships = [];
  let group = "All";
  let query = "";
  let chosen = null;

  const dialog = modal({
    title: "Add a ship",
    size: "xwide",
    text: "Every hull in the game. Pick one, name it, and choose where it appears.",
    body: h("div.hull-picker",
      h("div.hull-browse",
        h("div.row", h("div.grow", searchInput({ placeholder: "Search hulls (Rifter, battleship, Caldari...)", oninput: debounce((text) => { query = text; renderGrid(); }, 90), autofocus: true }))),
        groupsHost,
        grid),
      side),
  });

  function renderGroups() {
    const counts = new Map([["All", ships.length]]);
    for (const ship of ships) counts.set(ship.groupName, (counts.get(ship.groupName) || 0) + 1);
    clear(groupsHost);
    for (const [name, count] of counts) {
      const chip = h("button.hull-chip", { type: "button", class: name === group ? "on" : "" }, name, h("span", fmt(count)));
      chip.addEventListener("click", () => {
        group = name;
        renderGroups();
        renderGrid();
      });
      groupsHost.append(chip);
    }
  }

  function renderGrid() {
    clear(grid);
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    const list = ships.filter((ship) => (group === "All" || ship.groupName === group) &&
      tokens.every((token) => `${ship.name} ${ship.groupName}`.toLowerCase().includes(token)));
    if (!list.length) {
      grid.append(empty("search", "No hulls match", "Try another name or class."));
      return;
    }
    for (const ship of list.slice(0, 240)) {
      const tile = h("button.hull-tile", { type: "button", class: chosen && chosen.typeID === ship.typeID ? "on" : "" },
        typeArt(ship.typeID, 128, "hull-img"),
        h("b.ellipsis", highlight(ship.name, tokens[0] || "")),
        h("span.ellipsis", ship.groupName));
      tile.addEventListener("click", () => {
        chosen = ship;
        grid.querySelectorAll(".hull-tile.on").forEach((other) => other.classList.remove("on"));
        tile.classList.add("on");
        renderSide();
        sound.play("click");
      });
      grid.append(tile);
    }
  }

  function renderSide() {
    clear(side);
    if (!chosen) {
      side.append(empty("ship", "Choose a hull", "Click any ship on the left."));
      return;
    }
    const options = draft.locationOptions({ forShip: true });
    let location = options[0] && options[0].value;
    const name = textInput({ value: chosen.name });
    const add = h("button.btn.primary.block.lg", { type: "button" }, icon("plus"), h("span", "Add to hangar"));
    add.addEventListener("click", () => {
      const target = options.find((option) => option.value === location);
      if (!target) {
        toast("No location available", "This pilot has no station or system on record.", "bad");
        return;
      }
      draft.addShip(chosen, name.value, target);
      dialog.close(true);
      done();
      toast(`${name.value || chosen.name} added`, `Delivered to ${target.label.split(" · ")[0].toLowerCase()} (unsaved).`, "ok");
    });
    append(side, [
      h("div.hull-preview", typeArt(chosen.typeID, 512, "ship-render")),
      h("div.eyebrow", chosen.groupName),
      h("h3.hull-title", chosen.name),
      h("div.hull-specs",
        spec("Mass", `${fmt(chosen.mass / 1000)} t`),
        spec("Cargo", `${fmt(chosen.capacity)} m³`),
        spec("Volume", `${fmt(chosen.volume)} m³`)),
      field("Name", name),
      options.length ? field("Deliver to", segmentedOrSelect(options, location, (value) => { location = value; })) : null,
      add]);
  }

  function spec(label, value) {
    return h("div.spec", h("span", label), h("b", value));
  }

  side.append(h("div.skeleton", { style: { height: "260px" } }));
  grid.append(...Array.from({ length: 12 }, () => h("div.skeleton", { style: { height: "150px" } })));
  store.loadCatalog().then((catalog) => {
    ships = catalog.ships;
    renderGroups();
    renderGrid();
    renderSide();
  }, (error) => replace(grid, empty("alert", "Hulls could not load", error.message)));
}

// ---- Item picker -------------------------------------------------------------------------

function itemPicker(draft, done) {
  const results = h("div.type-results");
  const side = h("div.hull-side");
  let chosen = null;
  let seq = 0;

  const search = searchInput({
    placeholder: "Search any item (Tritanium, Large Shield Extender, Scourge...)",
    autofocus: true,
    oninput: debounce(async (text) => {
      const mine = ++seq;
      if (!text) {
        replace(results, empty("search", "Type to search", "Over 50,000 items are available."));
        return;
      }
      replace(results, ...Array.from({ length: 6 }, () => h("div.skeleton", { style: { height: "54px", marginBottom: "6px" } })));
      try {
        const found = await api.get(`/api/types/search?kind=item&q=${encodeURIComponent(text)}`);
        if (mine !== seq) return;
        renderResults(found, text);
      } catch (error) {
        replace(results, empty("alert", "Search failed", error.message));
      }
    }, 180),
  });

  function renderResults(found, text) {
    clear(results);
    if (!found.length) {
      results.append(empty("search", "Nothing found", `No item matches “${text}”.`));
      return;
    }
    for (const type of found) {
      const row = h("button.type-row", { type: "button", class: chosen && chosen.typeID === type.typeID ? "on" : "" },
        typeArt(type.typeID, 64, "art-icon"),
        h("div.grow", h("b.ellipsis", highlight(type.name, text)), h("span.faint.ellipsis", `${type.groupName} · ${fmt(type.volume, 2)} m³`)),
        icon("chevronRight"));
      row.addEventListener("click", () => {
        chosen = type;
        results.querySelectorAll(".type-row.on").forEach((other) => other.classList.remove("on"));
        row.classList.add("on");
        renderSide();
        sound.play("click");
      });
      results.append(row);
    }
  }

  function renderSide() {
    clear(side);
    if (!chosen) {
      side.append(empty("box", "Choose an item", "Search on the left, then pick one."));
      return;
    }
    let quantity = 1;
    const options = draft.locationOptions();
    let location = options[0] && options[0].value;
    const amount = stepper({ value: 1, min: 1, max: 2_000_000_000, integer: true, step: (v) => (v >= 10000 ? 1000 : v >= 100 ? 100 : 1), onchange: (value) => { quantity = value; } });
    const add = h("button.btn.primary.block.lg", { type: "button" }, icon("plus"), h("span", "Add to inventory"));
    add.addEventListener("click", () => {
      const target = options.find((option) => option.value === location);
      if (!target) {
        toast("No location available", "This pilot has no station hangar on record.", "bad");
        return;
      }
      draft.addItem(chosen, quantity, target);
      done();
      toast(`${fmt(quantity)} × ${chosen.name} added`, `Placed in ${target.label.split(" · ")[0].toLowerCase()} (unsaved). Add more or close.`, "ok", 2600);
    });
    append(side, [
      h("div.item-preview", typeArt(chosen.typeID, 128, "item-preview-img")),
      h("div.eyebrow", chosen.groupName),
      h("h3.hull-title", chosen.name),
      h("div.quick-row", [[1, "1"], [100, "100"], [1000, "1K"], [100000, "100K"], [1000000, "1M"]].map(([value, label]) =>
        h("button.btn.sm", { type: "button", onclick: () => { quantity = value; amount.set(value); } }, label))),
      field("Quantity", amount),
      options.length ? field("Put it in", select({ options, value: location, onchange: (value) => { location = value; } })) : null,
      add]);
  }

  results.append(empty("search", "Type to search", "Over 50,000 items are available."));
  renderSide();
  modal({
    title: "Add items",
    size: "xwide",
    text: "Search the full item database. You can add several things before closing.",
    body: h("div.hull-picker", h("div.hull-browse", search, results), side),
    actions: [{ label: "Done", kind: "primary" }],
  });
}
