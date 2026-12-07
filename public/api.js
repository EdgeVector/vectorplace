/** Preserve service refusals while keeping offline/HTML responses readable. */
export async function localJson(path, options) {
  let response;
  let data;
  try {
    response = await fetch(path, options);
    data = await response.json();
  } catch {
    throw new Error('The local VectorPlace service is unavailable. Keep VectorPlace running, then reopen this window.');
  }
  if (!response.ok) throw new Error(data?.error?.message || 'VectorPlace could not complete this request.');
  return data;
}
