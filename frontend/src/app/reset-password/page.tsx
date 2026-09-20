import { Suspense } from "react";
import { ResetPasswordScreen } from "@/features/auth/ResetPasswordScreen";

export default function ResetPasswordPage() {
  return (
    <Suspense>
      <ResetPasswordScreen />
    </Suspense>
  );
}
