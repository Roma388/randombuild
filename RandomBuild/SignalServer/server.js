'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const HOST = process.env.SIGNAL_HOST || '0.0.0.0';
const PORT = Number(process.env.SIGNAL_PORT || (process.env.TLS_CERT_PATH ? 443 : 3100));
const PATH = process.env.SIGNAL_PATH || '/ws';
const TURN_PUBLIC_HOST = (process.env.TURN_PUBLIC_HOST || '').trim();
const TURN_SECRET = (process.env.TURN_SECRET || '').trim();
const TURN_PORT = Number(process.env.TURN_PORT || 3478);
const TURN_TLS_PORT = Number(process.env.TURN_TLS_PORT || 5349);
const MAX_PLAYERS = 3;
const ROOM_CODE_RE = /^RB-[A-HJ-NP-Z2-9]{5}$/;
const MAX_MESSAGE_BYTES = 64 * 1024;
const CLIENT_RATE_WINDOW_MS = 10_000;
const CLIENT_RATE_MAX = 100;

const allowedOrigins = new Set(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
);

const tlsCertPath = process.env.TLS_CERT_PATH;
const tlsKeyPath = process.env.TLS_KEY_PATH;
const signalBehindTlsProxy = process.env.SIGNAL_BEHIND_TLS_PROXY === 'true';

if (Boolean(tlsCertPath) !== Boolean(tlsKeyPath)) {
  throw new Error('TLS_CERT_PATH и TLS_KEY_PATH должны быть заданы вместе.');
}

if (process.env.NODE_ENV === 'production') {
  const hasNodeTls = tlsCertPath && fs.existsSync(tlsCertPath) && tlsKeyPath && fs.existsSync(tlsKeyPath);
  if (!hasNodeTls && !signalBehindTlsProxy) {
    throw new Error('Для production задайте TLS-сертификат Node.js или включите SIGNAL_BEHIND_TLS_PROXY=true (Nginx).');
  }
  if (!TURN_PUBLIC_HOST || !TURN_SECRET || TURN_SECRET.length < 32) {
    throw new Error('Для production задайте TURN_PUBLIC_HOST и TURN_SECRET длиной не менее 32 символов.');
  }
}

const rooms = new Map();
const clients = new Map();
const sockets = new Set();
const ipCounters = new Map();

class WebSocketConnection extends EventEmitter {
  constructor(socket, head = Buffer.alloc(0)) {
    super();
    this.socket = socket;
    this.readyState = OPEN;
    this.isAlive = true;
    this._buffer = Buffer.alloc(0);
    this._fragmentOpcode = 0;
    this._fragments = [];
    this._closedEmitted = false;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (error) => this.emit('error', error));
    socket.on('end', () => this._finishClose());
    socket.on('close', () => this._finishClose());

