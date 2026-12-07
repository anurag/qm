import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { responseOnSocket } from "../plugins/chassis/src/websocket-relay.ts";
import { relayPreviewWebSocket } from "../src/deploy/preview-websocket.ts";
import type { StoredRenderDeploy } from "../src/deploy/render-deploy-provider.ts";
import { observeRenderPreviewIngress, withRenderPreviews } from "../src/deploy/render-preview.ts";
import { parseTar } from "../src/sandbox/tar.ts";
import { createFakeRender, fakeApp } from "./support/fake-render.ts";
import { testAdvisoryLock, testMap } from "./support/test-database.ts";

test("Render previews reattach after core restart, wake once, and leave regular apps on the published provider", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  const store = testMap<StoredRenderDeploy>();
  const lock = testAdvisoryLock();
  const version = { version: 1, createdAt: Date.now(), entrypoint: "node app.js", snapshotDir: "/unused" };
  const preview = { ...fakeApp([version]), preview: true as const };
  const production = fakeApp([version]);
  let published = 0;
  let wakes = 0;
  let nonce = "";
  let ingressHealthy = true;
  let launchFails = false;
  let probes = 0;
  let id = "";
  let revoked = "";
  const artifact = {
    url: "https://core.test/v1/apps/app/git",
    token: "qa",
    commit: "a".repeat(40),
    entrypoint: version.entrypoint,
  };
  const provider = () =>
    withRenderPreviews(
      {
        profile: { managedScaleToZero: false },
        async apply() {
          published++;
          return { host: "web-service.test", port: 443, tls: true };
        },
        async destroy() {},
      },
      {
        store,
        advisoryLock: lock,
        artifacts: {
          async prepare() {
            return artifact;
          },
          async revoke(appId) {
            revoked = appId;
          },
          async authorizes() {
            return undefined;
          },
        },
        client: {
          ...fake.client,
          async previewImage(source, name) {
            assert.match(source, /^docker\.io\/library\/node:.*-alpine.*@sha256:/);
            fake.publishImage(source, source.slice(source.lastIndexOf("@") + 1));
            return (await fake.client.importImage(source, name)).id;
          },
          async execCommand(_id, command) {
            if (command.startsWith("tail")) return { exitCode: 0, stdout: "package install failed", stderr: "" };
            if (launchFails) return { exitCode: 2, stdout: "", stderr: "" };
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          async publicUrl(sandboxId) {
            id = sandboxId;
            return "https://preview.test/";
          },
          async writeBundle(_id, _path, bytes) {
            const files = await parseTar(bytes);
            const manifest = files.find(({ path }) => path === "app.json")!;
            assert.equal(manifest.mode, 0o600);
            const { readinessNonce, gatewayToken, runtimeEnv, ...source } = JSON.parse(manifest.data.toString());
            assert.deepEqual(source, artifact);
            assert.equal(Buffer.from(gatewayToken, "base64url").length, 32);
            assert.deepEqual(runtimeEnv, {});
            nonce = readinessNonce;
          },
          async runScript() {
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          async wake(sandboxId) {
            wakes++;
            fake.sandboxes.get(sandboxId)!.status = "running";
          },
        },
      },
    );
  t.mock.method(globalThis, "fetch", async () => {
    probes++;
    return ingressHealthy && fake.sandboxes.get(id)?.status === "running"
      ? new Response(null, { status: 204, headers: { "x-qm-render-app-ready": nonce } })
      : new Response(null, { status: 503 });
  });
  assert.equal((await provider().apply(production, version)).host, "web-service.test");
  assert.equal((await provider().apply(preview, version)).host, "preview.test");
  fake.sandboxes.get(id)!.status = "suspended";
  observeRenderPreviewIngress({ host: "preview.test", port: 443 }, 503);
  const restarted = provider();
  const result = await Promise.all([
    restarted.resolveEndpoint!(preview, version),
    restarted.resolveEndpoint!(preview, version),
  ]);
  assert.deepEqual(
    result.map((address) => address?.host),
    ["preview.test", "preview.test"],
  );
  assert.equal(wakes, 1);
  assert.equal(published, 1);
  const afterWake = probes;
  for (let i = 0; i < 10; i++) assert.equal((await restarted.resolveEndpoint!(preview, version))?.host, "preview.test");
  assert.equal(probes, afterWake);
  ingressHealthy = false;
  observeRenderPreviewIngress({ host: "preview.test", port: 443 }, 503);
  await assert.rejects(restarted.resolveEndpoint!(preview, version), /is unavailable/);
  assert.equal(fake.sandboxes.get(id)?.status, "running");
  assert.deepEqual(fake.terminated, []);
  ingressHealthy = true;
  assert.equal((await restarted.resolveEndpoint!(preview, version))?.host, "preview.test");
  await restarted.destroy(preview);
  assert.deepEqual(fake.terminated, [id]);
  assert.equal(revoked, preview.id);
  assert.equal(await store.get(preview.id), null);
  launchFails = true;
  await assert.rejects(restarted.apply(preview, version), /last 4,000 bytes\):\npackage install failed/);
  assert.equal((await store.get(preview.id))?.sandboxId, id);
  assert.equal(fake.sandboxes.get(id)?.status, "running", "the failed sandbox still holds the full log");
  await restarted.destroy(preview);
  assert.equal(fake.sandboxes.get(id)?.status, "terminated");
});

test("preview heartbeat closes a stale socket with a reconnect signal and relays a fresh socket", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const report = t.mock.method(console, "error", () => {});
  const upstream = new WebSocketServer({
    port: 0,
    autoPong: false,
    verifyClient: ({ req }, done) => (req.url === "/rejected" ? done(false, 503) : done(true)),
  });
  upstream.on("connection", (socket) => socket.on("message", (value) => socket.send(String(value))));
  await once(upstream, "listening");
  const server = createServer();
  server.on("upgrade", (req, socket, head) =>
    relayPreviewWebSocket(
      req,
      responseOnSocket(req, socket)!,
      { socket, head },
      {
        hostname: "127.0.0.1",
        port: (upstream.address() as AddressInfo).port,
        tls: false,
        path: req.url!,
        headers: {},
      },
    ),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    upstream.close();
    server.close();
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket`;
  const first = new WebSocket(url);
  t.after(() => first.terminate());
  await once(first, "open");
  const stale = once(first, "close");
  t.mock.timers.tick(20_000);
  assert.equal((await stale)[0], 1012);
  const second = new WebSocket(url);
  t.after(() => second.terminate());
  await once(second, "open");
  const reply = once(second, "message");
  second.send("reconnected");
  assert.equal(String((await reply)[0]), "reconnected");
  const rejected = new WebSocket(new URL("/rejected", url));
  t.after(() => rejected.terminate());
  rejected.on("error", () => {});
  const [, response] = await once(rejected, "unexpected-response");
  response.resume();
  assert.equal(response.statusCode, 503);
  assert.ok(report.mock.calls.some(({ arguments: args }) => String(args[0]).includes("Upstream returned HTTP 503")));
});
