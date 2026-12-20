import { api } from "./api.js";
import { mountAccount } from "./account.js";
import { mountActivity } from "./activity.js";
import { mountAuth } from "./auth.js";
import { modal, message } from "./dialog.js";
import { h, keepFocus, replace } from "./dom.js";
import { mountPlaylists } from "./playlists.js";
import { saveConfig } from "./save.js";
import { mountSettings } from "./settings.js";
import { mountStart } from "./start.js";
import { isReady, loadState, startEvents, stopEvents, store, subscribe } from "./store.js";
import { reason, T } from "./texts.js";

const ROUTES = { inicio: mountStart, actividad: mountActivity, playlists: mountPlaylists, cuenta: mountAccount, ajustes: mountSettings };
const ALIASES = { account: "cuenta", settings: "ajustes", activity: "actividad", start: "inicio" };
const root = document.getElementById("app");

let mode;
let main;
let banners;
let nav;
let current;
let currentName;
let ignoreHash = false;

function parseHash() {
  const [raw, query] = location.hash.replace(/^#\/?/, "").split("?");
  const name = ALIASES[raw] ?? raw;
  return { name, params: new URLSearchParams(query ?? "") };
}

function hasPlaylists() {
  const list = store.state?.config?.playlists;
  return Array.isArray(list) && list.length > 0;
}

function navLinks() {
  const items = [];
  if (!hasPlaylists()) {
    items.push(["inicio", T.nav.inicio]);
  }
  items.push(["actividad", T.nav.actividad], ["playlists", T.nav.playlists], ["cuenta", T.nav.cuenta], ["ajustes", T.nav.ajustes]);
  return items;
}

function renderNav() {
  replace(
    nav,
    navLinks().map(([name, label]) =>
      h("a", { href: `#/${name}`, "aria-current": name === currentName ? "page" : undefined, text: label }),
    ),
  );
}

function bannerList() {
  const state = store.state;
  const list = [];
  if (!store.online) {
    list.push({ kind: "error", text: T.banners.offline });
  }
  if (state.status.configError) {
    list.push({ kind: "error", text: T.banners.configError, detail: reason(state.status.configError) });
  }
  if (state.status.phase === "no-music-folder") {
    list.push({ kind: "warn", text: T.banners.noMusic });
  }
  if (state.status.dryRun) {
    list.push({ kind: "info", text: T.banners.dryRun, action: { label: T.banners.dryRunOff, key: "dry-run-off", run: turnOffDryRun } });
  }
  if (state.needsStart.length > 0) {
    list.push({ kind: "warn", text: T.banners.needsStart, detail: state.needsStart.map((key) => T.startSettings[key] ?? key).join(", ") });
  }
  return list;
}

async function turnOffDryRun() {
  try {
    await saveConfig((config) => {
      config.dryRun = false;
    });
  } catch (failure) {
    await message({ title: T.banners.dryRunOffFailed, text: failure.message });
  }
}

function renderBanners() {
  keepFocus(banners, () =>
    replace(
      banners,
      bannerList().map((item) =>
        h(
          "div",
          { class: `banner ${item.kind}` },
          h("p", {}, item.text, item.detail ? [" ", h("strong", { text: item.detail })] : undefined),
          item.action
            ? h("button", { type: "button", class: "btn small", "data-focus": item.action.key, onclick: item.action.run, text: item.action.label })
            : undefined,
        ),
      ),
    ),
  );
}

async function signOut() {
  try {
    await api.signOut();
  } finally {
    await loadState().catch(() => {});
  }
}

function buildShell() {
  nav = h("nav", { class: "nav", "aria-label": "Principal" });
  banners = h("div", { class: "banners", "aria-live": "polite" });
  main = h("main", { id: "main", tabindex: "-1" });
  const logout = store.state.auth.required
    ? h("button", { type: "button", class: "btn small", text: T.nav.signOut, onclick: signOut })
    : undefined;
  replace(
    root,
    h("a", { class: "skip", href: "#main", text: T.skip }),
    h("header", { class: "top" }, h("div", { class: "top-inner" }, h("span", { class: "brand" }, h("img", { src: "/icon.svg", alt: "", width: 28, height: 28 }), T.title), nav, logout)),
    banners,
    main,
  );
}

function route(focusMain) {
  const requested = parseHash();
  let name = ROUTES[requested.name] ? requested.name : hasPlaylists() ? "actividad" : "inicio";
  if (name === "inicio" && hasPlaylists()) {
    name = "actividad";
  }
  if (requested.name !== name || requested.params.size > 0) {
    ignoreHash = true;
    history.replaceState(null, "", `#/${name}`);
    ignoreHash = false;
  }
  current?.destroy?.();
  currentName = name;
  replace(main);
  current = ROUTES[name](main, requested.params);
  renderNav();
  document.title = `${T.nav[name]} - ${T.title}`;
  window.scrollTo(0, 0);
  if (focusMain) {
    main.focus({ preventScroll: true });
  }
}

async function onHashChange() {
  if (ignoreHash || mode !== "main") {
    return;
  }
  const target = location.hash;
  if (current?.dirty?.() && parseHash().name !== currentName) {
    ignoreHash = true;
    history.replaceState(null, "", `#/${currentName}`);
    ignoreHash = false;
    const leave = await modal({
      title: T.dialogs.leaveTitle,
      body: h("p", { text: T.dialogs.leaveText }),
      confirm: T.dialogs.leaveGo,
      cancel: T.dialogs.leaveStay,
      danger: true,
      focusCancel: true,
    });
    if (leave !== true) {
      return;
    }
    ignoreHash = true;
    history.replaceState(null, "", target);
    ignoreHash = false;
  }
  route(true);
}

function wantedMode() {
  const state = store.state;
  if (!state) {
    return "loading";
  }
  if (state.auth.required && !state.auth.signedIn) {
    return "auth";
  }
  return isReady() ? "main" : "loading";
}

function render(topic) {
  const wanted = wantedMode();
  if (wanted !== mode) {
    current?.destroy?.();
    current = undefined;
    mode = wanted;
    if (wanted === "auth") {
      stopEvents();
      mountAuth(root);
    } else if (wanted === "main") {
      buildShell();
      renderBanners();
      route(false);
      startEvents();
    }
    return;
  }
  if (mode !== "main") {
    return;
  }
  if (topic === "state" || topic === "config") {
    renderNav();
  }
  renderBanners();
  current?.update?.(topic);
}

window.addEventListener("hashchange", onHashChange);
window.addEventListener("beforeunload", (event) => {
  if (current?.dirty?.()) {
    event.preventDefault();
  }
});
subscribe(render);

function boot() {
  loadState().catch((failure) => {
    replace(
      root,
      h(
        "div",
        { class: "boot" },
        h("p", { role: "alert", text: T.loadFailed }),
        h("p", { text: failure.message }),
        h("p", { class: "meta", text: T.bootRetry }),
        h("button", { type: "button", class: "btn primary", text: T.retry, onclick: () => location.reload() }),
      ),
    );
    setTimeout(boot, 5000);
  });
}

boot();
