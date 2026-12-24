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
const passage=(s,picked)=>({...s,focus:[1,8],blocks:[s],selection:picked?{start_char:1,end_char:8,text:s.text,cover:[s.window_id],span_sha256:s.span_sha256}:null,receipt:picked?{proof:proof(s),binding:'0'.repeat(64),selection:[1,8]}:null});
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
