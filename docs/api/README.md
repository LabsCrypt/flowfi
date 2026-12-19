# API Collections

This directory contains hand-maintained Postman/Hoppscotch collections for exploring the FlowFi API.

**Source of truth:** [`backend/src/config/swagger.ts`](../../backend/src/config/swagger.ts) and the `@openapi` JSDoc annotations on each route. The generated spec is served live at `http://localhost:3001/api-docs` (UI) and `http://localhost:3001/api-docs.json` (raw OpenAPI JSON).

`flowfi.postman_collection.json` and `flowfi.hoppscotch_collection.json` are convenience collections for manual testing — they are not generated from the OpenAPI spec and can drift. When routes change:

1. Update the `@openapi` annotations on the affected route/controller first.
2. Re-check the endpoints in this directory's collections against `http://localhost:3001/api-docs.json` and update paths, methods, and bodies to match.
3. If a collection and the Swagger spec ever disagree, the Swagger spec wins.

## GraphQL API

FlowFi also exposes a read-only GraphQL endpoint at `/graphql`. It is intentionally **unversioned**: it is a convenience query surface over the same indexed data as the REST API, not part of the `/v1` contract, and its schema may change without a version bump. Integrators who need stability guarantees should use the versioned REST API (`/v1`).

- **Endpoint**: `POST /graphql` with `{ "query", "variables", "operationName" }`. `GET /graphql` serves a GraphiQL playground outside production and a short JSON notice in production.
- **Operations**: queries `stream(streamId)`, `streams(first, after, filter)` (cursor-paginated), and `accountOverview(address)`. There are **no mutations**. The `Subscription` type is a placeholder; real-time updates are delivered over the SSE gateway, not GraphQL.
- **Schema source**: `backend/src/graphql/schema.ts` (code-first nexus schema; resolvers in `backend/src/graphql/resolvers/`).
- **Auth model**: the endpoint is deliberately public: it requires no authentication and exposes only data that is already public on-chain/indexed (streams, events, token metadata, account positions). Nothing it serves is write-capable. Abuse is contained by the limits below rather than by auth.
- **Limits** (`backend/src/graphql/query-cost.ts`, enforced before execution):
  - `streams(first:)` defaults to 20 and is clamped to **100**; a negative `first` is an error. Page further with `after`.
  - `Stream.events` returns each stream's **100** most recent events, newest first. Use the REST events endpoint for full history.
  - `accountOverview` reads at most **500** streams per direction (`MAX_USER_STREAMS`, as the REST summary does) and sets `truncated: true` when it hits that cap.
  - Every operation is checked for depth (at most **8**) and estimated cost (at most **20,000**). Each field costs 1; `streams` multiplies its selection by the page size, `events` by 100, and other lists by 10, with fragments expanded and aliases counted. A query over a limit is not run and returns `errors[0].extensions.code` set to `QUERY_TOO_DEEP` or `QUERY_TOO_COMPLEX`, with `limit` and `actual`.
  - Introspection is disabled in production unless `GRAPHQL_INTROSPECTION=true`; introspection fields are not counted towards depth or cost.
  - The app's global rate limiter and the 100kb JSON body limit also apply. There is no GraphQL-specific rate limit.
- **OpenAPI/Postman coverage**: the OpenAPI spec (`/api-docs`) and the Postman/Hoppscotch collections cover REST only; GraphQL is not described there. Use the schema file above or GraphiQL (non-production) to explore it.
