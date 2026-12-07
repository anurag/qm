import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { RenderPreviewClient } from "../sandbox/render-client.ts";
import { RENDER_SANDBOX_TTL_SEC } from "../sandbox/render-limits.ts";
import { makeTar } from "../sandbox/tar.ts";
import { sleep } from "../util/async.ts";
import { swallow } from "../util/errors.ts";
import { shq } from "../util/shell.ts";
import { PreviewUnavailableError, type DeployProvider } from "./deploy-provider.ts";
import type { DeployEndpoint, PublishedApp } from "./deploy-store.ts";
import { probeRenderApp, renderAppEndpoint, type StoredRenderDeploy } from "./render-deploy-provider.ts";
import { APP_LOG_PATH, appEnv, appLogs, appReporter, bundleEntries, extractBundle } from "./shared-deploy-provider.ts";

const PORT = 80;
const ROOT = "/opt/qm-preview";
const MANIFEST = `${ROOT}/app.json`;
const ARCHIVE = "/tmp/qm-preview.tar";
const START_TIMEOUT_MS = 90_000;
const runner = new URL("../../deploy/render-runner/", import.meta.url);

function readinessNonce(token: string): string {
  return createHmac("sha256", token).update("qm-preview-readiness").digest("base64url");
}

export function withRenderPreviews(
  published: DeployProvider,
  {
    client,
    store,
    advisoryLock,
  }: { client: RenderPreviewClient; store: DurableMap<StoredRenderDeploy>; advisoryLock: AdvisoryLock },
): DeployProvider {
  const name = (app: PublishedApp) => `qm-preview-${app.id}`;
  const lock = <T>(app: PublishedApp, fn: () => Promise<T>) => advisoryLock.withLock(`render-preview:${app.id}`, fn);
  const previewChecks = new Map<string, Promise<DeployEndpoint | null>>();
  const save = (record: StoredRenderDeploy) => store.put(record.deploymentId, record);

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
      const [start, sqlite, source] = await Promise.all([
        readFile(new URL("start.mjs", runner)),
        readFile(new URL("sqlite.mjs", runner)),
        bundleEntries(version.snapshotDir),
      ]);
      const archive = await makeTar([
        { path: "start.mjs", data: start },
        { path: "sqlite.mjs", data: sqlite },
        {
          path: "app.json",
          mode: 0o600,
          data: Buffer.from(
            JSON.stringify({
              entrypoint: version.entrypoint,
              runtimeEnv: appEnv(version.env),
              readinessNonce: readinessNonce(token),
            }),
          ),
        },
        ...source.map((file) => ({ ...file, path: `app/${file.path}` })),
      ]);
      if (old?.sandboxId) await client.terminate(old.sandboxId);
      else for (const untracked of await client.listLive(name(app))) await client.terminate(untracked.id);
      await save(row);
      const sandbox = await client.create({
        name: name(app),
        lifetimeSec: RENDER_SANDBOX_TTL_SEC,
        plan: "1c-2g",
        idleTimeoutSeconds: 900,
        exposePort: PORT,
        onCreated: (sandboxId) => save({ ...row, sandboxId }),
      });
      try {
        const [url] = await Promise.all([
          client.publicUrl(sandbox.id, PORT),
          client.writeFileBytes(sandbox.id, ARCHIVE, archive),
        ]);
        const address = addressOf(url, token);
        const expression = `import(${JSON.stringify(`${ROOT}/start.mjs`)}).then(({runRenderApp}) => runRenderApp(${JSON.stringify(
          {
            preview: true,
            manifestPath: MANIFEST,
            appDir: `${ROOT}/app`,
            dataDir: "/tmp/qm-preview-data",
            gatewayPort: PORT,
          },
        )})).then(code => { process.exitCode = code; })`;
        const command = [
          "set -e",
          `install -d -m 0711 ${ROOT} ${ROOT}/app`,
          `echo 1024 > /proc/sys/net/ipv4/ip_unprivileged_port_start`,
          `( ${extractBundle(ARCHIVE, ROOT)} )`,
          `chmod 0600 ${MANIFEST}`,
          `QM_RENDER_APP_TOKEN=${shq(token)} nohup setsid node -e ${shq(expression)} </dev/null >${shq(APP_LOG_PATH)} 2>&1 &`,
          "echo started",
        ].join("\n");
        const started = await client.runScript(sandbox.id, command, 30);
        if (started.exitCode !== 0) throw new Error(`Render preview could not start: ${started.stderr}`);
        await waitReady(address, token).catch(async (error: unknown) => {
          const logs = await client
            .runScript(sandbox.id, `tail -c 4000 ${shq(APP_LOG_PATH)}`, 5)
            .catch((logError: unknown) => {
              throw new AggregateError([error, logError], "Render preview startup and log retrieval failed");
            });
          if (!logs.stdout && !logs.stderr) throw error;
          const reported = appReporter(undefined, app, version.env)("app_start_failed", logs.stdout || logs.stderr);
          throw new Error(reported.message, { cause: error });
        });
        await save({ ...row, sandboxId: sandbox.id, host: address.host, liveVersion: version.version });
        return address;
      } catch (error) {
        await client
          .terminate(sandbox.id)
          .catch((cleanupError: unknown) => swallow("render preview cleanup", cleanupError));
        throw error;
      }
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
    async resolveEndpoint(app, version) {
      if (!app.preview) return (await published.resolveEndpoint?.(app, version)) ?? null;
      const current = previewAddress(await store.get(app.id));
      if (!current) return null;
      const inFlight = previewChecks.get(current.sandboxId);
      if (inFlight) return inFlight;
      const check = resolvePreview(app, current)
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
