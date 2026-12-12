export function qrScanPath(token: string): string {
  return `/q/${token}`;
}

export function qrScanUrl(origin: string, token: string): string {
  return `${origin.replace(/\/$/, "")}${qrScanPath(token)}`;
}

const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Prefix https:// when the user typed a host without a scheme. */
export function normalizeQrHttpUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (SCHEME_PATTERN.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

/** True only for http(s) URLs with a hostname. Blocks javascript:, data:, and similar. */
export function isQrHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname)
    );
  } catch {
    return false;
  }
}

/** Safe href for public QR pages. Returns null when the stored value is not http(s). */
export function safeQrHttpHref(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const normalized = normalizeQrHttpUrl(value);
  return isQrHttpUrl(normalized) ? normalized : null;
}
