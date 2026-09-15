import Link from "next/link";

/**
 * The dashboard's not-found page: for a URL no route matches, and for a screen hidden until its server
 * domain exists (production readiness R5). Rendered inside the root layout, so it keeps the dashboard's
 * theme rather than the framework default.
 */
export default function NotFound() {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-neutral-900 px-6 text-center text-white">
      <h1 className="text-xl font-semibold">This page isn&apos;t available</h1>
      <p className="mt-2 max-w-[420px] text-sm text-white/50">
        It doesn&apos;t exist, or it isn&apos;t available in this version of Acalys yet.
      </p>
      <Link
        href="/assistants"
        className="mt-6 rounded-md bg-white/5 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-white/10"
      >
        Go to Assistants
      </Link>
    </div>
  );
}
