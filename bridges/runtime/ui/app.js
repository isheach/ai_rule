(() => {
  'use strict';

  const $ = selector => document.querySelector(selector);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  const present = value => value !== null && value !== undefined && value !== '';
  const number = value => typeof value === 'number' && Number.isFinite(value);
  const formatNumber = value => number(value) ? new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value) : '未提供';
  const modeNames = { 1: '模式 1 · 无峰谷', 2: '模式 2 · 峰时 WorkBuddy', 3: '模式 3 · 原峰谷' };
  const stateNames = { active: '活动', running: '运行中', tools: '执行工具', starting: '启动中', idle: '闲置', unknown: '待确认', 'unknown-live': '状态待确认', queued: '排队中', wait_quota: '等待额度', stopping: '停止中', stopped: '已停止', completed: '已完成', cancelled: '已取消', timed_out: '已超时', failed: '失败', refused: '已拒绝', not_accepted: '未受理', schedule_stopped: '峰谷停止' };
  const quotaNames = { ok: '正常', ready: '额度可用', stale: '数据过期', 'rate-limited': '额度或请求受限', unavailable: '不可用', unverified: '未验证', 'invalid-key': '密钥无效', 'no-entitlement': '无订阅权限', 'balance-blocked': '余额计费已阻止' };
  const phaseNames = { unrestricted: '无峰谷限制', peak: '峰时', prepeak: '峰前', offpeak: '谷时' };
  const reasonNames = { 'calendar-unavailable': '峰谷日历不可用', 'workbuddy-unavailable': 'WorkBuddy 未就绪', 'hy4-unavailable': 'HY4 未就绪' };
  const windowNames = { rolling: '滚动窗口', weekly: '本周', monthly: '本月' };
  const refs = {
    console: $('#console'), titlebar: $('#titlebar'), body: $('#console-body'), collapse: $('#collapse'), popup: $('#popup'),
    dot: $('#connection-dot'), connection: $('#connection-label'), connectionDetail: $('#connection-detail'), message: $('#message'),
    activeCount: $('#active-count'), idleCount: $('#idle-count'), accountCount: $('#account-count'), revision: $('#revision'),
    activeList: $('#active-list'), idleList: $('#idle-list'), activeListCount: $('#active-list-count'), idleListCount: $('#idle-list-count'),
    accounts: $('#account-list'), accountFootnote: $('#account-footnote'), addAccount: $('#add-account'), schedules: $('#schedule-list'),
    renameDialog: $('#rename-dialog'), renameForm: $('#rename-form'), renameName: $('#rename-name'),
    accountDialog: $('#account-dialog'), accountForm: $('#account-form'), accountTitle: $('#account-title'), accountDescription: $('#account-description'),
    accountName: $('#account-name'), accountPool: $('#account-pool'), accountParallel: $('#account-parallel'), accountKey: $('#account-key'),
    keyOptional: $('#key-optional'), extraConfirmation: $('#extra-usage-confirmation'), extraDisabled: $('#extra-usage-disabled')
  };
  let snapshot = null;
  let csrf = null;
  let eventStream = null;
  let live = false;
  let authenticated = true;
  let busy = false;
  let renameTarget = null;
  let accountTarget = null;
  let dialogRevision = null;
  let popup = new URLSearchParams(location.search).get('popup') === '1';
  const bindingSelections = new Map();
  const scheduleSelections = new Map();
  const pendingCommands = new Map();
  const openDetails = new Set();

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
  function stateLabel(state) { return stateNames[state] || (present(state) ? String(state) : '未提供'); }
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
    const coverage = number(usage?.requests) && number(usage?.requests_with_usage) ? `${formatNumber(usage.requests_with_usage)} / ${formatNumber(usage.requests)}` : '未提供';
    return `<div class="usage-heading"><strong>${escape(label)}</strong><span>有用量记录 / 跟踪记录 ${escape(coverage)}</span></div>${usageMarkup(usage)}`;
  }
  function taskMarkup(id, tasks) {
    if (!Array.isArray(tasks) || !tasks.length) return '';
    const values = tasks.map(task => {
      if (typeof task === 'string') return task;
      if (!task || typeof task !== 'object') return '';
      return [task.name || task.title || task.id, task.state || task.status ? stateLabel(task.state || task.status) : ''].filter(present).join(' · ');
    }).filter(Boolean);
    const key = `tasks:${id}`;
    return values.length ? `<details class="task-details" data-detail-key="${escape(key)}"${openDetails.has(key) ? ' open' : ''}><summary>最近任务（${values.length}）</summary><p class="task-line">${escape(values.join('；'))}</p></details>` : '';
  }
  function sessionMarkup(item) {
    const id = String(item.id ?? '');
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
    const backendNotice = unsupportedBackend ? '<p class="notice">此会话的执行渠道不支持 OpenCode Go 账号绑定。</p>' : '';
    const currentTask = item.active_task_id && Array.isArray(item.tasks) ? item.tasks.find(task => task?.id === item.active_task_id) : null;
    const currentKey = `current:${id}`;
    const currentUsage = currentTask ? `<details class="task-details" data-detail-key="${escape(currentKey)}"${openDetails.has(currentKey) ? ' open' : ''}><summary>当前任务用量 · ${escape(currentTask.id)}</summary>${usageBlock('当前任务', currentTask.usage)}</details>` : '';
    return `<article class="session-card" data-session="${escape(id)}"><div class="card-top"><div class="card-name"><strong>${escape(item.name || id || '未命名会话')}</strong><span class="badge ${stateClass(item.state)}">${escape(stateLabel(item.state))}</span></div><button type="button" class="link-button" data-action="rename" data-id="${escape(id)}">重命名</button></div><p class="session-id">ID ${escape(id || '未提供')}</p><div class="details"><span>协调者 <strong>${escape(controllerText)}</strong></span><span>绑定 <strong>${escape(bindingText)}</strong></span><span>模式 <strong>${escape(present(item.schedule_mode) ? item.schedule_mode : '未提供')}</strong></span>${present(item.backend) ? `<span>渠道 <strong>${escape(item.backend)}</strong></span>` : ''}</div>${taskMarkup(id, item.tasks)}${usageBlock('会话累计', item.usage)}${currentUsage}${pending}${versionNotice}${backendNotice}<div class="binding-actions"><select aria-label="${escape(item.name || id)} 的目标账号" data-bind-select="${escape(id)}"${item.pending_binding || !usableAccounts.length || unsupportedBackend ? ' disabled' : ''}>${options || '<option value="">无可用账号</option>'}</select><button type="button" class="button" data-action="rebind" data-id="${escape(id)}"${item.pending_binding || !usableAccounts.length || unsupportedBackend ? ' disabled' : ''}>申请切换</button></div></article>`;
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
    return `<article class="account-card" data-account="${escape(account.id)}"><div class="account-top"><div class="account-name"><strong>${escape(account.name || account.id)}</strong><span class="badge ${badge}">${escape(status)}</span></div><button type="button" class="link-button" data-action="edit-account" data-id="${escape(account.id)}">编辑</button></div>${meta ? `<p class="account-meta">${escape(meta)}</p>` : ''}<div class="windows">${windows}</div><details class="task-details" data-detail-key="${escape(detailKey)}"${openDetails.has(detailKey) ? ' open' : ''}><summary>账号累计令牌与请求</summary>${usageBlock('账号累计', account.tokens)}</details></article>`;
  }
  function scheduleMarkup(schedule) {
    const scope = String(schedule.scope || 'runtime');
    const title = schedule.label || (scope === 'runtime' ? '全局默认' : scope);
    const current = Number(schedule.mode);
    const desired = scheduleSelections.has(scope) ? scheduleSelections.get(scope) : current;
    const modes = Array.isArray(schedule.modes) ? schedule.modes : [];
    const placeholder = [1, 2, 3].includes(desired) ? '' : '<option value="" selected disabled>当前模式未提供</option>';
    const options = placeholder + [1, 2, 3].map(mode => {
      const info = modes.find(item => Number(item.mode) === mode);
      const disabled = info?.ready !== true;
      const suffix = info?.ready === false ? ' · 未就绪' : disabled ? ' · 状态未提供' : '';
      return `<option value="${mode}"${mode === desired ? ' selected' : ''}${disabled ? ' disabled' : ''}>${escape(modeLabel(mode))}${suffix}</option>`;
    }).join('');
    const reasons = modes.filter(info => info.ready === false && info.reason).map(info => `${modeLabel(info.mode)}：${reasonNames[info.reason] || info.reason}`);
    const state = schedule.ready === true ? '就绪' : schedule.ready === false ? '未就绪' : '就绪状态未提供';
    const meta = [`当前 ${modeLabel(schedule.mode)}`, state, present(schedule.phase) ? `阶段 ${phaseNames[schedule.phase] || schedule.phase}` : ''].filter(Boolean).join(' · ');
    return `<div class="schedule-card" data-schedule="${escape(scope)}"><div class="schedule-top"><strong>${escape(title)}</strong><span class="badge ${schedule.ready === true ? 'active' : schedule.ready === false ? 'warn' : ''}">${escape(state)}</span></div><p class="schedule-meta">${escape(meta)}</p><div class="schedule-actions"><select aria-label="${escape(title)}的峰谷模式" data-schedule-select="${escape(scope)}">${options}</select><button type="button" class="button" data-action="set-schedule" data-scope="${escape(scope)}">应用</button></div>${reasons.length ? `<p class="mode-help">${escape(reasons.join('；'))}</p>` : ''}</div>`;
  }
  function withScrollPreserved(element, html) {
    const top = element.scrollTop;
    element.innerHTML = html;
    element.scrollTop = top;
  }
  function updateControls() {
    const ok = permitted();
    refs.addAccount.disabled = !ok || snapshot?.capabilities?.account_management !== true;
    refs.console.querySelectorAll('[data-action="rename"], [data-action="edit-account"], [data-action="set-schedule"], [data-action="rebind"]').forEach(button => {
      const action = button.dataset.action;
      let enabled = ok;
      if (action === 'edit-account') enabled = enabled && snapshot?.capabilities?.account_management === true;
      if (action === 'rebind') {
        const item = (snapshot?.dsfs || []).find(dsf => String(dsf.id) === button.dataset.id);
        const select = button.parentElement.querySelector('select');
        enabled = enabled && Boolean(item && !item.pending_binding && (!item.backend || item.backend === 'dsh') && select?.selectedOptions[0] && !select.selectedOptions[0].disabled);
      }
      if (action === 'set-schedule') {
        const select = button.parentElement.querySelector('select');
        enabled = enabled && Boolean(select?.selectedOptions[0] && !select.selectedOptions[0].disabled);
      }
      button.disabled = !enabled;
    });
    for (const button of document.querySelectorAll('dialog button[type="submit"]')) button.disabled = !ok;
  }
  function render() {
    if (!snapshot) { updateControls(); return; }
    const focused = document.activeElement;
    const focusKey = focused?.dataset?.bindSelect !== undefined ? ['bind', focused.dataset.bindSelect] : focused?.dataset?.scheduleSelect !== undefined ? ['schedule', focused.dataset.scheduleSelect] : null;
    const dsfs = Array.isArray(snapshot.dsfs) ? snapshot.dsfs : [];
    const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : [];
    const schedules = Array.isArray(snapshot.schedules) ? snapshot.schedules : [];
    const active = dsfs.filter(item => !isIdle(item));
    const idle = dsfs.filter(isIdle);
    refs.activeCount.textContent = number(snapshot.active_count) ? `${formatNumber(snapshot.active_count)}${number(snapshot.capacity) ? ` / ${formatNumber(snapshot.capacity)}` : ''}` : '未提供';
    refs.idleCount.textContent = Array.isArray(snapshot.dsfs) ? formatNumber(idle.length) : '未提供';
    refs.accountCount.textContent = Array.isArray(snapshot.accounts) ? formatNumber(accounts.length) : '未提供';
    refs.activeListCount.textContent = `(${active.length})`;
    refs.idleListCount.textContent = `(${idle.length})`;
    withScrollPreserved(refs.activeList, active.length ? active.map(sessionMarkup).join('') : '<p class="empty">暂无活动或待确认会话</p>');
    withScrollPreserved(refs.idleList, idle.length ? idle.map(sessionMarkup).join('') : '<p class="empty">暂无闲置会话</p>');
    withScrollPreserved(refs.accounts, accounts.length ? accounts.map(accountMarkup).join('') : '<p class="empty">暂无账号</p>');
    refs.schedules.innerHTML = schedules.length ? schedules.map(scheduleMarkup).join('') : '<p class="empty">服务未提供峰谷设置</p>';
    refs.accountFootnote.textContent = snapshot?.capabilities?.account_management === true ? '密钥仅在提交时发送，不会在面板中回显。' : '此服务当前未开放账号管理；额度与绑定仍可查看。';
    refs.revision.textContent = present(snapshot.revision) ? `状态版本 ${snapshot.revision}` : '版本未提供';
    updateControls();
    if (focusKey) {
      const attribute = focusKey[0] === 'bind' ? 'bindSelect' : 'scheduleSelect';
      const selector = focusKey[0] === 'bind' ? '[data-bind-select]' : '[data-schedule-select]';
      [...document.querySelectorAll(selector)].find(element => element.dataset[attribute] === focusKey[1])?.focus({ preventScroll: true });
    }
  }
  function acceptSnapshot(data) {
    if (!data || typeof data !== 'object') return;
    if (typeof data.csrf === 'string' && data.csrf) csrf = data.csrf;
    const next = data.snapshot && typeof data.snapshot === 'object' ? data.snapshot : data;
    if (snapshot && number(snapshot.revision) && number(next.revision) && next.revision < snapshot.revision) return;
    snapshot = next;
    authenticated = true;
    render();
  }
  function authExpired() {
    authenticated = false; live = false;
    if (eventStream) { eventStream.close(); eventStream = null; }
    setConnection('管理会话未授权或已过期', '请从本机命令重新打开控制台', 'error');
    showMessage('请在本机运行 node bridges/runtime/cli.mjs console --config <本机配置绝对路径> 重新打开控制台。', true);
    updateControls();
  }
  async function readSnapshot() {
    const response = await fetch('/api/snapshot', { cache: 'no-store', credentials: 'same-origin' });
    if (response.status === 401 || response.status === 403) { authExpired(); return false; }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    acceptSnapshot(await response.json());
    return true;
  }
  function connectEvents() {
    if (eventStream) eventStream.close();
    eventStream = new EventSource('/api/events');
    eventStream.onopen = () => {
      live = true; setConnection('本地服务已连接', '状态实时更新', 'live'); updateControls();
    };
    eventStream.addEventListener('snapshot', event => {
      try { acceptSnapshot(JSON.parse(event.data)); } catch { showMessage('收到的状态快照无法读取，等待下一次更新。', true); }
    });
    eventStream.onerror = () => {
      live = false; setConnection('实时连接中断', '正在尝试重新连接', 'error'); updateControls();
      readSnapshot().catch(() => {});
    };
  }
  async function initialize() {
    const params = new URLSearchParams(location.hash.slice(1));
    const ticket = params.get('ticket');
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    try {
      if (ticket) {
        const response = await fetch('/api/session', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) });
        if (!response.ok) { authExpired(); return; }
      }
      if (await readSnapshot()) connectEvents();
    } catch {
      live = false; setConnection('无法连接本地服务', '请检查服务是否运行', 'error');
      showMessage('无法读取本地服务状态。请确认服务已启动，然后重新打开控制台。', true);
      updateControls();
    }
  }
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
          else await readSnapshot().catch(() => {});
        }
        if (code === 'CREDENTIAL_UNCONFIRMED' || response.status >= 500) {
          showMessage(type === 'save-account' && suppliedKey !== undefined ? '账号操作结果待确认；请使用原信息重新输入同一密钥并重试，以原请求核对状态。' : '操作结果待确认；请检查最新状态后以原信息重试。', true);
        } else if (code === 'REVISION_CHANGED') {
          showMessage('状态已变化；请关闭编辑框，核对最新信息后再打开并提交。', true);
        } else {
          const messages = { ACCOUNT_UNAVAILABLE: '该账号当前不可用于此会话，请检查账号和执行渠道。', SCHEDULE_UNAVAILABLE: '所选模式尚未就绪，请检查日历与执行渠道。', ACCOUNT_BOUND: '账号仍有会话绑定，请先调整绑定再更改账号池。', BROKER_UNAVAILABLE: '受保护的本机凭据服务未就绪。', CREDENTIAL_INVALID: '请检查密钥，并确认已关闭 Extra Usage。', ACCOUNT_POLICY_INVALID: '请检查账号池 ID 和并行数（1–6）。', NAME_INVALID: '请输入不含密钥的名称，长度为 1–80 个字符。' };
          showMessage(messages[code] || `服务未接受更改（HTTP ${response.status}），请核对最新状态后重试。`, true);
        }
        return false;
      }
      const body = await response.json();
      pendingCommands.delete(fingerprint);
      if (body.snapshot) acceptSnapshot(body.snapshot);
      showMessage('更改已提交，面板显示服务返回的实际状态。');
      return true;
    } catch {
      showMessage(type === 'save-account' && suppliedKey !== undefined ? '提交时连接中断，结果可能未知；请检查最新状态，并使用原信息重新输入同一密钥后重试。' : '提交时连接中断，结果可能未知；请检查最新状态后以原信息重试。', true);
      return false;
    } finally { busy = false; updateControls(); }
  }
  function openRename(id) {
    const item = snapshot?.dsfs?.find(entry => String(entry.id) === id);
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
    refs.accountParallel.value = pending?.fields.max_parallel ?? (number(item?.max_parallel) ? item.max_parallel : '');
    refs.accountKey.value = ''; refs.accountKey.required = !id || Boolean(pending?.hasKey);
    refs.keyOptional.textContent = pending?.hasKey ? '请重新输入同一密钥' : id ? '留空则保留现有密钥' : '必填';
    refs.extraDisabled.checked = false; updateKeyConfirmation();
    refs.accountDialog.showModal(); refs.accountName.focus();
    if (pending) showMessage(pending.hasKey ? '上次账号操作结果待确认；请重新输入同一密钥并以原信息重试。' : '上次账号操作结果待确认；请以原信息重试。', true);
  }
  refs.renameForm.addEventListener('submit', async event => {
    event.preventDefault();
    const id = renameTarget; const name = refs.renameName.value.trim();
    if (!id || !name) return;
    if (await command('rename-dsf', { dsf_id: id, name }, dialogRevision)) refs.renameDialog.close();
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
    if (refs.accountParallel.value) fields.max_parallel = Number(refs.accountParallel.value);
    if (key) { fields.api_key = key; fields.extra_usage_disabled = true; }
    // Clear the control before the request can complete, including failures and conflicts.
    refs.accountKey.value = ''; refs.extraDisabled.checked = false; updateKeyConfirmation();
    if (await command('save-account', fields, dialogRevision)) refs.accountDialog.close();
  });
  refs.accountDialog.addEventListener('close', () => { refs.accountKey.value = ''; refs.extraDisabled.checked = false; accountTarget = null; });
  document.querySelectorAll('.close-dialog').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
  refs.addAccount.addEventListener('click', () => openAccount());
  refs.console.addEventListener('change', event => {
    if (event.target.matches('[data-bind-select]')) bindingSelections.set(event.target.dataset.bindSelect, event.target.value);
    if (event.target.matches('[data-schedule-select]')) { scheduleSelections.set(event.target.dataset.scheduleSelect, Number(event.target.value)); updateControls(); }
  });
  refs.console.addEventListener('toggle', event => {
    const key = event.target.dataset?.detailKey;
    if (!key) return;
    if (event.target.open) openDetails.add(key); else openDetails.delete(key);
  }, true);
  refs.console.addEventListener('click', async event => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    const { action, id, scope } = button.dataset;
    if (action === 'rename') { openRename(id); return; }
    if (action === 'edit-account') { openAccount(id); return; }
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
      const mode = Number(select?.value);
      if (![1, 2, 3].includes(mode) || select?.selectedOptions[0]?.disabled) return;
      if (await command('set-schedule', { scope, mode })) scheduleSelections.delete(scope);
    }
  });
  refs.collapse.addEventListener('click', () => {
    const collapsed = !refs.body.hidden;
    refs.body.hidden = collapsed; refs.collapse.setAttribute('aria-expanded', String(!collapsed));
    refs.collapse.setAttribute('aria-label', collapsed ? '展开面板' : '收起面板');
    refs.collapse.title = collapsed ? '展开面板' : '收起面板'; refs.collapse.textContent = collapsed ? '+' : '−';
    clampPosition();
  });
  refs.popup.hidden = popup;
  refs.popup.addEventListener('click', () => {
    const url = new URL(location.href); url.hash = ''; url.searchParams.set('popup', '1');
    const opened = window.open(url.toString(), 'dsh-runtime-console', 'popup,width=1120,height=850,resizable=yes,scrollbars=yes');
    if (!opened) showMessage('浏览器阻止了弹出窗口，请允许本地控制台弹窗后重试。', true);
  });
  let offsetX = 0; let offsetY = 0; let renderedX = 0; let renderedY = 0; let drag = null;
  function clampPosition() {
    const box = refs.console.getBoundingClientRect();
    const left = box.left - renderedX; const top = box.top - renderedY;
    const minX = 8 - left;
    const maxX = window.innerWidth - box.width - left - 8;
    offsetX = maxX >= minX ? Math.min(maxX, Math.max(minX, offsetX)) : minX;
    offsetY = Math.min(window.innerHeight - top - 82, Math.max(8 - top, offsetY));
    refs.console.style.transform = `translate(${offsetX}px, ${offsetY}px)`;
    renderedX = offsetX; renderedY = offsetY;
  }
  refs.titlebar.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    drag = { x: event.clientX, y: event.clientY, offsetX, offsetY };
    refs.titlebar.setPointerCapture(event.pointerId); refs.titlebar.classList.add('dragging');
  });
  refs.titlebar.addEventListener('pointermove', event => {
    if (!drag) return;
    offsetX = drag.offsetX + event.clientX - drag.x; offsetY = drag.offsetY + event.clientY - drag.y; clampPosition();
  });
  function endDrag() { drag = null; refs.titlebar.classList.remove('dragging'); }
  refs.titlebar.addEventListener('pointerup', endDrag); refs.titlebar.addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', clampPosition);
  initialize();
})();
