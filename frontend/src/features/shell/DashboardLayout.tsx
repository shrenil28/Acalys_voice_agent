"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { RotateCcw, ServerCrash } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CommandPalette } from "@/components/dashboard/CommandPalette";
import { useAuth } from "@/features/auth/AuthProvider";
import { AccountBanners } from "./AccountBanners";
import { Sidebar } from "./Sidebar";

type DashboardLayoutProps = {
  children: React.ReactNode;
};

/**
 * Routes that render without a session and must never be bounced to the sign-in page.
 *
 * Confirming an address and choosing a new password are reached from an emailed link, by someone who
 * may have no session in this browser at all -- and, in the reset case, by someone whose sessions were
 * just ended on purpose. Redirecting them to sign in would break the only link they have.
 */
const PUBLIC_ROUTES = new Set(["/login", "/signup", "/verify-email", "/forgot-password", "/reset-password"]);

function LoadingScreen() {
  return (
    <div className="flex h-screen w-screen items-center justify-center bg-background text-foreground">
      <div className="flex items-center justify-center gap-2" aria-label="Loading Acalys">
        <span className="h-2 w-2 rounded-full bg-primary sine-dot-1" />
        <span className="h-2 w-2 rounded-full bg-primary sine-dot-2" />
        <span className="h-2 w-2 rounded-full bg-primary sine-dot-3" />
      </div>
    </div>
  );
}

export function DashboardLayout({ children }: DashboardLayoutProps) {
  const pathname = usePathname();
  const router = useRouter();
  const auth = useAuth();
  const [searchOpen, setSearchOpen] = useState(false);
  const authRoute = PUBLIC_ROUTES.has(pathname);
  const needsEmailVerification =
    auth.status === "authenticated" && auth.session?.user.emailVerified === false;

  useEffect(() => {
    if (authRoute) return;
    const next = `${pathname}${typeof window !== "undefined" ? window.location.search : ""}`;
    if (auth.status === "unauthenticated") {
      router.replace(`/login?next=${encodeURIComponent(next)}`);
      return;
    }
    if (needsEmailVerification) {
      const destination = next === "/" ? "/verify-email" : `/verify-email?next=${encodeURIComponent(next)}`;
      router.replace(destination);
    }
  }, [auth.status, authRoute, needsEmailVerification, pathname, router]);

  if (authRoute) return children;
  if (auth.status === "loading" || auth.status === "unauthenticated" || needsEmailVerification) {
    return <LoadingScreen />;
  }

  if (auth.status === "unavailable") {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-neutral-950 px-5 text-white">
        <div className="w-full max-w-md rounded-2xl border border-white/10 bg-[#111114] p-7 text-center shadow-2xl">
          <div className="mx-auto mb-4 flex h-11 w-11 items-center justify-center rounded-xl border border-amber-500/20 bg-amber-500/10 text-amber-300">
            <ServerCrash className="h-5 w-5" />
          </div>
          <h1 className="text-lg font-semibold">Acalys control plane is unavailable</h1>
          <p className="mt-2 text-sm leading-6 text-zinc-400">
            {auth.error ?? "The dashboard could not establish an authenticated session."}
          </p>
          <Button className="mt-5" variant="outline" onClick={() => void auth.refresh()}>
            <RotateCcw /> Retry connection
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground animate-page-entry">
      <Sidebar onOpenSearch={() => setSearchOpen(true)} />
      <main className="flex-1 flex flex-col h-full overflow-hidden min-w-0 bg-background">
        <AccountBanners />
        <div key={pathname} className="flex-1 flex flex-col h-full overflow-hidden min-w-0 animate-page-entry">
          {children}
        </div>
      </main>
      <CommandPalette open={searchOpen} onOpenChange={setSearchOpen} />
    </div>
  );
}
