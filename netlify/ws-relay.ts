import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

export interface WsRelayInput {
  url?: unknown;
  origin?: unknown;
  message?: unknown;
  messageBase64?: unknown;
  binary?: unknown;
  waitMs?: unknown;
  sessionId?: unknown;
}

export interface WsRelayMessage {
  data?: string;
  base64?: string;
}

export interface WsRelayResult {
  ok: boolean;
  opened?: boolean;
  status?: number;
  messages?: WsRelayMessage[];
  error?: string;
  sessionId?: string;
  reused?: boolean;
  socketOpened?: boolean;
  closed?: boolean;
}

const WS_TIMEOUT_MS = 9_000;
const MAX_MESSAGE_BYTES = 1_000_000;
const MAX_MESSAGES = 24;
const MAX_INBOX = 100;
const SESSION_IDLE_MS = 30_000;
const MAX_SESSIONS = 32;

interface WsSession {
  id: string;
  url: string;
  pageOrigin: string;
  socket: net.Socket | tls.TLSSocket;
  handshakeDone: boolean;
  closed: boolean;
  frameBuffer: Buffer;
  fragments: Buffer[];
  fragmentOpcode: number;
  messages: WsRelayMessage[];
  waiters: Set<() => void>;
  lastUsed: number;
  keepalive?: ReturnType<typeof setInterval>;
}

const globalStore = globalThis as unknown as { __wmWsSessions?: Map<string, WsSession> };
const sessions: Map<string, WsSession> = globalStore.__wmWsSessions ?? new Map<string, WsSession>();
globalStore.__wmWsSessions = sessions;

function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (host === '::1' || host.startsWith('[') || host.endsWith('.internal')) return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.').map(Number);
    if (parts.some((part) => !Number.isFinite(part) || part < 0 || part > 255)) return false;
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return false;
    if (parts[0] === 169 && parts[1] === 254) return false;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
    if (parts[0] === 192 && parts[1] === 168) return false;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return false;
  }
  return true;
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = crypto.randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

function base64ToBytes(value: string): Buffer | null {
  if (!value || value.length > Math.ceil((MAX_MESSAGE_BYTES * 4) / 3) + 16) return null;
  try {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length > MAX_MESSAGE_BYTES) return null;
    return bytes;
  } catch {
    return null;
  }
}

function wakeSession(session: WsSession): void {
  const waiters = [...session.waiters];
  session.waiters.clear();
  for (const waiter of waiters) waiter();
}

function closeSession(session: WsSession): void {
  if (session.closed) return;
  session.closed = true;
  if (session.keepalive) {
    clearInterval(session.keepalive);
    session.keepalive = undefined;
  }
  if (sessions.get(session.id) === session) sessions.delete(session.id);
  try {
    session.socket.destroy();
  } catch {
    // The socket may already be closed.
  }
  wakeSession(session);
}

function pruneSessions(): void {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.closed || now - session.lastUsed > SESSION_IDLE_MS) {
      if (!session.closed) closeSession(session);
      else sessions.delete(id);
    }
  }
  if (sessions.size < MAX_SESSIONS) return;
  const oldest = [...sessions.values()].sort((a, b) => a.lastUsed - b.lastUsed);
  while (sessions.size >= MAX_SESSIONS && oldest.length > 0) {
    const victim = oldest.shift();
    if (victim) closeSession(victim);
  }
}

function dispatchMessage(session: WsSession, message: WsRelayMessage): void {
  session.lastUsed = Date.now();
  session.messages.push(message);
  if (session.messages.length > MAX_INBOX) session.messages.splice(0, session.messages.length - MAX_INBOX);
  if (session.messages.length >= MAX_MESSAGES) wakeSession(session);
}

