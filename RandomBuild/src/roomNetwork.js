import { Peer } from "peerjs";

const HOSTED_ROOM_STORAGE_KEY = "randomBuildHostedRoomV1";
const ROOM_SNAPSHOT_STORAGE_KEY = "randomBuildRoomSnapshotV1";
const MAX_ROOM_PLAYERS = 3;
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
// Сохраняем PeerJS Cloud для сигнализации. Вместо Google STUN используем
// официальный STUN Яндекса; TURN PeerJS остаётся резервом для сложных NAT.
const PEER_OPTIONS = {
  debug: 1,
  config: {
    iceServers: [
      { urls: "stun:stun.rtc.yandex.net:3478" },
      {
        urls: [
          "turn:eu-0.turn.peerjs.com:3478",
          "turn:us-0.turn.peerjs.com:3478",
        ],
        username: "peerjs",
        credential: "peerjsp",
      },
    ],
    sdpSemantics: "unified-plan",
  },
};
const PEER_OPEN_TIMEOUT_MS = 15000;
const PEER_OPEN_MAX_ATTEMPTS = 3;
const PEER_OPEN_RETRY_DELAYS_MS = [1200, 3000];
const JOIN_TIMEOUT_MS = 15000;
const RECONNECT_DELAY_MS = 5000;

function normaliseNickname(value) {
  return String(value || "").trim().slice(0, 24);
}

function normaliseStats(stats) {
  return {
    kills: Math.max(0, Math.floor(Number(stats?.kills) || 0)),
    money: Math.max(0, Math.floor(Number(stats?.money) || 0)),
    spent: Math.max(0, Math.floor(Number(stats?.spent) || 0)),
    lastBuildCost: Math.max(0, Math.floor(Number(stats?.lastBuildCost) || 0)),
  };
}

function normaliseLifetimeStats(stats) {
  return {
    kills: Math.max(0, Math.floor(Number(stats?.kills) || 0)),
    money: Math.max(0, Math.floor(Number(stats?.money) || 0)),
    spent: Math.max(0, Math.floor(Number(stats?.spent) || 0)),
  };
}

function createToken() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();

  const bytes = new Uint8Array(24);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function generateRoomCode() {
  const bytes = new Uint8Array(5);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  const suffix = Array.from(
    bytes,
    (byte) => ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length]
  ).join("");
  return `RB-${suffix}`;
}

function peerIdFromRoomCode(roomCode) {
  return `randombuild-${String(roomCode || "").trim().toLowerCase()}`;
}

function getPlayerByToken(room, token) {
  if (!room || !token) return null;
  for (const [slot, player] of Object.entries(room.players || {})) {
    if (player?.token === token) return { slot: Number(slot), player };
  }
  return null;
}

function publicRoom(room) {
  if (!room) return null;

  const players = {};
  for (const [slot, player] of Object.entries(room.players || {})) {
    if (!player) continue;
    players[slot] = {
      slot: Number(slot),
      team: Number(player.team) || 1,
      nickname: normaliseNickname(player.nickname),
      stats: normaliseStats(player.stats),
      lifetimeStats: normaliseLifetimeStats(player.lifetimeStats ?? player.stats),
    };
  }

  return {
    code: room.code,
    hostSlot: 1,
    players,
    maxPlayers: MAX_ROOM_PLAYERS,
  };
}

function normaliseStoredRoom(room) {
  if (!room || typeof room !== "object") return null;
  const code = String(room.code || "").trim().toUpperCase();
  if (!/^RB-[A-HJ-NP-Z2-9]{5}$/.test(code)) return null;

  const players = {};
  for (const [rawSlot, rawPlayer] of Object.entries(room.players || {})) {
    const slot = Number(rawSlot);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_ROOM_PLAYERS || !rawPlayer) continue;
    const token = String(rawPlayer.token || "");
    const nickname = normaliseNickname(rawPlayer.nickname);
    if (!token || !nickname) continue;
    players[String(slot)] = {
      slot,
      token,
      nickname,
      team: 1,
      stats: normaliseStats(rawPlayer.stats),
      lifetimeStats: normaliseLifetimeStats(rawPlayer.lifetimeStats ?? rawPlayer.stats),
    };
  }

  const hostToken = String(room.hostToken || players["1"]?.token || "");
  if (!hostToken || !players["1"] || players["1"].token !== hostToken) return null;

  return {
    code,
    peerId: peerIdFromRoomCode(code),
    hostToken,
    players,
    maxPlayers: MAX_ROOM_PLAYERS,
  };
}

