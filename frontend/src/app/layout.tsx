import type { Metadata } from "next";
import { Inter } from "next/font/google";
import "./globals.css";
import { DashboardLayout } from "@/features/shell/DashboardLayout";
import { AuthProvider } from "@/features/auth/AuthProvider";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
});

export const metadata: Metadata = {
  title: "Acalys",
  description: "Build, operate, evaluate, and monitor production voice AI agents with Acalys.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${inter.variable} dark h-full antialiased`}>
      <body className="min-h-full flex flex-col bg-background text-foreground overflow-hidden">
        <AuthProvider><DashboardLayout>{children}</DashboardLayout></AuthProvider>
      </body>
    </html>
  );
}
