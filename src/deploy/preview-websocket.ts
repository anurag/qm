import type { IncomingMessage, ServerResponse } from "node:http";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { RelayTarget, UpgradeTarget } from "../../plugins/chassis/src/websocket-relay.ts";
import { sendJson } from "../api/http.ts";
import { reportFailure } from "../util/errors.ts";
import type { ObserveAppIngress } from "./deploy-provider.ts";

const HEARTBEAT_MS = 10_000;
const protocols = new WeakMap<IncomingMessage, string>();
const server = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  handleProtocols: (_offered, request) => protocols.get(request) || false,
});

export const PREVIEW_WEBSOCKET_PATH = "/__claw__/preview-websocket.js";

export const PREVIEW_WEBSOCKET_CLIENT = `export function connectPreviewWebSocket(path, protocols) {
  const url = new URL(path, location.href);
  if (url.host !== location.host) throw new TypeError("Use a same-origin preview WebSocket");
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const events = new EventTarget();
  let connection, retry, closed = false, delay = 250;
  function connect() {
    connection = new WebSocket(url, protocols);
    connection.onopen = () => {
      delay = 250;
      events.dispatchEvent(new Event("open"));
    };
    connection.onmessage = ({ data }) => events.dispatchEvent(new MessageEvent("message", { data }));
    connection.onerror = () => events.dispatchEvent(new Event("error"));
    connection.onclose = ({ code, reason, wasClean }) => {
      if (!closed && [1001, 1006, 1012, 1013].includes(code)) {
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      }
      events.dispatchEvent(new CloseEvent("close", { code, reason, wasClean }));
    };
  }
  events.send = (data) => connection.send(data);
  events.close = (code, reason) => {
    closed = true;
    clearTimeout(retry);
    connection.close(code, reason);
  };
  Object.defineProperty(events, "readyState", { get: () => connection.readyState });
  connect();
  return events;
}`;

export function relayPreviewWebSocket(
  req: IncomingMessage,
  res: ServerResponse,
  client: UpgradeTarget,
  to: RelayTarget,
  observeIngress?: ObserveAppIngress,
): void {
  const headers = Object.fromEntries(
    Object.entries(to.headers).filter(
      ([name]) => name !== "connection" && name !== "upgrade" && !name.startsWith("sec-websocket-"),
    ),
  );
  const offered = String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const url = `${to.tls ? "wss:" : "ws:"}//${to.hostname}:${to.port}${to.path}`;
  let upstream: WebSocket;
  try {
    upstream = new WebSocket(url, offered, { headers, handshakeTimeout: to.timeoutMs, perMessageDeflate: false });
  } catch (error) {
    reportFailure("preview WebSocket handshake", error, to.hostname);
    sendJson(res, 400, { error: "invalid_websocket" });
    return;
  }
  const abort = () => upstream.terminate();
  client.socket.once("close", abort);
  let opened = false;
  let rejected = false;
  upstream.on("unexpected-response", (_request, response) => {
    rejected = true;
    const status = response.statusCode ?? 502;
    observeIngress?.(status, response.headers);
    reportFailure("preview WebSocket rejected", new Error(`Upstream returned HTTP ${status}`), to.hostname);
    response.on("error", (error) => reportFailure("preview WebSocket rejection response", error, to.hostname));
    response.resume();
    if (!res.destroyed) sendJson(res, status, { error: "preview_websocket_rejected" });
    abort();
  });
  upstream.on("error", (error) => {
    if (opened || rejected || client.socket.destroyed) return;
    observeIngress?.();
    reportFailure("preview WebSocket upstream handshake", error, to.hostname);
    if (!res.destroyed && !res.writableEnded) {
      sendJson(res, 502, { error: "bad_gateway", message: "preview WebSocket unavailable" });
    }
  });
  upstream.once("open", () => {
    if (client.socket.destroyed) return abort();
    opened = true;
    protocols.set(req, upstream.protocol);
    server.handleUpgrade(req, client.socket, client.head, (browser) => {
      let pong = true;
      const closeStale = (error: Error) => {
        reportFailure("preview WebSocket relay", error, to.hostname);
        observeIngress?.();
        browser.close(1012, "Preview reconnect");
        upstream.terminate();
      };
      const timer = setInterval(() => {
        if (upstream.readyState !== WebSocket.OPEN || !pong)
          return closeStale(new Error("Upstream WebSocket did not answer its heartbeat"));
        pong = false;
        upstream.ping((error?: Error) => {
          if (error) closeStale(error);
        });
      }, HEARTBEAT_MS).unref();
      upstream.on("pong", () => {
        pong = true;
      });
      for (const [source, destination] of [
        [browser, upstream],
        [upstream, browser],
      ] as const) {
        source.on("message", (data: RawData, binary: boolean) => {
          if (destination.readyState !== WebSocket.OPEN) return;
          source.pause();
          destination.send(data, { binary }, (error) => {
            if (error) closeStale(error);
            else source.resume();
          });
        });
        source.on("error", closeStale);
      }
      browser.once("close", () => {
        clearInterval(timer);
        upstream.terminate();
      });
      upstream.once("close", (code, reason) => {
        clearInterval(timer);
        if (code === 1006) {
          if (browser.readyState === WebSocket.OPEN)
            closeStale(new Error(`Upstream WebSocket closed abnormally (${code})`));
        } else if (code === 1005) browser.close();
        else browser.close(code, reason);
      });
    });
  });
}
