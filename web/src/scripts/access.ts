import { T } from "../texts.js";
import { ApiFailure, byId, call } from "./api.js";

export function setupAccess(): void {
  const form = byId<HTMLFormElement>("auth-form");
  const error = byId("auth-error");
  const submit = byId<HTMLButtonElement>("auth-submit");
  if (form === null || error === null || submit === null) {
    return;
  }
  const setup = form.dataset["mode"] === "setup";
  const value = (id: string): string => byId<HTMLInputElement>(id)?.value ?? "";
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    error.textContent = "";
    if (!form.reportValidity()) {
      return;
    }
    if (setup && value("auth-password") !== value("auth-repeat")) {
      error.textContent = T.auth.mismatch;
      byId("auth-repeat")?.focus();
      return;
    }
    const label = submit.textContent;
    submit.disabled = true;
    submit.textContent = T.auth.working;
    const request = setup
      ? call("POST", "/api/auth/setup", { code: value("auth-code").trim(), password: value("auth-password") })
      : call("POST", "/api/auth/login", { password: value("auth-password") });
    request
      .then(() => location.assign("/"))
      .catch((failure: unknown) => {
        submit.disabled = false;
        submit.textContent = label;
        if (!(failure instanceof ApiFailure)) {
          error.textContent = T.errors.unknown;
        } else if (failure.code === "wrong-password") {
          error.textContent = setup ? T.auth.wrongCode : T.auth.wrong;
        } else if (failure.code === "too-many-attempts") {
          error.textContent = T.auth.tooMany(failure.detail.retryAfterSec ?? 60);
        } else {
          error.textContent = failure.message;
        }
        byId(setup ? "auth-code" : "auth-password")?.focus();
      });
  });
}
