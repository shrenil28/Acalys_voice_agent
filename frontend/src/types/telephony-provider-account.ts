/** A carrier account as the API describes it: identity and verification only, never a credential. */
export type ProviderAccountVerificationStatus = "unverified" | "verified" | "failed";

export type TelephonyProviderAccount = {
  id: string;
  provider: string;
  name: string;
  secretVersion: number;
  hasCredentials: true;
  verificationStatus: ProviderAccountVerificationStatus;
  verifiedAt: string | null;
  verificationCheckedAt: string | null;
  /** Acalys' own closed vocabulary; never carrier text. */
  verificationFailureCode: string | null;
  secretRotatedAt: string;
  createdAt: string;
  updatedAt: string;
};

export type AccountHealthPiece = { status: string; failureCode: string | null };

/** What is wrong, or still converging, for one account. Read from Acalys' own records. */
export type TelephonyProviderAccountHealth = {
  accountId: string;
  provider: string;
  numbers: { total: number; ready: number; pending: number; requiresSetup: number; failed: number; notProvisioned: number };
  application: AccountHealthPiece | null;
  outbound: AccountHealthPiece | null;
  inboundTrunk: { status: string } | null;
  /** Whether the account declares the customer-made outbound trunk (Vonage); null where not applicable. */
  outboundTrunkDeclared?: boolean | null;
};
