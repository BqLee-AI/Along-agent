import { PageHeading } from '@/shared/ui/page';
import { ExtensionPairingPanel } from '@/features/account/view/ExtensionPairingPanel';

export default function DevicesPage() {
  return (
    <div className="w-full min-w-0 space-y-6" data-testid="devices-page">
      <PageHeading title="设备" />
      <ExtensionPairingPanel />
    </div>
  );
}
