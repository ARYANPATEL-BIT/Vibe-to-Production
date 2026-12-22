import defaultMdxComponents from 'fumadocs-ui/mdx';
import { CodeBlock, Pre } from 'fumadocs-ui/components/codeblock';
import type { MDXComponents } from 'mdx/types';
import type { HTMLAttributes } from 'react';

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    // The default code block, except that a block without a title stops its scrolling area short of the
    // copy button floating in its top-right corner, so long lines are cut off before the button, not under it.
    // Same fix as components/code.tsx.
    pre: (props: HTMLAttributes<HTMLPreElement>) => (
      <CodeBlock {...props} viewportProps={props.title ? undefined : { className: 'me-9' }}>
        <Pre>{props.children}</Pre>
      </CodeBlock>
    ),
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
