import http from 'http';
const s=http.createServer((q,r)=>{q.resume();setTimeout(()=>{r.writeHead(200);r.end('{"ok":1}')},330000)});
s.requestTimeout=0;s.headersTimeout=0;s.timeout=0;
s.listen(0,async()=>{const t=Date.now(),port=s.address().port;const el=()=>((Date.now()-t)/1000).toFixed(0);
await Promise.all([fetch('http://127.0.0.1:'+port,{method:'POST',body:'{}'}).then(r=>console.log('fetch',r.status,el()),e=>console.log('fetch ERR',e.cause?.code,el())),
new Promise(ok=>{const q=http.request({port,method:'POST'},r=>{r.resume();r.on('end',()=>{console.log('http',r.statusCode,el());ok()})});q.setSocketKeepAlive(true,30000);q.on('error',e=>{console.log('http ERR',e.code,el());ok()});q.end('{}')})]);
console.log(process.version);process.exit()});
