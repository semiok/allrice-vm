export type LoginGesture =
  { type: 'click'; x: number; y: number } | { type: 'enter' };

type LoginTarget = {
  pageUrl: string;
  formUrl: string | null;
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
    'input[type="password"],input[autocomplete="one-time-code"]';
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
        /手机号|手機號|手机号码|电话号码|账号|帐号|帳號|邮箱|\b(?:phone|mobile|username|account|email|tel)\b/i.test(
          fieldLabel(field),
        ))
    );
  }
  function verification(field: HTMLInputElement) {
    return (
      ['text', 'number', 'tel', 'password'].includes(field.type) &&
      /验证码|驗證碼|短信校验码|one-time-code|\botp\b|(?:sms|verification|login)[ _-]*(?:code|token)/i.test(
        fieldLabel(field),
      )
    );
  }
  function controls(scope: Element) {
    return Array.from(scope.querySelectorAll(actionSelector)).filter(
      (el) => !el.matches(':disabled,[aria-disabled="true"]') && visible(el),
    );
  }

  const inputs = Array.from(
    document.querySelectorAll<HTMLInputElement>('input'),
  ).filter((field) => !field.disabled && visible(field));
  const privateFields = inputs.filter((field) => field.matches(privateField));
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
    // A general QR code (share, payment, app download) does not signal login.
    const qr =
      (scanHeading.test(label(scope)) ||
        headings.some((caption) => scanHeading.test(caption)) ||
        Array.from(scope.querySelectorAll('img[alt],[role="img"][aria-label]'))
          .filter(visible)
          .some((el) =>
            scanHeading.test(el.getAttribute('alt') ?? label(el)),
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
    const buttons = controls(scope);
    const loginContext =
      headings.some((heading) => loginHeading.test(heading)) ||
      /(?:^|[\s_-])(?:login|sign-?in)(?:[\s_-]|$)/i.test(
        [
          scope.id,
          scope.getAttribute('class'),
          scope.getAttribute('data-testid'),
        ].join(' '),
      ) ||
      buttons.some((button) => loginAction.test(label(button)));
    const fields = inputs.filter((field) => scope.contains(field));
    const sms =
      loginContext &&
      fields.some(account) &&
      (fields.some(verification) ||
        buttons.some((button) => smsAction.test(label(button))));
    const result =
      qr || sms || privateFields.some((field) => scope.contains(field));
    regions.set(scope, result);
    return result;
  }

  if (!gesture) {
    return {
      required:
        privateFields.length > 0 ||
        Array.from(document.querySelectorAll(scopeSelector)).some(
          (scope) => visible(scope) && loginRegion(scope),
        ),
    };
  }

  const active =
    gesture.type === 'click'
      ? document.elementFromPoint(gesture.x, gesture.y)
      : document.activeElement;
  const button = active?.closest(actionSelector);
  const input =
    gesture.type === 'enter' && active instanceof HTMLInputElement && !button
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
      : input?.form;
  const formSubmit =
    !!form &&
    (button instanceof HTMLButtonElement || button instanceof HTMLInputElement
      ? button.type === 'submit'
      : Boolean(input));
  let scope: Element | null = active.closest(scopeSelector);
  while (scope && !loginRegion(scope))
    scope = scope.parentElement?.closest(scopeSelector) ?? null;
  if (!scope && form && loginRegion(form)) scope = form;
  if (!scope) return { required: false };

  const explicitAction =
    button &&
    (loginAction.test(label(button)) || smsAction.test(label(button)));
  const implicitLogin =
    input &&
    (input.matches(privateField) || account(input) || verification(input));
  if (!explicitAction && !implicitLogin) return { required: false };

  let formUrl: string | null = null;
  if (formSubmit && form) {
    const action = button?.getAttribute('formaction') ?? form.action;
    if (URL.canParse(action, location.href)) {
      const address = new URL(action, location.href);
      if (address.origin === location.origin && address.protocol === 'https:')
        formUrl = address.href;
    }
  }
  const fields = inputs.filter(
    (field) => scope.contains(field) || (form && field.form === form),
  );
  const state = {
    required: true,
    target: {
      pageUrl: location.href,
      formUrl,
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

export function spaLoginEndpoint(pageOrigin: string, url: URL) {
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.origin === pageOrigin && localLoginPath(url.pathname)) return true;
  // RedNote's public sign-in client delegates to this exact production host.
  // The send/verify/sign-in and QR endpoints do not cover its account writes.
  return (
    (pageOrigin === 'https://www.xiaohongshu.com' ||
      pageOrigin === 'https://www.rednote.com') &&
    url.origin === 'https://edith.xiaohongshu.com' &&
    /^\/api\/sns\/web\/(?:v1\/login\/(?:send_code|check_code|code|qrcode\/(?:create|status))|v2\/login\/(?:send_code|code|security_code))$/.test(
      url.pathname,
    )
  );
}
