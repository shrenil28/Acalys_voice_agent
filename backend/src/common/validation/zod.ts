import type { ZodType } from "zod";

export function parseWith<T>(schema: ZodType<T>, value: unknown): T {
  return schema.parse(value);
}
