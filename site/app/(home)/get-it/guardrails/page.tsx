import { FolderPage } from '@/components/folder-page';
import { pageMetadata } from '@/lib/metadata';

export const metadata = pageMetadata({
  title: 'Guardrails',
  description: 'Git hooks and GitHub Actions that block bad code.',
  path: '/get-it/guardrails',
});

export default function Page() {
  return <FolderPage dir="guardrails" />;
}
