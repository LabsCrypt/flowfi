import express from "express";
// Import the CommonJS build explicitly so it shares the single `graphql`
// instance that `nexus` loads internally. Importing the ESM entry here creates
// a second module realm and GraphQL rejects schemas built by the other one.
import {
  execute as executeGraphQL,
  GraphQLError,
  NoSchemaIntrospectionCustomRule,
  parse,
  specifiedRules,
  validate,
  type DocumentNode,
} from "graphql/index.js";
import { prisma } from "../lib/prisma.js";
import { createContext } from "./context.js";
import logger from "../logger.js";
import { schema } from "./schema.js";
import { checkQueryLimits, measureOperation, selectOperation } from "./query-cost.js";

/**
 * Auth posture (#1852): POST /graphql is deliberately public and read-only. It
 * exposes the same on-chain stream data as the public REST read endpoints, has
 * no mutations, and runs under the app's global rate limiter. What keeps an
 * anonymous query from pulling the database into memory is the set of bounds
 * below and in the resolvers: `streams(first:)` is clamped, `Stream.events`
 * and `accountOverview` are capped, and every operation is checked for depth
 * and estimated cost before it runs (see query-cost.ts).
 *
 * Introspection is off in production unless GRAPHQL_INTROSPECTION=true.
 */
function introspectionEnabled(): boolean {
  return process.env.NODE_ENV !== "production" || process.env.GRAPHQL_INTROSPECTION === "true";
}

function errorResponse(response: express.Response, errors: readonly GraphQLError[]): void {
  response.status(200).json({ errors: errors.map((error) => error.toJSON()) });
}

export const graphqlRoutes = express.Router();

const PLAYGROUND_HTML = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>FlowFi GraphQL</title>
    <style>
      body { font-family: system-ui, sans-serif; margin: 2rem; }
      textarea { width: 100%; height: 12rem; font-family: monospace; }
      pre { background: #f5f5f5; padding: 1rem; overflow: auto; }
    </style>
  </head>
  <body>
    <h1>FlowFi GraphQL</h1>
    <textarea id="query">{ __schema { types { name } } }</textarea>
    <button id="run">Run</button>
    <pre id="result"></pre>
    <script>
      document.getElementById("run").addEventListener("click", async () => {
        const response = await fetch("/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: document.getElementById("query").value }),
        });
        document.getElementById("result").textContent = JSON.stringify(
          await response.json(),
          null,
          2,
        );
      });
    </script>
  </body>
</html>`;

async function execute(request: express.Request, response: express.Response): Promise<void> {
  const body = request.body ?? {};
  const variables =
    body.variables && typeof body.variables === "object" && !Array.isArray(body.variables)
      ? (body.variables as Record<string, unknown>)
      : null;
  const operationName = typeof body.operationName === "string" ? body.operationName : undefined;

  let document: DocumentNode;
  try {
    document = parse(typeof body.query === "string" ? body.query : "");
  } catch (error) {
    errorResponse(response, [
      error instanceof GraphQLError ? error : new GraphQLError("Could not parse the query."),
    ]);
    return;
  }

  const rules = introspectionEnabled()
    ? specifiedRules
    : [...specifiedRules, NoSchemaIntrospectionCustomRule];
  const validationErrors = validate(schema, document, rules);
  if (validationErrors.length > 0) {
    errorResponse(response, validationErrors);
    return;
  }

  // Ambiguous or unknown operation names are reported by execute() below.
  const operation = selectOperation(document, operationName);
  if (operation) {
    const violation = checkQueryLimits(measureOperation(schema, document, operation, variables));
    if (violation) {
      logger.warn("[GraphQL] query rejected", {
        code: violation.code,
        limit: violation.limit,
        actual: violation.actual,
      });
      errorResponse(response, [
        new GraphQLError(violation.message, {
          extensions: { code: violation.code, limit: violation.limit, actual: violation.actual },
        }),
      ]);
      return;
    }
  }

  try {
    const result = await executeGraphQL({
      schema,
      document,
      variableValues: variables,
      operationName,
      contextValue: createContext(prisma),
    });
    response.status(200).json(result);
  } catch (error) {
    // The stack stays in the log; the client gets a stable message. GraphQL
    // errors arrive here untyped, and echoing them leaked whatever the
    // resolver threw - including Prisma text (#1901).
    logger.error("[GraphQL] execution failed:", error);
    response.status(200).json({
      errors: [{ message: "GraphQL execution failed" }],
    });
  }
}

graphqlRoutes.post("/", execute);

graphqlRoutes.get("/", (request: express.Request, response: express.Response) => {
  if (process.env.NODE_ENV === "production") {
    response.status(200).json({
      data: { message: "FlowFi GraphQL endpoint. Send queries via POST /graphql." },
    });
    return;
  }
  // The global CSP forbids inline scripts; relax it for the local playground only.
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'",
  );
  response.type("html").send(PLAYGROUND_HTML);
});
