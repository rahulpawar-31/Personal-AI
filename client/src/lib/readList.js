// The items from a list request, or null when they could not be checked. A failed
// or malformed response must never read as "nothing there".
export async function readList(request) {
  try {
    const response = await request;
    if (!response.ok) return null;
    const items = await response.json();
    return Array.isArray(items) ? items : null;
  } catch {
    return null;
  }
}
