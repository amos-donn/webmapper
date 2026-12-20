import { isTransientStatus, sleep } from './retry';
import { socketFetchFollowing } from './socket-fetch';

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const USER_AGENT_TOKEN = 'webmapper';

export interface RobotsResult {
  allowed: boolean;
  reason?: 'disallowed' | 'unavailable' | 'blocked' | 'rate_limited' | 'unreachable';
}

interface RobotsRule {
  allow: boolean;
  pattern: string;
}

interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
}

function parseGroups(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let agents: string[] = [];
  let rules: RobotsRule[] = [];
  let inRules = false;

  const finish = () => {
    if (agents.length > 0) groups.push({ agents, rules });
    agents = [];
    rules = [];
    inRules = false;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon < 1) continue;

    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (inRules) finish();
      agents.push(value.toLowerCase());
    } else if (key === 'allow' || key === 'disallow') {
      if (agents.length === 0) continue;
      inRules = true;
      // An empty Disallow means "allow everything" and adds no rule.
      if (value !== '') rules.push({ allow: key === 'allow', pattern: value });
    }
  }
  finish();
  return groups;
}

function ruleToRegex(pattern: string): RegExp {
  let core = pattern;
  if (!core.startsWith('/') && !core.startsWith('*')) core = `/${core}`;
  const anchored = core.endsWith('$');
  if (anchored) core = core.slice(0, -1);
  const escaped = core
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}${anchored ? '$' : ''}`);
}

export function evaluateRobots(text: string, target: URL, token = USER_AGENT_TOKEN): RobotsResult {
  const groups = parseGroups(text);

  const specific = groups.filter((group) =>
    group.agents.some((agent) => {
      const product = agent.split('/')[0].trim();
      return product === token;
    }),
  );
  let selected: RobotsGroup[];
  if (specific.length > 0) selected = specific;
  else selected = groups.filter((group) => group.agents.includes('*'));

  const rules = selected.flatMap((group) => group.rules);
  if (rules.length === 0) return { allowed: true };

  const path = `${target.pathname}${target.search}`;
  let best: { allow: boolean; length: number } | null = null;

  for (const rule of rules) {
    let matches = false;
    try {
      matches = ruleToRegex(rule.pattern).test(path);
    } catch {
      matches = false;
    }
    if (!matches) continue;
    const length = rule.pattern.length;
    if (!best || length > best.length || (length === best.length && rule.allow && !best.allow)) {
      best = { allow: rule.allow, length };
    }
  }

  if (best && !best.allow) return { allowed: false, reason: 'disallowed' };
  return { allowed: true };
}

type RobotsFetch =
  | { kind: 'ok'; text: string }
  | { kind: 'unavailable' }
  | { kind: 'blocked' }
  | { kind: 'rate_limited' }
  | { kind: 'unreachable' }
  | { kind: 'none' };

interface RobotsCacheEntry {
  expires: number;
  value: RobotsFetch;
}

const ROBOTS_CACHE_TTL_MS = 10 * 60 * 1000;
const ROBOTS_FAIL_TTL_MS = 30 * 1000;
const ROBOTS_CACHE_LIMIT = 200;
const ROBOTS_DIRECT_BUDGET_MS = 7000;
const ROBOTS_ATTEMPT_TIMEOUT_MS = 5000;
const ROBOTS_ATTEMPTS = 2;
const ROBOTS_MAX_BYTES = 500_000;
const ROBOTS_SOCKET_TIMEOUT_MS = 5000;
const ROBOTS_HEADERS = {
  'User-Agent': USER_AGENT,
  Accept: 'text/plain,text/html;q=0.9,*/*;q=0.5',
  'Accept-Language': 'en-US,en;q=0.9',
};
const robotsCache = new Map<string, RobotsCacheEntry>();
const robotsInflight = new Map<string, Promise<RobotsCacheEntry>>();

function rememberRobots(origin: string, entry: RobotsCacheEntry): RobotsCacheEntry {
  if (robotsCache.size >= ROBOTS_CACHE_LIMIT && !robotsCache.has(origin)) {
    const oldest = robotsCache.keys().next().value;
    if (oldest !== undefined) robotsCache.delete(oldest);
  }
  robotsCache.set(origin, entry);
  return entry;
}

async function discardResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to clean up.
  }
}

async function fetchRobotsDirect(robotsUrl: URL): Promise<Response | null> {
  const deadline = Date.now() + ROBOTS_DIRECT_BUDGET_MS;

  for (let attempt = 0; attempt < ROBOTS_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining < 800) break;
    try {
      const response = await fetch(robotsUrl.href, {
        method: 'GET',
        headers: ROBOTS_HEADERS,
        redirect: 'follow',
        signal: AbortSignal.timeout(Math.min(ROBOTS_ATTEMPT_TIMEOUT_MS, remaining)),
      });
      const canRetry =
        attempt < ROBOTS_ATTEMPTS - 1 &&
        isTransientStatus(response.status) &&
        deadline - Date.now() > 1000;
      if (canRetry) {
        await discardResponse(response);
        await sleep(300);
        continue;
      }
      return response;
    } catch {
      if (attempt < ROBOTS_ATTEMPTS - 1 && deadline - Date.now() > 1000) {
        await sleep(300);
        continue;
      }
      return null;
    }
  }
  return null;
}

async function fetchRobots(origin: string): Promise<RobotsCacheEntry> {
  const robotsUrl = new URL('/robots.txt', origin);
  let response = await fetchRobotsDirect(robotsUrl);

  if (!response) {
    // If robots.txt cannot be reached, let the page request decide what to say.
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_FAIL_TTL_MS,
      value: { kind: 'none' },
    });
  }

  if (response.status === 403) {
    // Some sites block Worker subrequests at their edge. Retry robots.txt over
    // the separate TCP socket path before treating the refusal as final.
    const viaSocket = await socketFetchFollowing(robotsUrl, ROBOTS_HEADERS, {
      timeoutMs: ROBOTS_SOCKET_TIMEOUT_MS,
      maxBodyBytes: ROBOTS_MAX_BYTES,
      maxRedirects: 4,
    });
    if (viaSocket) response = viaSocket;
  }

  // Cloudflare edge codes 521-523 and 530 mean the origin host itself could
  // not be resolved or reached. That is a network failure, not a robots.txt
  // refusal, so let the caller report the site as unreachable.
  if ([521, 522, 523, 530].includes(response.status)) {
    await discardResponse(response);
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_FAIL_TTL_MS,
      value: { kind: 'unreachable' },
    });
  }

  // RFC 9309: 4xx (other than 429) means no restrictions are published.
  // 401 and 429 are refusals; 5xx means robots.txt is unavailable.
  if (response.status === 403) {
    await discardResponse(response);
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_CACHE_TTL_MS,
      value: { kind: 'blocked' },
    });
  }
  if (response.status === 401) {
    await discardResponse(response);
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_CACHE_TTL_MS,
      value: { kind: 'unavailable' },
    });
  }
  if (response.status === 429) {
    await discardResponse(response);
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_FAIL_TTL_MS,
      value: { kind: 'rate_limited' },
    });
  }
  if (response.status >= 500) {
    await discardResponse(response);
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_FAIL_TTL_MS,
      value: { kind: 'unavailable' },
    });
  }
  if (!response.ok) {
    await discardResponse(response);
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_CACHE_TTL_MS,
      value: { kind: 'none' },
    });
  }

  let text: string;
  try {
    text = (await response.text()).slice(0, ROBOTS_MAX_BYTES);
  } catch {
    return rememberRobots(origin, {
      expires: Date.now() + ROBOTS_FAIL_TTL_MS,
      value: { kind: 'none' },
    });
  }

  return rememberRobots(origin, {
    expires: Date.now() + ROBOTS_CACHE_TTL_MS,
    value: { kind: 'ok', text },
  });
}

function robotsResult(entry: RobotsCacheEntry, target: URL): RobotsResult {
  if (entry.value.kind === 'unavailable') return { allowed: false, reason: 'unavailable' };
  if (entry.value.kind === 'unreachable') return { allowed: false, reason: 'unreachable' };
  if (entry.value.kind === 'blocked') return { allowed: false, reason: 'blocked' };
  if (entry.value.kind === 'rate_limited') return { allowed: false, reason: 'rate_limited' };
  if (entry.value.kind === 'none') return { allowed: true };
  const result = evaluateRobots(entry.value.text, target);
  return result.allowed ? { allowed: true } : { allowed: false, reason: 'disallowed' };
}

async function robotsEntryFor(origin: string): Promise<RobotsCacheEntry> {
  const cached = robotsCache.get(origin);
  if (cached && cached.expires > Date.now()) return cached;

  let pending = robotsInflight.get(origin);
  if (!pending) {
    pending = fetchRobots(origin).finally(() => {
      robotsInflight.delete(origin);
    });
    robotsInflight.set(origin, pending);
  }
  return pending;
}

export async function checkRobots(target: URL): Promise<RobotsResult> {
  const entry = await robotsEntryFor(target.origin);
  const result = robotsResult(entry, target);

  // If HTTPS robots.txt is temporarily unavailable (for example, a broken TLS
  // certificate), fall back to the same site's HTTP robots file before giving up.
  if (!result.allowed && result.reason === 'unavailable' && target.protocol === 'https:') {
    const httpTarget = new URL(target.href);
    httpTarget.protocol = 'http:';
    const httpEntry = await robotsEntryFor(httpTarget.origin);
    const httpResult = robotsResult(httpEntry, httpTarget);
    if (httpResult.allowed) return { allowed: true };
  }

  return result;
}
