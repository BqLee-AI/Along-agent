import Image from 'next/image';
import { Bot } from 'lucide-react';
import { providerPresets } from '../model/provider-presets';

export function ProviderIcon({ name, large = false }: { name: string; large?: boolean }) {
  const preset = providerPresets.find(
    (item) => item.name.toLowerCase() === name.trim().toLowerCase(),
  );
  return (
    <span
      aria-hidden="true"
      className={`grid shrink-0 place-items-center border border-black/6 bg-white shadow-2xs ${large ? 'size-12 rounded-2xl' : 'size-9 rounded-xl'}`}
    >
      {preset ? (
        <Image
          src={`/provider-icons/${preset.icon}.svg`}
          alt=""
          width={large ? 28 : 20}
          height={large ? 28 : 20}
        />
      ) : (
        <Bot className={large ? 'size-6 text-slate-500' : 'size-4.5 text-slate-500'} />
      )}
    </span>
  );
}
