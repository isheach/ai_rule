export const quotaWindows = ['rolling', 'weekly', 'monthly'];
const tokenKeys = ['input', 'output', 'reasoning', 'cache_read', 'cache_write', 'cache_write_5m', 'cache_write_1h'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const add = (a, b) => a !== null && b !== null && Number.isSafeInteger(a + b) ? a + b : null;

export function normalizeQuota(payload) {
  const windows = Object.fromEntries(quotaWindows.map(key => {
    const source = payload?.usage?.[key];
    const percent = count(source?.percent);
    const timestamp = typeof source?.resetsAt === 'string' ? Date.parse(source.resetsAt) : NaN;
    return [key, source && typeof source === 'object' ? {
      status: ['ok', 'rate-limited'].includes(source.status) ? source.status : null,
      percent: percent !== null && percent <= 100 ? percent : null,
      resets_at: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
    } : null];
  }));
  return windows;
}

export function quotaStatus(windows) {
  if (quotaWindows.some(key => windows?.[key]?.status === 'rate-limited' || windows?.[key]?.percent === 100)) return 'rate-limited';
  return quotaWindows.every(key => windows?.[key]?.status === 'ok' && windows[key].percent !== null) ? 'ready' : 'unverified';
}

// OpenCode's cost envelope counts input separately from cache read/write. OpenAI
// protocol input already includes cached reads. Anthropic input is uncached.
export function normalizeUsage(raw, protocol = 'openai-chat-completions') {
  const oc = raw?.opencode;
  const tokens = oc?.tokens;
  const read = count(tokens?.cache_read ?? (protocol === 'anthropic-messages' ? raw?.cache_read_input_tokens :
    protocol === 'openai-responses' ? raw?.input_tokens_details?.cached_tokens : raw?.prompt_tokens_details?.cached_tokens));
  const write5m = count(tokens?.cache_write_5m ?? raw?.cache_creation?.ephemeral_5m_input_tokens);
  const write1h = count(tokens?.cache_write_1h ?? raw?.cache_creation?.ephemeral_1h_input_tokens);
  const write = add(write5m, write1h) ?? count(raw?.cache_creation_input_tokens);
  const rawInput = count(tokens?.input);
  const input = rawInput !== null ? add(add(rawInput, read), write)
    : protocol === 'anthropic-messages' ? add(add(count(raw?.input_tokens), read), write)
    : count(protocol === 'openai-responses' ? raw?.input_tokens : raw?.prompt_tokens);
  const output = count(tokens?.output ?? (protocol === 'openai-chat-completions' ? raw?.completion_tokens : raw?.output_tokens));
  const reasoning = count(tokens?.reasoning ?? (protocol === 'openai-chat-completions'
    ? raw?.completion_tokens_details?.reasoning_tokens : raw?.output_tokens_details?.reasoning_tokens));
  return {
    input, output, reasoning, cache_read: read, cache_write: write, cache_write_5m: write5m, cache_write_1h: write1h,
    cache_hit_rate: input > 0 && read !== null && read <= input ? read / input : null,
    billing_source: ['go', 'go-plus', 'balance', 'byok', 'free'].includes(oc?.billing_source) ? oc.billing_source : null,
    cost: amount(raw?.cost), allowance: amount(oc?.allowance)
  };
}

export function combineUsage(entries, { incomplete = false } = {}) {
  const totals = Object.fromEntries(tokenKeys.map(key => [key, entries.length && !incomplete
    ? entries.map(value => count(value?.[key])).reduce(add, 0) : null]));
  const tracked = entries.length;
  const known = entries.filter(value => tokenKeys.some(key => count(value?.[key]) !== null)).length;
  const billed = new Set(entries.map(value => value?.billing_source ?? null));
  return { ...totals, requests: tracked || null, requests_with_usage: tracked ? known : null, incomplete,
    billing_source: billed.size === 1 ? [...billed][0] : null,
    cache_hit_rate: totals.input > 0 && totals.cache_read !== null && totals.cache_read <= totals.input ? totals.cache_read / totals.input : null };
}

export function usageFromResponse(body, protocol = 'openai-chat-completions', contentType = '') {
  let latest = null;
  if (contentType.includes('text/event-stream')) {
    for (const record of body.split(/\r?\n\r?\n/)) {
      const data = record.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      let event;
      try { event = JSON.parse(data); } catch { continue; }
      if (protocol === 'openai-responses') {
        if (event.type === 'response.completed') latest = event.response?.usage ?? latest;
      } else if (protocol === 'anthropic-messages') {
        if (event.type === 'message_start') latest = event.message?.usage ?? latest;
        if (event.type === 'message_delta' && event.usage) latest = { ...latest, ...event.usage };
      } else if (event.usage) latest = event.usage;
    }
  } else {
    try { latest = JSON.parse(body)?.usage; } catch {}
  }
  return normalizeUsage(latest, protocol);
}
