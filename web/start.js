import { h } from "./dom.js";
import { store } from "./store.js";
import { T } from "./texts.js";

export function mountStart(root) {
  const body = h("div", { class: "steps" });
  root.append(h("h1", { text: T.steps.title }), h("p", { class: "lead", text: T.steps.intro }), body);

  function step(number, title, done, text, link, optional) {
    return h(
      "li",
      { class: done ? "step done" : "step" },
      h("span", { class: "step-number", "aria-hidden": "true", text: number }),
      h(
        "div",
        { class: "step-body" },
        h("h2", {}, title, " ", h("span", { class: done ? "tag ok" : "tag", text: done ? T.steps.done : optional ? T.steps.optional : T.steps.pending })),
        h("p", { text }),
        link && !done ? h("a", { class: "btn primary", href: link[0], text: link[1] }) : undefined,
      ),
    );
  }

  function render() {
    const state = store.state;
    const folderDone = state.status.phase !== "no-music-folder";
    const hasPlaylists = Array.isArray(state.config.playlists) && state.config.playlists.length > 0;
    const connected = state.account.status === "connected";
    body.replaceChildren(
      h(
        "ol",
        { class: "step-list" },
        step("1", T.steps.folderTitle, folderDone, folderDone ? T.steps.folderDone : T.steps.folderPending),
        step("2", T.steps.playlistsTitle, hasPlaylists, T.steps.playlistsText, ["#/playlists", T.steps.playlistsButton]),
        step("3", T.steps.accountTitle, connected, connected ? T.steps.accountDone : T.steps.accountText, ["#/cuenta", T.steps.accountButton], true),
      ),
    );
  }

  render();
  return { update: (topic) => topic !== "connection" && render() };
}
