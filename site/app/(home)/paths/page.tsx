import Link from 'next/link';
import { getLessons, source, type Level } from '@/lib/source';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata({
  title: 'Learning paths',
  description: 'Every lesson sorted into two paths by level, plus the case studies.',
  path: '/paths',
});

type Lesson = ReturnType<typeof getLessons>[number];
type PathId = 'ship-it' | 'go-deeper';

// Every level belongs to one path. Adding a level without giving it a path is a type error, which fails the build.
const pathOf: Record<Level, PathId> = {
  foundation: 'ship-it',
  builder: 'ship-it',
  scale: 'go-deeper',
  deep: 'go-deeper',
};

const caseStudiesPart = '09-case-studies';

function partTitle(part: string) {
  const index = source.getPage(['learn', part]);
  if (!index) throw new Error(`content/learn/${part}/: no index.md`);
  return index.data.title;
}

function LessonList({ lessons }: { lessons: Lesson[] }) {
  if (lessons.length === 0) throw new Error('/paths: a list has no lessons');
  return (
    <ul className="mt-3">
      {lessons.map((lesson) => (
        <li key={lesson.url} className="border-t">
          <Link href={lesson.url} className="group flex items-baseline justify-between gap-4 py-2.5">
            <span className="group-hover:text-fd-primary">{lesson.data.title}</span>
            <span className="font-mono text-xs text-fd-muted-foreground">{lesson.data.level}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function PathSection({ id, title, lessons, children }: { id: PathId; title: string; lessons: Lesson[]; children: React.ReactNode }) {
  const own = lessons.filter((lesson) => lesson.data.level && pathOf[lesson.data.level] === id);
  const parts = [...new Set(own.map((lesson) => lesson.slugs[1]))];

  return (
    <section id={id} className="mt-16 scroll-mt-20">
      <h2 className="text-3xl font-medium">{title}</h2>
      <p className="mt-3 leading-relaxed text-fd-muted-foreground">
        {own.length} lessons. {children}
      </p>
      {parts.map((part) => (
        <div key={part} className="mt-8">
          <h3 className="font-display text-xl font-medium">
            <span className="mr-3 font-mono text-sm text-fd-primary">{part.slice(0, 2)}</span>
            {partTitle(part)}
          </h3>
          <LessonList lessons={own.filter((lesson) => lesson.slugs[1] === part)} />
        </div>
      ))}
    </section>
  );
}

export default function Page() {
  const all = getLessons();
  const lessons = all.filter((lesson) => lesson.slugs[1] !== caseStudiesPart);
  const caseStudies = all.filter((lesson) => lesson.slugs[1] === caseStudiesPart);

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-16">
      <p className="font-mono text-xs text-fd-primary">learn / paths</p>
      <h1 className="mt-4 text-4xl font-medium">Learning paths</h1>
      <p className="mt-4 leading-relaxed text-fd-muted-foreground">
        Start with Ship it. Come back for Go deeper when your numbers, or your curiosity, call for it.
      </p>

      <PathSection id="ship-it" title="Ship it" lessons={lessons}>
        What you need to launch something people can trust, in order. Short on time? The{' '}
        <Link href="/ship/00-start-here" className="text-fd-foreground underline underline-offset-4">
          Ship it guides
        </Link>{' '}
        are the quick version.
      </PathSection>

      <PathSection id="go-deeper" title="Go deeper" lessons={lessons}>
        Growing past one server and one database, and the theory underneath.
      </PathSection>

      <section id="case-studies" className="mt-16 scroll-mt-20">
        <h2 className="text-3xl font-medium">Case studies</h2>
        <p className="mt-3 leading-relaxed text-fd-muted-foreground">
          {caseStudies.length} common products designed end to end. Read the one closest to yours.
        </p>
        <LessonList lessons={caseStudies} />
      </section>
    </main>
  );
}
