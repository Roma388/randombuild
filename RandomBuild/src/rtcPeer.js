/*
 * Native WebRTC transport for RANDOMBUILD.
 *
 * The signaling server only exchanges SDP/ICE messages. Room data and
 * statistics travel over an encrypted WebRTC DataChannel directly between
 * browsers. ICE servers are supplied by the self-hosted signaling service.
 */

const SIGNALING_URL =
  (import.meta.env?.VITE_SIGNALING_URL || window.RANDOMBUILD_CONFIG?.signalingUrl || "").trim();

const DEV_SIGNALING_URL =
  import.meta.env?.DEV && ["localhost", "127.0.0.1"].includes(window.location.hostname)
    ? `ws://${window.location.hostname}:3100/ws`
    : "";

const SIGNAL_URL = SIGNALING_URL || DEV_SIGNALING_URL;
const SIGNAL_RECONNECT_DELAY_MS = 2500;
const SIGNAL_CONNECT_TIMEOUT_MS = 12000;
const ICE_DISCONNECT_GRACE_MS = 8000;

function makeId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("") ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function makeError(message, type = "network") {
  const error = new Error(message);
  error.type = type;
  return error;
}

class EventHub {
  constructor() {
    this.listeners = new Map();
  }

  on(event, callback) {
    if (typeof callback !== "function") return this;
    const items = this.listeners.get(event) || new Set();
    items.add(callback);
    this.listeners.set(event, items);
    return this;
  }

  off(event, callback) {
    this.listeners.get(event)?.delete(callback);
    return this;
  }

  emit(event, value) {
    for (const callback of [...(this.listeners.get(event) || [])]) {
      try {
        callback(value);
      } catch (error) {
        console.error(`[RANDOMBUILD WebRTC] Обработчик события ${event}:`, error);
      }
    }
  }
}

function roomCodeFromPeerId(peerId) {
  const match = String(peerId || "").match(/^randombuild-(RB-[A-HJ-NP-Z2-9]{5})$/i);
  return match ? match[1].toUpperCase() : "";
}

export class Peer extends EventHub {
  constructor(peerId = null) {
    super();

    this.id = peerId || `rb-client-${makeId()}`;
    this.roomCode = peerId ? roomCodeFromPeerId(peerId) : "";
    this.destroyed = false;
    this.disconnected = false;
    this.iceServers = [];
    this.socket = null;
    this.connections = new Map();
    this._ready = false;
    this._socketGeneration = 0;
    this._connectTimer = null;
    this._reconnectTimer = null;
    this._readyWaiters = [];
    this._lastError = null;
    this._hasOpened = false;

    if (!SIGNAL_URL) {
      queueMicrotask(() => this.emit(
        "error",
        makeError(
          "Не задан адрес российской службы сигнализации. Укажите адрес в public/randombuild-config.js или через VITE_SIGNALING_URL.",
          "configuration"
        )
      ));
      return;
    }

    this._openSocket(false);
  }

  _resolveReady() {
    this._ready = true;
    this.disconnected = false;
    this._readyWaiters.splice(0).forEach(({ resolve }) => resolve(this));
    if (!this._hasOpened) {
      this._hasOpened = true;
      this.emit("open", this.id);
    }
  }

  _rejectReady(error) {
    this._readyWaiters.splice(0).forEach(({ reject }) => reject(error));
  }

