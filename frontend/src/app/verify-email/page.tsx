import { Suspense } from "react";
import { VerifyEmailScreen } from "@/features/auth/VerifyEmailScreen";

export default function VerifyEmailPage() {
  return (
    <Suspense>
      <VerifyEmailScreen />
    </Suspense>
  );
}
