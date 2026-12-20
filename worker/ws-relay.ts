import { connect } from 'cloudflare:sockets';
import { isPublicHost } from './host';

// Cloudflare Worker port of netlify/ws-relay.ts. The API is a stateless POST
// relay: the page opens a socket, sends a message, and collects messages in a
// short wait window. Sessions are kept in the isolate while it stays warm, so
// a following request can reuse the same upstream WebSocket.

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
const MAX_HEADER_BYTES = 64_000;

interface SocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

interface WsSession {
  id: string;
  url: string;
  pageOrigin: string;
  socket: SocketLike;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  writer: WritableStreamDefaultWriter<Uint8Array>;
  closed: boolean;
  frameBuffer: Uint8Array;
  fragments: Uint8Array[];
  fragmentOpcode: number;
  messages: WsRelayMessage[];
  waiters: Set<() => void>;
  lastUsed: number;
  keepalive?: ReturnType<typeof setInterval>;
}

const globalStore = globalThis as unknown as { __wmWsSessions?: Map<string, WsSession> };
const sessions: Map<string, WsSession> = globalStore.__wmWsSessions ?? new Map<string, WsSession>();
globalStore.__wmWsSessions = sessions;

const textEncoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');
const latin1Decoder = new TextDecoder('latin1');

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const chunk = 32_768;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

