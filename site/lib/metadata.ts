import type { Metadata } from 'next';
import { appName, siteUrl } from './shared';

export const siteTitle = `${appName}: vibe code it, ship it like a professional`;
export const siteDescription =
  'What production-ready actually means for AI-built apps, plus the rules, prompts and automated checks that make your AI build it that way.';

/** The one social preview image for every page: site/public/og.png, 1200x630. */
export const ogImage = { url: `${siteUrl}/og.png`, width: 1200, height: 630, alt: siteTitle };

/** The absolute URL of a site path such as /learn/00-foundations/04-dns. The home page keeps its trailing slash. */
export const absoluteUrl = (path: string) => (path === '/' ? `${siteUrl}/` : `${siteUrl}${path}`);

/**
 * Title, description, canonical URL and social cards for one page.
 * Next.js replaces openGraph and twitter as whole objects, so every page sets all of them here.
 */
export function pageMetadata({ title, description, path }: { title?: string; description?: string; path: string }): Metadata {
  const url = absoluteUrl(path);
  const socialTitle = title ? `${title} · ${appName}` : siteTitle;
  return {
    ...(title ? { title } : {}),
    description,
    alternates: { canonical: url },
    openGraph: { type: 'website', siteName: appName, url, title: socialTitle, description, images: [ogImage] },
    twitter: { card: 'summary_large_image', title: socialTitle, description, images: [ogImage] },
  };
}
