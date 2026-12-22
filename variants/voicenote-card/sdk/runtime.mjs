// ABOUTME: 独立 Node App 的受控启动、HTTP 业务路由、任务跟踪和停止协议。
import { createServer } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openWorkbenchDatabase } from './database.mjs';
import { createHostClient } from './host.mjs';
import { createWorkbenchResources, prepareWorkbenchResourceDirectories, } from './resources.mjs';
import { errorFields } from './errors.mjs';
import { readWorkbenchBrowserPolicy, workbenchBrowserHeaders, WORKBENCH_MIME_TYPES } from './browser-policy.mjs';
import { createWorkbenchBrowserDiagnostics } from './runtime-diagnostics.mjs';
export async function createWorkbenchServer(entryUrl, options = {}) {
    const configurationPath = options.configPath ?? process.env.FLOATBOAT_WORKBENCH_CONFIG;
    if (!configurationPath || !isAbsolute(configurationPath))
        throw new Error('WORKBENCH_START_CONFIGURATION_REQUIRED');
    const config = JSON.parse(await readFile(configurationPath, 'utf8'));
    for (const key of ['appId', 'generation', 'nonce', 'sourceDirectory', 'dataDirectory']) {
        if (typeof config[key] !== 'string' || !config[key])
            throw new Error(`WORKBENCH_START_CONFIGURATION_INVALID:${key}`);
    }
    if (!isAbsolute(config.sourceDirectory) || !isAbsolute(config.dataDirectory))
        throw new Error('WORKBENCH_ABSOLUTE_PATH_REQUIRED');
    const manifest = JSON.parse(await readFile(join(config.sourceDirectory, 'manifest.json'), 'utf8'));
    const browserPolicy = readWorkbenchBrowserPolicy(manifest.browser);
    const browserHeaders = workbenchBrowserHeaders(browserPolicy);
    if (manifest.appId !== config.appId)
        throw new Error('WORKBENCH_IDENTITY_MISMATCH');
    const expectedEntry = resolve(config.sourceDirectory, manifest.server);
    if ((await realpath(fileURLToPath(entryUrl))) !== (await realpath(expectedEntry)))
        throw new Error('WORKBENCH_SERVER_ENTRY_MISMATCH');
    const connection = await openWorkbenchDatabase({
        ...config,
        migrationsDirectory: join(config.sourceDirectory, manifest.migrations),
    });
    const database = connection.database;
    try {
        await prepareWorkbenchResourceDirectories(manifest.resources ?? [], config.dataDirectory);
    }
    catch (error) {
        await connection.close();
        throw error;
    }
    const routes = [];
    const actions = new Map();
    const agentTools = new Map();
    let url;
    let closing = false;
    let closed = false;
    let activeTasks = 0;
    let hostConnection = config.hostConnection;
    const notify = (message) => {
        if (process.connected)
            process.send?.({ ...message, generation: config.generation, nonce: config.nonce });
    };
    const browserDiagnostics = createWorkbenchBrowserDiagnostics((diagnostic) => {
        notify({ type: 'browser-diagnostic', diagnostic });
        process.stdout.write(`${JSON.stringify({ type: 'browser-diagnostic', diagnostic })}\n`);
    });
    const updateTask = database.prepare('UPDATE _workbench_tasks SET state=?, updated_at=?, error_code=? WHERE id=?');
    async function trackTask(operation, kind = 'business') {
        if (closing)
            throw new Error('WORKBENCH_STOPPING');
        const id = randomUUID();
        database
            .prepare('INSERT INTO _workbench_tasks(id,kind,state,updated_at) VALUES (?,?,?,?)')
            .run(id, kind, 'running', new Date().toISOString());
        activeTasks++;
        notify({ type: 'activity', activeTasks });
        try {
            const result = await operation();
            if (!closed)
                updateTask.run('completed', new Date().toISOString(), null, id);
            return result;
        }
        catch (error) {
            const failure = errorFields(error);
            if (!closed)
                updateTask.run(failure.execution === 'unknown' ? 'unknown' : 'failed', new Date().toISOString(), failure.code ?? 'APP_OPERATION_FAILED', id);
            throw error;
        }
        finally {
            activeTasks--;
            notify({ type: 'activity', activeTasks });
        }
    }
    const host = createHostClient(() => hostConnection, trackTask);
    const server = createServer((request, response) => {
        void handle(request, response).catch((error) => send(response, { error: { code: errorFields(error).code ?? 'APP_REQUEST_FAILED', message: errorFields(error).message } }, 500));
    });
    server.requestTimeout = 120_000;
    server.headersTimeout = 15_000;
    async function handle(request, response) {
        if (!url || request.headers.host !== new URL(url).host)
            return send(response, { error: { code: 'APP_HOST_INVALID' } }, 403);
        const requestUrl = new URL(request.url ?? '/', url);
        if (['/__workbench/diagnostics', '/__workbench/csp-report'].includes(requestUrl.pathname)) {
            if ((request.headers.origin && request.headers.origin !== url) ||
                request.headers['sec-fetch-site'] === 'cross-site')
                return send(response, {}, 403);
            if (request.method === 'GET' && requestUrl.pathname === '/__workbench/diagnostics')
                return send(response, {
                    isolationRequested: browserPolicy.crossOriginIsolated,
                    entries: browserDiagnostics.list(),
                });
            if (request.method !== 'POST')
                return send(response, {}, 405);
            if (requestUrl.pathname === '/__workbench/diagnostics' && request.headers.origin !== url)
                return send(response, {}, 403);
            try {
                const body = await readBody(request, 8192);
                const report = body['csp-report'];
                const csp = report && typeof report === 'object' ? report : null;
                const accepted = requestUrl.pathname === '/__workbench/csp-report'
                    ? csp &&
                        browserDiagnostics.report('WORKBENCH_CSP_BLOCKED', csp['blocked-uri'], url, csp['effective-directive'])
                    : browserDiagnostics.report(body.code, body.resource, url, body.directive);
                response.writeHead(accepted ? 204 : 400);
                return response.end();
            }
            catch {
                return send(response, {}, 400);
            }
        }
        if (requestUrl.pathname === '/__workbench/health') {
            if (!equalToken(request.headers.authorization?.replace(/^Bearer /, ''), config.nonce))
                return send(response, {}, 401);
            return send(response, {
                appId: config.appId,
                generation: config.generation,
                pid: process.pid,
                activeTasks,
                closing,
            });
        }
        if (closing)
            return send(response, { error: { code: 'APP_STOPPING' } }, 503);
        if (requestUrl.pathname === '/__workbench/action' && request.method === 'POST') {
            if (!equalToken(request.headers.authorization?.replace(/^Bearer /, ''), config.nonce))
                return send(response, {}, 401);
            const body = await readBody(request);
            const action = typeof body.action === 'string' ? actions.get(body.action) : undefined;
            if (!action)
                return send(response, { error: { code: 'APP_ACTION_NOT_FOUND' } }, 404);
            return send(response, await trackTask(async () => action(body.input), `action:${body.action}`));
        }
        // 只供 Host 在 Agent 运行时列出与执行工作台工具；与 action 一样用进程 nonce 鉴权，页面无法直接调用。
        if (requestUrl.pathname === '/__workbench/agent-tools' && request.method === 'GET') {
            if (!equalToken(request.headers.authorization?.replace(/^Bearer /, ''), config.nonce))
                return send(response, {}, 401);
            return send(response, { tools: [...agentTools.values()].map((tool) => tool.definition) });
        }
        if (requestUrl.pathname === '/__workbench/agent-tool' && request.method === 'POST') {
            if (!equalToken(request.headers.authorization?.replace(/^Bearer /, ''), config.nonce))
                return send(response, {}, 401);
            const body = await readBody(request);
            const tool = typeof body.name === 'string' ? agentTools.get(body.name) : undefined;
            if (!tool)
                return send(response, { error: { code: 'APP_AGENT_TOOL_NOT_FOUND' } }, 404);
            const input = body.input;
            if (!input || typeof input !== 'object' || Array.isArray(input) || typeof body.runId !== 'string')
                return send(response, { error: { code: 'APP_AGENT_TOOL_REQUEST_INVALID' } }, 400);
            const controller = new AbortController();
            response.once('close', () => {
                if (!response.writableFinished)
                    controller.abort();
            });
            try {
                const result = await trackTask(async () => tool.handler({
                    input: input,
                    runId: body.runId,
                    ...(typeof body.conversationId === 'string' ? { conversationId: body.conversationId } : {}),
                    signal: controller.signal,
                }), `agent-tool:${tool.definition.name}`);
                return send(response, { result: result ?? null });
            }
            catch (error) {
                const failure = errorFields(error);
                return send(response, { error: { code: failure.code ?? 'APP_AGENT_TOOL_FAILED', message: failure.message.slice(0, 2000) } }, 500);
            }
        }
        if (requestUrl.pathname.startsWith('/api/')) {
            if (request.headers.origin && request.headers.origin !== url)
                return send(response, { error: { code: 'APP_ORIGIN_INVALID' } }, 403);
            for (const route of routes) {
                const match = route.expression.exec(requestUrl.pathname);
                if (route.method !== request.method || !match)
                    continue;
                const body = request.method === 'GET' ? undefined : await readBody(request);
                const params = Object.fromEntries(route.parameters.map((name, index) => [name, decodeURIComponent(match[index + 1])]));
                return trackTask(async () => send(response, await route.handler({ request, url: requestUrl, params, body, database, host })), `${request.method}:${route.path}`);
            }
            return send(response, { error: { code: 'APP_ROUTE_NOT_FOUND' } }, 404);
        }
        if (request.method !== 'GET')
            return send(response, {}, 405);
        const uiRoot = resolve(config.sourceDirectory, manifest.ui);
        const browserSdkAssets = {
            '/__workbench/browser.mjs': 'browser.mjs',
            '/__workbench/diagnostics.mjs': 'browser-diagnostics.mjs',
            '/__workbench/browser-asr.mjs': 'browser-asr.mjs',
            '/__workbench/asr-client.mjs': 'asr-client.mjs',
            '/__workbench/host-error.mjs': 'host-error.mjs',
        };
        const sdkAsset = browserSdkAssets[requestUrl.pathname] ?? null;
        let target;
        try {
            target = sdkAsset
                ? join(dirname(fileURLToPath(import.meta.url)), sdkAsset)
                : resolve(uiRoot, `.${decodeURIComponent(requestUrl.pathname === '/' ? '/index.html' : requestUrl.pathname)}`);
        }
        catch {
            return send(response, {}, 400);
        }
        if (!sdkAsset && !inside(uiRoot, target))
            return send(response, {}, 403);
        try {
            const actual = await realpath(target);
            if (!sdkAsset && !inside(await realpath(uiRoot), actual))
                return send(response, {}, 403);
            let content = await readFile(actual);
            const mime = WORKBENCH_MIME_TYPES[extname(target).toLowerCase()];
            if (!mime)
                browserDiagnostics.report('WORKBENCH_RESOURCE_MIME_INVALID', requestUrl.href, url);
            if (mime?.startsWith('text/html')) {
                const script = '<script type="module" src="/__workbench/diagnostics.mjs"></script>';
                const html = content.toString('utf8');
                content = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${script}</head>`) : `${html}\n${script}`;
            }
            response.writeHead(200, { ...browserHeaders, 'content-type': mime ?? 'application/octet-stream' });
            response.end(content);
        }
        catch (error) {
            if (['ENOENT', 'EISDIR'].includes(errorFields(error).code ?? '')) {
                if (requestUrl.pathname !== '/favicon.ico')
                    browserDiagnostics.report('WORKBENCH_RESOURCE_NOT_FOUND', requestUrl.href, url);
                return send(response, {}, 404);
            }
            throw error;
        }
    }
    async function close() {
        if (closing)
            return;
        closing = true;
        notify({ type: 'stopping', activeTasks });
        server.close();
        const deadline = Date.now() + 3000;
        while (activeTasks > 0 && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
        server.closeAllConnections();
        if (activeTasks > 0)
            database
                .prepare("UPDATE _workbench_tasks SET state='interrupted', updated_at=? WHERE state='running'")
                .run(new Date().toISOString());
        closed = true;
        await connection.close();
        notify({ type: 'stopped', activeTasks });
        if (process.connected)
            process.disconnect?.();
    }
    let resources = createWorkbenchResources(manifest.resources ?? [], config);
    process.on('message', (value) => {
        const message = value;
        if (!message || message.generation !== config.generation || message.nonce !== config.nonce)
            return;
        if (message.type === 'shutdown')
            void close();
        if (message.type === 'host-connection') {
            hostConnection = message.connection;
            if (message.resources)
                resources = createWorkbenchResources(manifest.resources ?? [], { ...config, resources: message.resources });
        }
    });
    process.once('SIGTERM', () => {
        void close();
    });
    process.once('SIGINT', () => {
        void close();
    });
    process.once('disconnect', () => {
        void close();
    });
    return {
        manifest,
        resources: {
            path: (...args) => resources.path(...args),
            configured: (id) => resources.configured(id),
        },
        database,
        host,
        trackTask,
        close,
        route(method, path, handler) {
            if (!path.startsWith('/api/'))
                throw new Error('APP_ROUTE_MUST_USE_API_PREFIX');
            const parameters = [];
            const pattern = path
                .split('/')
                .map((part) => {
                if (part.startsWith(':')) {
                    parameters.push(part.slice(1));
                    return '([^/]+)';
                }
                return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            })
                .join('/');
            routes.push({ method: method.toUpperCase(), path, parameters, expression: new RegExp(`^${pattern}$`), handler });
        },
        action(name, handler) {
            if (actions.has(name))
                throw new Error('APP_ACTION_DUPLICATE');
            actions.set(name, handler);
        },
        agentTool(definition, handler) {
            const name = definition?.name;
            if (typeof name !== 'string' || name.length > 40 || !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u.test(name))
                throw new Error('APP_AGENT_TOOL_NAME_INVALID');
            if (agentTools.has(name))
                throw new Error('APP_AGENT_TOOL_DUPLICATE');
            if (typeof definition.description !== 'string' ||
                !definition.description.trim() ||
                definition.description.length > 4000)
                throw new Error('APP_AGENT_TOOL_DESCRIPTION_INVALID');
            const parameters = definition.parameters;
            if (!parameters ||
                typeof parameters !== 'object' ||
                Array.isArray(parameters) ||
                parameters.type !== 'object' ||
                JSON.stringify(parameters).length > 50_000)
                throw new Error('APP_AGENT_TOOL_PARAMETERS_INVALID');
            if (typeof handler !== 'function')
                throw new Error('APP_AGENT_TOOL_HANDLER_REQUIRED');
            agentTools.set(name, {
                definition: { name, description: definition.description, parameters: structuredClone(parameters) },
                handler,
            });
        },
        tasks() {
            return database
                .prepare('SELECT id,kind,state,updated_at,error_code FROM _workbench_tasks ORDER BY updated_at DESC LIMIT 100')
                .all()
                .map((row) => ({
                id: String(row.id),
                kind: String(row.kind),
                state: String(row.state),
                updated_at: String(row.updated_at),
                error_code: row.error_code === null ? null : String(row.error_code),
            }));
        },
        async listen() {
            await new Promise((accept, reject) => {
                server.once('error', reject);
                server.listen(config.port ?? 0, '127.0.0.1', accept);
            });
            const address = server.address();
            if (!address || typeof address === 'string')
                throw new Error('WORKBENCH_LISTEN_FAILED');
            url = `http://127.0.0.1:${address.port}`;
            notify({ type: 'ready', appId: config.appId, url, pid: process.pid, activeTasks });
            if (!process.connected)
                process.stdout.write(`${JSON.stringify({ type: 'ready', url, pid: process.pid, ...(config.development ? { browserUrl: `${url}/` } : {}) })}\n`);
            return { url, close };
        },
    };
}
function equalToken(provided, expected) {
    if (typeof provided !== 'string' || typeof expected !== 'string')
        return false;
    const left = Buffer.from(provided);
    const right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
}
function inside(root, candidate) {
    const path = relative(root, candidate);
    return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}
async function readBody(request, limit = 2_000_000) {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > limit)
            throw Object.assign(new Error('APP_REQUEST_TOO_LARGE'), { code: 'APP_REQUEST_TOO_LARGE' });
        chunks.push(chunk);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}
async function send(response, value, status = 200) {
    if (response.destroyed || response.writableEnded)
        return;
    if (value instanceof Response) {
        response.writeHead(value.status, Object.fromEntries(value.headers));
        const reader = value.body?.getReader();
        if (reader)
            try {
                while (!response.destroyed) {
                    const next = await reader.read();
                    if (next.done)
                        break;
                    if (!response.write(next.value))
                        await new Promise((resolve) => {
                            const finish = () => {
                                response.off('drain', finish);
                                response.off('close', finish);
                                response.off('error', finish);
                                resolve();
                            };
                            response.once('drain', finish);
                            response.once('close', finish);
                            response.once('error', finish);
                        });
                }
            }
            finally {
                await reader.cancel();
                reader.releaseLock();
            }
        response.end();
        return;
    }
    response.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
    });
    response.end(JSON.stringify(value ?? null, (_key, item) => (typeof item === 'bigint' ? item.toString() : item)));
}
