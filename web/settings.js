import { ApiFailure } from "./api.js";
import { deletePath, getPath, h, replace, setPath } from "./dom.js";
import { saveConfig } from "./save.js";
import { store } from "./store.js";
import { T } from "./texts.js";

const S = T.settings;
const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const START_PATHS = new Set(["musicDir", "web.enabled", "web.port", "web.lan"]);

const GROUPS = [
  ["folder", ["musicDir", "watchInterval", "spotify.watchInterval", "syncInterval", "timezone"]],
  ["downloads", ["concurrency", "audio.quality", "defaults.fileName", "defaults.mode"]],
  ["matching", ["matching.strict", "matching.durationToleranceSec", "matching.youtubeFallback"]],
  ["random", ["random.enabled", "random.name", "random.maxTracks", "random.mode"]],
  ["web", ["web.enabled", "web.port", "web.lan"]],
  ["advanced", ["logLevel", "dryRun", "spotify.clientId"]],
];

const KINDS = {
  musicDir: "text",
  watchInterval: "duration-off",
  "spotify.watchInterval": "duration",
  syncInterval: "duration",
  timezone: "timezone",
  concurrency: "number",
  "audio.quality": "select",
  "defaults.fileName": "text",
  "defaults.mode": "mode",
  "matching.strict": "bool",
  "matching.durationToleranceSec": "number",
  "matching.youtubeFallback": "bool",
  "random.enabled": "bool",
  "random.name": "text",
  "random.maxTracks": "number",
  "random.mode": "mode",
  "web.enabled": "bool",
  "web.port": "number",
  "web.lan": "bool",
  logLevel: "select",
  dryRun: "bool",
  "spotify.clientId": "text",
};

const CLEARABLE = new Set(["musicDir", "timezone"]);

function splitDuration(text) {
  const match = /^(\d+(?:\.\d+)?)\s*([smhd])$/i.exec(String(text).trim());
  if (!match) {
    return { amount: "", unit: "m" };
  }
  const ms = Number(match[1]) * UNIT_MS[match[2].toLowerCase()];
  for (const unit of ["d", "h", "m", "s"]) {
    if (ms % UNIT_MS[unit] === 0) {
      return { amount: String(ms / UNIT_MS[unit]), unit };
    }
  }
  return { amount: String(Math.round(ms / 1000)), unit: "s" };
}

function humanDuration(text) {
  const { amount, unit } = splitDuration(text);
  return amount === "" ? String(text) : `${amount} ${amount === "1" ? S.unitsOne[unit] : S.units[unit]}`;
}

function browserZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function allZones() {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [];
  }
}

