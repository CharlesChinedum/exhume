import type { Metadata } from "next";
import { Cormorant_Garamond, IBM_Plex_Mono } from "next/font/google";
import type { ReactNode } from "react";
import { SiteFooter } from "../components/SiteFooter.tsx";
import { SiteHeader } from "../components/SiteHeader.tsx";
import { repoUrl } from "../config/repo-url.ts";
import { workerBaseUrl } from "../config/worker-base-url.ts";
import "./globals.css";

// Self-hosted at build time by next/font: no font request is made at runtime.
const heading = Cormorant_Garamond({
  subsets: ["latin"],
  weight: "600",
  display: "swap",
  variable: "--font-heading",
});
const mono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  display: "swap",
  variable: "--font-mono",
});

export const metadata: Metadata = {
  title: "Exhume",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${heading.variable} ${mono.variable}`}>
      <body>
        <SiteHeader />
        {children}
        <SiteFooter repoUrl={repoUrl} workerBaseUrl={workerBaseUrl} />
      </body>
    </html>
  );
}