function handleFrames(session: WsSession): void {
  while (session.frameBuffer.length >= 2) {
    const b0 = session.frameBuffer[0];
    const b1 = session.frameBuffer[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (session.frameBuffer.length < 4) return;
      length = session.frameBuffer.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (session.frameBuffer.length < 10) return;
      const big = session.frameBuffer.readBigUInt64BE(2);
      if (big > BigInt(MAX_MESSAGE_BYTES)) {
        closeSession(session);
        return;
      }
      length = Number(big);
      offset = 10;
    }
    let maskKey: Buffer | null = null;
    if (masked) {
      if (session.frameBuffer.length < offset + 4) return;
      maskKey = session.frameBuffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (session.frameBuffer.length < offset + length) return;
    let payload = session.frameBuffer.subarray(offset, offset + length);
    session.frameBuffer = session.frameBuffer.subarray(offset + length);
    if (maskKey) {
      const unmasked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i += 1) unmasked[i] = payload[i] ^ maskKey[i % 4];
      payload = unmasked;
    }
    if (opcode === 8) {
      try {
        session.socket.write(encodeClientFrame(8, Buffer.alloc(0)));
      } catch {
        // The peer may already be closing.
      }
      closeSession(session);
      return;
    }
    if (opcode === 9) {
      try {
        session.socket.write(encodeClientFrame(10, payload));
      } catch {
        // Ignore a failed pong.
      }
      continue;
    }
    if (opcode === 10) continue;
    if (opcode === 1 || opcode === 2) {
      if (!fin) {
        session.fragmentOpcode = opcode;
        session.fragments = [Buffer.from(payload)];
        continue;
      }
      if (opcode === 1) dispatchMessage(session, { data: payload.toString('utf8') });
      else dispatchMessage(session, { base64: payload.toString('base64') });
    } else if (opcode === 0) {
      if (!fin) {
        session.fragments.push(Buffer.from(payload));
        continue;
      }
      const full = Buffer.concat([...session.fragments, payload]);
      session.fragments = [];
      if (session.fragmentOpcode === 1) dispatchMessage(session, { data: full.toString('utf8') });
      else dispatchMessage(session, { base64: full.toString('base64') });
    }
  }
}

function openSession(
  id: string,
  parsed: URL,
  pageOrigin: string,
  secure: boolean,
  host: string,
  port: number,
): Promise<{ session?: WsSession; error?: WsRelayResult }> {
  return new Promise((resolve) => {
    let settled = false;
    let headerBuffer = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const socket = secure
      ? tls.connect({
          host,
          port,
          servername: host,
          ALPNProtocols: ['http/1.1'],
          rejectUnauthorized: true,
        })
      : net.connect({ host, port });
    const session: WsSession = {
      id,
      url: parsed.href,
      pageOrigin,
      socket,
      handshakeDone: false,
      closed: false,
      frameBuffer: Buffer.alloc(0),
      fragments: [],
      fragmentOpcode: 0,
      messages: [],
      waiters: new Set(),
      lastUsed: Date.now(),
    };
    const fail = (error: WsRelayResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      session.closed = true;
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
      resolve({ error });
    };
    timer = setTimeout(() => fail({ ok: false, error: 'connect-timeout' }), WS_TIMEOUT_MS);

    socket.on(secure ? 'secureConnect' : 'connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${parsed.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Origin: ${pageOrigin}`,
        'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language: en-US,en;q=0.9',
        'Cache-Control: no-cache',
        '',
        '',
      ];
      try {
        socket.write(lines.join('\r\n'));
      } catch {
        fail({ ok: false, error: 'write-failed' });
      }
    });

    socket.on('data', (chunk: Buffer) => {
      if (session.closed) return;
      if (!session.handshakeDone) {
        headerBuffer = Buffer.concat([headerBuffer, chunk]);
        if (headerBuffer.length > 64_000) {
          fail({ ok: false, error: 'handshake-too-large' });
          return;
        }
        const split = headerBuffer.indexOf('\r\n\r\n');
        if (split < 0) return;
        const headerText = headerBuffer.subarray(0, split).toString('latin1');
        const rest = headerBuffer.subarray(split + 4);
        const statusLine = headerText.split('\r\n')[0] || '';
        const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine);
        const status = match ? Number(match[1]) : 0;
        if (status !== 101) {
          fail({ ok: false, status, error: 'handshake' });
          return;
        }
        session.handshakeDone = true;
        headerBuffer = Buffer.alloc(0);
        session.frameBuffer = Buffer.concat([session.frameBuffer, rest]);
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        session.lastUsed = Date.now();
        sessions.set(id, session);
        // Keep the upstream WebSocket warm while this serverless instance
        // stays alive, so a page opened later on the same instance can reuse it.
        session.keepalive = setInterval(() => {
          if (session.closed) return;
          if (Date.now() - session.lastUsed > SESSION_IDLE_MS) {
            closeSession(session);
            return;
          }
          try {
            session.socket.write(encodeClientFrame(9, Buffer.alloc(0)));
          } catch {
            closeSession(session);
          }
        }, 10_000);
        session.keepalive.unref?.();
        resolve({ session });
        if (session.frameBuffer.length > 0) handleFrames(session);
        return;
      }
      session.frameBuffer = Buffer.concat([session.frameBuffer, chunk]);
      if (session.frameBuffer.length > MAX_MESSAGE_BYTES * 2) {
        closeSession(session);
        return;
      }
      handleFrames(session);
    });

    socket.on('error', (error) => {
      const message = error instanceof Error ? error.message.slice(0, 80) : 'socket-error';
      if (!settled) {
        fail({ ok: false, error: message });
      } else {
        closeSession(session);
      }
    });
    socket.on('close', () => {
      if (!settled) {
        fail({ ok: false, error: 'closed' });
      } else {
        closeSession(session);
      }
    });
  });
}

