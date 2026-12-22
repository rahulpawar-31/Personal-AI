// The contribution stats from a request, or null when they could not be read. An
// empty or partial reply is not stats: the panel would crash drawing it.
export async function readContributions(request) {
  try {
    const response = await request;
    if (!response.ok) return null;
    const data = await response.json();
    return Array.isArray(data?.dailyActivity) ? data : null;
  } catch {
    return null;
  }
}
