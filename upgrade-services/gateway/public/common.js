const $=id=>document.getElementById(id);const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const money=x=>'Rp '+Number(x||0).toLocaleString('id-ID');const when=x=>x?new Date(x).toLocaleString('id-ID'):'—';
async function api(path,options={}){const {body,headers,...other}=options;const r=await fetch(path,{credentials:'same-origin',cache:'no-store',...other,headers:{...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});const d=await r.json().catch(()=>({}));if(!r.ok){const e=new Error(d.error||'HTTP '+r.status);e.status=r.status;throw e;}return d;}
async function me(){try{return await api('/api/auth/me')}catch(e){if(e.status===401)return null;throw e;}}
function note(id,msg,error=false){const el=$(id);el.textContent=msg;el.className='notice'+(error?' error':'');el.hidden=!msg;}
async function logout(){await api('/api/auth/logout',{method:'POST'});location.href='/';}
function keyFor(id){try{return sessionStorage.getItem('order:'+id)||''}catch{return ''}}
function saveKey(id,key){try{sessionStorage.setItem('order:'+id,key);sessionStorage.setItem('lastOrder',id);}catch{}}
function methodText(m){return ({CASH:'Cash',QRIS:'QRIS',DEMO:'Uji lama',LEGACY:'Data lama'})[m]||m||'—';}
function statusText(s){return ({QUEUED:'Menunggu',COOKING:'Sedang dimasak',COMPLETED:'Selesai',CANCELLED:'Dibatalkan'})[s]||s;}
