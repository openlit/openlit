/**
 * Schema validation guard for structured LLM outputs.
 *
 * Validates that model output is valid JSON and/or conforms to a JSON schema.
 *
 * Must stay in sync with: sdk/python/src/openlit/guard/schema.py
 */

import { Guard, GuardPhase, GuardResult, makeGuardResult, GuardOptions } from './base';

const TYPE_CHECKERS: Record<string, (v: unknown) => boolean> = {
  object: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number',
  integer: (v) => typeof v === 'number' && Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
};

/**
 * Minimal recursive JSON schema validator (type, required, properties, items).
 *
 * `type` may be a single name or a list of names, such as
 * `["string", "null"]` for a nullable field.
 */
function validateJsonSchema(
  data: unknown,
  schema: Record<string, unknown>,
  path = '',
): string | null {
  const schemaType = schema.type;
  const types: unknown[] = Array.isArray(schemaType) ? schemaType : [schemaType];
  if (schemaType) {
    // Unknown or non-string names are ignored. When none are known, the type
    // is not checked, as for a single unknown type.
    const known = types.filter(
      (name): name is string =>
        typeof name === 'string' && Object.prototype.hasOwnProperty.call(TYPE_CHECKERS, name),
    );
    if (known.length > 0 && !known.some((name) => TYPE_CHECKERS[name](data))) {
      const actual = data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data;
      return `Expected ${known.join(' or ')} at ${path || 'root'}, got ${actual}`;
    }
  }

  if ((!schemaType || types.includes('object')) && TYPE_CHECKERS.object(data)) {
    const dataObj = data as Record<string, unknown>;
    // Only the object's own keys are fields. `in` would also see inherited
    // names such as `constructor` or `toString`.
    const hasField = (name: string) => Object.prototype.hasOwnProperty.call(dataObj, name);
    const required = (schema.required as string[]) || [];
    for (const fieldName of required) {
      if (!hasField(fieldName)) {
        return `Missing required field '${fieldName}' at ${path || 'root'}`;
      }
    }

    const properties = (schema.properties as Record<string, Record<string, unknown>>) || {};
    for (const [propName, propSchema] of Object.entries(properties)) {
      if (hasField(propName)) {
        const err = validateJsonSchema(dataObj[propName], propSchema, `${path}.${propName}`);
        if (err) return err;
      }
    }
  }

  if (Array.isArray(data) && (types.includes('array') || 'items' in schema)) {
    const itemsSchema = schema.items;
    if (Array.isArray(itemsSchema)) {
      const additionalItems = schema.additionalItems;
      for (let i = 0; i < data.length; i++) {
        let itemSchema: unknown;
        if (i < itemsSchema.length) {
          itemSchema = itemsSchema[i];
          if (itemSchema === false) {
            return `Value not allowed at ${path}[${i}]`;
          }
        } else if (additionalItems === false) {
          return `Additional item not allowed at ${path}[${i}]`;
        } else if (
          typeof additionalItems === 'object' &&
          additionalItems !== null &&
          !Array.isArray(additionalItems)
        ) {
          itemSchema = additionalItems;
        } else {
          continue;
        }
        if (typeof itemSchema !== 'object' || itemSchema === null || Array.isArray(itemSchema)) {
          continue;
        }
        const err = validateJsonSchema(
          data[i],
          itemSchema as Record<string, unknown>,
          `${path}[${i}]`,
        );
        if (err) return err;
      }
    } else if (itemsSchema === false) {
      if (data.length > 0) return `Value not allowed at ${path}[0]`;
    } else if (itemsSchema && typeof itemsSchema === 'object' && !Array.isArray(itemsSchema)) {
      const itemSchema = itemsSchema as Record<string, unknown>;
      for (let i = 0; i < data.length; i++) {
        const err = validateJsonSchema(data[i], itemSchema, `${path}[${i}]`);
        if (err) return err;
      }
    }
  }

  return null;
}

export interface SchemaOptions extends GuardOptions {
  jsonMode?: boolean;
  schema?: Record<string, unknown>;
}

export class Schema extends Guard {
  readonly name = 'schema';
  readonly phases = [GuardPhase.POSTFLIGHT];

  private readonly _jsonMode: boolean;
  private readonly _schema: Record<string, unknown> | null;

  constructor(opts: SchemaOptions = {}) {
    super({ action: opts.action ?? 'deny', maxScanLength: opts.maxScanLength });
    this._jsonMode = opts.jsonMode ?? false;
    this._schema = opts.schema ?? null;
  }

  evaluate(text: string): GuardResult {
    const stripped = text.trim();

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripped);
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return makeGuardResult({
        action: this._action,
        score: 1.0,
        guardName: this.name,
        classification: 'invalid_json',
        explanation: `Output is not valid JSON: ${message}`,
      });
    }

    if (this._schema) {
      const err = validateJsonSchema(parsed, this._schema);
      if (err) {
        return makeGuardResult({
          action: this._action,
          score: 0.9,
          guardName: this.name,
          classification: 'schema_mismatch',
          explanation: err,
        });
      }
    }

    return makeGuardResult({ guardName: this.name });
  }
}
