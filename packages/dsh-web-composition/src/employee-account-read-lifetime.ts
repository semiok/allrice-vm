/** Cache identity belongs to the admitted root and grant, never the focused tab. */
export function createAccountReadLifetime(active: AbortSignal) {
  const scopedReads = new WeakMap<
    AbortSignal,
    WeakMap<
      AbortSignal,
      {
        admitted: AbortSignal;
        brandAuthority?: AbortSignal;
        lifetime: AbortSignal;
      }
    >
  >();

  return (
    rootAnchor: AbortSignal,
    authority: AbortSignal,
    admitted: AbortSignal,
    brandAuthority?: AbortSignal,
  ) => {
    let byGrant = scopedReads.get(rootAnchor);
    if (!byGrant) {
      byGrant = new WeakMap();
      scopedReads.set(rootAnchor, byGrant);
    }
    let grant = byGrant.get(authority);
    if (
      grant?.admitted !== admitted ||
      grant?.brandAuthority !== brandAuthority
    ) {
      grant = {
        admitted,
        brandAuthority,
        lifetime: AbortSignal.any([
          active,
          rootAnchor,
          authority,
          admitted,
          ...(brandAuthority ? [brandAuthority] : []),
        ]),
      };
      byGrant.set(authority, grant);
    }

    return grant.lifetime;
  };
}
