export function safeHttpsUrl(value: string | null | undefined): URL | null {
  const url = value ? URL.parse(value) : null;
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null;
}
