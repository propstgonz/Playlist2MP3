import { inSpanish, T } from "./texts.js";

export class ApiFailure extends Error {
  constructor(status, body) {
    super(body.message);
    this.status = status;
    this.code = body.error;
    this.path = body.path;
    this.removals = body.removals;
    this.retryAfterSec = body.retryAfterSec;
  }
}

let signInHandler = () => {};

export function onSignInRequired(handler) {
  signInHandler = handler;
}

export async function request(method, path, body) {
  let response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiFailure(0, { error: "network", message: T.errors.network });
  }
  if (response.status === 204 || response.status === 202) {
    return undefined;
  }
  let data;
  try {
    data = await response.json();
  } catch {
    data = undefined;
  }
  if (!response.ok) {
    const failure = new ApiFailure(response.status, {
      error: data?.error ?? "internal",
      message: T.account.loginErrors[data?.reason] ?? inSpanish(data?.message ?? "") ?? T.errors.codes[data?.error] ?? data?.message ?? T.errors.unknown,
      path: data?.path,
      removals: data?.removals,
      retryAfterSec: data?.retryAfterSec,
    });
    if (failure.code === "sign-in") {
      signInHandler();
    }
    throw failure;
  }
  return data;
}

export const api = {
  state: () => request("GET", "/api/state"),
  save: (config, etag, confirmRemovals) =>
    request("PUT", "/api/config", confirmRemovals ? { config, etag, confirmRemovals: true } : { config, etag }),
  inspect: (url) => request("POST", "/api/playlists/inspect", { url }),
  accountPlaylists: () => request("GET", "/api/account/playlists"),
  login: (clientId) => request("POST", "/api/account/login", clientId ? { clientId } : {}),
  pastedCallback: (url) => request("POST", "/api/account/callback", { url }),
  logout: () => request("DELETE", "/api/account"),
  sync: () => request("POST", "/api/sync"),
  setup: (code, password) => request("POST", "/api/auth/setup", { code, password }),
  signIn: (password) => request("POST", "/api/auth/login", { password }),
  signOut: () => request("POST", "/api/auth/logout"),
};