  waitUntilReady(timeoutMs = SIGNAL_CONNECT_TIMEOUT_MS) {
    if (this.destroyed) return Promise.reject(makeError("Peer закрыт.", "closed"));
    if (this._ready && this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this);

    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: (peer) => {
          clearTimeout(timer);
          resolve(peer);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      const timer = window.setTimeout(() => {
        this._readyWaiters = this._readyWaiters.filter((item) => item !== waiter);
        reject(this._lastError || makeError(
          "Не удалось подключиться к службе сигнализации. Проверьте доступность сервера без VPN.",
          "network"
        ));
      }, timeoutMs);
      this._readyWaiters.push(waiter);
    });
  }

  _openSocket(isReconnect) {
    if (this.destroyed || !SIGNAL_URL) return;

    const generation = ++this._socketGeneration;
    this._ready = false;

    try {
      const socket = new WebSocket(SIGNAL_URL);
      this.socket = socket;

      const connectTimer = window.setTimeout(() => {
        if (generation !== this._socketGeneration || socket.readyState === WebSocket.OPEN) return;
        try { socket.close(); } catch {}
        const error = makeError(
          "Служба сигнализации не отвечает. Проверьте российский сервер RANDOMBUILD и интернет-соединение.",
          "timeout"
        );
        this._lastError = error;
        this._rejectReady(error);
        this.emit("error", error);
      }, SIGNAL_CONNECT_TIMEOUT_MS);
      this._connectTimer = connectTimer;

      socket.addEventListener("open", () => {
        if (generation !== this._socketGeneration || this.destroyed) return;
        // "ready" and "registered" are sent by the service after this event.
      });

      socket.addEventListener("message", (event) => {
        if (generation !== this._socketGeneration || this.destroyed) return;
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        this._handleServerMessage(message);
      });

      socket.addEventListener("error", () => {
        const error = makeError("Ошибка соединения со службой сигнализации.", "network");
        this._lastError = error;
      });

      socket.addEventListener("close", () => {
        if (generation !== this._socketGeneration || this.destroyed) return;
        window.clearTimeout(this._connectTimer);
        this._connectTimer = null;
        this._ready = false;
        this.disconnected = true;
        this._rejectReady(this._lastError || makeError("Соединение с сигнализацией потеряно.", "network"));
        if (!isReconnect) this.emit("error", this._lastError || makeError("Сигнализация закрыла соединение.", "network"));
        this.emit("disconnected");
        this._scheduleReconnect();
      });
    } catch (error) {
      this._lastError = error;
      this.emit("error", error);
      this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (this.destroyed || this._reconnectTimer) return;
    this._reconnectTimer = window.setTimeout(() => {
      this._reconnectTimer = null;
      this.reconnect();
    }, SIGNAL_RECONNECT_DELAY_MS);
  }

  reconnect() {
    if (this.destroyed || (this.socket && this.socket.readyState <= WebSocket.OPEN && !this.disconnected)) return;
    if (this.socket && this.socket.readyState !== WebSocket.CLOSED) {
      try { this.socket.close(); } catch {}
    }
    this._openSocket(true);
  }

  _sendSignalMessage(message) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this._lastError = error;
      this.emit("error", error);
      return false;
    }
  }

  _handleServerMessage(message) {
    switch (message?.type) {
      case "ready": {
        window.clearTimeout(this._connectTimer);
        this._connectTimer = null;
        if (message.clientId) this.id = String(message.clientId);
        this.iceServers = Array.isArray(message.iceServers) ? message.iceServers : [];
        if (this.roomCode) {
          const sent = this._sendSignalMessage({ action: "register", roomCode: this.roomCode });
          if (!sent) this.emit("error", makeError("Не удалось зарегистрировать комнату на сервере сигнализации."));
        } else {
          this._resolveReady();
        }
        break;
      }

      case "registered":
        this._resolveReady();
        break;

      case "register-error": {
        const error = makeError(message.error || "Не удалось зарегистрировать комнату.", message.code || "register-error");
        this._lastError = error;
        this._rejectReady(error);
        this.emit("error", error);
        break;
      }

      case "incoming": {
        if (this.roomCode && message.peerId) {
          const connection = new RtcDataConnection(this, String(message.peerId), "host");
          this.connections.set(connection.peerId, connection);
          this.emit("connection", connection);
          connection._startHost();
        }
        break;
      }

      case "host-found": {
        const connection = this.connections.get("__guest__");
        // The room code identifies the host during lookup. WebRTC signals must
        // then be routed to the host's live signaling client ID.
        if (connection && message.peerId) connection.peerId = String(message.peerId);
        if (connection) connection._onHostFound();
        break;
      }

      case "signal": {
        const connection =
          this.connections.get(String(message.from || "")) ||
          this.connections.get("__guest__");
        if (connection) connection._handleSignal(message.payload);
        break;
      }

      case "join-error": {
        const connection = this.connections.get("__guest__");
        connection?._fail(makeError(message.error || "Комната недоступна.", "room-unavailable"));
        break;
      }

      case "peer-left": {
        const connection = this.connections.get(String(message.peerId || ""));
        connection?._closeFromRemote();
        break;
      }

      case "room-closed":
        for (const connection of this.connections.values()) connection._closeFromRemote();
        break;

      case "pong":
        break;

      default:
        break;
    }
  }

  connect(peerId) {
    const connection = new RtcDataConnection(this, String(peerId || ""), "guest");
    this.connections.set("__guest__", connection);
    connection._startGuest();
    return connection;
  }

  _sendSignal(peerId, payload) {
    return this._sendSignalMessage({
      action: "signal",
      to: String(peerId),
      payload,
    });
  }

  _removeConnection(connection) {
    const current = this.connections.get(connection.peerId);
    if (current === connection) this.connections.delete(connection.peerId);
    if (this.connections.get("__guest__") === connection) this.connections.delete("__guest__");
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    window.clearTimeout(this._connectTimer);
    window.clearTimeout(this._reconnectTimer);
    this._rejectReady(makeError("Peer закрыт.", "closed"));

    if (this.roomCode) this._sendSignalMessage({ action: "unregister" });
    for (const connection of [...this.connections.values()]) {
      connection.close(false);
    }
    this.connections.clear();

    const socket = this.socket;
    this.socket = null;
    this._ready = false;
    try { socket?.close(1000, "client closed"); } catch {}
    this.emit("close");
  }
}

