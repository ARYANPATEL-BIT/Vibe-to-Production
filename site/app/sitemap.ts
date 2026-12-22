import type { MetadataRoute } from 'next';
import { absoluteUrl } from '@/lib/metadata';
import { source } from '@/lib/source';

export const dynamic = 'force-static';

/** Every page the site builds, as absolute URLs under the /Vibe-to-Production base path. */
export default function sitemap(): MetadataRoute.Sitemap {
  const appPages = ['/', '/paths', '/get-it', '/get-it/agent-rules', '/get-it/guardrails', '/get-it/prompts'];
  const contentPages = source
    .getPages()
    .map((page) => page.url)
    .sort();
  return [...appPages, ...contentPages].map((path) => ({ url: absoluteUrl(path) }));
}