function base64ToBytes(value: string): Uint8Array | null {
  if (!value || value.length > Math.ceil((MAX_MESSAGE_BYTES * 4) / 3) + 16) return null;
  try {
    const binary = atob(value);
    if (binary.length > MAX_MESSAGE_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.byteLength; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function encodeClientFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const mask = randomBytes(4);
  const len = payload.byteLength;
  let header: Uint8Array;
  if (len < 126) {
    header = new Uint8Array(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65_536) {
    header = new Uint8Array(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header[2] = (len >>> 8) & 0xff;
    header[3] = len & 0xff;
  } else {
    header = new Uint8Array(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    new DataView(header.buffer).setBigUint64(2, BigInt(len), false);
  }
  const masked = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3];
  return concatBytes(concatBytes(header, mask), masked);
}

function wakeSession(session: WsSession): void {
  const waiters = [...session.waiters];
  session.waiters.clear();
  for (const waiter of waiters) waiter();
}

function closeSession(session: WsSession): void {
  if (session.closed) return;
  session.closed = true;
  if (session.keepalive !== undefined) {
    clearInterval(session.keepalive);
    session.keepalive = undefined;
  }
  if (sessions.get(session.id) === session) sessions.delete(session.id);
  wakeSession(session);
  try {
    void session.reader.cancel().catch(() => {});
  } catch {
    // The reader may already be closed.
  }
  try {
    void session.writer.abort().catch(() => {});
  } catch {
    // The writer may already be closed.
  }
  try {
    void session.socket.close().catch(() => {});
  } catch {
    // The socket may already be closed.
  }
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

function sendFrame(session: WsSession, opcode: number, payload: Uint8Array): boolean {
  if (session.closed) return false;
  try {
    void session.writer.write(encodeClientFrame(opcode, payload)).catch(() => {
      closeSession(session);
    });
    return true;
  } catch {
    return false;
  }
}

function handleFrames(session: WsSession): void {
  while (session.frameBuffer.byteLength >= 2) {
    const buffer = session.frameBuffer;
    const b0 = buffer[0];
    const b1 = buffer[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.byteLength < 4) return;
      length = (buffer[2] << 8) | buffer[3];
      offset = 4;
    } else if (length === 127) {
      if (buffer.byteLength < 10) return;
      const big = new DataView(buffer.buffer, buffer.byteOffset + 2, 8).getBigUint64(0, false);
      if (big > BigInt(MAX_MESSAGE_BYTES)) {
        closeSession(session);
        return;
      }
      length = Number(big);
      offset = 10;
    }
    let maskKey: Uint8Array | null = null;
    if (masked) {
      if (buffer.byteLength < offset + 4) return;
      maskKey = buffer.subarray(offset, offset + 4);
      offset += 4;
    }
    if (buffer.byteLength < offset + length) return;
    let payload = buffer.subarray(offset, offset + length);
    session.frameBuffer = buffer.slice(offset + length);
    if (maskKey) {
      const unmasked = new Uint8Array(payload.byteLength);
      for (let i = 0; i < payload.byteLength; i += 1) unmasked[i] = payload[i] ^ maskKey[i & 3];
      payload = unmasked;
    }
    if (opcode === 8) {
      sendFrame(session, 8, new Uint8Array(0));
      closeSession(session);
      return;
    }
    if (opcode === 9) {
      sendFrame(session, 10, payload);
      continue;
    }
    if (opcode === 10) continue;
    if (opcode === 1 || opcode === 2) {
      if (!fin) {
        session.fragmentOpcode = opcode;
        session.fragments = [payload.slice()];
        continue;
      }
      if (opcode === 1) dispatchMessage(session, { data: utf8Decoder.decode(payload) });
      else dispatchMessage(session, { base64: bytesToBase64(payload) });
    } else if (opcode === 0) {
      if (!fin) {
        session.fragments.push(payload.slice());
        continue;
      }
      const full = concatBytes(concatBytes(new Uint8Array(0), session.fragments[0] ?? new Uint8Array(0)), payload);
      const merged = session.fragments.length > 1
        ? session.fragments.slice(1).reduce((acc, part) => concatBytes(acc, part), full)
        : full;
      session.fragments = [];
      if (session.fragmentOpcode === 1) dispatchMessage(session, { data: utf8Decoder.decode(merged) });
      else dispatchMessage(session, { base64: bytesToBase64(merged) });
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const socket = connect(
      { hostname: host, port },
      { secureTransport: secure ? 'on' : 'off' },
    ) as SocketLike;
    const reader = socket.readable.getReader();
    const writer = socket.writable.getWriter();
    const session: WsSession = {
      id,
      url: parsed.href,
      pageOrigin,
      socket,
      reader,
      writer,
      closed: false,
      frameBuffer: new Uint8Array(0),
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
        void reader.cancel().catch(() => {});
      } catch {
        // Already closed.
      }
      try {
        void writer.abort().catch(() => {});
      } catch {
        // Already closed.
      }
      try {
        void socket.close().catch(() => {});
      } catch {
        // Already closed.
      }
      resolve({ error });
    };

    timer = setTimeout(() => fail({ ok: false, error: 'connect-timeout' }), WS_TIMEOUT_MS);

    const key = bytesToBase64(randomBytes(16));
    const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
    const handshake = [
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
    ].join('\r\n');

    void (async () => {
      try {
        await writer.write(textEncoder.encode(handshake));
        let headerBuffer = new Uint8Array(0);
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            fail({ ok: false, error: 'closed' });
            return;
          }
          if (!value || value.byteLength === 0) continue;
          headerBuffer = concatBytes(headerBuffer, value);
          if (headerBuffer.byteLength > MAX_HEADER_BYTES) {
            fail({ ok: false, error: 'handshake-too-large' });
            return;
          }
          const split = findHeaderEnd(headerBuffer);
          if (split < 0) continue;
          const headerText = latin1Decoder.decode(headerBuffer.subarray(0, split));
          const rest = headerBuffer.slice(split + 4);
          const statusLine = headerText.split('\r\n')[0] || '';
          const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine);
          const status = match ? Number(match[1]) : 0;
          if (status !== 101) {
            fail({ ok: false, status, error: 'handshake' });
            return;
          }
          session.frameBuffer = rest;
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          session.lastUsed = Date.now();
          sessions.set(id, session);
          // Keep the upstream WebSocket warm while this isolate stays alive,
          // so a page opened later on the same isolate can reuse it.
          session.keepalive = setInterval(() => {
            if (session.closed) return;
            if (Date.now() - session.lastUsed > SESSION_IDLE_MS) {
              closeSession(session);
              return;
            }
            if (!sendFrame(session, 9, new Uint8Array(0))) closeSession(session);
          }, 10_000);
          resolve({ session });
          if (rest.byteLength > 0) handleFrames(session);
          break;
        }

        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            if (!session.closed) closeSession(session);
            return;
          }
          if (!value || value.byteLength === 0) continue;
          if (session.closed) continue;
          session.frameBuffer = concatBytes(session.frameBuffer, value);
          if (session.frameBuffer.byteLength > MAX_MESSAGE_BYTES * 2) {
            closeSession(session);
            return;
          }
          handleFrames(session);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 80) : 'socket-error';
        if (!settled) fail({ ok: false, error: message });
        else if (!session.closed) closeSession(session);
      }
    })();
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
  if (!Number.isFinite(port) || port <= 0 || port > 65_535) return { ok: false, error: 'invalid-url' };

  const pageOrigin =
    typeof input.origin === 'string' && input.origin.length <= 300 && /^https?:\/\//i.test(input.origin)
      ? input.origin
      : `https://${host}`;

  const message = typeof input.message === 'string' ? input.message : '';
  const messageBase64 = typeof input.messageBase64 === 'string' ? input.messageBase64 : '';
  const binary = input.binary === true;
  if (message.length > MAX_MESSAGE_BYTES) return { ok: false, error: 'too-large' };
  let sendPayload: Uint8Array | null = null;
  if (messageBase64) {
    sendPayload = base64ToBytes(messageBase64);
    if (!sendPayload) return { ok: false, error: 'too-large' };
  } else if (message) {
    sendPayload = textEncoder.encode(message);
  }
  const requestedWait = Number(input.waitMs);
  const waitMs = Number.isFinite(requestedWait) && requestedWait > 0 ? Math.min(4_000, Math.max(50, requestedWait)) : sendPayload ? 900 : 300;

  pruneSessions();
  const digest = await crypto.subtle.digest(
    'SHA-1',
    textEncoder.encode(`${pageOrigin}|${parsed.origin}|${parsed.pathname}${parsed.search}`),
  );
  const key = bytesToHex(new Uint8Array(digest)).slice(0, 24);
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
      await session.writer.write(encodeClientFrame(binary ? 2 : 1, sendPayload));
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
      await session.writer.write(encodeClientFrame(binary ? 2 : 1, sendPayload as Uint8Array));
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
