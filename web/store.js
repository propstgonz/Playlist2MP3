import { api, onSignInRequired } from "./api.js";

const listeners = new Set();

export const store = { state: undefined, online: false };

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(topic) {
  for (const listener of [...listeners]) {
    listener(topic);
  }
}

export function isReady() {
  return store.state !== undefined && store.state.config !== undefined;
}

export async function loadState() {
  store.state = await api.state();
  emit("state");
  return store.state;
}

export function applySaved(config, etag, needsStart) {
  store.state = { ...store.state, config, etag, needsStart };
  emit("config");
}

export function setAccount(account) {
  store.state = { ...store.state, account };
  emit("account");
}

onSignInRequired(() => {
  loadState().catch(() => {});
});

let source;
let retryTimer;
let firstOpen = true;

export function stopEvents() {
  clearTimeout(retryTimer);
  source?.close();
  source = undefined;
  firstOpen = true;
}

function handle(event) {
  let message;
  try {
    message = JSON.parse(event.data);
  } catch {
    return;
  }
  if (message.type === "status" && store.state) {
    store.state = { ...store.state, status: message.status };
    emit("status");
  } else if (message.type === "account" && store.state) {
    store.state = { ...store.state, account: message.account };
    emit("account");
  } else if (message.type === "config" && store.state && message.etag !== store.state.etag) {
    loadState().catch(() => {});
  }
}

export function startEvents() {
  stopEvents();
  const current = new EventSource("/api/events");
  source = current;
  current.onopen = () => {
    const wasOffline = !store.online;
    store.online = true;
    emit("connection");
    if (wasOffline && !firstOpen) {
      loadState().catch(() => {});
    }
    firstOpen = false;
  };
  current.onmessage = handle;
  current.onerror = () => {
    store.online = false;
    emit("connection");
    if (current.readyState === EventSource.CLOSED) {
      retryTimer = setTimeout(() => {
        loadState()
          .catch(() => {})
          .then(() => {
            if (source === current) {
              startEvents();
              firstOpen = false;
            }
          });
      }, 3000);
    }
  };
}
