/**
 * Tests for the HTTP server's session handling
 */

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHTTPServer } from '../http-server';
import { createMCPServer } from '../server';
import type { MCPConfig, Wiki } from '../types';

const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

// Requests in these tests are answered immediately; a hung request means the bug is back
const REQUEST_TIMEOUT_MS = 2000;

const config: MCPConfig = {
  enabled: true,
  readOnly: true,
  port: 0, // Let the OS pick a free port
  corsOrigins: ['*'],
  defaultContentType: 'text/vnd.tiddlywiki',
  logLevel: 'info',
};

// The tests only list tools, which doesn't touch the wiki
const wiki = {} as Wiki;

async function startServer(createSessionServer: () => ReturnType<typeof createMCPServer>, sessionIdleTimeoutMs = 0) {
  const server = createHTTPServer(createSessionServer, config, { sessionIdleTimeoutMs });
  await new Promise<void>((resolve) =>
    server.once('listening', () => {
      resolve();
    })
  );
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    })
  );
}

async function connectClient(baseUrl: string) {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
  await client.connect(transport);
  return { client, transport };
}

async function activeSessions(baseUrl: string): Promise<number> {
  const response = await fetch(`${baseUrl}/health`);
  const body = await response.json() as { activeSessions: number };
  return body.activeSessions;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const listToolsRequest = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
const mcpHeaders = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

describe('HTTP server sessions', () => {
  let server: http.Server;
  let baseUrl: string;
  let clients: { close: () => Promise<void> }[];

  beforeEach(async () => {
    ({ server, baseUrl } = await startServer(() => createMCPServer(wiki, config)));
    clients = [];
  });

  afterEach(async () => {
    for (const client of clients) {
      await client.close().catch(() => undefined);
    }
    await stopServer(server);
  });

  it('answers requests from an older session after a newer session connects', async () => {
    const first = await connectClient(baseUrl);
    const second = await connectClient(baseUrl);
    clients.push(first.client, second.client);

    const firstTools = await first.client.listTools(undefined, { timeout: REQUEST_TIMEOUT_MS });
    const secondTools = await second.client.listTools(undefined, { timeout: REQUEST_TIMEOUT_MS });

    expect(firstTools.tools.length).toBeGreaterThan(0);
    expect(secondTools.tools.length).toBe(firstTools.tools.length);
    expect(await activeSessions(baseUrl)).toBe(2);
  });

  it('returns 404 for an unknown session ID', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders, 'Mcp-Session-Id': 'does-not-exist' },
      body: listToolsRequest,
    });

    expect(response.status).toBe(404);
  });

  it('does not keep a session for a request that is not an initialization', async () => {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: listToolsRequest,
    });

    expect(response.status).toBe(400);
    expect(await activeSessions(baseUrl)).toBe(0);
  });

  it('removes a session when the client terminates it', async () => {
    const { client, transport } = await connectClient(baseUrl);
    clients.push(client);
    expect(await activeSessions(baseUrl)).toBe(1);

    await transport.terminateSession();

    expect(await activeSessions(baseUrl)).toBe(0);
  });
});

describe('HTTP server idle sessions', () => {
  it('closes idle sessions, and the client gets a 404 for the expired session', async () => {
    const { server, baseUrl } = await startServer(() => createMCPServer(wiki, config), 50);
    const { client, transport } = await connectClient(baseUrl);
    try {
      expect(await activeSessions(baseUrl)).toBe(1);

      await sleep(200);

      expect(await activeSessions(baseUrl)).toBe(0);
      const response = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { ...mcpHeaders, 'Mcp-Session-Id': transport.sessionId as string },
        body: listToolsRequest,
      });
      expect(response.status).toBe(404);
    } finally {
      await client.close().catch(() => undefined);
      await stopServer(server);
    }
  });
});
/* eslint-enable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
