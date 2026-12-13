'use client';

import { Fragment } from 'react';
import { Breadcrumb } from '@lorelum/lumen-ui/components/breadcrumb';
import { Button } from '@lorelum/lumen-ui/components/button';
import type { RootPage } from '../model/office-learning';
import type { OfficePicker, OfficePickerLocation } from '../viewmodel/use-office-learning';

export const rootKindLabel = { wiki: '知识空间', drive: '云盘文件夹', calendar: '主日历' };

export function OfficeRootPicker({
  picker,
  target,
  busy,
  browse,
  add,
  close,
}: {
  picker?: OfficePicker;
  target?: OfficePickerLocation & { more: boolean };
  busy: boolean;
  browse: (location: OfficePickerLocation, after?: string) => void;
  add: (candidate: RootPage['items'][number]) => void;
  close: () => void;
}) {
  const location = target ?? picker;
  if (!location) return null;
  const { kind, path } = location;
  const crumbs = [{ id: '', title: rootKindLabel[kind] }, ...path];
  const page = target && !target.more ? null : picker?.page;
  return (
    <div
      className="space-y-2 rounded-lg border border-separator p-3"
      aria-label={rootKindLabel[kind]}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-2">
        <Breadcrumb aria-label="当前飞书资料位置" className="min-w-0 flex-1">
          <Breadcrumb.List className="flex-wrap gap-x-1">
            {crumbs.map(({ id, title }, index) => (
              <Fragment key={id}>
                {index > 0 && <Breadcrumb.Separator />}
                <Breadcrumb.Item className="min-w-0 max-w-full">
                  {index === path.length ? (
                    <Breadcrumb.Page className="py-2 wrap-anywhere">{title}</Breadcrumb.Page>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="clear"
                      className="h-auto min-h-8 whitespace-normal wrap-anywhere"
                      disabled={busy}
                      onClick={() => browse({ kind, path: path.slice(0, index) })}
                    >
                      {title}
                    </Button>
                  )}
                </Breadcrumb.Item>
              </Fragment>
            ))}
          </Breadcrumb.List>
        </Breadcrumb>
        <Button type="button" size="sm" variant="clear" disabled={busy} onClick={close}>
          关闭选择
        </Button>
      </div>
      {target && (
        <p role="status" className="type-body-sm text-muted-foreground">
          {target.more ? '正在加载更多…' : `正在加载「${crumbs.at(-1)?.title}」…`}
        </p>
      )}
      {page && (
        <>
          {!page.items.length && !target && (
            <p className="type-body-sm text-muted-foreground">
              此页没有可选{kind === 'wiki' ? '空间' : '文件夹'}。
            </p>
          )}
          <ul className="divide-y divide-separator">
            {page.items.map((candidate) => (
              <li
                key={candidate.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="type-body-sm min-w-0 wrap-anywhere">{candidate.title}</span>
                <div className="flex flex-wrap gap-2">
                  {kind === 'drive' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="clear"
                      disabled={busy}
                      aria-label={`浏览 ${candidate.title}`}
                      onClick={() =>
                        browse({
                          kind,
                          path: [...path, { id: candidate.id, title: candidate.title }],
                        })
                      }
                    >
                      浏览
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="glass"
                    disabled={busy}
                    aria-label={`添加 ${candidate.title}`}
                    onClick={() => add(candidate)}
                  >
                    添加此范围
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          {page.next && (
            <Button
              type="button"
              size="sm"
              variant="glass"
              disabled={busy}
              onClick={() => browse(location, page.next ?? undefined)}
            >
              加载更多
            </Button>
          )}
        </>
      )}
    </div>
  );
}
