/** Records database calls, following the OpenTelemetry database conventions. */
import type { Attributes } from '@opentelemetry/api';
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_NAME,
  ATTR_DB_SYSTEM_NAME,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
  METRIC_DB_CLIENT_OPERATION_DURATION,
} from '@opentelemetry/semantic-conventions';
import { server } from './chat';
import type { Call, Patch } from './integration';
import { defined, type Operation } from './operation';
import { ATTR_DB_RESPONSE_RETURNED_ROWS } from './semconv';

const DURATION = {
  name: METRIC_DB_CLIENT_OPERATION_DURATION,
  description: 'Duration of database client operations.',
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  attributes: [
    ATTR_DB_SYSTEM_NAME,
    ATTR_DB_OPERATION_NAME,
    ATTR_DB_COLLECTION_NAME,
    ATTR_DB_NAMESPACE,
    ATTR_SERVER_ADDRESS,
    ATTR_SERVER_PORT,
  ],
};

export interface Query {
  /** The method, and its name in the Python client when that differs. */
  method: string | string[];
  operation?: string;
  /** What is specific to a call, by the names in the conventions. */
  describe?: (call: Call) => Attributes;
  /** Count what a query found. */
  rows?: (response: any) => number | undefined;
}

/** Name things as the databases and their Python clients do, so that both SDKs agree. */
const snakeCase = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** Patches for the methods of a database client. */
export function databasePatches(
  system: string,
  on: Patch['on'],
  describe: (call: Call) => Attributes,
  queries: Query[]
): Patch<Operation>[] {
  return queries.flatMap((query) =>
    [query.method].flat().map((method) => ({
      on,
      method,
      start(call: Call) {
        const operation = query.operation ?? snakeCase(method);
        const attributes: Attributes = defined({
          [ATTR_DB_SYSTEM_NAME]: system,
          [ATTR_DB_OPERATION_NAME]: operation,
          ...describe(call),
          ...query.describe?.(call),
        });
        const target = attributes[ATTR_DB_COLLECTION_NAME] ?? attributes[ATTR_DB_NAMESPACE];
        const name = target ? `${operation} ${String(target)}` : operation;
        return call.operation({ name, attributes, duration: DURATION });
      },
      finish(invocation: Operation, response: unknown) {
        invocation.setAttribute(ATTR_DB_RESPONSE_RETURNED_ROWS, query.rows?.(response));
      },
    }))
  );
}

/** The server attributes for a base URL. */
export function serverAttributes(url: unknown): Attributes {
  const { serverAddress, serverPort } = server(url);
  return defined({ [ATTR_SERVER_ADDRESS]: serverAddress, [ATTR_SERVER_PORT]: serverPort });
}

/** A batch's size. The conventions leave single items out. */
export function batchSize(items: unknown): number | undefined {
  return Array.isArray(items) && items.length > 1 ? items.length : undefined;
}

export function count(items: unknown): number | undefined {
  return Array.isArray(items) ? items.length : undefined;
}

/** The named arguments, when the app asked for query parameters. */
export function queryParameters({ params, config }: Call, names: string[]): Attributes {
  if (!config.captureDbParameters) return {};
  return Object.fromEntries(
    names
      .filter((name) => params?.[name] != null)
      .map((name) => {
        const value = params[name];
        return [
          `db.query.parameter.${snakeCase(name)}`,
          typeof value === 'object' ? JSON.stringify(value) : String(value),
        ];
      })
  );
}
