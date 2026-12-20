import { api, ApiFailure } from "./api.js";
import { modal } from "./dialog.js";
import { h } from "./dom.js";
import { applySaved, loadState, store } from "./store.js";
import { T } from "./texts.js";

function removalsBody(removals) {
  return h(
    "div",
    {},
    ...removals.map((entry) =>
      h(
        "section",
        { class: "removal" },
        h("h3", { text: `${entry.playlist} (${T.dialogs.removalsFiles(entry.files.length)})` }),
        entry.unknown ? h("p", { class: "warn-text", text: T.dialogs.removalsUnknown }) : h("p", { text: T.dialogs.removalsText }),
        h("ul", { class: "file-list", tabindex: "0", "aria-label": entry.playlist }, ...entry.files.map((file) => h("li", { text: file }))),
      ),
    ),
  );
}

async function confirmRemovals(removals) {
  const result = await modal({
    title: T.dialogs.removalsTitle,
    body: removalsBody(removals),
    confirm: T.dialogs.removalsConfirm,
    danger: true,
    focusCancel: true,
    wide: true,
  });
  return result === true;
}

async function resolveConflict() {
  const result = await modal({
    title: T.dialogs.conflictTitle,
    body: h("p", { text: T.dialogs.conflictText }),
    confirm: T.dialogs.conflictRetry,
    cancel: T.dialogs.conflictDiscard,
  });
  return result === true;
}

export async function saveConfig(mutate) {
  let confirmed = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const base = structuredClone(store.state.config);
    const config = mutate(base) ?? base;
    try {
      const response = await api.save(config, store.state.etag, confirmed);
      applySaved(config, response.etag, response.needsStart);
      return { saved: true };
    } catch (failure) {
      if (!(failure instanceof ApiFailure)) {
        throw failure;
      }
      if (failure.code === "confirm-removals") {
        if (!(await confirmRemovals(failure.removals ?? []))) {
          return { saved: false };
        }
        confirmed = true;
      } else if (failure.code === "conflict") {
        if (!(await resolveConflict())) {
          await loadState();
          return { saved: false, discarded: true };
        }
        await loadState();
        confirmed = false;
      } else {
        throw failure;
      }
    }
  }
  return { saved: false };
}