class RtcDataConnection extends EventHub {
  constructor(peer, peerId, role) {
    super();
    this.peer = peer;
    this.peerId = peerId;
    this.role = role;
    this.open = false;
    this.closed = false;
    this.pc = null;
    this.channel = null;
    this.pendingCandidates = [];
    this.remoteDescriptionSet = false;
    this.disconnectTimer = null;
    this._starting = false;
    this._startPromise = null;
  }

  _createPeerConnection() {
    if (this.pc) return this.pc;
    this.pc = new RTCPeerConnection({
      iceServers: this.peer.iceServers,
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    });

    this.pc.onicecandidate = (event) => {
      if (event.candidate && !this.closed) {
        this.peer._sendSignal(this.peerId, {
          kind: "candidate",
          candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate,
        });
      }
    };

    this.pc.onconnectionstatechange = () => {
      const state = this.pc?.connectionState;
      if (state === "connected") {
        window.clearTimeout(this.disconnectTimer);
        this.disconnectTimer = null;
      } else if (state === "failed") {
        this._fail(makeError("WebRTC не смог установить соединение. Сеть блокирует прямой маршрут и/или TURN.", "ice-failed"));
      } else if (state === "disconnected" && !this.disconnectTimer) {
        this.disconnectTimer = window.setTimeout(() => {
          if (this.pc?.connectionState === "disconnected") {
            this._closeFromRemote();
          }
        }, ICE_DISCONNECT_GRACE_MS);
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      if (this.pc?.iceConnectionState === "failed") {
        this._fail(makeError("Не удалось согласовать сетевой маршрут WebRTC. Проверьте TURN-сервер.", "ice-failed"));
      }
    };

    this.pc.ondatachannel = (event) => this._bindDataChannel(event.channel);
    return this.pc;
  }

  _bindDataChannel(channel) {
    if (this.closed) {
      try { channel.close(); } catch {}
      return;
    }
    this.channel = channel;
    channel.binaryType = "arraybuffer";

    channel.onopen = () => {
      if (this.closed) return;
      this.open = true;
      this.emit("open");
    };

    channel.onmessage = (event) => {
      if (this.closed) return;
      try {
        const message = typeof event.data === "string"
          ? JSON.parse(event.data)
          : JSON.parse(new TextDecoder().decode(event.data));
        this.emit("data", message);
      } catch (error) {
        this.emit("error", makeError(`Получено некорректное сообщение комнаты: ${error.message}`));
      }
    };

    channel.onerror = () => {
      this.emit("error", makeError("Ошибка канала передачи данных WebRTC."));
    };

    channel.onclose = () => {
      this._finishClose();
    };
  }

  async _startGuest() {
    if (this._starting || this.closed) return this._startPromise;
    this._starting = true;
    this._startPromise = (async () => {
      try {
        await this.peer.waitUntilReady();
        const pc = this._createPeerConnection();
        const channel = pc.createDataChannel("randombuild-room", { ordered: true });
        this._bindDataChannel(channel);

        if (!this.peer._sendSignalMessage({
          action: "join",
          roomCode: roomCodeFromPeerId(this.peerId),
        })) {
          throw makeError("Не удалось отправить запрос в комнату через службу сигнализации.");
        }
      } catch (error) {
        this._fail(error);
      }
    })();
    return this._startPromise;
  }

  _onHostFound() {
    if (this.closed || this.role !== "guest") return;
    this._negotiateGuest().catch((error) => this._fail(error));
  }

  async _negotiateGuest() {
    const pc = this._createPeerConnection();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (!this.peer._sendSignal(this.peerId, {
      kind: "offer",
      description: pc.localDescription,
    })) {
      throw makeError("Не удалось отправить WebRTC-предложение хосту.");
    }
  }

  _startHost() {
    this._createPeerConnection();
    // Signal readiness only after the host RTCPeerConnection is prepared.
    if (!this.peer._sendSignalMessage({ action: "host-ready", to: this.peerId })) {
      this._fail(makeError("Не удалось подтвердить готовность хоста службе сигнализации."));
    }
  }

  async _handleSignal(payload) {
    if (this.closed || !payload || !this.pc) return;
    try {
      if (payload.kind === "offer" && this.role === "host") {
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.description));
        this.remoteDescriptionSet = true;
        await this._flushCandidates();
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        if (!this.peer._sendSignal(this.peerId, {
          kind: "answer",
          description: this.pc.localDescription,
        })) {
          throw makeError("Не удалось отправить ответ WebRTC гостю.");
        }
        return;
      }

      if (payload.kind === "answer" && this.role === "guest") {
        await this.pc.setRemoteDescription(new RTCSessionDescription(payload.description));
        this.remoteDescriptionSet = true;
        await this._flushCandidates();
        return;
      }

      if (payload.kind === "candidate" && payload.candidate) {
        if (this.remoteDescriptionSet) {
          await this.pc.addIceCandidate(new RTCIceCandidate(payload.candidate));
        } else {
          this.pendingCandidates.push(payload.candidate);
        }
        return;
      }

      if (payload.kind === "close") this._closeFromRemote();
    } catch (error) {
      this._fail(makeError(`Ошибка согласования WebRTC: ${error.message || error}`, "negotiation"));
    }
  }

  async _flushCandidates() {
    const candidates = this.pendingCandidates.splice(0);
    for (const candidate of candidates) {
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
  }

  _fail(error) {
    if (this.closed) return;
    this.emit("error", error instanceof Error ? error : makeError(String(error)));
    this.close();
  }

  send(message) {
    if (!this.open || !this.channel || this.channel.readyState !== "open") {
      throw makeError("Канал WebRTC ещё не открыт.");
    }
    this.channel.send(JSON.stringify(message));
  }

  _closeFromRemote() {
    this.close(false);
  }

  _finishClose() {
    if (this.closed) return;
    this.closed = true;
    this.open = false;
    window.clearTimeout(this.disconnectTimer);
    this.disconnectTimer = null;
    try { this.pc?.close(); } catch {}
    this.pc = null;
    this.channel = null;
    this.peer._removeConnection(this);
    this.emit("close");
  }

  close(notifyPeer = true) {
    if (this.closed) return;
    if (notifyPeer && this.peer && !this.peer.destroyed) {
      this.peer._sendSignal(this.peerId, { kind: "close" });
    }
    try { this.channel?.close(); } catch {}
    this._finishClose();
  }
}
