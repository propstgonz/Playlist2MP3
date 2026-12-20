import { api, ApiFailure } from "./api.js";
import { message, modal } from "./dialog.js";
import { cover, formatRelative, getPath, h, keepFocus, playlistIdOf, replace, spotifyLink } from "./dom.js";
import { saveConfig } from "./save.js";
import { store } from "./store.js";
import { reason, T } from "./texts.js";

const P = T.playlists;
function entriesOf(config) {
  return Array.isArray(config.playlists) ? config.playlists : [];
}

const CACHE_KEY = "p2m-playlist-info";

function readCache() {
  try {
    return JSON.parse(sessionStorage.getItem(CACHE_KEY) ?? "{}");
  } catch {
    return {};
  }
}

function writeCache(cache) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    return;
  }
}

function defaultMode() {
  return getPath(store.state.config, "defaults.mode") ?? getPath(store.state.defaults, "defaults.mode") ?? "mirror";
}

function modeOptions() {
  return store.state.options?.modes ?? ["mirror", "incremental"];
}

function modeLabel(mode) {
  return mode === "incremental" ? P.modeIncremental : P.modeMirror;
}

function modeRadios(group, initial) {
  let value = initial;
  const node = h(
    "fieldset",
    { class: "radios" },
    h("legend", { text: P.modeLabel }),
    modeOptions().map((mode) =>
      h(
        "label",
        { class: "radio" },
        h("input", { type: "radio", name: group, value: mode, checked: mode === initial, onchange: () => (value = mode) }),
        h("span", { text: T.modes[mode] ?? mode }),
      ),
    ),
  );
  return { node, value: () => value };
}

function uniqueName(name, taken) {
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) {
    candidate = `${name} (${n})`;
  }
  return candidate;
}

function entryOf(config, id, name) {
  return entriesOf(config).find((entry) => playlistIdOf(entry.url) === id && entry.name === name);
}

function canonicalUrl(id) {
  return `https://open.spotify.com/playlist/${id}`;
}

function newEntry(name, id, mode) {
  return mode === defaultMode() ? { name, url: canonicalUrl(id) } : { name, url: canonicalUrl(id), mode };
}

function addEntries(entries) {
  return (config) => {
    config.playlists = [...entriesOf(config), ...entries];
    return config;
  };
}

