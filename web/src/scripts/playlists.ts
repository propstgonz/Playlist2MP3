import type { InspectedPlaylist } from "../../../src/web/api.js";
import { T } from "../texts.js";
import { canonicalUrl, isObject, spotifyImage, type Json } from "../lib/config.js";
import { ApiFailure, ask, byId, call, flash, saveConfig } from "./api.js";
import { refresh, refreshAndWait } from "./live.js";

const P = T.playlists;

interface Target {
  readonly index: number;
  readonly name: string;
  readonly id: string;
  readonly mode: string;
  readonly enabled: boolean;
}

function entries(config: Json): Json[] {
  const raw = config["playlists"];
  return Array.isArray(raw) ? raw.filter(isObject) : [];
}

function sameEntry(entry: Json, target: Target): boolean {
  return entry["name"] === target.name && typeof entry["url"] === "string" && entry["url"].includes(target.id);
}

function findEntry(config: Json, target: Target): Json | undefined {
  const list = entries(config);
  const atIndex = list[target.index];
  return atIndex !== undefined && sameEntry(atIndex, target) ? atIndex : list.find((entry) => sameEntry(entry, target));
}

function rows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("#pl-list .row-actions")];
}

function uniqueName(name: string): string {
  const taken = new Set(rows().map((row) => (row.dataset["name"] ?? "").toLowerCase()));
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) {
    candidate = `${name} (${n})`;
  }
  return candidate;
}

function checkedMode(name: string): string {
  return document.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)?.value ?? "mirror";
}

function show(node: HTMLElement | null, visible: boolean): void {
  if (node !== null) {
    node.hidden = !visible;
  }
}

function markInvalid(input: HTMLElement, invalid: boolean): void {
  if (invalid) {
    input.setAttribute("aria-invalid", "true");
  } else {
    input.removeAttribute("aria-invalid");
  }
}

function focusRow(id: string, action: string, fallbackIndex?: number): void {
  const holders = rows();
  const holder = holders.find((row) => row.dataset["id"] === id) ?? (fallbackIndex === undefined ? undefined : holders[Math.min(fallbackIndex, holders.length - 1)]);
  const target = holder?.querySelector<HTMLElement>(`[data-action="${action}"]`) ?? byId("list-title");
  target?.focus();
}

function errorText(failure: unknown): string {
  return failure instanceof ApiFailure ? failure.message : T.errors.unknown;
}

