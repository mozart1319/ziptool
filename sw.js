const CACHE = 'ziptool-v1';
const ASSETS = ['./','./index.html','./styles.css','./app.js','./manifest.webmanifest','./assets/icon-192.png','./assets/icon-512.png','./PRIVACY.md'];
self.addEventListener('install',(e)=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',(e)=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',(e)=>{
  const r=e.request; if(r.method!=='GET')return;
  const u=new URL(r.url); if(u.origin!==self.location.origin)return;
  e.respondWith(caches.match(r,{ignoreSearch:true}).then(c=>c||fetch(r).then(resp=>{const copy=resp.clone();caches.open(CACHE).then(cache=>cache.put(r,copy));return resp;}).catch(()=>{if(r.mode==='navigate')return caches.match('./index.html');throw new Error('offline asset unavailable');})));
});
