// Server-only builder for the zero-dependency first-paint login fallback script.
// Emits raw browser JavaScript directly so bundlers/transpilers (esbuild, tsx,
// SWC) can never inject runtime helpers like `__name` into the inline script.

export const LOGIN_FALLBACK_TIMEOUT_MS = 2500;

export interface LoginFallbackEntryConfig {
  employee: boolean;
  employeeHost: string;
  adminHost: string;
}

export interface LoginFallbackOptions {
  bootstrap?: { username: string; homePath: string };
  entry?: LoginFallbackEntryConfig;
  timeoutMs?: number;
}

export interface LoginFallbackSettledResult {
  ok: boolean;
  error?: string;
}

export interface LoginFallbackHandoffState {
  activated: boolean;
  showPassword: boolean;
  inFlight: boolean;
  completed: boolean;
  error: string;
  onSettled: (
    listener: (result: LoginFallbackSettledResult) => void,
  ) => () => void;
}

export interface LoginFallbackController {
  handoff: () => LoginFallbackHandoffState;
}

export type LoginFormElementWithFallback = HTMLFormElement & {
  __allriceLoginFallback?: LoginFallbackController;
};

interface SerializedFallbackConfig {
  /** Whether server bootstrap credentials force username-only payload. */
  b: boolean;
  /** Whether this host is the employee entry (forbids /runtime-console redirect). */
  e: boolean;
  /** Employee portal authority for wrong-entry copy. */
  eh: string;
  /** Admin portal authority for wrong-entry copy. */
  ah: string;
  /** Default home path when API response omits homePath. */
  h: string;
  /** Timeout in milliseconds before activating slow-hydration fallback. */
  t: number;
}

