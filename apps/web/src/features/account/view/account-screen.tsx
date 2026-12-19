import WorkspaceLink from '@/shell/view/workspace-link';
import type { ReactNode } from 'react';
import { Badge } from '@lorelum/lumen-ui/components/badge';
import { Button } from '@lorelum/lumen-ui/components/button';
import { loginHref } from '@/shared/session/navigation';
import type { AccountScreenState, AccountView } from '../model/account';
import AccountForm from './account-form';
import { AccountFrame } from './account-frame';
import { AccountOverview } from './account-overview';
import { AccountMaintenance, AccountReadError, AccountStatusNotice } from './account-support';
import { LoginFlow } from './login-flow';

const titles: Record<AccountView, string> = {
  account: '账户',
  login: '登录 Along',
  setup: '首次设置管理员',
  claim: '为原账户设置正式登录',
  logout: '退出当前会话',
};

function AccountLink({
  href,
  children,
  primary = false,
}: {
  href: string;
  children: ReactNode;
  primary?: boolean;
}) {
  return (
    <Button
      variant={primary ? 'solid' : 'clear'}
      color={primary ? 'primary' : 'default'}
      role="link"
      nativeButton={false}
      render={<WorkspaceLink href={href} />}
    >
      {children}
    </Button>
  );
}