export function loadHostedRoom() {
  try {
    return normaliseStoredRoom(
      JSON.parse(localStorage.getItem(HOSTED_ROOM_STORAGE_KEY) || "null")
    );
  } catch {
    return null;
  }
}

export function loadSavedRoomSnapshot() {
  try {
    const saved = JSON.parse(localStorage.getItem(ROOM_SNAPSHOT_STORAGE_KEY) || "null");
    if (!saved || typeof saved !== "object" || !saved.code) return null;
    return publicRoom(saved);
  } catch {
    return null;
  }
}

export function clearRoomStorage() {
  try {
    localStorage.removeItem(HOSTED_ROOM_STORAGE_KEY);
    localStorage.removeItem(ROOM_SNAPSHOT_STORAGE_KEY);
  } catch {
    // Browser storage may be disabled; the live room can still be used.
  }
}

function makePlayer(slot, token, nickname, stats, lifetimeStats) {
  return {
    slot,
    token,
    nickname: normaliseNickname(nickname),
    team: 1,
    stats: normaliseStats(stats),
    lifetimeStats: normaliseLifetimeStats(lifetimeStats ?? stats),
  };
}

function isOpenConnection(connection) {
  return Boolean(connection && connection.open);
}

export class RoomNetwork {
  constructor({ onRoomUpdate, onStatus, onRoomClosed, onError } = {}) {
    this.onRoomUpdate = onRoomUpdate || (() => {});
    this.onStatus = onStatus || (() => {});
    this.onRoomClosed = onRoomClosed || (() => {});
    this.onError = onError || (() => {});

    this.peer = null;
    this.hostConnection = null;
    this.hostConnections = new Map();
    this.pendingRequests = new Map();
    this.room = null;
    this.session = null;
    this.isHost = false;
    this.intentionalClose = false;
    this.reconnectTimer = null;
    this.reconnectInProgress = false;
    this.clientContext = null;
  }

  _setStatus(connected) {
    this.onStatus(Boolean(connected));
  }

  _saveHostRoom() {
    if (!this.isHost || !this.room) return;
    try {
      localStorage.setItem(HOSTED_ROOM_STORAGE_KEY, JSON.stringify(this.room));
    } catch (error) {
      this.onError(new Error("Не удалось сохранить состояние комнаты в браузере."));
    }
  }

