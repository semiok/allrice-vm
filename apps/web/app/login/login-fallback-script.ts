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
  pendingRevokedLogins: Set<string>;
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
// The shared copy table includes the frozen-account failure for hydration handoff.
const FALLBACK_RUNTIME_SOURCE = [
  '(c=>{',
  'let d=document,w=window,l=location,U=URL,f=d.querySelector("form[data-allrice-login-form]");',
  'if(!f||f.__allriceLoginFallback)return;',
  'let Q=s=>f.querySelector(s),sb=Q(\'button[type="submit"]\');',
  'if(!sb)return;',
  'let A=(e,k,v)=>e&&(v==null?e.removeAttribute(k):e.setAttribute(k,v)),',
  'X=new AbortController(),L=(e,t,fn,capture=false)=>e?.addEventListener(t,fn,{capture,signal:X.signal}),',
  'H=(e,h)=>A(e,"display",h?"none":null),',
  'B="data-allrice-login-fallback",N="/_next/static/",K="ChunkLoadError",',
  'lb=Q("[data-lf=label]"),ar=Q("[data-lf=arrow]"),pi=Q(\'input[name="password"]\'),',
  'pt=Q(".auth-password-toggle"),ps=Q("[data-lf=slash]"),er=Q("[data-lf=err]"),',
  'st=Q("[data-lf=status]"),ms=Q("[data-lf=msg]"),rb=Q("[data-lf=reload]"),',
  'hy,md,pn,sp,et="",ep,ls=new Set,tm,R=new Set,D=k=>JSON.parse(f.getAttribute("data-lf-"+k)),C=D("copy"),',
  'un=C[0],Y=D("storage"),id=new RegExp(Y[6],"i"),',
  '[pr,sr,xr]=D("nav").map((s,i)=>new RegExp(s,i===2?"i":"")),',
  'ip=p=>p==="/"||pr.test(p)||sr.test(p),',
  'sq=u=>{let p=u.searchParams;for(let k of[...p.keys()])if(xr.test(k))p.delete(k);let n=p.get("next");if(n){p.delete("next");try{let t=new U(n,u.origin);if(t.origin===u.origin&&ip(t.pathname)){t.searchParams.delete("next");p.set("next",t.pathname+sq(t))}}catch{}}return p.size?"?"+p:""},',
  'go=(n,fb,e)=>{if(n)try{let t=new U(n,l.origin),p=t.pathname;if(t.origin===l.origin&&ip(p)&&(e?!/^\\/runtime-console(\\/|$)/.test(p):p!=="/"))return p+sq(t)}catch{}return fb},',
  'sy=()=>{let b=!!pn;sb.disabled=b;if(lb)lb.textContent=C[b?4:5];H(ar,b)},',
  'se=t=>{et=t;if(er){er.textContent=t||" ";er.hidden=!t}},',
  'ff=t=>{pn=0;if(t===C[11]&&ep!==E())t="";if(hy){ls.forEach(fn=>fn({ok:false,error:t}));return}se(t);sy()},',
  'op=()=>{if(!pi)return;sp=!sp;pi.type=sp?"text":"password";A(pt,"aria-label",C[sp?6:7]);A(pt,"aria-pressed",sp?"true":"false");H(ps,!sp)},',
  // Remove only the revoked login's session data and committed attachments.
  'J=(s,k)=>{try{return JSON.parse(s.getItem(k))}catch{}},cl=async r=>{let [k,v,c,g,b,a]=Y,p=k+":"+r+":",old,own=x=>x?.loginSessionId?.toLowerCase()===r;',
  'let s;try{s=w.sessionStorage}catch{}let x=J(s,v);if(own(x)&&id.test(x.id))old=v+":"+x.id;',
  'if(w.indexedDB)await new Promise((ok,no)=>{let q=w.indexedDB.open(b,1);q.onupgradeneeded=()=>q.result.createObjectStore(a);q.onerror=q.onblocked=no;q.onsuccess=()=>{let d=q.result;try{let t=d.transaction(a,"readwrite"),s=t.objectStore(a);t.oncomplete=ok;t.onabort=no;s.delete(w.IDBKeyRange.bound(p,p+"\\uffff"));if(old)s.delete(old)}catch{no()}finally{d.close()}}});',
  'if(!s)return;g+=r+"/";',
  'for(let n of Object.keys(s))if(n.startsWith(g))s.removeItem(n);',
  'for(let n of[k,v,c]){let x=J(s,n);if(Array.isArray(x)&&n===k){let keep=x.filter(y=>!own(y));if(keep.length)s.setItem(n,JSON.stringify(keep));else s.removeItem(n)}else if(own(x))s.removeItem(n)}},',
  'authKey=Y[7]+":",ek=authKey+"epoch",E=()=>{try{return w.localStorage.getItem(ek)}catch{}},stores=fn=>{for(let name of Y[10])try{fn(w[name])}catch{}},',
  'recover=()=>stores(s=>{for(let k of Object.keys(s))if(k.startsWith(authKey)){let r=k.slice(authKey.length),m=J(s,k);if(id.test(r)&&m?.revoked===r&&!(Date.now()-m.at>=Y[11]))R.add(r)}}),',
  'os=async ev=>{ev.preventDefault();if(pn)return;ep=E();pn=1;sy();se("");try{let fd=new FormData(f),ac=(fd.get("username")||"").trim();',
  'let r=await fetch(Y[8],{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({[!c.b&&ac.includes("@")?"email":"username"]:ac,password:fd.get("password")})});',
  'if(!r.ok)return ff(C[r.status===429?3:C[10][r.status+":"+(await r.json().catch(()=>null))?.error?.code]||0]);',
  'let j=await r.json(),h=j?.homePath,e=c.e||h==="/";let dst=go(new U(l.href).searchParams.get("next"),go(h,c.h,e),e),revoked=id.test(j?.revoked)?j.revoked.toLowerCase():void 0;',
  'if(revoked)R.add(revoked);try{let m=JSON.stringify({epoch:Math.random()+"",kind:"login",sourceId:"fb",at:Date.now(),revoked});stores(s=>{s.setItem(ek,m);if(revoked)s.setItem(authKey+revoked,m)});if(w.BroadcastChannel){let b=new w.BroadcastChannel(Y[7]);b.postMessage(m);b.close()}}catch{}',
  'recover();for(let login of R){await cl(login);R.delete(login)}',
  'if(!id.test(j?.sessionId))return ff(un);dst=new U(dst,l.origin);dst.searchParams.set(Y[9],j.sessionId);pn=2;l.assign(dst.href);ls.forEach(fn=>fn({ok:true}))}catch{ff(un)}},',
  'hn=()=>!!d.querySelector(\'script[src*="/_next/static/"],link[href*="/_next/static/"]\'),',
  'ic=r=>{if(!r)return 0;try{let u=new U(r,l.href);return u.origin===l.origin&&(u.pathname.startsWith(N)||(!hn()&&u.pathname!==l.pathname))}catch{return 0}},',
  'ac=m=>{if(hy||md==="degraded"||md===m)return;let first=!md;md=m;clearTimeout(tm);A(f,B,m);if(first){sy();L(f,"submit",os);L(pt,"click",op);L(rb,"click",()=>l.reload())}if(st&&ms){A(st,"data-state",m);ms.textContent=C[m==="degraded"?8:9];st.hidden=false}},',
  'de=()=>ac("degraded"),oe=ev=>{let t=ev?.target,u=t?.tagName==="SCRIPT"?t.src:t?.tagName==="LINK"&&t.as==="script"?t.href:ev?.filename;if(ic(u)||ev?.error?.name===K)de()},',
  'oj=ev=>{if(ev?.reason?.name===K)de()},',
  'sub=fn=>{ls.add(fn);return()=>ls.delete(fn)},',
  'ho=()=>{if(!hy){hy=1;if(et===C[11]&&ep!==E())se("");clearTimeout(tm);X.abort();A(f,B,null);if(st){st.hidden=true;A(st,"data-state",null)}if(ms)ms.textContent=" "}return{showPassword:!!sp,inFlight:pn===1,completed:pn===2,error:et,onSettled:sub}};',
  'f.__allriceLoginFallback={handoff:ho,pendingRevokedLogins:R};',
  'L(w,"error",oe,true);L(w,"unhandledrejection",oj);',
  'for(let x of globalThis.performance?.getEntriesByType?.("resource")||[])if((x.initiatorType==="script"||(x.initiatorType==="link"&&/\\.m?js(?:\\?|$)/.test(x.name)))&&x.responseStatus>=400&&ic(x.name)){de();break}',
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
