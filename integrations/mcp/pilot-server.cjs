'use strict';
const http=require('node:http');
const P=require('../../gateway/protocol.cjs');
const lifecycleMethods=new Set(['initialize','notifications/initialized','ping']);
const httpProtocolVersions=new Set(['2025-11-25','2026-07-28']);
function createPilotMcp({store,artifacts,uploads,resolvePrincipal,resolveAgentPrincipal,resolveAgentConnections,events,workspaceAccess,ready=()=>true,agentOAuth}){
  if(agentOAuth?.discoveryOnly!==undefined&&typeof agentOAuth.discoveryOnly!=='boolean'||agentOAuth?.discoveryOnly===true&&agentOAuth?.enabled!==true)P.fail('agent_mcp_configuration',503);
  const discoveryOnly=agentOAuth?.discoveryOnly===true;
  const publicDenied=discoveryOnly||(agentOAuth?.enabled===true&&Array.isArray(agentOAuth.clientIds)&&agentOAuth.clientIds.length===0);
  if(discoveryOnly&&(!Array.isArray(agentOAuth.clientIds)||agentOAuth.clientIds.length))P.fail('agent_mcp_configuration',503);
  if(store.multiUser&&!workspaceAccess)P.fail('workspace_gateway_configuration',503);
  if(store.multiUser&&events&&events.multiUser!==true)P.fail('workspace_events_configuration',503);
  if(resolveAgentPrincipal!==undefined&&(typeof resolveAgentPrincipal!=='function'||!store.multiUser||!workspaceAccess||typeof store.authenticateAgent!=='function'))P.fail('agent_mcp_configuration',503);
  if(resolveAgentPrincipal&&events?.agentAuthority===true&&typeof store.agentSubscriptionBinding!=='function')P.fail('agent_mcp_configuration',503);
  if(resolveAgentConnections!==undefined&&(typeof resolveAgentConnections!=='function'||!resolveAgentPrincipal))P.fail('agent_mcp_configuration',503);
  const resourceProfile=require('../../identity/agent-resource.cjs').createAgentResource(agentOAuth);
  if(resourceProfile&&!resolveAgentPrincipal&&!discoveryOnly)P.fail('agent_mcp_configuration',503);
  if(typeof resolvePrincipal!=='function')throw new Error('principal_resolver_required');let closed=false;const sockets=new Set(),rates=new Map();
  const id={type:'string',pattern:'^[A-Za-z0-9_-]{1,100}$'},num={type:'integer',minimum:1,maximum:3};
  const schema=props=>({type:'object',properties:props,required:Object.keys(props),additionalProperties:false});
  const lease={taskId:id,leaseId:id,attempt:num};
  const definitions=[['pilot.read_task',{taskId:id},true],['pilot.claim_task',{taskId:id},false],['pilot.heartbeat',lease,false],['pilot.report_event',{envelope:{type:'object'}},false],['pilot.submit_result',{envelope:{type:'object'}},false],...(uploads?[['pilot.artifact_begin',{...lease,eventId:id,contentType:{type:'string',enum:['image/png','image/jpeg']}},false],['pilot.artifact_chunk',{uploadId:id,index:{type:'integer',minimum:0,maximum:32767},data:{type:'string',maxLength:87384}},false],['pilot.artifact_finish',{uploadId:id},false]]:[])].map(([name,props,readOnly])=>({name,description:'Public pilot only; does not grant browser, shell or private-network access.',inputSchema:schema(props),annotations:{readOnlyHint:readOnly,destructiveHint:false,openWorldHint:false}}));
  const grantPattern='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  const connectionTool={name:'chunlack_connections_list',description:'List your currently approved connections. Select a grantId explicitly for every scoped call; this list is not authorization.',inputSchema:schema({}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}};
  const agentDefinitions=[connectionTool,...definitions.map(definition=>({...definition,inputSchema:schema({grantId:{type:'string',pattern:grantPattern},...definition.inputSchema.properties})}))];
  function principal(value){if(workspaceAccess)return workspaceAccess.forNode(value).principal;if(!value?.nodeId)P.fail('unauthorized',401);const n=store.getNode(value.nodeId);if(n.revoked||!n.capabilities.includes('browser.public_read')||!n.scopes.includes('public'))P.fail('unauthorized',401);return {nodeId:n.id};}
  function call(p,name,args){
    const definition=definitions.find(x=>x.name===name);if(!definition)P.fail('unsupported_tool');P.fields(args,Object.keys(definition.inputSchema.properties));if(Object.keys(definition.inputSchema.properties).some(key=>args[key]===undefined))P.fail('missing_tool_field');
    if(name.startsWith('pilot.artifact_')){const action=name.slice('pilot.artifact_'.length);return uploads[action](p.nodeId,args);}
    const taskId=args.taskId||args.envelope?.taskId;if(taskId!==undefined)store.authorizePilotTask(p.nodeId,taskId);
    if(name==='pilot.read_task'){const task=store.authorizePilotTask(p.nodeId,args.taskId);return {taskId:task.id,taskType:task.task_type,scopeId:'public',status:task.status,input:task.input,deadlineAt:task.deadline_at,acceptance:store.getPilotAcceptance(task.id)};}
    if(name==='pilot.claim_task')return store.claimPilotTask(p.nodeId,args.taskId)||{task:null};
    if(name==='pilot.heartbeat')return store.renewLease(p.nodeId,args.taskId,args.leaseId,args.attempt);
    if(name==='pilot.report_event'){if(store.multiUser&&args.envelope.workspaceId!==undefined&&args.envelope.workspaceId!==p.workspaceId)P.fail('workspace_mismatch',403);return store.appendEvent(p.nodeId,args.envelope);}
    if(name==='pilot.submit_result'){if(store.multiUser&&args.envelope.workspaceId!==undefined&&args.envelope.workspaceId!==p.workspaceId)P.fail('workspace_mismatch',403);return store.submitResult(p.nodeId,args.envelope);}
    P.fail('unsupported_tool');
  }
  function error(id,code,reason){return {jsonrpc:'2.0',id:id??null,error:{code,message:reason,data:{reason}}};}
  function lifecycleResult(method,params){
    if(method==='initialize'){
      P.fields(params,['protocolVersion','capabilities','clientInfo']);P.text(params.protocolVersion,100);P.object(params.capabilities);P.object(params.clientInfo);
      return {protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'ChunLACK',version:'1.0.0'}};
    }
    P.fields(params,['_meta']);if(params._meta!==undefined)P.object(params._meta);
    return method==='notifications/initialized'?null:{};
  }
  const agentToken=value=>typeof value==='string'&&value.includes('.');
  function requestScope(request){
    if(request.method==='events/list')return 'events.read';
    if(['events/subscribe','events/unsubscribe'].includes(request.method))return 'events.subscribe';
    if(request.method==='tools/call'){
      if(request.params?.name==='pilot.claim_task')return 'task.claim';
      if(['pilot.heartbeat','pilot.report_event','pilot.submit_result','pilot.artifact_begin','pilot.artifact_chunk','pilot.artifact_finish'].includes(request.params?.name))return 'task.result';
    }
    return 'task.read';
  }
  async function handleRpc(request,auth){
    let requestId=null;
    try{
      P.fields(request,['jsonrpc','id','method','params']);requestId=request.id;
      const notification=request.method==='notifications/initialized'&&!Object.hasOwn(request,'id');
      if(request.jsonrpc!=='2.0'||(!notification&&!(typeof requestId==='string'&&requestId.length<=100||Number.isSafeInteger(requestId)))||typeof request.method!=='string'||(request.method==='notifications/initialized'&&!notification))return error(null,-32600,'invalid_request');P.bounded(request);
      if(closed)P.fail('mcp_closed',503);
      if(publicDenied)return error(requestId,-32001,'unauthorized');
      if(request.params&&Object.hasOwn(request.params,'_meta')){
        const {_meta,...params}=P.object(request.params);P.object(_meta);
        if(_meta.progressToken!==undefined&&typeof _meta.progressToken!=='string'&&!Number.isSafeInteger(_meta.progressToken))P.fail('invalid_metadata');
        // Metadata is envelope context, never a grant selector or tool argument.
        // The original envelope was bounded above, before metadata is discarded.
        request={...request,params};
      }
      const agentRequest=agentToken(auth),scope=requestScope(request);let p,nodeAccess,resolved,grantId;
      const explicit=agentRequest&&!!resolveAgentConnections;
      const connectionRequest=request.method==='tools/call'&&request.params?.name===connectionTool.name;
      if(explicit&&(['server/discover','tools/list'].includes(request.method)||lifecycleMethods.has(request.method)||connectionRequest)){
        let current;
        try{
          if(auth.length>8192)P.fail('unauthorized',401);
          current=await resolveAgentConnections(auth);
          if(!Array.isArray(current?.connections))P.fail('unauthorized',401);
          // A verified token cannot acquire a local workspace grant by requesting more OAuth scopes.
          if(!current.connections.length)return error(requestId,-32003,'no_active_grant');
        }catch(e){return error(requestId,e.code==='insufficient_scope'?-32003:-32001,e.code==='insufficient_scope'?'insufficient_scope':'unauthorized');}
        if(closed)P.fail('mcp_closed',503);
        const params=request.params||{};let result;
        if(connectionRequest){P.fields(params,['name','arguments']);P.fields(params.arguments||{},[]);result={content:[{type:'text',text:JSON.stringify(current)}],structuredContent:current,isError:false};}
        else if(lifecycleMethods.has(request.method)){
          result=lifecycleResult(request.method,request.params===undefined?{}:request.params);if(notification)return null;
        }else{
          P.fields(params,[]);
          result=request.method==='tools/list'?{tools:agentDefinitions}:{resultType:'complete',supportedVersions:['2026-07-28'],capabilities:{tools:{},...(events?.agentAuthority===true?{events:{}}:{})}};
        }
        return {jsonrpc:'2.0',id:requestId,result};
      }
      if(explicit){
        const params=P.object(request.params||{}),tool=request.method==='tools/call';
        const args=P.object(tool?params.arguments||{}:params);
        grantId=args.grantId;
        if(typeof grantId!=='string'||!new RegExp(grantPattern).test(grantId))P.fail('invalid_id');
        const {grantId:selector,...payload}=args;
        request={...request,params:tool?{...params,arguments:payload}:payload};
      }
      try{
        if(agentRequest){
          if(!resolveAgentPrincipal||auth.length>8192)P.fail('unauthorized',401);
          // The selector is not identity: the trusted resolver authenticates this exact grant.
          resolved=await resolveAgentPrincipal(auth,{scope,...(explicit?{grantId}:{})});
          store.assertAuthenticatedNode(resolved,{scope,requireAgent:true});
        }else resolved=await resolvePrincipal(auth);
        nodeAccess=workspaceAccess?workspaceAccess.forNode(resolved):null;p=nodeAccess?nodeAccess.principal:principal(resolved);
      }catch(e){return error(requestId,agentRequest&&e.code==='insufficient_scope'?-32003:-32001,agentRequest&&e.code==='insufficient_scope'?'insufficient_scope':'unauthorized');}
      if(closed)P.fail('mcp_closed',503);
      const minute=Math.floor(Date.now()/60000),old=rates.get(p.nodeId),entry=old?.minute===minute?old:{minute,count:0};entry.count++;rates.set(p.nodeId,entry);if(entry.count>120)P.fail('rate_limited',429);
      const handleNode=async()=>{
      const params=request.params||{};let result;
      if(agentRequest&&request.method.startsWith('events/')&&events?.agentAuthority!==true)P.fail('agent_events_not_ready',503);
      if(lifecycleMethods.has(request.method)){result=lifecycleResult(request.method,request.params===undefined?{}:request.params);if(notification)return null;}
      else if(request.method==='server/discover'){P.fields(params,[]);result={resultType:'complete',supportedVersions:['2026-07-28'],capabilities:{tools:{},...(events&&(!agentRequest||events.agentAuthority===true)?{events:{}}:{})}};}
      else if(request.method==='tools/list'){P.fields(params,[]);result={tools:definitions};}
      else if(request.method==='tools/call'){P.fields(params,['name','arguments']);const raw=call(p,params.name,params.arguments||{}),value=store.multiUser&&raw?{...raw,workspaceId:p.workspaceId}:raw;result={content:[{type:'text',text:JSON.stringify(value)}],structuredContent:value,isError:false};}
      else if(events&&request.method==='events/list'){P.fields(params,[]);result=events.list(p);}
      else if(events&&request.method==='events/subscribe')result=await events.subscribe(agentRequest?{...p,agentGrant:store.agentSubscriptionBinding(resolved)}:p,params);
      else if(events&&request.method==='events/unsubscribe')result=await events.unsubscribe(agentRequest?{...p,agentGrant:store.agentSubscriptionBinding(resolved)}:p,params);
      else return error(requestId,-32601,'method_not_found');
      return {jsonrpc:'2.0',id:requestId,result};
      };
      if(agentRequest){
        // Tool effects are synchronous inside this request-scoped boundary.
        // Asynchronous events persist server-issued bindings and recheck live grants.
        const current=store.assertAuthenticatedNode(resolved,{scope,requireAgent:true});
        return await store.withWorkspace({workspaceId:current.workspaceId,userId:current.createdBy},handleNode);
      }
      return nodeAccess?await nodeAccess.run(handleNode):await handleNode();
    }catch(e){const reason=e instanceof P.GatewayError?e.code:e.reason||'mcp_error';const invalid=['unsupported_field','unsupported_tool','invalid_object','invalid_metadata','missing_tool_field','invalid_id','invalid_text','sensitive_or_unsafe_field'].includes(reason);return error(requestId,e.rpcCode||(invalid?-32602:-32000),reason);}
  }
  const server=http.createServer(async(req,res)=>{
    function send(status,value,{scope,invalidToken=false,metadata=false}={}){
      if(res.destroyed||res.writableEnded)return;
      const headers={'Content-Type':'application/json','Cache-Control':'no-store',Connection:'close'};
      if(status===202)delete headers['Content-Type'];
      if(status===405)headers.Allow='POST';
      if(resourceProfile&&status===401)headers['WWW-Authenticate']=resourceProfile.challenge({error:invalidToken?'invalid_token':undefined});
      if(resourceProfile&&status===403&&scope)headers['WWW-Authenticate']=resourceProfile.challenge({scope,error:'insufficient_scope'});
      if(metadata)headers['Access-Control-Allow-Origin']='*';
      res.writeHead(status,headers);res.end(req.method==='HEAD'||status===202?undefined:JSON.stringify(value));
    }
    try{
      if(!ready()){send(503,{error:'runtime_starting'});req.resume();return;}
      if(resourceProfile&&['GET','HEAD'].includes(req.method)&&resourceProfile.paths.includes(req.url)){
        if(!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host||'')||req.rawHeaders.filter((_,i)=>i%2===0).filter(h=>h.toLowerCase()==='host').length!==1){send(401,{error:'unauthorized'});req.resume();return;}
        send(200,resourceProfile.metadata,{metadata:true});req.resume();return;
      }
      if(!['POST','GET'].includes(req.method)||req.url!=='/mcp'){send(404,{error:'not_found'});req.resume();return;}
      if(req.headers.origin||req.headers['sec-fetch-site']==='cross-site'){send(403,{error:'cross_origin_denied'});req.resume();return;}
      if(!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host||'')||req.rawHeaders.filter((_,i)=>i%2===0).filter(h=>h.toLowerCase()==='authorization').length!==1){send(401,{error:'unauthorized'});req.resume();return;}
      if(publicDenied){send(401,{error:'unauthorized'});req.resume();return;}
      const auth=req.headers.authorization||'',token=auth.slice(7);
      if(!auth.startsWith('Bearer ')||(agentToken(token)?!resolveAgentPrincipal||token.length>8192:auth.length>256)){send(401,{error:'unauthorized'});req.resume();return;}
      const version=req.headers['mcp-protocol-version'];
      if(req.rawHeaders.filter((_,i)=>i%2===0).filter(h=>h.toLowerCase()==='mcp-protocol-version').length>1||(version!==undefined&&!httpProtocolVersions.has(version))){send(400,{error:'unsupported_protocol_version'});req.resume();return;}
      if(req.method==='GET'){
        // An unsupported SSE stream is still behind the current authentication boundary.
        const reply=await handleRpc({jsonrpc:'2.0',id:0,method:'ping'},token);
        if(reply.error){
          const status=reply.error.code===-32001?401:reply.error.code===-32003?403:400;
          send(status,{error:reply.error.data.reason},{scope:reply.error.data.reason==='insufficient_scope'?'task.read':undefined,invalidToken:status===401});
        }else send(405,{error:'method_not_allowed'});
        req.resume();return;
      }
      if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')||Number(req.headers['content-length'])>262144){send(413,{error:'invalid_body'});req.resume();return;}
      let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>262144)P.fail('payload_too_large',413);chunks.push(chunk);}if(!req.complete||req.aborted)return;
      const request=JSON.parse(Buffer.concat(chunks).toString('utf8')),reply=await handleRpc(request,token);
      if(reply===null){send(202);return;}
      const notification=request&&typeof request==='object'&&!Object.hasOwn(request,'id');
      const status=reply.error?.code===-32001?401:reply.error?.code===-32003?403:reply.error&&(notification||reply.error.code===-32600)?400:200;
      send(status,notification&&reply.error?{jsonrpc:'2.0',error:reply.error}:reply,{scope:reply.error?.data?.reason==='insufficient_scope'?requestScope(request):undefined,invalidToken:reply.error?.code===-32001});
    }catch(e){req.resume();send(e instanceof P.GatewayError?e.status:400,{error:'invalid_request'});}
  });server.maxConnections=16;server.requestTimeout=40000;server.headersTimeout=10000;server.keepAliveTimeout=1000;server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});const listen=server.listen.bind(server);server.listen=(...args)=>{if(args[1]!=='127.0.0.1')P.fail('loopback_binding_required');return listen(...args);};
  async function close(){if(closed)return;closed=true;for(const socket of sockets)socket.destroy();if(server.listening)await new Promise(resolve=>server.close(resolve));}
  return {handleRpc,server,close};
}
module.exports={createPilotMcp};