  _emitRoom() {
    const snapshot = publicRoom(this.room);
    if (!snapshot) return;
    try {
      localStorage.setItem(ROOM_SNAPSHOT_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // The live room does not depend on localStorage being available.
    }
    this.onRoomUpdate(snapshot);
  }

  _send(connection, message) {
    if (!isOpenConnection(connection)) return false;
    try {
      connection.send(message);
      return true;
    } catch (error) {
      this.onError(error);
      return false;
    }
  }

  _broadcast(message) {
    for (const [token, connection] of this.hostConnections.entries()) {
      if (!this._send(connection, message)) {
        if (!isOpenConnection(connection)) this.hostConnections.delete(token);
      }
    }
  }

  _broadcastRoom() {
    const room = publicRoom(this.room);
    if (!room) return;
    this._broadcast({ type: "room-update", room });
  }

  _openPeer(peerId) {
    return new Promise((resolve, reject) => {
      if (window.isSecureContext === false) {
        reject(new Error("WebRTC доступен только при открытии приложения через HTTPS или localhost."));
        return;
      }

      let attempt = 0;

      const openAttempt = () => {
        attempt += 1;
        let peer;
        let settled = false;
        let openTimeout = null;

        const finish = (callback, value) => {
          if (settled) return;
          settled = true;
          if (openTimeout) window.clearTimeout(openTimeout);
          callback(value);
        };

        const failAttempt = (error) => {
          if (settled) return;
          settled = true;
          if (openTimeout) window.clearTimeout(openTimeout);
          try { peer?.destroy(); } catch {}

          // PeerJS может потерять WebSocket ещё до первого события "open".
          // В таком состоянии текущий Peer уже нельзя восстановить через
          // reconnect(), поэтому создаём новый объект и повторяем вход.
          const retryable =
            error?.code === "PEER_OPEN_TIMEOUT" ||
            ["network", "socket-error", "socket-closed"].includes(error?.type);

          if (retryable && attempt < PEER_OPEN_MAX_ATTEMPTS) {
            const delay = PEER_OPEN_RETRY_DELAYS_MS[attempt - 1] || 3000;
            window.setTimeout(openAttempt, delay);
            return;
          }

          reject(error);
        };

        try {
          peer = peerId ? new Peer(peerId, PEER_OPTIONS) : new Peer(PEER_OPTIONS);
        } catch (error) {
          failAttempt(error);
          return;
        }

        openTimeout = window.setTimeout(() => {
          const error = new Error(
            "Не удалось подключиться к серверу сигнализации PeerJS Cloud (0.peerjs.com:443). Проверьте доступность этого адреса в вашей сети."
          );
          error.code = "PEER_OPEN_TIMEOUT";
          failAttempt(error);
        }, PEER_OPEN_TIMEOUT_MS);

        peer.on("open", () => finish(resolve, peer));
        peer.on("error", (error) => {
          if (!settled) {
            failAttempt(error);
            return;
          }
          this.onError(error);
          if (this.peer === peer && !this.isHost && !this.intentionalClose) {
            this._setStatus(false);
            this._scheduleReconnect();
          }
        });
        peer.on("disconnected", () => {
          if (this.peer === peer && !this.intentionalClose) {
            try { peer.reconnect(); } catch (error) { this.onError(error); }
          }
        });
      };

      openAttempt();
    });
  }

  _attachHostPeer(peer) {
    peer.on("connection", (connection) => {
      connection.on("data", (message) => this._handleHostMessage(connection, message));
      connection.on("close", () => {
        const token = connection.__randomBuildToken;
        if (token && this.hostConnections.get(token) === connection) {
          this.hostConnections.delete(token);
        }
      });
      connection.on("error", (error) => this.onError(error));
    });
  }

  _reply(connection, message, ok, error = "") {
    this._send(connection, {
      type: "request-result",
      requestId: message.requestId || "",
      ok,
      error,
      room: publicRoom(this.room),
    });
  }

  _handleHostMessage(connection, message) {
    if (!message || typeof message !== "object" || !this.room) return;

    if (message.type === "join-request") {
      const token = String(message.token || "").slice(0, 128);
      const nickname = normaliseNickname(message.nickname);
      if (!token || !nickname) {
        this._send(connection, {
          type: "join-rejected",
          error: "Введите корректный ник для подключения к комнате.",
        });
        return;
      }

      const existing = getPlayerByToken(this.room, token);
      const duplicateNickname = Object.values(this.room.players).some(
        (player) => player && player.token !== token && player.nickname.toLocaleLowerCase() === nickname.toLocaleLowerCase()
      );
      if (duplicateNickname) {
        this._send(connection, {
          type: "join-rejected",
          error: "Игрок с таким ником уже находится в этой комнате.",
        });
        return;
      }

      let slot;
      let player;
      if (existing) {
        slot = existing.slot;
        if (slot === 1 || token === this.room.hostToken) {
          this._send(connection, { type: "join-rejected", error: "Сессия создателя комнаты уже активна." });
          return;
        }
        player = existing.player;
        player.nickname = nickname;
        // При повторном подключении локальное состояние игрока синхронизируется
        // с его сохранённым браузером, если связь была потеряна во время обновления.
        player.stats = normaliseStats(message.stats ?? player.stats);
        player.lifetimeStats = normaliseLifetimeStats(message.lifetimeStats ?? player.lifetimeStats);
      } else {
        const freeSlot = [1, 2, 3].find((number) => !this.room.players[String(number)]);
        if (!freeSlot) {
          this._send(connection, {
            type: "join-rejected",
            error: "Команда уже заполнена. Максимум — 3 игрока.",
          });
          return;
        }
        slot = freeSlot;
        player = makePlayer(slot, token, nickname, message.stats, message.lifetimeStats);
        this.room.players[String(slot)] = player;
      }

      const previousConnection = this.hostConnections.get(token);
      if (previousConnection && previousConnection !== connection) {
        try { previousConnection.close(); } catch {}
      }

      connection.__randomBuildToken = token;
      this.hostConnections.set(token, connection);
      this._saveHostRoom();
      this._emitRoom();
      this._send(connection, {
        type: "join-accepted",
        session: {
          token,
          transport: "peerjs",
          nickname: player.nickname,
          slot,
          roomCode: this.room.code,
          isHost: false,
        },
        room: publicRoom(this.room),
      });
      this._broadcastRoom();
      return;
    }

    const token = connection.__randomBuildToken;
    const found = getPlayerByToken(this.room, token);
    if (!found || found.slot === 1) return;

    if (message.type === "stats-update") {
      const stats = message.stats && typeof message.stats === "object"
        ? normaliseStats(message.stats)
        : null;
      if (!stats) {
        if (message.requestId) this._reply(connection, message, false, "Некорректные данные статистики.");
        return;
      }

      const previousLifetime = normaliseLifetimeStats(found.player.lifetimeStats);
      found.player.stats = stats;
      if (message.resetLifetime === true) {
        found.player.lifetimeStats = { kills: 0, money: 0, spent: 0 };
      } else {
        const delta = normaliseLifetimeStats(message.lifetimeDelta);
        found.player.lifetimeStats = {
          kills: previousLifetime.kills + delta.kills,
          money: previousLifetime.money + delta.money,
          spent: previousLifetime.spent + delta.spent,
        };
      }
      this._saveHostRoom();
      this._emitRoom();
      if (message.requestId) this._reply(connection, message, true);
      this._broadcastRoom();
      return;
    }

    if (message.type === "nickname-update") {
      const nickname = normaliseNickname(message.nickname);
      if (!nickname) {
        this._reply(connection, message, false, "Ник не может быть пустым.");
        return;
      }
      const duplicate = Object.values(this.room.players).some(
        (player) => player && player.token !== token && player.nickname.toLocaleLowerCase() === nickname.toLocaleLowerCase()
      );
      if (duplicate) {
        this._reply(connection, message, false, "Игрок с таким ником уже находится в этой комнате.");
        return;
      }
      found.player.nickname = nickname;
      this._saveHostRoom();
      this._emitRoom();
      this._reply(connection, message, true);
      this._broadcastRoom();
      return;
    }

    if (message.type === "leave-request") {
      delete this.room.players[String(found.slot)];
      this.hostConnections.delete(token);
      this._saveHostRoom();
      this._emitRoom();
      this._broadcastRoom();
      this._send(connection, {
        type: "leave-accepted",
        requestId: String(message.requestId || ""),
      });
      window.setTimeout(() => {
        try { connection.close(); } catch {}
      }, 150);
    }
  }

  _handleGuestMessage(message) {
    if (!message || typeof message !== "object") return;

    if (message.type === "room-update" && message.room) {
      this.room = message.room;
      this._emitRoom();
      return;
    }

    if (message.type === "request-result") {
      if (message.room) {
        this.room = message.room;
        this._emitRoom();
      }
      const pending = this.pendingRequests.get(message.requestId);
      if (!pending) return;
      this.pendingRequests.delete(message.requestId);
      clearTimeout(pending.timer);
      if (message.ok) pending.resolve(publicRoom(message.room || this.room));
      else pending.reject(new Error(message.error || "Не удалось выполнить действие в комнате."));
      return;
    }

    if (message.type === "leave-accepted") {
      const pending = this.pendingRequests.get(message.requestId);
      if (!pending) return;
      this.pendingRequests.delete(message.requestId);
      clearTimeout(pending.timer);
      pending.resolve(true);
      return;
    }

    if (message.type === "room-closed") {
      this._stopReconnect();
      this.intentionalClose = true;
      try { this.hostConnection?.close(); } catch {}
      try { this.peer?.destroy(); } catch {}
      this.hostConnection = null;
      this.peer = null;
      this.room = null;
      this.session = null;
      this.isHost = false;
      this.clientContext = null;
      this._setStatus(false);
      clearRoomStorage();
      this.onRoomClosed(message.reason || "Создатель комнаты закрыл её.");
    }
  }

  _bindGuestConnection(connection) {
    this.hostConnection = connection;
    connection.on("close", () => {
      if (this.hostConnection !== connection || this.intentionalClose) return;
      this.hostConnection = null;
      this._setStatus(false);
      this._scheduleReconnect();
    });
    connection.on("error", (error) => {
      this.onError(error);
      if (this.hostConnection === connection && !this.intentionalClose) {
        this.hostConnection = null;
        this._setStatus(false);
        this._scheduleReconnect();
      }
    });
  }

  _connectUsingPeer(peer, context, timeoutMs = JOIN_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let accepted = false;
      let connection;
      const timeout = window.setTimeout(() => {
        finish(reject, new Error("PeerJS Cloud доступен, но WebRTC-соединение с хостом не установилось за отведённое время. Проверьте, что хост держит комнату открытой; если он подключён, вероятна проблема с прохождением WebRTC/STUN/TURN через сеть."));
        try { connection?.close(); } catch {}
      }, timeoutMs);

      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeout);
        callback(value);
      };

