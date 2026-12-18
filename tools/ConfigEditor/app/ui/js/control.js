// Server and service control, shared by the Bridge, the status pills and any
// action that needs the game server stopped first.

import { h } from "./dom.js";
import { icon } from "./icons.js";
import { api, store, ApiError } from "./api.js";
import { modal, runTaskDialog, showError } from "./ui.js";

export const isOnline = (state) => ["online", "starting", "unhealthy"].includes(state);

export async function startServer() {
  const native = store.status.mode === "native";
  try {
    const task = await api.post("/api/server/start");
    const final = await runTaskDialog(task, {
      title: "Starting the game server",
      text: native
        ? "A server window will open. Leave it open while you play; closing it stops the server."
        : "Docker is bringing the server container up.",
      successTitle: native ? "Server window opened" : "Server is starting",
      successText: "It takes a minute or two to be ready for logins. The status light turns green when it is.",
    });
    return final.state === "done";
  } catch (error) {
    showError(error, "Could not start the server");
    return false;
  }
}

export async function stopServer() {
  if (store.status.mode !== "docker") {
    nativeStopHelp();
    return false;
  }
  try {
    const task = await api.post("/api/server/stop");
    const final = await runTaskDialog(task, { title: "Stopping the game server", successTitle: "Server stopped" });
    return final.state === "done";
  } catch (error) {
    showError(error, "Could not stop the server");
    return false;
  }
}

export async function restartServer() {
  if (store.status.mode !== "docker") {
    modal({
      title: "Restart the server",
      text: "Your server runs in its own window. Close that window, then press Start here. The editor notices on its own when it has stopped.",
      actions: [{ label: "Got it", kind: "primary" }],
    });
    return false;
  }
  try {
    const task = await api.post("/api/server/restart");
    const final = await runTaskDialog(task, {
      title: "Restarting the game server",
      successTitle: "Restart requested",
      successText: "Players can log back in once the status light is green.",
    });
    return final.state === "done";
  } catch (error) {
    showError(error, "Could not restart the server");
    return false;
  }
}

export async function startMarket() {
  try {
    const task = await api.post("/api/market/start");
    const final = await runTaskDialog(task, {
      title: "Starting the market service",
      text: store.status.mode === "native" ? "A market window will open. Leave it open while you play." : "Docker is bringing the market container up.",
      successTitle: "Market is starting",
    });
    return final.state === "done";
  } catch (error) {
    showError(error, "Could not start the market");
    return false;
  }
}

function nativeStopHelp() {
  modal({
    title: "Stopping a native server",
    text: "Your server runs in its own console window titled \"EvEJS Server\". Click that window and press Ctrl+C, or just close it. The status light here turns grey once it has stopped.",
    actions: [{ label: "OK", kind: "primary" }],
  });
}

// Waits (with a friendly dialog) until a native server is stopped. Resolves
// true when it is, false if the user gives up.
function waitForServerStop(reason) {
  return new Promise((resolve) => {
    let settled = false;
    const live = h("div.callout.warn", icon("clock"),
      h("div", h("b", "Waiting for the server to stop"),
        h("p", "Close the window titled \"EvEJS Server\" (or press Ctrl+C in it). This dialog continues by itself.")));
    const dialog = modal({
      title: "The game server is running",
      text: `${reason} needs the server stopped, so nobody's game overwrites your change.`,
      tone: "warn",
      body: live,
      actions: [{ label: "Cancel", kind: "ghost", value: false }],
      onClose: (value) => {
        if (settled) return;
        settled = true;
        off();
        resolve(value === true);
      },
    });
    const off = store.on("status", (status) => {
      if (!isOnline(status.server.state) && !settled) {
        dialog.close(true);
      }
    });
  });
}

// Runs a write that needs the server stopped. On Docker it offers to stop,
// write and restart in one go; on a native install it waits for the user.
export async function guardedWrite(label, send) {
  try {
    return await send(false);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "SERVER_RUNNING") throw error;
    if (error.canAutoRestart) {
      const go = await new Promise((resolve) => modal({
        title: "The game server is running",
        tone: "warn",
        text: `${label} needs the game server stopped for a moment. The editor can stop it, save, and start it again for you. Anyone online will be disconnected.`,
        actions: [
          { label: "Cancel", kind: "ghost", value: false },
          { label: "Stop, save & restart", kind: "primary", icon: "restart", value: true },
        ],
        onClose: (value) => resolve(value === true),
      }));
      if (!go) return null;
      const reply = await send(true);
      if (reply && reply.task) {
        const final = await runTaskDialog(reply.task, { title: label, successTitle: "Saved", successText: "The server is starting back up." });
        if (final.state !== "done") return null;
        return final.result;
      }
      return reply;
    }
    const stopped = await waitForServerStop(label);
    if (!stopped) return null;
    return send(false);
  }
}

export async function openFolder(target) {
  try {
    await api.post("/api/open", { target });
  } catch (error) {
    showError(error, "Could not open that folder");
  }
}
