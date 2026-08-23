import { Suspense } from "react";
import { AuthScreen } from "@/features/auth/AuthScreen";

export default function LoginPage() {
  return (
    <Suspense>
      <AuthScreen mode="login" />
    </Suspense>
  );
}
