export function getSafeReturnTo(
  value: string | null,
  origin: string,
): string {
  const fallback = "/dashboard";
  if (!value) return fallback;

  let decodedValue: string;
  try {
    decodedValue = decodeURIComponent(value);
  } catch {
    return fallback;
  }

  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    decodedValue.startsWith("//") ||
    decodedValue.includes("\\")
  ) {
    return fallback;
  }

  try {
    const baseUrl = new URL(origin);
    const targetUrl = new URL(value, baseUrl);
    if (targetUrl.origin !== baseUrl.origin) return fallback;

    return `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`;
  } catch {
    return fallback;
  }
}
