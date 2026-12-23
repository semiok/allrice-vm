import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-client-locale/client';
import {
  employeeColorPalette,
  resolveEmployeeAccent,
} from '@allrice/contracts';
import logo from '../../../apps/web/public/brand/allrice-icon-v1.svg';
import {
  employeeChoice,
  sessionEmployeeKey,
} from '../../../apps/web/app/chatflow/employee-instances';
import { bindEmployeeChatAvatar } from './employee-chat-avatar';
import './employee-brand.css';

const brand = '@allrice/dsh-web-composition/employee-brand';

const allriceChinese = {
  id: 'zh-x-allrice',
  label: '简体中文（AllRice）',
  sessionInUse: '当前对话正在另一个工作台中使用。请关闭那个工作台后重试。',
  browserSelf: '不能在工作台的内嵌浏览器中打开当前应用。',
  modelAccount: '模型服务账号',
  officeUnavailable: 'Office 文档暂时无法预览。请联系管理员。',
  chat: {
    'chat.deepDiving': '思考中',
    'chat.deepDivingFor': '思考中，用时 {duration} ···',
    'message.failure.accountSignedOut': '模型服务账号已退出，本次任务已停止。',
    'message.failure.accountSignInRequired': '模型服务尚未连接，请联系管理员。',
    'message.failure.interrupted':
      '工作台在本轮完成前停止。重新打开后，本轮已结束，未完成的工具结果未知。',
  },
} as const;

function EmployeeHero() {
  return (
    <span data-allrice-hero-brand>
      <img src={logo} alt="" width={36} height={36} />
      <span data-allrice-hero-copy>
        <span data-allrice-hero-name>
          AllRice <span data-allrice-preview-badge>预览版</span>
        </span>
        <span data-allrice-hero-slogan>Do it right. Make it nice.</span>
      </span>
    </span>
  );
}

function bindAccent(ctx: Context) {
  const port = ctx.allriceEmployeeSidebar;
  let previous: string | undefined;
  let release: (() => void) | undefined;
  const update = () => {
    const tree = port.getSnapshot()?.tree;
    const session =
      tree?.sessions.find((item) => item.id === tree.activeId) ??
      tree?.workspace.sessions.find((item) => item.id === tree.activeId);
    const employee = document.documentElement.hasAttribute(
      'data-allrice-outer-sidebar',
    )
      ? tree?.workspace.employees[0]
      : tree?.activeEmployeeAssignmentId
        ? employeeChoice(tree.workspace, tree.activeEmployeeAssignmentId)
        : tree && session
          ? employeeChoice(tree.workspace, sessionEmployeeKey(session))
          : undefined;
    const manifest = employee?.currentVersion.manifest;
    const accent = resolveEmployeeAccent(
      manifest?.name ?? session?.employeeName ?? '',
      manifest?.appearance?.accentColor,
    );
    const color = employeeColorPalette[accent].value;
    if (color === previous) return;
    release?.();
    previous = color;
    // rc.2 draws white composer glyphs. Darken the saved color for the button
    // while keeping a much lighter tint on the dark-mode running label.
    const userBubble = {
      light: `color-mix(in srgb, ${color} 12%, var(--dsw-static-neutral-bluish-00))`,
      dark: `color-mix(in srgb, ${color} 14%, var(--dsw-static-neutral-bluish-850))`,
    };
    release = ctx.theme.overrideTokens(brand, {
      '--dsw-specific-bubble': userBubble,
      '--ar-user-message-bubble': userBubble,
      '--dsw-alias-button-info-fill': {
        light: `color-mix(in srgb, ${color} 54%, black)`,
        dark: `color-mix(in srgb, ${color} 54%, black)`,
      },
      '--dsw-alias-button-info-hover': {
        light: `color-mix(in srgb, ${color} 46%, black)`,
        dark: `color-mix(in srgb, ${color} 46%, black)`,
      },
      '--dsw-alias-label-deep-diving': {
        light: `color-mix(in srgb, ${color} 54%, black)`,
        dark: `color-mix(in srgb, ${color} 70%, white)`,
      },
      '--dsw-alias-label-shimmer': {
        light: `color-mix(in srgb, ${color} 72%, black)`,
        dark: `color-mix(in srgb, ${color} 35%, white)`,
      },
      '--dsw-alias-label-deep-diving-shimmer': {
        light: `color-mix(in srgb, ${color} 72%, black)`,
        dark: `color-mix(in srgb, ${color} 35%, white)`,
      },
    });
  };
  update();
  const unsubscribe = port.subscribe(update);
  return () => {
    unsubscribe();
    release?.();
  };
}

