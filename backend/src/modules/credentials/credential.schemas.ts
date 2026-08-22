import { z } from "zod";
import { isPublicHttpsUrl } from "../../common/security/outbound-http.js";

export const isSafeOAuthTokenUrl = isPublicHttpsUrl;

export const CreateCredentialSchema = z.object({
  name: z.string().trim().min(1).max(120),
  tokenUrl: z.string().trim().min(1).max(2048).refine(isSafeOAuthTokenUrl, {
    message: "tokenUrl must be a public HTTPS URL without embedded credentials or a fragment.",
  }),
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().min(1).max(8192),
  scope: z.string().trim().max(4000).default(""),
}).strict();

export type CreateCredentialInput = z.infer<typeof CreateCredentialSchema>;
