import { api } from "./api.js";
import { modal } from "./dialog.js";
import { formatDate, formatDay, formatRelative, getPath, h, replace } from "./dom.js";
import { loadState, setAccount, store } from "./store.js";
import { reason, T } from "./texts.js";

const A = T.account;
const DAY = 86_400_000;

function goToSpotify(authorizeUrl) {
  const target = new URL(authorizeUrl);
  if (target.protocol !== "https:") {
    throw new Error(T.errors.unknown);
  }
  location.href = target.href;
}

function clientId() {
  return getPath(store.state.config, "spotify.clientId") ?? "";
}

async function copy(text, input, feedback) {
  try {
    await navigator.clipboard.writeText(text);
    feedback.textContent = T.copied;
  } catch {
    input.select();
    feedback.textContent = T.copyManual;
  }
}

function notes() {
  return h(
    "div",
    { class: "notes" },
    h("h3", { text: A.notes.title }),
    h("ul", {}, A.notes.items.map((text) => h("li", { text }))),
    h("p", { class: "legal", text: A.notes.terms }),
  );
}

async function openWizard() {
  const redirect = h("input", { id: "wz-redirect", type: "text", readonly: true, value: store.state.redirectUri, "aria-label": A.wizard.redirectLabel });
  const copied = h("span", { class: "meta", role: "status" });
  const input = h("input", { id: "wz-client", type: "text", value: clientId(), autocomplete: "off", spellcheck: "false", maxlength: "64", "aria-describedby": "wz-client-help" });
  await modal({
    title: A.wizard.title,
    confirm: A.wizard.submit,
    wide: true,
    body: h(
      "div",
      { class: "stack" },
      h("p", { text: A.needsApp }),
      notes(),
      h(
        "ol",
        { class: "wizard" },
        h("li", {}, A.wizard.step1, " ", h("a", { href: "https://developer.spotify.com/dashboard", target: "_blank", rel: "noopener noreferrer", text: A.wizard.step1Link })),
        h("li", { text: A.wizard.step2 }),
        h(
          "li",
          {},
          A.wizard.step3,
          h("div", { class: "copy-row" }, redirect, h("button", { type: "button", class: "btn small", text: T.copy, onclick: () => copy(store.state.redirectUri, redirect, copied) })),
          copied,
        ),
        h("li", { text: A.wizard.step4 }),
        h("li", { text: A.wizard.step5 }),
        h("li", {}, A.wizard.step6, h("div", { class: "field" }, h("label", { for: "wz-client", text: A.wizard.clientIdLabel }), input, h("p", { class: "help", id: "wz-client-help", text: A.wizard.clientIdHelp }))),
      ),
    ),
    run: async () => {
      const data = await api.login(input.value.trim());
      goToSpotify(data.authorizeUrl);
    },
  });
}

async function signIn(button, errorBox) {
  if (clientId() === "") {
    await openWizard();
    return;
  }
  button.disabled = true;
  const label = button.textContent;
  button.textContent = A.signingIn;
  errorBox.textContent = "";
  try {
    const data = await api.login();
    goToSpotify(data.authorizeUrl);
  } catch (failure) {
    errorBox.textContent = failure.message;
    button.disabled = false;
    button.textContent = label;
  }
}

async function confirmSignOut() {
  await modal({
    title: A.signOutTitle,
    body: h("p", { text: A.signOutText }),
    confirm: A.signOutConfirm,
    danger: true,
    focusCancel: true,
    run: async () => {
      await api.logout();
      await loadState();
    },
  });
}