/** Presentation for the sealed employee Web profile. The native shell
 * retains its composer, session ownership, settings and accessibility. */
export function apply(ctx: Context) {
  ctx.effect(() => {
    const root = document.documentElement;
    root.classList.add('allrice-employee-profile');
    return () => root.classList.remove('allrice-employee-profile');
  });
  const hero = 'conversation.hero.brand.mark';
  ctx.slots.inject(hero, () =>
    ctx.slots.register({ name: hero, priority: -100 }, EmployeeHero),
  );
  const workspace = 'conversation.hero.workspace';
  ctx.slots.inject(workspace, () =>
    ctx.slots.register({ name: workspace, priority: -100 }, () => (
      <span hidden data-allrice-managed-workspace />
    )),
  );
  for (const [name, id] of [
    ['settings.general.item', 'language'],
    ['settings.general.group', 'updates'],
  ] as const)
    ctx.slots.inject(name, () =>
      ctx.slots.register({ name, id, priority: -100 }, () => null),
    );

  ctx.inject(['locale', 'configForms'], (scope) => {
    scope.effect(() => {
      const locale = scope.locale;
      const form = scope.configForms.get<{ preference?: string }>('locale');
      const pack = allriceChinese;
      const dispose = [
        locale.register('chat', pack.id, pack.chat),
        locale.register('deliverables', pack.id, {
          'presented.unavailable': '',
        }),
        locale.register('conversation', pack.id, {
          'hero.headline': '',
          'hero.preview': '',
          'placeholder.hero': '发消息或创建任务, / 调用指令, @ 文件或员工',
          'error.sessionInUse': pack.sessionInUse,
        }),
        locale.register('model', pack.id, {
          'provider.account': pack.modelAccount,
          'error.sessionInUse': pack.sessionInUse,
        }),
        locale.register('sidebarBrowser', pack.id, {
          'error.application-origin': pack.browserSelf,
        }),
        locale.register('sidebarOffice', pack.id, {
          unavailable: pack.officeUnavailable,
        }),
        locale.addLanguage({ id: pack.id, label: pack.label, fallback: 'zh' }),
      ];
      const selectChinese = () => {
        if (locale.getSnapshot().active !== pack.id) locale.setLocale(pack.id);
      };
      // Native settings can arrive after the browser language or change on
      // reconnect. Reapply the workbench locale after each native adoption.
      const unsubscribe = form.subscribe(selectChinese);
      selectChinese();
      return () => {
        unsubscribe();
        dispose.reverse().forEach((remove) => remove());
      };
    }, 'AllRice employee language pack');
  });
  ctx.inject(['allriceEmployeeSidebar'], (scope) => {
    scope.effect(() => bindAccent(scope), 'AllRice current employee accent');
  });
  ctx.inject(['allriceEmployeeSidebar', 'slots'], (scope) => {
    bindEmployeeChatAvatar(scope);
  });

  ctx.effect(() => {
    const title = document.querySelector?.('title');
    if (!title) return () => {};
    // rc.2's native layout has no product-title input. Preserve its session
    // title and replace only its own suffix in this document.
    const update = () => {
      const current = document.title;
      const suffix = ' — DeepSeek Harness';
      if (current === 'DeepSeek Harness') document.title = 'AllRice';
      else if (current.endsWith(suffix))
        document.title = `${current.slice(0, -suffix.length)} — AllRice`;
    };
    const observer = new MutationObserver(update);
    observer.observe(title, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    update();
    return () => observer.disconnect();
  }, 'AllRice employee document title');
}
