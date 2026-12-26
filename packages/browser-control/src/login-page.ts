export type LoginGesture =
  { type: 'click'; x: number; y: number } | { type: 'enter' };

type LoginTarget = {
  pageUrl: string;
  formUrl: string | null;
  allowSpa: boolean;
  values: string[];
  overflow: boolean;
};

/** Used in Chromium. Arming runs in an isolated world and keeps the trusted
 * event flag there, away from page scripts. The DOM supplies hints, not authority. */
export function inspectLoginPage(
  gesture: LoginGesture | null,
  reportGesture?: () => void,
): {
  required: boolean;
  target?: LoginTarget;
} {
  const scopeSelector =
    'form,[role="form"],dialog,[role="dialog"],[aria-modal="true"],' +
    ':is(div,main,section,aside):is([class*="login" i],[id*="login" i],[class*="sign-in" i],[data-testid*="login" i])';
  const privateField =
    'input[type="password"]:not([autocomplete="new-password"]),input[autocomplete="one-time-code"]';
  const actionSelector =
    'button,input[type="submit"],input[type="button"],[role="button"]';
  const loginAction =
    /^(?:(?:立即|确认|继续|手机号|短信|验证码|密码|扫码|二维码|微信扫码)?登\s*[录錄入]|(?:sign[ -]?in|log[ -]?in)(?: with .+)?)$/i;
  const smsAction =
    /^(?:(?:获取|发送|重新获取|重新发送)\s*(?:短信)?验证码|(?:get|send|resend)\s+(?:(?:a|the)\s+)?(?:(?:sms|verification|login)\s+)?code)$/i;
  const loginHeading = /(?:登\s*[录錄入]|\bsign[ -]?in\b|\blog[ -]?in\b)/i;
  const scanHeading =
    /(?:扫码.{0,8}登[录錄入]|(?:二维码|二維碼)登[录錄入]|scan.{0,32}(?:sign[ -]?in|log[ -]?in))/i;

  function visible(el: Element) {
    return (
      !el.closest('[hidden],[aria-hidden="true"],[inert]') &&
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      el.getClientRects().length > 0
    );
  }
  function label(el: Element) {
    const reference = (el.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .map((id) => document.getElementById(id))
      .filter((item) => item && visible(item))
      .map((item) => item?.innerText)
      .join(' ');
    return (
      el.getAttribute('aria-label') ||
      reference ||
      (el instanceof HTMLInputElement
        ? el.getAttribute('value')
        : el instanceof HTMLElement
          ? el.innerText
          : el.textContent) ||
      el.getAttribute('title') ||
      ''
    )
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 120);
  }
  function fieldLabel(field: HTMLInputElement) {
    return [
      field.name,
      field.id,
      field.autocomplete,
      field.placeholder,
      field.getAttribute('aria-label'),
      ...Array.from(field.labels ?? [], (el) => el.textContent),
    ]
      .join(' ')
      .slice(0, 400);
  }
  function account(field: HTMLInputElement) {
    return (
      !['button', 'submit', 'search', 'password', 'hidden'].includes(
        field.type,
      ) &&
      !verification(field) &&
      (field.type === 'tel' ||
        /* r1-exempt(external-text): 识别第三方网页账号字段标签，真人权限单独核验 */
        /手机号|手機號|手机号码|电话号码|账号|帐号|帳號|邮箱|\b(?:phone|mobile|username|account|email|tel)\b/i.test(
          fieldLabel(field),
        ))
    );
  }
  function verification(field: HTMLInputElement) {
    return (
      ['text', 'number', 'tel', 'password'].includes(field.type) &&
      /* r1-exempt(external-text): 识别第三方网页验证码字段标签，作为登录界面证据 */
      /验证码|驗證碼|短信校验码|one-time-code|\botp\b|(?:sms|verification|login)[ _-]*(?:code|token)/i.test(
        fieldLabel(field),
      )
    );
  }
  const inputs = Array.from(
    document.querySelectorAll<HTMLInputElement>('input'),
  ).filter((field) => !field.disabled && visible(field));
  const privateFields = inputs.filter((field) => field.matches(privateField));
  const localScopes = new Set<Element>();
  for (const field of inputs) {
    if (!account(field) || field.form) continue;
    // Bind unlabeled markup to a nearby group of related controls. Keep
    // dedicated forms and dialogs independent of surrounding page content.
    let scope = field.parentElement;
    for (
      let depth = 0;
      scope && depth < 4;
      depth++, scope = scope.parentElement
    ) {
      if (scope === document.documentElement) break;
      if (scope.querySelectorAll('input,button,[role="button"]').length <= 12)
        localScopes.add(scope);
    }
  }

  function ownedField(
    scope: Element,
    field: HTMLInputElement | HTMLTextAreaElement,
  ) {
    return scope instanceof HTMLFormElement
      ? field.form === scope
      : !field.form && scope.contains(field);
  }
  function explicitQr(el: Element) {
    return (
      visible(el) &&
      /* r1-exempt(external-text): 识别第三方网页二维码的可访问名称 */
      scanHeading.test(el.getAttribute('alt') || label(el))
    );
  }
  const regions = new Map<Element, boolean>();
  function loginRegion(scope: Element) {
    const cached = regions.get(scope);
    if (cached !== undefined) return cached;
    const headings = [
      scope.getAttribute('aria-label') ?? '',
      scope.getAttribute('title') ?? '',
      ...Array.from(
        scope.querySelectorAll(
          'h1,h2,h3,h4,[role="heading"],legend,[class*="title" i]',
        ),
      )
        .filter(visible)
        .map(label),
    ];
    const buttons = Array.from(scope.querySelectorAll(actionSelector))
      .filter(
        (el) => !el.matches(':disabled,[aria-disabled="true"]') && visible(el),
      )
      .filter((el) => {
        const owner =
          el instanceof HTMLButtonElement || el instanceof HTMLInputElement
            ? el.form
            : el.closest('form');
        return scope instanceof HTMLFormElement ? owner === scope : !owner;
      });
    const loginContext =
      headings.some((heading) =>
        /* r1-exempt(external-text): 识别第三方网页登录区的可见标题 */
        loginHeading.test(heading),
      ) ||
      /(?:^|[\s_-])(?:login|sign-?in)(?:[\s_-]|$)/i.test(
        [
          scope.id,
          scope.getAttribute('class'),
          scope.getAttribute('data-testid'),
        ].join(' '),
      ) ||
      buttons.some((button) =>
        /* r1-exempt(external-text): 识别第三方网页的登录按钮标签 */
        loginAction.test(label(button)),
      );
    const fields = inputs.filter((field) => ownedField(scope, field));
    const sms =
      loginContext &&
      fields.some(account) &&
      (fields.some(verification) ||
        buttons.some((button) =>
          /* r1-exempt(external-text): 识别第三方网页的短信验证码按钮标签 */
          smsAction.test(label(button)),
        ));
    const qr =
      /* r1-exempt(external-text): 识别第三方网页局部区域的扫码登录说明 */
      (scanHeading.test(label(scope)) ||
        headings.some((caption) =>
          /* r1-exempt(external-text): 识别第三方网页的扫码登录标题 */
          scanHeading.test(caption),
        )) &&
      Array.from(
        scope.querySelectorAll(
          'img,canvas,svg,[role="img"],[class*="qrcode" i],[class*="qr-code" i]',
        ),
      ).some((el) => {
        if (!visible(el)) return false;
        const { width, height } = el.getBoundingClientRect();
        return (
          height >= 64 &&
          width >= 64 &&
          width / height < 1.35 &&
          height / width < 1.35
        );
      });
    const result =
      sms || qr || fields.some((field) => field.matches(privateField));
    regions.set(scope, result);
    return result;
  }

  if (!gesture) {
    function loginChoice(scope: Element) {
      const heading = [
        scope.getAttribute('aria-label') ?? '',
        ...Array.from(
          scope.querySelectorAll(
            'h1,h2,h3,h4,[role="heading"],[class*="title" i]',
          ),
        )
          .filter(visible)
          .map(label),
      ].some((caption) =>
        /* r1-exempt(external-text): 识别同一个第三方登录选择弹窗中的可见英文标题 */
        /^(?:log[ -]?in|sign[ -]?in|登[录錄入])$/i.test(caption),
      );
      return (
        heading &&
        Array.from(scope.querySelectorAll(actionSelector)).some(
          (button) =>
            !button.matches(':disabled,[aria-disabled="true"]') &&
            visible(button) &&
            /* r1-exempt(external-text): 识别第三方弹窗的登录方式，只用于检测登录墙 */
            /^(?:use phone or qr code|continue with (?:google|apple)|手机号或扫码登录)$/i.test(
              label(button),
            ),
        )
      );
    }
    return {
      required:
        privateFields.length > 0 ||
        Array.from(
          document.querySelectorAll('img[alt],[role="img"][aria-label]'),
        ).some(explicitQr) ||
        [...document.querySelectorAll(scopeSelector), ...localScopes].some(
          (scope) =>
            visible(scope) &&
            (loginRegion(scope) ||
              (scope.matches(scopeSelector) && loginChoice(scope))),
        ),
    };
  }

  const active =
    gesture.type === 'click'
      ? document.elementFromPoint(gesture.x, gesture.y)
      : document.activeElement;
  const button = active?.closest(actionSelector);
  const input =
    gesture.type === 'enter' &&
    active instanceof HTMLInputElement &&
    !button &&
    ['text', 'tel', 'email', 'number', 'password', 'search', 'url'].includes(
      active.type,
    )
      ? active
      : null;
  if (
    !active ||
    (!button && !input) ||
    !visible(button ?? active) ||
    (button ?? active).matches(':disabled,[aria-disabled="true"]')
  )
    return { required: false };

  const form =
    button instanceof HTMLButtonElement || button instanceof HTMLInputElement
      ? button.form
      : (input?.form ?? active.closest('form'));
  let scope: Element | null = form;
  if (!scope) {
    for (
      let parent = active.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (
        (localScopes.has(parent) || parent.matches(scopeSelector)) &&
        loginRegion(parent)
      ) {
        scope = parent;
        break;
      }
    }
  }
  if (!scope || !loginRegion(scope)) return { required: false };

  function submitControl(
    el: Element | null | undefined,
  ): el is HTMLButtonElement | HTMLInputElement {
    return (
      (el instanceof HTMLButtonElement || el instanceof HTMLInputElement) &&
      el.type === 'submit'
    );
  }
  const submitter = submitControl(button)
    ? button
    : input && form
      ? Array.from(form.elements).find(submitControl)
      : undefined;
  const buttonLabel = button ? label(button) : '';
  // r1-exempt(external-text): 识别真人已点击的第三方网页登录按钮类型
  const loginControl = loginAction.test(buttonLabel);
  // r1-exempt(external-text): 识别真人已点击的第三方网页验证码按钮类型
  const smsControl = smsAction.test(buttonLabel);
  const explicitAction = loginControl || smsControl;
  const implicitLogin =
    input &&
    (input.matches(privateField) || account(input) || verification(input));
  const allowSpa = Boolean(explicitAction || implicitLogin);
  const nativeCredential =
    form && privateFields.some((field) => field.form === form);
  const legacySubmit =
    nativeCredential &&
    /* r1-exempt(external-text): 识别第三方原生登录表单的提交按钮标签 */
    /^(?:continue|next|submit|ok|继续|下一步|提交|确认)?$/i.test(
      submitter ? label(submitter) : '',
    );
  let formUrl: string | null = null;
  if (
    form &&
    (submitControl(button) || input) &&
    (!submitter || !submitter.matches(':disabled,[aria-disabled="true"]')) &&
    (explicitAction || implicitLogin || legacySubmit) &&
    (
      submitter?.getAttribute('formmethod') ??
      Element.prototype.getAttribute.call(form, 'method') ??
      'get'
    ).toLowerCase() === 'post'
  ) {
    const action =
      submitter?.getAttribute('formaction') ??
      Element.prototype.getAttribute.call(form, 'action') ??
      location.href;
    if (URL.canParse(action, location.href)) {
      const address = new URL(action, location.href);
      address.hash = '';
      if (address.origin === location.origin && address.protocol === 'https:')
        formUrl = address.href;
    }
  }
  if (!allowSpa && !formUrl) return { required: false };

  // Use the form's actual fields, including collapsed steps and textarea
  // values. Their visibility matters for login detection, not for redaction.
  const fields = Array.from(
    form?.elements ?? scope.querySelectorAll('input,textarea'),
  ).filter(
    (field): field is HTMLInputElement | HTMLTextAreaElement =>
      ((field instanceof HTMLInputElement && field.type !== 'hidden') ||
        field instanceof HTMLTextAreaElement) &&
      ownedField(scope, field),
  );
  const state = {
    required: true,
    target: {
      pageUrl: location.href,
      formUrl,
      allowSpa,
      values: fields.slice(0, 128).map((field) => field.value.slice(0, 4097)),
      overflow: fields.length > 128,
    },
  };
  const listener = new AbortController();
  window.addEventListener(
    gesture.type === 'click' ? 'click' : 'keydown',
    (event) => {
      if (
        event.isTrusted &&
        event.target instanceof Element &&
        (button
          ? event.target.closest(actionSelector) === button
          : event.target === input) &&
        (gesture.type === 'click'
          ? event instanceof MouseEvent && event.button === 0
          : event instanceof KeyboardEvent && event.key === 'Enter')
      ) {
        reportGesture?.();
        listener.abort();
      }
    },
    { capture: true, signal: listener.signal },
  );
  setTimeout(() => listener.abort(), 4000);
  return state;
}