      try {
        connection = peer.connect(peerIdFromRoomCode(context.roomCode), { reliable: true });
      } catch (error) {
        finish(reject, error);
        return;
      }

      connection.on("open", () => {
        this._send(connection, {
          type: "join-request",
          token: context.token,
          nickname: context.nickname,
          stats: normaliseStats(context.stats),
          lifetimeStats: normaliseLifetimeStats(context.lifetimeStats),
        });
      });

      connection.on("data", (message) => {
        if (!accepted) {
          if (message?.type === "join-rejected") {
            finish(reject, new Error(message.error || "Хост отклонил подключение."));
            try { connection.close(); } catch {}
            return;
          }
          if (message?.type !== "join-accepted") return;
          accepted = true;
          finish(resolve, {
            connection,
            session: message.session,
            room: message.room,
          });
          return;
        }
        this._handleGuestMessage(message);
      });

      connection.on("error", (error) => {
        if (!accepted) finish(reject, error);
        else this.onError(error);
      });
      connection.on("close", () => {
        if (!accepted) {
          finish(reject, new Error("Соединение с хостом было закрыто до завершения подключения."));
          return;
        }
        if (this.hostConnection === connection && !this.intentionalClose) {
          this.hostConnection = null;
          this._setStatus(false);
          this._scheduleReconnect();
        }
      });
    });
  }

  _scheduleReconnect() {
    if (this.intentionalClose || this.isHost || !this.session || !this.clientContext || this.reconnectTimer) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this._attemptReconnect();
    }, RECONNECT_DELAY_MS);
  }

  _stopReconnect() {
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectInProgress = false;
  }

  _requestLeave(connection = this.hostConnection) {
    if (!isOpenConnection(connection)) return Promise.resolve(false);

    const requestId = createToken();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.pendingRequests.delete(requestId);
        resolve(false);
      }, 1000);

      this.pendingRequests.set(requestId, {
        resolve: () => resolve(true),
        reject: () => resolve(false),
        timer,
      });

      if (!this._send(connection, { type: "leave-request", requestId })) {
        window.clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        resolve(false);
      }
    });
  }

  async _attemptReconnect() {
    if (
      this.intentionalClose || this.isHost || !this.session || !this.clientContext ||
      this.reconnectInProgress || isOpenConnection(this.hostConnection)
    ) return;

    this.reconnectInProgress = true;
    try {
      if (!this.peer || this.peer.destroyed) {
        this.peer = await this._openPeer();
      }
      const result = await this._connectUsingPeer(this.peer, this.clientContext, JOIN_TIMEOUT_MS);
      if (this.intentionalClose || this.isHost) {
        try { result.connection.close(); } catch {}
        return;
      }
      if (!isOpenConnection(result.connection)) {
        throw new Error("Соединение с хостом закрылось во время восстановления.");
      }
      this.session = result.session || this.session;
      this.room = result.room || this.room;
      this._bindGuestConnection(result.connection);
      this._emitRoom();
      this._setStatus(true);
    } catch (error) {
      this.onError(error);
      this._setStatus(false);
    } finally {
      this.reconnectInProgress = false;
      if (!isOpenConnection(this.hostConnection)) this._scheduleReconnect();
    }
  }

  _disposeCurrentRoom() {
    this.intentionalClose = true;
    this._stopReconnect();

    if (this.isHost && this.room) {
      const connections = [...this.hostConnections.values()];
      this._broadcast({ type: "room-closed", reason: "Создатель комнаты закрыл её." });
      try { localStorage.removeItem(HOSTED_ROOM_STORAGE_KEY); } catch {}
      this.hostConnections.clear();
      const peer = this.peer;
      if (connections.length) {
        window.setTimeout(() => {
          for (const connection of connections) {
            try { connection.close(); } catch {}
          }
          try { peer?.destroy(); } catch {}
        }, 250);
      } else {
        try { peer?.destroy(); } catch {}
      }
    } else {
      try { this.hostConnection?.close(); } catch {}
      try { this.peer?.destroy(); } catch {}
    }

    this.peer = null;
    this.hostConnection = null;
    this.room = null;
    this.session = null;
    this.isHost = false;
    this.clientContext = null;
    this.pendingRequests.forEach((pending) => {
      clearTimeout(pending.timer);
      pending.reject(new Error("Подключение к комнате закрыто."));
    });
    this.pendingRequests.clear();
  }

  async createRoom({ nickname, stats, lifetimeStats }) {
    const safeNickname = normaliseNickname(nickname);
    if (!safeNickname) throw new Error("Ник не может быть пустым.");

    let peer = null;
    let roomCode = "";
    let lastError = null;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      roomCode = generateRoomCode();
      try {
        peer = await this._openPeer(peerIdFromRoomCode(roomCode));
        break;
      } catch (error) {
        lastError = error;
        if (error?.type !== "unavailable-id") throw error;
      }
    }
    if (!peer) {
      throw lastError || new Error("Не удалось подобрать свободный код комнаты.");
    }

    if (!this.isHost && this.hostConnection) await this._requestLeave();
    this._disposeCurrentRoom();
    this.intentionalClose = false;
    this.peer = peer;
    this.isHost = true;

    const token = createToken();
    this.session = {
      token,
      transport: "peerjs",
      nickname: safeNickname,
      slot: 1,
      roomCode,
      isHost: true,
    };
    this.room = {
      code: roomCode,
      peerId: peerIdFromRoomCode(roomCode),
      hostToken: token,
      players: {
        "1": makePlayer(1, token, safeNickname, stats, lifetimeStats),
      },
      maxPlayers: MAX_ROOM_PLAYERS,
    };

    this._attachHostPeer(peer);
    this._saveHostRoom();
    this._emitRoom();
    this._setStatus(true);
    return { session: { ...this.session }, room: publicRoom(this.room) };
  }

  async restoreHost(savedRoom, savedSession, stats, lifetimeStats) {
    const room = normaliseStoredRoom(savedRoom);
    if (!room || !savedSession?.token || savedSession.token !== room.hostToken) {
      throw new Error("Сохранённая комната хоста не найдена. Создайте новую комнату.");
    }

    const host = room.players["1"];
    host.stats = normaliseStats(stats ?? host.stats);
    host.lifetimeStats = normaliseLifetimeStats(lifetimeStats ?? host.lifetimeStats);
    const peer = await this._openPeer(room.peerId);

    if (!this.isHost && this.hostConnection) await this._requestLeave();
    this._disposeCurrentRoom();
    this.intentionalClose = false;
    this.peer = peer;
    this.isHost = true;
    this.room = room;
    this.session = {
      token: room.hostToken,
      transport: "peerjs",
      nickname: host.nickname,
      slot: 1,
      roomCode: room.code,
      isHost: true,
    };
    this._attachHostPeer(peer);
    this._saveHostRoom();
    this._emitRoom();
    this._setStatus(true);
    return { session: { ...this.session }, room: publicRoom(this.room) };
  }

  async joinRoom({ roomCode, nickname, token, stats, lifetimeStats }) {
    const safeCode = String(roomCode || "").trim().toUpperCase();
    const safeNickname = normaliseNickname(nickname);
    if (!/^RB-[A-HJ-NP-Z2-9]{5}$/.test(safeCode)) {
      throw new Error("Ключ комнаты должен иметь формат RB-XXXXX.");
    }
    if (!safeNickname) throw new Error("Ник не может быть пустым.");

    const playerToken = String(token || createToken());
    const context = {
      roomCode: safeCode,
      nickname: safeNickname,
      token: playerToken,
      stats: normaliseStats(stats),
      lifetimeStats: normaliseLifetimeStats(lifetimeStats),
    };

    const peer = await this._openPeer();
    try {
      const result = await this._connectUsingPeer(peer, context);
      if (!isOpenConnection(result.connection)) {
        throw new Error("Соединение с хостом закрылось до завершения подключения.");
      }
      if (!this.isHost && this.hostConnection) await this._requestLeave();
      this._disposeCurrentRoom();
      this.intentionalClose = false;
      this.peer = peer;
      this.isHost = false;
      this.session = {
        token: playerToken,
        transport: "peerjs",
        nickname: result.session?.nickname || safeNickname,
        slot: Number(result.session?.slot) || 0,
        roomCode: safeCode,
        isHost: false,
      };
      this.room = result.room || null;
      this.clientContext = context;
      this._bindGuestConnection(result.connection);
      this._emitRoom();
      this._setStatus(true);
      return { session: { ...this.session }, room: publicRoom(this.room) };
    } catch (error) {
      try { peer.destroy(); } catch {}
      throw error;
    }
  }

  async restoreGuest({ session, nickname, stats, lifetimeStats }) {
    if (!session?.token || !session?.roomCode) {
      throw new Error("Сохранённая сессия комнаты неполная.");
    }
    const context = {
      roomCode: String(session.roomCode).trim().toUpperCase(),
      nickname: normaliseNickname(nickname || session.nickname),
      token: session.token,
      stats: normaliseStats(stats),
      lifetimeStats: normaliseLifetimeStats(lifetimeStats),
    };
    this.intentionalClose = false;
    this.isHost = false;
    this.session = { ...session, transport: "peerjs", nickname: context.nickname, isHost: false };
    this.clientContext = context;
    try {
      this.peer = await this._openPeer();
      const result = await this._connectUsingPeer(this.peer, context);
      if (!isOpenConnection(result.connection)) {
        throw new Error("Соединение с хостом закрылось во время восстановления.");
      }
      this.session = {
        ...this.session,
        ...result.session,
        token: context.token,
        transport: "peerjs",
        roomCode: context.roomCode,
        isHost: false,
      };
      this.room = result.room || null;
      this._bindGuestConnection(result.connection);
      this._emitRoom();
      this._setStatus(true);
      return { session: { ...this.session }, room: publicRoom(this.room), connected: true };
    } catch (error) {
      this.onError(error);
      try { this.peer?.destroy(); } catch {}
      this.peer = null;
      this._setStatus(false);
      this._scheduleReconnect();
      return { session: { ...this.session }, room: null, connected: false };
    }
  }

  updateStats(stats, lifetimeDelta = {}, options = {}) {
    if (!this.session) return;
    const payload = {
      type: "stats-update",
      stats: normaliseStats(stats),
      lifetimeDelta: normaliseLifetimeStats(lifetimeDelta),
      resetLifetime: Boolean(options.resetLifetime),
    };

    if (this.isHost) {
      if (!this.room) return;
      const found = getPlayerByToken(this.room, this.session.token);
      if (!found) return;
      found.player.stats = payload.stats;
      if (payload.resetLifetime) {
        found.player.lifetimeStats = { kills: 0, money: 0, spent: 0 };
      } else {
        const previous = normaliseLifetimeStats(found.player.lifetimeStats);
        found.player.lifetimeStats = {
          kills: previous.kills + payload.lifetimeDelta.kills,
          money: previous.money + payload.lifetimeDelta.money,
          spent: previous.spent + payload.lifetimeDelta.spent,
        };
      }
      this._saveHostRoom();
      this._emitRoom();
      this._broadcastRoom();
      return;
    }

    if (this.clientContext) {
      const previous = normaliseLifetimeStats(this.clientContext.lifetimeStats);
      this.clientContext = {
        ...this.clientContext,
        stats: payload.stats,
        lifetimeStats: payload.resetLifetime
          ? { kills: 0, money: 0, spent: 0 }
          : {
              kills: previous.kills + payload.lifetimeDelta.kills,
              money: previous.money + payload.lifetimeDelta.money,
              spent: previous.spent + payload.lifetimeDelta.spent,
            },
      };
    }
    this._send(this.hostConnection, payload);
  }

  async updateNickname(nickname) {
    const safeNickname = normaliseNickname(nickname);
    if (!safeNickname) throw new Error("Ник не может быть пустым.");
    if (!this.session || !this.room) throw new Error("Вы не подключены к комнате.");

    if (this.isHost) {
      const duplicate = Object.values(this.room.players).some(
        (player) => player && player.token !== this.session.token && player.nickname.toLocaleLowerCase() === safeNickname.toLocaleLowerCase()
      );
      if (duplicate) throw new Error("Игрок с таким ником уже находится в этой комнате.");
      const found = getPlayerByToken(this.room, this.session.token);
      if (!found) throw new Error("Сессия игрока не найдена.");
      found.player.nickname = safeNickname;
      this.session.nickname = safeNickname;
      this._saveHostRoom();
      this._emitRoom();
      this._broadcastRoom();
      return publicRoom(this.room);
    }

    if (!isOpenConnection(this.hostConnection)) {
      throw new Error("Нет соединения с хостом. Изменение ника не отправлено.");
    }

    const requestId = createToken();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new Error("Хост не подтвердил изменение ника."));
      }, 10000);
      this.pendingRequests.set(requestId, {
        resolve: (room) => {
          if (this.session) this.session.nickname = safeNickname;
          if (this.clientContext) this.clientContext.nickname = safeNickname;
          resolve(room);
        },
        reject,
        timer,
      });
      if (!this._send(this.hostConnection, {
        type: "nickname-update",
        requestId,
        nickname: safeNickname,
      })) {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(new Error("Не удалось отправить изменение ника хосту."));
      }
    });
  }

  async leaveRoom() {
    if (!this.session) return;
    if (!this.isHost && this.hostConnection) await this._requestLeave();
    this._disposeCurrentRoom();
    clearRoomStorage();
    this._setStatus(false);
    this.onRoomUpdate(null);
  }
}
