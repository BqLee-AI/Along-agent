import AccountScreen from '@/features/account/view/account-screen';
import { loadAccountScreen } from '@/features/account/viewmodel/account-screen';
import type { PageQuery } from '@/shared/session/navigation';

export const dynamic = 'force-dynamic';

export default async function LoginPage({ searchParams }: { searchParams: Promise<PageQuery> }) {
  const query = await searchParams;
  return <AccountScreen state={await loadAccountScreen('login', query.returnTo)} />;
}
