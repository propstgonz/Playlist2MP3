import type { ServerEvent } from "../../../src/web/api.js";
import { formatTime, type TimeStyle } from "../lib/format.js";

const last = new WeakMap<HTMLElement, string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;
let again = false;

export function formatTimes(root: ParentNode): void {
  for (const node of root.querySelectorAll<HTMLTimeElement>("time[data-t]")) {
    const ms = Number(node.dataset["t"]);
    const style = (node.dataset["style"] ?? "rel") as TimeStyle;
    if (Number.isFinite(ms)) {
      node.textContent = formatTime(ms, style);
      node.title = formatTime(ms, "abs");
    }
  }
}

export function checkCovers(root: ParentNode): void {
  for (const image of root.querySelectorAll<HTMLImageElement>(".cover img")) {
    if (image.complete && image.naturalWidth === 0) {
      image.remove();
    }
  }
}

async function swap(region: HTMLElement): Promise<void> {
  const url = region.dataset["live"];
  if (url === undefined) {
    return;
  }
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", headers: { accept: "text/html" } });
  if (response.status === 401) {
    location.reload();
    return;
  }
  if (!response.ok) {
    return;
  }
  const html = await response.text();
  if (last.get(region) === html) {
    return;
  }
  last.set(region, html);
  const doc = new DOMParser().parseFromString(html, "text/html");
  const active = document.activeElement;
  const focusId = active instanceof HTMLElement && region.contains(active) ? active.id : "";
  const open = new Set([...region.querySelectorAll<HTMLDetailsElement>("details[open]")].map((item) => item.id));
  const y = window.scrollY;
  region.replaceChildren(...doc.body.childNodes);
  for (const item of region.querySelectorAll<HTMLDetailsElement>("details[id]")) {
    item.open = open.has(item.id);
  }
  formatTimes(region);
  checkCovers(region);
  if (focusId !== "") {
    document.getElementById(focusId)?.focus({ preventScroll: true });
  }
  window.scrollTo({ top: y });
}

async function refreshNow(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    await Promise.all([...document.querySelectorAll<HTMLElement>("[data-live]")].map((region) => swap(region).catch(() => undefined)));
  } finally {
    running = false;
    if (again) {
      again = false;
      refresh();
    }
  }
}

export async function refreshAndWait(): Promise<void> {
  clearTimeout(timer);
  await Promise.all([...document.querySelectorAll<HTMLElement>("[data-live]")].map((region) => swap(region).catch(() => undefined)));
}

export function refresh(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void refreshNow(), 250);
}

function setOffline(offline: boolean): void {
  const node = document.getElementById("conn");
  if (node !== null) {
    node.hidden = !offline;
  }
  document.body.classList.toggle("offline", offline);
}

export function connect(onEvent: (event: ServerEvent) => void): void {
  let delay = 1000;
  let opened = false;
  const open = (): void => {
    const source = new EventSource("/api/events");
    source.addEventListener("open", () => {
      delay = 1000;
      setOffline(false);
      if (opened) {
        refresh();
      }
      opened = true;
    });
    source.addEventListener("message", (message: MessageEvent<string>) => {
      try {
        const event = JSON.parse(message.data) as ServerEvent;
        onEvent(event);
      } catch (error) {
        console.warn("Evento no válido", error);
      }
      refresh();
    });
    source.addEventListener("error", () => {
      source.close();
      setOffline(true);
      refresh();
      setTimeout(open, delay);
      delay = Math.min(delay * 2, 30_000);
    });
  };
  open();
}
