// A failed or malformed provider response must not become an empty inbox or day.
export async function readGoogleList(response) {
  if (response.status === 401) {
    const body = await response.json().catch(() => ({}));
    if (body?.error === 'google_auth_required') return { status: 'auth' };
    return { status: 'error' };
  }
  if (!response.ok) return { status: 'error' };
  const items = await response.json().catch(() => null);
  return Array.isArray(items) ? { status: 'ok', items } : { status: 'error' };
}
