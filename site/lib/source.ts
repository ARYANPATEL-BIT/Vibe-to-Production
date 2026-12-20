import { loader } from 'fumadocs-core/source';
import { defineDocs } from 'fumadocs-mdx/macro';
import { metaSchema, pageSchema } from 'fumadocs-core/source/schema';
import { z } from 'zod';

const level = z.enum(['foundation', 'builder', 'scale', 'deep']);
export type Level = z.infer<typeof level>;

/** Lessons and case studies are learn/<part>/<name>.md. Their level is required: the build fails without one. */
const isLesson = (file: string) => /\/learn\/[^/]+\/(?!index\.md$)[^/]+$/.test(file.replaceAll('\\', '/'));

// The markdown lives outside the site, in the repo's content/ folder.
// The Claude Code plugin reads the same files raw.
const docs = defineDocs({
  dir: '../content',
  docs: {
    schema: ({ path }) => pageSchema.extend({ level: isLesson(path) ? level : level.optional() }),
  },
  meta: {
    schema: metaSchema,
  },
});

export const source = loader({
  baseUrl: '/',
  source: docs.toFumadocsSource(),
});

/** The 11 curriculum parts (content/learn/<part>/index.md), in order. */
export function getLearnParts() {
  return source
    .getPages()
    .filter((page) => page.slugs[0] === 'learn' && page.slugs.length === 2)
    .sort((a, b) => a.slugs[1].localeCompare(b.slugs[1]));
}

/** Every lesson and case study (content/learn/<part>/<name>.md), in curriculum order. */
export function getLessons() {
  return source
    .getPages()
    .filter((page) => page.slugs[0] === 'learn' && page.slugs.length === 3)
    .sort((a, b) => a.path.localeCompare(b.path));
}
