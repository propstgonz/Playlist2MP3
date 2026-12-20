import type { ApiError, AppState, RemovalPreview, SaveResponse, StartSetting } from "../../../src/web/api.js";
import { T, reason } from "../texts.js";
import type { Json } from "../lib/config.js";

export class ApiFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail: Partial<ApiError> = {},
  ) {
    super(message);
  }
}

function isApiError(value: unknown): value is ApiError {
  return typeof value === "object" && value !== null && typeof (value as { error?: unknown }).error === "string";
}

export async function call<R>(method: string, url: string, body?: unknown): Promise<R> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiFailure("network", T.errors.network);
  }
  const data: unknown = response.headers.get("content-type")?.includes("json") ? await response.json() : undefined;
  if (response.ok) {
    return data as R;
  }
  if (isApiError(data)) {
    const text = data.message !== "" ? reason(data.message) : (T.errors.codes[data.error] ?? T.errors.unknown);
    throw new ApiFailure(data.error, text, data);
  }
  throw new ApiFailure("internal", T.errors.unknown);
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; text?: string } = {},
  ...children: Node[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.class !== undefined) {
    node.className = props.class;
  }
  if (props.text !== undefined) {
    node.textContent = props.text;
  }
  node.append(...children);
  return node;
}

export function byId<E extends HTMLElement = HTMLElement>(id: string): E | null {
  return document.getElementById(id) as E | null;
}

export function ask(dialog: HTMLDialogElement): Promise<boolean> {
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
  });
}

function confirmRemovals(removals: readonly RemovalPreview[]): Promise<boolean> {
  const dialog = byId<HTMLDialogElement>("dlg-removals");
  const body = byId("dlg-removals-body");
  if (dialog === null || body === null) {
    return Promise.resolve(false);
  }
  body.replaceChildren(
    ...removals.map((entry) => {
      const list = el("ul", { class: "file-list" }, ...entry.files.map((file) => el("li", { text: file })));
      list.tabIndex = 0;
      list.setAttribute("aria-label", entry.playlist);
      return el(
        "section",
        { class: "removal" },
        el("h3", { text: `${entry.playlist} (${T.dialogs.removalsFiles(entry.files.length)})` }),
        el("p", { class: entry.unknown ? "warn-text" : "", text: entry.unknown ? T.dialogs.removalsUnknown : T.dialogs.removalsText }),
        list,
      );
    }),
  );
  return ask(dialog);
}

export interface SaveOutcome {
  readonly saved: boolean;
  readonly merged: boolean;
  readonly needsStart: readonly StartSetting[];
  readonly syncing: boolean;
  readonly dryRun: boolean;
}

export function getState(): Promise<AppState> {
  return call<AppState>("GET", "/api/state");
}

export async function saveConfig(mutate: (config: Json) => void, baseEtag?: string): Promise<SaveOutcome> {
  let confirmed = false;
  let merged = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const state = await getState();
    if (baseEtag !== undefined && state.etag !== baseEtag) {
      merged = true;
    }
    const config = structuredClone(state.config) as Json;
    mutate(config);
    try {
      const result = await call<SaveResponse>("PUT", "/api/config", confirmed ? { config, etag: state.etag, confirmRemovals: true } : { config, etag: state.etag });
      document.body.dataset["etag"] = result.etag;
      return { saved: true, merged, needsStart: result.needsStart, syncing: state.status.phase === "syncing", dryRun: config["dryRun"] === true };
    } catch (failure) {
      if (!(failure instanceof ApiFailure)) {
        throw failure;
      }
      if (failure.code === "confirm-removals") {
        if (!(await confirmRemovals(failure.detail.removals ?? []))) {
          return { saved: false, merged, needsStart: [], syncing: false, dryRun: false };
        }
        confirmed = true;
      } else if (failure.code === "conflict") {
        merged = true;
        confirmed = false;
      } else {
        throw failure;
      }
    }
  }
  throw new ApiFailure("conflict", T.errors.codes["conflict"] ?? T.errors.unknown);
}

export function flash(message: string, tone: "ok" | "bad" = "ok"): void {
  const node = byId("flash");
  if (node !== null) {
    node.className = `flash ${tone}`;
    node.textContent = message;
    setTimeout(() => {
      if (node.textContent === message) {
        node.textContent = "";
        node.className = "flash";
      }
    }, 8000);
  }
}
