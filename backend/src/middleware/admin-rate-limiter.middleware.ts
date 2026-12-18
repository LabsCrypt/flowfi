import { createRateLimiter, rateLimitHandler } from './rate-limiter.middleware.js';
import type { Request, Response, NextFunction } from 'express';

/**
 * Rate limiter for admin endpoints
 * Limits requests to 30 per minute per IP address
 */
export const adminRateLimiter = createRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  max: 30, // 30 requests per minute
  message: 'Too many admin requests, please try again later.',
  /**
   * KeyGenerator: Use IP address as the rate limit key
   * Uses req.ip which respects Express trust proxy settings
   */
  keyGenerator: (req: Request): string => {
    return req.ip ?? 'unknown';
  },
  handler: rateLimitHandler,
});
