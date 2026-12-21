import { useEffect, useState } from 'react';

/**
 * Counts every request the Webmapper frontend sends to its API.
 * The count lives in one place (workerFetch) so every route is included.
 * The daily number is a rough browser-side estimate stored per UTC day.
 */
export const DAILY_CALL_LIMIT = 100_000;
const DAILY_STORAGE_KEY = 'webmapper.calls.daily';

export interface CallCounts {
  /** Calls sent since this page opened. */
  sessionCalls: number;
  /** Rough calls sent today (UTC) from this browser. */
  dailyCalls: number;
  /** UTC day key (YYYY-MM-DD) for dailyCalls. */
  day: string;
}

interface DailyRecord {
  day: string;
  count: number;
}

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function readDaily(now = Date.now()): DailyRecord {
  const day = utcDayKey(now);
  try {
    const raw = window.localStorage.getItem(DAILY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { day?: unknown; count?: unknown };
      if (parsed && parsed.day === day && typeof parsed.count === 'number' && Number.isFinite(parsed.count)) {
        return { day, count: Math.max(0, Math.floor(parsed.count)) };
      }
    }
  } catch {
    // Storage can be unavailable in private modes; the estimate still works for this page.
  }
  return { day, count: 0 };
}

function writeDaily(record: DailyRecord): void {
  try {
    window.localStorage.setItem(DAILY_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Storage can be unavailable; the in-memory estimate still works.
  }
}

let sessionCalls = 0;
let daily: DailyRecord = readDaily();
let snapshot: CallCounts = {
  sessionCalls: 0,
  dailyCalls: daily.count,
  day: daily.day,
};
const listeners = new Set<() => void>();

function refreshDaily(now = Date.now()): void {
  const today = utcDayKey(now);
  if (daily.day !== today) {
    daily = { day: today, count: 0 };
    writeDaily(daily);
  }
}

function publish(): void {
  snapshot = { sessionCalls, dailyCalls: daily.count, day: daily.day };
  for (const listener of listeners) listener();
}

/** Record one frontend request to the Webmapper API. */
export function noteApiCall(): void {
  refreshDaily();
  sessionCalls += 1;
  daily = { day: daily.day, count: daily.count + 1 };
  writeDaily(daily);
  publish();
}

export function getSessionCalls(): number {
  return sessionCalls;
}

export function getCallCounts(): CallCounts {
  refreshDaily();
  if (snapshot.sessionCalls !== sessionCalls || snapshot.dailyCalls !== daily.count || snapshot.day !== daily.day) {
    snapshot = { sessionCalls, dailyCalls: daily.count, day: daily.day };
  }
  return snapshot;
}

export function subscribeCalls(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Live call counts for React views. Also resets the daily bar at 00:00 UTC. */
export function useCallCounts(): CallCounts {
  const [counts, setCounts] = useState<CallCounts>(() => getCallCounts());
  useEffect(() => {
    const update = () => setCounts(getCallCounts());
    update();
    const unsubscribe = subscribeCalls(update);
    let timer = 0;
    const now = new Date();
    const nextMidnight = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      1,
    );
    timer = window.setTimeout(update, Math.max(1000, nextMidnight - Date.now()));
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, []);
  return counts;
}
