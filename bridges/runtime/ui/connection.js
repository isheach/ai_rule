// Keeps one live stream per panel. Only session exchange and read operations are retried.
(() => {
  'use strict';
  window.createConsoleConnection = function ({ accept, status, host, initialTicket, fetcher = window.fetch.bind(window),
    newStream = () => new EventSource('/api/events'), timers = window, clock = Date.now }) {
    let running = false, reading = false, wake = false, locked = false, timer = null, stream = null;
    let generation = 0, failures = 0, streamFailures = 0, streamAfter = 0, streamReady = false;
    let pendingTicket = null, ticket = initialTicket;
    const pause = count => Math.min(30000, 1000 * 2 ** Math.min(5, count));
    function clearTimer() { if (timer !== null) timers.clearTimeout(timer); timer = null; }
    function later(ms) {
      clearTimer();
      if (running && !locked) timer = timers.setTimeout(() => { timer = null; void synchronize(); }, ms);
    }
    function dropStream() {
      const old = stream; stream = null; streamReady = false;
      if (old) { old.onopen = old.onerror = null; old.close(); }
    }
    function connectStream() {
      if (stream || clock() < streamAfter) return;
      const current = newStream();
      stream = current;
      current.onopen = () => {
        if (stream !== current) return;
        streamReady = true; streamFailures = 0; status('live');
      };
      current.addEventListener('snapshot', event => {
        if (stream !== current) return;
        try { accept(JSON.parse(event.data)); } catch { current.onerror(); }
      });
      current.onerror = () => {
        if (stream !== current) return;
        dropStream(); streamAfter = clock() + pause(streamFailures++);
        status('checking'); refresh();
      };
    }
    function requestTicket() {
      if (!host) return Promise.resolve(null);
      const id = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        const finish = (value, recovery = false) => {
          timers.clearTimeout(timeout); pendingTicket = null;
          if (value) resolve(value);
          else reject(Object.assign(Error('Panel session unavailable'), { recovery }));
        };
        const timeout = timers.setTimeout(() => finish(null), 13000);
        pendingTicket = { id, finish };
        try { host.postMessage('ticket:' + id); } catch { finish(null); }
      });
    }
    function request(url, options = {}) {
      return fetcher(url, { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(7000), ...options });
    }
    function exchange(value) {
      return request('/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: value }) });
    }
    async function synchronize() {
      if (!running || reading || locked) return;
      reading = true;
      const current = generation;
      try {
        if (ticket) {
          const exchanged = await exchange(ticket);
          if (!exchanged.ok && exchanged.status !== 401 && exchanged.status !== 403) throw Error('Panel login unavailable');
          ticket = null;
        }
        let response = await request('/api/snapshot');
        if (response.status === 401) {
          dropStream();
          if (!host) { locked = true; status('locked'); return; }
          status('renewing');
          const credential = await requestTicket();
          if (!running || generation !== current) return;
          if (!(await exchange(credential)).ok) throw Error('Session exchange failed');
          response = await request('/api/snapshot');
        }
        if (!response.ok) throw Error('Snapshot unavailable');
        const data = await response.json();
        if (!running || generation !== current) return;
        if (!Number.isSafeInteger(data?.revision) || !data.csrf) throw Error('Invalid snapshot');
        accept(data); failures = 0;
        connectStream();
        status(streamReady ? 'live' : 'polling');
        later(streamReady ? 30000 : 5000);
      } catch (error) {
        if (!running || generation !== current) return;
        dropStream();
        const ms = pause(failures++);
        status(error.recovery ? 'recovery' : 'offline', Math.ceil(ms / 1000)); later(ms);
      } finally {
        reading = false;
        if (wake && running && !locked) { wake = false; later(0); }
      }
    }
    function refresh() {
      if (!running) return;
      if (reading) { wake = true; return; }
      if (!locked) later(0);
    }
    function onHost(event) {
      if (event.data === 'reconnect') { refresh(); return; }
      if (!pendingTicket || typeof event.data !== 'string') return;
      const [action, id, value] = event.data.split(':');
      if (id !== pendingTicket.id) return;
      if (action === 'grant' && /^[A-Za-z0-9_-]{43}$/.test(value ?? '')) pendingTicket.finish(value);
      else if (action === 'deny') pendingTicket.finish(null);
      else if (action === 'recovery') pendingTicket.finish(null, true);
    }
    return {
      start() {
        if (running) return;
        running = true; locked = false; failures = 0;
        host?.addEventListener('message', onHost);
        refresh();
      },
      refresh,
      expired() { if (running) { dropStream(); status('checking'); refresh(); } },
      stop() {
        running = false; generation++; wake = false; clearTimer(); dropStream();
        host?.removeEventListener('message', onHost); pendingTicket?.finish(null);
      }
    };
  };
})();
