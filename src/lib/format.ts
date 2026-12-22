/** 1234567 -> "1.2 MB", with a space that never breaks across lines. */
export function formatBytes(n: number): string {
  if (n < 1000) return `${n}\u00a0bytes`;
  if (n < 1e6) return `${Math.max(1, Math.round(n / 1000))}\u00a0KB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}\u00a0MB`;
  return `${(n / 1e9).toFixed(1)}\u00a0GB`;
}