    if (head?.length) this._onData(head);
  }

  send(value) {
    if (this.readyState !== OPEN) throw new Error('WebSocket is not open');
    const payload = Buffer.from(String(value), 'utf8');
    if (payload.length > MAX_MESSAGE_BYTES) throw new Error('WebSocket message too large');
    this._writeFrame(0x1, payload);
  }

  ping() {
    if (this.readyState === OPEN) this._writeFrame(0x9, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= CLOSING) return;
    this.readyState = CLOSING;
    let reasonBuffer = Buffer.from(String(reason), 'utf8');
    if (reasonBuffer.length > 123) reasonBuffer = reasonBuffer.subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuffer.length);
    payload.writeUInt16BE(code, 0);
    reasonBuffer.copy(payload, 2);
    try {
      this._writeFrame(0x8, payload);
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
  }

  terminate() {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSING;
    this.socket.destroy();
  }

  _finishClose() {
    if (this._closedEmitted) return;
    this._closedEmitted = true;
    this.readyState = CLOSED;
    this.emit('close');
  }

  _writeFrame(opcode, payload) {
    const length = payload.length;
    let header;
    if (length <= 125) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length <= 0xffff) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
  }

  _protocolClose(code, reason) {
    this.close(code, reason);
  }

  _onData(chunk) {
    if (this.readyState !== OPEN || !chunk?.length) return;
    this._buffer = this._buffer.length
      ? Buffer.concat([this._buffer, chunk])
      : Buffer.from(chunk);

    while (this._buffer.length >= 2 && this.readyState === OPEN) {
      const first = this._buffer[0];
      const second = this._buffer[1];
      const fin = Boolean(first & 0x80);
      const opcode = first & 0x0f;
      const masked = Boolean(second & 0x80);
      const reserved = first & 0x70;

      if (reserved || !masked) {
        this._protocolClose(1002, 'Invalid WebSocket frame');
        return;
      }
      if (opcode >= 0x8 && !(first & 0x80)) {
        this._protocolClose(1002, 'Fragmented control frame');
        return;
      }

      let payloadLength = second & 0x7f;
      let offset = 2;

      if (payloadLength === 126) {
        if (this._buffer.length < 4) return;
        payloadLength = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (this._buffer.length < 10) return;
        const wideLength = this._buffer.readBigUInt64BE(2);
        if (wideLength > BigInt(Number.MAX_SAFE_INTEGER)) {
          this._protocolClose(1009, 'Message too large');
          return;
        }
        payloadLength = Number(wideLength);
        offset = 10;
      }

      if (opcode >= 0x8 && payloadLength > 125) {
        this._protocolClose(1002, 'Control frame too large');
        return;
      }
      if (payloadLength > MAX_MESSAGE_BYTES) {
        this._protocolClose(1009, 'Message too large');
        return;
      }
      if (this._buffer.length < offset + 4 + payloadLength) return;

      const mask = this._buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(this._buffer.subarray(offset, offset + payloadLength));
      this._buffer = this._buffer.subarray(offset + payloadLength);
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= mask[index & 3];
      }

      if (opcode === 0x8) {
        if (this.readyState === OPEN) {
          this.readyState = CLOSING;
          try { this._writeFrame(0x8, payload); } catch {}
          this.socket.end();
        }
        return;
      }
      if (opcode === 0x9) {
        this._writeFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        this.isAlive = true;
        this.emit('pong');
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this._fragmentOpcode) {
          this._protocolClose(1002, 'Unexpected data frame');
          return;
        }
        if (opcode === 0x2) {
          this._protocolClose(1003, 'Binary messages are not supported');
          return;
        }
        if (fin) {
          this.emit('message', payload);
        } else {
          this._fragmentOpcode = opcode;
          this._fragments = [payload];
        }
        continue;
      }

      if (opcode === 0x0) {
        if (!this._fragmentOpcode) {
          this._protocolClose(1002, 'Unexpected continuation frame');
          return;
        }
        this._fragments.push(payload);
        const combinedLength = this._fragments.reduce((sum, item) => sum + item.length, 0);
        if (combinedLength > MAX_MESSAGE_BYTES) {
          this._protocolClose(1009, 'Message too large');
          return;
        }
        if (fin) {
          const complete = Buffer.concat(this._fragments, combinedLength);
          this._fragments = [];
          this._fragmentOpcode = 0;
          this.emit('message', complete);
        }
        continue;
      }

      this._protocolClose(1002, 'Unknown WebSocket opcode');
      return;
    }
  }
}

