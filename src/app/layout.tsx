import "./globals.css";
import { ReactNode } from "react";
import Link from "next/link";

export const metadata = {
  title: "Poly Trader MVP",
  description: "Polymarket trader discovery and live monitoring",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top-nav">
          <nav>
            <Link href="/">Dashboard</Link>
            <Link href="/traders">Traders</Link>
            <Link href="/rules">Rules</Link>
            <Link href="/replay">Replay</Link>
            <Link href="/safety">Safety</Link>
            <Link href="/ingestion">Ingestion</Link>
            <Link href="/onchain">On-chain</Link>
          </nav>
        </header>
        {children}
      </body>
    </html>
  );
}
