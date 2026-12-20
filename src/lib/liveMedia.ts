import { workerFetch } from './worker';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const chunk = 32768;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

export interface WsRelayMessage {
  data?: string;
  base64?: string;
}

export interface WsRelayPayload {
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

// The relay keeps one upstream WebSocket per page origin + endpoint. A second
// page on the same origin gets its open call answered by the existing session
// instead of dialing a new upstream socket.
const wsRelaySessions = new Map<string, string>();

export async function relayWebSocketRequest(
  rawUrl: string,
  origin: string,
  message?: string,
  messageBase64?: string,
  binary?: boolean,
): Promise<WsRelayPayload | null> {
  const sessionKey = `${origin}|${rawUrl}`;
  try {
    const response = await workerFetch('/api/ws', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        url: rawUrl,
        origin,
        ...(wsRelaySessions.has(sessionKey) ? { sessionId: wsRelaySessions.get(sessionKey) } : {}),
        ...(message ? { message } : {}),
        ...(messageBase64 ? { messageBase64 } : {}),
        ...(binary ? { binary: true } : {}),
      }),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as WsRelayPayload;
    if (payload && payload.ok && payload.sessionId && !payload.closed) {
      wsRelaySessions.set(sessionKey, payload.sessionId);
    } else if (payload && !payload.ok) {
      wsRelaySessions.delete(sessionKey);
    }
    return payload;
  } catch {
    return null;
  }
}

const activeEventStreams = new Map<string, AbortController>();
const eventStreamFailures = new Map<string, { count: number; at: number }>();
const EVENT_STREAM_FAILURE_LIMIT = 3;
const EVENT_STREAM_FAILURE_WINDOW_MS = 60_000;

function eventStreamRetryBlocked(rawUrl: string): boolean {
  const record = eventStreamFailures.get(rawUrl);
  return Boolean(record && record.count >= EVENT_STREAM_FAILURE_LIMIT && Date.now() - record.at < EVENT_STREAM_FAILURE_WINDOW_MS);
}

function noteEventStreamFailure(rawUrl: string): void {
  const now = Date.now();
  const record = eventStreamFailures.get(rawUrl);
  const count = record && now - record.at < EVENT_STREAM_FAILURE_WINDOW_MS ? record.count + 1 : 1;
  eventStreamFailures.set(rawUrl, { count, at: now });
}

export function stopLiveEventStream(id: string): void {
  const controller = activeEventStreams.get(id);
  if (controller) {
    activeEventStreams.delete(id);
    controller.abort();
  }
}

export function startLiveEventStream(
  id: string,
  pageUrl: string,
  rawUrl: string,
  post: (payload: Record<string, unknown>) => void,
): void {
  stopLiveEventStream(id);
  if (eventStreamRetryBlocked(rawUrl)) {
    // A dead stream stops here after three failed opens or early ends in a
    // minute, so page reconnect loops no longer call the API.
    post({ type: 'event-source-error' });
    return;
  }
  const controller = new AbortController();
  activeEventStreams.set(id, controller);
  const send = (payload: Record<string, unknown>) => {
    if (controller.signal.aborted) return;
    post(payload);
  };
  const finish = () => {
    if (activeEventStreams.get(id) === controller) activeEventStreams.delete(id);
  };
  void (async () => {
    try {
      const query = `?url=${encodeURIComponent(rawUrl)}&pageUrl=${encodeURIComponent(pageUrl)}`;
      const response = await workerFetch(`/api/media${query}`, {
        method: 'GET',
        headers: { Accept: 'text/event-stream, */*' },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        noteEventStreamFailure(rawUrl);
        send({ type: 'event-source-error' });
        finish();
        return;
      }
      send({ type: 'event-source-open' });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let dataLines: string[] = [];
      let eventName = '';
      let lastEventId = '';
      const flushEvent = () => {
        if (dataLines.length > 0) {
          send({ type: 'event-source-message', event: eventName || 'message', data: dataLines.join('\n'), lastEventId });
        }
        dataLines = [];
        eventName = '';
      };
      while (!controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line === '') {
            flushEvent();
          } else if (!line.startsWith(':')) {
            const colon = line.indexOf(':');
            const field = colon < 0 ? line : line.slice(0, colon);
            let value = colon < 0 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) value = value.slice(1);
            if (field === 'data') dataLines.push(value);
            else if (field === 'event') eventName = value;
            else if (field === 'id') lastEventId = value;
          }
          newline = buffer.indexOf('\n');
        }
      }
      flushEvent();
      if (!controller.signal.aborted) {
        noteEventStreamFailure(rawUrl);
        send({ type: 'event-source-end' });
      }
    } catch {
      if (!controller.signal.aborted) {
        noteEventStreamFailure(rawUrl);
        send({ type: 'event-source-error' });
      }
    } finally {
      finish();
    }
  })();
}

export interface LiveMediaPayload {
  ok: boolean;
  status?: number;
  statusText?: string;
  mime?: string;
  url?: string;
  bodyBase64?: string;
  setCookies?: string[];
  contentRange?: string;
  acceptRanges?: string;
  contentLength?: string;
  redirected?: boolean;
  finalMethod?: string;
}

/** Fetch one media segment through the Range-capable API endpoint. */
export async function fetchLiveMedia(
  pageUrl: string,
  rawUrl: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<LiveMediaPayload | null> {
  const query =
    `?url=${encodeURIComponent(rawUrl)}&pageUrl=${encodeURIComponent(pageUrl)}`;
  const range = headers.range;
  const response = await workerFetch(`/api/media${query}`, {
    method: 'GET',
    headers: {
      Accept: '*/*',
      ...(range ? { Range: range } : {}),
    },
    cache: 'no-store',
    signal,
  });
  if (response.status !== 200 && response.status !== 206) {
    return {
      ok: false,
      status: response.status,
      statusText: response.statusText || '',
      url: rawUrl,
    };
  }
  const buffer = await response.arrayBuffer();
  let finalUrl = rawUrl;
  const rawFinal = response.headers.get('x-wm-final-url');
  if (rawFinal) {
    try {
      finalUrl = decodeURIComponent(rawFinal);
    } catch {
      finalUrl = rawFinal;
    }
  }
  return {
    ok: true,
    status: response.status,
    statusText: response.statusText || '',
    mime: response.headers.get('content-type') || 'application/octet-stream',
    url: finalUrl,
    bodyBase64: bytesToBase64(new Uint8Array(buffer)),
    contentRange: response.headers.get('content-range') || undefined,
    acceptRanges: response.headers.get('accept-ranges') || undefined,
    contentLength: response.headers.get('content-length') || undefined,
    redirected: finalUrl !== rawUrl,
    finalMethod: 'GET',
  };
}
