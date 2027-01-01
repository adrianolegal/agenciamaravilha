// Vercel Node.js function. Never expose credentials or raw Voyager responses.
const ROOT='https://voyager.kwai.com';
const ALLOWED=new Set(['https://agenciamaravilha.com.br','https://www.agenciamaravilha.com.br']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY=/^[a-z0-9_.-]{3,80}$/i;
const norm=x=>String(x??'').trim().toLowerCase();
const expired=p=>p.status==='enviado'&&/^(Voyager|Kwai) [—–-] Convite expirado$/i.test(p.retorno_verificacao||'');
const now=()=>new Date().toISOString();
const activeStates=new Set([1,3,7]);
const labels={1:'A ser revisado',2:'Revisão rejeitada',3:'Confirmando o convite',4:'Rejeitado pelo usuário',5:'Convite expirado',6:'Removido',7:'Informações a serem carregadas'};
class SafeError extends Error {}
function requireEnv(name){const v=process.env[name];if(!v)throw new SafeError('Integração ainda não configurada: '+name);return v}
async function request(url,options={}){
 const r=await fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(12000)});
 if(!r.ok)throw new SafeError('Serviço retornou HTTP '+r.status);
 try{return await r.json()}catch{throw new SafeError('Resposta não reconhecida do serviço')}
}
function sb(path,token,options={}){
 const base=requireEnv('SUPABASE_URL').replace(/\/$/,'');
 if(base!=='https://qgsfmiywdohybqlnxhdw.supabase.co')throw new SafeError('Projeto Supabase incorreto');
 return request(base+path,{...options,headers:{apikey:requireEnv('SUPABASE_ANON_KEY'),Authorization:'Bearer '+token,'Content-Type':'application/json',...options.headers}})
}
async function adminToken(){
 const key=requireEnv('SUPABASE_ANON_KEY');
 const data=await sb('/auth/v1/token?grant_type=password',key,{method:'POST',body:JSON.stringify({email:requireEnv('SUPABASE_WORKER_EMAIL'),password:requireEnv('SUPABASE_WORKER_PASSWORD')})});
 if(!data.access_token)throw new SafeError('Conta de serviço não autenticada');
 const profile=await rows('agencia_usuarios',data.access_token,{select:'perfil,ativo',user_id:'eq.'+data.user.id});
 if(profile[0]?.perfil!=='administrador'||profile[0]?.ativo!==true)throw new SafeError('Conta de serviço não autorizada');
 return data.access_token;
}
function rows(table,token,params={},options={}){
 return sb('/rest/v1/'+table+'?'+new URLSearchParams(params),token,options);
}
function patch(table,token,params,body){return rows(table,token,params,{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify(body)})}
function rpc(name,token,body){return sb('/rest/v1/rpc/'+name,token,{method:'POST',body:JSON.stringify(body),headers:{Prefer:'return=representation'}})}
async function post(path,payload){
 // Use only an authorized Voyager server session, configured in Vercel Secrets.
 // No automatic login, challenge bypass, or credential forwarding from recruiters.
 const cookie=requireEnv('KWAI_SESSION_COOKIE');
 if(/[\r\n]/.test(cookie))throw new SafeError('Configuração de sessão inválida');
 return request(ROOT+'/rest/org/live/'+path,{method:'POST',headers:{Cookie:cookie,Origin:ROOT,Referer:ROOT+'/',Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify(payload)});
}
async function list(path,filters,deadline=Date.now()+35000){
 const all=[];let total=null;
 for(let page=1;page<=100;page++){
  if(Date.now()>deadline)throw new SafeError('Consulta paginada excedeu o limite; nenhuma decisão tomada');
  const j=await post(path,{...filters,page,count:100});
  if(j?.result!==1||!Array.isArray(j?.data?.list)||!Number.isSafeInteger(Number(j?.data?.total))||Number(j.data.total)<0)throw new SafeError('Sessão Voyager inválida ou resposta de lista inesperada');
  const n=Number(j.data.total);if(total===null)total=n;if(total!==n)throw new SafeError('Lista mudou durante a consulta');
  if(!j.data.list.length&&all.length<total)throw new SafeError('Lista incompleta');
  all.push(...j.data.list);if(all.length>=total)return all.slice(0,total);
 }
 throw new SafeError('Limite de paginação excedido');
}
const memberFilters={memberName:'',brokerName:'',subOrgId:'',memberQueryType:1};
const inviteFilters={memberName:'',brokerName:'',inviteProcess:''};
async function lookup(id){
 if(!KEY.test(id))throw new SafeError('Kwai ID inválido');
 const j=await post('member/name',{keyword:id});
 if(j?.result!==1)throw new SafeError('Consulta de identidade não confirmada pelo Kwai');
 const candidates=[];function walk(x,depth=0){if(!x||typeof x!=='object'||depth>5)return;if(Array.isArray(x)){for(const v of x)walk(v,depth+1);return}candidates.push(x);for(const v of Object.values(x))if(v&&typeof v==='object')walk(v,depth+1)}
 walk(j.data);
 const ids=['memberId','member_id','uid','userId','user_id','kwaiUid','kwai_uid','authorId','author_id'];
 const names=['nickname','nickName','name','userName','user_name','displayName','display_name','kwaiName','memberName'];
 const handles=['kwaiId','kwai_id','kwaiID','userKwaiId','kwaiAccount','userName','user_name'];
 const exact=candidates.filter(x=>handles.some(k=>norm(x[k])===norm(id)));
 const parsed=exact.map(x=>({uid:ids.map(k=>x[k]).find(v=>/^\d{8,20}$/.test(String(v??''))),name:names.map(k=>x[k]).find(v=>typeof v==='string'&&v.trim())})).filter(x=>x.uid&&x.name);
 const unique=new Set(parsed.map(x=>String(x.uid)));
 if(unique.size!==1)throw new SafeError('Identidade exata do host não confirmada; nenhum convite enviado');
 const {uid,name}=parsed[0];const number=Number(uid);
 if(!Number.isSafeInteger(number)||number<=0)throw new SafeError('UID fora do intervalo seguro');
 const check=await post('member/add/check',{memberId:number});
 if(check?.result!==1||typeof check?.data?.checkResult!=='boolean')throw new SafeError('Elegibilidade não confirmada');
 return {uid:String(uid),name,eligible:check.data.checkResult};
}
async function consulta(id,token){
 const claimed=await patch('agencia_consultas_voyager',token,{id:'eq.'+id,status:'eq.pendente'},{status:'processando',atualizado_em:now()});
 if(!claimed.length)return {status:'nao_assumido'};
 try{
  const c=await lookup(claimed[0].kwai_id);
  await patch('agencia_consultas_voyager',token,{id:'eq.'+id,status:'eq.processando'},{status:'concluida',uid_host:c.uid,nome_host:c.name,liberado:c.eligible,mensagem:c.eligible?'Consulta concluída':'Kwai não liberou o ingresso',atualizado_em:now()});
  return {status:'concluida'};
 }catch(e){
  await patch('agencia_consultas_voyager',token,{id:'eq.'+id,status:'eq.processando'},{status:'erro',mensagem:e instanceof SafeError?e.message:'Consulta não concluída',atualizado_em:now()});return {status:'erro'};
 }
}
async function convite(id,token){
 // Explicit deployment switch: no real invites until read-only validation succeeds.
 if(process.env.KWAI_ENABLE_SEND!=='1')throw new SafeError('Envio real desativado até validação da sessão');
 const claimed=await patch('agencia_fila_convites_kwai',token,{id:'eq.'+id,status:'eq.pendente'},{status:'processando',atualizado_em:now()});
 if(!claimed.length)return {status:'nao_assumido'};
 const f=claimed[0];let attempted=false,confirmed=false;
 const finish=(status,msg)=>rpc('agencia_concluir_convite_kwai',token,{p_fila:f.id,p_status:status,p_mensagem:msg});
 try{
  const [p]=await rows('agencia_solicitacoes_ingresso',token,{id:'eq.'+f.solicitacao_id,select:'*'});
  if(!p||p.solicitante_id!==f.solicitante_id||norm(p.kwai_id)!==f.kwai_chave)throw new SafeError('Solicitação divergente');
  if(f.operacao==='reenviar'?!expired(p):!['pendente_verificacao','aguardando_aprovacao','aprovado'].includes(p.status))throw new SafeError('Situação atual não permite envio');
  const [u]=await rows('agencia_usuarios',token,{user_id:'eq.'+p.solicitante_id,select:'nome_agente,ativo'});
  if(!u?.ativo||!String(u.nome_agente||'').trim())throw new SafeError('Recrutador inativo ou sem nome cadastrado');
  const c=await lookup(p.kwai_id);
  if(!c.eligible){await finish('bloqueado','Kwai não liberou o ingresso');return {status:'bloqueado'}}
  const deadline=Date.now()+35000;
  const [members,invites]=await Promise.all([list('member/list',memberFilters,deadline),list('member/invite/list',inviteFilters,deadline)]);
  const matches=x=>String(x.memberId??'')===c.uid||norm(x.kwaiId)===norm(p.kwai_id);
  if(members.some(m=>matches(m)&&Number(m.status)===1)){await finish('bloqueado','Host já está em cooperação');return {status:'bloqueado'}}
  const history=invites.filter(matches);
  if(history.some(x=>activeStates.has(Number(x.inviteProcess))||!labels[Number(x.inviteProcess)])){await finish('bloqueado','Existe convite ativo ou situação não reconhecida');return {status:'bloqueado'}}
  if(f.operacao==='reenviar'&&!history.some(x=>Number(x.inviteProcess)===5)){await finish('bloqueado','Expiração não confirmada pelo Kwai');return {status:'bloqueado'}}
  if(f.operacao==='enviar'&&history.length){await finish('bloqueado','Histórico de convite existente; conferir solicitação original');return {status:'bloqueado'}}
  const [latest]=await rows('agencia_solicitacoes_ingresso',token,{id:'eq.'+p.id,select:'status,retorno_verificacao,kwai_id,solicitante_id'});
  if(!latest||norm(latest.kwai_id)!==f.kwai_chave||latest.solicitante_id!==f.solicitante_id||(f.operacao==='reenviar'?!expired(latest):!['pendente_verificacao','aguardando_aprovacao','aprovado'].includes(latest.status)))throw new SafeError('Solicitação mudou durante a conferência');
  const agente=/^(adm game|adm game over|adm gamer|adm gamer over)$/i.test(u.nome_agente.trim())?'Adm Gamer Over':u.nome_agente.trim();
  const payload={memberId:Number(c.uid),contractMonths:-1,agreementId:2,brokerName:agente,byAnchor:0,comment:String(p.informacoes_adicionais||'').slice(0,200),areaCode:'+55',contactInfo:'41991161317',contactType:1,platformType:99,platformId:String(p.id_plataforma||''),platformInfoUrl:'',platformLink:'',toAnchorExtraMsg:'',userName:c.name};
  attempted=true;
  const response=await post('member/add',payload);
  if(response?.result!==1)throw new SafeError('Kwai não confirmou o envio; conferir histórico antes de repetir');
  confirmed=true;await finish('enviado','Convite confirmado pelo Kwai');return {status:'enviado'};
 }catch(e){
  const status=attempted?'incerto':'erro';
  const msg=confirmed?'Kwai confirmou; falha ao registrar. NÃO REENVIAR.':attempted?'Resultado incerto. Conferir histórico antes de repetir.':e instanceof SafeError?e.message:'Falha antes do envio';
  try{await finish(status,msg)}catch{/* Leave processing locked; never retry an uncertain send. */}
  return {status,mensagem:msg};
 }
}
async function sync(token,owner){
 const deadline=Date.now()+35000;
 const [members,invites]=await Promise.all([list('member/list',memberFilters,deadline),list('member/invite/list',inviteFilters,deadline)]);
 const params={select:'id,kwai_id,status,retorno_verificacao,updated_at',status:'in.(enviado,confirmado)',limit:'1000',order:'created_at.desc'};
 if(owner)params.solicitante_id='eq.'+owner;
 const pedidos=await rows('agencia_solicitacoes_ingresso',token,params);let count=0;
 for(const p of pedidos){
  if(Date.now()>deadline+12000)break;
  const matches=x=>norm(x.kwaiId)===norm(p.kwai_id);
  const m=members.find(x=>matches(x)&&Number(x.status)===1);
  const h=invites.filter(matches);let status=p.status,retorno='';
  if(m){status='confirmado';retorno='Voyager — Em cooperação'}
  else if(p.status==='enviado'&&h.length){
   const states=[...new Set(h.map(x=>Number(x.inviteProcess)))];
   // Do not infer expiration from ambiguous historical records.
   if(states.length===1&&labels[states[0]])retorno='Voyager — '+labels[states[0]];
  }
  if(!retorno||(status===p.status&&retorno===p.retorno_verificacao))continue;
  const jobs=await rows('agencia_fila_convites_kwai',token,{select:'id',solicitacao_id:'eq.'+p.id,status:'in.(pendente,processando,incerto)',limit:'1'});
  if(jobs.length)continue;
  const changed=await patch('agencia_solicitacoes_ingresso',token,{id:'eq.'+p.id,updated_at:'eq.'+p.updated_at},{status,retorno_verificacao:retorno,updated_at:now()});count+=changed.length;
 }
 return {status:'concluida',atualizados:count};
}
module.exports=async function handler(req,res){
 const origin=req.headers.origin;
 if(origin&&ALLOWED.has(origin)){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS')}
 res.setHeader('Cache-Control','no-store');
 if(origin&&!ALLOWED.has(origin))return res.status(403).json({erro:'Origem não autorizada'});
 if(req.method==='OPTIONS')return res.status(204).end();
 if(req.method!=='POST')return res.status(405).json({erro:'Método não permitido'});
 try{
  const token=String(req.headers.authorization||'').replace(/^Bearer /i,'');
  if(!token)return res.status(401).json({erro:'Autenticação necessária'});
  const user=await sb('/auth/v1/user',token);
  const [profile]=await rows('agencia_usuarios',token,{select:'perfil,ativo',user_id:'eq.'+user.id});
  if(!profile?.ativo)return res.status(403).json({erro:'Conta não autorizada'});
  const body=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
  const {action,id}=body;const admin=profile.perfil==='administrador';
  if(action==='status'){
   if(!admin)return res.status(403).json({erro:'Acesso administrativo'});
   const j=await post('member/invite/list',{...inviteFilters,page:1,count:1});
   if(j?.result!==1||!Array.isArray(j?.data?.list))throw new SafeError('Sessão Voyager não validada');
   return res.json({status:'sessao_validada',envioHabilitado:process.env.KWAI_ENABLE_SEND==='1'});
  }
  if(action==='sync')return res.json(await sync(await adminToken(),admin?null:user.id));
  if(!['consulta','convite'].includes(action)||!UUID.test(String(id||'')))return res.status(400).json({erro:'Operação inválida'});
  const table=action==='consulta'?'agencia_consultas_voyager':'agencia_fila_convites_kwai';
  const [job]=await rows(table,token,{id:'eq.'+id,select:'id,solicitante_id,status'});
  if(!job||(!admin&&job.solicitante_id!==user.id))return res.status(403).json({erro:'Solicitação não autorizada'});
  const worker=await adminToken();
  return res.json(await (action==='consulta'?consulta:convite)(id,worker));
 }catch(e){return res.status(503).json({erro:e instanceof SafeError?e.message:'Integração indisponível; nenhuma nova tentativa automática de envio'})}
};
