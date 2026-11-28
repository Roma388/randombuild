/**
 * RANDOMBUILD PeerJS Cloud proxy for Cloudflare Pages.
 *
 * Browser -> https://<pages-host>/peerjs/*
 * Worker  -> https://0.peerjs.com/*
 *
 * PeerJS still handles signaling; WebRTC DataChannels continue to carry
 * room data directly between browsers.
 */

const UPSTREAM = "https://0.peerjs.com";
const PREFIX = "/peerjs";

function getUpstreamUrl(request) {
  const incoming = new URL(request.url);
  let path = incoming.pathname.slice(PREFIX.length);
  if (!path) path = "/";
  if (!path.startsWith("/")) path = `/${path}`;

  const target = new URL(UPSTREAM);
  target.pathname = path;
  target.search = incoming.search;
  return target;
}

function makeSafeHttpHeaders(request) {
  // Do not copy hop-by-hop or Cloudflare-reserved headers to an outbound
  // Worker fetch. PeerServer's HTTP endpoints only need ordinary negotiation
  // headers; the browser's Origin/Cookie/CF headers are not required.
  const headers = new Headers();
  for (const name of ["accept", "accept-language"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

async function proxyHttp(request) {
  const target = getUpstreamUrl(request);
  const init = {
    method: request.method,
    headers: makeSafeHttpHeaders(request),
    redirect: "manual",
    cache: "no-store",
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  // Return the upstream response as-is. PeerJS uses this for its plain-text
  // ID endpoint; no browser CORS handling is needed because this is same-origin.
  return fetch(target.toString(), init);
}

async function proxyWebSocket(request) {
  const target = getUpstreamUrl(request);
  const upgrade = request.headers.get("Upgrade");
  if (!upgrade || upgrade.toLowerCase() !== "websocket") {
    return new Response("Expected WebSocket upgrade", { status: 426 });
  }

  try {
    // IMPORTANT: Cloudflare Workers forbids the hop-by-hop `Connection`
    // request header. Setting `Upgrade` alone is the documented API; the
    // Workers runtime generates Sec-WebSocket-Key and related handshake data.
    const upstreamResponse = await fetch(target.toString(), {
      headers: { Upgrade: "websocket" },
    });

    if (upstreamResponse.status !== 101 || !upstreamResponse.webSocket) {
      const detail = await upstreamResponse.clone().text().catch(() => "");
      console.error("[RandomBuild PeerJS proxy] Upstream rejected WebSocket", {
        status: upstreamResponse.status,
        detail: detail.slice(0, 500),
        target: target.toString(),
      });
      return new Response(
        `PeerJS upstream WebSocket handshake failed (HTTP ${upstreamResponse.status}).`,
        { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }
      );
    }

    // Passing the successful 101 response through preserves Cloudflare's
    // native WebSocket proxy. No manual WebSocketPair/message pump is needed.
    return upstreamResponse;
  } catch (error) {
    console.error("[RandomBuild PeerJS proxy] WebSocket upstream request failed", {
      message: error?.message || String(error),
      target: target.toString(),
    });
    return new Response(
      `PeerJS upstream WebSocket request failed: ${error?.message || "unknown error"}`,
      { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }
    );
  }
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
