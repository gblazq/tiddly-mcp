/**
 * HTTP Server with Web Standard Streamable HTTP Transport for MCP
 * Uses WebStandardStreamableHTTPServerTransport to avoid Hono dependency
 */

import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { MCPConfig } from './types';

/* eslint-disable @typescript-eslint/no-require-imports */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-call */

// Polyfill Web Standard APIs - TiddlyWiki's sandbox hides them
// Node.js 20+ has these built-in, but TiddlyWiki's eval sandbox blocks access
if (typeof Headers === 'undefined' || typeof Request === 'undefined' || typeof Response === 'undefined') {
  try {
    // Try using vm module to access the real global context
    const vm = require('vm');
    const script = new vm.Script('({ Headers: globalThis.Headers, Request: globalThis.Request, Response: globalThis.Response, ReadableStream: globalThis.ReadableStream })');
    const context = script.runInThisContext();

    if (context && context.Headers) {
      (globalThis as Record<string, unknown>).Headers = context.Headers;
      (globalThis as Record<string, unknown>).Request = context.Request;
      (globalThis as Record<string, unknown>).Response = context.Response;
      (globalThis as Record<string, unknown>).ReadableStream = context.ReadableStream;
      console.log('[MCP] Set Web Standard APIs from vm context');
    } else {
      console.log('[MCP] vm context did not have Web Standard APIs');
    }
  } catch (error) {
    console.log('[MCP] Could not polyfill Web Standard APIs:', error);
  }
}

// Dynamic imports for Node.js modules at runtime
const http = require('http');
const url = require('url');
const nodeCrypto = require('node:crypto');
const { WebStandardStreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js');

// Polyfill crypto global if needed
if (typeof crypto === 'undefined') {
  (globalThis as Record<string, unknown>).crypto = nodeCrypto.webcrypto || nodeCrypto;
}

// Polyfill TextEncoder/TextDecoder if needed
if (typeof TextEncoder === 'undefined') {
  const util = require('node:util');
  (globalThis as Record<string, unknown>).TextEncoder = util.TextEncoder;
  (globalThis as Record<string, unknown>).TextDecoder = util.TextDecoder;
}

/* eslint-enable @typescript-eslint/no-require-imports */
/* eslint-enable @typescript-eslint/no-unsafe-assignment */
/* eslint-enable @typescript-eslint/no-unsafe-member-access */
/* eslint-enable @typescript-eslint/no-unsafe-call */

/**
 * Transport interface for MCP server
 */
interface MCPTransport {
  handleRequest(request: Request): Promise<Response>;
  close(): void;
}

/**
 * Convert Node.js IncomingMessage to Web Standard Request
 */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unnecessary-condition */
function nodeRequestToWebRequest(request: http.IncomingMessage, body?: string): Request {
  const HeadersClass = (globalThis as Record<string, unknown>).Headers as typeof Headers || Headers;
  const RequestClass = (globalThis as Record<string, unknown>).Request as typeof Request || Request;

  const protocol = 'http:'; // TiddlyWiki runs over HTTP
  const host = request.headers.host ?? 'localhost';
  const urlString = `${protocol}//${host}${request.url ?? ''}`;

  const headers = new HeadersClass();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value) {
      if (Array.isArray(value)) {
        for (const v of value) {
          headers.append(key, v);
        }
      } else {
        headers.set(key, value);
      }
    }
  }

  const init: RequestInit = {
    method: request.method,
    headers,
  };

  if (body && request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = body;
  }

  return new RequestClass(urlString, init);
}
/* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unnecessary-condition */

/**
 * Convert Web Standard Response to Node.js response
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unnecessary-condition */
async function webResponseToNodeResponse(webResponse: Response, nodeResponse: http.ServerResponse): Promise<void> {
  // Set status
  nodeResponse.statusCode = webResponse.status;

  // Set headers
  webResponse.headers.forEach((value, key) => {
    nodeResponse.setHeader(key, value);
  });

  // Write body
  if (webResponse.body) {
    const reader = webResponse.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        nodeResponse.write(value);
      }
    } finally {
      reader.releaseLock();
    }
  }

  nodeResponse.end();
}
/* eslint-enable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unnecessary-condition */

/**
 * Default time after which a session with no requests is closed.
 * Clients that come back with an expired session ID get a 404 and reinitialize.
 */
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Options for createHTTPServer
 */
export interface HTTPServerOptions {
  /** Close sessions that have received no requests for this long. 0 disables idle cleanup. */
  sessionIdleTimeoutMs?: number;
}

/**
 * State kept for each MCP session
 */
interface Session {
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  server: Server;
  transport: MCPTransport;
  lastActivity: number;
}

/**
 * Create and start HTTP server with Web Standard Streamable HTTP transport.
 *
 * Every session gets its own MCP Server instance from createSessionServer.
 * A Server can only be connected to one transport at a time: connecting a
 * shared Server to each new session's transport makes it send responses for
 * older sessions through the newest transport, so those requests never get a
 * response.
 */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/await-thenable, @typescript-eslint/restrict-plus-operands, unicorn/prevent-abbreviations, @typescript-eslint/no-deprecated */
