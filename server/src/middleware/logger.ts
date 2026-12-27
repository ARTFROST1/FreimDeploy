import type { MiddlewareHandler } from 'hono';

export const loggerMiddleware: MiddlewareHandler = async (c, next) => {
  const start = performance.now();
  await next();
  const duration = (performance.now() - start).toFixed(1);
  // A percent-decoded CR/LF in the request target must not be able to create a
  // forged second log record. Keep one physical line per request.
  const method = c.req.method.replace(/[\r\n]/g, '');
  const path = c.req.path.replace(/[\r\n]/g, (char) => (char === '\r' ? '\\r' : '\\n'));
  console.log(`${method} ${path} ${c.res.status} ${duration}ms`);
};
