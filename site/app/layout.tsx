import type { Metadata } from 'next';
import { Fraunces, JetBrains_Mono } from 'next/font/google';
import { Provider } from '@/components/provider';
import { appName, siteUrl } from '@/lib/shared';
import { ogImage, siteDescription, siteTitle } from '@/lib/metadata';
import './global.css';

// Display face for headings, monospace for commands and code. Self-hosted by next/font at build time.
const display = Fraunces({ subsets: ['latin'], variable: '--font-fraunces', axes: ['opsz'] });
const mono = JetBrains_Mono({ subsets: ['latin'], variable: '--font-jetbrains-mono' });

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: { default: siteTitle, template: `%s · ${appName}` },
  description: siteDescription,
  // Fallbacks for pages without their own; every real page sets its canonical URL with pageMetadata().
  openGraph: { type: 'website', siteName: appName, images: [ogImage] },
  twitter: { card: 'summary_large_image', images: [ogImage] },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={`${display.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
