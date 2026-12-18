// Market: a pilot's orders, the order book for any item in any region, and
// placing, changing or cancelling orders (including seeded NPC stock).

import { h, clear, replace, fmt, compact, debounce, highlight } from "../dom.js";
import { icon } from "../icons.js";
import { api, store } from "../api.js";
import { toast, confirm, showError, modal, select, segmented, stepper, searchInput, empty, typeArt, field, portrait } from "../ui.js";
import { startMarket } from "../control.js";
import { stateText } from "../boot.js";

const DURATIONS = [1, 3, 7, 14, 30, 90];
const RANGES = [
  { value: -1, label: "Station" },
  { value: 0, label: "Solar system" },
  { value: 5, label: "5 jumps" },
  { value: 10, label: "10 jumps" },
  { value: 32767, label: "Region" },
];

export function createView({ setTitle }) {
  let root;
  let ownerId = null;
  let book = { type: null, region: null };
  let regions = [];
  let ordersHost;
  let bookHost;
  let statusHost;
  const offs = [];

  const online = () => store.status.market.state === "online";

  function renderStatus() {
    const status = store.status.market;
    replace(statusHost, h("div.panel.market-hero",
      h("div.market-hero-glyph", icon("market")),
      h("div.grow",
        h("div.eyebrow", "Market service"),
        h("h2.display", online() ? "Markets are open" : "Markets are closed"),
        h("p.muted", online()
          ? `Connected to the market service at ${status.detail}. Orders you change here are live in game immediately.`
          : "The market service isn't running, so nobody can buy or sell in game. Start it to see and edit orders.")),
      h(`span.chip.${online() ? "ok" : "warn"}`, h(`span.pulse${online() ? "" : ".still"}`), stateText(status.state)),
      online()
        ? h("button.btn.primary", { onclick: () => orderEditor() }, icon("plus"), h("span", "New order"))
        : h("button.btn.primary", { onclick: startMarket }, icon("play"), h("span", "Start market"))));
  }

  // ---- Orders ------------------------------------------------------------------------

  async function loadOrders() {
    if (!ownerId) return;
    replace(ordersHost, ...[1, 2, 3].map(() => h("div.skeleton", { style: { height: "56px", marginBottom: "8px" } })));
    try {
      const result = await api.get(`/api/market/orders?owner=${ownerId}`);
      renderOrders(result.orders);
    } catch (error) {
      replace(ordersHost, empty("alert", "Orders could not load", error.hint || error.message));
    }
  }

  function renderOrders(orders) {
    clear(ordersHost);
    if (!orders.length) {
      ordersHost.append(empty("market", "No open orders", "This pilot isn't buying or selling anything right now."));
      return;
    }
    for (const order of orders) ordersHost.append(orderRow(order, { showOwner: false }));
  }

  function orderRow(order, { showOwner = true, depth = null } = {}) {
    const seed = order.source === "seed";
    const row = h("div.order-row", { class: order.bid ? "buy" : "sell" },
      depth != null ? h("i.depth", { style: { width: `${Math.max(2, depth * 100)}%` } }) : null,
      typeArt(order.typeId, 64, "art-icon sm"),
      h("div.order-main",
        h("b.ellipsis", order.typeName),
        h("span.ellipsis", `${order.stationName || `Station ${order.stationId}`}`)),
      h(`span.chip.${order.bid ? "ok" : "accent"}`, order.bid ? "Buy" : "Sell"),
      h("div.order-price", h("b", fmt(order.price, 2)), h("span", "ISK each")),
      h("div.order-qty", h("b", compact(order.volRemaining)), h("span", `of ${compact(order.volEntered)}`)),
      showOwner ? h("span.chip", seed ? "Seed stock" : `Owner ${order.ownerId}`) : h("span.chip", seed ? "Seed" : `${order.durationDays}d`),
      h("div.order-actions",
        h("button.btn.sm.icon", { "data-tip": seed ? "Change seeded stock" : "Change this order", onclick: () => (seed ? seedEditor(order) : orderEditor(order)) }, icon("edit")),
        h("button.btn.sm.icon.subtle-danger", { "data-tip": seed ? "Remove seeded stock" : "Cancel this order", onclick: () => cancelOrder(order) }, icon("trash"))));
    return row;
  }

  // One confirm box per order: a fast double click must not stack a second one.
  const cancelling = new Set();

  async function cancelOrder(order) {
    const key = `${order.source}:${order.orderId}:${order.stationId}:${order.typeId}`;
    if (cancelling.has(key)) return;
    cancelling.add(key);
    try {
      await confirmAndCancel(order);
    } finally {
      cancelling.delete(key);
    }
  }

  async function confirmAndCancel(order) {
    const seed = order.source === "seed";
    const ok = await confirm({
      title: seed ? "Remove seeded stock?" : "Cancel this order?",
      text: seed
        ? `${order.typeName} at ${order.stationName}: the seeded quantity drops to zero.`
        : `${order.bid ? "Buy" : "Sell"} order for ${fmt(order.volRemaining)} × ${order.typeName} at ${fmt(order.price, 2)} ISK.`,
      confirmLabel: seed ? "Remove stock" : "Cancel order",
      danger: true,
    });
    if (!ok) return;
    try {
      if (seed) {
        await api.post("/api/market/seed", { stationId: order.stationId, typeId: order.typeId, targetQuantity: 0, reason: "config_editor_remove_seed" });
      } else {
        await api.del(`/api/market/orders/${order.orderId}`);
      }
      toast(seed ? "Seed stock removed" : "Order cancelled", order.typeName, "ok");
      refreshAll();
    } catch (error) {
      showError(error, "The market didn't accept that");
    }
  }

  // ---- Order book ------------------------------------------------------------------------

  async function loadBook() {
    if (!book.type || !book.region) return;
    replace(bookHost, ...[1, 2, 3, 4].map(() => h("div.skeleton", { style: { height: "48px", marginBottom: "6px" } })));
    try {
      const result = await api.get(`/api/market/book?region=${book.region}&type=${book.type.typeID}`);
      renderBook(result);
    } catch (error) {
      replace(bookHost, empty("alert", "The order book could not load", error.hint || error.message));
    }
  }

  function renderBook(result) {
    clear(bookHost);
    const sells = [...result.sells].sort((a, b) => a.price - b.price);
    const buys = [...result.buys].sort((a, b) => b.price - a.price);
    const maxQty = Math.max(1, ...sells.map((o) => o.volRemaining), ...buys.map((o) => o.volRemaining));
    const spread = sells.length && buys.length ? sells[0].price - buys[0].price : null;
    bookHost.append(
      h("div.book-head",
        typeArt(result.typeId, 64, "art-icon lg"),
        h("div.grow", h("div.eyebrow", result.regionName), h("h3", result.typeName)),
        h("div.book-figures",
          figure("Best sell", sells.length ? fmt(sells[0].price, 2) : "-"),
          figure("Best buy", buys.length ? fmt(buys[0].price, 2) : "-"),
          figure("Spread", spread != null ? fmt(spread, 2) : "-"))),
      h("div.book-side",
        h("div.section-label", h("span", `Sellers (${sells.length})`), h("i")),
        sells.length ? sells.slice(0, 60).map((order) => orderRow(order, { depth: order.volRemaining / maxQty })) : h("p.faint", "Nobody is selling here.")),
      h("div.book-side",
        h("div.section-label.buy", h("span", `Buyers (${buys.length})`), h("i")),
        buys.length ? buys.slice(0, 60).map((order) => orderRow(order, { depth: order.volRemaining / maxQty })) : h("p.faint", "Nobody is buying here.")));
  }

  function figure(label, value) {
    return h("div.figure", h("span", label), h("b", value));
  }

  function typeSearchBox(onpick, placeholder = "Search an item") {
    const results = h("div.type-dropdown.hidden");
    let seq = 0;
    const box = searchInput({
      placeholder,
      oninput: debounce(async (text) => {
        const mine = ++seq;
        if (!text) {
          results.classList.add("hidden");
          return;
        }
        try {
          const found = await api.get(`/api/types/search?kind=item&q=${encodeURIComponent(text)}`);
          if (mine !== seq) return;
          replace(results, found.length ? found.slice(0, 12).map((type) => h("button.type-row", {
            type: "button",
            onclick: () => {
              results.classList.add("hidden");
              box.input.value = type.name;
              onpick(type);
            },
          }, typeArt(type.typeID, 64, "art-icon sm"), h("div.grow", h("b.ellipsis", highlight(type.name, text)), h("span.faint.ellipsis", type.groupName)))) : h("p.faint", { style: { padding: "12px" } }, "No items match."));
          results.classList.remove("hidden");
        } catch (error) {
          replace(results, h("p.bad", { style: { padding: "12px" } }, error.message));
          results.classList.remove("hidden");
        }
      }, 160),
    });
    box.input.addEventListener("blur", () => setTimeout(() => results.classList.add("hidden"), 200));
    return h("div.type-search", box, results);
  }

  // ---- Editors -----------------------------------------------------------------------------

  async function orderEditor(existing = null) {
    const pilots = store.pilots ? store.pilots.pilots : [];
    const draft = existing ? {
      ownerId: existing.ownerId,
      type: { typeID: existing.typeId, name: existing.typeName },
      bid: existing.bid,
      price: existing.price,
      quantity: existing.volRemaining,
      minVolume: existing.minVolume,
      durationDays: existing.durationDays || 90,
      rangeValue: existing.rangeValue,
      stationId: existing.stationId,
    } : {
      ownerId: ownerId || (pilots[0] && Number(pilots[0].characterId)),
      type: book.type,
      bid: false,
      price: 1000,
      quantity: 1,
      minVolume: 1,
      durationDays: 90,
      rangeValue: -1,
      stationId: null,
    };
    const stationNote = h("div.hint");
    const stationField = stepper({ value: draft.stationId || 0, min: 0, integer: true, step: 1, onchange: (value) => { draft.stationId = value; } });
    const useHomeStation = async () => {
      if (!draft.ownerId) return;
      try {
        const detail = await api.get(`/api/pilots/${draft.ownerId}`);
        if (!existing || !draft.stationId) {
          draft.stationId = Number(detail.character.stationID) || null;
          stationField.set(draft.stationId || 0);
        }
        replace(stationNote, `Defaults to where the pilot is docked: ${detail.summary.stationName}.`);
      } catch (error) {
        replace(stationNote, "Enter the station ID where the order should be.");
      }
    };
    const typePicked = h("div.picked-type");
    const showType = () => replace(typePicked, draft.type
      ? h("div.row", typeArt(draft.type.typeID, 64, "art-icon"), h("b", draft.type.name))
      : h("span.faint", "No item chosen yet"));
    showType();
    const body = h("div.order-form",
      field("Pilot", select({
        options: pilots.map((pilot) => ({ value: Number(pilot.characterId), label: `${pilot.characterName} (${pilot.accountName})` })),
        value: draft.ownerId,
        onchange: (value) => { draft.ownerId = value; useHomeStation(); },
      })),
      field("Item", h("div.col", existing ? null : typeSearchBox((type) => { draft.type = type; showType(); }), typePicked)),
      field("Order type", segmented([{ value: false, label: "Sell" }, { value: true, label: "Buy" }], draft.bid, (value) => { draft.bid = value; })),
      h("div.form-pair",
        field("Price per unit", stepper({ value: draft.price, min: 0.01, step: (v) => (v >= 1e6 ? 1e5 : v >= 1000 ? 100 : 1), unit: "ISK", onchange: (value) => { draft.price = value; } })),
        field("Quantity", stepper({ value: draft.quantity, min: 1, integer: true, step: (v) => (v >= 1000 ? 100 : 1), onchange: (value) => { draft.quantity = value; } }))),
      h("div.form-pair",
        field("Minimum volume", stepper({ value: draft.minVolume, min: 1, integer: true, onchange: (value) => { draft.minVolume = value; } })),
        field("Range", select({ options: RANGES, value: draft.rangeValue, onchange: (value) => { draft.rangeValue = value; } }))),
      field("Duration", segmented(DURATIONS.map((days) => ({ value: days, label: `${days}d` })), DURATIONS.includes(draft.durationDays) ? draft.durationDays : 90, (value) => { draft.durationDays = value; })),
      field("Station ID", h("div.col", stationField, stationNote)));
    useHomeStation();
    modal({
      title: existing ? "Change order" : "New market order",
      size: "wide",
      text: existing ? "The market has no in-place edit, so this cancels the order and places a new one with these terms." : "Places a real order on the market, as if the pilot did it in game.",
      body,
      actions: [
        { label: "Cancel", kind: "ghost" },
        {
          label: existing ? "Replace order" : "Place order",
          kind: "primary",
          icon: "check",
          run: async () => {
            if (!draft.type) { toast("Choose an item first", "", "warn"); return false; }
            if (!draft.stationId) { toast("A station is needed", "Enter a station ID.", "warn"); return false; }
            const payload = {
              ownerId: draft.ownerId,
              typeId: draft.type.typeID,
              bid: draft.bid,
              price: draft.price,
              quantity: draft.quantity,
              minVolume: draft.minVolume,
              durationDays: draft.durationDays,
              rangeValue: draft.rangeValue,
              stationId: draft.stationId,
              source: "player",
            };
            try {
              if (existing) await api.put("/api/market/orders", { ...payload, orderId: existing.orderId });
              else await api.post("/api/market/orders", payload);
              toast(existing ? "Order replaced" : "Order placed", `${fmt(draft.quantity)} × ${draft.type.name} at ${fmt(draft.price, 2)} ISK.`, "ok");
              refreshAll();
              return true;
            } catch (error) {
              showError(error, "The market didn't accept that");
              return false;
            }
          },
        },
      ],
    });
  }

  function seedEditor(order) {
    let quantity = order.volRemaining;
    let price = order.price;
    modal({
      title: "Seeded stock",
      text: `NPC stock of ${order.typeName} at ${order.stationName}. Players buy from it like any other seller.`,
      body: h("div.form-pair",
        field("Quantity available", stepper({ value: quantity, min: 0, integer: true, step: (v) => (v >= 1000 ? 100 : 1), onchange: (value) => { quantity = value; } })),
        field("Price per unit", stepper({ value: price, min: 0.01, step: (v) => (v >= 1e6 ? 1e5 : v >= 1000 ? 100 : 1), unit: "ISK", onchange: (value) => { price = value; } }))),
      actions: [
        { label: "Cancel", kind: "ghost" },
        {
          label: "Update stock",
          kind: "primary",
          icon: "check",
          run: async () => {
            try {
              await api.post("/api/market/seed", {
                stationId: order.stationId,
                typeId: order.typeId,
                targetQuantity: quantity,
                newPrice: price,
                reason: "config_editor_modify_seed",
              });
              toast("Seed stock updated", `${fmt(quantity)} × ${order.typeName} at ${fmt(price, 2)} ISK.`, "ok");
              refreshAll();
              return true;
            } catch (error) {
              showError(error, "The market didn't accept that");
              return false;
            }
          },
        },
      ],
    });
  }

  function refreshAll() {
    loadOrders();
    loadBook();
  }

  // ---- Layout ------------------------------------------------------------------------------

  function renderBody() {
    const pilots = store.pilots ? store.pilots.pilots : [];
    const body = root.querySelector(".market-body");
    if (!online()) {
      replace(body, h("div.panel", empty("plug", "Waiting for the market service", "This page fills in by itself once the market service is running.")));
      return;
    }
    if (!ownerId && pilots[0]) ownerId = Number(pilots[0].characterId);
    ordersHost = h("div.order-list");
    bookHost = h("div.book");
    const regionPicker = select({
      options: regions.map((region) => ({ value: region.regionID, label: region.regionName })),
      value: book.region,
      placeholder: "Region",
      onchange: (value) => { book.region = value; loadBook(); },
    });
    replace(body,
      h("div.market-grid",
        h("div.panel.pad",
          h("div.panel-head", h("h3.grow", "Orders"),
            h("button.btn.sm.ghost.icon", { "data-tip": "Refresh", onclick: loadOrders }, icon("refresh"))),
          pilots.length
            ? h("div.owner-pick", pilots.map((pilot) => h("button.owner-chip", {
              type: "button",
              class: Number(pilot.characterId) === ownerId ? "on" : "",
              onclick: (event) => {
                ownerId = Number(pilot.characterId);
                event.currentTarget.parentElement.querySelectorAll(".owner-chip").forEach((chip) => chip.classList.toggle("on", chip === event.currentTarget));
                loadOrders();
              },
            }, portrait(pilot.characterId, pilot.characterName, 26), h("span", pilot.characterName))))
            : h("p.faint", "No pilots yet."),
          ordersHost),
        h("div.panel.pad",
          h("div.panel-head", h("h3.grow", "Order book")),
          h("div.book-controls", h("div.grow", typeSearchBox((type) => { book.type = type; loadBook(); }, "Item to look up (e.g. PLEX, Tritanium)")), h("div", { style: { width: "220px" } }, regionPicker)),
          bookHost)));
    if (ownerId) loadOrders(); else replace(ordersHost, empty("pilots", "No pilots", ""));
    if (book.type) loadBook();
    else bookHost.append(empty("search", "Look something up", "Search an item to see every buy and sell order in the region."));
  }

  return {
    scene: "market",
    async mount(node) {
      root = node;
      setTitle("Market", "Economy");
      statusHost = h("div");
      root.append(h("div.market", statusHost, h("div.market-body")));
      renderStatus();
      try {
        await store.loadPilots();
        regions = await api.get("/api/market/regions");
        const forge = regions.find((region) => region.regionName === "The Forge");
        book.region = book.region || (forge ? forge.regionID : regions[0] && regions[0].regionID);
      } catch (error) {
        regions = [];
      }
      renderBody();
      let wasOnline = online();
      offs.push(store.on("status", () => {
        renderStatus();
        if (online() !== wasOnline) {
          wasOnline = online();
          renderBody();
        }
      }));
    },
    unmount() {
      offs.forEach((off) => off());
    },
  };
}
