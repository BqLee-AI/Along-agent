import { LoaderCircle } from 'lucide-react';
import { Button } from '@lorelum/lumen-ui/components/button';
import type { TencentDocsOnboarding } from '../viewmodel/use-tencent-docs';
import { WIZARD_BRAND_CTA_CLASS as brandCta } from './onboarding-wizard';

export function TencentDocsRadioList<T extends { id: string; title: string }>({
  name,
  legend,
  srLegend = false,
  dialog = false,
  items,
  selectedId,
  disabled,
  onSelect,
}: {
  name: string;
  legend: string;
  srLegend?: boolean;
  dialog?: boolean;
  items: readonly T[];
  selectedId: string | undefined;
  disabled: boolean;
  onSelect: (item: T) => void;
}) {
  return (
    <fieldset
      disabled={disabled}
      className={dialog ? 'max-h-56 min-w-0 space-y-2 overflow-y-auto pr-0.5' : 'min-w-0 space-y-2'}
    >
      <legend className={srLegend ? 'sr-only' : 'mb-2 text-sm font-medium'}>{legend}</legend>
      {items.map((item) => {
        const checked = selectedId === item.id;
        return (
          <label
            key={item.id}
            className={
              dialog
                ? `along-control flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-sm transition-colors ${
                    checked
                      ? 'border-brand/55 bg-(--along-selection)/45 text-foreground'
                      : 'border-separator bg-surface text-foreground hover:border-brand/35 hover:bg-muted/30'
                  }`
                : 'flex min-h-11 items-center gap-3 rounded-lg border border-separator px-3 py-2 text-sm'
            }
          >
            <input
              type="radio"
              name={name}
              className={dialog ? 'size-4 shrink-0 accent-(--brand)' : 'size-4 shrink-0'}
              checked={checked}
              onChange={() => onSelect(item)}
            />
            <span
              className={
                dialog
                  ? 'min-w-0 font-medium [overflow-wrap:anywhere]'
                  : 'min-w-0 [overflow-wrap:anywhere]'
              }
            >
              {item.title}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

export function TencentDocsSpacePicker({
  name,
  vm,
  dialog = false,
}: {
  name: string;
  vm: TencentDocsOnboarding;
  dialog?: boolean;
}) {
  const { spaces, pending, selectedSpace, error, connect, loadSpaces, editToken, setSpaceId } = vm;
  const busy = pending !== null;
  const hasNextPage = spaces?.nextPage != null;
  const secondaryClass = dialog ? undefined : 'min-h-11';
  const bind = !!spaces?.options.length && (
    <Button
      type="button"
      variant="solid"
      disabled={busy || !selectedSpace}
      className={dialog ? brandCta : 'min-h-11'}
      onClick={connect}
    >
      {dialog ? (
        pending === 'connect' ? (
          <>
            <LoaderCircle className="along-spinner size-4" aria-hidden="true" />
            正在验证并连接空间…
          </>
        ) : (
          '确认并连接空间'
        )
      ) : (
        '确认连接'
      )}
    </Button>
  );
  const paging = (
    <>
      {hasNextPage && (
        <Button
          type="button"
          variant="glass"
          size={dialog ? 'sm' : undefined}
          className={secondaryClass}
          disabled={busy}
          onClick={() => loadSpaces(undefined, true)}
        >
          加载下一页
        </Button>
      )}
      {(!hasNextPage || !!error) && (
        <Button
          type="button"
          variant="glass"
          size={dialog ? 'sm' : undefined}
          className={secondaryClass}
          disabled={busy}
          onClick={() => loadSpaces()}
        >
          重新列出空间
        </Button>
      )}
    </>
  );

  return (
    <>
      {/* The management page can arrive here before a successful read. A missing list isn't empty. */}
      {spaces && spaces.options.length === 0 && (
        <p
          role="status"
          className={
            dialog
              ? 'rounded-xl border border-separator bg-muted/35 px-4 py-3 text-xs text-muted-foreground'
              : 'type-body-sm text-muted-foreground'
          }
        >
          {!hasNextPage
            ? '没有找到可访问的空间。请检查令牌或腾讯文档空间权限。'
            : dialog
              ? '当前页暂无可访问的空间，可点击加载下一页。'
              : '已加载的页面中暂无可访问的空间，还有下一页。'}
        </p>
      )}
      {!!spaces?.options.length && (
        <TencentDocsRadioList
          name={name}
          legend="可访问的腾讯文档空间"
          srLegend
          dialog={dialog}
          items={spaces.options}
          selectedId={selectedSpace?.id}
          disabled={busy}
          onSelect={(space) => setSpaceId(space.id)}
        />
      )}
      {dialog ? (
        <div className="space-y-2">
          {bind}
          <div className="flex flex-wrap items-center gap-2">{paging}</div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          {bind}
          {paging}
          <Button
            type="button"
            variant="clear"
            className="min-h-11"
            disabled={busy}
            onClick={editToken}
          >
            修改令牌
          </Button>
        </div>
      )}
    </>
  );
}
