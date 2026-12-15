import type { PageFailure, PageResponse } from '../shared/types';
import { mapPage } from './fetch-page';

interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

interface Env {
  ASSETS: AssetFetcher;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function badRequest(message: string, url: string): Response {
  const failure: PageFailure = { ok: false, code: 'invalid_url', message, url };
  return json(failure, 400);
}

async function serveAsset(request: Request, env: Env, url: URL): Promise<Response> {
  const response = await env.ASSETS.fetch(request);
  if (response.status !== 404) return response;

  const accept = request.headers.get('accept') ?? '';
  const lastSegment = url.pathname.split('/').pop() ?? '';
  const looksLikeFile = lastSegment.includes('.');
  if (!looksLikeFile && accept.includes('text/html')) {
    const indexUrl = new URL('/', url);
    return env.ASSETS.fetch(new Request(indexUrl.toString(), { method: 'GET', headers: request.headers }));
  }
  return response;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/page') {
      if (request.method !== 'GET') {
        return new Response(JSON.stringify({ ok: false, error: 'Method not allowed' }), {
          status: 405,
          headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'GET' },
        });
      }

      const target = url.searchParams.get('url');
      if (!target || !target.trim()) {
        return badRequest('Add a web address to map.', '');
      }
      if (target.length > 2048) {
        return badRequest('That web address is too long.', target.slice(0, 300));
      }

      try {
        const result: PageResponse = await mapPage(target);
        return json(result);
      } catch {
        const failure: PageFailure = {
          ok: false,
          code: 'http_error',
          message: 'Something went wrong while reading this page. Try again or map another address.',
          url: target,
        };
        return json(failure);
      }
    }

    if (url.pathname === '/api/health') {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      return json({ ok: true, service: 'webmapper' });
    }

    if (url.pathname.startsWith('/api/')) {
      return json({ ok: false, error: 'Not found' }, 404);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    return serveAsset(request, env, url);
  },
};
