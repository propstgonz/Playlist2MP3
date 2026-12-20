import { h } from "./dom.js";
import { T } from "./texts.js";

export function modal({ title, body, confirm, cancel = T.cancel, danger = false, focusCancel = false, hideCancel = false, run, wide = false }) {
  return new Promise((resolve) => {
    let result;
    let busy = false;
    const error = h("p", { class: "error", role: "alert" });
    const confirmButton = h("button", { type: "button", class: danger ? "btn danger" : "btn primary", text: confirm });
    const cancelButton = h("button", { type: "button", class: "btn", text: cancel, autofocus: focusCancel });
    const titleId = `dialog-${Math.random().toString(36).slice(2)}`;
    const dialog = h(
      "dialog",
      { class: wide ? "modal wide" : "modal", "aria-labelledby": titleId },
      h("h2", { id: titleId, text: title }),
      h("div", { class: "modal-body" }, typeof body === "function" ? body({ confirmButton }) : body),
      error,
      h("div", { class: "actions" }, hideCancel ? undefined : cancelButton, confirmButton),
    );
    const setBusy = (value) => {
      busy = value;
      confirmButton.disabled = value;
      cancelButton.disabled = value;
    };
    cancelButton.addEventListener("click", () => dialog.close());
    confirmButton.addEventListener("click", async () => {
      if (busy) {
        return;
      }
      error.textContent = "";
      if (!run) {
        result = true;
        dialog.close();
        return;
      }
      setBusy(true);
      try {
        result = (await run()) ?? true;
        dialog.close();
      } catch (failure) {
        error.textContent = failure instanceof Error ? failure.message : T.errors.unknown;
        setBusy(false);
      }
    });
    dialog.addEventListener("cancel", (event) => {
      if (busy) {
        event.preventDefault();
      }
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

export function message({ title, text, close = T.close }) {
  return modal({ title, body: h("p", { text }), confirm: close, hideCancel: true });
}
