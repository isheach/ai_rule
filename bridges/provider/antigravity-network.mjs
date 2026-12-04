export function isAntigravityProxy(value) {
  const port = typeof value === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(value)?.[1];
  return Boolean(port && Number(port) <= 65535);
}

export function antigravityEnvironment(env, proxy) {
  if (proxy === undefined) return env;
  if (!isAntigravityProxy(proxy)) throw Error('Use the approved local HTTP proxy at 127.0.0.1.');
  return { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, NO_PROXY: 'localhost,127.0.0.1,127.0.0.2,127.0.0.0/8,::1,[::1]' };
}
