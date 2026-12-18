export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Cloudflare's edge uses 525/526 when the origin TLS certificate cannot be used.
export function isTlsFailureStatus(status: number): boolean {
  return status === 525 || status === 526;
}

export function isTransientStatus(status: number): boolean {
  return status >= 500 && status <= 599 && !isTlsFailureStatus(status);
}
