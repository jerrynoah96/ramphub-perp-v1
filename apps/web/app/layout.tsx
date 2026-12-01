import type { Metadata, Viewport } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";

import { DevPanel } from "@/components/dev-panel";
import { Header } from "@/components/header";
import { Providers } from "@/components/providers";

import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Ramphub Perp", template: "%s · Ramphub Perp" },
  description:
    "A normal perp gets riskier when you're wrong and safer when you're right. Ramphub Perp lets you choose the reverse.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f9fafc" },
    { media: "(prefers-color-scheme: dark)", color: "#14161b" },
  ],
};

/** Applies the saved or system theme before paint, so nothing flashes. */
const THEME_SCRIPT = `try{var t=localStorage.getItem("bp-theme");var d=t?t==="dark":matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.classList.toggle("dark",d)}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-dvh font-sans antialiased">
        <Providers>
          <a
            href="#main"
            className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:left-4 focus:top-4"
          >
            Skip to content
          </a>
          <Header />
          <main id="main" className="mx-auto w-full max-w-6xl px-4 pb-24 pt-6 md:px-6 md:pt-8">
            {children}
          </main>
          <DevPanel />
        </Providers>
      </body>
    </html>
  );
}
