// Optional agent-cursor protocol v1. No dependency on any computer-use package.
import net from 'node:net';
import {existsSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
export function createCursorNotifier({socketPath=process.env.AGENT_CURSOR_SOCKET||`${process.env.XDG_RUNTIME_DIR||`/run/user/${process.getuid()}`}/agent-cursor.sock`,enabled=process.env.AGENT_CURSOR!=='off',timeoutMs=1800}={}){
 const available=()=>enabled&&existsSync(socketPath);
 const notify=(event,position,{deadline=Date.now()+timeoutMs,signal}={})=>{
  if(!available()||signal?.aborted)return Promise.resolve(false);
  const expiresAt=Math.min(deadline,Date.now()+timeoutMs);if(expiresAt<=Date.now())return Promise.resolve(false);
  return new Promise(resolve=>{
   const requestId=randomUUID();let done=false,buffer='';const socket=net.createConnection(socketPath);
   const finish=ok=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);socket.destroy();resolve(ok);};
   const abort=()=>finish(false);const timer=setTimeout(abort,expiresAt-Date.now());signal?.addEventListener('abort',abort,{once:true});
   socket.on('error',abort);socket.on('close',abort);
   socket.on('connect',()=>socket.write(JSON.stringify({version:1,requestId,event,expiresAt,...(position?{position}:{} )})+'\n'));
   socket.on('data',bytes=>{buffer+=bytes;if(buffer.length>8192)return finish(false);const end=buffer.indexOf('\n');if(end<0)return;try{const r=JSON.parse(buffer.slice(0,end));finish(r.requestId===requestId&&r.ok===true);}catch{finish(false);}});
  });
 };
 return {available,notify};
}
export function cursorEvent(cmd,args){
 if(cmd==='find')return {click:'before_click',check:'before_click',fill:'before_type',hover:'before_hover'}[args.action||'click'];
 if(['click','click_at','tap','check','uncheck'].includes(cmd))return 'before_click';
 if(['fill','type'].includes(cmd))return 'before_type';
 if(['select','set_range'].includes(cmd))return 'before_select';
 if(['hover','reveal'].includes(cmd))return 'before_hover';
 if(cmd==='press'&&['Enter','Space',' '].includes(args.key))return 'before_click';
}
