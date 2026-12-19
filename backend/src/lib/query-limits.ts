/**
 * Upper bounds on how much data one API request can pull from the database.
 * Shared by the REST controllers and the GraphQL resolvers so both surfaces
 * enforce the same caps.
 */

/**
 * Hard cap on the number of streams fetched per user, per direction (sent and
 * received), for account summaries. Users past it receive a truncated summary
 * (counts and totals reflect only their most recent streams) plus a
 * `truncated` flag so clients can offer a pagination or export fallback.
 */
export const MAX_USER_STREAMS = 500;
