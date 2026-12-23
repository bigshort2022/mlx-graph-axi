import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function createCapability(): string { return randomBytes(32).toString("hex"); }

export function authorized(request: IncomingMessage, token: string): boolean {
  const actual = request.headers.authorization;
  if (typeof actual !== "string" || !/^Bearer [a-f0-9]{64}$/.test(actual)) return false;
  return timingSafeEqual(Buffer.from(actual.slice(7)), Buffer.from(token));
}

export function localRequest(request: IncomingMessage, authority: string): boolean {
  return request.headers.host === authority
    && (request.headers.origin === undefined || request.headers.origin === `http://${authority}`)
    && request.headers["sec-fetch-site"] !== "cross-site";
}

export const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
} as const;
