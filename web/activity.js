import { api } from "./api.js";
import { formatClock, formatDate, h, keepFocus, plural, replace } from "./dom.js";
import { store } from "./store.js";
import { reason, T } from "./texts.js";

const A = T.activity;

function sentence(status) {
  switch (status.phase) {
    case "starting":
      return A.phase.starting;
    case "watching":
      return A.phase.watching;
    case "waiting-for-playlists":
      return A.phase.waiting;
    case "no-music-folder":
      return A.phase.noMusic;
    case "stopping":
      return A.phase.stopping;
    default:
      return status.active.length > 0 ? A.phase.downloading(status.active.length) : A.phase.syncingIdle;
  }
}

export function mountActivity(root) {
  const summary = h("p", { class: "summary", role: "status", "aria-live": "polite" });
  const waitingLink = h("a", { href: "#/playlists", text: A.waitingLink });
  const times = h("dl", { class: "facts" });
  const syncMessage = h("p", { class: "meta", role: "status" });
  const syncButton = h("button", { type: "button", class: "btn primary", text: A.sync });
  const held = h("div", { class: "banners-inline" });
  const active = h("ul", { class: "plain-list" });
  const playlists = h("ul", { class: "playlist-list" });
  const recent = h("ol", { class: "events" });
  let requesting = false;
  const openFailures = new Set();

  syncButton.addEventListener("click", async () => {
    if (requesting) {
      return;
    }
    requesting = true;
    syncButton.setAttribute("aria-disabled", "true");
    syncMessage.className = "meta";
    syncMessage.textContent = "";
    try {
      await api.sync();
      syncMessage.textContent = A.syncRequested;
    } catch (failure) {
      syncMessage.className = "error";
      syncMessage.textContent = `${A.syncFailed} ${failure.message}`;
    }
    requesting = false;
    syncButton.removeAttribute("aria-disabled");
  });

  function renderPlaylist(item) {
    const done = Math.max(0, (item.total ?? 0) - item.pending);
    return h(
      "li",
      { class: "status-row" },
      h(
        "div",
        { class: "row-main" },
        h("h3", {}, item.name, " ", item.syncing ? h("span", { class: "tag ok", text: T.playlists.syncing }) : item.pending === 0 && !item.error ? h("span", { class: "tag", text: A.upToDate }) : undefined),
        item.pending > 0 && item.total
          ? h("div", { class: "progress-row" }, h("progress", { max: item.total, value: done, "aria-label": item.name }), h("span", { class: "meta", text: A.pendingOf(item.pending, item.total) }))
          : undefined,
        item.error ? h("p", { class: "error", text: reason(item.error) }) : undefined,
        item.failures.length > 0
          ? h(
              "details",
              { open: openFailures.has(item.playlistId), ontoggle: (event) => (event.target.open ? openFailures.add(item.playlistId) : openFailures.delete(item.playlistId)) },
              h("summary", { "data-focus": `fail-${item.playlistId}`, text: `${A.failedTitle} (${item.failures.length})` }),
              h(
                "ul",
                { class: "failures" },
                item.failures.map((failure) =>
                  h(
                    "li",
                    {},
                    h("strong", { text: failure.label }),
                    h("span", { class: "meta", text: ` ${A.stageLabel}: ${A.stages[failure.stage] ?? failure.stage}` }),
                    h("p", { class: "reason" }, h("span", { class: "meta", text: `${A.reasonLabel}: ` }), h("span", { text: reason(failure.reason), title: failure.reason })),
                  ),
                ),
              ),
            )
          : undefined,
      ),
    );
  }

  function render() {
    const status = store.state.status;
    summary.textContent = sentence(status);
    waitingLink.hidden = status.phase !== "waiting-for-playlists";
    replace(
      times,
      h("dt", { text: A.lastFull }),
      h("dd", { text: status.lastFullCheckAt ? formatDate(status.lastFullCheckAt) : A.never }),
      h("dt", { text: A.nextFull }),
      h("dd", { text: status.nextFullCheckAt ? formatDate(status.nextFullCheckAt) : A.never }),
    );
    const heldNames = status.playlists.filter((item) => item.removalsHeld).map((item) => item.name);
    replace(held, heldNames.length > 0 ? h("p", { class: "banner warn", text: T.banners.held(heldNames.join(", ")) }) : undefined);
    replace(
      active,
      status.active.length === 0
        ? h("li", { class: "meta", text: A.nothingDownloading })
        : status.active.map((item) => h("li", {}, h("strong", { text: item.label }), h("span", { class: "meta", text: ` ${item.playlist}` }))),
    );
    keepFocus(playlists, () =>
      replace(playlists, status.playlists.length === 0 ? h("li", { class: "meta", text: A.noPlaylists }) : status.playlists.map(renderPlaylist)),
    );
    replace(
      recent,
      status.recent.length === 0
        ? h("li", { class: "meta", text: A.noRecent })
        : [...status.recent]
            .sort((first, second) => second.at - first.at)
            .slice(0, 40)
            .map((event) =>
              h(
                "li",
                {},
                h("span", { class: "meta", text: formatClock(event.at) }),
                " ",
                h("span", { class: event.kind === "failed" || event.kind === "error" ? "tag bad" : "tag", text: A.kinds[event.kind] ?? event.kind }),
                " ",
                h("strong", { text: event.playlist }),
                h("p", { class: "event-text", text: event.kind === "error" ? reason(event.text) : event.text }),
              ),
            ),
    );
  }

  root.append(
    h("h1", { text: A.title }),
    h("section", { class: "card" }, h("h2", { text: A.now }), summary, waitingLink, times, h("div", { class: "actions start" }, syncButton), syncMessage),
    held,
    h("section", { class: "card" }, h("h2", { text: A.downloadingNow }), active),
    h("section", { class: "card" }, h("h2", { text: A.playlistsTitle }), playlists),
    h("section", { class: "card" }, h("h2", { text: A.recentTitle }), recent),
  );
  render();

  return {
    update(topic) {
      if (topic === "status" || topic === "state" || topic === "config") {
        render();
      }
    },
  };
}