export function mountAccount(root, params) {
  const region = h("div", { class: "stack" });
  const pasteInput = h("input", { id: "paste-url", type: "text", autocomplete: "off", spellcheck: "false", "aria-describedby": "paste-result" });
  const pasteResult = h("p", { id: "paste-result", role: "alert" });
  const pasteButton = h("button", { type: "button", class: "btn", text: A.paste.submit });
  const paste = h(
    "details",
    { class: "card" },
    h("summary", { text: A.paste.title }),
    h("p", { text: A.paste.text }),
    h("div", { class: "field" }, h("label", { for: "paste-url", text: A.paste.label }), pasteInput),
    pasteResult,
    h("div", { class: "actions start" }, pasteButton),
  );
  pasteButton.addEventListener("click", async () => {
    pasteResult.className = "error";
    pasteResult.textContent = "";
    pasteButton.disabled = true;
    pasteButton.textContent = A.paste.sending;
    try {
      setAccount(await api.pastedCallback(pasteInput.value.trim()));
      pasteInput.value = "";
      pasteResult.className = "ok-text";
      pasteResult.textContent = A.paste.done;
    } catch (failure) {
      pasteResult.textContent = failure.message;
    }
    pasteButton.disabled = false;
    pasteButton.textContent = A.paste.submit;
  });

  function render() {
    const account = store.state.account;
    const kids = [];
    if (params.has("error")) {
      kids.push(h("p", { class: "banner error", role: "alert", text: A.loginErrors[params.get("error")] ?? A.loginErrors.failed }));
    }
    const error = h("p", { class: "error", role: "alert" });
    if (account.status === "none") {
      const button = h("button", { type: "button", class: "btn primary big", "data-focus": "signin", text: A.signIn });
      button.addEventListener("click", () => signIn(button, error));
      kids.push(
        h("section", { class: "card" }, h("h2", { text: A.notConnected }), h("p", { text: A.intro }), notes(), h("div", { class: "actions start" }, button), error),
      );
      if (clientId() !== "") {
        kids.push(h("p", {}, h("button", { type: "button", class: "link", text: A.changeId, onclick: openWizard })));
      }
    } else if (account.status === "expired") {
      const button = h("button", { type: "button", class: "btn primary big", "data-focus": "signin", text: A.signIn });
      button.addEventListener("click", () => signIn(button, error));
      kids.push(h("section", { class: "card" }, h("h2", { text: A.expiredTitle(account.name) }), h("p", { text: A.expiredText }), h("div", { class: "actions start" }, button), error));
    } else {
      const days = Math.ceil((account.expiresAt - Date.now()) / DAY);
      const soon = days <= 14;
      const blocked = account.blockedUntil !== undefined && account.blockedUntil > Date.now();
      const renew = h("button", { type: "button", class: "btn primary", "data-focus": "renew", text: A.renew });
      renew.addEventListener("click", () => signIn(renew, error));
      kids.push(
        h(
          "section",
          { class: "card" },
          h("h2", { text: A.connectedAs(account.name) }),
          h("dl", { class: "facts" }, h("dt", { text: A.authorizedLabel }), h("dd", { text: formatDate(account.authorizedAt) }), h("dt", { text: A.expiresLabel }), h("dd", { text: `${formatDay(account.expiresAt)} (${A.expiresIn(days).toLowerCase()})` })),
          soon ? h("p", { class: "banner warn", role: "status", text: A.expiresSoon }) : undefined,
          account.problem ? h("div", { class: "banner error" }, h("strong", { text: A.problem }), h("p", { text: reason(account.problem) })) : undefined,
          blocked ? h("p", { class: "banner warn", text: A.blocked(`${formatRelative(account.blockedUntil)} (${formatDate(account.blockedUntil)})`) }) : undefined,
          h("div", { class: "actions start" }, soon ? renew : undefined, h("button", { type: "button", class: "btn", "data-focus": "signout", text: A.signOut, onclick: confirmSignOut })),
          error,
        ),
      );
    }
    replace(region, kids);
    paste.hidden = account.status === "connected";
  }

  root.append(h("h1", { text: A.title }), region, paste);
  render();

  return {
    update(topic) {
      if (topic === "account" || topic === "state" || topic === "config") {
        const active = document.activeElement;
        const key = active instanceof HTMLElement && region.contains(active) ? active.dataset.focus : undefined;
        render();
        if (key) {
          region.querySelector(`[data-focus="${key}"]`)?.focus({ preventScroll: true });
        }
      }
    },
  };
}
