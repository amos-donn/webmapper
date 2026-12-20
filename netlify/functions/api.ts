import worker from '../../worker/index';
import { relayWebSocket, type WsRelayInput } from '../ws-relay';

// Netlify Functions: 1 GB memory, 60 s synchronous limit, 20 MB streamed
// response limit. The Worker's own deadlines stay below these limits. Stream
// every response with a body so larger JSON payloads can use the 20 MB limit
// instead of the 6 MB buffered limit.
const FRAME_TIMEOUT_MS = 45_000;
const MAX_FRAME_HTML_BYTES = 9_000_000;
const MAX_IMPORT_MAP_CHARS = 6_500_000;

export const config = {
  path: '/*',
};

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get('origin');
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, X-WM-Encoding, X-WM-Cookies, Range, If-Range, Next-Action',
    'Access-Control-Expose-Headers':
      'X-WM-Gzip, Content-Encoding, X-WM-Final-Url, X-WM-Title, X-WM-Host, X-WM-Upstream-Status, Content-Range, Accept-Ranges, Content-Length',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonResponse(request: Request, data: unknown, status = 200): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  for (const [name, value] of Object.entries(corsHeaders(request))) headers.set(name, value);
  return new Response(JSON.stringify(data), { status, headers });
}

function streamBody(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function streamResponse(response: Response): Response {
  if (!response.body) return response;
  const headers = new Headers(response.headers);
  // Let Netlify send a streamed (chunked) response so the 20 MB streamed
  // response limit applies instead of the 6 MB buffered limit.
  headers.delete('content-length');
  return new Response(streamBody(response.body), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withFrameLimits(request: Request, response: Response): Promise<Response> | Response {
  return (async () => {
    const text = await response.text();
    try {
      const data = JSON.parse(text) as { ok?: unknown; html?: unknown; reason?: unknown };
      if (data && data.ok === true && typeof data.html === 'string') {
        const htmlBytes = new TextEncoder().encode(data.html).byteLength;
        const match = /<script type="importmap">([\s\S]*?)<\/script>/i.exec(data.html);
        const importMapChars = match ? match[1].length : 0;
        if (htmlBytes > MAX_FRAME_HTML_BYTES || importMapChars > MAX_IMPORT_MAP_CHARS) {
          return jsonResponse(request, { ok: false, reason: 'too_large' });
        }
      }
    } catch {
      // Keep the original response below if it is not JSON.
    }
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  })();
}

export default async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  let response: Response;

  if (url.pathname === '/api/ws') {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    if (request.method !== 'POST') {
      return jsonResponse(request, { ok: false, error: 'method-not-allowed' }, 405);
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(request, { ok: false, error: 'invalid' }, 400);
    }
    if (!body || typeof body !== 'object') return jsonResponse(request, { ok: false, error: 'invalid' }, 400);
    const result = await relayWebSocket(body as WsRelayInput);
    return jsonResponse(request, result);
  }

  if (url.pathname === '/api/frame' && request.method === 'POST') {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        resolve(jsonResponse(request, { ok: false, reason: 'timeout' }));
      }, FRAME_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => worker.fetch(request, {})),
        timeout,
      ]);
      response = await withFrameLimits(request, result);
    } catch {
      response = jsonResponse(
        request,
        {
          ok: false,
          code: 'worker',
          error: 'worker',
          message:
            'The Webmapper API had a problem finishing this request. This is not the site. Try again in a moment or open the live page.',
          url: '',
        },
        500,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    return streamResponse(response);
  }

  try {
    response = await worker.fetch(request, {});
  } catch {
    response = jsonResponse(
      request,
      {
        ok: false,
        code: 'worker',
        error: 'worker',
        message:
          'The Webmapper API had a problem finishing this request. This is not the site. Try again in a moment or open the live page.',
        url: '',
      },
      500,
    );
  }
  return streamResponse(response);
};
