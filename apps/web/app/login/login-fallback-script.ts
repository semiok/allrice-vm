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
  retry: (account: string) => Promise<boolean | undefined>;
}

export type LoginFormElementWithFallback = HTMLFormElement & {
  __allriceLoginFallback?: LoginFallbackController;
};

interface SerializedFallbackConfig {
  /** Whether server bootstrap credentials force username-only payload. */
  b: boolean;
  /** Whether this host is the employee entry (forbids /runtime-console redirect). */
  e: boolean;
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
  'hy=0,md="",pn=0,dn=0,sp=0,et="",ls=[],tm=0,R,D=k=>JSON.parse(f.getAttribute("data-lf-"+k)),C=D("copy"),',
  'un=C[0],Y=D("storage"),id=new RegExp(Y[6],"i"),',
  '[pr,sr,xr]=D("nav").map((s,i)=>new RegExp(s,i===2?"i":"")),',
  'ip=p=>p==="/"||pr.test(p)||sr.test(p),',
  'sq=u=>{let p=new P(u.search);for(let k of[...p.keys()])if(xr.test(k))p.delete(k);let n=p.get("next");if(n){try{let t=new U(n,u.origin);if(t.origin!==u.origin||!ip(t.pathname))p.delete("next");else{t.searchParams.delete("next");p.set("next",t.pathname+sq(t))}}catch{p.delete("next")}}let s=p.toString();return s?"?"+s:""},',
  'go=(n,fb,e)=>{if(n)try{let t=new U(n,l.origin),p=t.pathname;if(t.origin===l.origin&&ip(p)&&(e?!/^\\/runtime-console(\\/|$)/.test(p):p!=="/"))return p+sq(t)}catch{}return fb},',
  'fc=(s,k)=>C[s===429?3:C[10][s+":"+k]||0],',
  'sy=()=>{let b=!!(pn||dn);sb.disabled=b;if(lb)lb.textContent=C[b?4:5];H(ar,b)},',
  'se=t=>{et=t;if(er){er.textContent=t||" ";er.hidden=!t}},',
  'nf=r=>{for(let fn of[...ls])fn(r)},',
  'ff=t=>{pn=dn=0;if(hy){et=t;nf({ok:false,error:t});return}se(t);sy()},',
  'op=()=>{if(hy||!md||!pi||!pt)return;sp=!sp;pi.type=sp?"text":"password";A(pt,"aria-label",C[sp?6:7]);A(pt,"aria-pressed",sp?"true":"false");H(ps,!sp)},',
  'rl=()=>l.reload(),',
  // Remove only the revoked login's session data and committed attachments.
  'cl=async r=>{let [k,v,c,g,b,a]=Y,p=k+":"+r+":",old,own=x=>x?.loginSessionId?.toLowerCase()===r;',
  'try{let x=JSON.parse(w.sessionStorage.getItem(v));if(own(x)&&id.test(x.id))old=v+":"+x.id}catch{}',
  'if(w.indexedDB)await new Promise((ok,no)=>{let q=w.indexedDB.open(b,1);q.onupgradeneeded=()=>q.result.createObjectStore(a);q.onerror=q.onblocked=no;q.onsuccess=()=>{let d=q.result;try{let t=d.transaction(a,"readwrite"),s=t.objectStore(a);t.oncomplete=()=>{d.close();ok()};t.onabort=()=>{d.close();no()};s.delete(w.IDBKeyRange.bound(p,p+"\\uffff"));if(old)s.delete(old)}catch{d.close();no()}}});',
  'let s;try{s=w.sessionStorage}catch{}if(!s)return;g+=r+"/";',
  'for(let i=s.length;i--;){let n=s.key(i);if(n?.startsWith(g))s.removeItem(n)}',
  'for(let n of[k,v,c]){let x;try{x=JSON.parse(s.getItem(n))}catch{continue}if(Array.isArray(x)&&n===k){let keep=x.filter(y=>!own(y));if(keep.length)s.setItem(n,JSON.stringify(keep));else s.removeItem(n)}else if(own(x))s.removeItem(n)}},',
  'T=async a=>{if(!R)return;let [u,dst,r]=R;if(r)await cl(r);R=null;if(a!==u)return;dn=1;pn=0;l.assign(dst);nf({ok:true});return true},',
  'os=async ev=>{if(hy)return;ev.preventDefault();if(!md||pn||dn)return;pn=1;sy();se("");try{let fd=new FormData(f),ac=(fd.get("username")||"").trim();if(await T(ac))return;let r=await fetch("/api/v1/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({[!c.b&&ac.includes("@")?"email":"username"]:ac,password:fd.get("password")})});if(!r.ok)return ff(fc(r.status,(await r.json().catch(()=>null))?.error?.code));let j=await r.json(),h=j?.homePath,e=c.e||h==="/";let dst=go(new P(l.search).get("next"),go(h,c.h,e),e),revoked=id.test(j?.revoked)?j.revoked.toLowerCase():void 0;try{let k=Y[7],m=JSON.stringify({epoch:Math.random()+"",kind:"login",sourceId:"fb",revoked});try{w.localStorage.setItem(k+":"+(revoked||"epoch"),m)}catch{}if(w.BroadcastChannel){let b=new w.BroadcastChannel(k);b.postMessage(m);b.close()}}catch{}R=[ac,dst,revoked];await T(ac)}catch{ff(un)}},',
  'hn=()=>!!d.querySelector(\'script[src*="/_next/static/"],link[href*="/_next/static/"]\'),',
  'ic=r=>{if(!r)return 0;try{let u=new U(r,l.href);return u.origin===l.origin&&(u.pathname.startsWith(N)||(!hn()&&u.pathname!==l.pathname))}catch{return 0}},',
  'ac=m=>{if(hy||md==="degraded"||md===m)return;let first=!md;md=m;if(tm){clearTimeout(tm);tm=0}A(f,B,m);if(first){sy();L(f,"submit",os);L(pt,"click",op);L(rb,"click",rl)}if(st&&ms){A(st,"data-state",m);ms.textContent=C[m==="degraded"?8:9];st.hidden=false}},',
  'oe=ev=>{if(hy)return;let t=ev&&ev.target;if(t&&t.tagName==="SCRIPT"){if(ic(t.getAttribute("src")||t.src))ac("degraded");return}if(t&&t.tagName==="LINK"&&t.as==="script"){if(ic(t.getAttribute("href")||t.href))ac("degraded");return}if((ev&&ev.error&&ev.error.name===K)||(ev&&ic(ev.filename)))ac("degraded")},',
  'oj=ev=>{if(!hy&&ev?.reason?.name===K)ac("degraded")},',
  'sub=fn=>{ls.push(fn);return()=>{let i=ls.indexOf(fn);if(i>=0)ls.splice(i,1)}},',
  'ho=()=>{if(!hy){hy=1;if(tm){clearTimeout(tm);tm=0}L(w,"error",oe,true,1);L(w,"unhandledrejection",oj,0,1);L(f,"submit",os,0,1);L(pt,"click",op,0,1);L(rb,"click",rl,0,1);A(f,B,null);if(st){st.hidden=true;A(st,"data-state",null)}if(ms)ms.textContent=" "}return{activated:!!md,showPassword:!!sp,inFlight:!!pn,completed:!!dn,error:et,onSettled:sub}};',
  'f.__allriceLoginFallback={handoff:ho,retry:T};',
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
  const config: SerializedFallbackConfig = {
    b: Boolean(options.bootstrap),
    e: options.entry?.employee ?? true,
    h: options.bootstrap?.homePath ?? '/',
    t:
      typeof options.timeoutMs === 'number' && options.timeoutMs >= 0
        ? options.timeoutMs
        : LOGIN_FALLBACK_TIMEOUT_MS,
  };
  return `${FALLBACK_RUNTIME_SOURCE}(${serializeForInlineScript(config)});`;
}
