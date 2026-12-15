export const USER_AGENT = 'Webmapper/1.0 (visual web map; polite reader)';
export const USER_AGENT_TOKEN = 'webmapper';

export interface RobotsResult {
  allowed: boolean;
  reason?: 'disallowed' | 'unavailable';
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

export async function checkRobots(target: URL): Promise<RobotsResult> {
  const robotsUrl = new URL('/robots.txt', target.origin);
  let response: Response;
  try {
    response = await fetch(robotsUrl.href, {
      method: 'GET',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/plain,*/*;q=0.5',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
  } catch {
    // If robots.txt cannot be reached, let the page request decide what to say.
    return { allowed: true };
  }

  // RFC 9309: 4xx (other than 429) means no restrictions are published.
  // 401/403 and 429 are refusals; 5xx means robots.txt is unavailable.
  if (response.status === 401 || response.status === 403 || response.status === 429) {
    return { allowed: false, reason: 'unavailable' };
  }
  if (response.status >= 500) {
    return { allowed: false, reason: 'unavailable' };
  }
  if (!response.ok) return { allowed: true };

  let text: string;
  try {
    text = (await response.text()).slice(0, 500_000);
  } catch {
    return { allowed: true };
  }

  const result = evaluateRobots(text, target);
  return result.allowed ? { allowed: true } : { allowed: false, reason: 'disallowed' };
}
