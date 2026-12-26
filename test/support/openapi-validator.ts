import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  OpenAPIObject,
  ReferenceObject,
  ResponseObject,
  SchemaObject,
} from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';

export interface OpenApiValidationError {
  path: string;
  message: string;
}

export interface OpenApiResponseValidationInput {
  path: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  status: number;
  body: unknown;
}

export function loadExportedOpenApiDocument(): OpenAPIObject {
  const exportedPath = resolve(process.cwd(), 'openapi', 'openapi.json');
  return JSON.parse(readFileSync(exportedPath, 'utf8')) as OpenAPIObject;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReferenceObject(value: unknown): value is ReferenceObject {
  return isRecord(value) && typeof value.$ref === 'string';
}

function formatPropertyPath(basePath: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${basePath}.${key}` : `${basePath}["${key}"]`;
}

function resolveJsonPointer(document: OpenAPIObject, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    throw new Error(`Unsupported OpenAPI $ref "${ref}": only local "#/" references are supported`);
  }

  const segments = ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));

  let current: unknown = document;
  for (const segment of segments) {
    if (!isRecord(current) || !(segment in current)) {
      throw new Error(`Unresolved OpenAPI $ref "${ref}" at segment "${segment}"`);
    }
    current = current[segment];
  }

  return current;
}

function isValidUri(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol.length > 0;
  } catch {
    return false;
  }
}

function validateSchemaInternal(
  document: OpenAPIObject,
  schemaOrRef: SchemaObject | ReferenceObject,
  value: unknown,
  path: string,
  visitedRefs: ReadonlySet<string>,
): OpenApiValidationError[] {
  if (isReferenceObject(schemaOrRef)) {
    if (visitedRefs.has(schemaOrRef.$ref)) {
      return [{ path, message: `cyclic $ref detected: "${schemaOrRef.$ref}"` }];
    }
    const target = resolveJsonPointer(document, schemaOrRef.$ref);
    if (!isRecord(target)) {
      return [{ path, message: `resolved $ref "${schemaOrRef.$ref}" is not a schema object` }];
    }
    const nextVisited = new Set(visitedRefs);
    nextVisited.add(schemaOrRef.$ref);
    return validateSchemaInternal(
      document,
      target,
      value,
      path,
      nextVisited,
    );
  }

  const schema = schemaOrRef;

  if (value === null) {
    if (schema.nullable === true) {
      return [];
    }
    const hasCombinators =
      (schema.oneOf?.length ?? 0) > 0 ||
      (schema.anyOf?.length ?? 0) > 0 ||
      (schema.allOf?.length ?? 0) > 0;
    if (!hasCombinators) {
      return [{ path, message: 'value must not be null' }];
    }
  }

  const errors: OpenApiValidationError[] = [];

  if (schema.allOf && schema.allOf.length > 0) {
    for (const subSchema of schema.allOf) {
      errors.push(...validateSchemaInternal(document, subSchema, value, path, visitedRefs));
    }
  }

  if (schema.oneOf && schema.oneOf.length > 0) {
    const matchCount = schema.oneOf.filter(
      (subSchema) =>
        validateSchemaInternal(document, subSchema, value, path, visitedRefs).length === 0,
    ).length;
    if (matchCount !== 1) {
      errors.push({
        path,
        message: `value must match exactly one schema in oneOf (matched ${matchCount})`,
      });
    }
  }

  if (schema.anyOf && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some(
      (subSchema) =>
        validateSchemaInternal(document, subSchema, value, path, visitedRefs).length === 0,
    );
    if (!matched) {
      errors.push({ path, message: 'value does not match any schema in anyOf' });
    }
  }

  if (schema.enum && schema.enum.length > 0) {
    const allowed = schema.enum.some((candidate) => Object.is(candidate, value));
    if (!allowed) {
      errors.push({
        path,
        message: `value ${JSON.stringify(value)} is not in enum [${schema.enum.map((item) => JSON.stringify(item)).join(', ')}]`,
      });
    }
  }

  const effectiveType =
    schema.type ??
    (schema.properties !== undefined || schema.required !== undefined
      ? 'object'
      : schema.items !== undefined
        ? 'array'
        : undefined);

  if (effectiveType === 'string') {
    if (typeof value !== 'string') {
      errors.push({ path, message: `expected string, received ${typeof value}` });
      return errors;
    }
    const codePointLength = Array.from(value).length;
    if (schema.minLength !== undefined && codePointLength < schema.minLength) {
      errors.push({
        path,
        message: `string length ${codePointLength} is less than minLength ${schema.minLength}`,
      });
    }
    if (schema.maxLength !== undefined && codePointLength > schema.maxLength) {
      errors.push({
        path,
        message: `string length ${codePointLength} exceeds maxLength ${schema.maxLength}`,
      });
    }
    if (schema.format === 'uri' && !isValidUri(value)) {
      errors.push({ path, message: `string "${value}" is not a valid uri` });
    }
    return errors;
  }

  if (effectiveType === 'number' || effectiveType === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push({ path, message: `expected ${effectiveType}, received ${typeof value}` });
      return errors;
    }
    if (effectiveType === 'integer' && !Number.isInteger(value)) {
      errors.push({ path, message: `expected integer, received ${value}` });
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push({ path, message: `number ${value} is less than minimum ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push({ path, message: `number ${value} exceeds maximum ${schema.maximum}` });
    }
    return errors;
  }

  if (effectiveType === 'boolean') {
    if (typeof value !== 'boolean') {
      errors.push({ path, message: `expected boolean, received ${typeof value}` });
    }
    return errors;
  }

  if (effectiveType === 'array') {
    if (!Array.isArray(value)) {
      errors.push({ path, message: `expected array, received ${typeof value}` });
      return errors;
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push({
        path,
        message: `array length ${value.length} is less than minItems ${schema.minItems}`,
      });
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push({
        path,
        message: `array length ${value.length} exceeds maxItems ${schema.maxItems}`,
      });
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        errors.push(
          ...validateSchemaInternal(document, schema.items, value[i], `${path}[${i}]`, new Set()),
        );
      }
    }
    return errors;
  }

  if (effectiveType === 'object') {
    if (!isRecord(value)) {
      const received = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
      errors.push({ path, message: `expected object, received ${received}` });
      return errors;
    }

    const properties = schema.properties ?? {};
    const requiredKeys = schema.required ?? [];

    for (const requiredKey of requiredKeys) {
      if (!(requiredKey in value) || value[requiredKey] === undefined) {
        errors.push({
          path: formatPropertyPath(path, requiredKey),
          message: `missing required property "${requiredKey}"`,
        });
      }
    }

    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in value && value[key] !== undefined) {
        errors.push(
          ...validateSchemaInternal(
            document,
            propSchema,
            value[key],
            formatPropertyPath(path, key),
            new Set(),
          ),
        );
      }
    }

    if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
      for (const [key, propValue] of Object.entries(value)) {
        if (key in properties) continue;
        const propPath = formatPropertyPath(path, key);
        if (schema.additionalProperties === false) {
          errors.push({ path: propPath, message: `unexpected additional property "${key}"` });
        } else {
          errors.push(
            ...validateSchemaInternal(
              document,
              schema.additionalProperties,
              propValue,
              propPath,
              new Set(),
            ),
          );
        }
      }
    }
  }

  return errors;
}

