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
}

const WS_TIMEOUT_MS = 9_000;
const MAX_MESSAGE_BYTES = 1_000_000;
const MAX_MESSAGES = 24;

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

  return await new Promise<WsRelayResult>((resolve) => {
    let settled = false;
    let handshakeDone = false;
    let headerBuffer = Buffer.alloc(0);
    let frameBuffer = Buffer.alloc(0);
    let fragments: Buffer[] = [];
    let fragmentOpcode = 0;
    const messages: WsRelayMessage[] = [];
    let sentMessage = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolveTimer: ReturnType<typeof setTimeout> | undefined;

    const socket = secure
      ? tls.connect({
          host,
          port,
          servername: host,
          ALPNProtocols: ['http/1.1'],
          rejectUnauthorized: true,
        })
      : net.connect({ host, port });

    const finish = (result: WsRelayResult) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (resolveTimer !== undefined) clearTimeout(resolveTimer);
      try {
        socket.destroy();
      } catch {
        // The socket may already be closed.
      }
      resolve(result);
    };

    const maybeResolve = () => {
      if (!handshakeDone || settled) return;
      if (resolveTimer !== undefined) return;
      resolveTimer = setTimeout(() => {
        finish({ ok: true, opened: true, messages: messages.slice(0, MAX_MESSAGES) });
      }, waitMs);
    };

    const sendClientMessage = () => {
      if (sentMessage || !sendPayload) return;
      sentMessage = true;
      try {
        socket.write(encodeClientFrame(binary ? 2 : 1, sendPayload));
      } catch {
        finish({ ok: false, error: 'send-failed' });
      }
    };

    const handleFrames = () => {
      while (frameBuffer.length >= 2) {
        const b0 = frameBuffer[0];
        const b1 = frameBuffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let length = b1 & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (frameBuffer.length < 4) return;
          length = frameBuffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (frameBuffer.length < 10) return;
          const big = frameBuffer.readBigUInt64BE(2);
          if (big > BigInt(MAX_MESSAGE_BYTES)) {
            finish({ ok: true, opened: true, messages: messages.slice(0, MAX_MESSAGES) });
            return;
          }
          length = Number(big);
          offset = 10;
        }
        let maskKey: Buffer | null = null;
        if (masked) {
          if (frameBuffer.length < offset + 4) return;
          maskKey = frameBuffer.subarray(offset, offset + 4);
          offset += 4;
        }
        if (frameBuffer.length < offset + length) return;
        let payload = frameBuffer.subarray(offset, offset + length);
        frameBuffer = frameBuffer.subarray(offset + length);
        if (maskKey) {
          const unmasked = Buffer.alloc(payload.length);
          for (let i = 0; i < payload.length; i += 1) unmasked[i] = payload[i] ^ maskKey[i % 4];
          payload = unmasked;
        }
        if (opcode === 8) {
          try {
            socket.write(encodeClientFrame(8, Buffer.alloc(0)));
          } catch {
            // The server may already be closing.
          }
          finish({ ok: true, opened: true, messages: messages.slice(0, MAX_MESSAGES) });
          return;
        }
        if (opcode === 9) {
          try {
            socket.write(encodeClientFrame(10, payload));
          } catch {
            // Ignore a failed pong.
          }
          continue;
        }
        if (opcode === 10) continue;
        if (opcode === 1 || opcode === 2) {
          if (!fin) {
            fragmentOpcode = opcode;
            fragments = [Buffer.from(payload)];
            continue;
          }
          const full = payload;
          if (opcode === 1) messages.push({ data: full.toString('utf8') });
          else messages.push({ base64: full.toString('base64') });
        } else if (opcode === 0) {
          if (!fin) {
            fragments.push(Buffer.from(payload));
            continue;
          }
          const full = Buffer.concat([...fragments, payload]);
          fragments = [];
          if (fragmentOpcode === 1) messages.push({ data: full.toString('utf8') });
          else messages.push({ base64: full.toString('base64') });
        }
        if (messages.length >= MAX_MESSAGES) {
          finish({ ok: true, opened: true, messages: messages.slice(0, MAX_MESSAGES) });
          return;
        }
      }
    };

    timer = setTimeout(() => {
      finish({ ok: false, opened: handshakeDone, error: handshakeDone ? 'timeout' : 'connect-timeout' });
    }, WS_TIMEOUT_MS);

    socket.on(secure ? 'secureConnect' : 'connect', () => {
      const key = crypto.randomBytes(16).toString('base64');
      const origin =
        typeof input.origin === 'string' && input.origin.length <= 300 && /^https?:\/\//i.test(input.origin)
          ? input.origin
          : `https://${host}`;
      const path = `${parsed.pathname || '/'}${parsed.search || ''}`;
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: ${parsed.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        `Origin: ${origin}`,
        'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept-Language: en-US,en;q=0.9',
        'Cache-Control: no-cache',
        '',
        '',
      ];
      try {
        socket.write(lines.join('\r\n'));
      } catch {
        finish({ ok: false, error: 'write-failed' });
      }
    });

    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (!handshakeDone) {
        headerBuffer = Buffer.concat([headerBuffer, chunk]);
        if (headerBuffer.length > 64_000) {
          finish({ ok: false, error: 'handshake-too-large' });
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
          finish({ ok: false, status, error: 'handshake' });
          return;
        }
        handshakeDone = true;
        headerBuffer = Buffer.alloc(0);
        frameBuffer = Buffer.concat([frameBuffer, rest]);
        if (frameBuffer.length > 0) handleFrames();
        if (settled) return;
        sendClientMessage();
        maybeResolve();
        return;
      }
      frameBuffer = Buffer.concat([frameBuffer, chunk]);
      if (frameBuffer.length > MAX_MESSAGE_BYTES * 2) {
        finish({ ok: true, opened: true, messages: messages.slice(0, MAX_MESSAGES) });
        return;
      }
      handleFrames();
      maybeResolve();
    });

    socket.on('error', (error) => {
      finish({ ok: false, opened: handshakeDone, error: error instanceof Error ? error.message.slice(0, 80) : 'socket-error' });
    });
    socket.on('close', () => {
      if (settled) return;
      finish(handshakeDone ? { ok: true, opened: true, messages: messages.slice(0, MAX_MESSAGES) } : { ok: false, error: 'closed' });
    });
  });
}
