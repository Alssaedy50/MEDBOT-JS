/* global Request, Response, Headers */
/**
 * Serverless HTTP Entrypoint (`/api/index.js`) for single-college MEDBOT.
 *
 * Delegates Web Standard / Node HTTP requests directly to `src/worker.js`
 * with zero `node:sqlite` imports.
 */

import worker from '../src/worker.js';

function getHeader(req, name) {
  const lower = name.toLowerCase();
  if (!req || !req.headers) return '';
  if (typeof req.headers.get === 'function') {
    return String(req.headers.get(name) || req.headers.get(lower) || '');
  }
  const val = req.headers[lower] ?? req.headers[name];
  if (Array.isArray(val)) return val.join(', ');
  return typeof val === 'string' ? val : '';
}

function resolveFullUrl(req) {
  const rawUrl = String(req?.url || '/');
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  const proto = getHeader(req, 'x-forwarded-proto') || 'https';
  const host = getHeader(req, 'x-forwarded-host') || getHeader(req, 'host') || 'localhost';
  const pathWithQuery = rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`;
  return `${proto}://${host}${pathWithQuery}`;
}

function sendUniversalResponse(res, statusCode, headersObj, bodyText) {
  const webResponse = new Response(bodyText, {
    status: statusCode,
    headers: headersObj,
  });

  if (!res || (typeof res.end !== 'function' && typeof res.send !== 'function')) {
    return webResponse;
  }

  for (const [k, v] of Object.entries(headersObj || {})) {
    if (typeof res.setHeader === 'function') res.setHeader(k, v);
  }

  if (typeof res.status === 'function' && typeof res.send === 'function') {
    res.status(statusCode).send(bodyText);
    return webResponse;
  }

  res.statusCode = statusCode;
  if (typeof res.writeHead === 'function' && !res.headersSent) {
    res.writeHead(statusCode, headersObj);
  }
  if (typeof res.end === 'function') res.end(bodyText);
  return webResponse;
}

export async function handler(req, res) {
  try {
    const method = String(req?.method || 'GET').toUpperCase();
    const fullUrl = resolveFullUrl(req);

    const headers = new Headers();
    if (req?.headers) {
      if (typeof req.headers.forEach === 'function') {
        req.headers.forEach((v, k) => headers.set(k, v));
      } else {
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) headers.set(k, v.join(', '));
          else if (typeof v === 'string') headers.set(k, v);
        }
      }
    }

    let rawBody;
    if (!['GET', 'HEAD'].includes(method)) {
      if (req?.body !== undefined && req?.body !== null && !(req instanceof Request)) {
        if (typeof req.body === 'string') rawBody = req.body;
        else if (Buffer.isBuffer(req.body)) rawBody = req.body.toString('utf8');
        else if (typeof req.body === 'object') rawBody = JSON.stringify(req.body);
      } else if (typeof req?.text === 'function') {
        rawBody = await req.text();
      } else if (req && typeof req[Symbol.asyncIterator] === 'function') {
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        }
        if (chunks.length > 0) rawBody = Buffer.concat(chunks).toString('utf8');
      }
    }

    const webReq = new Request(fullUrl, { method, headers, body: rawBody });
    const webRes = await worker.fetch(webReq, { ...process.env });

    const outHeaders = {};
    webRes.headers.forEach((val, key) => {
      outHeaders[key] = val;
    });
    const text = await webRes.text();
    return sendUniversalResponse(res, webRes.status, outHeaders, text);
  } catch (err) {
    return sendUniversalResponse(
      res,
      500,
      { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      JSON.stringify({ ok: false, error: err?.message || 'Serverless handler error' }),
    );
  }
}

handler.fetch = handler;

export default handler;
export {
  handler as fetch,
  handler as GET,
  handler as POST,
  handler as PUT,
  handler as DELETE,
  handler as OPTIONS,
};
