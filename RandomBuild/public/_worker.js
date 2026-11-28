/**
 * RandomBuild production signaling proxy.
 *
 * Browser -> https://randombuild.pages.dev/peerjs/*
 * Worker  -> https://0.peerjs.com/*
 *
 * This keeps PeerJS Cloud out of the browser's direct network path.
 */

const UPSTREAM = "https://0.peerjs.com";
const PREFIX = "/peerjs";

function upstreamUrl(request) {
  const incoming = new URL(request.url);
  let path = incoming.pathname.slice(PREFIX.length);
  if (!path) path = "/";
  if (!path.startsWith("/")) path = `/${path}`;
  return `${UPSTREAM}${path}${incoming.search}`;
}

function copyHeaders(source) {
  const headers = new Headers();
  for (const [name, value] of source.entries()) {
    const lower = name.toLowerCase();
    if (lower === "host" || lower === "content-length") continue;
    headers.set(name, value);
  }
  return headers;
}

async function proxyHttp(request) {
  const response = await fetch(upstreamUrl(request), {
    method: request.method,
    headers: copyHeaders(request.headers),
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
  });

  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function proxyWebSocket(request) {
  const upgrade = request.headers.get("Upgrade");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket", { status: 426 });
  }

  const upstreamResponse = await fetch(upstreamUrl(request), {
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      ...(request.headers.get("Sec-WebSocket-Protocol")
        ? { "Sec-WebSocket-Protocol": request.headers.get("Sec-WebSocket-Protocol") }
        : {}),
    },
  });

  const upstream = upstreamResponse.webSocket;
  if (!upstream) {
    return new Response("PeerJS Cloud did not accept WebSocket", { status: 502 });
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];

  server.accept({ allowHalfOpen: true });
  upstream.accept({ allowHalfOpen: true });

  let closed = false;
  const closeBoth = (code = 1000, reason = "") => {
    if (closed) return;
    closed = true;
    try {
      if (server.readyState === WebSocket.OPEN || server.readyState === WebSocket.CLOSING) {
        server.close(code >= 1000 && code <= 4999 ? code : 1000, reason.slice(0, 120));
      }
    } catch {}
    try {
      if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CLOSING) {
        upstream.close(code >= 1000 && code <= 4999 ? code : 1000, reason.slice(0, 120));
      }
    } catch {}
  };

  server.addEventListener("message", (event) => {
    if (upstream.readyState !== WebSocket.OPEN) return;
    try { upstream.send(event.data); } catch { closeBoth(1011, "Upstream send failed"); }
  });

  upstream.addEventListener("message", (event) => {
    if (server.readyState !== WebSocket.OPEN) return;
    try { server.send(event.data); } catch { closeBoth(1011, "Client send failed"); }
  });

  server.addEventListener("close", (event) => {
    closeBoth(event.code, event.reason || "");
  });

  upstream.addEventListener("close", (event) => {
    closeBoth(event.code, event.reason || "");
  });

  server.addEventListener("error", () => closeBoth(1011, "Client WebSocket error"));
  upstream.addEventListener("error", () => closeBoth(1011, "PeerJS WebSocket error"));

  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`)) {
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        return proxyWebSocket(request);
      }
      return proxyHttp(request);
    }

    return env.ASSETS.fetch(request);
  },
};