function setupAdd(): void {
  const form = byId<HTMLFormElement>("add-form");
  const link = byId<HTMLInputElement>("pl-link");
  const folder = byId<HTMLInputElement>("pl-folder");
  const addButton = byId<HTMLButtonElement>("pl-add");
  const addError = byId("pl-add-error");
  const problem = byId("pl-problem");
  const preview = byId("pl-preview");
  if (form === null || link === null || folder === null || addButton === null || addError === null || problem === null || preview === null) {
    return;
  }
  const defaultMode = form.dataset["defaultMode"] ?? "mirror";
  let inspected: InspectedPlaylist | undefined;
  let token = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let folderEdited = false;
  folder.addEventListener("input", () => {
    folderEdited = true;
  });

  const reset = (): void => {
    inspected = undefined;
    for (const id of ["pl-checking", "pl-private", "pl-preview", "pl-options", "pl-duplicate", "pl-added"]) {
      show(byId(id), false);
    }
    show(problem, false);
    addError.textContent = "";
    markInvalid(link, false);
    markInvalid(folder, false);
  };

  const setCover = (url: string | undefined): void => {
    const holder = preview.querySelector(".cover");
    if (holder === null) {
      return;
    }
    const src = spotifyImage(url);
    if (src === undefined) {
      holder.replaceChildren();
      return;
    }
    const image = document.createElement("img");
    image.alt = "";
    image.src = src;
    holder.replaceChildren(image);
  };

  const inspect = async (): Promise<void> => {
    const url = link.value.trim();
    const mine = ++token;
    reset();
    if (url === "") {
      return;
    }
    show(byId("pl-checking"), true);
    try {
      const data = await call<InspectedPlaylist>("POST", "/api/playlists/inspect", { url });
      if (mine !== token) {
        return;
      }
      show(byId("pl-checking"), false);
      const name = byId("pl-preview-name");
      const meta = byId("pl-preview-meta");
      if (name !== null) {
        name.textContent = data.name;
      }
      if (meta !== null) {
        meta.textContent = [P.songs(data.total), data.unavailable > 0 ? P.unavailable(data.unavailable) : ""].filter((part) => part !== "").join(" · ");
      }
      setCover(data.coverUrl);
      show(preview, true);
      const duplicate = rows().some((row) => row.dataset["id"] === data.playlistId);
      show(byId("pl-duplicate"), duplicate);
      if (!duplicate) {
        inspected = data;
        if (!folderEdited || folder.value.trim() === "") {
          folder.value = uniqueName(data.name);
          folderEdited = false;
        }
        show(byId("pl-options"), true);
      }
    } catch (failure) {
      if (mine !== token) {
        return;
      }
      show(byId("pl-checking"), false);
      if (failure instanceof ApiFailure && (failure.code === "not-accessible" || failure.code === "not-found")) {
        show(byId("pl-private"), true);
      } else {
        problem.textContent = errorText(failure);
        show(problem, true);
      }
      markInvalid(link, true);
    }
  };

  const later = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => void inspect(), ms);
  };
  link.addEventListener("input", () => later(600));
  link.addEventListener("paste", () => later(50));
  link.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      later(0);
    }
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const data = inspected;
    if (addButton.disabled) {
      return;
    }
    if (data === undefined) {
      if (link.value.trim() === "") {
        link.focus();
      } else if (byId("pl-duplicate")?.hidden !== false) {
        later(0);
      }
      return;
    }
    addError.textContent = "";
    if (!folder.reportValidity()) {
      return;
    }
    const name = folder.value.trim();
    const mode = checkedMode("add-mode");
    const entry: Json = mode === defaultMode ? { name, url: canonicalUrl(data.playlistId) } : { name, url: canonicalUrl(data.playlistId), mode };
    addButton.disabled = true;
    addButton.textContent = P.adding;
    saveConfig((config) => {
      config["playlists"] = [...entries(config), entry];
    })
      .then((outcome) => {
        if (!outcome.saved) {
          return;
        }
        link.value = "";
        folder.value = "";
        folderEdited = false;
        reset();
        const added = byId("pl-added");
        if (added !== null) {
          added.textContent = outcome.dryRun ? P.addedDry(name) : outcome.syncing ? P.addedLater(name) : P.added(name);
          added.hidden = false;
        }
        refresh();
        link.focus();
      })
      .catch((failure: unknown) => {
        addError.textContent = `${P.failedToSave} ${errorText(failure)}`;
        markInvalid(folder, true);
        folder.focus();
      })
      .finally(() => {
        addButton.disabled = false;
        addButton.textContent = P.add;
      });
  });
}

function targetOf(button: HTMLElement): Target | undefined {
  const holder = button.closest<HTMLElement>(".row-actions");
  if (holder === null) {
    return undefined;
  }
  return {
    index: Number(holder.dataset["index"]),
    name: holder.dataset["name"] ?? "",
    id: holder.dataset["id"] ?? "",
    mode: holder.dataset["mode"] ?? "mirror",
    enabled: holder.dataset["enabled"] !== "false",
  };
}

async function save(mutate: (config: Json) => void): Promise<boolean> {
  const outcome = await saveConfig(mutate);
  if (outcome.saved) {
    await refreshAndWait();
  }
  return outcome.saved;
}