export function createHTTPServer(
  createSessionServer: () => Server,
  config: MCPConfig,
  options: HTTPServerOptions = {},
): http.Server {
  const sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;

  // Map of session ID to its server and transport
  const sessions = new Map<string, Session>();

  /**
   * Close a session and its MCP server. Safe to call more than once.
   */
  async function closeSession(sessionId: string, reason: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (!session) {
      return;
    }
    // Remove first so the server's onclose callback doesn't re-enter
    sessions.delete(sessionId);
    console.log(`[MCP] Closing session ${sessionId} (${reason})`);
    try {
      await session.server.close();
    } catch (error) {
      console.error(`[MCP] Error closing session ${sessionId}:`, error);
    }
  }

  /**
   * Create a new session server and transport for an initialization request
   */
  async function createSession(): Promise<Session> {
    const sessionServer = createSessionServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => nodeCrypto.randomUUID(),
      // Called when the client ends the session with an HTTP DELETE
      onsessionclosed: (sessionId: string) => closeSession(sessionId, 'closed by client'),
    });
    await sessionServer.connect(transport);
    // Called whenever the transport closes, for whatever reason
    sessionServer.onclose = () => {
      if (transport.sessionId) {
        sessions.delete(transport.sessionId);
      }
    };
    return { server: sessionServer, transport, lastActivity: Date.now() };
  }

  const server = http.createServer(async (request, res) => {
    console.log(`[MCP] ${request.method} ${request.url}`);

    const parsedUrl = url.parse(request.url || '/', true);
    const pathname = parsedUrl.pathname || '/';

    // Set CORS headers
    const origin = request.headers.origin || '*';
    const allowedOrigins = config.corsOrigins.length > 0 ? config.corsOrigins : ['*'];
    const isAllowed = allowedOrigins.includes('*') || allowedOrigins.includes(origin);

    if (isAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, MCP-Session-ID');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Expose-Headers', 'MCP-Session-ID');
    }

    // Handle OPTIONS preflight
    if (request.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    // Handle MCP endpoint
    if (pathname === '/mcp') {
      try {
        // Extract session ID from header
        const sessionId = request.headers['mcp-session-id'] as string | undefined;

        // Read request body if POST
        let body = '';
        if (request.method === 'POST') {
          request.on('data', (chunk) => {
            body += chunk.toString();
          });

          await new Promise<void>((resolve) => {
            request.on('end', () => {
              resolve();
            });
          });
        }

        // Convert to Web Standard Request
        const webRequest = await nodeRequestToWebRequest(request, body || undefined);

        if (sessionId) {
          const session = sessions.get(sessionId);
          if (!session) {
            // Unknown or expired session. Per the MCP spec, 404 tells the
            // client to start a new session with an initialize request.
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32_001, message: 'Session not found' },
              id: null,
            }));
            return;
          }
          session.lastActivity = Date.now();
          const webResponse = await session.transport.handleRequest(webRequest);
          await webResponseToNodeResponse(webResponse, res);
          return;
        }

        // No session ID - this should be a new initialization request
        const session = await createSession();
        const webResponse = await session.transport.handleRequest(webRequest);

        // The transport returns the session ID it generated in the response headers
        const newSessionId = webResponse.headers.get('mcp-session-id');
        if (newSessionId) {
          sessions.set(newSessionId, session);
          console.log(`[MCP] Created new session: ${newSessionId}`);
          await webResponseToNodeResponse(webResponse, res);
        } else {
          // Not a valid initialization request: send the error and discard the session
          await webResponseToNodeResponse(webResponse, res);
          await session.server.close();
        }
      } catch (error) {
        console.error('[MCP] Error handling request:', error);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(error) }));
        }
      }
      return;
    }

    // Health check endpoint
    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'tiddlywiki-mcp',
        activeSessions: sessions.size,
      }));
      return;
    }

    if (pathname.startsWith('/.well-known/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
      return;
    }

    // 404 for all other paths
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found. Available endpoints: /mcp, /health');
  });

  // Periodically close sessions that have been idle for too long
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  if (sessionIdleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      const now = Date.now();
      sessions.forEach((session, sessionId) => {
        if (now - session.lastActivity > sessionIdleTimeoutMs) {
          void closeSession(sessionId, 'idle');
        }
      });
    }, Math.min(sessionIdleTimeoutMs, 60_000));
    // Don't keep the process alive just for this timer
    idleTimer.unref();
  }

  server.listen(config.port, () => {
    console.log(`[MCP] TiddlyWiki MCP Server started on port ${config.port}`);
    console.log(`[MCP] Streamable HTTP endpoint: http://localhost:${config.port}/mcp`);
    console.log(`[MCP] Health check: http://localhost:${config.port}/health`);
  });

  server.on('error', (error) => {
    console.error('[MCP] HTTP Server error:', error);
  });

  // Clean up all sessions on server close
  server.on('close', () => {
    console.log('[MCP] Server closing, cleaning up all sessions');
    if (idleTimer) {
      clearInterval(idleTimer);
    }
    for (const sessionId of [...sessions.keys()]) {
      void closeSession(sessionId, 'server closing');
    }
  });

  return server;
}
/* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/await-thenable, @typescript-eslint/restrict-plus-operands, unicorn/prevent-abbreviations, @typescript-eslint/no-deprecated */
