/**
 * One query parameter — `undefined` when it is absent or empty.
 *
 * An empty parameter (`?limit=`) is treated as an absent one, so the schema's
 * default applies instead of failing the whole request over a stray `=`.
 */
export function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  if (value === null) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}