export function validateAgainstOpenApiSchema(
  document: OpenAPIObject,
  schema: SchemaObject | ReferenceObject,
  value: unknown,
  path = '$',
): OpenApiValidationError[] {
  return validateSchemaInternal(document, schema, value, path, new Set());
}

export function assertMatchesOpenApiResponse(
  document: OpenAPIObject,
  input: OpenApiResponseValidationInput,
): void {
  const pathItem = document.paths[input.path];
  const operation = pathItem?.[input.method];
  const rawResponse = operation?.responses[String(input.status)];

  if (!rawResponse) {
    throw new Error(
      `OpenAPI document does not define response ${input.status} for ${input.method.toUpperCase()} ${input.path}`,
    );
  }

  const response = isReferenceObject(rawResponse)
    ? (resolveJsonPointer(document, rawResponse.$ref) as ResponseObject)
    : rawResponse;

  const schema = response.content?.['application/json']?.schema;
  if (!schema) {
    throw new Error(
      `OpenAPI response ${input.status} for ${input.method.toUpperCase()} ${input.path} has no application/json schema`,
    );
  }

  const errors = validateAgainstOpenApiSchema(document, schema, input.body, '$');
  if (errors.length > 0) {
    const details = errors.map((err) => `- ${err.path}: ${err.message}`).join('\n');
    throw new Error(
      `Response body for ${input.method.toUpperCase()} ${input.path} (${input.status}) does not match OpenAPI schema:\n${details}`,
    );
  }
}
