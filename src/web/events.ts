import type { ServerResponse } from "node:http";
import type { SpotifyAccount } from "../account/types.js";
import type { ServiceControl } from "../status/control.js";
import type { ServerEvent } from "./api.js";
import { HttpError } from "./http.js";

const MAX_CLIENTS = 20;
const STATUS_INTERVAL_MS = 250;
const HEARTBEAT_MS = 25_000;

type EventType = ServerEvent["type"];

interface Client {
  readonly response: ServerResponse;
  readonly session: string | undefined;
  readonly pending: Set<EventType>;
  blocked: boolean;
  stalled: boolean;
}

export class EventStream {
  private readonly clients = new Set<Client>();
  private readonly unsubscribe: readonly (() => void)[];
  private readonly heartbeat: NodeJS.Timeout;
  private statusTimer: NodeJS.Timeout | undefined;
  private statusChanged = false;
  private etag = "";

  constructor(
    private readonly service: ServiceControl,
    private readonly account: SpotifyAccount,
    private readonly isActive: (session: string | undefined) => boolean,
  ) {
    this.unsubscribe = [
      service.onStatus(() => this.queueStatus()),
      account.onChange(() => this.publish("account")),
    ];
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  open(response: ServerResponse, session: string | undefined): void {
    if (this.clients.size >= MAX_CLIENTS) {
      throw new HttpError(429, "too-many-attempts", "Too many open pages. Close some and reload.", { retryAfterSec: 10 });
    }
    const client: Client = { response, session, pending: new Set(), blocked: false, stalled: false };
    this.clients.add(client);
    response.on("close", () => this.clients.delete(client));
    response.on("drain", () => {
      client.blocked = false;
      client.stalled = false;
      for (const type of [...client.pending]) {
        client.pending.delete(type);
        this.deliver(client, type, this.frame(type));
      }
    });
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", Connection: "close" });
    client.blocked = !response.write(this.frame("status") + this.frame("account"));
  }

  configSaved(etag: string): void {
    this.etag = etag;
    this.publish("config");
  }

  dropInactive(): void {
    for (const client of this.clients) {
      if (!this.isActive(client.session)) {
        this.drop(client);
      }
    }
  }

  close(): void {
    clearInterval(this.heartbeat);
    clearTimeout(this.statusTimer);
    for (const stop of this.unsubscribe) {
      stop();
    }
    for (const client of this.clients) {
      this.drop(client);
    }
  }

  private drop(client: Client): void {
    this.clients.delete(client);
    if (client.blocked) {
      client.response.destroy();
    } else {
      client.response.end();
    }
  }

  private queueStatus(): void {
    this.statusChanged = true;
    if (this.statusTimer === undefined) {
      this.flushStatus();
    }
  }

  private flushStatus(): void {
    this.statusTimer = undefined;
    if (!this.statusChanged) {
      return;
    }
    this.statusChanged = false;
    this.statusTimer = setTimeout(() => this.flushStatus(), STATUS_INTERVAL_MS);
    this.statusTimer.unref();
    this.publish("status");
  }

  private beat(): void {
    this.dropInactive();
    for (const client of this.clients) {
      if (client.stalled) {
        this.drop(client);
      } else if (client.blocked) {
        client.stalled = true;
      } else {
        client.blocked = !client.response.write(": keep-alive\n\n");
      }
    }
  }

  private publish(type: EventType): void {
    if (this.clients.size === 0) {
      return;
    }
    const frame = this.frame(type);
    for (const client of this.clients) {
      this.deliver(client, type, frame);
    }
  }

  private deliver(client: Client, type: EventType, frame: string): void {
    if (client.blocked) {
      client.pending.add(type);
    } else {
      client.blocked = !client.response.write(frame);
    }
  }

  private frame(type: EventType): string {
    return `data: ${JSON.stringify(this.event(type))}\n\n`;
  }

  private event(type: EventType): ServerEvent {
    switch (type) {
      case "status":
        return { type, status: this.service.status() };
      case "account":
        return { type, account: this.account.state() };
      case "config":
        return { type, etag: this.etag };
    }
  }
}
