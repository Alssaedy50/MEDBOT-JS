/* global Request, Headers */
/**
 * Container healthcheck & HTTP webhook server for single-college MEDBOT.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import worker from './worker.js';
import { getD1SchemaSql } from './db/d1/migrations.js';

export const DEFAULT_PORT = 3000;
export const HEALTH_TEXT = 'MEDBOT is active and running';
/** Health check path a host should be pointed at (see `render.yaml`). */
export const HEALTH_PATH = '/health';

/** Resolve the listen port: `PORT` when valid, else the container default. */
export function resolvePort(...args) {
  const value = args.length > 0 ? args[0] : process.env.PORT;
  const parsed = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : DEFAULT_PORT;
}

/**
 * The lightweight health payload. Never contains a secret, a token, a database
 * path or an environment value: only liveness and process uptime.
 */
export function healthPayload() {
  return { status: 'ok', uptime_seconds: Math.floor(process.uptime()) };
}

let sharedD1 = null;

function createNodeSqliteD1() {
  const sqliteMod = process.getBuiltinModule?.('node:sqlite');
  if (!sqliteMod?.DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync unavailable');
  }
  const dbPath = String(process.env.MEDBOT_CONTROL_DB_PATH || '').trim() || ':memory:';
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const sqlite = new sqliteMod.DatabaseSync(dbPath);
  sqlite.exec(getD1SchemaSql());

  function createPrepared(sql, boundParams = []) {
    return {
      bind(...params) {
        return createPrepared(sql, params.map((p) => (p === undefined ? null : p)));
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...boundParams);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        return { results: stmt.all(...boundParams) };
      },
      async first(colName) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundParams) ?? null;
        if (!row) return null;
        return colName ? (row[colName] ?? null) : row;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...boundParams);
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  return {
    prepare(sql) {
      return createPrepared(sql);
    },
    async batch(statements) {
      const out = [];
      for (const stmt of statements) {
        out.push(await stmt.run());
      }
      return out;
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  };
}

function getLocalD1() {
  if (!sharedD1) {
    sharedD1 = createNodeSqliteD1();
  }
  return sharedD1;
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(payload));
}

async function toWebRequest(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const rawBody = Buffer.concat(chunks);
  const host = request.headers?.host || 'localhost:3000';
  const fullUrl = `http://${host}${request.url || '/'}`;

  const headers = new Headers();
  for (const [k, v] of Object.entries(request.headers || {})) {
    if (Array.isArray(v)) {
      headers.set(k, v.join(', '));
    } else if (typeof v === 'string') {
      headers.set(k, v);
    }
  }

  return new Request(fullUrl, {
    method: request.method || 'GET',
    headers,
    body: ['GET', 'HEAD'].includes(String(request.method || 'GET').toUpperCase())
      ? undefined
      : rawBody,
  });
}

async function sendWebResponse(response, webRes) {
  const resHeaders = {};
  webRes.headers.forEach((value, key) => {
    resHeaders[key] = value;
  });
  const text = await webRes.text();
  response.writeHead(webRes.status, resHeaders);
  response.end(text);
}

/**
 * Start the single-college healthcheck and optional webhook gateway HTTP server.
 */
export function startHealthServer({
  port = resolvePort(),
  host = '0.0.0.0',
  onListening = null,
} = {}) {
  const server = http.createServer((request, response) => {
    const pathname = String(request.url ?? '/').split('?')[0];

    if (pathname === HEALTH_PATH) {
      const body = JSON.stringify(healthPayload());
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(body);
      return;
    }

    if (pathname === '/telegram/webhook' || pathname === '/telegram/status') {
      (async () => {
        const db = getLocalD1();
        const webReq = await toWebRequest(request);
        const env = { ...process.env, DB: db };
        const webRes = await worker.fetch(webReq, env);
        await sendWebResponse(response, webRes);
      })().catch((err) => {
        sendJson(response, 500, { ok: false, error: err?.message || 'Worker gateway error' });
      });
      return;
    }

    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(HEALTH_TEXT);
  });

  server.on('error', (error) => {
    console.error('Healthcheck server error:', error.message ?? error);
  });

  server.listen(port, host, () => {
    const bound = server.address()?.port ?? port;
    console.log(`MEDBOT healthcheck listening on http://${host}:${bound}`);
    if (typeof onListening === 'function') onListening(bound);
  });

  return server;
}
