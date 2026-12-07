import type { PublishedApp, DeployEndpoint, AppVersion } from "./deploy-store.ts";

export type { DeployEndpoint };

export class PreviewUnavailableError extends Error {}
export class PreviewStartupError extends Error {}

export type ObserveAppIngress = (
  status?: number,
  headers?: Record<string, string | string[] | number | undefined>,
) => boolean;

export interface DeployProfile {
  managedScaleToZero: boolean;
  previews?: true;
  dataDir?: string;
  maxAppBytes?: number;
}

interface DeployLiveEdit {
  files: Array<{ path: string; data: Uint8Array; mode?: "100644" | "100755" }>;
  deletedPaths: string[];
  restart: boolean;
}

export interface DeployProvider {
  readonly profile: DeployProfile;
  readonly gitCheckout?: true;
  apply(d: PublishedApp, version: AppVersion): Promise<DeployEndpoint>;
  reconcile?(d: PublishedApp, version: AppVersion, gitBundle: Uint8Array): Promise<DeployEndpoint>;
  liveEdit?(d: PublishedApp, version: AppVersion, edit: DeployLiveEdit): Promise<boolean>;
  destroy(d: PublishedApp): Promise<void>;
  setAlwaysOn?(d: PublishedApp, alwaysOn: boolean): Promise<void>;
  resolveEndpoint?(d: PublishedApp, version: AppVersion, refresh?: boolean): Promise<DeployEndpoint | null>;
  observeIngress?(endpoint: DeployEndpoint, ...response: Parameters<ObserveAppIngress>): boolean;
  rotationDue?(d: PublishedApp): Promise<boolean>;
  park?(d: PublishedApp): Promise<void>;
  logs?(d: PublishedApp, opts: { tailLines: number }): Promise<string | null>;
}