function setupEdit(): (target: Target) => void {
  const dialog = byId<HTMLDialogElement>("dlg-edit");
  const form = byId<HTMLFormElement>("edit-form");
  const name = byId<HTMLInputElement>("edit-name");
  const submit = byId<HTMLButtonElement>("edit-submit");
  const warning = byId("edit-rename");
  const error = byId("edit-error");
  let current: Target | undefined;
  if (dialog === null || form === null || name === null || submit === null || warning === null || error === null) {
    return () => undefined;
  }
  const update = (): void => {
    const renamed = current !== undefined && name.value.trim() !== current.name;
    warning.hidden = !renamed;
    submit.textContent = renamed ? P.editSaveRename : P.editSave;
  };
  name.addEventListener("input", update);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const target = current;
    if (target === undefined || submit.disabled || !form.reportValidity()) {
      return;
    }
    const nextName = name.value.trim();
    const nextMode = checkedMode("edit-mode");
    error.textContent = "";
    markInvalid(name, false);
    submit.disabled = true;
    save((config) => {
      const entry = findEntry(config, target);
      if (entry === undefined) {
        return;
      }
      entry["name"] = nextName;
      if (entry["mode"] !== undefined || nextMode !== target.mode) {
        entry["mode"] = nextMode;
      }
    })
      .then((saved) => {
        if (saved) {
          dialog.close();
          focusRow(target.id, "edit");
          flash(P.savedEdit(nextName));
        }
      })
      .catch((failure: unknown) => {
        error.textContent = errorText(failure);
        markInvalid(name, true);
        name.focus();
      })
      .finally(() => {
        submit.disabled = false;
      });
  });
  return (target) => {
    current = target;
    name.value = target.name;
    error.textContent = "";
    markInvalid(name, false);
    for (const radio of form.querySelectorAll<HTMLInputElement>('input[name="edit-mode"]')) {
      radio.checked = radio.value === target.mode;
    }
    update();
    dialog.showModal();
    name.focus();
  };
}

export function setupPlaylists(): void {
  setupAdd();
  const openEdit = setupEdit();
  const removeDialog = byId<HTMLDialogElement>("dlg-remove");
  const list = byId("pl-list");
  list?.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-action]") : null;
    const target = button === null ? undefined : targetOf(button);
    if (button === null || target === undefined) {
      return;
    }
    const action = button.dataset["action"];
    const report = (failure: unknown): void => {
      const flashNode = byId("flash");
      if (flashNode !== null) {
        flashNode.className = "flash bad";
        flashNode.textContent = `${P.failedToSave} ${errorText(failure)}`;
      }
    };
    if (action === "toggle-pause") {
      if (button.getAttribute("aria-disabled") === "true") {
        return;
      }
      button.setAttribute("aria-disabled", "true");
      save((config) => {
        const entry = findEntry(config, target);
        if (entry === undefined) {
          return;
        }
        if (target.enabled) {
          entry["enabled"] = false;
        } else {
          delete entry["enabled"];
        }
      })
        .then((saved) => {
          if (saved) {
            flash(target.enabled ? P.pausedDone(target.name) : P.resumedDone(target.name));
          }
        })
        .catch(report)
        .finally(() => {
          document.getElementById(button.id)?.removeAttribute("aria-disabled");
        });
    } else if (action === "edit") {
      openEdit(target);
    } else if (action === "remove" && removeDialog !== null) {
      const title = byId("dlg-remove-title");
      if (title !== null) {
        title.textContent = P.removeTitle(target.name);
      }
      void ask(removeDialog).then((confirmed) => {
        if (!confirmed) {
          return;
        }
        const position = rows().findIndex((row) => row.dataset["id"] === target.id);
        save((config) => {
          config["playlists"] = entries(config).filter((entry) => !sameEntry(entry, target));
        })
          .then((saved) => {
            if (saved) {
              focusRow("", "edit", position);
              flash(P.removed(target.name));
            }
          })
          .catch(report);
      });
    }
  });
}
