/**
 * Client-side check of a webhook endpoint before it is sent to the API (#1634).
 *
 * The API (backend/src/lib/url-security.ts) is the authority: it also resolves
 * the host and refuses private, loopback and metadata addresses. This catches
 * the mistakes a user can see immediately: text that is not a URL, plain
 * `http://`, and credentials in the URL.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface WebhookUrlOptions {
  /**
   * Accept `http://` (and `https://`) loopback endpoints for local testing.
   * Defaults to true outside production builds.
   */
  allowLoopback?: boolean;
}

/** A user-facing reason `value` is not an acceptable endpoint, or null if it is. */
export function webhookUrlError(value: string, options: WebhookUrlOptions = {}): string | null {
  const allowLoopback = options.allowLoopback ?? process.env.NODE_ENV !== "production";
  const trimmed = value.trim();
  if (trimmed === "") return "Enter the endpoint URL.";
  if (trimmed !== value || /\s/.test(trimmed)) return "The URL must not contain spaces.";

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Enter a full URL, such as https://api.example.com/flowfi.";
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return "The URL must start with https://.";
  }
  if (!url.hostname) return "The URL must include a host name.";
  if (url.username || url.password) return "Remove the username or password from the URL.";

  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (url.protocol === "http:") {
    if (loopback && allowLoopback) return null;
    return loopback
      ? "Loopback endpoints are only accepted in local development. Use an https:// URL."
      : "Webhook endpoints must use HTTPS. Change http:// to https://.";
  }
  if (loopback && !allowLoopback) {
    return "Loopback endpoints are only accepted in local development.";
  }
  return null;
}
