import { connect } from 'cloudflare:sockets';
import { isPublicHost } from './host';

export interface SocketFetchOptions {
  timeoutMs: number;
  maxBodyBytes: number;
}

const MAX_HEADER_BYTES = 48 * 1024;

function findHeaderEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function findCrlf(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  }
  return -1;
}

function decodeChunked(data: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let total = 0;
  let pos = 0;
  const decoder = new TextDecoder('latin1');

  while (pos < data.length) {
    const lineEnd = findCrlf(data, pos);
    if (lineEnd < 0) return null;
    const line = decoder.decode(data.subarray(pos, lineEnd)).split(';')[0].trim();
    const size = Number.parseInt(line, 16);
    if (!Number.isFinite(size) || size < 0) return null;
    pos = lineEnd + 2;
    if (size === 0) break;
    if (pos + size + 2 > data.length) return null;
    if (data[pos + size] !== 13 || data[pos + size + 1] !== 10) return null;
    parts.push(data.subarray(pos, pos + size));
    total += size;
    pos += size + 2;
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function decodeBody(body: Uint8Array, encoding: string): Promise<Uint8Array | null> {
  const value = encoding.trim().toLowerCase();
  if (!value || value === 'identity') return body;
  const format = value === 'gzip' || value === 'x-gzip' ? 'gzip' : value === 'deflate' ? 'deflate' : null;
  if (!format) return null;
  try {
    const stream = new Response(toArrayBuffer(body)).body;
    if (!stream) return null;
    const decoded = stream.pipeThrough(new DecompressionStream(format));
    return new Uint8Array(await new Response(decoded).arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Minimal HTTP/1.1 GET over Cloudflare's outbound TCP sockets. Used only when
 * the normal fetch path is refused by an edge that blocks Worker subrequests.
 * The socket path is sourced from a separate address pool and sends the same
 * Webmapper User-Agent, so it stays a normal identified reader request.
 */
export async function socketFetch(
  target: URL,
  headers: Record<string, string>,
  options: SocketFetchOptions,
): Promise<Response | null> {
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
  if (!isPublicHost(target.hostname)) return null;

  const isHttps = target.protocol === 'https:';
  const port = target.port ? Number(target.port) : isHttps ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const requestLines = [
    `GET ${target.pathname || '/'}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    'Accept-Encoding: identity',
    'Connection: close',
  ];
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'accept-encoding') continue;
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) continue;
    requestLines.push(`${name}: ${value}`);
  }
  requestLines.push('', '');
  const requestBytes = new TextEncoder().encode(requestLines.join('\r\n'));

  const cap = options.maxBodyBytes + MAX_HEADER_BYTES + 64;
  const socket = connect(
    { hostname: target.hostname, port },
    { secureTransport: isHttps ? 'on' : 'off' },
  );

  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let merged: Uint8Array | null = null;

  timer = setTimeout(() => {
    timedOut = true;
    void socket.close().catch(() => {});
  }, options.timeoutMs);

  try {
    writer = socket.writable.getWriter();
    await writer.write(requestBytes);
    const reader = socket.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;

    while (total < cap) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }

    if (!timedOut) {
      merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
  } catch {
    merged = null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    try {
      await writer?.close();
    } catch {
      // The socket may already be closed.
    }
    try {
      await socket.close();
    } catch {
      // The socket may already be closed.
    }
  }

  if (!merged || timedOut) return null;

  const headerEnd = findHeaderEnd(merged);
  if (headerEnd < 0) return null;

  const decoder = new TextDecoder('latin1');
  const headerLines = decoder.decode(merged.subarray(0, headerEnd)).split('\r\n');
  const statusMatch = headerLines[0]?.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s|$)/);
  if (!statusMatch) return null;
  const status = Number(statusMatch[1]);
  if (status < 200 || status > 599) return null;

  const responseHeaders = new Headers();
  for (const line of headerLines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!name || /[\r\n]/.test(value)) continue;
    try {
      responseHeaders.append(name, value);
    } catch {
      return null;
    }
  }

  let body: Uint8Array = merged.subarray(headerEnd + 4);
  const transferEncoding = (responseHeaders.get('transfer-encoding') ?? '').toLowerCase();
  if (transferEncoding.includes('chunked')) {
    const decoded = decodeChunked(body);
    if (!decoded) return null;
    body = decoded;
    responseHeaders.delete('transfer-encoding');
    responseHeaders.delete('content-length');
  }

  const contentLength = Number(responseHeaders.get('content-length') ?? 'NaN');
  if (Number.isFinite(contentLength)) {
    if (contentLength > options.maxBodyBytes) {
      body = new Uint8Array(0);
    } else if (contentLength >= 0) {
      if (body.byteLength < contentLength) return null;
      body = body.subarray(0, contentLength);
    }
  }

  const contentEncoding = responseHeaders.get('content-encoding') ?? '';
  if (contentEncoding && contentEncoding.toLowerCase() !== 'identity') {
    const decoded = await decodeBody(body, contentEncoding);
    if (!decoded) return null;
    body = decoded;
    responseHeaders.delete('content-encoding');
    responseHeaders.delete('content-length');
  }

  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : toArrayBuffer(body), { status, headers: responseHeaders });
}

export async function socketFetchFollowing(
  initial: URL,
  headers: Record<string, string>,
  options: SocketFetchOptions & { maxRedirects?: number },
): Promise<Response | null> {
  let current = new URL(initial.href);
  const maxRedirects = options.maxRedirects ?? 4;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await socketFetch(current, headers, options);
    if (!response) return null;
    const location = response.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      try {
        const next = new URL(location, current);
        next.hash = '';
        current = next;
      } catch {
        return null;
      }
      continue;
    }
    return response;
  }
  return null;
}