function json(ws, message) {
  if (ws.readyState !== OPEN) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

function getIceServers(clientId) {
  if (!TURN_PUBLIC_HOST || !TURN_SECRET) return [];

  const expires = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
  const username = `${expires}:${clientId}`;
  const credential = crypto
    .createHmac('sha1', TURN_SECRET)
    .update(username)
    .digest('base64');

  const host = TURN_PUBLIC_HOST;
  return [
    { urls: [`stun:${host}:${TURN_PORT}`] },
    {
      urls: [
        `turn:${host}:${TURN_PORT}?transport=udp`,
        `turn:${host}:${TURN_PORT}?transport=tcp`,
      ],
      username,
      credential,
    },
    {
      urls: `turns:${host}:${TURN_TLS_PORT}?transport=tcp`,
      username,
      credential,
    },
  ];
}

function rateLimitAllows(ip) {
  const now = Date.now();
  const current = ipCounters.get(ip);
  if (!current || now - current.startedAt >= CLIENT_RATE_WINDOW_MS) {
    ipCounters.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  current.count += 1;
  return current.count <= CLIENT_RATE_MAX;
}

function originAllowed(origin) {
  if (!origin) return process.env.NODE_ENV !== 'production';
  if (allowedOrigins.has('*')) return true;
  if (allowedOrigins.size) return allowedOrigins.has(origin);
  if (process.env.NODE_ENV !== 'production') {
    return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  }
  return false;
}

function detachClient(ws) {
  if (ws.cleaned) return;
  ws.cleaned = true;

  if (ws.role === 'host' && ws.roomCode) {
    const room = rooms.get(ws.roomCode);
    if (room?.host === ws) {
      rooms.delete(ws.roomCode);
      for (const guest of room.guests.values()) {
        json(guest, { type: 'room-closed', reason: 'host-disconnected' });
        guest.role = null;
        guest.roomCode = null;
      }
    }
  } else if (ws.role === 'guest' && ws.roomCode) {
    const room = rooms.get(ws.roomCode);
    if (room?.guests.get(ws.clientId) === ws) {
      room.guests.delete(ws.clientId);
      json(room.host, { type: 'peer-left', peerId: ws.clientId });
    }
  }

  if (ws.clientId) clients.delete(ws.clientId);
  sockets.delete(ws);
}

function handleMessage(ws, raw) {
  if (raw.length > MAX_MESSAGE_BYTES) {
    json(ws, { type: 'protocol-error', error: 'Слишком большое сообщение.' });
    ws.close(1009, 'Message too large');
    return;
  }

  let message;
  try {
    message = JSON.parse(raw.toString('utf8'));
  } catch {
    json(ws, { type: 'protocol-error', error: 'Некорректный JSON.' });
    return;
  }

  if (!message || typeof message !== 'object' || Array.isArray(message)) return;

  switch (message.action) {
    case 'register': {
      if (ws.role) {
        json(ws, { type: 'register-error', code: 'already-registered', error: 'Соединение уже зарегистрировано.' });
        return;
      }
      const roomCode = String(message.roomCode || '').trim().toUpperCase();
      if (!ROOM_CODE_RE.test(roomCode)) {
        json(ws, { type: 'register-error', code: 'invalid-id', error: 'Неверный формат кода комнаты.' });
        return;
      }
      const existing = rooms.get(roomCode);
      if (existing && existing.host.readyState === OPEN) {
        json(ws, { type: 'register-error', code: 'unavailable-id', error: 'Этот код комнаты уже занят. Создайте комнату ещё раз.' });
        return;
      }
      if (existing) rooms.delete(roomCode);

      ws.role = 'host';
      ws.roomCode = roomCode;
      rooms.set(roomCode, { host: ws, guests: new Map(), createdAt: Date.now() });
      json(ws, { type: 'registered' });
      return;
    }

    case 'join': {
      if (ws.role) {
        json(ws, { type: 'join-error', error: 'Это соединение уже используется.' });
        return;
      }
      const roomCode = String(message.roomCode || '').trim().toUpperCase();
      if (!ROOM_CODE_RE.test(roomCode)) {
        json(ws, { type: 'join-error', error: 'Неверный формат кода комнаты.' });
        return;
      }
      const room = rooms.get(roomCode);
      if (!room || room.host.readyState !== OPEN) {
        if (room) rooms.delete(roomCode);
        json(ws, { type: 'join-error', error: 'Комната не найдена. Проверьте код и убедитесь, что хост находится в комнате.' });
        return;
      }
      if (room.guests.size >= MAX_PLAYERS - 1) {
        json(ws, { type: 'join-error', error: 'В комнате уже нет свободных мест.' });
        return;
      }

      ws.role = 'guest';
      ws.roomCode = roomCode;
      room.guests.set(ws.clientId, ws);

      // Host creates its RTCPeerConnection before the guest sends an offer.
      json(room.host, { type: 'incoming', peerId: ws.clientId });
      return;
    }

    case 'host-ready': {
      if (ws.role !== 'host' || !ws.roomCode) return;
      const room = rooms.get(ws.roomCode);
      const targetId = String(message.to || '');
      const guest = room?.guests.get(targetId);
      if (room?.host === ws && guest?.readyState === OPEN) {
        json(guest, { type: 'host-found', peerId: ws.clientId });
      }
      return;
    }

    case 'signal': {
      if (!ws.role || !ws.roomCode) return;
      const targetId = String(message.to || '');
      const target = clients.get(targetId);
      if (!target || target.readyState !== OPEN || target.roomCode !== ws.roomCode) return;
      const room = rooms.get(ws.roomCode);
      if (!room) return;

      const belongsToRoom = ws.role === 'host'
        ? room.guests.get(targetId) === target
        : room.host === target;
      if (!belongsToRoom) return;

      const payload = message.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;

      json(target, {
        type: 'signal',
        from: ws.clientId,
        payload,
      });

      if (payload.kind === 'close') {
        if (ws.role === 'guest') {
          room.guests.delete(ws.clientId);
          ws.role = null;
          ws.roomCode = null;
        } else if (ws.role === 'host') {
          room.guests.delete(targetId);
          target.role = null;
          target.roomCode = null;
        }
      }
      return;
    }

    case 'unregister': {
      if (ws.role !== 'host' || !ws.roomCode) return;
      const room = rooms.get(ws.roomCode);
      if (room?.host === ws) {
        rooms.delete(ws.roomCode);
        for (const guest of room.guests.values()) {
          json(guest, { type: 'room-closed', reason: 'host-closed' });
          guest.role = null;
          guest.roomCode = null;
        }
      }
      ws.role = null;
      ws.roomCode = null;
      return;
    }

    default:
      json(ws, { type: 'protocol-error', error: 'Неизвестная команда.' });
  }
}

const healthHandler = (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    const response = JSON.stringify({
      status: 'ok',
      service: 'randombuild-signaling',
      activeRooms: rooms.size,
      connectedClients: clients.size,
      turnConfigured: Boolean(TURN_PUBLIC_HOST && TURN_SECRET),
      timestamp: new Date().toISOString(),
    });
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(response),
      'cache-control': 'no-store',
    });
    res.end(response);
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
};

