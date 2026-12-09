export const quotaWindows = ['rolling', 'weekly', 'monthly'];
const tokenKeys = ['input', 'output', 'reasoning', 'cache_read', 'cache_write', 'cache_write_5m', 'cache_write_1h'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const add = (a, b) => a !== null && b !== null && Number.isSafeInteger(a + b) ? a + b : null;

const reportFields = ['input', 'output', 'cache_read', 'cache_write'];
const publicPrice = Object.freeze({ model: 'deepseek-v4.1-flash', date: '2026-12-07', currency: 'USD',
  input: 0.12, cached_input: 0.0024, output: 0.48,
  source: 'https://opencode.ai/docs/console/models/#pricing' });
const balanceSources = new Set(['go', 'go-plus', 'balance', 'free']);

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
    cost: amount(raw?.cost), allowance: amount(oc?.allowance),
    list_cost_usd: amount(oc?.list_cost), cost_is_estimate: oc?.estimated === true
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

function openCodeQuote(usage, model) {
  const official = amount(usage?.list_cost_usd);
  if (official !== null) return { value: official, source: 'opencode-list' };
  if (model !== publicPrice.model || count(usage?.cache_write) !== 0) return null;
  const input = count(usage.input), hit = count(usage.cache_read), output = count(usage.output);
  if (input === null || hit === null || output === null || hit > input) return null;
  const value = ((input - hit) * publicPrice.input + hit * publicPrice.cached_input + output * publicPrice.output) / 1000000;
  return { value, source: 'opencode-reference' };
}

export function reportUsage(samples, { unit = 'requests', missingTasks = 0, from = null, through = null, incomplete = false } = {}) {
  const sums = Object.fromEntries(reportFields.map(key => [key, 0]));
  const coverage = Object.fromEntries(reportFields.map(key => [key, 0]));
  const quoteSources = {};
  let observed = 0, pairedInput = 0, pairedCache = 0, paired = 0;
  let quoteTotal = 0, quoted = 0, balanceTotal = 0, balanceCount = 0;
  for (const { usage, model, isOpenCode, cliEstimate, cacheBasis } of samples) {
    let measured = false;
    for (const key of reportFields) {
      const value = count(usage?.[key]);
      if (value === null) continue;
      sums[key] = add(sums[key], value);
      coverage[key]++;
      measured = true;
    }
    if (measured) observed++;
    const input = count(cacheBasis === undefined ? usage?.input : cacheBasis?.input);
    const read = count(cacheBasis === undefined ? usage?.cache_read : cacheBasis?.read);
    if (input !== null && read !== null && read <= input) {
      pairedInput = add(pairedInput, input);
      pairedCache = add(pairedCache, read);
      paired++;
    }
    const nativeEstimate = amount(cliEstimate);
    const quote = isOpenCode ? openCodeQuote(usage, model)
      : nativeEstimate === null ? null : { value: nativeEstimate, source: 'claude-cli' };
    if (quote) {
      quoted++;
      quoteTotal += quote.value;
      quoteSources[quote.source] = (quoteSources[quote.source] ?? 0) + 1;
    }
    const cost = isOpenCode && balanceSources.has(usage?.billing_source) && usage?.cost_is_estimate !== true
      ? amount(usage?.cost) : null;
    if (cost !== null) {
      balanceCount++;
      balanceTotal += cost;
    }
  }
  const total = samples.length;
  return {
    ...Object.fromEntries(reportFields.map(key => [key, coverage[key] ? sums[key] : null])),
    unit, from, through, total, observed, coverage, missing_tasks: missingTasks, incomplete,
    partial: incomplete || missingTasks > 0 || coverage.input < total || coverage.output < total || paired < total ||
      sums.input === null || sums.output === null || pairedInput === null || pairedCache === null,
    cache_hit_rate: pairedInput > 0 && pairedCache !== null ? pairedCache / pairedInput : null,
    cache_basis: { input: paired ? pairedInput : null, read: paired ? pairedCache : null, samples: paired },
    estimate: { usd: quoted ? amount(quoteTotal) : null, samples: quoted, sources: quoteSources,
      reference: quoteSources['opencode-reference'] ? publicPrice : null },
    balance: { usd: balanceCount ? amount(balanceTotal) : null, samples: balanceCount }
  };
}

export function reportDshUsage(tasks) {
  const samples = [];
  let missingTasks = 0, from = null;
  for (const task of tasks) {
    if (typeof task.started_at === 'string' && Number.isFinite(Date.parse(task.started_at))
      && (from === null || Date.parse(task.started_at) < Date.parse(from))) from = task.started_at;
    if (task.legacy_receipt || !task.usage?.length) {
      missingTasks++;
      continue;
    }
    for (const usage of task.usage ?? []) {
      samples.push({ usage, model: task.executor_settings?.model, isOpenCode: !task.backend || task.backend === 'dsh' });
    }
  }
  return reportUsage(samples, { missingTasks, from });
}

export function normalizeProviderUsage(usage, backend) {
  const read = count(backend === 'claude' ? usage?.cache_read_input_tokens : usage?.cache_read_tokens);
  const write = backend === 'claude' ? count(usage?.cache_creation_input_tokens) : null;
  const ordinary = count(usage?.input_tokens);
  return { input: backend === 'claude' ? add(add(ordinary, read), write) : ordinary,
    output: count(usage?.output_tokens), cache_read: read, cache_write: write };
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
