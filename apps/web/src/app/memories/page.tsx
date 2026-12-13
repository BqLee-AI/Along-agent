import MemoriesScreen from '@/features/memories/view/memories-screen';
import type { PageQuery } from '@/shared/session/navigation';

export default async function MemoriesPage({ searchParams }: { searchParams: Promise<PageQuery> }) {
  const { section } = await searchParams;
  const initialSection = section === 'proactive' ? 'proactive' : 'account';
  return <MemoriesScreen key={initialSection} initialSection={initialSection} />;
}
