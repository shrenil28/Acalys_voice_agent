import { Suspense } from "react";
import { AuthScreen } from "@/features/auth/AuthScreen";

export default function SignupPage() {
  return (
    <Suspense>
      <AuthScreen mode="signup" />
    </Suspense>
  );
}