// Compact zero-dependency runtime (~2.1 KB brotli / ~2.6 KB gzip) with 1:1
// parity against `loginDestination`, `safeNavigationQuery`, and `loginFailure`.
const FALLBACK_RUNTIME_SOURCE = [
  '(c=>{',
  'let d=document,w=window,l=location,U=URL,P=URLSearchParams,f=d.querySelector("form[data-allrice-login-form]");',
  'if(!f||f.__allriceLoginFallback)return;',
  'let Q=s=>f.querySelector(s),sb=Q(\'button[type="submit"]\');',
  'if(!sb)return;',
  'let A=(e,k,v)=>e&&(v==null?e.removeAttribute(k):e.setAttribute(k,v)),',
  'L=(e,t,fn,o,r)=>e&&e[(r?"remove":"add")+"EventListener"](t,fn,o),',
  'H=(e,h)=>A(e,"display",h?"none":null),',
  'B="data-allrice-login-fallback",N="/_next/static/",K="ChunkLoadError",',
  'lb=Q("[data-lf=label]"),ar=Q("[data-lf=arrow]"),pi=Q(\'input[name="password"]\'),',
  'pt=Q(".auth-password-toggle"),ps=Q("[data-lf=slash]"),er=Q("[data-lf=err]"),',
  'st=Q("[data-lf=status]"),ms=Q("[data-lf=msg]"),rb=Q("[data-lf=reload]"),',
  'hy=0,md="",pn=0,dn=0,sp=0,et="",ls=[],tm=0,un="暂时登录不了，请稍后再试。",',
  'pr=/^\\/(chatflow|runtime-console|workspace|employees|automation)(\\/|$)/,',
  'sr=/^\\/r\\/[A-Za-z0-9_-]{22}$/,',
  'xr=/^(?:password|pass|pwd|token|session_?token|access_?token|refresh_?token|id_?token|authorization|cookie|allrice_session|api_?key|secret)$/i,',
  'ip=p=>pr.test(p)||sr.test(p),',
  'sq=u=>{let p=new P(u.search);for(let k of[...p.keys()])if(xr.test(k))p.delete(k);let n=p.get("next");if(n){try{let t=new U(n,u.origin);if(t.origin!==u.origin||!ip(t.pathname))p.delete("next");else{t.searchParams.delete("next");p.set("next",t.pathname+sq(t))}}catch{p.delete("next")}}let s=p.toString();return s?"?"+s:""},',
  'go=(n,fb)=>{if(!n)return fb;try{let t=new U(n,l.origin);if(t.origin===l.origin&&!(c.e&&/^\\/runtime-console(\\/|$)/.test(t.pathname))&&ip(t.pathname))return t.pathname+sq(t)}catch{}return fb},',
  'fc=(s,k)=>s===403&&k==="AUTHORIZATION_DENIED"?"此账号无法登录这个入口。管理员请从 "+c.ah+" 登录；员工请从 "+c.eh+" 登录。":(s===401&&k==="AUTHENTICATION_REQUIRED")||(s===400&&k==="VALIDATION_FAILED")?"账号或密码不对，请检查后重新输入。":s===429?"尝试次数太多，请稍后再试。":un,',
  'sy=()=>{let b=!!(pn||dn);sb.disabled=b;if(lb)lb.textContent=b?"登录中…":"登录";H(ar,b)},',
  'se=t=>{et=t;if(er){er.textContent=t||" ";er.hidden=!t}},',
  'nf=r=>{for(let fn of[...ls])fn(r)},',
  'ff=t=>{pn=0;dn=0;et=t;if(hy){nf({ok:false,error:t});return}se(t);sy()},',
  'op=()=>{if(hy||!md||!pi||!pt)return;sp=!sp;pi.type=sp?"text":"password";A(pt,"aria-label",sp?"隐藏密码":"显示密码");A(pt,"aria-pressed",sp?"true":"false");H(ps,!sp)},',
  'rl=()=>l.reload(),',
  'os=ev=>{if(hy)return;ev.preventDefault();if(!md||pn||dn)return;pn=1;sy();se("");let fd=new FormData(f),ac=String(fd.get("username")||"").trim(),pw=fd.get("password");fetch("/api/v1/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(!c.b&&ac.includes("@")?{email:ac,password:pw}:{username:ac,password:pw})}).then(r=>r.ok?r.json().then(j=>{let dst=go(new P(l.search).get("next"),go(j&&typeof j.homePath==="string"?j.homePath:"",c.h));dn=1;pn=0;try{let k="allrice:auth-authority",t=Date.now(),m=JSON.stringify({epoch:t+"-"+Math.random(),kind:"login",sourceId:"fb",at:t});if(w.BroadcastChannel){let b=new w.BroadcastChannel(k);b.postMessage(m);b.close()}w.localStorage?.setItem(k+":epoch",m)}catch{}l.assign(dst);nf({ok:true})}).catch(()=>ff(un)):r.json().catch(()=>null).then(j=>ff(fc(r.status,j&&j.error&&j.error.code)))).catch(()=>ff(un))},',
  'hn=()=>!!d.querySelector(\'script[src*="/_next/static/"],link[href*="/_next/static/"]\'),',
  'ic=r=>{if(!r)return 0;try{let u=new U(r,l.href);return u.origin===l.origin&&(u.pathname.startsWith(N)||(!hn()&&u.pathname!==l.pathname))}catch{return 0}},',
  'ac=m=>{if(hy||md==="degraded"||md===m)return;let first=!md;md=m;if(tm){clearTimeout(tm);tm=0}A(f,B,m);if(first){sy();L(f,"submit",os);L(pt,"click",op);L(rb,"click",rl)}if(st&&ms){A(st,"data-state",m);ms.textContent=m==="degraded"?"部分页面资源加载失败，你仍可直接登录，或刷新页面重试。":"页面脚本加载较慢，已启用快速登录。";st.hidden=false}},',
  'oe=ev=>{if(hy)return;let t=ev&&ev.target;if(t&&t.tagName==="SCRIPT"){if(ic(t.getAttribute("src")||t.src))ac("degraded");return}if(t&&t.tagName==="LINK"&&t.as==="script"){if(ic(t.getAttribute("href")||t.href))ac("degraded");return}if((ev&&ev.error&&ev.error.name===K)||(ev&&ic(ev.filename)))ac("degraded")},',
  'oj=ev=>{if(!hy&&ev&&ev.reason&&ev.reason.name===K)ac("degraded")},',
  'sub=fn=>{ls.push(fn);return()=>{let i=ls.indexOf(fn);if(i>=0)ls.splice(i,1)}},',
  'ho=()=>{if(!hy){hy=1;if(tm){clearTimeout(tm);tm=0}L(w,"error",oe,true,1);L(w,"unhandledrejection",oj,0,1);L(f,"submit",os,0,1);L(pt,"click",op,0,1);L(rb,"click",rl,0,1);A(f,B,null);if(st){st.hidden=true;A(st,"data-state",null)}if(ms)ms.textContent=" "}return{activated:!!md,showPassword:!!sp,inFlight:!!pn,completed:!!dn,error:et,onSettled:sub}};',
  'f.__allriceLoginFallback={handoff:ho};',
  'L(w,"error",oe,true);L(w,"unhandledrejection",oj);',
  'if(typeof performance!=="undefined"&&performance.getEntriesByType)for(let x of performance.getEntriesByType("resource"))if(x&&(x.initiatorType==="script"||(x.initiatorType==="link"&&/\\.m?js(?:\\?|$)/.test(x.name)))&&x.responseStatus>=400&&ic(x.name)){ac("degraded");break}',
  'if(!md)tm=w.setTimeout(()=>ac("slow"),c.t);',
  '})',
].join('');

function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildLoginFallbackScript(
  options: LoginFallbackOptions = {},
): string {
  const entry = options.entry ?? {
    employee: true,
    employeeHost: 'allrice.bplabs.xyz',
    adminHost: 'allrice-admin.bplabs.xyz',
  };
  const config: SerializedFallbackConfig = {
    b: Boolean(options.bootstrap),
    e: entry.employee,
    eh: entry.employeeHost,
    ah: entry.adminHost,
    h: options.bootstrap?.homePath ?? '/chatflow/4.0',
    t:
      typeof options.timeoutMs === 'number' && options.timeoutMs >= 0
        ? options.timeoutMs
        : LOGIN_FALLBACK_TIMEOUT_MS,
  };
  return `${FALLBACK_RUNTIME_SOURCE}(${serializeForInlineScript(config)});`;
}