const server = tlsCertPath
  ? https.createServer({
      cert: fs.readFileSync(tlsCertPath),
      key: fs.readFileSync(tlsKeyPath),
      minVersion: 'TLSv1.2',
    }, healthHandler)
  : http.createServer(healthHandler);

server.on('upgrade', (request, socket, head) => {
  let requestUrl;
  try {
    requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  } catch {
    socket.destroy();
    return;
  }

  const origin = request.headers.origin || '';
  const upgrade = String(request.headers.upgrade || '').toLowerCase();
  const connectionHeader = String(request.headers.connection || '').toLowerCase();
  const websocketKey = request.headers['sec-websocket-key'];
  const websocketVersion = String(request.headers['sec-websocket-version'] || '');

  if (
    requestUrl.pathname !== PATH ||
    !originAllowed(origin) ||
    upgrade !== 'websocket' ||
    !connectionHeader.split(',').map((value) => value.trim()).includes('upgrade') ||
    !websocketKey ||
    websocketVersion !== '13'
  ) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  // Behind Nginx all TCP connections originate from loopback. Trust X-Real-IP
  // only in reverse-proxy mode, where the Node listener is bound to 127.0.0.1.
  const forwardedIp = signalBehindTlsProxy ? request.headers['x-real-ip'] : '';
  const ip = String(forwardedIp || request.socket.remoteAddress || 'unknown').trim();
  if (!rateLimitAllows(ip)) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const accept = crypto
    .createHash('sha1')
    .update(`${websocketKey}${WS_GUID}`)
    .digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n'));

  const ws = new WebSocketConnection(socket, head);
  ws.clientId = crypto.randomUUID();
  ws.role = null;
  ws.roomCode = null;
  ws.cleaned = false;
  clients.set(ws.clientId, ws);
  sockets.add(ws);

  ws.on('message', (raw) => handleMessage(ws, raw));
  ws.on('close', () => detachClient(ws));
  ws.on('error', () => detachClient(ws));
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  json(ws, {
    type: 'ready',
    clientId: ws.clientId,
    iceServers: getIceServers(ws.clientId),
  });
});

const heartbeat = setInterval(() => {
  for (const ws of sockets) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
  const cutoff = Date.now() - CLIENT_RATE_WINDOW_MS * 2;
  for (const [ip, counter] of ipCounters) {
    if (counter.startedAt < cutoff) ipCounters.delete(ip);
  }
}, 25_000);

server.listen(PORT, HOST, () => {
  console.log(`[RANDOMBUILD Signal] Listening on ${HOST}:${PORT}${PATH}`);
  console.log(`[RANDOMBUILD Signal] TLS: ${Boolean(tlsCertPath)}, TURN: ${Boolean(TURN_PUBLIC_HOST && TURN_SECRET)}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of sockets) {
    try { ws.close(1001, 'server shutdown'); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