export function mountSettings(root) {
  const form = h("form", { class: "settings", id: "settings-form", novalidate: true });
  const status = h("p", { class: "save-status", role: "status" });
  const summaryError = h("p", { class: "error", role: "alert" });
  const notice = h("div", { class: "banner warn", hidden: true });
  const saveButton = h("button", { type: "submit", form: "settings-form", class: "btn primary", text: S.save });
  const discardButton = h("button", { type: "button", class: "btn", text: S.discard });
  const controls = new Map();
  let values = {};
  let initial = {};
  let loadedEtag;
  let saving = false;

  function defaultOf(path) {
    const inherited = path === "random.mode" ? getPath(store.state.config, "defaults.mode") : undefined;
    return inherited ?? getPath(store.state.defaults, path);
  }

  function readDisplay(path) {
    const kind = KINDS[path];
    const raw = getPath(store.state.config, path) ?? defaultOf(path);
    if (kind === "bool") {
      return Boolean(raw);
    }
    return raw === undefined || raw === null ? "" : String(raw);
  }

  function changedPaths() {
    return Object.keys(KINDS).filter((path) => values[path] !== initial[path]);
  }

  function dirty() {
    return changedPaths().length > 0;
  }

  function refreshBar() {
    const count = changedPaths().length;
    saveButton.disabled = saving || count === 0;
    discardButton.disabled = saving || count === 0;
    status.textContent = count > 0 ? S.unsaved : status.dataset.keep ?? "";
  }

  function setValue(path, value) {
    values[path] = value;
    status.dataset.keep = "";
    refreshBar();
  }

  function fieldShell(path, control, extras) {
    const text = S.fields[path];
    const id = `f-${path.replace(/\./g, "-")}`;
    const kind = KINDS[path];
    const defaultValue = defaultOf(path);
    const limit = store.state.options?.limits?.[path];
    const parts = [];
    if (defaultValue !== undefined && defaultValue !== "") {
      parts.push(`${S.default}: ${kind === "bool" ? (defaultValue ? S.on : S.off) : kind.startsWith("duration") ? humanDuration(defaultValue)   : kind === "mode" ? T.modes[defaultValue] ?? defaultValue : path === "audio.quality" ? S.options["audio.quality"][defaultValue] ?? defaultValue : defaultValue}`);
    } else if (kind !== "bool" && kind !== "duration" && kind !== "duration-off") {
      parts.push(`${S.default}: ${S.defaultNone}`);
    }
    if (limit && typeof limit.min === "number") {
      parts.push(S.between(limit.min, limit.max));
    } else if (limit) {
      parts.push(S.between(humanDuration(limit.min), humanDuration(limit.max)));
    }
    const error = h("p", { class: "error", id: `${id}-err`, role: "alert" });
    const help = h("p", { class: "help", id: `${id}-help`, text: text.help });
    const hint = parts.length > 0 ? h("p", { class: "hint", text: parts.join(". ") }) : undefined;
    const start = START_PATHS.has(path) ? h("p", { class: "tag warn", text: S.needsStart }) : undefined;
    controls.set(path, { error, id });
    return { id, error, help, hint, start, control, extras };
  }

  function standardField(path, makeControl) {
    const text = S.fields[path];
    const id = `f-${path.replace(/\./g, "-")}`;
    const { error, help, hint, start } = fieldShell(path, undefined);
    const control = makeControl(id, `${id}-help ${id}-err`);
    controls.get(path).input = control.focusTarget;
    return h("div", { class: "field", "data-path": path }, h("label", { for: id, text: text.label }), control.node, help, hint, start, error);
  }

  function textField(path, type) {
    return standardField(path, (id, describedby) => {
      const input = h("input", {
        id,
        type,
        value: values[path],
        autocomplete: "off",
        spellcheck: "false",
        placeholder: S.fields[path].placeholder,
        "aria-describedby": describedby,
        oninput: () => setValue(path, input.value),
      });
      return { node: input, focusTarget: input };
    });
  }

  function numberField(path) {
    const limit = store.state.options?.limits?.[path];
    const unit = S.fields[path].unit;
    return standardField(path, (id, describedby) => {
      const input = h("input", {
        id,
        type: "number",
        inputmode: "numeric",
        step: "1",
        min: limit?.min,
        max: limit?.max,
        value: values[path],
        "aria-describedby": describedby,
        oninput: () => setValue(path, input.value),
      });
      return { node: unit ? h("div", { class: "inline" }, input, h("span", { text: unit })) : input, focusTarget: input };
    });
  }

  function selectField(path, options, labelOf) {
    return standardField(path, (id, describedby) => {
      const select = h(
        "select",
        { id, "aria-describedby": describedby, onchange: () => setValue(path, select.value) },
        options.map((option) => h("option", { value: option, selected: option === values[path], text: labelOf(option) })),
      );
      return { node: select, focusTarget: select };
    });
  }

  function timezoneField(path) {
    const own = browserZone();
    const zones = allZones();
    if (values[path] !== "" && !zones.includes(values[path])) {
      zones.unshift(values[path]);
    }
    return standardField(path, (id, describedby) => {
      const select = h(
        "select",
        { id, "aria-describedby": describedby, onchange: () => setValue(path, select.value) },
        h("option", { value: "", selected: values[path] === "", text: S.tzDefault }),
        own ? h("option", { value: own, selected: values[path] === own, text: S.tzSuggested(own) }) : undefined,
        h("optgroup", { label: S.tzOthers }, zones.map((zone) => h("option", { value: zone, selected: zone === values[path], text: zone }))),
      );
      return { node: select, focusTarget: select };
    });
  }

  function durationField(path, withOff) {
    const defaults = getPath(store.state.defaults, path);
    return standardField(path, (id, describedby) => {
      const parts = splitDuration(values[path] === "off" ? defaults : values[path]);
      const amount = h("input", { id, type: "number", min: "1", step: "1", inputmode: "numeric", value: parts.amount, "aria-describedby": describedby });
      const unit = h(
        "select",
        { "aria-label": S.fields[path].label },
        Object.keys(UNIT_MS).map((key) => h("option", { value: key, selected: key === parts.unit, text: S.units[key] })),
      );
      const toggle = withOff
        ? h("input", { type: "checkbox", role: "switch", id: `${id}-on`, checked: values[path] !== "off" })
        : undefined;
      const sync = () => {
        const off = toggle !== undefined && !toggle.checked;
        amount.disabled = off;
        unit.disabled = off;
        setValue(path, off ? "off" : `${amount.value}${unit.value}`);
      };
      amount.addEventListener("input", sync);
      unit.addEventListener("change", sync);
      toggle?.addEventListener("change", () => {
        if (toggle.checked && amount.value === "") {
          const fallback = splitDuration(defaults);
          amount.value = fallback.amount;
          unit.value = fallback.unit;
        }
        sync();
      });
      amount.disabled = toggle !== undefined && !toggle.checked;
      unit.disabled = amount.disabled;
      const row = h("div", { class: "inline" }, amount, unit);
      const node = toggle
        ? h("div", {}, h("label", { class: "switch-row", for: `${id}-on` }, toggle, h("span", { text: S.watchOffLabel })), row)
        : row;
      return { node, focusTarget: amount };
    });
  }

  function boolField(path) {
    const text = S.fields[path];
    const id = `f-${path.replace(/\./g, "-")}`;
    const { error, help, hint, start } = fieldShell(path, undefined);
    const input = h("input", {
      id,
      type: "checkbox",
      role: "switch",
      checked: values[path],
      "aria-describedby": `${id}-help ${id}-err`,
      onchange: () => setValue(path, input.checked),
    });
    controls.get(path).input = input;
    return h(
      "div",
      { class: "field", "data-path": path },
      h("label", { class: "switch-row", for: id }, input, h("span", { text: text.label })),
      help,
      hint,
      start,
      error,
    );
  }

  function buildField(path) {
    const kind = KINDS[path];
    const options = store.state.options ?? {};
    if (kind === "bool") {
      return boolField(path);
    }
    if (kind === "number") {
      return numberField(path);
    }
    if (kind === "duration" || kind === "duration-off") {
      return durationField(path, kind === "duration-off");
    }
    if (kind === "timezone") {
      return timezoneField(path);
    }
    if (kind === "mode") {
      return selectField(path, options.modes ?? ["mirror", "incremental"], (mode) => T.modes[mode] ?? mode);
    }
    if (path === "audio.quality") {
      return selectField(path, options.audioQualities ?? ["best"], (quality) => S.options["audio.quality"][quality] ?? quality);
    }
    if (path === "logLevel") {
      return selectField(path, options.logLevels ?? ["info"], (level) => S.options.logLevel[level] ?? level);
    }
    return textField(path, "text");
  }

  function load() {
    loadedEtag = store.state.etag;
    values = {};
    for (const path of Object.keys(KINDS)) {
      values[path] = readDisplay(path);
    }
    initial = { ...values };
    controls.clear();
    summaryError.textContent = "";
    notice.hidden = true;
    replace(
      form,
      GROUPS.map(([group, paths]) => h("section", { class: "card" }, h("h2", { text: S.groups[group] }), paths.map(buildField))),
    );
    refreshBar();
  }

  function showError(failure) {
    summaryError.textContent = "";
    for (const { error, input } of controls.values()) {
      error.textContent = "";
      input?.removeAttribute("aria-invalid");
    }
    const target = failure instanceof ApiFailure ? controls.get(failure.path) : undefined;
    if (target?.input) {
      target.error.textContent = `${S.serverError} ${failure.message}`;
      target.input.setAttribute("aria-invalid", "true");
      target.input.focus({ preventScroll: true });
      target.error.scrollIntoView({ block: "center" });
    } else {
      summaryError.textContent = `${S.errorSummary} ${failure.message}`;
      summaryError.scrollIntoView({ block: "nearest" });
    }
  }

  function toJson(path, value) {
    const kind = KINDS[path];
    if (kind === "number") {
      const number = Number(value);
      return value.trim() !== "" && Number.isFinite(number) ? number : value;
    }
    return value;
  }

  async function onSubmit(event) {
    event.preventDefault();
    const paths = changedPaths();
    if (paths.length === 0 || saving) {
      return;
    }
    const edits = paths.map((path) => [path, values[path]]);
    saving = true;
    saveButton.textContent = T.saving;
    refreshBar();
    try {
      const result = await saveConfig((config) => {
        for (const [path, value] of edits) {
          if (CLEARABLE.has(path) && value === "") {
            deletePath(config, path);
          } else {
            setPath(config, path, toJson(path, value));
          }
        }
        return config;
      });
      saving = false;
      saveButton.textContent = S.save;
      if (result.saved) {
        load();
        status.dataset.keep = store.state.needsStart.length > 0 ? S.savedStart : S.saved;
        refreshBar();
      } else if (result.discarded) {
        load();
      } else {
        refreshBar();
      }
    } catch (failure) {
      saving = false;
      saveButton.textContent = S.save;
      refreshBar();
      showError(failure);
    }
  }

  form.addEventListener("submit", onSubmit);
  discardButton.addEventListener("click", () => {
    load();
    status.textContent = "";
  });
  const reloadButton = h("button", { type: "button", class: "btn small", text: S.reload, onclick: () => load() });
  replace(notice, h("p", { text: S.externalChange }), reloadButton);

  root.append(
    h("h1", { text: S.title }),
    h("p", { class: "lead", text: S.intro }),
    notice,
    form,
    h("div", { class: "savebar" }, h("div", { class: "savebar-inner" }, status, summaryError, h("div", { class: "actions" }, discardButton, saveButton))),
  );
  load();

  return {
    dirty,
    update(topic) {
      if ((topic === "state" || topic === "config") && store.state.etag !== loadedEtag && !saving) {
        if (!dirty() && !form.contains(document.activeElement)) {
          load();
        } else {
          notice.hidden = false;
        }
      }
    },
  };
}
