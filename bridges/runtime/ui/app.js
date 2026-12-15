(() => {
  'use strict';

  const $ = selector => document.querySelector(selector);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  const present = value => value !== null && value !== undefined && value !== '';
  const number = value => typeof value === 'number' && Number.isFinite(value);
  const formatNumber = value => number(value) ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value) : '未提供';
  const modeNames = { 1: '模式 1 · 无峰谷', 2: '模式 2 · 峰时 WorkBuddy', 3: '模式 3 · 原峰谷', 4: '模式 4 · 峰时 Gemini，谷时 DSF' };
  const scheduleModes = Object.keys(modeNames).map(Number);
  const headerModeNames = { 1: '无峰谷', 2: '峰时 WorkBuddy', 3: '原峰谷', 4: '峰时 Gemini' };
  const stateNames = { active: '活动', running: '运行中', tools: '执行工具', starting: '启动中', idle: '闲置', archived: '已归档', unknown: '待确认', 'unknown-live': '待确认', unknown_after_disconnect: '待确认', queued: '排队中', wait_quota: '等待额度', stopping: '停止中', stopped: '已停止', completed: '已完成', cancelled: '已取消', timed_out: '已超时', failed: '失败', refused: '已拒绝', not_accepted: '未受理', schedule_stopped: '峰谷停止' };
  const backendNames = { 'current-chat':'本对话', dsh: 'OpenCode Go DSF', gemini: 'Gemini', 'antigravity-claude': 'Antigravity Claude', claude: 'Claude Code', 'workbuddy-dsf': 'WorkBuddy DSF', hy4: 'HY4' };
  const compactBackendNames = { 'current-chat':'本对话', dsh: 'DSF', 'antigravity-claude': '反重力 Claude', 'workbuddy-dsf': 'WorkBuddy' };
  const settingLabels = { schedule: '峰谷', route: '下一执行者', source: 'Sol 来源' };
  const quotaNames = { ok: '正常', ready: '额度可用', stale: '读数过期', 'rate-limited': '额度或请求受限', unavailable: '读取失败', unverified: '额度待核实', 'invalid-key': '密钥无效', 'no-entitlement': '无订阅权限', 'balance-blocked': '余额计费已阻止' };
  const taskErrors = {
    OPENCODE_GO_RATE_LIMITED: '额度或请求受限', OPENCODE_GO_QUOTA_INVALID_KEY: '额度查询密钥无效',
    OPENCODE_GO_QUOTA_NO_ENTITLEMENT: '无额度查询权限', OPENCODE_GO_QUOTA_NOT_CONFIGURED: '额度保护条件未就绪',
    OPENCODE_GO_BALANCE_BLOCKED: '余额计费已阻止', QUOTA_STOPPED: '旧版额度保护停止',
    OPENCODE_GO_UPSTREAM_UNKNOWN: '推理响应未确认', OPENCODE_GO_LOCAL_TIMEOUT: '推理超时'
  };
  const phaseNames = { unrestricted: '无峰谷限制', peak: '峰时', prepeak: '峰前', offpeak: '谷时' };
  const reasonNames = {
    'calendar-unavailable': '配置峰谷日历后可启用分时模式。',
    'gemini-unavailable': '模式 4 需要可用的 Gemini 纯文本执行入口。',
    'workbuddy-unavailable': '谷时按日历用 DSH。峰时需要接入支持本项目权限的 WorkBuddy 执行入口。',
    'hy4-unavailable': 'HY4 预准入回退需要单独授权和配置。'
  };
  const windowNames = { rolling: '滚动窗口', weekly: '本周', monthly: '本月' };
  const quotaGroups = { gemini: 'Gemini 共享组', 'gemini-flash': 'Gemini Flash', 'gemini-pro': 'Gemini Pro', 'claude-gpt': 'Claude / GPT 共享组' };
  const quotaPeriods = { five_hour: '5 小时', weekly: '每周' };
  const refs = {
    console: $('#console'), body: $('#console-body'), collapse: $('#collapse'), popup: $('#popup'), dashboard: $('#dashboard'),
    toolbar: $('#session-toolbar'), filterToggle: $('#filter-toggle'), headerSettings: $('#header-settings'),
    headerScheduleMode: $('#header-schedule-mode'), schedulePopover: $('#schedule-popover'), closeSchedule: $('#close-schedule'),
    sessionViewButtons: [...document.querySelectorAll('[data-session-view]')], usageColumns: $('.usage-columns'),
    usageNote: $('#session-usage-note'), sessionsPane: $('#sessions-pane'),
    sidebar: $('#settings-pane'), scheduleHeading: $('#schedule-heading'),
    viewButtons: [...document.querySelectorAll('.view-switch button')],
    stateButtons: [...document.querySelectorAll('[data-session-state]')], sessionSearch: $('#session-search'),
    executorFilter: $('#executor-filter'), sessionScroll: $('#sessions-scroll'), filterEmpty: $('#session-empty'), clearFilters: $('#clear-session-filters'),
    conversationList: $('#conversation-list'), archiveList: $('#archive-list'), retentionStatus: $('#retention-status'),
    dot: $('#connection-dot'), connection: $('#connection-label'), connectionDetail: $('#connection-detail'), message: $('#message'),
    revision: $('#revision'), backendActivity: $('#backend-activity'),
    backendDetails: $('#backend-activity')?.closest('details'),
    activeList: $('#active-list'), idleList: $('#idle-list'),
    accounts: $('#account-list'), accountFootnote: $('#account-footnote'), addAccount: $('#add-account'), defaultSchedule: $('#default-schedule'),
    otherSchedules: $('#other-schedule'), otherSearch: $('#other-schedule-search'), otherInput: $('#other-schedule-id'),
    otherResult: $('#other-schedule-result'), otherStatus: $('#other-schedule-status'),
    preview: $('#preview-banner'), previewAddress: $('#preview-address'), quotas: $('#antigravity-quotas'), quotaDialog: $('#quota-dialog'), quotaForm: $('#quota-form'), quotaGroup: $('#quota-group'),
    providerUsage: $('#provider-usage'), providerUsageList: $('#provider-usage-list'),
    refreshAntigravity: $('[data-action="refresh-antigravity"]'), quotaRefreshStatus: $('#quota-refresh-status'),
    opencodeMeta: $('#opencode-meta'), antigravityMeta: $('#antigravity-meta'), settingPopover: $('#setting-popover'),
    renameDialog: $('#rename-dialog'), renameForm: $('#rename-form'), renameName: $('#rename-name'),
    accountDialog: $('#account-dialog'), accountForm: $('#account-form'), accountTitle: $('#account-title'), accountDescription: $('#account-description'),
    accountName: $('#account-name'), accountPool: $('#account-pool'), accountParallel: $('#account-parallel'), accountKey: $('#account-key'),
    keyOptional: $('#key-optional'), extraConfirmation: $('#extra-usage-confirmation'), extraDisabled: $('#extra-usage-disabled')
  };
  let snapshot = null;
  let csrf = null;
  let quotaRefreshing = false;
  let quotaRefreshError = '';
  let quotaRefreshFailureCheckedAt = null;
  let live = false;
  let authenticated = true;
  let busy = false;
  let renameTarget = null;
  let accountTarget = null;
  let dialogRevision = null;
  const windowMode = new URLSearchParams(location.search);
  const narrowLayoutQuery = window.matchMedia('(max-width: 760px)');
  const popup = windowMode.get('popup') === '1' || windowMode.get('desktop') === '1';
  const bindingSelections = new Map();
  const scheduleSelections = new Map();
  const routeSelections = new Map();
  const sourceSelections = new Map();
  const pendingCommands = new Map();
  const openDetails = new Set();
  const openSessionDetails = new Set();
  const expandedRows = new Set();
  const sessionRows = new Map();
  const lastMarkup = new WeakMap();
  let sessions = new Map();
  let selectedState = 'all', selectedExecutor = '';
  const sessionViewKey = 'dsh-console.session-view';
  let usageView = false;
  try { usageView = localStorage.getItem(sessionViewKey) === 'usage'; } catch { /* The panel can run without local preferences. */ }
  let rowEditor = null;
  let schedulePopoverOpen = false;
  let conversationRoutes = new Map();
  let schedules = new Map();
  let otherScopes = new Set();
  let otherScope = null;

  function showMessage(message, error = false) {
    refs.message.textContent = message;
    refs.message.classList.toggle('error', error);
    refs.message.hidden = !message;
    document.querySelectorAll('.dialog-message').forEach(element => {
      element.textContent = error ? message : '';
      element.hidden = !error || !message;
    });
  }

  function setConnection(label, detail, state = '') {
    refs.connection.textContent = label;
    refs.connectionDetail.textContent = detail;
    refs.dot.className = `status-dot ${state}`.trim();
  }

  function permitted() { return Boolean(snapshot && number(snapshot.revision) && csrf && live && authenticated && !busy); }
  function accountName(id) {
    if (!present(id)) return '未绑定';
    const match = (snapshot?.accounts || []).find(item => item.id === id);
    return match?.name || String(id);
  }
  function stateLabel(state) { return stateNames[state === 'unknown_after_disconnect' ? 'unknown-live' : state] || (present(state) ? String(state) : '未提供'); }
  function modeLabel(mode) { return modeNames[mode] || (present(mode) ? `模式 ${mode}` : '未提供'); }
  function quotaLabel(status) { return quotaNames[status] || (present(status) ? String(status) : '未提供'); }
  function versionLabel(value) { return present(value) ? `v${value}` : '版本未提供'; }
  function stateTone(state) {
    if (['active', 'running', 'tools', 'completed'].includes(state)) return 'success';
    if (['queued', 'wait_quota', 'starting', 'stopping', 'schedule_stopped'].includes(state)) return 'waiting';
    if (['unknown', 'unknown-live', 'unknown_after_disconnect'].includes(state)) return 'attention';
    if (['failed', 'refused', 'not_accepted', 'timed_out'].includes(state)) return 'danger';
    return 'neutral';
  }
  function statusBadge(state) {
    return `<span class="badge ${stateTone(state)}"><span class="badge-dot" aria-hidden="true"></span>${escape(stateLabel(state))}</span>`;
  }
  function quotaFreshness(account) {
    if (!account?.quota_usage_at) return { label: '待读取', tone: 'neutral' };
    return account.quota_usage_cached ? { label: '历史', tone: 'waiting' } : { label: '实时', tone: 'success' };
  }
  function safeId(value) { return String(value).replace(/[^A-Za-z0-9_-]/g, '_'); }
  function copyableId(label, value, focusKey) {
    if (!present(value)) return `<p class="session-id"><span>${escape(label)}</span> <span>未提供</span></p>`;
    return `<p class="session-id"><span>${escape(label)}</span> <code>${escape(value)}</code><button type="button" class="copy-id" data-action="copy-id" data-copy-value="${escape(value)}" data-focus-key="${escape(focusKey)}" aria-label="复制${escape(label)}">复制</button></p>`;
  }
  function metric(label, value) { return `<div><span class="metric-label">${escape(label)}</span><span class="metric-value">${escape(value)}</span></div>`; }
  function usageMarkup(usage) {
    const rate = usage?.cache_hit_rate;
    const rateText = number(rate) && rate >= 0 && rate <= 1 ? `${formatNumber(rate * 100)}%` : '未提供';
    return '<div class="metrics">' + [metric('输入', formatNumber(usage?.input)), metric('输出', formatNumber(usage?.output)), metric('缓存读取', formatNumber(usage?.cache_read)), metric('缓存写入', formatNumber(usage?.cache_write)), metric('缓存命中率', rateText)].join('') + '</div>';
  }
  function usageBlock(label, usage) {
    const coverage = number(usage?.requests) && number(usage?.requests_with_usage) ? `${formatNumber(usage.requests_with_usage)} / ${formatNumber(usage.requests)}` : '';
    const hasMetrics = ['input', 'output', 'cache_read', 'cache_write', 'cache_hit_rate'].some(key => number(usage?.[key]));
    if (!hasMetrics && !coverage) return `<p class="field-note">${escape(label)} · 暂无用量记录</p>`;
    return `<div class="usage-heading"><strong>${escape(label)}</strong>${coverage ? `<span>有用量记录 / 跟踪记录 ${escape(coverage)}</span>` : ''}</div>${hasMetrics ? usageMarkup(usage) : ''}`;
  }
  const fixed = (value, digits, lowerBound) => {
    const scale = 10 ** digits;
    const scaled = value * scale;
    const adjusted = lowerBound ? Math.floor(scaled + scaled * Number.EPSILON) / scale : value;
    return adjusted.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  };
  function compactTokens(value, lowerBound) {
    if (!number(value)) return '未提供';
    if (value < 10000) return formatNumber(value);
    if (value < 1000000) return `${fixed(value / 10000, 1, lowerBound)}万`;
    if (value < 100000000) return `${fixed(value / 10000, 0, lowerBound)}万`;
    return `${fixed(value / 100000000, 2, lowerBound)}亿`;
  }
  function estimatedDollars(amount, lowerBound = false) {
    if (!number(amount) || amount < 0) return '未提供';
    if (amount === 0) return 'US$0';
    if (amount < 0.0001) return '<US$0.0001';
    return `US$${fixed(amount, amount < 1 ? 4 : 2, lowerBound)}`;
  }
  function reportScope(report) {
    if (!report) return '暂无用量记录';
    if (report.unit === 'cumulative') return `服务回执累计${report.through ? ` · 截至 ${formatDate(report.through)}` : ''}${report.partial ? ' · 部分可见' : ''}`;
    const unit = report.unit === 'sessions' ? '个会话' : report.unit === 'runs' ? '次执行' : '次请求';
    const covered = report.total ? `用量 ${report.observed} / ${report.total} ${unit}` : '暂无用量记录';
    return `${covered}${report.missing_tasks ? ` · ${report.missing_tasks} 个任务未报告请求用量` : ''}`;
  }
  function usageTiles(report, className) {
    const rate = number(report?.cache_hit_rate) ? `${(report.cache_hit_rate * 100).toFixed(1)}%` : '未提供';
    const cacheDetail = number(report?.cache_basis?.input)
      ? `命中 ${formatNumber(report.cache_basis.read)} token，占同批有记录输入 ${formatNumber(report.cache_basis.input)} token`
      : '缺少可配对的输入与命中数据';
    const partial = samples => Boolean(report?.incomplete || report?.missing_tasks || (samples ?? 0) < (report?.total ?? 0));
    const estimate = estimatedDollars(report?.estimate?.usd, partial(report?.estimate?.samples));
    const make = (key, label, value, detail, samples) => {
      const missing = value === '未提供';
      const limited = partial(samples);
      const bound = limited && key !== 'cache' && !missing && !value.startsWith('<');
      const coverage = number(samples) && report?.total ? `覆盖 ${samples} / ${report.total} 条记录` : '';
      const scope = [coverage, report?.missing_tasks ? `${report.missing_tasks} 项缺少用量记录` : '',
        limited && !missing ? (key === 'cache' ? '按已覆盖回执计算' : '实际累计可能更高') : ''].filter(Boolean).join(' · ');
      const accessible = missing ? '无数据' : `${label} ${bound ? '至少 ' : ''}${value}${scope ? `，${scope}` : ''}${key === 'cost' && limited ? '，部分覆盖' : ''}${key === 'cost' ? '，官方标价估算，实际扣款以回执为准' : ''}`;
      const partialMark = key === 'cost' && limited && !missing ? '<i class="usage-partial" aria-hidden="true">部分</i>' : '';
      return `<div class="usage-tile" data-usage-metric="${key}" title="${escape([missing ? '未提供' : '', detail, scope].filter(Boolean).join(' · '))}"><span>${label}</span><strong${missing ? ' class="missing-usage"' : ''} aria-label="${escape(accessible)}">${bound ? '<i class="usage-lower-bound" aria-hidden="true">≥</i>' : ''}${escape(missing ? '—' : value)}</strong>${partialMark}</div>`;
    };
    const inputCoverage = report?.coverage?.input, outputCoverage = report?.coverage?.output;
    return `<div class="${className}" aria-label="${escape(reportScope(report))}">${make('input', '输入 token', compactTokens(report?.input, partial(inputCoverage)), `输入 ${formatNumber(report?.input)} token`, inputCoverage)}${make('output', '输出 token', compactTokens(report?.output, partial(outputCoverage)), `输出 ${formatNumber(report?.output)} token`, outputCoverage)}${make('cache', '缓存命中率', rate, cacheDetail, report?.cache_basis?.samples)}${make('cost', '参考费用', estimate, '官方标价估算，实际扣款以回执为准', report?.estimate?.samples)}</div>`;
  }
  function reportDetails(report) {
    if (!report) return '';
    const price = report.estimate?.reference;
    const sources = report.estimate?.sources ?? {};
    const sourceText = [sources['opencode-list'] ? `OpenCode 回执标价 ${sources['opencode-list']} 笔` : '',
      price ? `OpenCode ${price.model} ${price.date} 公开参考价 ${sources['opencode-reference']} 笔` : '',
      sources['claude-cli'] ? `Claude CLI 估算 ${sources['claude-cli']} 笔` : ''].filter(Boolean).join(' · ');
    const scope = reportScope(report);
    const cache = number(report.cache_basis?.input)
      ? `缓存命中率 ${number(report.cache_hit_rate) ? `${formatNumber(report.cache_hit_rate * 100)}%` : '未提供'} · 命中 ${formatNumber(report.cache_basis.read)} / 输入 ${formatNumber(report.cache_basis.input)} token，覆盖 ${report.cache_basis.samples} 条记录`
      : '缺少可配对的缓存读取记录';
    const quote = number(report.estimate?.usd) ? `${estimatedDollars(report.estimate.usd)} · 覆盖 ${report.estimate.samples} / ${report.total}` : '未提供';
    const cost = number(report.balance?.usd) ? `<p class="field-note">OpenCode 回执余额扣款 ${escape(estimatedDollars(report.balance.usd))} · 覆盖 ${report.balance.samples} / ${report.total}</p>` : '';
    return `<div class="usage-detail"><div class="usage-heading"><strong>用量与参考费用</strong><span>${escape(scope)}${report.partial ? ' · 数据部分覆盖' : ''}</span></div><div class="metrics">${metric('输入 token', formatNumber(report.input))}${metric('输出 token', formatNumber(report.output))}${metric('命中 token', formatNumber(report.cache_read))}${metric('缓存写入', formatNumber(report.cache_write))}</div><p class="field-note">${escape(cache)}</p><p class="field-note">参考费用 ${escape(quote)}${sourceText ? ` · ${escape(sourceText)}` : ''}</p>${cost}</div>`;
  }
  function taskMarkup(id, tasks) {
    if (!Array.isArray(tasks) || !tasks.length) return '';
    const values = tasks.map(task => {
      if (typeof task === 'string') return task;
      if (!task || typeof task !== 'object') return '';
      const check = task.quota_check;
      const cause = task.error_code === 'OPENCODE_GO_QUOTA_UNVERIFIED'
        ? `${quotaLabel(check?.status ?? 'unverified')}，未发推理` : taskErrors[task.error_code];
      const verified = cause && check?.last_verified_at ? `最近成功 ${formatReset(check.last_verified_at)}` : '';
      return [task.name || task.title || task.id, task.state || task.status ? stateLabel(task.state || task.status) : '', cause, verified].filter(present).join(' · ');
    }).filter(Boolean);
    const key = `tasks:${id}`;
    return values.length ? `<details class="task-details" data-detail-key="${escape(key)}"${openDetails.has(key) ? ' open' : ''}><summary data-focus-key="${escape(key)}">最近任务（${values.length}）</summary><p class="task-line">${escape(values.join('；'))}</p></details>` : '';
  }
  function sessionTitle(item) {
    const name = item.name || '未命名会话';
    const channel = item.backend ? backendNames[item.backend] ?? item.backend : '';
    const model = typeof item.model === 'string' ? item.model : '';
    const fullExecutor = [channel, model].filter(present).join(' · ');
    const shortChannel = item.backend === 'antigravity-claude' ? '反重力' : channel;
    const executor = model && !model.toLowerCase().startsWith(channel.toLowerCase()) && shortChannel
      ? `${shortChannel} · ${model}` : model || shortChannel;
    const status = item.kind === 'conversation' ? '<span class="badge neutral">仅设置</span>' :
      item.waiting_for_quota ? '<span class="badge waiting">核实额度中，原任务保留</span>' : statusBadge(item.state);
    return `<div class="session-name"><div class="session-status">${status}</div><h4 title="${escape(name)}">${escape(name)}</h4><span class="session-executor" title="${escape(fullExecutor)}">${escape(executor)}</span></div>`;
  }
  function sessionActionsMarkup(item) {
    const name = item.name || '未命名会话';
    if (item.archive) return `<button type="button" class="row-action" aria-label="恢复 ${escape(name)}" data-action="restore-session" data-id="${escape(item.id)}" disabled>恢复</button>`;
    if (item.kind === 'conversation' || (item.kind === 'provider' && !item.session_id)) return '';
    return `<button type="button" class="row-action" aria-label="重命名 ${escape(name)}" data-action="rename" data-id="${escape(item.id)}" data-focus-key="rename:${escape(item.id)}">改名</button>`;
  }
  function sessionDetails(item) {
    const id = String(item.id ?? '');
    if (item.archive) {
      const handle = item.kind === 'provider' ? item.session_id ?? id : id;
      return `${copyableId('会话 ID', handle, `copy-id:${id}:archive`)}<p class="field-note">末次活动 ${escape(formatDate(item.archive.last_activity_at))} · 归档于 ${escape(formatDate(item.archive.at))}</p>${reportDetails(item.usage_report)}${taskMarkup(id, item.tasks)}`;
    }
    const acceptedMode = item.active_task_id && present(item.schedule_mode)
      ? `<p class="field-note">已接单 · 模式 ${escape(item.schedule_mode)}</p>` : '';
    if (item.kind === 'provider') {
      const usage = item.usage;
      const metrics = usage ? { input: usage.input_tokens, output: usage.output_tokens,
        reasoning: usage.thinking_tokens, cache_read: usage.cache_read_tokens } : null;
      return `${copyableId('模型会话', item.session_id, `copy-id:${id}:provider`)}${acceptedMode}${taskMarkup(id, item.tasks)}${reportDetails(item.usage_report) || usageBlock('会话累计', metrics)}`;
    }
    const boundId = item.binding?.account_id;
    const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
    const usableAccounts = accounts.filter(account => number(account.credential_version) && account.credential_version > 0);
    const unsupportedBackend = present(item.backend) && item.backend !== 'dsh';
    const selection = bindingSelections.get(id);
    const selected = usableAccounts.some(account => account.id === selection) ? selection : (usableAccounts.some(account => account.id === boundId) ? boundId : usableAccounts[0]?.id);
    const options = accounts.map(account => `<option value="${escape(account.id)}"${account.id === selected ? ' selected' : ''}${!usableAccounts.includes(account) ? ' disabled' : ''}>${escape(account.name || account.id)} · ${escape(versionLabel(account.credential_version))}</option>`).join('');
    const boundAccount = accounts.find(account => account.id === boundId);
    const versionChanged = present(item.binding?.version) && present(boundAccount?.credential_version) && String(item.binding.version) !== String(boundAccount.credential_version);
    const controller = item.controller;
    const controllerText = controller ? [present(controller.source) ? `来源 ${controller.source}` : '', present(controller.scope) ? `范围 ${controller.scope}` : '', present(controller.epoch) ? `轮次 ${controller.epoch}` : ''].filter(Boolean).join(' · ') || '信息未提供' : '暂无活动协调者';
    const controllerSession = controller?.session_id ? copyableId('协调者会话', controller.session_id, `copy-id:${id}:controller`) : '';
    const bindingText = item.binding ? `${accountName(boundId)} · ${versionLabel(item.binding.version)}` : '未绑定';
    const pending = item.pending_binding ? `<p class="notice">切换待生效 → ${escape(accountName(item.pending_binding.account_id))} · ${escape(versionLabel(item.pending_binding.version ?? item.pending_binding.credential_version))}</p>` : '';
    const versionNotice = versionChanged && !item.pending_binding ? `<p class="notice">账号版本与当前绑定不同（${escape(versionLabel(boundAccount.credential_version))}）；选择该账号并申请切换以应用。</p>` : '';
    const currentTask = item.active_task_id && Array.isArray(item.tasks) ? item.tasks.find(task => task?.id === item.active_task_id) : null;
    const currentKey = `current:${id}`;
    const currentUsage = currentTask ? `<details class="task-details" data-detail-key="${escape(currentKey)}"${openDetails.has(currentKey) ? ' open' : ''}><summary data-focus-key="${escape(currentKey)}">当前任务用量</summary>${copyableId('任务 ID', currentTask.id, `copy-id:${id}:task`)}${usageBlock('当前任务', currentTask.usage)}</details>` : '';
    const bindingActions = unsupportedBackend || !usableAccounts.length
      ? `<p class="field-note">${unsupportedBackend ? '此渠道不支持 OpenCode Go 账号绑定。' : '无可切换的 OpenCode Go 账号。'}</p>`
      : `<div class="binding-actions"><select aria-label="${escape(item.name || id)} 的目标账号" data-bind-select="${escape(id)}" data-focus-key="binding:${escape(id)}"${item.pending_binding ? ' disabled' : ''}>${options}</select><button type="button" class="button" data-action="rebind" data-id="${escape(id)}" data-focus-key="rebind:${escape(id)}" disabled>申请切换</button></div>`;
    return `${copyableId('DSF ID', id, `copy-id:${id}:dsf`)}<div class="details"><span>协调者 <strong>${escape(controllerText)}</strong></span><span>绑定 <strong>${escape(bindingText)}</strong></span>${present(item.backend) ? `<span>渠道 <strong>${escape(item.backend)}</strong></span>` : ''}</div>${controllerSession}${acceptedMode}${taskMarkup(id, item.tasks)}${reportDetails(item.usage_report) || usageBlock('会话累计', item.usage)}${currentUsage}${pending}${versionNotice}${bindingActions}`;
  }
  function quotaHead(kind) {
    return `<div class="quota-table-head" aria-hidden="true"><span>周期</span><span></span><span>${kind === 'used' ? '已用' : '剩余'}</span><span>重置</span></div>`;
  }
  function quotaLine(label, value, kind, origin = '') {
    const raw = kind === 'used' ? value?.percent : value?.remaining_percent;
    const hasValue = number(raw) && raw >= 0 && raw <= 100;
    const percent = hasValue ? `${formatNumber(raw)}%` : '—';
    let tone = '';
    if (hasValue) {
      if (kind === 'used') tone = raw >= 95 ? 'danger' : raw >= 80 ? 'waiting' : '';
      else tone = raw <= 5 ? 'danger' : raw <= 20 ? 'waiting' : '';
    }
    let reset = value?.resets_at ? formatReset(value.resets_at) : '—';
    let abnormal = false;
    if (kind === 'used' && (value?.status === 'rate-limited' || raw === 100)) {
      reset = hasValue && raw >= 100 ? '已用尽' : '受限';
      abnormal = true;
      if (!tone) tone = 'waiting';
    } else if (kind === 'remaining' && value?.expired) {
      reset = '已过期'; abnormal = true;
      if (!tone) tone = 'waiting';
    } else if (kind === 'remaining' && hasValue && raw <= 0) {
      reset = '已用尽'; abnormal = true;
    }
    const detail = abnormal ? reset : reset === '—' ? '' : `重置 ${reset}`;
    const aria = `${label}，${kind === 'used' ? '已用' : '剩余'} ${percent}${detail ? `，${detail}` : ''}${origin ? `，${origin}` : ''}`;
    const meter = hasValue ? `<progress class="meter" max="100" value="${raw}" aria-label="${escape(aria)}"></progress>` : '<span class="meter" aria-hidden="true"></span>';
    return `<div class="quota-line${tone ? ` tone-${tone}` : ''}" role="group" aria-label="${escape(aria)}"><span class="quota-period">${escape(label)}${origin ? ` <small>${escape(origin)}</small>` : ''}</span>${meter}<span class="quota-percent">${escape(percent)}</span><span class="quota-reset${abnormal ? ' is-status' : ''}" title="${escape(value?.reset_estimated ? '预计重置时间' : detail)}">${escape(reset)}</span></div>`;
  }
  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  }
  function formatClock(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  }
  function formatReset(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getMonth() + 1}/${date.getDate()} ${formatClock(date)}`;
  }
  function accountMarkup(account) {
    const status = quotaLabel(account.quota_status);
    const statusTone = !account.quota_status ? 'neutral' : account.quota_status === 'ready' ? 'success'
      : ['invalid-key', 'no-entitlement', 'balance-blocked'].includes(account.quota_status) ? 'danger' : 'waiting';
    const freshness = quotaFreshness(account);
    const usage = account.usage || {};
    const meta = [present(account.pool_id) ? `池 ${account.pool_id}` : '', present(account.credential_version) ? `凭据 ${versionLabel(account.credential_version)}` : '', number(account.active_count) ? `活动 ${formatNumber(account.active_count)}${number(account.max_parallel) ? ` / ${formatNumber(account.max_parallel)}` : ''}` : ''].filter(Boolean).join(' · ');
    const detailKey = `account:${account.id}`;
    const reading = account.quota_usage_at
      ? `${account.quota_usage_cached ? '<span class="data-freshness waiting">历史</span>' : ''}<span>最近成功 ${escape(formatReset(account.quota_usage_at))}</span>`
      : '<span>暂无新记录</span>';
    const table = `${quotaHead('used')}${Object.entries(windowNames).map(([key, label]) => quotaLine(label, usage[key], 'used')).join('')}`;
    const began = new Date(account.usage_report?.from ?? NaN);
    const scope = Number.isNaN(began.getTime()) ? '本机累计（自首次记录）'
      : `本机累计 · 自 ${new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' }).format(began)} 起`;
    const accounting = `<div class="account-usage"><p>${escape(scope)}</p>${usageTiles(account.usage_report, 'account-metrics')}</div>`;
    return `<article class="account-row" data-account="${escape(account.id)}"><div class="account-top"><div class="account-name"><strong>${escape(account.name || '未命名账号')}</strong>${account.quota_status !== 'ready' ? `<span class="badge ${statusTone}">${escape(status)}</span>` : ''}</div><button type="button" class="link-button" data-action="edit-account" data-id="${escape(account.id)}" data-focus-key="edit:${escape(account.id)}">编辑</button></div><div class="account-caption">${reading}</div><div class="quota-table">${table}</div>${accounting}<details class="task-details" data-detail-key="${escape(detailKey)}"${openDetails.has(detailKey) ? ' open' : ''}><summary data-focus-key="${escape(detailKey)}">账号详情</summary><div class="account-detail-line">${account.quota_status !== 'ready' ? `<span class="badge ${statusTone}">${escape(status)}</span>` : ''}${freshness.label === '待读取' ? '' : `<span class="data-freshness ${freshness.tone}">${freshness.label}</span>`}<span>${escape(account.quota_usage_at ? `最近成功 ${formatReset(account.quota_usage_at)}` : '暂无新记录')}</span></div>${meta ? `<p class="account-meta">${escape(meta)}</p>` : ''}${reportDetails(account.usage_report) || usageBlock('账号累计', account.tokens)}</details></article>`;
  }
  function scheduleValue(schedule) {
    if (schedule?.inherited) return 'inherit';
    return scheduleModes.includes(schedule?.mode) ? String(schedule.mode) : '';
  }
  function renderSchedule(container, schedule, key, name, unavailable = '服务未提供峰谷设置。') {
    if (!schedule) { updateMarkup(container, `<p class="field-note">${escape(unavailable)}</p>`); return; }
    const { scope } = schedule;
    const global = scope === 'runtime';
    const current = scheduleValue(schedule);
    const modes = Array.isArray(schedule.modes) ? schedule.modes : [];
    const defaultMode = schedules.get('runtime')?.mode;
    const inherited = !global && typeof schedule.inherited === 'boolean'
      ? `<option value="inherit">继承全局${scheduleModes.includes(defaultMode) ? `（模式 ${defaultMode}）` : ''}</option>` : '';
    const placeholder = current ? '' : '<option value="" disabled>当前模式未提供</option>';
    const options = placeholder + inherited + scheduleModes.map(mode => {
      const info = modes.find(item => Number(item.mode) === mode);
      const disabled = (info?.selectable ?? info?.ready) !== true;
      const suffix = !info ? ' · 状态未提供' : disabled ? ' · 未就绪'
        : info.reason === 'workbuddy-unavailable' ? ' · 峰时需接入' : '';
      return `<option value="${mode}"${disabled ? ' disabled' : ''}>${escape(modeLabel(mode))}${suffix}</option>`;
    }).join('');
    const selected = modes.find(info => Number(info.mode) === schedule.mode);
    const missingCalendar = global && modes.some(info => info.reason === 'calendar-unavailable');
    const reason = selected?.reason ?? (missingCalendar ? 'calendar-unavailable'
      : selected?.fallback_ready === false ? 'hy4-unavailable' : null);
    const phase = global && schedule.phase ? `<span class="schedule-phase">${escape(phaseNames[schedule.phase] || schedule.phase)}</span>` : '';
    updateMarkup(container, `<div class="schedule-block ${global ? 'default-schedule' : ''}"><div class="compact-field schedule-actions"><span class="control-label">峰谷</span><select aria-label="${escape(name)}的峰谷模式" data-schedule-select="${escape(key)}" data-scope="${escape(scope)}" data-focus-key="schedule:${escape(key)}">${options}</select><button type="button" class="button small inline-apply" data-action="set-schedule" data-scope="${escape(scope)}" data-focus-key="apply:${escape(key)}" aria-label="应用 ${escape(name)}的峰谷模式" disabled>应用</button>${phase}</div>${reason ? `<p class="mode-help">${escape(reasonNames[reason] || reason)}</p>` : ''}</div>`);
    const select = container.querySelector('[data-schedule-select]');
    const draft = scheduleSelections.get(key);
    const desired = draft?.scope === scope && [...select.options].some(option => option.value === draft.value) ? draft.value : current;
    if (select.value !== desired) select.value = desired;
  }
  function antigravityMarkup(samples, reading) {
    const records = new Map(samples.map(sample => [sample.group, sample]));
    const separateGemini = records.has('gemini-flash') || records.has('gemini-pro');
    return Object.entries(quotaGroups).filter(([group]) => records.has(group) || group === 'claude-gpt' || (group === 'gemini' && !separateGemini)).map(([group, label]) => {
      const sample = records.get(group);
      const windows = Object.entries(quotaPeriods).map(([key, name]) => {
        const value = sample?.windows?.[key];
        const official = value?.source === 'official-antigravity-cli';
        const previous = value?.expired || (official && reading && (reading.status !== 'ready' || value.recorded_at !== reading.checked_at));
        const origin = !value ? '' : !official ? '手工' : previous ? '历史' : '';
        return quotaLine(name, value, 'remaining', origin);
      }).join('');
      return `<article class="quota-row"><h3 class="quota-group">${escape(label)}</h3><div class="quota-table">${quotaHead('remaining')}${windows}</div></article>`;
    }).join('');
  }
  function renderAntigravityStatus(reading) {
    if (quotaRefreshing || !reading) return;
    if (quotaRefreshError && reading.status === 'ready' && reading.checked_at !== quotaRefreshFailureCheckedAt) {
      quotaRefreshError = '';
      quotaRefreshFailureCheckedAt = null;
    }
    refs.antigravityMeta.textContent = reading.status === 'ready' ? `剩余额度 · 官方读取 ${formatClock(reading.checked_at)}` : '剩余额度';
    if (quotaRefreshError && reading.status !== 'refreshing') {
      refs.quotaRefreshStatus.hidden = false;
      refs.quotaRefreshStatus.textContent = quotaRefreshError;
      refs.quotaRefreshStatus.classList.add('error');
      return;
    }
    const failed = reading.status === 'unavailable';
    const base = reading.status === 'refreshing' ? '正在读取官方额度…'
      : reading.status === 'ready' ? `官方读取 ${formatDate(reading.checked_at)}`
      : reading.message || (failed ? '官方额度读取失败。' : '等待官方额度。');
    const retry = failed ? `已保留上次数据，可直接重试${reading.next_attempt_at ? `；自动重试 ${formatDate(reading.next_attempt_at)}` : ''}` : '';
    const text = [base, retry].filter(Boolean).join(' · ');
    refs.quotaRefreshStatus.hidden = reading.status === 'ready';
    refs.quotaRefreshStatus.textContent = text;
    refs.quotaRefreshStatus.classList.toggle('error', failed);
  }
  function renderProviderUsage(reports) {
    const known = Array.isArray(reports) ? reports : [];
    refs.providerUsage.hidden = !known.length;
    updateMarkup(refs.providerUsageList, known.map(item => {
      const label = item.backend === 'gemini' ? 'Gemini' : '反重力 Claude';
      return `<section class="provider-usage-row"><h3>${label}</h3>${usageTiles(item.usage_report, 'account-metrics provider-metrics')}<p class="field-note">${escape(reportScope(item.usage_report))}${item.usage_report?.partial ? ' · 部分' : ''}</p></section>`;
    }).join(''));
  }
  function updateMarkup(element, html) {
    if (lastMarkup.get(element) === html) return;
    element.innerHTML = html;
    lastMarkup.set(element, html);
  }
  function editorSettings(type, item) {
    const scope = item.schedule_scope;
    if (type === 'schedule') {
      const schedule = schedules.get(scope);
      if (!schedule) return null;
      const current = scheduleValue(schedule);
      const options = scheduleModes.map(mode => {
        const info = schedule.modes?.find(entry => Number(entry.mode) === mode);
        const disabled = (info?.selectable ?? info?.ready) !== true;
        const note = info?.reason && reasonNames[info.reason];
        return { value: String(mode), label: `${modeLabel(mode)}${disabled ? ' · 未就绪' : ''}`, disabled, note };
      });
      if (typeof schedule.inherited === 'boolean') options.unshift({ value: 'inherit', label: globalModeLabel(schedules.get('runtime')?.mode) });
      const chosen = scheduleSelections.get(item.id)?.value ?? current;
      return { options, current, chosen, scope, action: 'set-schedule', label: '保存' };
    }
    const route = conversationRoutes.get(scope);
    if (!route) return null;
    if (type === 'route') {
      const choices = Array.isArray(snapshot.route_choices) ? snapshot.route_choices : [];
      const options = [...new Set([...choices, route.backend].filter(present))].map(value =>
        ({ value, label: backendNames[value] ?? value, disabled: !choices.includes(value) }));
      return { options, current: route.backend, chosen: routeSelections.get(scope) ?? route.backend, scope,
        action: 'set-conversation-route', label: '保存' };
    }
    const sol = snapshot.sol_coordinator;
    const current = route.coordinator_mode ?? 'subscription';
    const options = [{ value: 'subscription', label: '订阅' }, { value: 'api', label: '受保护 API' }]
      .map(option => ({ ...option, disabled: !sol?.configured }));
    const note = sol?.ready ? '' : !sol?.configured ? '本项目尚未配置受保护 API'
      : sol.code === 'SOL_BROKER_CHECKING' ? '正在检查受保护 API' : '受保护 API 暂不可用';
    return { options, current, chosen: sourceSelections.get(scope) ?? current, scope, note,
      action: 'set-sol-coordinator-mode', label: '保存' };
  }
  function globalModeLabel(mode) {
    if (mode === 4) return '全局 · 峰时 Gemini，谷时 DSF';
    return `全局 · ${mode === 1 ? '无峰谷' : mode === 2 ? '峰时 WorkBuddy' : mode === 3 ? '原峰谷' : '沿用设置'}`;
  }
  function renderSessionControls(row, item) {
    const id = row.dataset.session;
    const schedule = item.archive ? null : schedules.get(item.schedule_scope);
    const route = item.archive ? null : conversationRoutes.get(item.schedule_scope);
    const values = {};
    if (schedule) values.schedule = schedule.inherited
      ? { text: globalModeLabel(schedules.get('runtime')?.mode ?? schedule.mode), inherited: true }
      : { text: present(schedule.mode) ? `模式 ${schedule.mode}` : '未提供', full: modeLabel(schedule.mode), altered: schedule.inherited === false };
    if (route) {
      values.route = { text: compactBackendNames[route.backend] ?? backendNames[route.backend] ?? route.backend ?? '默认', altered: route.source === 'conversation' };
      values.source = route.coordinator_mode === 'api' ? { text: '保护 API', full: '受保护 API', altered: true } : { text: '订阅' };
    }
    const active = rowEditor?.id === id && Object.hasOwn(values, rowEditor.type) ? rowEditor.type : '';
    row.classList.toggle('editing', Boolean(active));
    row.classList.toggle('needs-review', stateTone(item.state) === 'attention');
    const triggers = row.querySelector('.inline-triggers');
    updateMarkup(triggers, Object.entries(values).map(([type, value]) =>
      `<button type="button" class="setting-trigger${value.altered ? ' is-altered' : ''}${value.inherited ? ' is-inherited' : ''}" data-setting="${type}" data-focus-key="trigger:${type}:${escape(id)}" aria-controls="setting-popover" aria-expanded="${type === active}" aria-label="${settingLabels[type]} ${escape(value.full ?? value.text)}" title="${settingLabels[type]} ${escape(value.full ?? value.text)}"><span class="setting-label">${settingLabels[type]}</span>${type === 'source' && value.altered ? '<span class="lock-icon" aria-hidden="true"></span>' : ''}<strong>${escape(value.text)}</strong></button>`).join(''));
    const inline = row.querySelector('.inline-settings');
    inline.hidden = !Object.keys(values).length;
    const summary = row.querySelector('.session-summary');
    if (summary) {
      const summaryText = [
        values.schedule ? `${settingLabels.schedule} ${values.schedule.text}` : '',
        values.route ? `${settingLabels.route} ${values.route.text}` : '',
        values.source ? `${settingLabels.source} ${values.source.text}` : ''
      ].filter(Boolean).join(' · ');
      summary.textContent = summaryText;
      summary.title = summaryText;
    }
    if (narrowLayoutQuery.matches) {
      const menu = row.querySelector('.session-menu');
      if (triggers.parentElement !== menu) menu.insertBefore(triggers, menu.firstElementChild);
    } else if (triggers.parentElement !== inline) {
      inline.append(triggers);
    }
  }
  function activeSetting() {
    const row = rowEditor && sessionRows.get(rowEditor.id);
    return row?.isConnected ? row.querySelector(`[data-setting="${rowEditor.type}"]`) : null;
  }
  function positionEditor() {
    const popup = refs.settingPopover;
    const anchor = activeSetting();
    if (!anchor || popup.hidden) return;
    const box = anchor.getBoundingClientRect();
    const list = refs.sessionScroll.getBoundingClientRect();
    if (box.bottom <= list.top || box.top >= list.bottom || !box.width) {
      closeRowEditor(anchor.closest('[data-session]'), false);
      return;
    }
    const gap = 6, margin = 8;
    const { width, height } = popup.getBoundingClientRect();
    const left = Math.max(margin, Math.min(box.left, innerWidth - width - margin));
    const top = box.bottom + gap + height <= innerHeight - margin || box.top < innerHeight / 2
      ? Math.min(box.bottom + gap, innerHeight - height - margin) : box.top - height - gap;
    popup.style.left = `${left}px`;
    popup.style.top = `${Math.max(margin, top)}px`;
  }
  function renderRowEditor() {
    const popup = refs.settingPopover;
    const item = rowEditor && sessions.get(rowEditor.id);
    const settings = item && !item.archive && editorSettings(rowEditor.type, item);
    if (!settings || !activeSetting()) {
      if (popup.hidePopover && popup.matches(':popover-open')) popup.hidePopover();
      popup.hidden = true;
      return;
    }
    const { type, id } = rowEditor;
    const options = settings.options.map(option =>
      `<label class="setting-choice"${option.note ? ` title="${escape(option.note)}"` : ''}><input type="radio" name="row-setting" value="${escape(option.value)}" data-editor-option data-focus-key="option:${type}:${escape(id)}:${escape(option.value)}"${option.disabled ? ' disabled' : ''}><span>${escape(option.label)}</span></label>`).join('');
    updateMarkup(popup, `<h3 id="setting-popover-label">${settingLabels[type]}</h3><div class="setting-choices" role="radiogroup" aria-labelledby="setting-popover-label">${options}</div>${settings.note ? `<p class="field-note">${escape(settings.note)}</p>` : ''}<div class="setting-footer"><button type="button" class="button small" data-editor-cancel data-focus-key="editor:cancel:${escape(type)}:${escape(id)}">取消</button><button type="button" class="button primary small" data-editor-apply data-focus-key="editor:apply:${escape(type)}:${escape(id)}" hidden>${settings.label}</button></div>`);
    for (const radio of popup.querySelectorAll('[data-editor-option]')) radio.checked = radio.value === settings.chosen;
    popup.hidden = false;
    if (popup.showPopover && !popup.matches(':popover-open')) popup.showPopover();
    updateEditorControls();
    positionEditor();
  }
  function updateEditorControls() {
    const popup = refs.settingPopover;
    if (popup.hidden || !rowEditor) return;
    const item = sessions.get(rowEditor.id);
    const settings = item && editorSettings(rowEditor.type, item);
    if (!settings) return;
    const apply = popup.querySelector('[data-editor-apply]');
    const legal = settings.options.some(option => option.value === settings.chosen && !option.disabled);
    const mode = settings.chosen === 'inherit' ? null : Number(settings.chosen);
    const retry = rowEditor.type === 'schedule' && pendingCommands.has(JSON.stringify(['set-schedule', { scope: settings.scope, mode }, false]));
    apply.hidden = false;
    apply.disabled = !permitted() || !legal || (!retry && settings.current === settings.chosen);
  }
  function closeRowEditor(row, discard, restoreFocus = true) {
    if (!row || rowEditor?.id !== row.dataset.session) return;
    const { id, type } = rowEditor;
    const item = sessions.get(id);
    if (discard && item) {
      if (type === 'schedule') scheduleSelections.delete(id);
      else (type === 'source' ? sourceSelections : routeSelections).delete(item.schedule_scope);
    }
    const narrowRestore = Boolean(restoreFocus && narrowLayoutQuery.matches);
    if (narrowRestore) expandedRows.delete(id);
    rowEditor = null;
    render();
    if (restoreFocus) {
      const target = narrowRestore ? row.querySelector('[data-row-more]') : row.querySelector(`[data-setting="${type}"]`);
      target?.focus({ preventScroll: true });
    }
  }
  function setSessionDetails(row, id, open) {
    const item = sessions.get(id);
    const button = row.querySelector('[data-session-details-toggle]');
    const panel = row.querySelector('.session-details-panel');
    if (!button || !panel || !item) return;
    open = Boolean(open) && item.kind !== 'conversation';
    if (open) openSessionDetails.add(id); else openSessionDetails.delete(id);
    row.classList.toggle('details-open', open);
    button.setAttribute('aria-expanded', String(open));
    button.textContent = open ? '收起' : '详情';
    panel.hidden = !open;
    if (open) {
      updateMarkup(panel, sessionDetails(item));
      updateControls();
    }
  }
  function setRowExpanded(row, id, open) {
    const button = row.querySelector('[data-row-more]');
    const menu = row.querySelector('.session-menu');
    if (!button || !menu) return;
    open = Boolean(open) && !button.hidden;
    if (open) expandedRows.add(id); else expandedRows.delete(id);
    button.setAttribute('aria-expanded', String(open));
    menu.hidden = !open;
  }
  function renderSessionList(list, items) {
    if (!items.length && !list.firstElementChild) return;
    let next = list.firstElementChild;
    for (const item of items) {
      const id = String(item.id);
      let row = sessionRows.get(id);
      if (!row) {
        row = document.createElement('article');
        row.className = 'session-row';
        row.dataset.session = id;
        const suffix = safeId(id);
        row.innerHTML = `<div class="session-head"><div class="session-title"></div><div class="session-actions"><div class="session-archive-action"></div><button type="button" class="row-action row-more" data-row-more aria-expanded="false" aria-controls="session-menu-${suffix}" aria-label="更多操作" title="更多操作" hidden>⋯</button></div></div><div class="session-menu" id="session-menu-${suffix}" hidden><button type="button" class="row-action session-details-toggle" data-session-details-toggle aria-expanded="false" aria-controls="session-details-panel-${suffix}">详情</button><div class="session-actions-dynamic"></div></div><div class="inline-settings"><div class="inline-triggers"></div></div><div class="session-summary"></div><div class="session-metrics-container"></div><div class="session-details-panel" id="session-details-panel-${suffix}" hidden></div>`;
        sessionRows.set(id, row);
      }
      if (row !== next) list.insertBefore(row, next);
      next = row.nextElementSibling;
      const title = row.querySelector('.session-title');
      const dynamic = row.querySelector('.session-actions-dynamic');
      const detailsButton = row.querySelector('[data-session-details-toggle]');
      const detailsPanel = row.querySelector('.session-details-panel');
      const more = row.querySelector('[data-row-more]');
      updateMarkup(title, sessionTitle(item));
      updateMarkup(dynamic, item.archive ? '' : sessionActionsMarkup(item));
      updateMarkup(row.querySelector('.session-archive-action'), item.archive ? sessionActionsMarkup(item) : '');
      renderSessionControls(row, item);
      updateMarkup(row.querySelector('.session-metrics-container'), usageView ? usageTiles(item.usage_report, 'session-metrics') : '');
      const canDetails = item.kind !== 'conversation';
      if (!canDetails) openSessionDetails.delete(id);
      detailsButton.hidden = !canDetails;
      const expanded = canDetails && openSessionDetails.has(id);
      row.classList.toggle('details-open', expanded);
      detailsButton.setAttribute('aria-expanded', String(expanded));
      detailsButton.textContent = expanded ? '收起' : usageView ? '用量明细' : '详情';
      detailsPanel.hidden = !expanded;
      if (expanded) updateMarkup(detailsPanel, sessionDetails(item));
      const hasSettings = row.querySelector('.inline-triggers')?.childElementCount > 0;
      const hasControls = canDetails || dynamic.childElementCount > 0 || (narrowLayoutQuery.matches && hasSettings);
      if (!hasControls) expandedRows.delete(id);
      more.hidden = !hasControls;
      setRowExpanded(row, id, expandedRows.has(id) && hasControls);
    }
    while (next) {
      const extra = next;
      next = next.nextElementSibling;
      extra.remove();
    }
  }

  function stateGroup(item) {
    if (item.archive) return 'archived';
    if (item.kind === 'conversation') return 'conversation';
    if (item.state === 'idle') return 'idle';
    if (['active', 'running', 'tools', 'starting', 'stopping'].includes(item.state)) return 'running';
    if (['queued', 'wait_quota'].includes(item.state)) return 'waiting';
    if (['unknown', 'unknown-live', 'unknown_after_disconnect'].includes(item.state)) return 'attention';
    return 'other';
  }
  function searchable(value) { return String(value ?? '').normalize('NFKC').toLowerCase(); }
  function renderSessionFilters() {
    if (selectedState === 'archived' && !snapshot.session_retention) selectedState = 'all';
    const items = [...sessions.values()];
    const channels = new Set(items.map(item => item.backend).filter(Boolean));
    if (selectedExecutor) channels.add(selectedExecutor);
    const options = [...channels].sort().map(key => `<option value="${escape(key)}">${escape(backendNames[key] ?? key)}</option>`).join('');
    updateMarkup(refs.executorFilter, '<option value="">全部执行者</option>' + options);
    refs.executorFilter.value = selectedExecutor;
    const terms = searchable(refs.sessionSearch.value).trim().split(/\s+/).filter(Boolean);
    const counts = { all: 0, running: 0, waiting: 0, attention: 0, idle: 0, other: 0, archived: 0 };
    const active = [], idle = [], conversations = [], archived = [];
    for (const item of items) {
      if (selectedExecutor && item.backend !== selectedExecutor) continue;
      if (terms.length) {
        const fields = [item.name, item.id, item.backend, backendNames[item.backend], item.model, item.session_id,
          item.schedule_scope, item.active_task_id, item.project_directory, item.working_directory, item.controller?.session_id,
          ...(item.tasks ?? []).flatMap(task => typeof task === 'string' ? [task] : [task?.title, task?.name, task?.id])];
        const text = searchable(fields.filter(present).join(' '));
        if (!terms.every(term => text.includes(term))) continue;
      }
      const group = stateGroup(item);
      if (group === 'archived') {
        counts.archived++;
        if (selectedState === 'archived') archived.push(item);
        continue;
      }
      counts.all++;
      if (group !== 'conversation') counts[group]++;
      if (selectedState !== 'all' && selectedState !== group) continue;
      if (group === 'conversation') conversations.push(item);
      else if (group === 'idle') idle.push(item);
      else active.push(item);
    }
    for (const button of refs.stateButtons) {
      const group = button.dataset.sessionState;
      button.hidden = (group === 'other' && !counts.other && group !== selectedState)
        || (group === 'archived' && !snapshot.session_retention);
      button.setAttribute('aria-pressed', String(group === selectedState));
      button.querySelector('span').textContent = String(counts[group]);
    }
    for (const [list, rows] of [
      [refs.activeList, active], [refs.idleList, idle], [refs.conversationList, conversations], [refs.archiveList, archived]
    ]) {
      renderSessionList(list, rows);
      list.parentElement.hidden = !rows.length;
    }
    const retention = snapshot.session_retention;
    refs.retentionStatus.hidden = !retention || selectedState !== 'archived';
    if (!refs.retentionStatus.hidden) {
      const rule = `闲置满 ${formatNumber(retention.idle_hours / 24)} 天后自动归档`;
      const latest = retention.last_archive;
      refs.retentionStatus.textContent = rule + (retention.last_check?.error_code ? ' · 最近一次检查未完成'
        : latest ? ` · 最近归档 ${formatDate(latest.at)}，共 ${formatNumber(latest.count)} 个` : '');
    }
    const none = !active.length && !idle.length && !conversations.length && !archived.length;
    refs.filterEmpty.hidden = !none;
    const filtered = Boolean(terms.length || selectedExecutor || selectedState !== 'all');
    refs.filterEmpty.querySelector('span').textContent = filtered ? '没有符合条件的会话' : '暂无执行会话';
    refs.clearFilters.hidden = !filtered;
    const advancedFilter = Boolean(terms.length || selectedExecutor);
    refs.filterToggle.classList.toggle('has-value', advancedFilter);
    refs.filterToggle.setAttribute('aria-label', advancedFilter ? '筛选（已应用）；展开名称、任务、模型与执行者筛选' : '展开名称、任务、模型与执行者筛选');
  }
  function refreshFilters() {
    if (snapshot) { renderSessionFilters(); renderRowEditor(); updateControls(); }
    refs.sessionScroll.scrollTop = 0;
  }
  function setView(view) {
    if (!['sessions', 'settings'].includes(view)) return;
    if (view === 'settings' && rowEditor) closeRowEditor(sessionRows.get(rowEditor.id), false, false);
    refs.dashboard.dataset.view = view;
    for (const button of refs.viewButtons) button.setAttribute('aria-pressed', String(button.dataset.view === view));
  }
  function setFiltersExpanded(open, focus = false) {
    refs.toolbar.classList.toggle('filters-open', Boolean(open));
    refs.filterToggle.setAttribute('aria-expanded', String(Boolean(open)));
    if (open && focus) {
      requestAnimationFrame(() => refs.sessionSearch.focus({ preventScroll: true }));
    }
  }
  for (const button of refs.stateButtons) button.addEventListener('click', () => {
    selectedState = button.dataset.sessionState; refreshFilters();
  });
  function syncSessionView() {
    refs.sessionsPane.dataset.usageView = String(usageView);
    for (const button of refs.sessionViewButtons) button.setAttribute('aria-pressed', String((button.dataset.sessionView === 'usage') === usageView));
    refs.usageColumns.hidden = !usageView;
    refs.usageNote.hidden = !usageView;
  }
  const sessionListViewport = $('#sessions-scroll');
  new ResizeObserver(() => {
    const gutter = sessionListViewport.offsetWidth - sessionListViewport.clientWidth;
    refs.sessionsPane.style.setProperty('--session-gutter', `${gutter}px`);
  }).observe(sessionListViewport);
  narrowLayoutQuery.addEventListener('change', () => {
    if (snapshot) {
      renderSessionFilters();
      updateControls();
    }
    renderRowEditor();
    positionSchedulePopover();
  });
  syncSessionView();
  for (const button of refs.sessionViewButtons) button.addEventListener('click', () => {
    const selected = button.dataset.sessionView === 'usage';
    if (busy || selected === usageView) return;
    if (rowEditor) closeRowEditor(sessionRows.get(rowEditor.id), false, false);
    usageView = selected;
    try { localStorage.setItem(sessionViewKey, button.dataset.sessionView); } catch { /* Current panel setting remains available. */ }
    syncSessionView();
    if (snapshot) { renderSessionFilters(); updateControls(); }
    button.focus({ preventScroll: true });
  });
  refs.sessionSearch.addEventListener('input', refreshFilters);
  refs.executorFilter.addEventListener('change', () => { selectedExecutor = refs.executorFilter.value; refreshFilters(); });
  refs.clearFilters.addEventListener('click', () => {
    selectedState = 'all'; selectedExecutor = ''; refs.sessionSearch.value = '';
    setFiltersExpanded(true, false); refreshFilters(); refs.sessionSearch.focus({ preventScroll: true });
  });
  refs.filterToggle.addEventListener('click', () => {
    const open = !refs.toolbar.classList.contains('filters-open');
    setFiltersExpanded(open, open);
  });
  function positionSchedulePopover() {
    if (!schedulePopoverOpen) return;
    const popup = refs.schedulePopover, trigger = refs.headerSettings;
    if (!popup || !trigger) return;
    const box = trigger.getBoundingClientRect();
    const margin = 8, gap = 6;
    const width = popup.offsetWidth || Math.min(360, innerWidth - margin * 2);
    const left = Math.max(margin, Math.min(box.right - width, innerWidth - width - margin));
    const top = box.bottom + gap;
    popup.style.left = `${left}px`;
    popup.style.top = `${Math.min(top, innerHeight - 160)}px`;
    popup.style.maxHeight = `${Math.max(160, innerHeight - top - margin)}px`;
  }
  function openSchedulePopover() {
    if (!refs.schedulePopover) return;
    if (rowEditor) closeRowEditor(sessionRows.get(rowEditor.id), false, false);
    schedulePopoverOpen = true;
    refs.schedulePopover.hidden = false;
    refs.headerSettings.setAttribute('aria-expanded', 'true');
    positionSchedulePopover();
    refs.scheduleHeading.focus({ preventScroll: true });
  }
  function closeSchedulePopover(restoreFocus = false) {
    if (!schedulePopoverOpen) return;
    schedulePopoverOpen = false;
    refs.schedulePopover.hidden = true;
    refs.headerSettings.setAttribute('aria-expanded', 'false');
    if (restoreFocus) refs.headerSettings.focus({ preventScroll: true });
  }
  refs.headerSettings.addEventListener('click', () => {
    if (schedulePopoverOpen) closeSchedulePopover(true);
    else openSchedulePopover();
  });
  refs.closeSchedule?.addEventListener('click', () => closeSchedulePopover(true));
  document.addEventListener('pointerdown', event => {
    if (!schedulePopoverOpen) return;
    if (refs.schedulePopover.contains(event.target) || refs.headerSettings.contains(event.target)) return;
    closeSchedulePopover(false);
  });
  window.addEventListener('resize', positionSchedulePopover);
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      setView('sessions');
      setFiltersExpanded(true, true);
    }
    if (event.key === 'Escape' && schedulePopoverOpen && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      closeSchedulePopover(true);
      return;
    }
    if (event.key === 'Escape' && rowEditor && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      closeRowEditor(sessionRows.get(rowEditor.id), true);
      return;
    }
    if (event.key === 'Escape' && document.activeElement === refs.sessionSearch
      && refs.toolbar.classList.contains('filters-open') && window.matchMedia('(max-width: 760px)').matches) {
      setFiltersExpanded(false);
      refs.filterToggle.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'Escape' && !busy && !document.querySelector('dialog[open]')) {
      const row = document.activeElement?.closest('[data-session]');
      if (row && expandedRows.has(row.dataset.session)) {
        event.preventDefault();
        setRowExpanded(row, row.dataset.session, false);
        row.querySelector('[data-row-more]').focus({ preventScroll: true });
      }
    }
  });

  function renderOtherSchedule() {
    refs.otherSchedules.hidden = !otherScopes.size;
    if (otherScope && !otherScopes.has(otherScope)) otherScope = null;
    if (otherScope) renderSchedule(refs.otherResult, schedules.get(otherScope), 'other', `对话 ${otherScope}`);
    else updateMarkup(refs.otherResult, '');
  }
  function updateControls() {
    const ok = permitted();
    refs.addAccount.disabled = !ok || snapshot?.capabilities?.account_management !== true;
    refs.refreshAntigravity.disabled = !ok || quotaRefreshing || snapshot?.antigravity_quota_status?.status === 'refreshing'
      || snapshot?.capabilities?.antigravity_quota_refresh !== true;
    refs.refreshAntigravity.title = snapshot?.capabilities?.antigravity_quota_refresh === true ? '' : '此控制台未连接官方额度读取器。';
    const refreshingQuota = quotaRefreshing || snapshot?.antigravity_quota_status?.status === 'refreshing';
    const failedQuota = Boolean(quotaRefreshError) || snapshot?.antigravity_quota_status?.status === 'unavailable' || refs.quotaRefreshStatus.classList.contains('error');
    refs.refreshAntigravity.textContent = refreshingQuota ? '刷新中…' : failedQuota ? '重试' : '刷新';
    refs.refreshAntigravity.setAttribute('aria-label', failedQuota ? '重试读取反重力官方额度' : '刷新反重力官方额度');
    refs.console.querySelectorAll('[data-action="rename"], [data-action="restore-session"], [data-action="edit-account"], [data-action="set-schedule"], [data-action="rebind"], [data-action="record-quota"], [data-action="open-antigravity"]').forEach(button => {
      const action = button.dataset.action;
      let enabled = ok;
      if (action === 'edit-account') enabled = enabled && snapshot?.capabilities?.account_management === true;
      if (action === 'rebind') {
        const item = sessions.get(button.dataset.id);
        const select = button.parentElement.querySelector('select');
        enabled = enabled && Boolean(item && !item.pending_binding && (!item.backend || item.backend === 'dsh') && select?.selectedOptions[0] && !select.selectedOptions[0].disabled);
      }
      if (action === 'set-schedule') {
        const select = button.parentElement.querySelector('select');
        const mode = select.value === 'inherit' ? null : Number(select.value);
        const schedule = schedules.get(button.dataset.scope);
        const retry = pendingCommands.has(JSON.stringify(['set-schedule', { scope: button.dataset.scope, mode }, false]));
        const changed = retry || select.value !== scheduleValue(schedule);
        enabled = enabled && Boolean(schedule && select.selectedOptions[0] && !select.selectedOptions[0].disabled && changed);
      }
      button.disabled = !enabled;
    });
    updateEditorControls();
    for (const button of document.querySelectorAll('dialog button[type="submit"]')) button.disabled = !ok;
  }
  let deliveryContent;
  function render() {
    if (!snapshot) { updateControls(); return; }
    const delivery=document.getElementById('delivery-records');
    if(delivery){
      const records=[...(snapshot.studio_jobs??[]),...(snapshot.delivery_reports??[])].slice(0,15);
      const html=records.map(r=>{
        const title=r.authors?.map(a=>a.backend+' · '+a.format).join(' / ')??r.model??r.executor;
        const detail=r.delivery_summary??[r.task_id,r.status,r.phase,r.error].filter(Boolean).join(' · ');
        return '<details><summary>'+escape(title??'未确认')+' · '+escape(r.status)+'</summary><pre>'+escape(detail)+'</pre></details>';
      }).join('')||'<p>暂无转交记录</p>';
      if(deliveryContent!==html){delivery.innerHTML=html;deliveryContent=html;}
    }
    const focused = document.activeElement;
    const focusKey = focused?.dataset?.focusKey;
    const dsfs = Array.isArray(snapshot.dsfs) ? snapshot.dsfs : [];
    const providers = Array.isArray(snapshot.provider_sessions) ? snapshot.provider_sessions : [];
    conversationRoutes = new Map((snapshot.conversation_routes ?? []).map(item => [item.scope, item]));
    const executions = [...dsfs, ...providers];
    const known = new Set(executions.map(item => item.schedule_scope));
    const routeOnly = [...conversationRoutes.values()].filter(item => (item.source === 'conversation' || item.coordinator_mode_updated_at) && !known.has(item.scope))
      .map(item => ({ id: `conversation:${item.scope}`, kind: 'conversation', schedule_scope: item.scope,
        state: 'idle', name: `Codex 对话 ${item.scope.slice(0, 8)}` }));
    const archived = Array.isArray(snapshot.archived_sessions) ? snapshot.archived_sessions : [];
    const items = [...executions, ...routeOnly, ...archived];
    const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
    sessions = new Map(items.map(item => [String(item.id), item]));
    schedules = new Map((Array.isArray(snapshot.schedules) ? snapshot.schedules : []).map(item => [item.scope, item]));
    const globalSchedule = schedules.get('runtime');
    const globalMode = scheduleModes.includes(globalSchedule?.mode) ? globalSchedule.mode : null;
    const globalModeText = globalMode ? headerModeNames[globalMode] : '未提供';
    if (refs.headerScheduleMode) refs.headerScheduleMode.textContent = globalModeText;
    refs.headerSettings.dataset.mode = globalMode ? String(globalMode) : '';
    refs.headerSettings.title = `查看全局峰谷设置（当前：${globalModeText}）`;
    refs.headerSettings.setAttribute('aria-label', `全局峰谷，当前${globalModeText}；打开设置`);
    const visibleScopes = new Set([...executions, ...routeOnly].map(item => item.schedule_scope));
    otherScopes = new Set([...schedules.keys()].filter(scope => scope && scope !== 'runtime' && !visibleScopes.has(scope)));
    const backendMarkup = (snapshot.backend_activity ?? []).map(row => `<span><strong>${escape(backendNames[row.backend] ?? row.backend)}</strong> · 活动 ${formatNumber(row.active_count)} · 等待 ${formatNumber(row.queued_count)} · 已完成 ${formatNumber(row.completed_count)}${row.unknown_count ? ` · 待确认 ${formatNumber(row.unknown_count)}` : ''}</span>`);
    if (snapshot.provider_receipt_errors) backendMarkup.push(`<span>读取失败的模型回执 ${formatNumber(snapshot.provider_receipt_errors)}</span>`);
    updateMarkup(refs.backendActivity, backendMarkup.join(''));
    if (refs.backendDetails) refs.backendDetails.hidden = backendMarkup.length === 0;
    const latestOpenCode = accounts.map(account => account.quota_usage_at).filter(Boolean).sort().at(-1);
    refs.opencodeMeta.textContent = `已用额度 · 自动更新${latestOpenCode ? ` · ${formatClock(latestOpenCode)}` : ''}`;
    refs.preview.hidden = snapshot.preview !== true;
    if (snapshot.preview === true) {
      refs.previewAddress.textContent = location.host;
      document.title = 'DSH 隔离预览';
    }
    renderSessionFilters();
    if (rowEditor && !sessions.has(rowEditor.id)) rowEditor = null;
    renderRowEditor();
    for (const id of sessionRows.keys()) if (!sessions.has(id)) {
      sessionRows.delete(id);
      scheduleSelections.delete(id);
      bindingSelections.delete(id);
      openSessionDetails.delete(id);
      expandedRows.delete(id);
    }
    renderSchedule(refs.defaultSchedule, schedules.get('runtime'), 'global', '全局默认');
    renderOtherSchedule();
    const accountHint = snapshot?.capabilities?.account_management === true ? '尚未登记 OpenCode Go 账号。在本机添加一次后，可在执行时读取额度。'
      : '尚无已登记的 OpenCode Go 账号，暂时无法读取额度。';
    updateMarkup(refs.accounts, accounts.length ? accounts.map(accountMarkup).join('') : `<p class="empty">${accountHint}</p>`);
    updateMarkup(refs.quotas, antigravityMarkup(Array.isArray(snapshot.antigravity_quotas) ? snapshot.antigravity_quotas : [], snapshot.antigravity_quota_status));
    renderProviderUsage(snapshot.provider_usage);
    renderAntigravityStatus(snapshot.antigravity_quota_status);
    refs.accountFootnote.hidden = snapshot?.capabilities?.account_management === true;
    refs.accountFootnote.textContent = '此服务当前未开放账号管理，仍可查看已有额度与绑定。';
    refs.revision.textContent = present(snapshot.revision) ? `状态版本 ${snapshot.revision}` : '版本未提供';
    updateControls();
    if (focusKey && !focused.isConnected && document.activeElement === document.body) {
      const replacement = [...refs.console.querySelectorAll('[data-focus-key]')].find(element => element.dataset.focusKey === focusKey);
      replacement?.focus({ preventScroll: true });
    }
  }
  function acceptSnapshot(data) {
    if (!data || typeof data !== 'object') return;
    const newSession = typeof data.csrf === 'string' && data.csrf && data.csrf !== csrf;
    if (newSession) csrf = data.csrf;
    const next = data.snapshot && typeof data.snapshot === 'object' ? data.snapshot : data;
    if (!newSession && snapshot && number(snapshot.revision) && number(next.revision) && next.revision < snapshot.revision) return;
    snapshot = next;
    authenticated = true;
    render();
  }
  const desktopHost = windowMode.get('desktop') === '1' ? window.chrome?.webview : null;
  const initialTicket = new URLSearchParams(location.hash.slice(1)).get('ticket');
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  let lastHostStatus;
  const connection = window.createConsoleConnection({ accept: acceptSnapshot, host: desktopHost, initialTicket,
    status(state, seconds) {
      live = state === 'live' || state === 'polling';
      if (state === 'renewing' || state === 'locked' || state === 'recovery') { authenticated = false; csrf = null; }
      if (state === 'live') setConnection('本地服务已连接', '', 'live');
      else if (state === 'polling') setConnection('本地服务已连接', '正在刷新状态', 'live');
      else if (state === 'locked') setConnection('面板登录已过期', '请从桌面入口打开控制台', 'error');
      else if (state === 'renewing') setConnection('正在恢复面板登录', '正在连接本地服务');
      else if (state === 'recovery') setConnection('等待恢复连接资料', '请保留现有服务。找回原有资料后，面板会自动重连。', 'error');
      else if (state === 'checking') setConnection('正在重新连接', '正在核对任务状态');
      else setConnection('暂时无法连接', seconds + ' 秒后自动重试', 'error');
      updateControls();
      const hostStatus = live ? 'connected' : state === 'recovery' ? 'recovery-required' : 'disconnected';
      if (desktopHost && lastHostStatus !== hostStatus) {
        lastHostStatus = hostStatus; desktopHost.postMessage(hostStatus);
      }
    }
  });
  function authExpired() { csrf = null; authenticated = false; connection.expired(); }
  window.addEventListener('online', connection.refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) connection.refresh(); });
  window.addEventListener('pagehide', connection.stop);
  window.addEventListener('pageshow', connection.start);
  async function command(type, fields, expectedRevision = snapshot?.revision) {
    if (!permitted()) { showMessage('服务尚未连接，无法提交更改。', true); return false; }
    const { api_key: suppliedKey, ...nonsecretFields } = fields;
    const fingerprint = JSON.stringify([type, nonsecretFields, suppliedKey !== undefined]);
    const previous = pendingCommands.get(fingerprint);
    const pendingAccount = type === 'save-account' && !previous ? [...pendingCommands.values()].find(entry => entry.type === 'save-account') : null;
    if (pendingAccount) {
      showMessage(pendingAccount.hasKey ? '上一次账号操作结果待确认。请使用原信息和同一密钥重试，再进行其他账号操作。' : '上一次账号操作结果待确认。请使用原信息重试，再进行其他账号操作。', true);
      return false;
    }
    const commandId = previous?.id || crypto.randomUUID();
    pendingCommands.set(fingerprint, { id: commandId, type, fields: nonsecretFields, hasKey: suppliedKey !== undefined });
    busy = true; updateControls();
    try {
      const response = await fetch('/api/command', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-DSH-CSRF': csrf }, body: JSON.stringify({ id: commandId, expected_revision: previous ? snapshot?.revision : expectedRevision, type, ...fields }) });
      if (response.status === 401 || response.status === 403) { authExpired(); return false; }
      if (!response.ok) {
        let body = {};
        try { body = await response.json(); } catch {}
        const code = body?.error?.code;
        if (response.status < 500 && code !== 'CREDENTIAL_UNCONFIRMED') pendingCommands.delete(fingerprint);
        if (response.status === 409 || response.status >= 500) {
          if (body.snapshot) acceptSnapshot(body.snapshot);
          else connection.refresh();
        }
        if (code === 'CREDENTIAL_UNCONFIRMED' || response.status >= 500) {
          showMessage(type === 'save-account' && suppliedKey !== undefined ? '账号操作结果待确认；请使用原信息重新输入同一密钥并重试，以原请求核对状态。' : '操作结果待确认；请检查最新状态后以原信息重试。', true);
        } else if (code === 'REVISION_CHANGED') {
          showMessage(type === 'set-schedule' ? '状态已更新，请核对这一行后重新应用。' : '状态已变化；请关闭编辑框，核对最新信息后再打开并提交。', true);
        } else {
          const messages = { ACCOUNT_UNAVAILABLE: '该账号当前不可用于此会话，请检查账号和执行渠道。', SCHEDULE_UNAVAILABLE: '所选模式无法保存，请检查峰谷日历。', SCOPE_INVALID: '该对话或模式已不在可设置范围，请核对最新状态。', ACCOUNT_BOUND: '账号仍有会话绑定，请先调整绑定再更改账号池。', BROKER_UNAVAILABLE: '受保护的本机凭据服务未就绪。', CREDENTIAL_INVALID: '请检查密钥，并确认已关闭 Extra Usage。', ACCOUNT_POLICY_INVALID: '请检查账号池 ID。并行数可留空，或输入正整数。', ROUTE_UNAVAILABLE: '所选路线尚未配置。', DISPATCH_PATH_AGENT_DENIED: '当前对话的派发规则未允许所选路线。', NAME_INVALID: '请输入不含密钥的名称，长度为 1–80 个字符。' };
          showMessage(messages[code] || `服务未接受更改（HTTP ${response.status}），请核对最新状态后重试。`, true);
        }
        return false;
      }
      const body = await response.json();
      pendingCommands.delete(fingerprint);
      if (body.snapshot) acceptSnapshot(body.snapshot);
      showMessage(type === 'set-schedule' ? '峰谷设置已保存，从下次接单开始生效。' : '更改已提交，面板显示服务返回的实际状态。');
      return true;
    } catch {
      showMessage(type === 'save-account' && suppliedKey !== undefined ? '提交时连接中断，结果可能未知；请检查最新状态，并使用原信息重新输入同一密钥后重试。' : '提交时连接中断，结果可能未知；请检查最新状态后以原信息重试。', true);
      return false;
    } finally { busy = false; updateControls(); }
  }
  function openRename(id) {
    const item = sessions.get(id);
    if (!item || !permitted()) return;
    renameTarget = id; dialogRevision = snapshot.revision; refs.renameName.value = item.name || item.id || ''; showMessage('');
    refs.renameDialog.showModal(); refs.renameName.focus(); refs.renameName.select();
  }
  function updateKeyConfirmation() {
    const required = !accountTarget || Boolean(refs.accountKey.value);
    refs.extraConfirmation.hidden = !required;
    refs.extraDisabled.required = required;
    if (!required) refs.extraDisabled.checked = false;
  }
  function openAccount(id = null) {
    if (!permitted() || snapshot?.capabilities?.account_management !== true) return;
    const item = id ? snapshot.accounts.find(entry => String(entry.id) === id) : null;
    if (id && !item) return;
    const pending = [...pendingCommands.values()].find(entry => entry.type === 'save-account' && (entry.fields.account_id || null) === id);
    accountTarget = id; dialogRevision = snapshot.revision; showMessage('');
    refs.accountTitle.textContent = id ? '编辑账号' : '添加账号';
    refs.accountDescription.textContent = id ? '修改名称、账号池或并行数；仅在更换密钥时填写密钥。' : '添加本机 OpenCode Go 账号。';
    refs.accountName.value = pending?.fields.name ?? item?.name ?? '';
    refs.accountPool.value = pending?.fields.pool_id ?? item?.pool_id ?? '';
    refs.accountParallel.value = pending && Object.hasOwn(pending.fields, 'max_parallel')
      ? pending.fields.max_parallel ?? '' : number(item?.max_parallel) ? item.max_parallel : '';
    refs.accountKey.value = ''; refs.accountKey.required = !id || Boolean(pending?.hasKey);
    refs.keyOptional.textContent = pending?.hasKey ? '请重新输入同一密钥' : id ? '留空则保留现有密钥' : '必填';
    refs.extraDisabled.checked = false; updateKeyConfirmation();
    refs.accountDialog.showModal(); refs.accountName.focus();
    if (pending) showMessage(pending.hasKey ? '上次账号操作结果待确认；请重新输入同一密钥并以原信息重试。' : '上次账号操作结果待确认；请以原信息重试。', true);
  }
  refs.renameForm.addEventListener('submit', async event => {
    event.preventDefault();
    const id = renameTarget; const name = refs.renameName.value.trim();
    const item = sessions.get(id);
    if (!item || !name) return;
    const result = item.kind === 'provider'
      ? await command('rename-provider-session', { session_key: id, name }, dialogRevision)
      : await command('rename-dsf', { dsf_id: id, name }, dialogRevision);
    if (result) refs.renameDialog.close();
  });
  refs.accountKey.addEventListener('input', updateKeyConfirmation);
  refs.accountForm.addEventListener('submit', async event => {
    event.preventDefault();
    const name = refs.accountName.value.trim();
    const key = refs.accountKey.value;
    if (!name || (!accountTarget && !key) || (key && !refs.extraDisabled.checked)) return;
    const fields = { name };
    if (accountTarget) fields.account_id = accountTarget;
    if (refs.accountPool.value.trim()) fields.pool_id = refs.accountPool.value.trim();
    fields.max_parallel = refs.accountParallel.value ? Number(refs.accountParallel.value) : null;
    if (key) { fields.api_key = key; fields.extra_usage_disabled = true; }
    // Clear the control before the request can complete, including failures and conflicts.
    refs.accountKey.value = ''; refs.extraDisabled.checked = false; updateKeyConfirmation();
    if (await command('save-account', fields, dialogRevision)) refs.accountDialog.close();
  });
  refs.accountDialog.addEventListener('close', () => { refs.accountKey.value = ''; refs.extraDisabled.checked = false; accountTarget = null; });
  refs.quotaForm.addEventListener('submit', async event => {
    event.preventDefault();
    const values = new FormData(refs.quotaForm);
    const windows = {};
    for (const period of Object.keys(quotaPeriods)) {
      const percent = values.get(`${period}_percent`);
      const reset = values.get(`${period}_reset`);
      if (!percent && reset) { showMessage('填写重置时间时，请同时提供该窗口的剩余百分比。', true); return; }
      if (!percent) continue;
      const time = reset ? new Date(reset) : null;
      if (time && Number.isNaN(time.getTime())) { showMessage('请输入有效的本地重置时间。', true); return; }
      windows[period] = { remaining_percent: Number(percent), ...(time ? { resets_at: time.toISOString() } : {}) };
    }
    if (!Object.keys(windows).length) { showMessage('至少填写一个窗口的剩余百分比。', true); return; }
    if (await command('record-antigravity-quota', { group: values.get('group'), windows }, dialogRevision)) refs.quotaDialog.close();
  });
  document.querySelectorAll('.close-dialog').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
  refs.addAccount.addEventListener('click', () => openAccount());
  for (const button of refs.viewButtons) button.addEventListener('click', () => {
    setView(button.dataset.view);
    if (button.dataset.view === 'settings') refs.sidebar.scrollTop = 0;
  });
  refs.sessionScroll.addEventListener('scroll', positionEditor, { passive: true });
  window.addEventListener('resize', positionEditor);
  async function writeClipboard(text) {
    try {
      if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
    } catch {}
    try {
      const area = document.createElement('textarea');
      area.value = text; area.setAttribute('readonly', ''); area.style.position = 'fixed'; area.style.opacity = '0';
      document.body.append(area); area.select();
      const copied = document.execCommand('copy');
      area.remove();
      return copied;
    } catch { return false; }
  }
  refs.otherSearch.addEventListener('submit', event => {
    event.preventDefault();
    const id = refs.otherInput.value.trim().toLowerCase();
    otherScope = [...otherScopes].find(scope => scope.toLowerCase() === id) ?? null;
    refs.otherStatus.textContent = otherScope ? '' : '未找到目前没有 DSF 会话的已保存对话。';
    refs.otherStatus.hidden = Boolean(otherScope);
    renderOtherSchedule();
    updateControls();
  });
  refs.console.addEventListener('change', event => {
    if (event.target.matches('[data-bind-select]')) bindingSelections.set(event.target.dataset.bindSelect, event.target.value);
    if (rowEditor && event.target.matches('[data-editor-option]')) {
      const { id, type } = rowEditor;
      const scope = sessions.get(id)?.schedule_scope;
      if (!scope) return;
      if (type === 'schedule') scheduleSelections.set(id, { scope, value: event.target.value });
      else (type === 'source' ? sourceSelections : routeSelections).set(scope, event.target.value);
      updateEditorControls();
    }
    if (event.target.matches('[data-schedule-select]')) {
      const { scope, scheduleSelect } = event.target.dataset;
      scheduleSelections.set(scheduleSelect, { scope, value: event.target.value });
      updateControls();
    }
  });
  refs.console.addEventListener('toggle', event => {
    const key = event.target.dataset?.detailKey;
    if (!key) return;
    if (event.target.open) openDetails.add(key); else openDetails.delete(key);
  }, true);
  refs.console.addEventListener('click', async event => {
    const setting = event.target.closest('[data-setting]');
    if (setting) {
      if (busy) return;
      const row = setting.closest('[data-session]');
      const type = setting.dataset.setting;
      if (rowEditor?.id === row.dataset.session && rowEditor.type === type) {
        closeRowEditor(row, true);
      } else {
        rowEditor = { id: row.dataset.session, type };
        render();
        const popup = refs.settingPopover;
        (popup.querySelector('[data-editor-option]:checked:not(:disabled)') ?? popup.querySelector('[data-editor-option]:not(:disabled)')
          ?? popup.querySelector('[data-editor-cancel]'))?.focus({ preventScroll: true });
      }
      return;
    }
    if (event.target.closest('[data-editor-cancel]')) {
      if (!busy && rowEditor) closeRowEditor(sessionRows.get(rowEditor.id), true);
      return;
    }
    const apply = event.target.closest('[data-editor-apply]');
    if (apply && !apply.disabled && rowEditor) {
      const { id, type } = rowEditor;
      const item = sessions.get(id);
      const edit = item && editorSettings(type, item);
      if (!edit || !edit.options.some(option => option.value === edit.chosen && !option.disabled)) return;
      const value = type === 'schedule' ? edit.chosen === 'inherit' ? null : Number(edit.chosen) : edit.chosen;
      const fields = { scope: edit.scope, [type === 'route' ? 'backend' : 'mode']: value };
      if (await command(edit.action, fields)) closeRowEditor(sessionRows.get(id), true);
      return;
    }
    const moreButton = event.target.closest('[data-row-more]');
    if (moreButton) {
      const row = moreButton.closest('.session-row');
      if (row) {
        const open = !expandedRows.has(row.dataset.session);
        if (!open && rowEditor?.id === row.dataset.session) closeRowEditor(row, false, false);
        setRowExpanded(row, row.dataset.session, open);
      }
      return;
    }
    const detailsButton = event.target.closest('[data-session-details-toggle]');
    if (detailsButton) {
      const row = detailsButton.closest('.session-row');
      if (row) setSessionDetails(row, row.dataset.session, !row.classList.contains('details-open'));
      return;
    }
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    const { action, id, scope } = button.dataset;
    if (action === 'copy-id') {
      if (await writeClipboard(button.dataset.copyValue ?? '')) showMessage('已复制会话 ID。');
      else showMessage('无法访问剪贴板。请选中详情中的 ID 手动复制。', true);
      return;
    }
    if (action === 'rename') { openRename(id); return; }
    if (action === 'restore-session') {
      const key = sessions.get(id)?.archive?.key;
      if (key && await command('restore-session', { session_key: key })) showMessage('会话已恢复到执行列表。');
      return;
    }
    if (action === 'edit-account') { openAccount(id); return; }
    if (action === 'record-quota') {
      refs.quotaForm.reset(); dialogRevision = snapshot.revision; showMessage('');
      refs.quotaDialog.showModal(); refs.quotaGroup.focus();
      return;
    }
    if (action === 'refresh-antigravity') {
      const priorCheck = snapshot?.antigravity_quota_status?.checked_at ?? null;
      quotaRefreshing = true;
      quotaRefreshError = '';
      quotaRefreshFailureCheckedAt = null;
      let succeeded = false;
      refs.quotaRefreshStatus.hidden = false;
      refs.quotaRefreshStatus.classList.remove('error');
      refs.quotaRefreshStatus.textContent = '正在读取官方额度…';
      updateControls();
      try {
        const response = await fetch('/api/antigravity/refresh', { method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-DSH-CSRF': csrf }, body: '{}' });
        const result = await response.json();
        if (!response.ok || result.refreshed !== true) throw new Error(result.error?.message || '本次读取失败');
        quotaRefreshError = '';
        quotaRefreshFailureCheckedAt = null;
        acceptSnapshot(result.snapshot);
        succeeded = true;
      } catch (error) {
        quotaRefreshError = `${error.message || '本次读取失败'} · 已保留上次数据，可直接重试。`;
        quotaRefreshFailureCheckedAt = priorCheck;
        refs.quotaRefreshStatus.textContent = quotaRefreshError;
        refs.quotaRefreshStatus.classList.add('error');
      } finally {
        quotaRefreshing = false;
        if (snapshot?.antigravity_quota_status) renderAntigravityStatus(snapshot.antigravity_quota_status);
        else if (succeeded) {
          refs.quotaRefreshStatus.hidden = true;
          refs.quotaRefreshStatus.classList.remove('error');
        }
        updateControls();
      }
      return;
    }
    if (action === 'copy-quota') {
      if (await writeClipboard('/usage')) showMessage('已复制 /usage，粘贴到 Antigravity CLI 并回车。');
      else showMessage('无法访问剪贴板。请在 Antigravity CLI 中输入 /usage。', true);
      return;
    }
    if (action === 'open-antigravity') {
      button.disabled = true;
      try {
        const response = await fetch('/api/antigravity/open', { method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-DSH-CSRF': csrf }, body: '{}' });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error?.message || '未能打开 Antigravity CLI。');
        showMessage('Antigravity CLI 已打开。在提示框输入 /usage 查看官方额度。');
      } catch (error) { showMessage(error.message || '未能打开 Antigravity CLI。', true); }
      finally { updateControls(); }
      return;
    }
    if (action === 'rebind') {
      const selected = button.parentElement.querySelector('select')?.value;
      const account = snapshot?.accounts?.find(entry => String(entry.id) === selected);
      if (!account) return;
      const fields = { dsf_id: id, account_id: selected };
      if (present(account.credential_version)) fields.credential_version = account.credential_version;
      if (await command('rebind-dsf', fields)) bindingSelections.delete(id);
      return;
    }
    if (action === 'set-schedule') {
      const select = button.parentElement.querySelector('select');
      const mode = select?.value === 'inherit' ? null : Number(select?.value);
      if ((mode !== null && !scheduleModes.includes(mode)) || select?.selectedOptions[0]?.disabled) return;
      if (await command('set-schedule', { scope, mode })) {
        for (const [key, draft] of scheduleSelections) if (draft.scope === scope) scheduleSelections.delete(key);
        render();
      }
    }
  });
  refs.collapse.addEventListener('click', () => {
    closeSchedulePopover(false);
    const collapsed = !refs.body.hidden;
    refs.body.hidden = collapsed; refs.collapse.setAttribute('aria-expanded', String(!collapsed));
    refs.collapse.setAttribute('aria-label', collapsed ? '展开面板' : '收起面板');
    refs.collapse.title = collapsed ? '展开面板' : '收起面板'; refs.collapse.textContent = collapsed ? '+' : '−';
  });
  refs.popup.hidden = popup;
  refs.collapse.hidden = windowMode.get('desktop') === '1';
  refs.popup.addEventListener('click', () => {
    const url = new URL(location.href); url.hash = ''; url.searchParams.set('popup', '1');
    const opened = window.open(url.toString(), 'dsh-runtime-console', 'popup,width=1120,height=850,resizable=yes');
    if (!opened) showMessage('浏览器阻止了弹出窗口，请允许本地控制台弹窗后重试。', true);
  });
  connection.start();
})();