/** Presentation only: the server viewmodel owns all reads and eligibility decisions. */
export default function AccountScreen({
  state,
  requestedSection,
}: {
  state: AccountScreenState;
  requestedSection?: string | string[];
}) {
  const { view, destination, retryHref } = state;
  if (state.mode === 'account-error') {
    return (
      <AccountFrame
        view={view}
        title={titles.account}
        description="账户资料暂时无法核验；不会将读取失败视为成功或执行任何写入。"
      >
        <AccountReadError failure={state.failure} accountOnly />
        <AccountLink href={retryHref} primary>
          重新读取账户
        </AccountLink>
      </AccountFrame>
    );
  }
  if (state.mode === 'status-error' || state.mode === 'identity-error') {
    return (
      <AccountFrame
        view={view}
        title={titles[view]}
        description={
          state.mode === 'identity-error'
            ? '安装状态获取成功，当前会话仍需单独核验。'
            : '先核验原安装状态，再决定安全的下一步。'
        }
      >
        {state.mode === 'identity-error' ? (
          <Badge variant="glass">
            {state.status.state === 'ready' ? '管理员已配置' : '需保留原身份完成转正'}
          </Badge>
        ) : null}
        <AccountReadError failure={state.failure} identityOnly={state.mode === 'identity-error'} />
        <div className="flex flex-wrap gap-3">
          <AccountLink href={retryHref} primary>
            重新读取账户状态
          </AccountLink>
          {view !== 'account' ? <AccountLink href="/account">返回账户</AccountLink> : null}
        </div>
      </AccountFrame>
    );
  }
  if (state.mode === 'setup') {
    return (
      <AccountFrame
        view={view}
        title={titles[view]}
        description="服务端已确认这是空安装，尚未建立管理员账户。"
      >
        <AccountStatusNotice kind="setup" />
        {view === 'setup' ? (
          <AccountForm operation="initialize" />
        ) : (
          <div className="space-y-3">
            {view === 'logout' ? (
              <p className="text-sm leading-6">
                此安装尚无可撤销的管理员会话；打开此页没有执行退出。
              </p>
            ) : null}
            <div className="flex flex-wrap gap-3">
              <AccountLink href="/setup" primary>
                开始首次设置
              </AccountLink>
              {view !== 'account' ? <AccountLink href="/account">返回账户</AccountLink> : null}
            </div>
          </div>
        )}
        <p className="text-sm leading-[22px] text-muted-foreground">
          账户建立后，再由部署者完成本机资料登记。这里不设置模型或宿主资料路径。
        </p>
      </AccountFrame>
    );
  }
  if (state.mode === 'login') {
    return (
      <LoginFlow
        key={destination}
        returnTo={destination}
        destinationLabel={state.destinationLabel}
      />
    );
  }
  const { actor, canClaim, canSignOut } = state;
  if (state.mode === 'logout') {
    return (
      <AccountFrame
        view={view}
        title={titles.logout}
        description="仅明确提交才会请求撤销当前会话。"
      >
        {actor ? (
          <div className="space-y-5">
            <div className="space-y-1">
              <p className="text-sm leading-[22px] text-muted-foreground">当前用户</p>
              <p className="text-sm font-medium leading-6">{actor.user.display_name}</p>
            </div>
            {canSignOut ? (
              <AccountForm
                key={`${actor.user.id}:${actor.csrf_token}`}
                operation="sign-out"
                csrfToken={actor.csrf_token}
              />
            ) : (
              <>
                <AccountStatusNotice kind="unsigned" />
                <AccountLink href="/account">返回账户</AccountLink>
              </>
            )}
          </div>
        ) : (
          <>
            <AccountStatusNotice kind="unauthenticated" />
            <div className="flex flex-wrap gap-3">
              <AccountLink href={loginHref('/account')} primary>
                正式登录
              </AccountLink>
              <AccountLink href="/account">返回账户</AccountLink>
            </div>
          </>
        )}
      </AccountFrame>
    );
  }
  if (state.mode === 'legacy') {
    return (
      <AccountFrame
        view={view}
        title={view === 'account' ? titles.account : '保留原身份，设置正式登录'}
        description="此安装已有原账户或历史，不能重新建号或自动认领。"
      >
        {actor ? (
          <section
            className="space-y-3 border-b border-border/60 pb-5"
            aria-labelledby="legacy-identity-title"
          >
            <h2 id="legacy-identity-title" className="text-sm leading-[22px] text-muted-foreground">
              当前原账户
            </h2>
            <p className="text-sm font-medium leading-6">{actor.user.display_name}</p>
            <Badge variant="glass">
              {canSignOut ? '原签名会话已核验' : '开发桥身份，不可转正'}
            </Badge>
            <p className="text-sm leading-[22px] text-muted-foreground">
              转正只为这个账户建立正式登录，不更换身份、不合并其他用户，也不迁移原历史归属。
            </p>
          </section>
        ) : null}
        {canClaim && actor ? (
          view === 'claim' ? (
            <AccountForm
              key={`${actor.user.id}:${actor.csrf_token}`}
              operation="claim"
              csrfToken={actor.csrf_token}
            />
          ) : (
            <AccountLink href="/claim" primary>
              明确转正当前原账户
            </AccountLink>
          )
        ) : (
          <>
            <AccountStatusNotice kind="legacy" />
            <AccountMaintenance />
          </>
        )}
        <div className="flex flex-wrap gap-3">
          <AccountLink href={retryHref}>重新读取状态</AccountLink>
          {view !== 'account' ? (
            <AccountLink href="/account">返回账户</AccountLink>
          ) : (
            <AccountLink href="/?surface=workspace">返回概览</AccountLink>
          )}
          {view === 'account' && canSignOut ? (
            <AccountLink href="/logout">退出当前会话</AccountLink>
          ) : null}
        </div>
      </AccountFrame>
    );
  }
  if (state.mode === 'configured') {
    return (
      <AccountFrame
        view={view}
        title={titles[view]}
        description="此安装的管理员已配置，不再开放首次建号或原身份转正。"
      >
        <AccountStatusNotice kind="configured" />
        <div className="flex flex-wrap gap-3">
          <AccountLink href={actor ? '/account' : loginHref('/account')} primary>
            {actor ? '查看当前账户' : '正式登录'}
          </AccountLink>
          <AccountLink href="/account">返回账户</AccountLink>
        </div>
      </AccountFrame>
    );
  }
  if (!actor) {
    return (
      <AccountFrame
        view={view}
        title={titles.account}
        description="管理员已配置，当前没有有效会话。"
      >
        <AccountStatusNotice kind="login" />
        <AccountLink href={loginHref(destination)} primary>
          正式登录
        </AccountLink>
      </AccountFrame>
    );
  }
  const section = typeof requestedSection === 'string' ? requestedSection : null;
  return (
    <AccountOverview
      actor={actor}
      account={state.account}
      workspaces={state.workspaces}
      canSignOut={canSignOut}
      initialSection={section}
    />
  );
}
