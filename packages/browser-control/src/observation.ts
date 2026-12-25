// This callback runs in Chromium. Return only bounded control metadata to Node.
export function snapshotControls({
  controls: handles,
  limit,
  padding,
}: {
  controls: Node[];
  limit: number;
  padding: number;
}) {
  function visible(el: Element): boolean {
    const style = getComputedStyle(el);
    if (style.display === 'contents') {
      return Array.from(el.childNodes).some((child) => {
        if (child instanceof Element) return visible(child);
        if (child.nodeType !== Node.TEXT_NODE || style.visibility !== 'visible')
          return false;
        const range = document.createRange();
        range.selectNode(child);
        const box = range.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      });
    }
    if (!el.checkVisibility({ visibilityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }
  const controls = [];
  for (const [index, el] of handles.entries()) {
    if (!(el instanceof Element) || !el.isConnected) return null;
    if (controls.length >= limit || !visible(el)) continue;
    const tag = el.tagName.toLowerCase() as
      'a' | 'button' | 'input' | 'textarea' | 'select';
    const inputType = (el.getAttribute('type') ?? '')
      .toLowerCase()
      .slice(0, 40);
    const hint = [
      el.getAttribute('name'),
      el.getAttribute('autocomplete'),
      el.getAttribute('aria-label'),
    ].join(' ');
    const sensitive =
      inputType === 'password' ||
      /password|passwd|secret|token|otp|one.time|verification|credential/i.test(
        hint,
      );
    // Use the document's accessible control names, including ordinary HTML
    // labels. Do not make models rewrite correct forms with extra aria-labels.
    // A label/reference can contain private descendants or input initial text.
    // Apply the page summary's exclusions before exposing it as a control name.
    const safeText = (element: Element | null) => {
      if (!element) return '';
      const walker = element.ownerDocument.createTreeWalker(
        element,
        NodeFilter.SHOW_TEXT,
      );
      let text = '',
        visited = 0,
        node: Node | null;
      while (
        (node = walker.nextNode()) &&
        visited++ < 10000 &&
        text.length < 200 + padding
      ) {
        if (
          node.parentElement?.closest(
            'script,style,textarea,input,[hidden],[aria-hidden="true"],[data-private]',
          )
        )
          continue;
        let visible = true;
        for (let p = node.parentElement; p; p = p.parentElement) {
          const style = getComputedStyle(p);
          if (style.display === 'none' || style.visibility === 'hidden') {
            visible = false;
            break;
          }
        }
        if (visible)
          text += (node.nodeValue ?? '').slice(0, 200 + padding - text.length);
      }
      return text.trim();
    };
    const labelledBy = (el.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => safeText(el.ownerDocument.getElementById(id)))
      .filter(Boolean)
      .join(' ');
    const labels =
      'labels' in el
        ? Array.from((el as HTMLInputElement).labels ?? [])
            .map((label) => safeText(label))
            .filter(Boolean)
            .join(' ')
        : '';
    controls.push({
      index,
      tag,
      inputType,
      sensitive,
      label: (
        labelledBy ||
        el.getAttribute('aria-label') ||
        labels ||
        el.getAttribute('placeholder') ||
        (tag === 'input' ? '' : safeText(el)) ||
        tag
      ).slice(0, 200 + padding),
    });
  }
  const body = document.body;
  let text = '';
  if (body) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    let visited = 0;
    while (
      (node = walker.nextNode()) &&
      visited++ < 10000 &&
      text.length < 12000 + padding
    ) {
      if (
        node.parentElement?.closest(
          'script,style,textarea,input,[hidden],[aria-hidden="true"],[data-private]',
        )
      )
        continue;
      text += (node.nodeValue ?? '').slice(0, 12000 + padding - text.length);
    }
  }
  return {
    controls,
    summary: { title: document.title.slice(0, 200 + padding), text },
  };
}
