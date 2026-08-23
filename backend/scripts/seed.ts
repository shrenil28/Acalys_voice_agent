/**
 * Phase 1 intentionally has no mutable seed rows.
 *
 * Assistant defaults are versioned in code, while the provider/model/voice/monitor catalogues
 * are introduced in their own production slices. Keeping this command valid avoids deploy
 * scripts depending on a nonexistent file while making the no-op explicit.
 */
console.log("Phase 1: no database seed rows are required.");
