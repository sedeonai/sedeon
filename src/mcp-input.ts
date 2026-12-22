import { z } from 'zod';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { objectFromShape } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { jsonSchemaToZodShape } from './adapter-tools.ts';

export type InputObject = z.ZodObject<z.ZodRawShape>;

const isHostZod = (v: unknown): v is z.ZodType => v instanceof z.ZodType;

// The SDK silently drops unknown keys before they reach the handler — make the top level strict to turn that into a refusal.
// Nested objects stay as declared, so core tools declare nesting strictly too (a test enforces this).
export function strictInput(schema: unknown): InputObject {
  if (schema === undefined || schema === null) return z.strictObject({});
  if (schema instanceof z.ZodObject) return z.strictObject((schema as InputObject).shape);
  const shape = schema as Record<string, unknown>;
  if (Object.values(shape).every(isHostZod)) return z.strictObject(shape as z.ZodRawShape);
  // a shape that is not from the host zod (a zod copy brought by an extension package) — cross over via JSON Schema and rebuild with the host zod
  const js = toJsonSchemaCompat(objectFromShape(shape as never) as never, { pipeStrategy: 'input' }) as Record<string, unknown>;
  return z.strictObject(jsonSchemaToZodShape(js));
}

export interface AcceptedField { name: string; required: boolean }
/** Whether a field is required is decided by whether it accepts undefined — a field with a default is not required either. */
export function acceptedFields(obj: InputObject): AcceptedField[] {
  return Object.entries(obj.shape).map(([name, s]) => ({ name, required: !(s as z.ZodType).safeParse(undefined).success }));
}

function pathText(path: ReadonlyArray<PropertyKey>): string {
  let out = '';
  for (const p of path) out += typeof p === 'number' ? `[${p}]` : (out ? `.${String(p)}` : String(p));
  return out;
}
function at(v: unknown, path: ReadonlyArray<PropertyKey>): unknown {
  let cur = v;
  for (const p of path) { if (cur === null || typeof cur !== 'object') return undefined; cur = (cur as Record<PropertyKey, unknown>)[p as never]; }
  return cur;
}

export function rejectionLines(issues: ReadonlyArray<z.core.$ZodIssue>, args: unknown): string[] {
  const lines: string[] = [];
  for (const i of issues) {
    if (i.code === 'unrecognized_keys') {
      for (const k of i.keys) lines.push(`- unknown argument "${pathText([...i.path, k])}" — this tool has no such field; it was not used`);
    } else if (i.path.length > 0 && at(args, i.path) === undefined) {
      // A 'missing field' is identified by the absence of a value, not by the error code — zod reports a missing enum field as invalid_value and a missing string field as invalid_type.
      lines.push(`- missing required field "${pathText(i.path)}"`);
    } else {
      lines.push(`- "${pathText(i.path) || '(input)'}": ${i.message}`);
    }
  }
  return lines;
}

/** Does not guess the intended field and gives only the list of accepted fields — what a call made without looking at the schema meant cannot be known. */
export function inputRejectionText(tool: string, obj: InputObject, issues: ReadonlyArray<z.core.$ZodIssue>, args: unknown): string {
  const fields = acceptedFields(obj);
  return [
    `input rejected — ${tool} did not run (nothing was done).`,
    ...rejectionLines(issues, args),
    fields.length
      ? `fields this tool takes: ${fields.map(f => f.required ? `${f.name} (required)` : f.name).join(', ')}`
      : 'this tool takes no arguments.',
  ].join('\n');
}
