import { SignUpFlow } from '@/features/account/view/sign-up-flow';

export const dynamic = 'force-dynamic';
export const metadata = {
  referrer: 'no-referrer' as const,
  robots: { index: false, follow: false },
};

export default function SignUpPage() {
  // Match the login stage, including the surrounding auth shell's responsive gutters.
  return (
    <div className="along-workspace-surface along-login-stage -mx-4 -my-8 flex min-h-dvh min-w-0 flex-1 items-center justify-center px-4 py-8 sm:-mx-6 sm:-my-10 sm:px-6 sm:py-10">
      <SignUpFlow />
    </div>
  );
}
