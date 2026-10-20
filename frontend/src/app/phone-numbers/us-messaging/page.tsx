import { Suspense } from "react";
import { UsMessagingSetup } from "@/features/phone-numbers/UsMessagingSetup";

/** Reads `?endpoint=` with `useSearchParams`, which a prerendered route may only do inside Suspense. */
export default function UsMessagingPage() {
  return (
    <Suspense fallback={<div className="h-full w-full bg-neutral-900" />}>
      <UsMessagingSetup />
    </Suspense>
  );
}
