const PROPERTY_KEYS = new Set(["value", "checked", "disabled", "selected", "indeterminate", "hidden", "open"]);

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) {
      continue;
    }
    if (key === "class") {
      el.className = value;
    } else if (key === "text") {
      el.textContent = value;
    } else if (key.startsWith("on")) {
      el.addEventListener(key.slice(2), value);
    } else if (PROPERTY_KEYS.has(key)) {
      el[key] = value;
    } else {
      el.setAttribute(key, value === true ? "" : String(value));
    }
  }
  append(el, kids);
  return el;
}

function append(el, kids) {
  for (const kid of kids.flat(Infinity)) {
    if (kid === undefined || kid === null || kid === false) {
      continue;
    }
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
}

export function replace(el, ...kids) {
  const fragment = document.createDocumentFragment();
  append(fragment, kids);
  el.replaceChildren(fragment);
}

export function keepFocus(container, render) {
  const active = document.activeElement;
  const key = active instanceof HTMLElement && container.contains(active) ? active.dataset.focus : undefined;
  render();
  if (key !== undefined) {
    for (const candidate of container.querySelectorAll("[data-focus]")) {
      if (candidate.dataset.focus === key) {
        candidate.focus({ preventScroll: true });
        break;
      }
    }
  }
}

export function spotifyLink(url) {
  return typeof url === "string" && /^https:\/\/open\.spotify\.com\/[A-Za-z0-9/_?=&.%-]*$/.test(url) ? url : undefined;
}

export function imageUrl(url) {
  if (typeof url !== "string") {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    const ok = parsed.protocol === "https:" && /(^|\.)(scdn\.co|spotifycdn\.com)$/.test(parsed.hostname);
    return ok ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function cover(url, name) {
  const safe = imageUrl(url);
  if (safe) {
    return h("img", { class: "cover", src: safe, alt: "", width: 56, height: 56, loading: "lazy", referrerpolicy: "no-referrer" });
  }
  return h("span", { class: "cover cover-empty", "aria-hidden": "true", text: (name ?? "?").trim().charAt(0).toUpperCase() || "?" });
}

const dateFormat = new Intl.DateTimeFormat("es", { dateStyle: "medium", timeStyle: "short" });
const dayFormat = new Intl.DateTimeFormat("es", { dateStyle: "long" });
const timeFormat = new Intl.DateTimeFormat("es", { timeStyle: "medium" });
const relative = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

export function formatDate(ms) {
  return dateFormat.format(new Date(ms));
}

export function formatDay(ms) {
  return dayFormat.format(new Date(ms));
}

export function formatClock(ms) {
  return timeFormat.format(new Date(ms));
}

export function formatRelative(ms, now = Date.now()) {
  const seconds = Math.round((ms - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) {
    return relative.format(seconds, "second");
  }
  if (abs < 2700) {
    return relative.format(Math.round(seconds / 60), "minute");
  }
  if (abs < 79200) {
    return relative.format(Math.round(seconds / 3600), "hour");
  }
  return relative.format(Math.round(seconds / 86400), "day");
}

export function plural(count, one, many) {
  return `${count} ${count === 1 ? one : many}`;
}

export function getPath(object, path) {
  let current = object;
  for (const part of path.split(".")) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

export function setPath(object, path, value) {
  const parts = path.split(".");
  let current = object;
  for (const part of parts.slice(0, -1)) {
    if (typeof current[part] !== "object" || current[part] === null) {
      current[part] = {};
    }
    current = current[part];
  }
  current[parts.at(-1)] = value;
}

export function deletePath(object, path) {
  const parts = path.split(".");
  let current = object;
  for (const part of parts.slice(0, -1)) {
    if (typeof current[part] !== "object" || current[part] === null) {
      return;
    }
    current = current[part];
  }
  delete current[parts.at(-1)];
}

export function playlistIdOf(url) {
  return /playlist[/:]([a-zA-Z0-9]{22})/.exec(url ?? "")?.[1];
}