export function mountPlaylists(root) {
  const cache = readCache();
  let destroyed = false;
  const list = h("ul", { class: "playlist-list" });
  const empty = h("p", { class: "empty", text: P.empty });
  const listNotice = h("p", { class: "error", role: "alert" });

  const link = h("input", { id: "pl-link", type: "url", inputmode: "url", autocomplete: "off", spellcheck: "false", placeholder: P.linkPlaceholder, "aria-describedby": "pl-link-help pl-result" });
  const result = h("div", { id: "pl-result", class: "inspect-result", "aria-live": "polite" });
  const pickButton = h("button", { type: "button", class: "btn", text: P.chooseFromAccount, onclick: () => pickFromAccount() });
  let inspectToken = 0;
  let timer;

  function statusOf(entry) {
    const id = playlistIdOf(entry.url);
    return store.state.status.playlists.find((item) => item.playlistId === id || item.name === entry.name);
  }

  function row(entry) {
    const id = playlistIdOf(entry.url);
    const status = statusOf(entry);
    const info = cache[id] ?? {};
    const paused = entry.enabled === false;
    const mode = entry.mode ?? defaultMode();
    const key = `${id}-${entry.name}`;
    const meta = [];
    meta.push(status?.total === undefined ? P.songsUnknown : P.songs(status.total));
    if (status?.unavailable) {
      meta.push(P.unavailable(status.unavailable));
    }
    meta.push(modeLabel(mode));
    meta.push(status?.checkedAt ? P.checked(formatRelative(status.checkedAt)) : P.neverChecked);
    const href = spotifyLink(canonicalUrl(id));
    return h(
      "li",
      { class: paused ? "playlist-row paused" : "playlist-row" },
      cover(info.coverUrl, entry.name),
      h(
        "div",
        { class: "row-main" },
        h(
          "h3",
          {},
          entry.name,
          " ",
          paused ? h("span", { class: "tag", text: P.paused }) : undefined,
          !paused && status?.syncing ? h("span", { class: "tag ok", text: P.syncing }) : undefined,
          info.isPrivate === true ? h("span", { class: "tag", text: P.private }) : info.isPrivate === false ? h("span", { class: "tag", text: P.public }) : undefined,
          status?.origin ? h("span", { class: "tag", text: status.origin === "account" ? P.readAccount : P.readAnonymous }) : undefined,
        ),
        h("p", { class: "meta", text: meta.join(" · ") }),
        status && status.pending > 0 && !paused ? h("p", { class: "meta", text: P.pending(status.pending) }) : undefined,
        status?.error ? h("p", { class: "error", text: reason(status.error) }) : undefined,
      ),
      h(
        "div",
        { class: "row-actions" },
        h("button", { type: "button", class: "btn small", "data-focus": `${key}-pause`, "aria-label": `${paused ? P.resume : P.pause}: ${entry.name}`, text: paused ? P.resume : P.pause, onclick: () => togglePause(entry) }),
        h("button", { type: "button", class: "btn small", "data-focus": `${key}-edit`, "aria-label": `${P.edit}: ${entry.name}`, text: P.edit, onclick: () => editEntry(entry) }),
        h("button", { type: "button", class: "btn small", "data-focus": `${key}-remove`, "aria-label": `${P.remove}: ${entry.name}`, text: P.remove, onclick: () => removeEntry(entry) }),
        href ? h("a", { class: "btn small", href, target: "_blank", rel: "noopener noreferrer", "aria-label": `${P.open}: ${entry.name}`, text: P.open }) : undefined,
      ),
    );
  }

  function renderList() {
    const entries = entriesOf(store.state.config);
    keepFocus(list, () => replace(list, entries.map(row)));
    empty.hidden = entries.length > 0;
    pickButton.hidden = store.state.account.status !== "connected";
  }

  let loadingInfo = false;
  async function loadInfo() {
    if (loadingInfo) {
      return;
    }
    loadingInfo = true;
    for (const entry of entriesOf(store.state.config)) {
      const id = playlistIdOf(entry.url);
      if (destroyed || id === undefined || cache[id] !== undefined) {
        continue;
      }
      try {
        const data = await api.inspect(canonicalUrl(id));
        cache[id] = { coverUrl: data.coverUrl, isPrivate: data.isPrivate };
      } catch {
        cache[id] = {};
      }
      writeCache(cache);
      if (!destroyed) {
        renderList();
      }
    }
    loadingInfo = false;
  }

  async function togglePause(entry) {
    const id = playlistIdOf(entry.url);
    try {
      await saveConfig((config) => {
        const target = entryOf(config, id, entry.name);
        if (target) {
          if (target.enabled === false) {
            delete target.enabled;
          } else {
            target.enabled = false;
          }
        }
        return config;
      });
    } catch (failure) {
      await message({ title: P.failedToSave, text: failure.message });
    }
  }

  async function removeEntry(entry) {
    const id = playlistIdOf(entry.url);
    await modal({
      title: P.removeTitle(entry.name),
      body: h("p", { text: P.removeText }),
      confirm: P.removeConfirm,
      danger: true,
      focusCancel: true,
      run: async () => {
        const outcome = await saveConfig((config) => {
          config.playlists = entriesOf(config).filter((item) => !(playlistIdOf(item.url) === id && item.name === entry.name));
          return config;
        });
        if (!outcome.saved) {
          throw new Error("");
        }
      },
    });
  }

  async function editEntry(entry) {
    const id = playlistIdOf(entry.url);
    const name = h("input", { id: "edit-name", type: "text", value: entry.name, autocomplete: "off", required: true });
    const radios = modeRadios("edit-mode", entry.mode ?? defaultMode());
    const warning = h("p", { class: "banner warn", hidden: true, text: P.renameWarning });
    await modal({
      title: P.editTitle,
      confirm: P.editSave,
      body: ({ confirmButton }) => {
        name.addEventListener("input", () => {
          const renamed = name.value.trim() !== entry.name;
          warning.hidden = !renamed;
          confirmButton.textContent = renamed ? P.editSaveRename : P.editSave;
        });
        return h("div", { class: "stack" }, h("div", { class: "field" }, h("label", { for: "edit-name", text: P.folderLabel }), name, h("p", { class: "help", text: P.folderHelp })), warning, radios.node);
      },
      run: async () => {
        const nextName = name.value.trim();
        const nextMode = radios.value();
        const outcome = await saveConfig((config) => {
          const target = entryOf(config, id, entry.name);
          if (target) {
            target.name = nextName;
            if (nextMode === defaultMode() && target.mode === undefined) {
              return config;
            }
            target.mode = nextMode;
          }
          return config;
        });
        if (!outcome.saved) {
          throw new Error("");
        }
      },
    });
  }

  function takenNames() {
    return new Set(entriesOf(store.state.config).map((entry) => entry.name.toLowerCase()));
  }

  async function pickFromAccount() {
    const existing = new Map(entriesOf(store.state.config).map((entry) => [playlistIdOf(entry.url), entry]));
    const chosen = new Map();
    const radios = modeRadios("pick-mode", defaultMode());
    const search = h("input", { id: "pick-search", type: "search", autocomplete: "off", "aria-label": P.pickSearch, placeholder: P.pickSearch });
    const items = h("ul", { class: "pick-list", "aria-live": "polite" }, h("li", { text: P.pickLoading }));
    let all = [];
    let control;

    function refreshCount() {
      control.confirmButton.textContent = P.pickAdd(chosen.size);
      control.confirmButton.disabled = chosen.size === 0;
    }

    function renderItems() {
      const needle = search.value.trim().toLowerCase();
      const shown = all.filter((item) => item.name.toLowerCase().includes(needle));
      replace(
        items,
        shown.length === 0
          ? h("li", { text: P.pickEmpty })
          : shown.map((item) => {
              const added = existing.has(item.playlistId);
              const box = h("input", {
                type: "checkbox",
                checked: added || chosen.has(item.playlistId),
                disabled: added,
                onchange: () => {
                  if (box.checked) {
                    chosen.set(item.playlistId, item);
                  } else {
                    chosen.delete(item.playlistId);
                  }
                  refreshCount();
                },
              });
              return h(
                "li",
                {},
                h(
                  "label",
                  { class: "pick-item" },
                  box,
                  cover(item.coverUrl, item.name),
                  h(
                    "span",
                    { class: "pick-text" },
                    h("strong", { text: item.name }),
                    h("span", { class: "meta", text: [P.songs(item.total), P.pickOwner(item.owner), item.isPublic === false ? P.pickPrivate : undefined, item.collaborative ? P.pickCollab : undefined, added ? P.pickAlready : undefined].filter(Boolean).join(" · ") }),
                  ),
                ),
              );
            }),
      );
    }

    search.addEventListener("input", renderItems);
    await modal({
      title: P.pickTitle,
      confirm: P.pickAdd(0),
      wide: true,
      body: (ctl) => {
        control = ctl;
        ctl.confirmButton.disabled = true;
        api
          .accountPlaylists()
          .then((data) => {
            all = data.playlists;
            renderItems();
          })
          .catch((failure) => replace(items, h("li", { class: "error", role: "alert", text: failure.message })));
        return h("div", { class: "stack" }, h("div", { class: "field" }, h("label", { for: "pick-search", class: "visually-hidden", text: P.pickSearch }), search), radios.node, items);
      },
      run: async () => {
        const taken = takenNames();
        const entries = [];
        for (const item of chosen.values()) {
          const name = uniqueName(item.name, taken);
          taken.add(name.toLowerCase());
          entries.push(newEntry(name, item.playlistId, radios.value()));
        }
        const outcome = await saveConfig(addEntries(entries));
        if (!outcome.saved) {
          throw new Error("");
        }
      },
    });
  }

  let inspected;
  const folder = h("input", { id: "pl-folder", type: "text", autocomplete: "off" });
  let folderEdited = false;
  folder.addEventListener("input", () => (folderEdited = true));
  const addError = h("p", { class: "error", role: "alert" });
  const addButton = h("button", { type: "button", class: "btn primary", text: P.add, disabled: true });
  let addRadios = modeRadios("add-mode", defaultMode());
  const optionsBox = h("div", { class: "stack", hidden: true });

  function showResult(...kids) {
    replace(result, kids);
  }

  async function inspect() {
    const text = link.value.trim();
    const token = ++inspectToken;
    inspected = undefined;
    addButton.disabled = true;
    addError.textContent = "";
    optionsBox.hidden = true;
    if (text === "") {
      showResult();
      return;
    }
    showResult(h("p", { class: "meta", text: P.checking }));
    try {
      const data = await api.inspect(text);
      if (token !== inspectToken) {
        return;
      }
      const duplicate = entriesOf(store.state.config).some((entry) => playlistIdOf(entry.url) === data.playlistId);
      inspected = data;
      showResult(
        h(
          "div",
          { class: "inspect-card" },
          cover(data.coverUrl, data.name),
          h(
            "div",
            {},
            h("strong", { text: data.name }),
            h("p", { class: "meta", text: [P.songs(data.total), data.unavailable > 0 ? P.unavailable(data.unavailable) : undefined, data.isPrivate ? P.private : P.public].filter(Boolean).join(" · ") }),
            duplicate ? h("p", { class: "error", text: P.already }) : undefined,
          ),
        ),
      );
      if (!duplicate) {
        if (!folderEdited || folder.value.trim() === "") {
          folder.value = uniqueName(data.name, takenNames());
          folderEdited = false;
        }
        optionsBox.hidden = false;
        addButton.disabled = false;
      }
    } catch (failure) {
      if (token !== inspectToken) {
        return;
      }
      const needsAccount = failure instanceof ApiFailure && (failure.code === "account-needed" || failure.code === "not-accessible");
      showResult(
        h(
          "p",
          { class: "error" },
          failure.code === "account-needed" ? P.accountNeeded : failure.code === "not-accessible" ? P.notAccessible : failure.message,
          needsAccount && failure.code === "account-needed" ? [" ", h("a", { href: "#/cuenta", text: P.accountNeededLink })] : undefined,
        ),
      );
    }
  }

  link.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(inspect, 600);
  });
  link.addEventListener("paste", () => {
    clearTimeout(timer);
    timer = setTimeout(inspect, 50);
  });
  link.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      clearTimeout(timer);
      inspect();
    }
  });

  addButton.addEventListener("click", async () => {
    if (!inspected) {
      return;
    }
    const data = inspected;
    const name = folder.value.trim();
    addButton.disabled = true;
    addButton.textContent = P.adding;
    addError.textContent = "";
    try {
      const outcome = await saveConfig(addEntries([newEntry(name, data.playlistId, addRadios.value())]));
      if (outcome.saved) {
        link.value = "";
        folder.value = "";
        folderEdited = false;
        inspected = undefined;
        optionsBox.hidden = true;
        showResult(h("p", { class: "ok-text", text: store.state.status.phase === "syncing" ? P.addedLater(name) : P.added(name) }));
        link.focus();
      } else {
        addButton.disabled = false;
      }
    } catch (failure) {
      addButton.disabled = false;
      addError.textContent = `${P.failedToSave} ${failure.message}`;
    }
    addButton.textContent = P.add;
  });

  replace(
    optionsBox,
    h("div", { class: "field" }, h("label", { for: "pl-folder", text: P.folderLabel }), folder, h("p", { class: "help", text: P.folderHelp })),
    addRadios.node,
    addError,
    h("div", { class: "actions" }, addButton),
  );

  root.append(
    h("h1", { text: P.title }),
    h(
      "section",
      { class: "card" },
      h("h2", { text: P.addTitle }),
      h("div", { class: "field" }, h("label", { for: "pl-link", text: P.linkLabel }), link, h("p", { class: "help", id: "pl-link-help", text: P.linkHelp })),
      result,
      optionsBox,
      h("div", { class: "actions start" }, pickButton),
    ),
    h("section", { class: "card" }, empty, listNotice, list),
  );
  renderList();
  loadInfo();

  return {
    update(topic) {
      if (topic !== "connection") {
        renderList();
        loadInfo();
      }
    },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
    },
  };
}