/** Limit SPA requests to an explicit authentication operation path. */
function localLoginPath(pathname: string) {
  const segments = pathname.toLowerCase().split('/').filter(Boolean);
  const end = segments.pop();
  if (!end || !/^[a-z0-9/_-]+$/i.test(pathname)) return false;
  if (
    /^(?:log[-_]?in|sign[-_]?in)(?:[-_](?:by[-_])?(?:code|sms|phone|password|qrcode|qr_code))?$/.test(
      end,
    )
  )
    return true;
  const auth =
    /^(?:log[-_]?in|sign[-_]?in|auth|oauth2?|sso|passport|authentication)$/;
  return (
    (auth.test(segments.at(-1) ?? '') &&
      /^(?:authorize|authenticate|token|callback|code|sms|otp|password|phone|credentials|verify|submit)$/.test(
        end,
      )) ||
    (segments.some((segment) => auth.test(segment)) &&
      /^(?:send|get|request|verify|validate|resend)[-_](?:sms[-_])?(?:code|otp)$/.test(
        end,
      ))
  );
}

export function delegatedLoginOrigin(pageOrigin: string) {
  return pageOrigin === 'https://www.xiaohongshu.com' ||
    pageOrigin === 'https://www.rednote.com'
    ? 'https://edith.xiaohongshu.com'
    : null;
}

export function spaLoginEndpoint(pageOrigin: string, url: URL) {
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.origin === pageOrigin && localLoginPath(url.pathname)) return true;
  // RedNote's public sign-in client delegates to this exact production host.
  // The send/verify/sign-in and QR endpoints do not cover its account writes.
  return (
    url.origin === delegatedLoginOrigin(pageOrigin) &&
    /^\/api\/sns\/web\/(?:v1\/login\/(?:send_code|check_code|code|qrcode\/(?:create|status))|v2\/login\/(?:send_code|code|security_code))$/.test(
      url.pathname,
    )
  );
}
