import { z, type ZodObject, type ZodRawShape, type ZodType } from "zod";

export function parseWith<T>(schema: ZodType<T>, value: unknown): T {
  return schema.parse(value);
}

/**
 * A PATCH body schema: every field optional, and NO field defaulted.
 *
 * `.partial()` alone is not enough, and the difference silently destroys data.
 *
 * Zod's `.partial()` wraps each field in `ZodOptional` but leaves an inner `ZodDefault` in
 * place, so a defaulted field is still MATERIALISED when the caller omits it:
 *
 *   z.object({ a: z.number(), b: z.boolean().default(false) }).partial().parse({ a: 45 })
 *   -> { a: 45, b: false }      // `b` was never sent
 *
 * Every partial-update path in this codebase then merges `{ ...stored, ...patch }`. With the
 * injected key present, an omitted field overwrites the STORED value with the schema default --
 * so changing one unrelated setting quietly resets every defaulted field on the resource. The
 * damage is invisible: the request succeeds and the response looks well formed.
 *
 * Stripping the default first makes a partial mean what it says -- only what the caller sent --
 * so an omitted field stays omitted and the merge preserves what is stored. Defaults still
 * apply where they belong: on the full schema, at creation.
 *
 * Applied at this boundary rather than at each call site because the hazard is a property of
 * "partial + default" itself, not of any one field. Today it is armed by
 * `advanced.fullMessageHistoryEnabled`; the next defaulted field anyone adds to any section
 * would arm it again, and the failure would look like a customer's setting reverting at random.
 */
export function patchPartial<T extends ZodRawShape>(schema: ZodObject<T>): ZodType<Record<string, unknown>> {
  const shape = schema.shape as unknown as Record<string, ZodType>;
  const stripped: Record<string, ZodType> = {};
  for (const [key, field] of Object.entries(shape)) {
    // `def.innerType` unwraps exactly one `ZodDefault` layer, which is the only shape a section
    // schema declares. A field with no default is returned untouched. (`removeDefault()` does
    // the same thing but is deprecated in Zod 4.)
    stripped[key] = field instanceof z.ZodDefault
      ? (field.def.innerType as ZodType).optional()
      : field.optional();
  }
  // `.strict()` is preserved deliberately: an unknown key in a patch body is a caller error
  // worth surfacing, not something to drop silently.
  return z.object(stripped).strict() as unknown as ZodType<Record<string, unknown>>;
}
