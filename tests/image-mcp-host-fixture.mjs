import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPoolServer } from '../bridges/pool/server.mjs';
import { startSolServer } from '../bridges/sol/server.mjs';
import { assertAgentAllowed, authorizeDispatchCaller, dispatchPath } from '../bridges/dispatch/path.mjs';
import { createIsolatedImageHost } from '../bridges/provider/isolated-image-host.mjs';
import { providerError } from '../bridges/provider/config.mjs';

const [kind, settings] = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync(settings, 'utf8'));
const choice = dispatchPath({ entryStructure: 'astra', dispatchVia: 'sol', stopAt: 'executor', allowedAgents: ['gemini', 'antigravity-claude'] });
const models = { Gemini: ['gemini', 'gemini-4-hydrogen-low'], 'Antigravity Claude': ['antigravity-claude', 'claude-opus-5-5-high'] };
const fakeAcp = fileURLToPath(new URL('image-mcp-acp-fixture.mjs', import.meta.url));
const isolatedImageHost = createIsolatedImageHost({
  entry: kind,
  stateDirectory: fixture.stateDirectory,
  readerPath: fixture.readerPath,
  authorize(context, args) {
    authorizeDispatchCaller(choice, context);
    let resolved;
    try { resolved = fs.realpathSync.native(args.cwd); } catch { /* Reject without returning the path. */ }
    if (context.rootId !== fixture.root || !fixture.children.includes(context.childId) || resolved !== fixture.allowedRoot) {
      throw providerError('PROVIDER_IMAGE_SCOPE_UNSUPPORTED', 'This is not the authorized fixture project.');
    }
    const [backend, model] = models[args.backend] ?? [];
    assertAgentAllowed(choice, backend);
    if (args.model !== undefined && args.model !== model) throw providerError('PROVIDER_MODEL_UNAVAILABLE', 'Use the registered fixture model.');
    return { backend, model, allowedRoot: fixture.allowedRoot, emptyWorkspace: fixture.emptyWorkspace };
  },
  launch() {
    return { executable: process.execPath, args: [fakeAcp, fixture.providerMarker],
      env: { SystemRoot: process.env.SystemRoot, PATH: path.dirname(process.execPath) } };
  },
  attest(grant, { sessionId }) {
    return grant.emptyWorkspace === fixture.emptyWorkspace && sessionId === 'isolated-acp-test-session' && fs.readdirSync(grant.emptyWorkspace).length === 0;
  },
  onSend(taskId) { process.send?.({ fixture: 'dispatched', taskId }); }
});

const common = { configPath: kind === 'pool' ? fixture.poolConfig : fixture.solConfig, sessionsRoot: fixture.sessionsRoot, isolatedImageHost };
if (kind === 'pool') await startPoolServer({ ...common, allowWrite: false });
else if (kind === 'sol') startSolServer({ ...common, callBroker() { throw Error('The image fixture must not use the Sol broker.'); } });
else throw Error('Unknown fixture entry.');
