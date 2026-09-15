import { SettingsHeader } from "@/features/settings/SettingsShell";
import { hideIfUnbacked } from "@/lib/unbacked-routes";

/**
 * Billing & Add-Ons is in the settings nav but was not part of the capture, so
 * this is a placeholder that keeps the link from 404ing until it's specced.
 */
export default function BillingPage() {
  hideIfUnbacked("/settings/billing");
  return (
    <>
      <SettingsHeader title="Billing & Add-Ons" />
      <div className="flex grow flex-col items-center justify-center px-6 text-center">
        <h2 className="text-xl font-semibold text-white">Billing &amp; Add-Ons</h2>
        <p className="mt-2 max-w-[420px] text-sm text-white/50">
          Plan, invoices, and add-on purchases live here.
        </p>
      </div>
    </>
  );
}
