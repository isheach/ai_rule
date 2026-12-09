// Keeps one live stream per panel. Only session exchange and read operations are retried.
(() => {
  'use strict';
  window.createConsoleConnection = function ({ accept, status, host, initialTicket, fetcher = window.fetch.bind(window),
    newStream = () => new EventSource('/api/events'), timers = window, clock = Date.now }) {
    const bodyTimeout = 7000, ticketTimeout = 13000;
    let running = false, reading = false, wake = false, locked = false, timer = null, stream = null;
    let generation = 0, syncSeq = 0, activeSync = 0, failures = 0, streamFailures = 0, streamAfter = 0, streamReady = false;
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
    function dropStream() {
      const old = stream; stream = null; streamReady = false;
      if (old) { old.onopen = old.onerror = null; old.close(); }
    }
    function acceptValidated(data) {
      if (!data || typeof data !== 'object' || !Number.isSafeInteger(data.revision)) return false;
      const csrf = typeof data.csrf === 'string' && data.csrf ? data.csrf : null;
      const newSession = Boolean(csrf && csrf !== lastCsrf);
      // A late response from the previous attempt must not replace a newer
      // snapshot. A fresh authenticated session may legitimately reset versions.
      if (!newSession && lastRevision >= 0 && data.revision < lastRevision) return false;
      accept(data);
      if (csrf) lastCsrf = csrf;
      lastRevision = data.revision;
      // Only an authenticated snapshot (one carrying the session CSRF value)
      // is proof for the native layer that local data reached the document.
      emit('data:' + (csrf ? 'auth' : 'stream') + ':' + data.revision);
      return true;
    }
    function connectStream() {
      if (stream || clock() < streamAfter) return;
      const current = newStream();
      stream = current;
      current.onopen = () => {
        if (stream !== current) return;
        streamReady = true; streamFailures = 0; report('live');
      };
      current.addEventListener('snapshot', event => {
        if (stream !== current) return;
        try {
          const data = JSON.parse(event.data);
          acceptValidated(data);
        } catch { current.onerror(); }
      });
      current.onerror = () => {
        if (stream !== current) return;
        dropStream(); streamAfter = clock() + pause(streamFailures++);
        report('checking'); refresh();
      };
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
          dropStream();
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
        if (!Number.isSafeInteger(data?.revision) || !data.csrf) throw Error('Invalid snapshot');
        const fresh = acceptValidated(data);
        failures = 0;
        connectStream();
        if (fresh || (lastState !== 'live' && lastState !== 'polling')) report(streamReady ? 'live' : 'polling');
        later(streamReady ? 30000 : 5000);
      } catch (error) {
        if (!running || attempt !== activeSync || current !== generation) return;
        dropStream();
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
      // An explicit wake (restore, visibility, native reconnect) replaces a
      // possibly half-open stream. Polling still owns data freshness.
      if (streamReady) { dropStream(); streamAfter = 0; }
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
        streamFailures = 0; streamAfter = 0; streamReady = false;
        host?.addEventListener('message', onHost);
        refresh();
      },
      refresh,
      expired() { if (running && !locked) { generation++; dropStream(); report('checking'); refresh(); } },
      stop() {
        running = false; generation++; reading = false; wake = false; activeSync = ++syncSeq;
        clearTimer(); dropStream();
        host?.removeEventListener('message', onHost);
        const pending = pendingTicket; pendingTicket = null; pending?.finish(null);
      }
    };
  };
})();
