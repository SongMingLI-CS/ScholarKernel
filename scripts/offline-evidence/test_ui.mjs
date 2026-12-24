// Exercise app.js with delayed clipboard and HTTP completions. Node standard library only.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const read = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8');
const js=read('app.js'), html=read('index.html');
const ids=Array.from(html.matchAll(/\bid="([^"]+)"/g),m=>m[1]);
class Field{
  constructor(){Object.assign(this,{children:[],listeners:{},dataset:{},value:'',hidden:false,disabled:false,open:false,classList:{remove(){},toggle(){}},scrollTop:0,validity:{valid:true}});}
  addEventListener(name,fn){(this.listeners[name]||=[]).push(fn);}
  fire(name){return Promise.all((this.listeners[name]||[]).map(fn=>fn({target:this})));}
  focus(){} select(){} scrollIntoView(){} setAttribute(k,v){this[k]=v;}removeAttribute(k){delete this[k];}
  showModal(){this.open=true;} close(){this.open=false;return this.fire('close');}
  getBoundingClientRect(){return {top:100}}
  querySelector(){return this.children.find(x=>x.className==='focus');}
  append(...xs){this.children.push(...xs);}replaceChildren(...xs){this.children=[...xs];}
  get textContent(){return this.children.map(x=>typeof x==='string'?x:x.textContent).join('');}
  set textContent(v){this.children=[v];}
  get valueAsNumber(){return Number(this.value);}
}
function promiseBox(){let resolve,reject;const p=new Promise((a,b)=>{resolve=a;reject=b});return {p,resolve,reject};}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const a={title:'ONE',work_id:'work1',year:2019,physical_page:2,physical_pages:10,window_id:'c:1',locator:'a'.repeat(64),start_char:1,end_char:8,text:'FIRST-A',span_sha256:'1'.repeat(64),score:1};
const b={...a,title:'TWO',work_id:'work2',window_id:'c:2',locator:'b'.repeat(64),text:'OTHER-B'};
const proof=(s,rev='current')=>({revision:rev,references:[{window_id:s.window_id,locator:s.locator}]});
const passage=(s,picked)=>({...s,revision:'current',pdf_sha256:'a'.repeat(64),page_sha256:'b'.repeat(64),
 mode:'manual_passage',semantic_support:'unassessed',original_verified:true,release_answer:false,answer:null,focus:[1,8],blocks:[s],selection:picked?{start_char:1,end_char:8,text:s.text,cover:[s.window_id],span_sha256:s.span_sha256}:null,receipt:picked?{proof:proof(s),binding:'0'.repeat(64),selection:[1,8]}:null});
