import { T } from "../texts.js";
import { ApiFailure, byId, call, flash, saveConfig } from "./api.js";
import { checkCovers, connect, formatTimes, refresh } from "./live.js";
import { setupPlaylists } from "./playlists.js";
import { setupSettings } from "./settings.js";
import { setupAccess } from "./access.js";

document.addEventListener(
  "error",
  (event) => {
    if (event.target instanceof HTMLImageElement && event.target.closest(".cover") !== null) {
      event.target.remove();
    }
  },
  true,
);

function failureText(failure: unknown): string {
  return failure instanceof ApiFailure ? failure.message : T.errors.unknown;
}

async function busy(button: HTMLButtonElement, work: () => Promise<void>): Promise<void> {
  if (button.getAttribute("aria-disabled") === "true") {
    return;
  }
  button.setAttribute("aria-disabled", "true");
  try {
    await work();
  } finally {
    button.removeAttribute("aria-disabled");
  }
}

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button[data-action]") : null;
  if (target === null) {
    return;
  }
  const action = target.dataset["action"];
  if (action === "sync") {
    const message = byId("sync-message");
    void busy(target, async () => {
      try {
        await call("POST", "/api/sync", {});
        if (message !== null) {
          message.className = "flash-inline ok-text";
          message.textContent = T.activity.syncRequested;
          setTimeout(() => {
            if (message.textContent === T.activity.syncRequested) {
              message.textContent = "";
            }
          }, 6000);
        }
      } catch (failure) {
        if (message !== null) {
          message.className = "flash-inline error-text";
          message.textContent = `${T.activity.syncFailed} ${failureText(failure)}`;
        }
      }
    });
  } else if (action === "dry-run-off") {
    void busy(target, async () => {
      try {
        const outcome = await saveConfig((config) => {
          config["dryRun"] = false;
        });
        if (outcome.saved) {
          refresh();
        }
      } catch (failure) {
        flash(`${T.banners.dryRunOffFailed} ${failureText(failure)}`, "bad");
      }
    });
  } else if (action === "sign-out") {
    void busy(target, async () => {
      try {
        await call("POST", "/api/auth/logout", {});
      } finally {
        location.assign("/acceso");
      }
    });
  } else if (action === "close-dialog") {
    target.closest("dialog")?.close();
  }
});

formatTimes(document);
checkCovers(document);
setInterval(() => formatTimes(document), 30_000);

const page = document.body.dataset["page"];
if (page === "acceso") {
  setupAccess();
} else {
  const onSettingsEvent = page === "ajustes" ? setupSettings() : undefined;
  if (page === "playlists") {
    setupPlaylists();
  }
  connect((event) => onSettingsEvent?.(event));
}
