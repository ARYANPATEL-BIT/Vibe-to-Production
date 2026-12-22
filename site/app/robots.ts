import type { MetadataRoute } from 'next';
import { absoluteUrl } from '@/lib/metadata';

export const dynamic = 'force-static';

// Crawlers read robots.txt only at the root of a host, so this file takes effect once the site
// moves to its own domain. Until then, submit the sitemap in Google Search Console.
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: '*', allow: '/' }, sitemap: absoluteUrl('/sitemap.xml') };
}
