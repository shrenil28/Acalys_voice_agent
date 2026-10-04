import type { MessagingComplianceDecision } from "../compliance-domain.js";
import { indiaRequirementCode } from "./india-requirement-codes.js";
import { usRequirementCode } from "./us-requirement-codes.js";

/** The jurisdiction's own requirement code for a refusal (`details.requirement`), when it has one. */
export function requirementCode(decision: MessagingComplianceDecision): string | null {
  return usRequirementCode(decision) ?? indiaRequirementCode(decision);
}
