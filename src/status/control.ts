import type { AppConfig } from "../types/index.js";
import type { RemovalPreview } from "../web/api.js";
import type { ServiceStatus } from "./types.js";

export interface ServiceControl {
  status(): ServiceStatus;
  onStatus(listener: (status: ServiceStatus) => void): () => void;
  applyConfig(): Promise<void>;
  syncNow(): void;
  previewRemovals(next: AppConfig, signal?: AbortSignal): Promise<readonly RemovalPreview[]>;
}
