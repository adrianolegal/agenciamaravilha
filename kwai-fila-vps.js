// Processador exclusivo da central administrativa na VPS. Nenhuma credencial adicional.
import {supabase} from './supabase.js';
export const normalizarKwai=v=>String(v??'').trim().toLowerCase();
export const estadosConvite={1:'A ser revisado',2:'Revisão rejeitada',3:'Confirmando o convite',4:'Rejeitado pelo usuário',5:'Convite expirado',6:'Removido',7:'Informações a serem carregadas'};
const ativos=new Set([1,3,7]);
export function estadoHistorico(h){
  const states=[...new Set(h.map(x=>Number(x.inviteProcess)))];
  if(!states.length||states.some(n=>!estadosConvite[n]))return null;
  const active=states.filter(n=>ativos.has(n));
  if(active.length)return active.length===1?active[0]:null;
  if(states.length===1)return states[0];
  // Só determinar o último convite se todos tiverem a mesma informação temporal inequívoca.
  for(const k of ['inviteTime','inviteTimeText','createTime','createTimeText','createdAt','createdTime']){
    const parsed=h.map(x=>{
      const v=x[k];let t=NaN;
      if(typeof v==='number'||(typeof v==='string'&&/^\d{10,13}$/.test(v))){const n=Number(v);t=n<1e12?n*1000:n}
      else if(typeof v==='string'&&/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(v))t=Date.parse(v);
      return {t,n:Number(x.inviteProcess)};
    });
    if(parsed.some(x=>!Number.isFinite(x.t)||x.t<946684800000))continue;
    const latest=Math.max(...parsed.map(x=>x.t));
    const s=[...new Set(parsed.filter(x=>x.t===latest).map(x=>x.n))];
    if(s.length===1)return s[0];
  }
  return null;
}
const expired=p=>p.status==='enviado'&&/^(Voyager|Kwai) [—–-] Convite expirado$/i.test(p.retorno_verificacao||'');
const permitidos=['pendente_verificacao','aguardando_aprovacao','aprovado'];
const valid=(p,f)=>p&&p.solicitante_id===f.solicitante_id&&normalizarKwai(p.kwai_id)===f.kwai_chave&&(f.operacao==='reenviar'?expired(p):f.operacao==='enviar'&&permitidos.includes(p.status));
const now=()=>new Date().toISOString();
function bridge(type,responseType,body,timeoutMs){
  return new Promise((resolve,reject)=>{
    const requestId=crypto.randomUUID();
    const timer=setTimeout(()=>{window.removeEventListener('message',receive);reject(Error('Extensão não respondeu: '+type))},timeoutMs);
    function receive(e){if(e.source!==window||e.origin!==location.origin||e.data?.type!==responseType||e.data.requestId!==requestId)return;clearTimeout(timer);window.removeEventListener('message',receive);resolve(e.data)}
    window.addEventListener('message',receive);
    window.postMessage({type,requestId,...body},location.origin);
  });
}
export async function consultarListas(){
  const r=await bridge('MARAVILHA_KWAI_SINCRONIZAR','MARAVILHA_KWAI_SINCRONIZAR_RESPOSTA',{},60000);
  if(r.error||!r.completo||!Array.isArray(r.membros)||!Array.isArray(r.convites))throw Error(r.error||'Listas do Kwai incompletas');
  return r;
}
async function processar(f){
  const {data:claimed,error:ce}=await supabase.from('agencia_fila_convites_kwai').update({status:'processando',atualizado_em:now()}).eq('id',f.id).eq('status','pendente').select('*').maybeSingle();
  if(ce)throw ce;if(!claimed)return 'Já assumido por outro processador';
  f=claimed;
  let attempted=false,confirmed=false;
  const finish=async(status,msg)=>{
    const {error}=await supabase.rpc('agencia_concluir_convite_kwai',{p_fila:f.id,p_status:status,p_mensagem:String(msg).slice(0,500)});
    if(error)throw error;
    return msg;
  };
  try{
    const {data:p,error:pe}=await supabase.from('agencia_solicitacoes_ingresso').select('*').eq('id',f.solicitacao_id).single();
    if(pe)throw pe;if(!valid(p,f))return await finish('bloqueado','Solicitação mudou ou não permite envio');
    const {data:u,error:ue}=await supabase.from('agencia_usuarios').select('nome_agente,ativo,email,perfil').eq('user_id',p.solicitante_id).single();
    if(ue)throw ue;
    const {data:actor,error:ae}=await supabase.from('agencia_usuarios').select('ativo,perfil').eq('user_id',f.solicitado_por).single();
    if(ae)throw ae;
    if(!actor?.ativo||(actor.perfil!=='administrador'&&f.solicitado_por!==p.solicitante_id))return await finish('bloqueado','Agência: solicitante sem autorização ativa');
    if(!u?.ativo&&!(f.operacao==='reenviar'&&actor.perfil==='administrador'))return await finish('bloqueado','Agência: conta original inativa; administrador deve conferir');
    // Mesmo vínculo de administrador já utilizado pela central administrativa.
    let name=String(u?.nome_agente||'').trim()||(u?.perfil==='administrador'&&String(u.email||'').trim().toLowerCase()==='adrianotni2017@gmail.com'?'Adm Adriano':'');
    const q=await bridge('MARAVILHA_VOYAGER_CHECK','MARAVILHA_VOYAGER_RESULT',{kwaiId:p.kwai_id},30000);
    const c=q.result;
    if(c?.status!=='consultado'||typeof c.eligible!=='boolean')throw Error(c?.error||'Consulta de identidade não confirmada');
    if(!c.eligible)return await finish('bloqueado',c.message||'Kwai não liberou o ingresso');
    const uid=String(c.uid??c.memberId??c.member_id??c.userId??c.data?.memberId??c.data?.uid??'');
    if(!/^\d{6,20}$/.test(uid)||!Number.isSafeInteger(Number(uid))||!String(c.name||'').trim())throw Error('UID ou nome não confirmado');
    const lists=await consultarListas();
    const match=x=>String(x.memberId??'')===uid||normalizarKwai(x.kwaiId)===normalizarKwai(p.kwai_id);
    if(lists.membros.some(x=>match(x)&&Number(x.status)===1))return await finish('bloqueado','Host já está em cooperação');
    const history=lists.convites.filter(match);
    if(history.some(x=>ativos.has(Number(x.inviteProcess))||!estadosConvite[Number(x.inviteProcess)]))return await finish('bloqueado','Convite ativo ou situação não reconhecida no Kwai');
    if(f.operacao==='reenviar'&&estadoHistorico(history)!==5)return await finish('bloqueado','Expiração do último convite não confirmada');
    if(f.operacao==='enviar'&&history.length)return await finish('bloqueado','Histórico de convite existente; confira o pedido original');
    // Para reenvio, recuperar o agente do convite anterior se o cadastro legado não possui nome.
    if(f.operacao==='reenviar'&&!name){
      const previous=[...new Set(history.filter(x=>Number(x.inviteProcess)===5).map(x=>String(x.brokerName??'').trim()).filter(Boolean))];
      if(previous.length===1)name=previous[0];
    }
    if(!name)return await finish('bloqueado','Agência: não foi possível identificar com segurança o recrutador original');
    const {data:latest,error:le}=await supabase.from('agencia_solicitacoes_ingresso').select('status,retorno_verificacao,kwai_id,solicitante_id').eq('id',p.id).single();
    if(le)throw le;if(!valid(latest,f))return await finish('bloqueado','Solicitação mudou durante a conferência');
    const {data:job,error:je}=await supabase.from('agencia_fila_convites_kwai').select('status').eq('id',f.id).single();
    if(je)throw je;if(job.status!=='processando')throw Error('Fila alterada durante a conferência');
    const agente=/^(adm game|adm game over|adm gamer|adm gamer over)$/i.test(name)?'Adm Gamer Over':name;
    const payload={memberId:Number(uid),contractMonths:-1,agreementId:2,brokerName:agente,byAnchor:0,comment:String(p.informacoes_adicionais||'').slice(0,200),areaCode:'+55',contactInfo:'41991161317',contactType:1,platformType:99,platformId:String(p.id_plataforma||''),platformInfoUrl:'',platformLink:'',toAnchorExtraMsg:'',userName:String(c.name).trim()};
    attempted=true;
    const response=await bridge('MARAVILHA_KWAI_ENVIAR','MARAVILHA_KWAI_ENVIAR_RESPOSTA',{payload},35000);
    if(response.resposta?.result!==1)throw Error('Kwai não confirmou o envio');
    confirmed=true;
    return await finish('enviado','Convite confirmado pelo Kwai — aguardando aceite');
  }catch(e){
    const msg=confirmed?'Kwai confirmou, mas a gravação falhou. NÃO REENVIAR.':attempted?'Resultado incerto. Conferir histórico antes de reenviar.':String(e.message||e);
    try{return await finish(attempted?'incerto':'erro',msg)}catch{throw Error(msg+' Fila permanece bloqueada para evitar duplicidade.')}
  }
}
export async function iniciarFilaVPS(){
  const mode=new URLSearchParams(location.search).get('vps');
  if(!['teste','1'].includes(mode))return;
  const {data:{user}}=await supabase.auth.getUser();
  const {data:p}=user?await supabase.from('agencia_usuarios').select('perfil,ativo').eq('user_id',user.id).maybeSingle():{data:null};
  if(p?.perfil!=='administrador'||!p.ativo)return;
  const box=document.createElement('p');box.style.cssText='padding:10px;color:#a5d8ff';box.textContent='Fila VPS: verificando...';document.querySelector('main')?.prepend(box);
  let enabled=false,busy=false,last='',lastHealth=0;
  const tick=async()=>{
    if(busy)return;busy=true;
    try{
      const {data:rows,error}=await supabase.from('agencia_fila_convites_kwai').select('id,status,criado_em').in('status',['pendente','processando','incerto']).order('criado_em',{ascending:true}).limit(100);
      if(error)throw error;
      const pending=rows.filter(x=>x.status==='pendente'),locked=rows.filter(x=>x.status!=='pendente');
      if(Date.now()-lastHealth>60000){const r=await consultarListas();lastHealth=Date.now();last='Sessão Kwai validada: '+r.membros.length+' membros, '+r.convites.length+' convites.'}
      box.textContent='Fila VPS '+(enabled?'ATIVA':'EM TESTE — sem envio')+' | '+pending.length+' pendente(s), '+locked.length+' em processamento/incerto(s). '+last;
      if(enabled&&pending.length){
        const job=pending[0];box.textContent='Fila VPS: conferindo convite '+job.id.slice(0,8)+'…';
        last=await processar(job);
      }
    }catch(e){box.textContent='Fila VPS: '+String(e.message||e);lastHealth=0}
    finally{busy=false}
  };
  const run=()=>navigator.locks?navigator.locks.request('maravilha-fila-vps',{ifAvailable:true},lock=>lock?tick():undefined):tick();
  await run();
  if(mode==='1'){
    const btn=document.createElement('button');btn.type='button';btn.className='btn btn-sm btn-outline-warning';btn.textContent='Ativar envio automático nesta VPS';box.after(btn);
    btn.onclick=async()=>{if(enabled){enabled=false;btn.textContent='Ativar envio automático nesta VPS';return}if(!lastHealth){alert('Aguarde a validação da sessão Kwai.');return}if(!confirm('Ativar processamento real dos convites solicitados pelos recrutadores, inclusive os pendentes?'))return;enabled=true;btn.textContent='Pausar envio automático';await run()};
  }
  const timer=setInterval(run,3000);window.addEventListener('pagehide',()=>clearInterval(timer));
}
