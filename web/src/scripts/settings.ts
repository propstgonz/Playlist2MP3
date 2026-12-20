import type { ServerEvent } from "../../../src/web/api.js";
import { T } from "../texts.js";
import { setPath } from "../lib/config.js";
import { amountLimits, exampleFileName } from "../lib/format.js";
import { ApiFailure, byId, saveConfig } from "./api.js";

const S = T.settings;
const CLEARABLE = new Set(["musicDir", "timezone"]);

type Control = HTMLInputElement | HTMLSelectElement;

function controls(field: HTMLElement): Control[] {
  return [...field.querySelectorAll<Control>("input, select")];
}

function changed(control: Control): boolean {
  if (control instanceof HTMLSelectElement) {
    return [...control.options].some((option) => option.selected !== option.defaultSelected);
  }
  if (control.type === "checkbox" || control.type === "radio") {
    return control.checked !== control.defaultChecked;
  }
  return control.value !== control.defaultValue;
}

function valueOf(field: HTMLElement): unknown {
  const kind = field.dataset["kind"];
  const path = field.dataset["path"] ?? "";
  const first = field.querySelector<Control>("input, select");
  if (kind === "bool") {
    return first instanceof HTMLInputElement ? first.checked : false;
  }
  if (kind === "mode") {
    return field.querySelector<HTMLInputElement>("input:checked")?.value;
  }
  if (kind === "duration" || kind === "duration-off") {
    const on = field.querySelector<HTMLInputElement>('[data-role="on"]');
    if (on !== null && !on.checked) {
      return "off";
    }
    const amount = field.querySelector<HTMLInputElement>('[data-role="amount"]')?.value ?? "";
    const unit = field.querySelector<HTMLSelectElement>('[data-role="unit"]')?.value ?? "m";
    return `${amount}${unit}`;
  }
  const raw = first?.value ?? "";
  if (kind === "number") {
    return raw.trim() === "" ? raw : Number(raw);
  }
  const trimmed = raw.trim();
  return CLEARABLE.has(path) && trimmed === "" ? undefined : trimmed;
}

export function setupSettings(): ((event: ServerEvent) => void) | undefined {
  const form = byId<HTMLFormElement>("settings-form");
  const save = byId<HTMLButtonElement>("settings-save");
  const discard = byId<HTMLButtonElement>("settings-discard");
  const status = byId("settings-status");
  const summary = byId("settings-error");
  if (form === null || save === null || discard === null || status === null || summary === null) {
    return undefined;
  }
  const fields = [...form.querySelectorAll<HTMLElement>(".field[data-path]")];
  let saving = false;

  const dirty = (): HTMLElement[] => fields.filter((field) => controls(field).some(changed));

  const syncDisabled = (): void => {
    for (const field of fields) {
      const on = field.querySelector<HTMLInputElement>('[data-role="on"]');
      if (on !== null) {
        for (const control of field.querySelectorAll<Control>('[data-role="amount"], [data-role="unit"]')) {
          control.disabled = !on.checked;
        }
      }
      const amount = field.querySelector<HTMLInputElement>('[data-role="amount"]');
      const unit = field.querySelector<HTMLSelectElement>('[data-role="unit"]');
      const minMs = Number(field.dataset["minMs"]);
      const maxMs = Number(field.dataset["maxMs"]);
      if (amount !== null && unit !== null && field.dataset["minMs"] !== undefined && Number.isFinite(minMs) && Number.isFinite(maxMs)) {
        const range = amountLimits(minMs, maxMs, unit.value);
        amount.min = String(range.min);
        amount.max = String(range.max);
      }
      const example = field.querySelector<HTMLElement>("[data-example]");
      const input = field.querySelector<HTMLInputElement>('input[type="text"]');
      if (example !== null && input !== null) {
        example.textContent = S.example(exampleFileName(input.value));
      }
    }
  };

  const external = byId("external-change");
  let externalSeen = false;
  const showExternal = (): void => {
    if (external === null || !externalSeen) {
      return;
    }
    const text = external.querySelector("p");
    if (text !== null) {
      text.textContent = dirty().length > 0 ? S.externalChange : S.externalChangeClean;
    }
    external.hidden = false;
  };

  const refreshBar = (): void => {
    const count = dirty().length;
    save.disabled = saving || count === 0;
    discard.disabled = saving || count === 0;
    status.textContent = count > 0 ? S.unsaved : S.noChanges;
    for (const field of fields) {
      field.classList.toggle("changed", controls(field).some(changed));
    }
    showExternal();
  };

  const clearErrors = (): void => {
    summary.textContent = "";
    for (const field of fields) {
      const error = field.querySelector(".field-error");
      if (error !== null) {
        error.textContent = "";
      }
      for (const control of controls(field)) {
        control.removeAttribute("aria-invalid");
      }
    }
  };

  const showError = (failure: unknown): void => {
    const message = failure instanceof ApiFailure ? failure.message : T.errors.unknown;
    const path = failure instanceof ApiFailure ? failure.detail.path : undefined;
    const field = fields.find((item) => item.dataset["path"] === path);
    const error = field?.querySelector<HTMLElement>(".field-error");
    const control =
      error === null || error === undefined
        ? undefined
        : (field?.querySelector<Control>(`[aria-describedby~="${error.id}"]:not([disabled])`) ??
          field?.querySelector<Control>("input:checked, input:not([disabled]), select:not([disabled])"));
    if (error !== null && error !== undefined) {
      error.textContent = message;
      control?.setAttribute("aria-invalid", "true");
      control?.focus();
    } else {
      summary.textContent = `${S.errorSummary} ${message}`;
      summary.scrollIntoView({ block: "center" });
    }
  };

  form.addEventListener("input", () => {
    syncDisabled();
    refreshBar();
  });
  form.addEventListener("change", () => {
    syncDisabled();
    refreshBar();
  });
  form.addEventListener("reset", () => {
    setTimeout(() => {
      syncDisabled();
      clearErrors();
      refreshBar();
      fields[0]?.querySelector<Control>("input, select")?.focus();
    });
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const edits = dirty().map((field) => [field.dataset["path"] ?? "", valueOf(field)] as const);
    if (edits.length === 0 || saving) {
      return;
    }
    clearErrors();
    if (!form.reportValidity()) {
      return;
    }
    saving = true;
    save.textContent = T.saving;
    refreshBar();
    saveConfig((config) => {
      for (const [path, value] of edits) {
        setPath(config, path, value);
      }
    }, document.body.dataset["etag"])
      .then((outcome) => {
        if (outcome.saved) {
          const query = new URLSearchParams({ guardado: outcome.needsStart.length > 0 ? "inicio" : "1" });
          if (outcome.merged) {
            query.set("fusion", "1");
          }
          location.assign(`/ajustes?${query.toString()}`);
          return;
        }
        saving = false;
        save.textContent = S.save;
        refreshBar();
      })
      .catch((failure: unknown) => {
        saving = false;
        save.textContent = S.save;
        refreshBar();
        showError(failure);
      });
  });

  refreshBar();
  return (event) => {
    if (event.type === "config" && !saving && event.etag !== document.body.dataset["etag"]) {
      externalSeen = true;
      showExternal();
    }
  };
}
