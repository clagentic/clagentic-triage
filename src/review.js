/**
 * What waits, for a reader that is a program: the queue entries with their age
 * and reason, and whether the issue of each is still open.
 */

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * @param {unknown} value - a whole number with m, h or d
 * @returns {number|null} milliseconds, null for anything else
 */
export function parseDuration(value) {
  const found = /^(\d+)([mhd])$/.exec(typeof value === 'string' ? value : '');
  return found ? Number(found[1]) * UNIT_MS[found[2]] : null;
}

const _since = (item) => item.queued_at ?? item.created_at;

/** The items queued at least `ms` ago. */
export function waitingAtLeast(items, ms, now = Date.now()) {
  return items.filter((item) => now - Date.parse(_since(item)) >= ms);
}

/**
 * 'open', 'closed' or null per issue, asked once each. A read that fails, also
 * of the adapter itself, gives null and never throws.
 */
async function _presentStates(config, items, getAdapter) {
  let adapter = null;
  try {
    adapter = await getAdapter();
  } catch (e) {
    console.warn(`[review] no adapter, present states unknown: ${e.message}`);
  }
  const states = new Map();
  for (const { event } of items) {
    const key = `${event.repo}#${event.number}`;
    if (states.has(key)) {
      continue;
    }
    let state = null;
    try {
      state = (await adapter?.get_item?.(config, event))?.metadata?.state || null;
    } catch (e) {
      console.warn(`[review] state of ${key} not read: ${e.message}`);
    }
    states.set(key, state);
  }
  return states;
}

/**
 * @param {object} config
 * @param {object[]} items - queue items to report
 * @param {() => Promise<object>} getAdapter
 * @returns {Promise<{ made_at: string, items: object[] }>} oldest first
 */
export async function buildReview(config, items, getAdapter) {
  const states = items.length > 0 ? await _presentStates(config, items, getAdapter) : new Map();
  const now = Date.now();
  const oldestFirst = [...items].sort((a, b) => Date.parse(_since(a)) - Date.parse(_since(b)));

  return {
    made_at: new Date(now).toISOString(),
    items: oldestFirst.map((item) => {
      const { event, assessment } = item;
      const failure = assessment.assessment_failed ?? null;
      const assessed = !assessment.not_assessed && !failure;
      return {
        id: item.id,
        repo: event.repo,
        number: event.number ?? null,
        type: event.type ?? null,
        title: event.title ?? null,
        url: event.url ?? null,
        author: event.author ?? null,
        status: item.status,
        reason: item.queue_reason ?? null,
        waiting_since: _since(item),
        age_seconds: Math.floor((now - Date.parse(_since(item))) / 1000),
        assessed,
        verdict: assessed ? assessment.verdict : null,
        confidence: assessed ? assessment.confidence : null,
        retry: item.retry ?? null,
        failure: failure && { code: failure.code ?? null, message: failure.message ?? null },
        release_tag: item.release_tag ?? null,
        reassessed_from: item.reassessed_from ?? null,
        state: states.get(`${event.repo}#${event.number}`) ?? null,
      };
    }),
  };
}
