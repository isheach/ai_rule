// Use finite authenticated snapshots so long-lived panels never build up a streaming response.
(() => {
  'use strict';
  window.createConsoleConnection = function ({ accept, status, host, initialTicket, fetcher = window.fetch.bind(window),
    timers = window, hidden = () => Boolean(window.document?.hidden) }) {
    const bodyTimeout = 7000, ticketTimeout = 13000;
    const visibleInterval = 5000, hiddenInterval = 60000;
    let running = false, reading = false, wake = false, locked = false, timer = null;
    let generation = 0, syncSeq = 0, activeSync = 0, failures = 0;
    let pendingTicket = null, ticket = initialTicket;
    let lastState = 'offline', lastRevision = -1, lastCsrf = null;

    const pause = count => Math.min(30000, 1000 * 2 ** Math.min(5, count));
    function clearTimer() { if (timer !== null) { timers.clearTimeout(timer); timer = null; } }
    function later(ms) {
      clearTimer();
      if (running && !locked) timer = timers.setTimeout(() => { timer = null; void synchronize(); }, ms);
    }
    function emit(message) { try { host?.postMessage(message); } catch { /* The host may be gone. */ } }
    function report(state, seconds) { lastState = state; status(state, seconds); }
    // Fetch and body consumption share one controller. On expiry we abort the
    // transport itself, which rejects a locked response.json() stream without
    // calling body.cancel(). The race additionally bounds stacks that ignore
    // AbortSignal. Any later rejection is still consumed by this race.
    function deadline(work, ms, controller) {
      let id = null;
      const timeout = new Promise((resolve, reject) => {
        id = timers.setTimeout(() => {
          try { controller.abort(); } catch { /* The work may already be gone. */ }
          reject(Object.assign(Error('Local request timed out'), { timeout: true }));
        }, ms);
      });
      return Promise.race([work, timeout]).finally(() => {
        if (id !== null) { timers.clearTimeout(id); id = null; }
      });
    }
    function fetchBody(url, options = {}, consume = false) {
      const controller = new AbortController();
      const work = (async () => {
        const response = await fetcher(url, { cache: 'no-store', credentials: 'same-origin', ...options, signal: controller.signal });
        const data = consume && response.ok ? await response.json() : null;
        return { response, data };
      })();
      return deadline(work, bodyTimeout, controller);
    }
    function acceptValidated(data) {
      const { csrf, revision } = data;
      const newSession = csrf !== lastCsrf;
      // A late response from the previous attempt must not replace a newer
      // snapshot. A fresh authenticated session may legitimately reset versions.
      if (!newSession && lastRevision >= 0 && revision < lastRevision) return false;
      accept(data);
      lastCsrf = csrf;
      lastRevision = revision;
      // Only an authenticated snapshot (one carrying the session CSRF value)
      // is proof for the native layer that local data reached the document.
      emit('data:auth:' + revision);
      return true;
    }
    function requestTicket() {
      if (!host) return Promise.resolve(null);
      const id = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (value, recovery = false) => {
          if (settled) return;
          settled = true;
          timers.clearTimeout(timeout);
          if (pendingTicket && pendingTicket.id === id) pendingTicket = null;
          if (value) resolve(value);
          else reject(Object.assign(Error('Panel session unavailable'), { recovery }));
        };
        const timeout = timers.setTimeout(() => finish(null), ticketTimeout);
        pendingTicket = { id, finish };
        try { host.postMessage('ticket:' + id); } catch { finish(null); }
      });
    }
    function exchange(value) {
      return fetchBody('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: value }) }, false).then(result => result.response);
    }
    async function synchronize() {
      if (!running || reading || locked) return;
      reading = true;
      const attempt = ++syncSeq, current = generation;
      activeSync = attempt;
      try {
        if (ticket) {
          const exchanged = await exchange(ticket);
          if (!running || attempt !== activeSync || current !== generation) return;
          if (!exchanged.ok && exchanged.status !== 401 && exchanged.status !== 403) throw Error('Panel login unavailable');
          ticket = null;
        }
        let result = await fetchBody('/api/snapshot', {}, true);
        if (!running || attempt !== activeSync || current !== generation) return;
        if (result.response.status === 401) {
          if (!host) { locked = true; report('locked'); return; }
          report('renewing');
          const credential = await requestTicket();
          if (!running || attempt !== activeSync || current !== generation) return;
          if (!(await exchange(credential)).ok) throw Error('Session exchange failed');
          result = await fetchBody('/api/snapshot', {}, true);
        }
        if (!running || attempt !== activeSync || current !== generation) return;
        if (!result.response.ok) throw Error('Snapshot unavailable');
        const data = result.data;
        if (!Number.isSafeInteger(data?.revision) || typeof data.csrf !== 'string' || !data.csrf) throw Error('Invalid snapshot');
        const fresh = acceptValidated(data);
        failures = 0;
        if (fresh || lastState !== 'polling') report('polling');
        // Avoid downloading a large task history every few seconds while minimized.
        // The native restore and browser visibility handlers both call refresh().
        later(hidden() ? hiddenInterval : visibleInterval);
      } catch (error) {
        if (!running || attempt !== activeSync || current !== generation) return;
        const ms = pause(failures++);
        report(error.recovery ? 'recovery' : 'offline', Math.ceil(ms / 1000));
        emit('retry:' + ms);
        later(ms);
      } finally {
        if (attempt === activeSync) {
          reading = false; activeSync = 0;
          if (wake && running && !locked) { wake = false; later(0); }
        }
      }
    }
    function refresh() {
      if (!running || locked) return;
      if (reading) { wake = true; return; }
      later(0);
    }
    function onHost(event) {
      if (!event || typeof event.data !== 'string') return;
      if (event.data === 'reconnect') { refresh(); return; }
      if (event.data === 'probe') { emit('state:' + lastState + ':' + lastRevision); return; }
      if (!pendingTicket) return;
      const [action, id, value] = event.data.split(':');
      if (id !== pendingTicket.id) return;
      if (action === 'grant' && /^[A-Za-z0-9_-]{43}$/.test(value ?? '')) pendingTicket.finish(value);
      else if (action === 'deny') pendingTicket.finish(null);
      else if (action === 'recovery') pendingTicket.finish(null, true);
    }
    return {
      start() {
        if (running) return;
        running = true; locked = false; failures = 0; wake = false;
        reading = false; activeSync = ++syncSeq;
        host?.addEventListener('message', onHost);
        refresh();
      },
      refresh,
      expired() { if (running && !locked) { generation++; report('checking'); refresh(); } },
      stop() {
        running = false; generation++; reading = false; wake = false; activeSync = ++syncSeq;
        clearTimer();
        host?.removeEventListener('message', onHost);
        const pending = pendingTicket; pendingTicket = null; pending?.finish(null);
      }
    };
  };
})();
