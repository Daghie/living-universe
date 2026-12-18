// API client, live event stream, and the shared app store.

const TOKEN = document.querySelector('meta[name="evejs-token"]').content;

export class ApiError extends Error {
  constructor(error, status) {
    super(error.message || "Something went wrong.");
    this.code = error.code || "ERROR";
    this.hint = error.hint || "";
    this.status = status;
    this.canAutoRestart = Boolean(error.canAutoRestart);
  }
}

async function request(method, url, body) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", "X-EvEJS-Token": TOKEN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new ApiError({ code: "OFFLINE", message: "The editor's background service is not responding.", hint: "Close this window and open the Config Editor again." }, 0);
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (error) {
    throw new ApiError({ message: `Unexpected reply from the editor (${response.status}).` }, response.status);
  }
  if (!response.ok) throw new ApiError((data && data.error) || { message: response.statusText }, response.status);
  return data;
}

export const api = {
  get: (url) => request("GET", url),
  post: (url, body = {}) => request("POST", url, body),
  put: (url, body = {}) => request("PUT", url, body),
  del: (url, body = {}) => request("DELETE", url, body),
};

// ---- Store ------------------------------------------------------------------------

const listeners = new Map();

export const store = {
  status: null,
  prefs: null,
  evejs: null,
  app: null,
  paths: null,
  pilots: null,
  catalog: null,
  settings: null,
  tasks: new Map(),

  on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event).delete(fn);
  },

  emit(event, data) {
    for (const fn of listeners.get(event) || []) {
      try {
        fn(data);
      } catch (error) {
        console.error(error);
      }
    }
  },

  async loadPilots(force = false) {
    if (!this.pilots || force) {
      this.pilots = await api.get("/api/pilots");
      this.emit("pilots", this.pilots);
    }
    return this.pilots;
  },

  async loadCatalog() {
    if (!this.catalog) this.catalog = await api.get("/api/pilots/catalog");
    return this.catalog;
  },

  async savePrefs(patch) {
    this.prefs = await api.put("/api/prefs", patch);
    this.emit("prefs", this.prefs);
    return this.prefs;
  },
};

// ---- Live events ------------------------------------------------------------------

let source = null;
let lostSince = 0;

export function connectEvents() {
  source = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
  source.addEventListener("status", (event) => {
    store.status = JSON.parse(event.data);
    store.emit("status", store.status);
  });
  source.addEventListener("task", (event) => {
    const task = JSON.parse(event.data);
    store.tasks.set(task.id, task);
    store.emit("task", task);
  });
  source.addEventListener("open", () => {
    if (lostSince) store.emit("link", { up: true });
    lostSince = 0;
  });
  source.addEventListener("error", () => {
    if (!lostSince) {
      lostSince = Date.now();
      store.emit("link", { up: false });
    }
  });
}

// Resolves with the task's final state, reporting each update.
export function followTask(task, onUpdate) {
  return new Promise((resolve) => {
    let finished = false;
    const update = (current) => {
      if (finished) return;
      if (onUpdate) onUpdate(current);
      if (current.state !== "running") {
        finished = true;
        off();
        clearInterval(poll);
        resolve(current);
      }
    };
    const off = store.on("task", (current) => {
      if (current.id === task.id) update(current);
    });
    // The event stream can drop a frame while reconnecting; poll as a backstop.
    const poll = setInterval(() => {
      api.get(`/api/tasks/${task.id}`).then(update, () => clearInterval(poll));
    }, 2500);
    update(store.tasks.get(task.id) || task);
  });
}
