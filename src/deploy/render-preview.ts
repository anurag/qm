import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SandboxImageNotFoundError } from "@renderinc/sdk";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { RenderPreviewClient } from "../sandbox/render-client.ts";
import { RENDER_SANDBOX_TTL_SEC } from "../sandbox/render-limits.ts";
import { makeTar } from "../sandbox/tar.ts";
import { sleep } from "../util/async.ts";
import { execFailure } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { PreviewStartupError, PreviewUnavailableError, type DeployProvider } from "./deploy-provider.ts";
import type { DeployEndpoint, PublishedApp } from "./deploy-store.ts";
import type { RenderDeployArtifacts } from "./render-deploy-artifacts.ts";
import { probeRenderApp, renderAppEndpoint, type StoredRenderDeploy } from "./render-deploy-provider.ts";
import {
  APP_LOG_PATH,
  REPORT_LOG_BYTES,
  appEnv,
  appLogs,
  appReporter,
  recentAppChecks,
} from "./shared-deploy-provider.ts";

const PORT = 80;
const ROOT = "/opt/qm-preview";
const MANIFEST = `${ROOT}/app.json`;
const START_TIMEOUT_MS = 90_000;
const runner = new URL("../../deploy/render-runner/", import.meta.url);
const recent = recentAppChecks();

export const observeRenderPreviewIngress: NonNullable<DeployProvider["observeIngress"]> = (
  { host },
  status,
  headers,
) => {
  const appResponded = headers?.["x-qm-render-app-response"] === "1";
  if (headers) delete headers["x-qm-render-app-response"];
  if (appResponded || (status !== undefined && status !== 502 && status !== 503 && status !== 504)) return false;
  recent.delete(host);
  return true;
};

function readinessNonce(token: string): string {
  return createHmac("sha256", token).update("qm-preview-readiness").digest("base64url");
}

