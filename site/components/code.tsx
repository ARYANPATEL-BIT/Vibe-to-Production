import { ServerCodeBlock } from 'fumadocs-ui/components/codeblock.rsc';
import { codeThemes } from '@/lib/shared';

/** A highlighted code block with a copy button, rendered at build time. */
export function Code({ code, lang = 'text', title }: { code: string; lang?: string; title?: string }) {
  // Without a title the copy button floats in the top-right corner. Stop the scrolling area short of it,
  // so a long line (like the install command on a phone) is cut off before the button, not under it.
  const viewportProps = title ? undefined : { className: 'me-9' };
  return (
    <ServerCodeBlock
      code={code}
      lang={lang}
      themes={codeThemes}
      codeblock={{ title, className: 'my-4', viewportProps }}
    />
  );
}
