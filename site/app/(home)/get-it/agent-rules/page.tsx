import { FolderPage } from '@/components/folder-page';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata({
  title: 'Agent rules',
  description: 'Drop-in AGENTS.md, CLAUDE.md and Cursor rules.',
  path: '/get-it/agent-rules',
});

export default function Page() {
  return <FolderPage dir="agent-rules" />;
}