async function fresh(){
 const dom=Object.fromEntries(ids.map(id=>[id,new Field()]));
 const q=id=>{assert.ok(dom[id],id);return dom[id];};
 const doc=Object.assign(new Field(),{getElementById:q,querySelector:()=>({content:'synthetic'}),querySelectorAll:()=>[],createElement:()=>new Field(),createTextNode:t=>t});
 const routes=[],copies=[];
 const fetch=(url,data)=>{
  assert.ok(url.startsWith('/api/'));
  const record={url:url.slice(5),request:JSON.parse(data.body),...promiseBox()};
  routes.push(record); return record.p.then(json=>({ok:true,json:async()=>json}));
 };
 const c=vm.createContext({document:doc,window:new Field(),navigator:{clipboard:{writeText:v=>{const d={v,...promiseBox()};copies.push(d);return d.p;}}},fetch,matchMedia:()=>({matches:false}),URL:{revokeObjectURL(){}}});
 const run=code=>vm.runInContext(code,c,{timeout:1000});
 run(js);
 async function served(url,data){const m=routes.shift();assert.equal(m?.url,url);m.resolve(data);await tick();return m.request;}
 await served('status',{revision:'current',topics:[],works:2,physical_pages:15});
 await served('search',{items:[a,b],terms:['query'],elapsed_ms:1});
 const click=id=>{assert.ok(!q(id).disabled,id);return q(id).fire('click')};
 const input=(id,v)=>{q(id).value=v;return q(id).fire('input')};
 async function compared(){await click('save');await click('compare');await served('verify',{items:[a],raw_characters:7});}
 async function open(){await click('openPassage');await served('passage',passage(a,false));}
 return {q,run,served,click,input,compared,open,routes,copies};
}
async function exercise(){
 const out=[];
 function add(caseId,ok,notes){out.push({caseId,passed:!!ok,notes});}
 for(const reject of [false,true]){
  const {q,run,served,click,copies}=await fresh();
  const pending=click('copy');await served('verify',{items:[a]});assert.ok(copies[0].v.includes('FIRST-A'));
  run('select(1,false)');assert.equal(q('title').textContent,'TWO');
  if(reject)copies[0].reject(new Error('clipboard denied'));else copies[0].resolve();
  await pending;
  const content=q('copied').children[0]?.value||q('copied').textContent;
  add('candidate_copy_after_switch_'+(reject?'denied':'success'),!content,{selected:q('title').textContent,staleTextDisplayed:content.includes('FIRST-A'),messageAfterSwitch:!!content});
 }
 for(const reject of [false,true]){
  const {q,compared,click,copies,run}=await fresh();await compared();
  const pending=click('copyRefs');assert.equal(copies[0].v,JSON.stringify(proof(a)));
  await click('clearRefs');const after=q('compareStatus').textContent;
  if(reject)copies[0].reject(new Error('clipboard denied'));else copies[0].resolve();
  await pending;
  add('list_copy_after_clear_'+(reject?'denied':'success'),!q('refsInput').value&&q('compareStatus').textContent===after,{savedRefs:run('state.refs.length'),oldReferencesReturned:!!q('refsInput').value,statusChanged:q('compareStatus').textContent!==after});
 }
 for(const legacy of [true,false]){
  const {q,input,served,click,compared}=await fresh();await compared();
  await input('refsInput',JSON.stringify(proof(a,legacy?'v2':'current')));
  await click(legacy?'importV2':'loadRefs');
  const newer=JSON.stringify(proof(b));await input('refsInput',newer);
  await served(legacy?'import-v2':'verify',{items:[a],raw_characters:7});
  add('list_edit_during_'+(legacy?'import':'restore'),q('refsInput').value===newer&&q('comparison').children.length===0&&q('copyRefs').disabled,{newInputKept:q('refsInput').value===newer,oldItems:q('comparison').children.length,oldCopyEnabled:!q('copyRefs').disabled});
 }
 {
  const {q,input,compared}=await fresh();await compared();
  await input('refsInput',JSON.stringify(proof(b)));
  add('list_edit_after_success',!q('comparison').children.length&&q('copyRefs').disabled&&q('showMath').disabled,{oldItems:q('comparison').children.length,oldCopyEnabled:!q('copyRefs').disabled,oldMathEnabled:!q('showMath').disabled});
 }
 {
  const {q,input,served,click,open}=await fresh();await open();
  const pending=click('checkPassage');await input('lo','2');await served('passage',passage(a,true));await pending;
  add('passage_edit_during_check',q('copyPassage').hidden&&!q('exactText').textContent,{oldExcerpt:q('exactText').textContent});
 }
 {
  const {q,input,served,click,open}=await fresh();await open();
  await input('receiptInput',JSON.stringify(passage(a,true).receipt));await click('replayPassage');
  await input('receiptInput','edited');await served('replay',passage(a,true));
  add('passage_edit_during_replay',q('receiptInput').value==='edited'&&q('copyPassage').hidden&&!q('exactText').textContent,{oldExcerpt:q('exactText').textContent,keptInput:q('receiptInput').value==='edited'});
 }
 {
  const {q,input,served,click,open,copies}=await fresh();await open();
  let pending=click('checkPassage');await served('passage',passage(a,true));await pending;
  pending=click('copyPassage');await input('receiptInput','edited');copies[0].reject(new Error('clipboard denied'));await pending;
  add('passage_edit_during_fallback',q('receiptInput').value==='edited'&&q('copyPassage').hidden&&!q('exactText').textContent,{oldExcerpt:q('exactText').textContent,keptInput:q('receiptInput').value==='edited'});
 }
 {
  const {q,input,served,click,open,routes}=await fresh();await open();
  await input('receiptInput',JSON.stringify(passage(b,true).receipt));
  if(!q('checkPassage').disabled&&!q('passageView').hidden){
   const pending=click('checkPassage');if(routes.length)await served('passage',passage(a,true));await pending;
  }
  add('mixed_receipt_and_fresh_check',!q('receiptInput').value||q('copyPassage').hidden||!q('exactText').textContent,{uncheckedInputPresent:!!q('receiptInput').value,oldExcerpt:q('exactText').textContent,copyEnabled:!q('copyPassage').hidden});
 }

 for (const which of ['verify','write']) {
  const {q,run,served,click,copies}=await fresh();
  const pending=click('copy');
  if(which==='write')await served('verify',{items:[a]});
  run('select(1,false);select(0,false)');
  if(which==='verify')await served('verify',{items:[a]});
  if(copies.length)copies[0].reject(new Error('clipboard denied'));
  await pending;
  add('return_to_candidate_during_'+which,!q('copied').textContent&&!q('copied').children[0]?.value&&(which==='write'||!copies.length),{clipboardAttempts:copies.length});
 }
 {
  const {q,input,click,compared,copies}=await fresh();await compared();
  const pending=click('copyRefs');
  const draft=JSON.stringify(proof(b));await input('refsInput',draft);
  copies[0].reject(new Error('clipboard denied'));await pending;
  add('new_list_during_denied_copy',q('refsInput').value===draft&&q('showMath').disabled,{draftKept:q('refsInput').value===draft});
 }
 {
  const {q,input,click,compared,served,run}=await fresh();await compared();
  const draft=JSON.stringify(proof(b));await input('refsInput',draft);
  await click('loadRefs');await served('verify',{items:[b],raw_characters:7});
  add('fresh_restore_still_works',!q('refsInput').value&&q('comparison').children.length===1&&!q('copyRefs').disabled&&!q('showMath').disabled&&run('state.refs[0].locator')===b.locator,{savedRefs:run('state.refs.length')});
 }
 for(const t of out)console.log(t.passed?'PASS':'FAIL',t.caseId);
 assert.deepEqual(out.filter(x=>!x.passed),[]);
}
await exercise();
// In-browser phrase lookup must never transmit a draft, revive a receipt, or imply support.
async function testQuoteLookup(){
 const {run}=await fresh();
 const cases=[
  ['𠀂α🐾甲乙γ','甲乙','exact',3,5],
  ['前a\nb后','a\nb','exact',1,4],
  ['a b, a\nb','a b','exact',0,3],
  ['A\r\n B','A B','layout',0,5],
  ['A\t \tB','A B','layout',0,5],
  ['x–10.0\nm²','–10.0 m²','layout',1,9],
  ['aaaa','aaa','ambiguous'],
  ['a\na\na','a a','ambiguous'],
  ['红\n色和红\t色','红 色','ambiguous'],
  ['x\n \ny','x y','paragraph'],
  ['1\r\n \r\nkg','1 kg','paragraph'],
  ['x'+' '.repeat(240)+'y','x y','long'],
  ['1.2\nm²','1.2 m2','absent'],
  ['1.2\nm²','1.2 mm²','absent'],
  ['3.1\nm','3.1  m','absent'],
  ['1.2\nm','-1.2 m','absent'],
  ['1.2 m','1.2\nm','absent'],
  ['10\u00a0kHz','10 kHz','absent'],
  ['a\u0301b','áb','absent'],
  ['alpha','Alpha','absent'],
  ['A\u200bb','Ab','absent'],
  ['xy','x','invalid'],['xy',' xy','invalid'],['xy','xy ','invalid'],
  ['xy','','invalid'],['x'.repeat(241),'x'.repeat(241),'invalid'],
  ['x'.repeat(240),'x'.repeat(240),'exact',0,240],
  ['a\ud800b','a\ud800b','invalid'],
  ['c\nd','c d','layout',0,3],
  ['🛶'.repeat(239)+'甲','🛶'.repeat(239)+'甲','exact',0,240],
 ];
 for(const [s,phrase,kind,lo,hi] of cases){
  const r=run('locatePhrase('+JSON.stringify(s)+','+JSON.stringify(phrase)+')');
  assert.deepEqual([r.kind,r.lo,r.hi],[kind,lo,hi],kind+': '+JSON.stringify(phrase));
 }
 console.log('PASS',cases.length,'phrase and coordinate cases');
 {
  const {open,q,input,click,routes,served}=await fresh();
  await open();await input('phrase','FIRST-A');
  assert.equal(q('lo').value,'');assert.equal(q('hi').value,'');
  await click('findPhrase');
  assert.equal(q('lo').value,'1');assert.equal(q('hi').value,'8');
  assert.ok(q('phraseMessage').textContent.includes('逐字'));
  assert.ok(q('passageResult').hidden&&q('copyPassage').hidden&&!routes.length);
  const pending=click('checkPassage');
  assert.ok(!JSON.stringify(routes[0].request).includes('FIRST-A'));
  await input('phrase','ABSENT');await served('passage',passage(a,true));await pending;
  assert.ok(q('passageResult').hidden&&q('copyPassage').hidden);
  await click('findPhrase');assert.equal(q('lo').value,'');assert.equal(q('hi').value,'');
  assert.ok(q('phraseMessage').textContent.includes('没有'));
  await click('resetBounds');assert.equal(q('phrase').value,'');
  await input('phrase','FIRST');await input('lo','2');assert.equal(q('phrase').value,'');
  await input('phrase','FIRST');await input('receiptInput','{}');assert.equal(q('phrase').value,'');
  await input('phrase','FIRST');await click('findPhrase');assert.equal(q('receiptInput').value,'{}');
  assert.ok(!q('lo').value&&!q('hi').value&&q('copyPassage').hidden&&!routes.length);
  await q('passageDialog').close();assert.ok(!q('phrase').value&&!q('phraseMessage').textContent);
 }
 console.log('PASS phrase edits and pending evidence checks');
}
await testQuoteLookup();
async function bindingRaces(){
 const failed=[];
 const ensure=(desc,yes)=>{if(!yes)failed.push(desc)};
 for(const k of ['sliced','receipt']){
  const {q,input,click,open,run}=await fresh();
  await open();await input('phrase','FIRST-A');await click('findPhrase');
  if(k==='receipt'){await input('receiptInput','{}');await input('receiptInput','');}
  else run('document.getElementById("passageText").contains=()=>true;document.getSelection=()=>({rangeCount:1,isCollapsed:false,getRangeAt:()=>({toString:()=>"\\uD83D"})});document.createRange=()=>({selectNodeContents(){},setEnd(){},toString:()=>""});document.fire("selectionchange")');
  ensure(k+' must clear stale bounds',!q('lo').value&&!q('hi').value&&!q('phrase').value&&run('phrasePick===null'));
 }
 const faults={
  valid(){},page(r){r.physical_page++},work(r){r.work_id='other'},pdf(r){r.pdf_sha256='f'.repeat(64)},
  pageDigest(r){r.page_sha256='f'.repeat(64)},revision(r){r.revision='unknown'},
  proof(r){r.receipt.proof=proof(b)},injectedProof(r){r.receipt.proof.secret='x'},
  range(r){r.receipt.selection=[2,8]},binding(r){r.receipt.binding='no'},
  support(r){r.semantic_support='accepted'},released(r){r.release_answer=true},
  malformed(r){delete r.original_verified},drift(r){r.text='__FIRST'},focus(r){r.focus=[2,8]},
  cover(r){r.selection.cover=['c:42']},block(r){r.blocks[0].span_sha256='f'.repeat(64)},
  position(r){r.selection.start_char++},quote(r){r.selection.text='WRONG'}
 };
 for(const [name,change] of Object.entries(faults)){
  const {q,open,click,served,input}=await fresh();await open();await input('phrase','FIRST-A');await click('findPhrase');
  const pending=click('checkPassage'),r=structuredClone(passage(a,true));change(r);
  await served('passage',r);await pending;
  ensure(name,name==='valid'?!q('copyPassage').hidden&&q('exactText').textContent===a.text:
     q('copyPassage').hidden&&!q('exactText').textContent&&!q('lo').value&&!q('hi').value);
 }
 assert.deepEqual(failed,[]);
 console.log('PASS',Object.keys(faults).length+2,'source and stale selection cases');
}
await bindingRaces();
