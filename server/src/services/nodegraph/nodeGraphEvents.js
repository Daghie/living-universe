"use strict";

// A leaf channel for committed player actions; never a client RPC.
const listeners = new Set();
function subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); }
function publish(session, atomID, parameters = {}) {
  for (const listener of listeners) {
    try { Promise.resolve(listener(session, atomID, parameters)).catch(error => require("../../utils/logger").warn(`[NodeGraph] event ${atomID} failed: ${error.message}`)); }
    catch (error) { require("../../utils/logger").warn(`[NodeGraph] event ${atomID} failed: ${error.message}`); }
  }
}
// A server graph starting a task (server_start_task / server_on_activate_task), as it happens:
// listener(root, task). Owners that play along with a graph's tasks follow them here.
const taskListeners = new Set();
function subscribeServerTasks(listener) { taskListeners.add(listener); return () => taskListeners.delete(listener); }
function publishServerTask(root, task) {
  for (const listener of taskListeners) {
    try { listener(root, task); }
    catch (error) { require("../../utils/logger").warn(`[NodeGraph] task ${task} listener failed: ${error.message}`); }
  }
}
module.exports = { subscribe, publish, subscribeServerTasks, publishServerTask };
