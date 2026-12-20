import { api, ApiFailure } from "./api.js";
import { h, replace } from "./dom.js";
import { loadState, store } from "./store.js";
import { T } from "./texts.js";

export function mountAuth(root) {
  const auth = store.state.auth;
  const setup = !auth.passwordSet;
  const error = h("p", { class: "error", role: "alert", id: "auth-error" });
  const code = setup ? h("input", { id: "auth-code", type: "text", autocomplete: "one-time-code", required: true, autocapitalize: "off", spellcheck: "false" }) : undefined;
  const password = h("input", { id: "auth-password", type: "password", autocomplete: setup ? "new-password" : "current-password", required: true });
  const repeat = setup ? h("input", { id: "auth-repeat", type: "password", autocomplete: "new-password", required: true }) : undefined;
  const submit = h("button", { type: "submit", class: "btn primary", text: setup ? T.auth.create : T.auth.login });
  let timer;

  function lock(seconds) {
    let left = seconds;
    clearInterval(timer);
    submit.disabled = true;
    const tick = () => {
      if (left <= 0) {
        clearInterval(timer);
        submit.disabled = false;
        error.textContent = "";
        return;
      }
      error.textContent = T.auth.tooMany(left);
      left -= 1;
    };
    tick();
    timer = setInterval(tick, 1000);
  }

  async function onSubmit(event) {
    event.preventDefault();
    error.textContent = "";
    if (setup && password.value !== repeat.value) {
      error.textContent = T.auth.mismatch;
      repeat.focus();
      return;
    }
    submit.disabled = true;
    try {
      if (setup) {
        await api.setup(code.value.trim(), password.value);
      } else {
        await api.signIn(password.value);
      }
      clearInterval(timer);
      password.value = "";
      await loadState();
    } catch (failure) {
      submit.disabled = false;
      if (failure instanceof ApiFailure && failure.code === "too-many-attempts") {
        lock(failure.retryAfterSec ?? 30);
      } else if (failure instanceof ApiFailure && failure.code === "wrong-password") {
        error.textContent = setup ? T.auth.wrongCode : T.auth.wrong;
        password.select();
      } else {
        error.textContent = failure.message;
      }
    }
  }

  const field = (id, label, input) => h("div", { class: "field" }, h("label", { for: id, text: label }), input);

  replace(
    root,
    h(
      "main",
      { class: "auth", id: "main" },
      h("img", { src: "/icon.svg", alt: "", width: 48, height: 48 }),
      h("h1", { text: setup ? T.auth.setupTitle : T.auth.loginTitle }),
      h("p", { text: setup ? T.auth.setupText : T.auth.loginText }),
      h(
        "form",
        { onsubmit: onSubmit, "aria-describedby": "auth-error" },
        code ? field("auth-code", T.auth.code, code) : undefined,
        field("auth-password", T.auth.password, password),
        repeat ? field("auth-repeat", T.auth.repeat, repeat) : undefined,
        error,
        submit,
      ),
    ),
  );
  (code ?? password).focus();
}
