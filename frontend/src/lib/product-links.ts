const DEFAULT_DOCS_BASE_URL = "https://docs.acalys.ai";

function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export const ACALYS_DOCS_BASE_URL = normalizeBaseUrl(
  process.env.NEXT_PUBLIC_ACALYS_DOCS_URL ?? DEFAULT_DOCS_BASE_URL,
);

export function acalysDocsUrl(pathname: string): string {
  const path = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${ACALYS_DOCS_BASE_URL}${path}`;
}