function waitForMessages(session: WsSession, waitMs: number): Promise<WsRelayMessage[]> {
  if (session.messages.length > 0) {
    const immediate = session.messages.splice(0, MAX_MESSAGES);
    return Promise.resolve(immediate);
  }
  if (session.closed) return Promise.resolve([]);
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      session.waiters.delete(finish);
      resolve(session.messages.splice(0, MAX_MESSAGES));
    };
    const timer = setTimeout(finish, Math.max(50, waitMs));
    session.waiters.add(finish);
  });
}

export async function relayWebSocket(input: WsRelayInput): Promise<WsRelayResult> {
  const rawUrl = typeof input.url === 'string' ? input.url.trim() : '';
  if (!rawUrl || rawUrl.length > 4096) return { ok: false, error: 'invalid-url' };
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid-url' };
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return { ok: false, error: 'invalid-url' };
  if (!isPublicHost(parsed.hostname)) return { ok: false, error: 'invalid-url' };
  const secure = parsed.protocol === 'wss:';
  const host = parsed.hostname;
  const port = Number(parsed.port || (secure ? 443 : 80));
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return { ok: false, error: 'invalid-url' };

  const pageOrigin =
    typeof input.origin === 'string' && input.origin.length <= 300 && /^https?:\/\//i.test(input.origin)
      ? input.origin
      : `https://${host}`;

  const message = typeof input.message === 'string' ? input.message : '';
  const messageBase64 = typeof input.messageBase64 === 'string' ? input.messageBase64 : '';
  const binary = input.binary === true;
  if (message.length > MAX_MESSAGE_BYTES) return { ok: false, error: 'too-large' };
  let sendPayload: Buffer | null = null;
  if (messageBase64) {
    sendPayload = base64ToBytes(messageBase64);
    if (!sendPayload) return { ok: false, error: 'too-large' };
  } else if (message) {
    sendPayload = Buffer.from(message, 'utf8');
  }
  const requestedWait = Number(input.waitMs);
  const waitMs = Number.isFinite(requestedWait) && requestedWait > 0 ? Math.min(4_000, Math.max(50, requestedWait)) : sendPayload ? 900 : 300;

  pruneSessions();
  const key = crypto
    .createHash('sha1')
    .update(`${pageOrigin}|${parsed.origin}|${parsed.pathname}${parsed.search}`)
    .digest('hex')
    .slice(0, 24);
  const providedSession = typeof input.sessionId === 'string' ? input.sessionId.slice(0, 80) : '';
  let session: WsSession | undefined;
  if (providedSession) {
    const candidate = sessions.get(providedSession);
    if (candidate && candidate.url === parsed.href && candidate.pageOrigin === pageOrigin && !candidate.closed) {
      session = candidate;
    }
  }
  if (!session) {
    const candidate = sessions.get(key);
    if (candidate && candidate.url === parsed.href && candidate.pageOrigin === pageOrigin && !candidate.closed) {
      session = candidate;
    }
  }
  const reused = Boolean(session);
  if (!session) {
    const opened = await openSession(key, parsed, pageOrigin, secure, host, port);
    if (!opened.session) return { ...(opened.error ?? { ok: false, error: 'connect-failed' }), reused: false, socketOpened: false };
    session = opened.session;
  }
  session.lastUsed = Date.now();

  let sendFailed = false;
  if (sendPayload) {
    try {
      session.socket.write(encodeClientFrame(binary ? 2 : 1, sendPayload));
    } catch {
      sendFailed = true;
    }
  }
  if (sendFailed) {
    const failedId = session.id;
    closeSession(session);
    const retry = await openSession(key, parsed, pageOrigin, secure, host, port);
    if (!retry.session) return { ...(retry.error ?? { ok: false, error: 'send-failed' }), reused: false, socketOpened: false };
    session = retry.session;
    session.lastUsed = Date.now();
    try {
      session.socket.write(encodeClientFrame(binary ? 2 : 1, sendPayload as Buffer));
    } catch {
      closeSession(session);
      return { ok: false, error: 'send-failed', sessionId: failedId, reused: false, socketOpened: true };
    }
  }

  const messages = await waitForMessages(session, sendPayload ? waitMs : reused ? Math.min(waitMs, 250) : waitMs);
  return {
    ok: true,
    opened: true,
    messages,
    sessionId: session.id,
    reused,
    socketOpened: !reused,
    ...(session.closed ? { closed: true } : {}),
  };
}
