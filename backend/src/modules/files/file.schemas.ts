import { z } from "zod";
import { isPlausibleDeclaredMimeType, safeDisplayFilename } from "./file-content.js";
import { FILE_STATUSES } from "../../common/db/schema.js";

/**
 * Request shapes for the Files API.
 *
 * `organizationId` appears nowhere by design. Tenancy comes from the authenticated
 * principal; accepting it in a body would create a field whose only possible use is to be
 * wrong, and every endpoint would then need a check that the one place it comes from is
 * the one place it is allowed to come from.
 */

const FilenameSchema = z
  .string()
  .min(1)
  .max(512)
  .transform((value, ctx) => {
    const safe = safeDisplayFilename(value);
    if (!safe) {
      ctx.addIssue({ code: "custom", message: "Provide a filename without path segments or control characters." });
      return z.NEVER;
    }
    return safe;
  });

export const InitiateFileUploadSchema = z.object({
  filename: FilenameSchema,
  /** Advisory only: the stored MIME type is sniffed from the bytes at finalize. */
  contentType: z.string().trim().max(255).default("application/octet-stream")
    .refine(isPlausibleDeclaredMimeType, "Provide a syntactically valid media type."),
  /**
   * Required, and checked against what actually arrives. Without it a truncated upload
   * that closes cleanly is indistinguishable from a complete one.
   */
  sizeBytes: z.coerce.number().int().min(1).max(104_857_600),
  /**
   * Optional client-computed SHA-256. When present, finalize compares it to the digest of
   * the stored bytes, so a corrupted transfer fails instead of being indexed.
   */
  checksumSha256: z.string().regex(/^[0-9a-f]{64}$/, "Provide a lowercase hex SHA-256 digest.").optional(),
  /** Display name, defaulting to the filename. */
  name: z.string().trim().min(1).max(255).optional(),
}).strict();

/**
 * Creating a text knowledge source.
 *
 * Deliberately NOT an upload with a synthetic filename. A text source declares what it is, and
 * the database refuses to let it carry a storage key, a MIME type or an original filename --
 * which is what keeps a pasted note distinguishable from an uploaded `.txt` afterwards.
 */
export const CreateTextSourceSchema = z.object({
  /** Display name. Required, because unlike an upload there is no filename to fall back on. */
  name: z.string().trim().min(1).max(255),
  /**
   * The text itself.
   *
   * Bounded well below `FILE_MAX_EXTRACTED_CHARACTERS`, which governs how much text may be
   * pulled out of a 25MB PDF. This is text a human pasted into a form, and the same limit is
   * enforced by a database CHECK so a caller bypassing this schema cannot exceed it either.
   */
  content: z.string().min(1).max(1_000_000),
}).strict();

/**
 * Creating a website knowledge source.
 *
 * The URL is validated for SHAPE here and for REACHABILITY at ingestion. Fetching during the
 * create request would put an outbound call to a customer-named host on the API's request path,
 * which is exactly what the ingestion worker exists to keep out of the API process.
 */
export const CreateWebsiteSourceSchema = z.object({
  /** Display name, defaulting to the URL's host and path when omitted. */
  name: z.string().trim().min(1).max(255).optional(),
  url: z.string().trim().min(1).max(2048),
  /**
   * How much of the site this source covers.
   *
   * One value today. Crawl and sitemap modes widen this enum and the database CHECK together;
   * offering them here before the crawler exists would accept configuration nothing honours.
   */
  mode: z.enum(["single_page"]).default("single_page"),
}).strict();

export const FileListSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: z.string().min(1).max(100).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  search: z.string().trim().max(255).optional(),
  /** Allowlisted; never interpolated into SQL. */
  status: z.enum(FILE_STATUSES).optional(),
}).strict();

export const RenameFileSchema = z.object({
  name: z.string().trim().min(1).max(255),
}).strict();

export type InitiateFileUpload = z.infer<typeof InitiateFileUploadSchema>;
export type CreateTextSource = z.infer<typeof CreateTextSourceSchema>;
export type CreateWebsiteSource = z.infer<typeof CreateWebsiteSourceSchema>;
export type FileListQuery = z.infer<typeof FileListSchema>;
export type RenameFile = z.infer<typeof RenameFileSchema>;