export function withRenderPreviews(
  published: DeployProvider,
  {
    client,
    store,
    advisoryLock,
    artifacts,
  }: {
    client: RenderPreviewClient;
    store: DurableMap<StoredRenderDeploy>;
    advisoryLock: AdvisoryLock;
    artifacts: RenderDeployArtifacts;
  },
): DeployProvider {
  const name = (app: PublishedApp) => `qm-preview-${app.id}`;
  const lock = <T>(app: PublishedApp, fn: () => Promise<T>) => advisoryLock.withLock(`render-preview:${app.id}`, fn);
  const previewChecks = new Map<string, Promise<DeployEndpoint | null>>();
  const save = (record: StoredRenderDeploy) => store.put(record.deploymentId, record);
  let imageImport: Promise<string> | undefined;

  function runnerImage(): Promise<string> {
    return (imageImport ??= readFile(new URL("Dockerfile", runner), "utf8")
      .then((dockerfile) => {
        const prefix = "ARG APP_RUNTIME_IMAGE=";
        const image = dockerfile
          .split("\n")
          .find((line) => line.startsWith(prefix))
          ?.slice(prefix.length);
        if (!image?.includes("@sha256:")) throw new Error("Render app runner needs a pinned OCI image");
        return client.previewImage(image, "qm-render-app-runtime");
      })
      .catch((error: unknown) => {
        imageImport = undefined;
        throw error;
      }));
  }

  async function readinessFailure(address: DeployEndpoint, token: string): Promise<Error | null> {
    try {
      const { status, ready } = await probeRenderApp(address, readinessNonce(token));
      return ready
        ? null
        : new Error(
            status === 204
              ? "Render preview readiness nonce did not match"
              : `Render preview readiness returned HTTP ${status}`,
          );
    } catch (error) {
      return new Error("Render preview readiness request failed", { cause: error });
    }
  }

  async function waitReady(address: DeployEndpoint, token: string): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    let failure: Error | null = null;
    while (Date.now() < deadline) {
      failure = await readinessFailure(address, token);
      if (!failure) return;
      await sleep(250);
    }
    throw new Error(`Render preview at ${address.host} did not become ready`, { cause: failure });
  }

  function addressOf(url: string, token: string): DeployEndpoint {
    const address = new URL(url);
    if (
      address.protocol !== "https:" ||
      address.port ||
      address.username ||
      address.password ||
      address.pathname !== "/" ||
      address.search ||
      address.hash
    )
      throw new Error("Render returned an invalid preview ingress URL");
    return renderAppEndpoint(address.hostname, token);
  }

  const applyPreview: DeployProvider["apply"] = (app, version) =>
    lock(app, async () => {
      const old = await store.get(app.id);
      const token = old?.token ?? randomBytes(32).toString("base64url");
      const row: StoredRenderDeploy = { deploymentId: app.id, token, appRegion: "oregon", suspended: false };
      const [image, prepare, start, sqlite, artifact] = await Promise.all([
        runnerImage(),
        readFile(new URL("prepare.sh", runner)),
        readFile(new URL("start.mjs", runner)),
        readFile(new URL("sqlite.mjs", runner)),
        artifacts.prepare(app, version),
      ]);
      const archive = await makeTar([
        { path: "prepare.sh", data: prepare },
        { path: "start.mjs", data: start },
        { path: "sqlite.mjs", data: sqlite },
        {
          path: "app.json",
          mode: 0o600,
          data: Buffer.from(
            JSON.stringify({
              ...artifact,
              runtimeEnv: appEnv(version.env),
              readinessNonce: readinessNonce(token),
              gatewayToken: token,
            }),
          ),
        },
      ]);
      if (old?.sandboxId) await client.terminate(old.sandboxId);
      else for (const untracked of await client.listLive(name(app))) await client.terminate(untracked.id);
      await save(row);
      const create = (image: string) =>
        client.create({
          name: name(app),
          image,
          lifetimeSec: RENDER_SANDBOX_TTL_SEC,
          plan: "1c-2g",
          idleTimeoutSeconds: 900,
          exposePort: PORT,
          onCreated: (sandboxId) => save({ ...row, sandboxId }),
        });
      const sandbox = await create(image).catch(async (error: unknown) => {
        if (!(error instanceof SandboxImageNotFoundError)) throw error;
        imageImport = undefined;
        return create(await runnerImage());
      });
      const address = await client
        .publicUrl(sandbox.id, PORT)
        .then((url) => addressOf(url, token))
        .catch(async (error: unknown) => {
          await client.terminate(sandbox.id).catch((cleanup: unknown) => {
            throw new AggregateError([error, cleanup], "Render preview ingress and cleanup failed");
          });
          throw error;
        });
      try {
        await client.writeBundle(sandbox.id, ROOT, archive);
        const expression = `import(${JSON.stringify(`${ROOT}/start.mjs`)}).then(({runRenderApp}) => runRenderApp(${JSON.stringify(
          {
            preview: true,
            manifestPath: MANIFEST,
            appDir: `${ROOT}/app`,
            gatewayPort: PORT,
          },
        )})).then(code => { process.exitCode = code; })`;
        const command = [
          "set -e",
          `mkdir -p ${ROOT}/app`,
          `chmod 0711 ${ROOT} ${ROOT}/app`,
          `echo 1024 > /proc/sys/net/ipv4/ip_unprivileged_port_start`,
          `chmod 0600 ${MANIFEST}`,
          "umask 077",
          `sh ${ROOT}/prepare.sh >${shq(APP_LOG_PATH)} 2>&1`,
          "umask 022",
          `nohup setsid node -e ${shq(expression)} </dev/null >>${shq(APP_LOG_PATH)} 2>&1 &`,
        ].join("\n");
        const started = await client.execCommand(sandbox.id, command);
        if (started.exitCode !== 0) throw execFailure("Render preview launch", { ...started, code: started.exitCode });
        await waitReady(address, token);
      } catch (error) {
        const detail = `Render preview did not start. If created, ${APP_LOG_PATH} remains in sandbox ${sandbox.id} until the sandbox terminates. GET /v1/apps/${app.id}/logs can show the latest output. A Render workspace operator can download the complete file.`;
        const logs = await client
          .execCommand(sandbox.id, `tail -c ${REPORT_LOG_BYTES} ${shq(APP_LOG_PATH)}`)
          .catch((logError: unknown) => {
            throw new PreviewStartupError(detail, { cause: new AggregateError([error, logError], detail) });
          });
        const report = appReporter(
          undefined,
          app,
          version.env,
        )(
          "app_start_failed",
          `${detail}\nStartup log (last ${REPORT_LOG_BYTES.toLocaleString("en-US")} bytes):\n${logs.stdout || logs.stderr || "(none)"}`,
        );
        throw new PreviewStartupError(report.message, { cause: error });
      }
      await save({ ...row, sandboxId: sandbox.id, host: address.host, liveVersion: version.version });
      recent.set(address.host, true);
      return address;
    });

  function previewAddress(record: StoredRenderDeploy | null) {
    if (!record?.sandboxId || !record.host || record.liveVersion === undefined) return null;
    return { sandboxId: record.sandboxId, token: record.token, address: renderAppEndpoint(record.host, record.token) };
  }

  async function resolvePreview(
    app: PublishedApp,
    current: NonNullable<ReturnType<typeof previewAddress>>,
  ): Promise<DeployEndpoint | null> {
    if (!(await readinessFailure(current.address, current.token))) return current.address;
    return lock(app, async () => {
      const record = previewAddress(await store.get(app.id));
      if (!record) return null;
      const deadline = Date.now() + START_TIMEOUT_MS;
      let transitioning = false;
      while (Date.now() < deadline) {
        const sandbox = await client.get(record.sandboxId);
        if (!sandbox || sandbox.status === "terminated" || sandbox.status === "errored") return null;
        if (sandbox.status === "suspended") {
          await client.wake(record.sandboxId);
          await waitReady(record.address, record.token);
          return record.address;
        }
        if (sandbox.status === "running") {
          if (transitioning) await waitReady(record.address, record.token);
          else {
            const failure = await readinessFailure(record.address, record.token);
            if (failure) throw failure;
          }
          return record.address;
        }
        transitioning = true;
        await sleep(250);
      }
      throw new Error(`Render preview ${record.sandboxId} did not finish changing state`);
    });
  }

  return {
    ...published,
    profile: { ...published.profile, previews: true },
    apply: (app, version) => (app.preview ? applyPreview : published.apply)(app, version),
    observeIngress: observeRenderPreviewIngress,
    async resolveEndpoint(app, version, refresh) {
      if (!app.preview) return (await published.resolveEndpoint?.(app, version)) ?? null;
      const current = previewAddress(await store.get(app.id));
      if (!current) return null;
      if (!refresh && recent.has(current.address.host)) return current.address;
      if (refresh) recent.delete(current.address.host);
      const inFlight = previewChecks.get(current.sandboxId);
      if (inFlight) return inFlight;
      const check = resolvePreview(app, current)
        .then((address) => {
          if (address) recent.set(address.host, true);
          return address;
        })
        .catch((error: unknown) => {
          throw new PreviewUnavailableError(`Render preview ${current.sandboxId} is unavailable`, { cause: error });
        })
        .finally(() => previewChecks.delete(current.sandboxId));
      previewChecks.set(current.sandboxId, check);
      return check;
    },
    async destroy(app) {
      if (!app.preview) return published.destroy(app);
      return lock(app, async () => {
        const record = await store.get(app.id);
        if (record?.sandboxId) await client.terminate(record.sandboxId);
        else for (const untracked of await client.listLive(name(app))) await client.terminate(untracked.id);
        await artifacts.revoke(app.id);
        await store.delete(app.id);
      });
    },
    async logs(app, { tailLines }) {
      if (!app.preview) return (await published.logs?.(app, { tailLines })) ?? null;
      const record = await store.get(app.id);
      if (!record?.sandboxId) return null;
      const id = record.sandboxId;
      return appLogs(async (script, timeoutSec) => {
        const result = await client.runScript(id, script, timeoutSec);
        return { ...result, code: result.exitCode };
      }, tailLines);
    },
  };
}
