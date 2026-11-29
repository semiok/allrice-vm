# Controlled DSH patch

`layout-no-sidebar.patch` targets only `@deepseek-ai/dsh-client-ui-layout@0.2.1-rc.2`.
Its Web opt-in removes the 56px folded layout track from the usable frame
width and suppresses the inner sidebar contribution. The default attribute is
absent. The native right dock and overlay retain their original AppFrame.

pnpm applies the patch from the workspace lock. The manifest pins the exact
patch SHA-256 and the selected package manifest, Host entry and browser bytes.
Run `pnpm install --frozen-lockfile`, `pnpm dsh:verify` and `pnpm dsh-ui:verify`.
The employee profile stages those verified bytes as a browser layout
contribution; the sealed DSH execution installation is read-only.

At each DSH upgrade, retire this patch and profile contribution if the release
offers an equivalent Web opt-in. Otherwise re-review the change against the
new package, explicitly update the target, patch, inventory and both gates,
and rerun desktop/mobile Chromium with the opt-in both absent and present.
A patch or generation drift requires review before installation and release.
