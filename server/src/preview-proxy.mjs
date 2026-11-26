import crypto from 'node:crypto';
import http from 'node:http';

const DEFAULT_BLOCKED_PORTS = [4789, 4790];
const TOKEN_TTL_MS = 30 * 60 * 1000;
const PROXY_TIMEOUT_MS = 30_000;
const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

export function createPreviewProxy({ getBlockedPorts } = {}) {
  const secret = crypto.randomBytes(32);

  function getBlockedPortSet() {
    const dynamic = typeof getBlockedPorts === 'function' ? getBlockedPorts() : null;
    const list = Array.isArray(dynamic) && dynamic.length > 0 ? dynamic : DEFAULT_BLOCKED_PORTS;
    return new Set(list.map((p) => Number(p)).filter(Number.isInteger));
  }

  function validatePort(rawPort) {
    const str = String(rawPort ?? '').trim();
    if (!/^\d+$/.test(str)) {
      throw createHttpError(400, 'Port must be an integer between 1024 and 65535');
    }
    const port = Number.parseInt(str, 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw createHttpError(400, 'Port must be between 1024 and 65535');
    }
    if (getBlockedPortSet().has(port)) {
      throw createHttpError(403, `Port ${port} is blocked from preview proxying`);
    }
    return port;
  }

  function signPayload(payload) {
    return crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  }

  function createSession(rawPort) {
    const port = validatePort(rawPort);
    const expiresAt = Date.now() + TOKEN_TTL_MS;
    const payload = `${port}.${expiresAt}`;
    const sig = signPayload(payload);
    const token = `${payload}.${sig}`;
    return {
      port,
      token,
      path: `/preview/${port}/?agp_preview=${encodeURIComponent(token)}`,
      expiresAt,
    };
  }

  function verifyToken(token, rawPort) {
    if (typeof token !== 'string' || !token) return false;
    let port;
    try {
      port = validatePort(rawPort);
    } catch {
      return false;
    }

    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [tokPortStr, tokExpStr, tokSig] = parts;
    if (!/^\d+$/.test(tokPortStr) || !/^\d+$/.test(tokExpStr) || !tokSig) {
      return false;
    }

    const tokPort = Number.parseInt(tokPortStr, 10);
    const tokExp = Number.parseInt(tokExpStr, 10);
    if (tokPort !== port || !Number.isFinite(tokExp) || tokExp <= Date.now()) {
      return false;
    }

    const expectedSig = signPayload(`${tokPortStr}.${tokExpStr}`);
    const sigBuf = Buffer.from(tokSig, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length) return false;
    return crypto.timingSafeEqual(sigBuf, expBuf);
  }

  function handlePreviewRequest(req, res) {
    let port;
    try {
      const paramPort = req.params?.port ?? req.originalUrl?.match(/^\/preview\/(\d+)/)?.[1];
      port = validatePort(paramPort);
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
      return;
    }

    const method = String(req.method || 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      res.status(405).json({ error: `Method ${method} not allowed` });
      return;
    }

    const parsedUrl = new URL(req.originalUrl || req.url || '/', 'http://127.0.0.1');
    const queryToken = parsedUrl.searchParams.get('agp_preview');
    const cookieName = `agp_preview_${port}`;
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[cookieName];

    let setPreviewCookieHeader = null;
    if (queryToken && verifyToken(queryToken, port)) {
      const maxAgeSec = Math.floor(TOKEN_TTL_MS / 1000);
      const isHttps = Boolean(
        req.secure ||
          String(req.headers['x-forwarded-proto'] || '')
            .split(',')[0]
            .trim()
            .toLowerCase() === 'https',
      );
      const sameSitePart = isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax';
      setPreviewCookieHeader = `${cookieName}=${encodeURIComponent(queryToken)}; Path=/preview/${port}; HttpOnly; ${sameSitePart}; Max-Age=${maxAgeSec}`;
    } else if (!cookieToken || !verifyToken(cookieToken, port)) {
      res.status(401).json({ error: 'Invalid or missing preview token' });
      return;
    }

    // Strip /preview/:port prefix and agp_preview query param before forwarding.
    const prefixRe = new RegExp(`^/preview/${port}(?=/|$)`);
    let cleanPath = parsedUrl.pathname.replace(prefixRe, '') || '/';
    if (!cleanPath.startsWith('/')) cleanPath = `/${cleanPath}`;
    parsedUrl.searchParams.delete('agp_preview');
    const forwardPath = `${cleanPath}${parsedUrl.search}`;

    const outgoingHeaders = {};
    for (const [key, value] of Object.entries(req.headers || {})) {
      const lower = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'host' || lower === 'content-length') {
        continue;
      }
      outgoingHeaders[key] = value;
    }
    outgoingHeaders.host = `127.0.0.1:${port}`;

    // Support both unparsed request streams and requests already parsed by express.json().
    let preBufferedBody = null;
    if (method !== 'GET' && method !== 'HEAD' && req.readableEnded && req.body !== undefined) {
      if (Buffer.isBuffer(req.body)) {
        preBufferedBody = req.body;
      } else if (typeof req.body === 'string') {
        preBufferedBody = Buffer.from(req.body, 'utf8');
      } else {
        preBufferedBody = Buffer.from(JSON.stringify(req.body), 'utf8');
        if (!outgoingHeaders['content-type']) {
          outgoingHeaders['content-type'] = 'application/json';
        }
      }
      outgoingHeaders['content-length'] = String(preBufferedBody.length);
    } else if (req.headers['content-length'] !== undefined) {
      outgoingHeaders['content-length'] = req.headers['content-length'];
    }

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: forwardPath,
        method,
        headers: outgoingHeaders,
        timeout: PROXY_TIMEOUT_MS,
      },
      (proxyRes) => {
        const resHeaders = {};
        for (const [key, value] of Object.entries(proxyRes.headers || {})) {
          if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
          resHeaders[key] = value;
        }

        if (setPreviewCookieHeader) {
          const existing = resHeaders['set-cookie'];
          if (Array.isArray(existing)) {
            resHeaders['set-cookie'] = [setPreviewCookieHeader, ...existing];
          } else if (typeof existing === 'string' && existing) {
            resHeaders['set-cookie'] = [setPreviewCookieHeader, existing];
          } else {
            resHeaders['set-cookie'] = [setPreviewCookieHeader];
          }
        }

        res.writeHead(proxyRes.statusCode || 502, resHeaders);
        proxyRes.pipe(res);
      },
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(Object.assign(new Error('Upstream preview timeout'), { code: 'ETIMEDOUT' }));
    });

    proxyReq.on('error', (err) => {
      if (res.headersSent) {
        res.destroy(err);
        return;
      }
      res.status(502).json({
        error: 'Preview target unreachable',
        code: err?.code || 'BAD_GATEWAY',
        port,
      });
    });

    if (preBufferedBody !== null) {
      proxyReq.end(preBufferedBody);
    } else if (method === 'GET' || method === 'HEAD' || req.readableEnded) {
      proxyReq.end();
    } else {
      req.pipe(proxyReq);
    }
  }

  return {
    createSession,
    verifyToken,
    handlePreviewRequest,
  };
}
