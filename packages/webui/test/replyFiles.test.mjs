import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
const bundle = await build({entryPoints:[new URL('../src/components/replyFiles.ts',import.meta.url).pathname],bundle:true,platform:'node',format:'esm',write:false})
const {buildReplyFileGroups}=await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
const file=(id,extra={})=>({version:1,deliveryId:id,targetKind:'session',targetId:'demo/main',fileName:'report.png',mimeType:'image/png',sizeBytes:123,downloadPath:'/cache/report.png',downloadNodeId:'master',sourceNodeId:'remote-a',...extra})
const input=text=>({role:'user',parts:[{text}]})
const output=text=>({role:'model',parts:[{text}]})
const sent=(id,artifact,extra={})=>({role:'tool',parts:[{functionResponse:{name:'send_file',tool_use_id:id,response:{fileDelivery:artifact,...extra}}}]})

test('receipts appear immediately, follow the reply tail, retain distinct same-name deliveries, and stay in their input-bounded span',()=>{
 const first=sent('call-a',file('a')), second=sent('call-b',file('b',{downloadPath:'/cache/second.png'}))
 assert.equal(buildReplyFileGroups([input('request'),first],'demo/main')[0].endIndex,1)
 const groups=buildReplyFileGroups([input('request'),first,second,output('answer'),input('next'),sent('call-c',file('c')),output('next answer')],'demo/main')
 assert.deepEqual(groups.map(g=>[g.startIndex,g.endIndex,g.files.map(f=>f.deliveryId)]),[[0,3,['a','b']],[4,6,['c']]])
 assert.equal(groups[0].key,buildReplyFileGroups([input('request'),first],'demo/main')[0].key)
 assert.deepEqual(buildReplyFileGroups([first,first],'demo/main')[0].files.map(f=>f.deliveryId),['a'])
})
test('only successful current-target deliveries are exposed, never writes, model prose, failed sends, or other destinations',()=>{
 const cases=[sent('x',file('other',{targetId:'elsewhere/main'})),sent('x',file('telegram',{targetKind:'channel',targetId:'telegram:room'})),sent('x',file('failure'),{error:'failed'}),{role:'tool',parts:[{functionResponse:{name:'write',tool_use_id:'w',response:{fileDelivery:file('fake')}}}]},output(JSON.stringify({fileDelivery:file('prose')}))]
 for(const value of cases)assert.deepEqual(buildReplyFileGroups([value],'demo/main'),[])
 assert.equal(buildReplyFileGroups([sent('x',file('webui',{targetKind:'channel',targetId:'webui:demo/main'}))],'demo/main')[0].files.length,1)
 for(const patch of [{downloadNodeId:'remote-a'},{downloadPath:'relative'},{sizeBytes:-1},{fileName:'../bad'},{version:3},{downloadPath:undefined,location:{kind:'agent',agent:'main',path:'a.png'}}])assert.deepEqual(buildReplyFileGroups([sent('bad',file('invalid',patch))],'demo/main'),[])
})
test('structured ToolScript and unified-tool receipts survive nested returns without parsing stdout',()=>{
 const msg={role:'tool',parts:[{functionResponse:{name:'run_script',tool_use_id:'s',response:{result:{files:[{fileDelivery:file('a')},{fileDelivery:file('b')}],stdout:JSON.stringify({fileDelivery:file('not-a-receipt')})}}}}]}
 assert.deepEqual(buildReplyFileGroups([msg],'demo/main')[0].files.map(f=>f.deliveryId),['a','b'])
})
test('legacy direct sends use paired intent and structured fullPath without guessing text success or inventing sizes',()=>{
 const call={role:'model',parts:[{functionCall:{id:'old',name:'send_file',args:{filePath:'chart.png'}}}]}
 const result={role:'tool',parts:[{functionResponse:{name:'send_file',tool_use_id:'old',response:{fullPath:'/files/chart.png',output:'legacy receipt'}}}]}
 const legacy=buildReplyFileGroups([call,result],'demo/main')[0].files[0]
 assert.equal(legacy.fileName,'chart.png');assert.equal(legacy.mimeType,'image/png');assert.equal(legacy.sizeBytes,undefined)
 assert.deepEqual(buildReplyFileGroups([result],'demo/main'),[])
 assert.deepEqual(buildReplyFileGroups([{...call,parts:[{functionCall:{...call.parts[0].functionCall,args:{sessionId:'other',filePath:'chart.png'}}}]},result],'demo/main'),[])
})
test('version 2 receipts carry exactly one of a physical path or an Agent-store location',()=>{
 const location={kind:'agent',agent:'main',path:'.temp/sent-files/webui/report.pdf'}
 const store=(id,extra={})=>({version:2,deliveryId:id,targetKind:'session',targetId:'demo/main',fileName:'report.pdf',mimeType:'application/pdf',sizeBytes:5,location,sourceNodeId:'fixture/target',...extra})
 const [stored]=buildReplyFileGroups([sent('s',store('s',{location:{...location,extra:'dropped'}}))],'demo/main')[0].files
 assert.deepEqual(stored,{version:2,deliveryId:'s',targetKind:'session',targetId:'demo/main',fileName:'report.pdf',mimeType:'application/pdf',sizeBytes:5,location,sourceNodeId:'fixture/target'})
 assert.equal(buildReplyFileGroups([sent('p',file('p',{version:2}))],'demo/main')[0].files[0].downloadPath,'/cache/report.png')
 const invalid=[{downloadPath:'/cache/report.pdf',downloadNodeId:'master'},{downloadNodeId:'master'},{downloadPath:'/cache/report.pdf'},{location:{...location,kind:'node'}},{location:{...location,agent:'a/b'}},{location:{...location,agent:''}},{location:{...location,path:'/abs'}},{location:{...location,path:'../x'}},{location:{...location,path:'a//b'}},{location:{...location,path:'./a'}},{location:{...location,path:'a\\b'}},{location:{...location,path:'a\u0001b'}},{location:{...location,path:''}},{location:'main/.temp/x'},{version:1}]
 for(const patch of invalid)assert.deepEqual(buildReplyFileGroups([sent('bad',store('invalid',patch))],'demo/main'),[],JSON.stringify(patch))
})
test('a caption comes from the call that sent the file, or from the script record that names its delivery',()=>{
 const call=(id,name,args)=>({role:'model',parts:[{functionCall:{id,name,args}}]})
 const caption=(...messages)=>buildReplyFileGroups(messages,'demo/main')[0].files.map(f=>f.caption)
 assert.deepEqual(caption(call('a','send_file',{filePath:'report.png',caption:'  Two lines\nof text  '}),sent('a',file('a'))),['Two lines\nof text'])
 assert.deepEqual(caption(call('a','ctl',{command:'file send report.png --caption "In quotes"'}),sent('a',file('a'))),['In quotes'])
 assert.deepEqual(caption(call('a','ctl',{command:'file send report.png --caption @note',values:{note:'From a value'}}),sent('a',file('a'))),['From a value'])
 assert.deepEqual(caption(call('a','call_tool',{toolId:'builtin:send_file',args:{filePath:'report.png',caption:'Unified'}}),sent('a',file('a'))),['Unified'])
 assert.deepEqual(caption(call('a','send_file',{filePath:'report.png',caption:' '}),sent('a',file('a'))),[undefined])
 // Older records name only the path of the file.
 assert.deepEqual(caption(call('a','send_file',{filePath:'chart.png',caption:'Old'}),{role:'tool',parts:[{functionResponse:{name:'send_file',tool_use_id:'a',response:{fullPath:'/files/chart.png'}}}]}),['Old'])
 // A script's captions go by delivery, also when a later result of a paused run returns the file.
 const script=(name,subCalls,result)=>({role:'tool',parts:[{functionResponse:{name,tool_use_id:name,__meta:{toolScriptSubCalls:subCalls},response:{result}}}]})
 assert.deepEqual(caption(script('run_script',[{name:'send_file'},{fileCaption:{deliveryId:'b',text:'Second'}}],{}),script('continue_script',[],[{fileDelivery:file('a')},{fileDelivery:file('b')}])),[undefined,'Second'])
})
