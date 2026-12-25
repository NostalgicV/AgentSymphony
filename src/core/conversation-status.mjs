export const VALID_STATES = new Set(['running', 'waiting_approval', 'waiting_input', 'idle', 'unloaded', 'error', 'unknown']);

export function normalizeStatus(value) {
  if (typeof value === 'string' && VALID_STATES.has(value)) {
    return { state: value, nativeStatus: value, activeFlags: [] };
  }
  if (value && typeof value === 'object' && VALID_STATES.has(value.state)) {
    return {
      state: value.state,
      nativeStatus: value.nativeStatus || value.state,
      activeFlags: Array.isArray(value.activeFlags) ? value.activeFlags : [],
    };
  }
  return { state: 'unknown', nativeStatus: null, activeFlags: [] };
}

export async function mapConcurrent(values, limit, action) {
  const results = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await action(values[index]);
    }
  }));
  return results;
}
