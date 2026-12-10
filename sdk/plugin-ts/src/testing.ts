/**
 * The in-process test kit: `@f200/alex-plugin/testing`. It plays Alex for a plugin under test: a signing
 * key with a JWKS on loopback, caller tokens minted per call, an MCP client, and mocks for ctx.http.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { CALLER_META_KEY, JWKS_PATH } from './caller.ts';
import type { Fetch } from './http.ts';
import type { Plugin, RunningPlugin } from './plugin.ts';
import { ENV_FIXTURES, READY_PATH } from './plugin.ts';
import { REFUSAL_META_KEY } from './refusal.ts';
import type { Env } from './secrets.ts';

/** The audience the kit mints tokens for. */
export const TEST_AUDIENCE = 'plugin:conn-test';

export interface MockResponse {
  status?: number;
  headers?: Record<string, string>;
  /** Sent as JSON unless it is a string. */
  body?: unknown;
}

export interface HttpMock {
  /** Upper-case method; any method when left out. */
  method?: string;
  host: string;
  /** Exact path, or a RegExp tested against the path. */
  path: string | RegExp;
  respond: MockResponse | ((request: Request) => MockResponse | Promise<MockResponse>);
}

export interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

export interface CallOptions {
  /** Mint the token with an approval id, as Alex does for an approved change. */
  approval?: boolean | string;
  groups?: string[];
  sub?: string;
  email?: string;
  /** Asks for progress notifications; they are collected in the result. */
  progress?: boolean;
}

export interface CallResult {
  isError: boolean;
  /** The structured result; undefined for an error. */
  structured: Record<string, unknown> | undefined;
  text: string;
  /** The refusal reason when the error is a refusal. */
  refusal: string | undefined;
  progress: { progress: number; message?: string }[];
}

export interface TestPlugin {
  running: RunningPlugin;
  call(tool: string, args?: Record<string, unknown>, options?: CallOptions): Promise<CallResult>;
  /** A caller token as Alex mints it. */
  mintToken(options?: CallOptions & { callId?: string }): Promise<string>;
  /** GET /readyz. */
  readiness(): Promise<{ status: number; ready: boolean; reasons: string[] }>;
  /** Every request ctx.http made, in order. */
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export interface StartOptions {
  /** The environment the plugin reads secrets and settings from. */
  env?: Env;
  /** Serve fixtures instead of handlers. */
  fixtures?: boolean;
  /** Answers for ctx.http. A request no mock matches fails with 599, so the test sees it. */
  http?: readonly HttpMock[];
  logSink?: (line: string) => void;
}

function mockFetch(mocks: readonly HttpMock[], requests: RecordedRequest[]): Fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = await request.clone().text();
    requests.push({ method: request.method, url: request.url, body });
    const mock = mocks.find(
      (m) =>
        (m.method === undefined || m.method.toUpperCase() === request.method) &&
        m.host === url.hostname &&
        (typeof m.path === 'string' ? m.path === url.pathname : m.path.test(url.pathname)),
    );
    if (mock === undefined) {
      return new Response(`no mock for ${request.method} ${url.hostname}${url.pathname}`, { status: 599 });
    }
    const answer = typeof mock.respond === 'function' ? await mock.respond(request) : mock.respond;
    const text = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? null);
    return new Response(text, {
      status: answer.status ?? 200,
      headers: { 'content-type': 'application/json', ...answer.headers },
    });
  };
}

/** Serves `plugin` on loopback as Alex would reach it, with a fresh signing key per kit. */
export async function startTestPlugin(plugin: Plugin, options: StartOptions = {}): Promise<TestPlugin> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'EdDSA', use: 'sig' };
  const jwks = createServer((req, res) => {
    res.writeHead(req.url === JWKS_PATH ? 200 : 404, { 'content-type': 'application/json' });
    res.end(req.url === JWKS_PATH ? JSON.stringify({ keys: [jwk] }) : '{}');
  });
  await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}`;
  const requests: RecordedRequest[] = [];
  const env: Env = { ...(options.env ?? {}), ...(options.fixtures ? { [ENV_FIXTURES]: '1' } : {}) };
  const running = await plugin.serve({
    port: 0,
    host: '127.0.0.1',
    env,
    caller: { issuer, audience: TEST_AUDIENCE },
    fetch: mockFetch(options.http ?? [], requests),
    httpBackoffMs: 1,
    logSink: options.logSink ?? (() => undefined),
  });
  const client = new Client({ name: 'alex-plugin-testing', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(running.url)));

  let calls = 0;
  const mintToken = async (opts: CallOptions & { callId?: string } = {}): Promise<string> => {
    calls += 1;
    const now = Math.floor(Date.now() / 1000);
    const approval = opts.approval === true ? `appr-${calls}` : opts.approval || undefined;
    const payload: Record<string, unknown> = {
      sub: opts.sub ?? 'test-user',
      email: opts.email ?? 'test-user@example.com',
      groups: opts.groups ?? [],
      call_id: opts.callId ?? `call-${calls}`,
      ...(approval === undefined ? {} : { approval_id: approval }),
      iat: now,
      exp: now + 60,
    };
    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'EdDSA', kid: 'test-key', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(TEST_AUDIENCE)
      .sign(privateKey);
  };

  const call = async (
    tool: string,
    args: Record<string, unknown> = {},
    opts: CallOptions = {},
  ): Promise<CallResult> => {
    const progress: CallResult['progress'] = [];
    const token = await mintToken(opts);
    const result = await client.callTool(
      { name: tool, arguments: args, _meta: { [CALLER_META_KEY]: token } },
      opts.progress
        ? {
            onprogress: (p: { progress: number; message?: string }) =>
              progress.push({ progress: p.progress, ...(p.message ? { message: p.message } : {}) }),
          }
        : undefined,
    );
    const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
    const refusal = (result._meta?.[REFUSAL_META_KEY] as { reason?: string } | undefined)?.reason;
    return {
      isError: result.isError === true,
      structured: result.isError ? undefined : (result.structuredContent as Record<string, unknown>),
      text,
      refusal,
      progress,
    };
  };

  return {
    running,
    call,
    mintToken,
    requests,
    readiness: async () => {
      const response = await fetch(new URL(READY_PATH, running.url));
      const body = (await response.json()) as { ready: boolean; reasons: string[] };
      return { status: response.status, ready: body.ready, reasons: body.reasons };
    },
    close: async () => {
      await client.close();
      await running.close();
      await new Promise<void>((resolve) => {
        jwks.close(() => resolve());
        jwks.closeAllConnections();
      });
    },
  };
}
