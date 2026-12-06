const MIN_REFRESH_MS = 150;

export async function waitForRefresh(startedAt: number): Promise<void> {
  const remaining = MIN_REFRESH_MS - (performance.now() - startedAt);
  if (remaining > 0) await new Promise<void>((resolve) => window.setTimeout(resolve, remaining));
}
