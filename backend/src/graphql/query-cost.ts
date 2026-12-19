// Static depth and cost limits for GraphQL operations (#1852).
//
// POST /graphql is public, so a query's size is checked before it runs: its
// nesting depth, and an estimate of how many objects it can resolve. Both are
// computed from the parsed document and the variables, without touching the
// database.
//
// Cost model: every selected field costs 1. A field that returns many objects
// multiplies the cost of its selection by how many it can return:
//   - `Query.streams` by its page size (`first`, clamped as the resolver does);
//   - `StreamConnection.edges` by 1, as `streams` has already counted the page;
//   - `Stream.events` by MAX_EVENTS_PER_STREAM;
//   - any other list by DEFAULT_LIST_SIZE.
// Fragments are expanded, so a fragment spread costs what it selects.
//
// Introspection (`__schema`, `__type`) reads the fixed schema, not data, and a
// standard tooling introspection query is ~15 levels deep, so those subtrees
// count as one field each. Introspection is disabled in production unless
// GRAPHQL_INTROSPECTION=true (see routes.ts), which is what bounds it there.

import {
  getNamedType,
  getNullableType,
  isListType,
  isObjectType,
  isInterfaceType,
  Kind,
  valueFromASTUntyped,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql/index.js";
import { MAX_EVENTS_PER_STREAM } from "./dataloaders/index.js";
import { DEFAULT_STREAMS_PAGE_SIZE, MAX_STREAMS_PAGE_SIZE } from "./resolvers/stream.resolver.js";

/** Deepest field nesting allowed in one operation. */
export const MAX_QUERY_DEPTH = 8;
/**
 * Largest estimated cost allowed for one operation. A full page of 100 streams
 * with one event field fits (~10k); the same page with every event field, or
 * two such pages aliased in one query, does not.
 */
export const MAX_QUERY_COST = 20_000;
/** Assumed size of a list field with no known bound. */
export const DEFAULT_LIST_SIZE = 10;

export interface QueryCost {
  depth: number;
  cost: number;
}

export type QueryLimitViolation =
  | { code: "QUERY_TOO_DEEP"; limit: number; actual: number; message: string }
  | { code: "QUERY_TOO_COMPLEX"; limit: number; actual: number; message: string };

type Variables = Record<string, unknown> | null | undefined;

function argumentValue(field: FieldNode, name: string, variables: Variables): unknown {
  const arg = field.arguments?.find((candidate) => candidate.name.value === name);
  if (!arg) return undefined;
  return valueFromASTUntyped(arg.value, variables ?? undefined);
}

/** The page size `streams(first:)` will use, mirroring `resolvePageSize`. */
function streamsPageSize(first: unknown): number {
  if (first === undefined || first === null) return DEFAULT_STREAMS_PAGE_SIZE;
  if (typeof first !== "number" || !Number.isInteger(first) || first < 0) {
    // The resolver rejects it; count the worst case rather than guess.
    return MAX_STREAMS_PAGE_SIZE;
  }
  return Math.min(first, MAX_STREAMS_PAGE_SIZE);
}

/**
 * The operation `operationName` selects, as GraphQL execution would pick it:
 * the named one, or the only one. Returns undefined when that is ambiguous;
 * execution reports that error itself.
 */
export function selectOperation(
  document: DocumentNode,
  operationName?: string | null,
): OperationDefinitionNode | undefined {
  const operations = document.definitions.filter(
    (definition): definition is OperationDefinitionNode =>
      definition.kind === Kind.OPERATION_DEFINITION,
  );
  if (operationName) return operations.find((op) => op.name?.value === operationName);
  return operations.length === 1 ? operations[0] : undefined;
}

/** Depth and estimated cost of one operation of `document`. */
export function measureOperation(
  schema: GraphQLSchema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
  variables?: Variables,
): QueryCost {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition);
  }

  const rootType =
    operation.operation === "query"
      ? schema.getQueryType()
      : operation.operation === "mutation"
        ? schema.getMutationType()
        : schema.getSubscriptionType();
  if (!rootType) return { depth: 0, cost: 0 };

  // `active` holds the fragments being expanded on the current path, so a
  // fragment cycle (rejected by validation anyway) cannot recurse forever.
  const walk = (
    selectionSet: SelectionSetNode,
    parentType: GraphQLCompositeType,
    depth: number,
    active: Set<string>,
  ): QueryCost => {
    let maxDepth = depth;
    let cost = 0;
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if (name === "__typename") continue;
        cost += 1;
        maxDepth = Math.max(maxDepth, depth + 1);
        if (!selection.selectionSet || name === "__schema" || name === "__type") continue;

        const fieldDef =
          isObjectType(parentType) || isInterfaceType(parentType)
            ? parentType.getFields()[name]
            : undefined;
        // Unknown fields are left to validation, which runs first.
        if (!fieldDef) continue;
        const childType = getNamedType(fieldDef.type) as GraphQLCompositeType;

        const key = `${parentType.name}.${name}`;
        let multiplier = 1;
        if (key === "Query.streams") {
          multiplier = streamsPageSize(argumentValue(selection, "first", variables));
        } else if (key === "Stream.events") {
          multiplier = MAX_EVENTS_PER_STREAM;
        } else if (key === "StreamConnection.edges") {
          multiplier = 1;
        } else if (isListType(getNullableType(fieldDef.type))) {
          multiplier = DEFAULT_LIST_SIZE;
        }

        const child = walk(selection.selectionSet, childType, depth + 1, active);
        cost += multiplier * child.cost;
        maxDepth = Math.max(maxDepth, child.depth);
      } else {
        let fragmentSet: SelectionSetNode;
        let typeName: string | undefined;
        let fragmentName: string | undefined;
        if (selection.kind === Kind.INLINE_FRAGMENT) {
          fragmentSet = selection.selectionSet;
          typeName = selection.typeCondition?.name.value;
        } else {
          fragmentName = selection.name.value;
          const fragment = fragments.get(fragmentName);
          if (!fragment || active.has(fragmentName)) continue;
          fragmentSet = fragment.selectionSet;
          typeName = fragment.typeCondition.name.value;
        }
        const conditionType = typeName ? schema.getType(typeName) : parentType;
        const nextActive = fragmentName ? new Set(active).add(fragmentName) : active;
        const child = walk(
          fragmentSet,
          (conditionType ?? parentType) as GraphQLCompositeType,
          depth,
          nextActive,
        );
        cost += child.cost;
        maxDepth = Math.max(maxDepth, child.depth);
      }
    }
    return { depth: maxDepth, cost };
  };

  return walk(operation.selectionSet, rootType, 0, new Set());
}

/** The first limit `cost` breaks, or null when it is within both. */
export function checkQueryLimits(cost: QueryCost): QueryLimitViolation | null {
  if (cost.depth > MAX_QUERY_DEPTH) {
    return {
      code: "QUERY_TOO_DEEP",
      limit: MAX_QUERY_DEPTH,
      actual: cost.depth,
      message: `Query depth ${cost.depth} exceeds the maximum of ${MAX_QUERY_DEPTH}.`,
    };
  }
  if (cost.cost > MAX_QUERY_COST) {
    return {
      code: "QUERY_TOO_COMPLEX",
      limit: MAX_QUERY_COST,
      actual: cost.cost,
      message: `Query cost ${cost.cost} exceeds the maximum of ${MAX_QUERY_COST}. Request fewer fields or smaller pages (streams(first:) is at most ${MAX_STREAMS_PAGE_SIZE}).`,
    };
  }
  return null;
}
