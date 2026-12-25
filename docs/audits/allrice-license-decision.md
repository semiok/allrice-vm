# AllRice license decision

**MET-314, phase 1.** The decision approved on 2026-12-22 applies the
[AllRice Commercial Proprietary License](../../LICENSE) to the AllRice material
covered by this revision. The private root package declares `UNLICENSED`.
See the [npm package metadata documentation](https://docs.npmjs.com/cli/v11/configuring-npm/package-json#license).

MET-40 adopted Apache-2.0 on 2026-08-05. Grants already made under that license
continue for the material as distributed under it. File- and bundle-level
licenses continue to apply to separately licensed material. The repository
visibility is public during phase 1, and GitHub's public repository terms
apply. [Apache-2.0 §2](https://www.apache.org/licenses/LICENSE-2.0)
[GitHub Terms of Service §D.5](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#5-license-grant-to-other-users)

## Attribution review

- Retain the existing [third-party notices](../../THIRD_PARTY_NOTICES.md) and
  the [full Apache-2.0 text](../../LICENSES/Apache-2.0.txt) for the Cline
  adapter and other applicable Apache-licensed material. Keep applicable
  copyright, patent and attribution notices and identify modified Apache
  files. Record the repository, revision, path, license and local changes for
  each upstream copy. [Apache-2.0 §4](https://www.apache.org/licenses/LICENSE-2.0)
- DeepSeek Harness source and package pins are tracked in the Web and Worker
  upstream ledgers. The Harness MIT notice and the LibreOffice Kit notices
  cover different components. LibreOffice Kit and the LibreOffice engine
  include MPL-2.0-covered files. Preserve their bundled notices and source
  availability for distribution. [MPL-2.0 §3](https://www.mozilla.org/en-US/MPL/2.0/)
- The checked-in Manrope subset ships with its OFL notice. The Worker image
  already copies Noto CJK and DejaVu copyright files to
  `/usr/share/licenses/allrice-fonts/`. [SIL OFL distribution FAQ](https://openfontlicense.org/ofl-faq/)
- Skill provenance and original license texts remain in the
  [vocational](../../skills/vocational/SOURCES-LICENSES.tsv) and
  [materials](../../skills/industry/materials-phase1/SOURCES-LICENSES.tsv)
  inventories and the corresponding bundle references.

The locked macOS ARM64 production inventory was checked with
`pnpm licenses list --prod --json`. Most packages declare permissive terms.
`dompurify` and `jszip` have a permissive licensing option. The installed
`buffers@0.1.1` tarball lacks license metadata, so its MIT attribution is
included separately. `caniuse-lite` is CC BY 4.0. Optional platform
`@img/sharp-libvips-*` packages use LGPL-3.0-or-later. Preserve the actual
package license files and apply the associated source availability and
redistribution obligations to shipped binaries, including platform variants.
[Debian buffers copyright record](https://sources.debian.org/copyright/license/node-buffers/0.1.1-2/)
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
[LGPL 3.0](https://www.gnu.org/licenses/lgpl-3.0.en.html)

MET-314 tracks private-repository and customer-appliance releases separately.
A distribution audit for those releases must use their actual platform
artifacts, including native binaries and staged third-party license materials.
