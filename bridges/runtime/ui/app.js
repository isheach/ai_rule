(() => {
  'use strict';

  const $ = selector => document.querySelector(selector);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  const present = value => value !== null && value !== undefined && value !== '';
  const number = value => typeof value === 'number' && Number.isFinite(value);
  const formatNumber = value => number(value) ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value) : '未提供';
  const modeNames = { 1: '模式 1 · 无峰谷', 2: '模式 2 · 峰时 WorkBuddy', 3: '模式 3 · 原峰谷' };
  const stateNames = { active: '活动', running: '运行中', tools: '执行工具', starting: '启动中', idle: '闲置', archived: '已归档', unknown: '待确认', 'unknown-live': '状态待确认', queued: '排队中', wait_quota: '等待额度', stopping: '停止中', stopped: '已停止', completed: '已完成', cancelled: '已取消', timed_out: '已超时', failed: '失败', refused: '已拒绝', not_accepted: '未受理', schedule_stopped: '峰谷停止' };
  const backendNames = { dsh: 'OpenCode Go DSF', gemini: 'Gemini', 'antigravity-claude': 'Antigravity Claude', claude: 'Claude Code', 'workbuddy-dsf': 'WorkBuddy DSF', hy4: 'HY4' };
  const quotaNames = { ok: '正常', ready: '额度可用', stale: '数据过期', 'rate-limited': '额度或请求受限', unavailable: '不可用', unverified: '未验证', 'invalid-key': '密钥无效', 'no-entitlement': '无订阅权限', 'balance-blocked': '余额计费已阻止' };
  const phaseNames = { unrestricted: '无峰谷限制', peak: '峰时', prepeak: '峰前', offpeak: '谷时' };
  const reasonNames = {
    'calendar-unavailable': '峰谷日历未配置，模式 2 和 3 暂不可用。',
    'workbuddy-unavailable': '谷时按日历用 DSH。峰时需要接入支持本项目权限的 WorkBuddy 执行入口。',
    'hy4-unavailable': 'HY4 预准入回退需要单独授权和配置。'
  };
  const windowNames = { rolling: '滚动窗口', weekly: '本周', monthly: '本月' };
  const quotaGroups = { gemini: 'Gemini 共享组', 'gemini-flash': 'Gemini Flash', 'gemini-pro': 'Gemini Pro', 'claude-gpt': 'Claude / GPT 共享组' };
  const quotaPeriods = { five_hour: '5 小时', weekly: '每周' };
  const refs = {
    console: $('#console'), body: $('#console-body'), collapse: $('#collapse'), popup: $('#popup'), dashboard: $('#dashboard'),
    viewButtons: [...document.querySelectorAll('.view-switch button')],
    stateButtons: [...document.querySelectorAll('[data-session-state]')], sessionSearch: $('#session-search'),
    executorFilter: $('#executor-filter'), sessionScroll: $('#sessions-scroll'), filterEmpty: $('#session-empty'), clearFilters: $('#clear-session-filters'),
    conversationList: $('#conversation-list'), conversationListCount: $('#conversation-list-count'),
    archiveList: $('#archive-list'), archiveListCount: $('#archive-list-count'), retentionStatus: $('#retention-status'),
    dot: $('#connection-dot'), connection: $('#connection-label'), connectionDetail: $('#connection-detail'), message: $('#message'),
    activeCount: $('#active-count'), idleCount: $('#idle-count'), accountCount: $('#account-count'), revision: $('#revision'),
    queuedCount: $('#queued-count'), unknownCount: $('#unknown-count'), backendActivity: $('#backend-activity'),
    activeList: $('#active-list'), idleList: $('#idle-list'), activeListCount: $('#active-list-count'), idleListCount: $('#idle-list-count'),
    accounts: $('#account-list'), accountFootnote: $('#account-footnote'), addAccount: $('#add-account'), defaultSchedule: $('#default-schedule'),
    otherSchedules: $('#other-schedule'), otherSearch: $('#other-schedule-search'), otherInput: $('#other-schedule-id'),
    otherResult: $('#other-schedule-result'), otherStatus: $('#other-schedule-status'),
    preview: $('#preview-banner'), previewAddress: $('#preview-address'), quotas: $('#antigravity-quotas'), quotaDialog: $('#quota-dialog'), quotaForm: $('#quota-form'), quotaGroup: $('#quota-group'),
    refreshAntigravity: $('[data-action="refresh-antigravity"]'), quotaRefreshStatus: $('#quota-refresh-status'),
    renameDialog: $('#rename-dialog'), renameForm: $('#rename-form'), renameName: $('#rename-name'),
    accountDialog: $('#account-dialog'), accountForm: $('#account-form'), accountTitle: $('#account-title'), accountDescription: $('#account-description'),
    accountName: $('#account-name'), accountPool: $('#account-pool'), accountParallel: $('#account-parallel'), accountKey: $('#account-key'),
    keyOptional: $('#key-optional'), extraConfirmation: $('#extra-usage-confirmation'), extraDisabled: $('#extra-usage-disabled')
  };
  let snapshot = null;
  let csrf = null;
  let quotaRefreshing = false;
  let live = false;
  let authenticated = true;
  let busy = false;
  let renameTarget = null;
  let accountTarget = null;
  let dialogRevision = null;
  const windowMode = new URLSearchParams(location.search);
  const popup = windowMode.get('popup') === '1' || windowMode.get('desktop') === '1';
  const bindingSelections = new Map();
  const scheduleSelections = new Map();
  const routeSelections = new Map();
  const sourceSelections = new Map();
  const pendingCommands = new Map();
  const openDetails = new Set();
  const sessionRows = new Map();
  const lastMarkup = new WeakMap();
  let sessions = new Map();
  let selectedState = 'all', selectedExecutor = '';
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
  function isIdle(item) { return item.state === 'idle'; }
  function stateClass(state) {
    if (state === 'active' || state === 'running' || state === 'tools') return 'active';
    if (state === 'unknown' || state === 'unknown-live' || state === 'failed' || state === 'starting' || state === 'wait_quota') return 'warn';
    return '';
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
  function taskMarkup(id, tasks) {
    if (!Array.isArray(tasks) || !tasks.length) return '';
    const values = tasks.map(task => {
      if (typeof task === 'string') return task;
      if (!task || typeof task !== 'object') return '';
      return [task.name || task.title || task.id, task.state || task.status ? stateLabel(task.state || task.status) : ''].filter(present).join(' · ');
    }).filter(Boolean);
    const key = `tasks:${id}`;
    return values.length ? `<details class="task-details" data-detail-key="${escape(key)}"${openDetails.has(key) ? ' open' : ''}><summary data-focus-key="${escape(key)}">最近任务（${values.length}）</summary><p class="task-line">${escape(values.join('；'))}</p></details>` : '';
  }
  function sessionTitle(item) {
    const name = item.name || item.id || '未命名会话';
    if (item.kind === 'conversation') return `<div class="session-name"><h4>${escape(name)}</h4></div>`;
    const channel = item.backend ? `<span class="in-flight">${escape(backendNames[item.backend] ?? item.backend)}</span>` : '';
    const detail = item.kind === 'provider' ? item.model : item.active_task_id && present(item.schedule_mode) ? `已接单 · 模式 ${item.schedule_mode}` : null;
    const badge = detail ? `<span class="in-flight">${escape(detail)}</span>` : '';
    const action = item.archive
      ? `<button type="button" class="link-button" aria-label="恢复 ${escape(name)}" data-action="restore-session" data-id="${escape(item.id)}" disabled>恢复</button>`
      : item.kind === 'provider' && !item.session_id ? '' : `<button type="button" class="link-button" aria-label="重命名 ${escape(name)}" data-action="rename" data-id="${escape(item.id)}" data-focus-key="rename:${escape(item.id)}">重命名</button>`;
    const project = item.project_directory ? `<span class="session-project" title="${escape(item.working_directory || item.project_directory)}">${escape(item.project_directory)}</span>` : '';
    return `<div class="session-name"><h4>${escape(name)}</h4><span class="badge ${stateClass(item.state)}">${escape(stateLabel(item.state))}</span>${channel}${badge}${project}</div>${action}`;
  }
  function sessionDetails(item) {
    const id = String(item.id ?? '');
    if (item.archive) {
      const handle = item.kind === 'provider' ? item.session_id ?? id : id;
      return `<p class="session-id">${escape(handle)}</p><p class="field-note">末次活动 ${escape(formatDate(item.archive.last_activity_at))} · 归档于 ${escape(formatDate(item.archive.at))}</p>${taskMarkup(id, item.tasks)}`;
    }
    if (item.kind === 'provider') {
      const usage = item.usage;
      const metrics = usage ? { input: usage.input_tokens, output: usage.output_tokens,
        reasoning: usage.thinking_tokens, cache_read: usage.cache_read_tokens } : null;
      return `<p class="session-id">模型会话 ${escape(item.session_id ?? '等待回执')}</p>${taskMarkup(id, item.tasks)}${usageBlock('会话累计', metrics)}`;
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
    const controllerText = controller ? [present(controller.source) ? `来源 ${controller.source}` : '', present(controller.scope) ? `范围 ${controller.scope}` : '', present(controller.session_id) ? `会话 ${controller.session_id}` : '', present(controller.epoch) ? `轮次 ${controller.epoch}` : ''].filter(Boolean).join(' · ') || '信息未提供' : '暂无活动协调者';
    const bindingText = item.binding ? `${accountName(boundId)} · ${versionLabel(item.binding.version)}` : '未绑定';
    const pending = item.pending_binding ? `<p class="notice">切换待生效 → ${escape(accountName(item.pending_binding.account_id))} · ${escape(versionLabel(item.pending_binding.version ?? item.pending_binding.credential_version))}</p>` : '';
    const versionNotice = versionChanged && !item.pending_binding ? `<p class="notice">账号版本与当前绑定不同（${escape(versionLabel(boundAccount.credential_version))}）；选择该账号并申请切换以应用。</p>` : '';
    const currentTask = item.active_task_id && Array.isArray(item.tasks) ? item.tasks.find(task => task?.id === item.active_task_id) : null;
    const currentKey = `current:${id}`;
    const currentUsage = currentTask ? `<details class="task-details" data-detail-key="${escape(currentKey)}"${openDetails.has(currentKey) ? ' open' : ''}><summary data-focus-key="${escape(currentKey)}">当前任务用量</summary><p class="task-line">${escape(currentTask.id)}</p>${usageBlock('当前任务', currentTask.usage)}</details>` : '';
    const bindingActions = unsupportedBackend || !usableAccounts.length
      ? `<p class="field-note">${unsupportedBackend ? '此渠道不支持 OpenCode Go 账号绑定。' : '无可切换的 OpenCode Go 账号。'}</p>`
      : `<div class="binding-actions"><select aria-label="${escape(item.name || id)} 的目标账号" data-bind-select="${escape(id)}" data-focus-key="binding:${escape(id)}"${item.pending_binding ? ' disabled' : ''}>${options}</select><button type="button" class="button" data-action="rebind" data-id="${escape(id)}" data-focus-key="rebind:${escape(id)}" disabled>申请切换</button></div>`;
    return `<p class="session-id">DSF ID ${escape(id || '未提供')}</p><div class="details"><span>协调者 <strong>${escape(controllerText)}</strong></span><span>绑定 <strong>${escape(bindingText)}</strong></span>${present(item.backend) ? `<span>渠道 <strong>${escape(item.backend)}</strong></span>` : ''}</div>${taskMarkup(id, item.tasks)}${usageBlock('会话累计', item.usage)}${currentUsage}${pending}${versionNotice}${bindingActions}`;
  }
  function quotaWindow(label, value) {
    const percent = value?.percent;
    const hasPercent = number(percent) && percent >= 0 && percent <= 100;
    const percentText = hasPercent ? `${formatNumber(percent)}%` : '未提供';
    const meter = hasPercent ? `<progress class="meter" max="100" value="${percent}" aria-label="${escape(label)}已用额度 ${escape(percentText)}"></progress>` : '<div class="meter" aria-hidden="true"></div>';
    const status = value?.status ? quotaLabel(value.status) : '';
    const reset = value?.resets_at ? `重置 ${formatDate(value.resets_at)}` : '';
    return `<div><div class="window-label"><span>${escape(label)}</span><strong>${escape(percentText)}</strong></div>${meter}${status || reset ? `<p class="window-note">${escape([status, reset].filter(Boolean).join(' · '))}</p>` : ''}</div>`;
  }
  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  }
  function accountMarkup(account) {
    const status = quotaLabel(account.quota_status);
    const badge = account.quota_status === 'ready' ? 'active' : account.quota_status ? 'warn' : '';
    const usage = account.usage || {};
    const windows = Object.entries(windowNames).map(([key, label]) => quotaWindow(label, usage[key])).join('');
    const meta = [present(account.pool_id) ? `池 ${account.pool_id}` : '', present(account.credential_version) ? `凭据 ${versionLabel(account.credential_version)}` : '', number(account.active_count) ? `活动 ${formatNumber(account.active_count)}${number(account.max_parallel) ? ` / ${formatNumber(account.max_parallel)}` : ''}` : ''].filter(Boolean).join(' · ');
    const detailKey = `account:${account.id}`;
    const quotaReading = account.quota_usage_at ? `<p class="field-note">${account.quota_usage_cached ? '上次成功记录' : '官方读取'} · ${escape(formatDate(account.quota_usage_at))}</p>`
      : '<p class="field-note">等待官方额度。服务会自动检查。</p>';
    return `<article class="account-row" data-account="${escape(account.id)}"><div class="account-top"><div class="account-name"><strong>${escape(account.name || account.id)}</strong><span class="badge ${badge}">${escape(status)}</span></div><button type="button" class="link-button" data-action="edit-account" data-id="${escape(account.id)}" data-focus-key="edit:${escape(account.id)}">编辑</button></div>${meta ? `<p class="account-meta">${escape(meta)}</p>` : ''}${quotaReading}<div class="windows">${windows}</div><details class="task-details" data-detail-key="${escape(detailKey)}"${openDetails.has(detailKey) ? ' open' : ''}><summary data-focus-key="${escape(detailKey)}">账号累计令牌与请求</summary>${usageBlock('账号累计', account.tokens)}</details></article>`;
  }
  function scheduleValue(schedule) {
    if (schedule?.inherited) return 'inherit';
    return [1, 2, 3].includes(schedule?.mode) ? String(schedule.mode) : '';
  }
  function renderSchedule(container, schedule, key, name, unavailable = '服务未提供峰谷设置。') {
    if (!schedule) { updateMarkup(container, `<p class="field-note">${escape(unavailable)}</p>`); return; }
    const { scope } = schedule;
    const global = scope === 'runtime';
    const current = scheduleValue(schedule);
    const modes = Array.isArray(schedule.modes) ? schedule.modes : [];
    const defaultMode = schedules.get('runtime')?.mode;
    const inherited = !global && typeof schedule.inherited === 'boolean'
      ? `<option value="inherit">继承全局${[1, 2, 3].includes(defaultMode) ? `（模式 ${defaultMode}）` : ''}</option>` : '';
    const placeholder = current ? '' : '<option value="" disabled>当前模式未提供</option>';
    const options = placeholder + inherited + [1, 2, 3].map(mode => {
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
    const phase = global && schedule.phase ? `<p class="schedule-meta">${escape(phaseNames[schedule.phase] || schedule.phase)}</p>` : '';
    updateMarkup(container, `<div class="${global ? 'default-schedule' : ''}"><div class="schedule-actions"><label>${global ? '' : '<span>下次接单</span>'}<select aria-label="${escape(name)}的峰谷模式" data-schedule-select="${escape(key)}" data-scope="${escape(scope)}" data-focus-key="schedule:${escape(key)}">${options}</select></label><button type="button" class="button" data-action="set-schedule" data-scope="${escape(scope)}" data-focus-key="apply:${escape(key)}" aria-label="应用 ${escape(name)}的峰谷模式" disabled>应用</button></div>${phase}${reason ? `<p class="mode-help">${escape(reasonNames[reason] || reason)}</p>` : ''}</div>`);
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
        const percent = value ? `${formatNumber(value.remaining_percent)}%` : '尚未记录';
        const official = value?.source === 'official-antigravity-cli';
        const previous = value?.expired || (official && reading && (reading.status !== 'ready' || value.recorded_at !== reading.checked_at));
        const origin = official ? (previous ? '上次官方记录' : '官方读取') : '手工记录';
        const detail = value ? [`${origin} ${formatDate(value.recorded_at ?? sample.recorded_at)}`,
          value.resets_at ? `${value.expired ? '已到重置时间' : value.reset_estimated ? '约重置' : '重置'} ${formatDate(value.resets_at)}` : '重置时间未记录'].join(' · ') : '';
        return `<div class="quota-reading"><span>${name}</span><strong${previous ? ' class="expired-quota"' : ''}>${escape(previous ? `旧记录 ${percent}` : percent)}</strong>${detail ? `<small>${escape(detail)}</small>` : ''}</div>`;
      }).join('');
      const source = sample?.source === 'official-antigravity-cli' ? '官方读取' : sample?.source === 'mixed' ? '按窗口显示来源'
        : sample ? '手工记录' : '尚未记录';
      return `<article class="quota-row"><div class="quota-top"><strong>${escape(label)}</strong><span>${source}</span></div><div class="quota-windows">${windows}</div></article>`;
    }).join('');
  }
  function renderAntigravityStatus(reading) {
    if (quotaRefreshing || !reading) return;
    const text = reading.status === 'refreshing' ? '正在读取官方额度…'
      : reading.status === 'ready' ? `官方额度已刷新 · ${formatDate(reading.checked_at)}`
      : reading.message ? [reading.message, reading.next_attempt_at ? `自动重试 ${formatDate(reading.next_attempt_at)}` : ''].filter(Boolean).join(' · ')
      : reading.status === 'unavailable' ? '官方额度读取组件当前不可用。' : '等待官方额度。';
    refs.quotaRefreshStatus.hidden = false;
    refs.quotaRefreshStatus.textContent = text;
  }
  function updateMarkup(element, html) {
    if (lastMarkup.get(element) === html) return;
    element.innerHTML = html;
    lastMarkup.set(element, html);
  }
  function routeMarkup(item) {
    const route = conversationRoutes.get(item.schedule_scope);
    if (!route) return '';
    const choices = Array.isArray(snapshot.route_choices) ? snapshot.route_choices : [];
    const selected = routeSelections.get(route.scope) ?? route.backend;
    const options = [...new Set([...choices, route.backend])].map(backend =>
      `<option value="${escape(backend)}"${backend === selected ? ' selected' : ''}${choices.includes(backend) ? '' : ' disabled'}>${escape(backendNames[backend] ?? backend)}</option>`).join('');
    const sol = snapshot.sol_coordinator;
    const source = sourceSelections.get(route.scope) ?? route.coordinator_mode ?? 'subscription';
    const apiStatus = sol?.ready ? '受保护 API 已就绪' : !sol?.configured ? '本项目未配置受保护 API'
      : sol.code === 'SOL_BROKER_CHECKING' ? '正在检查受保护 API' : '受保护 API 暂不可用';
    return `<div class="binding-actions"><label for="route-${escape(item.id)}">下一项执行者</label><select id="route-${escape(item.id)}" data-route-select="${escape(route.scope)}" data-focus-key="route:${escape(item.id)}">${options}</select><button type="button" class="button small" data-action="set-route" data-scope="${escape(route.scope)}" data-focus-key="set-route:${escape(item.id)}" disabled>保存路线</button></div>
      <div class="binding-actions"><label for="source-${escape(item.id)}">Sol 协调来源</label>
      <select id="source-${escape(item.id)}" data-source-select="${escape(route.scope)}" data-focus-key="source:${escape(item.id)}"${sol?.configured ? '' : ' disabled'}>
      <option value="subscription"${source === 'subscription' ? ' selected' : ''}>订阅</option>
      <option value="api"${source === 'api' ? ' selected' : ''}>受保护 API</option>
      </select><button type="button" class="button small" data-action="set-sol-source" data-scope="${escape(route.scope)}" data-focus-key="set-sol-source:${escape(item.id)}" disabled>保存 Sol 来源</button>
      <span class="field-note" title="${escape(sol?.code ?? '')}">${apiStatus}</span></div>`;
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
        row.innerHTML = `<div class="session-title"></div><div class="conversation-route"></div><div class="session-schedule"></div><details class="session-details" data-session-details="${escape(id)}"><summary data-focus-key="details:${escape(id)}">详情与用量</summary><div class="session-data"></div></details>`;
        sessionRows.set(id, row);
      }
      if (row !== next) list.insertBefore(row, next);
      next = row.nextElementSibling;
      const [title, route, selector, details] = row.children;
      updateMarkup(title, sessionTitle(item));
      updateMarkup(route, item.archive ? '' : routeMarkup(item));
      details.hidden = item.kind === 'conversation';
      if (item.archive) updateMarkup(selector, '');
      else renderSchedule(selector, schedules.get(item.schedule_scope), id, item.name || id,
        item.schedule_scope ? '服务未提供该对话的峰谷设置。' : '对话归属待核实，暂不可设置峰谷。');
      if (details.open) updateMarkup(details.lastElementChild, sessionDetails(item));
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
    if (isIdle(item)) return 'idle';
    if (['active', 'running', 'tools', 'starting', 'stopping'].includes(item.state)) return 'running';
    if (['queued', 'wait_quota'].includes(item.state)) return 'waiting';
    if (['unknown', 'unknown-live', 'unknown_after_disconnect'].includes(item.state)) return 'attention';
    return 'other';
  }
  function searchable(value) { return String(value ?? '').normalize('NFKC').toLowerCase(); }
  function renderSessionFilters() {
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
    for (const [list, heading, count, rows] of [
      [refs.activeList, $('#active-heading'), refs.activeListCount, active],
      [refs.idleList, $('#idle-heading'), refs.idleListCount, idle],
      [refs.conversationList, $('#conversation-heading'), refs.conversationListCount, conversations],
      [refs.archiveList, $('#archive-heading'), refs.archiveListCount, archived]
    ]) {
      renderSessionList(list, rows);
      list.parentElement.hidden = !rows.length;
      heading.hidden = selectedState !== 'all';
      count.textContent = `(${rows.length})`;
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
  }
  function refreshFilters() {
    if (snapshot) { renderSessionFilters(); updateControls(); }
    refs.sessionScroll.scrollTop = 0;
  }
  for (const button of refs.stateButtons) button.addEventListener('click', () => {
    selectedState = button.dataset.sessionState; refreshFilters();
  });
  refs.sessionSearch.addEventListener('input', refreshFilters);
  refs.executorFilter.addEventListener('change', () => { selectedExecutor = refs.executorFilter.value; refreshFilters(); });
  refs.clearFilters.addEventListener('click', () => {
    selectedState = 'all'; selectedExecutor = ''; refs.sessionSearch.value = '';
    refreshFilters(); refs.sessionSearch.focus();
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
    refs.console.querySelectorAll('[data-action="rename"], [data-action="restore-session"], [data-action="edit-account"], [data-action="set-schedule"], [data-action="set-route"], [data-action="set-sol-source"], [data-action="rebind"], [data-action="record-quota"], [data-action="open-antigravity"]').forEach(button => {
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
        enabled = enabled && Boolean(schedule && select.selectedOptions[0] && !select.selectedOptions[0].disabled && (retry || select.value !== scheduleValue(schedule)));
      }
      if (action === 'set-route') {
        const select = button.parentElement.querySelector('select');
        const route = conversationRoutes.get(button.dataset.scope);
        enabled = enabled && Boolean(route && select?.selectedOptions[0] && !select.selectedOptions[0].disabled && select.value !== route.backend);
      }
      if (action === 'set-sol-source') {
        const select = button.parentElement.querySelector('select');
        const route = conversationRoutes.get(button.dataset.scope);
        enabled = enabled && Boolean(route && snapshot?.sol_coordinator?.configured && select?.value !== route.coordinator_mode);
      }
      button.disabled = !enabled;
    });
    for (const button of document.querySelectorAll('dialog button[type="submit"]')) button.disabled = !ok;
  }
  function render() {
    if (!snapshot) { updateControls(); return; }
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
    const visibleScopes = new Set([...executions, ...routeOnly].map(item => item.schedule_scope));
    otherScopes = new Set([...schedules.keys()].filter(scope => scope && scope !== 'runtime' && !visibleScopes.has(scope)));
    refs.activeCount.textContent = number(snapshot.active_count) ? `${formatNumber(snapshot.active_count)}${number(snapshot.capacity) ? ` / ${formatNumber(snapshot.capacity)}` : ''}` : '未提供';
    refs.queuedCount.textContent = formatNumber(snapshot.queued_count);
    refs.unknownCount.textContent = formatNumber(snapshot.unknown_count);
    refs.idleCount.textContent = Array.isArray(snapshot.dsfs) ? formatNumber(executions.filter(isIdle).length) : '未提供';
    const backendMarkup = (snapshot.backend_activity ?? []).map(row => `<span><strong>${escape(backendNames[row.backend] ?? row.backend)}</strong> · 活动 ${formatNumber(row.active_count)} · 等待 ${formatNumber(row.queued_count)} · 已完成 ${formatNumber(row.completed_count)}${row.unknown_count ? ` · 待确认 ${formatNumber(row.unknown_count)}` : ''}</span>`);
    if (snapshot.provider_receipt_errors) backendMarkup.push(`<span>读取失败的模型回执 ${formatNumber(snapshot.provider_receipt_errors)}</span>`);
    updateMarkup(refs.backendActivity, backendMarkup.join(''));
    refs.accountCount.textContent = Array.isArray(snapshot.accounts) ? formatNumber(accounts.length) : '未提供';
    refs.preview.hidden = snapshot.preview !== true;
    if (snapshot.preview === true) {
      refs.previewAddress.textContent = location.host;
      document.title = 'DSH 隔离预览';
    }
    renderSessionFilters();
    for (const id of sessionRows.keys()) if (!sessions.has(id)) {
      sessionRows.delete(id);
      scheduleSelections.delete(id);
      bindingSelections.delete(id);
    }
    renderSchedule(refs.defaultSchedule, schedules.get('runtime'), 'global', '全局默认');
    renderOtherSchedule();
    const accountHint = snapshot?.capabilities?.account_management === true ? '尚未登记 OpenCode Go 账号。在本机添加一次后，服务重启会自动读取额度。'
      : '尚无已登记的 OpenCode Go 账号，暂时无法读取额度。';
    updateMarkup(refs.accounts, accounts.length ? accounts.map(accountMarkup).join('') : `<p class="empty">${accountHint}</p>`);
    updateMarkup(refs.quotas, antigravityMarkup(Array.isArray(snapshot.antigravity_quotas) ? snapshot.antigravity_quotas : [], snapshot.antigravity_quota_status));
    renderAntigravityStatus(snapshot.antigravity_quota_status);
    refs.accountFootnote.textContent = snapshot?.capabilities?.account_management === true ? '密钥仅在提交时发送，不会在面板中回显。' : '此服务当前未开放账号管理；额度与绑定仍可查看。';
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
      if (state === 'live') setConnection('本地服务已连接', '状态实时更新', 'live');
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
    refs.dashboard.dataset.view = button.dataset.view;
    for (const view of refs.viewButtons) view.setAttribute('aria-pressed', String(view === button));
  });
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
    if (event.target.matches('[data-route-select]')) {
      routeSelections.set(event.target.dataset.routeSelect, event.target.value);
      render();
    }
    if (event.target.matches('[data-source-select]')) {
      sourceSelections.set(event.target.dataset.sourceSelect, event.target.value);
      render();
    }
    if (event.target.matches('[data-schedule-select]')) {
      const { scope, scheduleSelect } = event.target.dataset;
      scheduleSelections.set(scheduleSelect, { scope, value: event.target.value });
      updateControls();
    }
  });
  refs.console.addEventListener('toggle', event => {
    const id = event.target.dataset?.sessionDetails;
    if (id && event.target.open && sessions.has(id)) {
      updateMarkup(event.target.lastElementChild, sessionDetails(sessions.get(id)));
      updateControls();
    }
    const key = event.target.dataset?.detailKey;
    if (!key) return;
    if (event.target.open) openDetails.add(key); else openDetails.delete(key);
  }, true);
  refs.console.addEventListener('click', async event => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    const { action, id, scope } = button.dataset;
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
      quotaRefreshing = true;
      refs.quotaRefreshStatus.hidden = false;
      refs.quotaRefreshStatus.textContent = '正在读取官方额度…';
      updateControls();
      try {
        const response = await fetch('/api/antigravity/refresh', { method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'X-DSH-CSRF': csrf }, body: '{}' });
        const result = await response.json();
        if (!response.ok || result.refreshed !== true) throw new Error(result.error?.message || '本次读取失败，已保留上次记录。');
        acceptSnapshot(result.snapshot);
        refs.quotaRefreshStatus.textContent = `官方额度已刷新 · ${formatDate(result.recorded_at)}`;
      } catch (error) {
        refs.quotaRefreshStatus.textContent = error.message || '本次读取失败，已保留上次记录。';
      } finally {
        quotaRefreshing = false;
        updateControls();
      }
      return;
    }
    if (action === 'copy-quota') {
      try { await navigator.clipboard.writeText('/usage'); showMessage('已复制 /usage，粘贴到 Antigravity CLI 并回车。'); }
      catch { showMessage('无法访问剪贴板。请在 Antigravity CLI 中输入 /usage。', true); }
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
      if ((mode !== null && ![1, 2, 3].includes(mode)) || select?.selectedOptions[0]?.disabled) return;
      if (await command('set-schedule', { scope, mode })) {
        for (const [key, draft] of scheduleSelections) if (draft.scope === scope) scheduleSelections.delete(key);
        render();
      }
    }
    if (action === 'set-route') {
      const select = button.parentElement.querySelector('select');
      if (!select || select.selectedOptions[0]?.disabled) return;
      if (await command('set-conversation-route', { scope, backend: select.value })) {
        routeSelections.delete(scope);
        render();
      }
    }
    if (action === 'set-sol-source') {
      const mode = button.parentElement.querySelector('select')?.value;
      if (!['subscription', 'api'].includes(mode)) return;
      if (await command('set-sol-coordinator-mode', { scope, mode })) {
        sourceSelections.delete(scope);
        render();
      }
    }
  });
  refs.collapse.addEventListener('click', () => {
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
