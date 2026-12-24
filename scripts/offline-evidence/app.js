"use strict";
const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="session"]').content;
const state = {revision: "", refs: [], verification: 0, items: [], selected: null, terms: [], within: "", tab: "text", url: "", seq: 0, topics: new Map()};
let candidateCopy=0, listCopy=0;
const write = (id, v) => { $(id).textContent = v; };
const elem = (name, cl, text) => {
  const node = document.createElement(name);
  if (cl) node.className = cl;
  if (text != null) node.textContent = text;
  return node;
};
async function post(api, data) {
  const r = await fetch("/api/" + api, {
    method: "POST",
    headers: {"Content-Type": "application/json", "X-Scholar-Token": token},
    cache: "no-store", body: JSON.stringify(data)
  });
  if (!r.ok) throw new Error((await r.json()).error || "请求未完成");
  return api === "page" ? r.blob() : r.json();
}
function highlight(holder, text) {
  const words = state.terms.filter(v => v.length > 1);
  holder.replaceChildren();
  if (!words.length) {holder.textContent = text;return;}
  // Terms are plain validated words from the local tokenizer. No raw HTML injection.
  const pattern = new RegExp("(" + words.map(s => s.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|") + ")", "giu");
  text.split(pattern).forEach((s, i) => holder.append(i%2 ? elem("mark","",s) : document.createTextNode(s)));
}
function summary(t) {
  const clean = t.replace(/\u0002\s*/g,"").replace(/\s+/g," ").trim();
  const low = clean.toLowerCase();
  const hits = state.terms.filter(v => v.length > 1).map(v => low.indexOf(v)).filter(i => i >= 0);
  const start = hits.length ? Math.max(0,Math.min(...hits)-42) : 0;
  return (start ? "…":"") + clean.slice(start,start+190) + (clean.length > start+190 ? "…" : "");
}
function discardImage() {
  if (state.url) URL.revokeObjectURL(state.url);
  state.url = ""; $("image").removeAttribute("src");$("image").hidden=true;$("zoom").classList.remove("large");
}
async function tab(name) {
  state.tab=name;
  for(const n of ["text","page","proof"]) {
    $(n+"Tab").setAttribute("aria-pressed",String(n===name));$(n+"Pane").hidden = n!==name;
  }
  if(name!=="page" || state.url || !state.selected) return;
  const loc=state.selected.locator;
  write("loading","正在核对 PDF 指纹并读取物理页…");
  try {
    const blob=await post("page",{locator:loc});
    if(state.selected?.locator!==loc || state.url) return;
    state.url=URL.createObjectURL(blob);$("image").src=state.url;$("image").hidden=false;
    write("loading","点击原页放大或还原。");
  } catch (err) {if(state.selected?.locator===loc)write("loading",err.message);}
}
function select(i, move=true) {
  candidateCopy++;
  const item = state.items[i];state.selected=item;discardImage();
  document.querySelectorAll(".candidate").forEach((n,j)=>n.setAttribute("aria-pressed",String(i===j)));
  $("empty").hidden=true;$("paper").hidden=false;
  write("title",item.title);
  write("where","物理页 "+item.physical_page+" / "+item.physical_pages+"  ·  ["+item.start_char+", "+item.end_char+")");
  write("metadata",[item.year,item.venue || item.publisher,item.work_id].filter(Boolean).join("   ·   "));
  highlight($("quote"),item.text);
  write("note",item.source_flags ? "原页含断词或特殊字符。涉及数值与表格时，请切换到 PDF 原页核对。" : "字符范围以原 PDF 物理页为准。请结合上下文核实对象、条件与单位。");
  const details=$("details");details.replaceChildren();
  for(const [label,v] of [["作品 ID",item.work_id],["DOI",item.doi || "未登记"],["抽样主题",state.topics.get(item.topic)],["窗口",item.window_id],["物理页",item.physical_page],["字符区间","["+item.start_char+", "+item.end_char+")"],["原件 SHA-256",item.pdf_sha256],["原页 SHA-256",item.page_sha256],["片段 SHA-256",item.span_sha256],["检索得分",item.score.toFixed(5)]]) {
    details.append(elem("dt","",label),elem("dd","",v));
  }
  write("copied","");write("within",state.within ? "取消本文限定" : "仅在本文检索");
  refreshRefs();
  tab("text");
  if(move && matchMedia("(max-width: 860px)").matches) $("reader").scrollIntoView({block:"start"});
}
function render(r) {
  state.items=r.items;state.terms=r.terms;
  write("resultTitle","候选片段 · "+r.items.length);
  write("duration",Math.round(r.elapsed_ms)+" ms");
  write("matches","检索词  "+r.terms.join("  ·  "));
  write("status",r.items.length ? "" : r.message);
  const list=$("results");list.replaceChildren();
  for(const [i,item] of r.items.entries()) {
    const card=elem("button","candidate");card.type="button";
    const line=elem("span","line");
    line.append(elem("span","index",String(i+1).padStart(2,"0")),elem("span","small",item.year+"  ·  "+state.topics.get(item.topic)),elem("span","page","第 "+item.physical_page+" 页"));
    const desc=elem("span","excerpt"); highlight(desc,summary(item.text));
    card.append(line,elem("strong","",item.title),desc);card.addEventListener("click",()=>select(i));list.append(card);
  }
  if(r.items.length)select(0,false);
}

async function search() {
  if(!$("q").value.trim())return $("q").focus();
  const seq=++state.seq;
  const filters={};
  if($("topic").value)filters.topic=$("topic").value;
  if($("from").value)filters.year_from=Number($("from").value);
  if($("to").value)filters.year_to=Number($("to").value);
  if(state.within)filters.work_id=state.within;
  state.items=[];state.selected=null;discardImage();
  candidateCopy++;
  $("paper").hidden=true;$("empty").hidden=false;$("results").replaceChildren();
  write("resultTitle","候选片段");write("duration","");write("matches","");write("status","正在检索并复核原件…");
  $("go").disabled=true;
  try {
    const r=await post("search",{query:$("q").value,filters,match:$("match").value,expand:$("expand").checked,diverse:$("diverse").checked,limit:5});
    if(seq===state.seq)render(r);
  } catch(err) {
    if(seq===state.seq)write("status",err.message);
  } finally {if(seq===state.seq)$("go").disabled=false;}
}
function restrict(id) {
  state.within=id;$("book").hidden=!id;
  $("diverse").disabled=!!id;
  if(id)write("book","限定 "+id+" ×");
}
function reset(){
  $("from").value="";$("to").value="";$("topic").value="";$("match").value="any";
  $("expand").checked=true;$("diverse").checked=true;restrict("");
}
$("book").addEventListener("click",()=>{restrict("");search();});
$("reset").addEventListener("click",()=>{reset();search();});
$("within").addEventListener("click",()=>{restrict(state.within?"":state.selected.work_id);search();$("q").focus();});
$("back").addEventListener("click",()=>document.querySelector('.candidate[aria-pressed="true"]')?.focus());
$("search").addEventListener("submit",ev=>{ev.preventDefault();search();});
document.querySelectorAll("[data-q]").forEach(btn=>btn.addEventListener("click",()=>{reset();$("q").value=btn.dataset.q;search();}));
for(const n of ["text","page","proof"])$(n+"Tab").addEventListener("click",()=>tab(n));
$("zoom").addEventListener("click",()=>$("zoom").classList.toggle("large"));
$("how").addEventListener("click",()=>$("help").showModal());
$("copy").addEventListener("click",async()=>{
  const r=state.selected;
  if(!r)return;
  const attempt=++candidateCopy;
  const current=()=>attempt===candidateCopy && state.selected===r;
  write("copied","");
  let v;
  try {
    const checked=await post("verify",referenceSet([stub(r)]));
    if(!current()) return;
    v=checked.items[0];
  } catch(e) {
    if(current()) write("copied",e.message);
    return;
  }
  const note=[v.title+" ("+v.year+")",v.work_id+(v.doi?" · DOI "+v.doi:""),"物理页 "+v.physical_page+" · Unicode ["+v.start_char+", "+v.end_char+")","",v.text,"","PDF SHA-256 "+v.pdf_sha256,"Page SHA-256 "+v.page_sha256,"Span SHA-256 "+v.span_sha256,"候选原文，事实支持程度待核对。"].join("\n");
  try {
    await navigator.clipboard.writeText(note);
    if(current())write("copied","已复制");
  } catch {
    if(!current())return;
    const box=elem("textarea","copybox");box.value=note;box.readOnly=true;box.setAttribute("aria-label","可复制的原文和出处");
    $("copied").replaceChildren(box);box.focus();box.select();
  }
});
document.addEventListener("keydown",e=>{
  if(e.key==="/" && !["INPUT","TEXTAREA","SELECT"].includes(e.target.tagName) && !$("help").open){
    e.preventDefault();$("q").focus();$("q").select();
  }
});
window.addEventListener("pagehide",discardImage);
async function start(){
  try {
    const a=await post("status",{});
    state.revision=a.revision;
    for(const t of a.topics) {
      state.topics.set(t.id,t.label);
      const opt=elem("option","",t.label+" · "+t.n);opt.value=t.id;$("topic").append(opt);
    }
    write("health","本机离线");
    write("scope",a.works.toLocaleString("zh-CN")+" 篇论文  /  "+a.physical_pages.toLocaleString("zh-CN")+" 个物理页");
    $("match").value="all";$("q").value="湖面温度";await search();
  } catch(err){write("health","校验未完成");write("status",err.message);}
}
function stub(v) {return {window_id:v.window_id,locator:v.locator};}
function referenceSet(refs) {return {revision:state.revision,references:refs};}
function refreshRefs() {
  const active=state.refs.some(v=>v.locator===state.selected?.locator);
  write("compare","对照 "+state.refs.length+" / 5");
  write("save",active?"移出对照":state.refs.length===5?"对照已满":"加入对照");
  $("save").disabled=!active && state.refs.length===5;
  $("save").setAttribute("aria-pressed",String(active));
}
function invalidateView() {
  clearMath();
  $("comparison").replaceChildren();
  $("copyRefs").disabled=true;
  write("compareStatus","");
  return ++state.verification;
}
async function showRefs(payload,legacy=false) {
  const id=invalidateView();
  if(!payload) {
    if(!state.refs.length) {
      write("compareStatus","可从检索结果中加入片段，或粘贴清单。");
      return;
    }
    payload=referenceSet(state.refs);
  }
  if(!legacy && payload?.revision!==state.revision) {write("compareStatus","清单版本不符，请重新检索。");return;}
  write("compareStatus","正在核对原件…");
  try {
    const r=await post(legacy?"import-v2":"verify",payload);
    if(id!==state.verification || !$("compareDialog").open) return;
    state.refs=r.items.map(stub);
    refreshRefs();
    $("refsInput").value="";
    $("copyRefs").disabled=false;$("showMath").disabled=false;
    const count=new Set(r.items.map(m=>m.work_id)).size;
    write("compareStatus",(legacy?"v2 已重新核验 · ":"")+count+" 篇 · "+r.items.length+" 段 · "+r.raw_characters.toLocaleString("zh-CN")+" 字符，原件已核对");
    for(const [index,v] of r.items.entries()) {
      const article=elem("article","verified");
      const heading=elem("div","line");
      const del=elem("button","remove link","移出");
      del.setAttribute("aria-label","移出第 "+(index+1)+" 个片段");
      del.addEventListener("click",()=>{
        state.refs=state.refs.filter(x=>x.locator!==v.locator);
        refreshRefs();showRefs();
      });
      heading.append(elem("span","index",String(index+1).padStart(2,"0")),elem("span","",v.year+" · 物理页 "+v.physical_page+" · ["+v.start_char+", "+v.end_char+")"),del);
      article.append(heading,elem("h3","",v.title),elem("p","byline",[v.work_id,v.doi].filter(Boolean).join(" · ")),elem("blockquote","",v.text));
      const inspect=elem("button","openPassage link","核查同页连续原文");
      inspect.addEventListener("click",()=>inspectBlock(v));
      article.append(inspect);
      $("comparison").append(article);
    }
  } catch(e) {if(id===state.verification)write("compareStatus",e.message);}
}
$("save").addEventListener("click",()=>{
  const r=state.selected;
  if(!r)return;
  const i=state.refs.findIndex(x=>x.locator===r.locator);
  if(i>=0)state.refs.splice(i,1);
  else if(state.refs.length<5)state.refs.push(stub(r));
  refreshRefs();
});
$("compare").addEventListener("click",()=>{$("compareDialog").showModal();showRefs();});
$("exitCompare").addEventListener("click",()=>$("compareDialog").close());
$("compareDialog").addEventListener("close",()=>{invalidateView();$("refsInput").value="";});
$("clearRefs").addEventListener("click",()=>{state.refs=[];refreshRefs();showRefs();$("refsInput").value="";});
$("refsInput").addEventListener("input",()=>{
  invalidateView();
  write("compareStatus",$("refsInput").value.trim()
    ?"清单尚未核对。请核对并恢复，旧版清单请点“转入 v2 清单”。"
    :"输入已清空。关闭并重新打开对照，可重验已保存的片段。");
});
$("copyRefs").addEventListener("click",async()=>{
  const view=state.verification, attempt=++listCopy;
  const current=()=>view===state.verification && attempt===listCopy && $("compareDialog").open;
  const data=JSON.stringify(referenceSet(state.refs));
  try{
    await navigator.clipboard.writeText(data);
    if(current())write("compareStatus","已复制定位清单");
  } catch {
    if(!current())return;
    $("refsInput").value=data;$("refsInput").focus();$("refsInput").select();
    write("compareStatus","已选中清单，请手动复制。");
  }
});
function restoreSet(legacy){
  try{
    const raw=JSON.parse($("refsInput").value);
    if(!raw || typeof raw!=="object" || Array.isArray(raw))throw Error();
    showRefs(raw,legacy);
  } catch {
    invalidateView();write("compareStatus","无法解析，请粘贴完整的定位清单。");
  }
}
$("loadRefs").addEventListener("click",()=>restoreSet(false));
$("importV2").addEventListener("click",()=>restoreSet(true));
// Only local PDF readings are selectable. Editing any input invalidates the previous result.
let arithmetic = 0;
let measures = [];
let calculationProof = null;
let rules = "";
function clearMath(){
  arithmetic++;measures=[];rules="";calculationProof=null;
  $("mathBox").hidden=true;$("mathForm").hidden=true;
  $("showMath").disabled=true;$("showMath").setAttribute("aria-expanded","false");
  $("calcCheck").checked=false;$("calcCopy").hidden=true;$("calcGo").disabled=true;
  for (const id of ["calcStatus","excerptA","excerptB","calcAnswer","calcMessage","readA","readB"]) $(id).replaceChildren();
}
function operand(s){return measures.find(v=>v.key===$("read"+s).value);}
function resetExpression(){
  arithmetic++;calculationProof=null;
  $("calcCheck").checked=false;$("calcCopy").hidden=true;
  $("calcAnswer").replaceChildren();write("calcMessage","");
  for(const name of ["A","B"]){
    const v=operand(name), node=$("excerpt"+name);
    node.replaceChildren();
    if(!v)continue;
    const note="物理页 "+v.physical_page+" · ["+v.start_char+", "+v.end_char+")";
    const chars=Array.from(v.context), begin=v.context_offset;
    const end=begin+Array.from(v.literal).length;
    node.append(elem("small","",note+" · "+v.work_id),
      document.createTextNode(chars.slice(0,begin).join("")),
      elem("mark","",chars.slice(begin,end).join("")),
      document.createTextNode(chars.slice(end).join("")));
  }
  const a=operand("A"),b=operand("B");
  let message="";
  if(a && b) {
    if(a.pdf_sha256===b.pdf_sha256 && a.physical_page===b.physical_page && a.start_char===b.start_char && a.end_char===b.end_char)message="请选择两个不同位置的读数。";
    else if(a.unit!==b.unit)message="单位不一致，不能复算。";
    else if($("operation").value==="ratio" && Number(b.value)===0)message="除数不能为零。";
  }
  $("calcCheck").disabled=!(a && b) || !!message;
  $("calcGo").disabled=true;
  write("calcMessage",message);
}
async function openMath(){
  if(!$("mathBox").hidden){clearMath();$("showMath").disabled=false;return;}
  clearMath();
  $("showMath").disabled=false;$("showMath").setAttribute("aria-expanded","true");
  $("mathBox").hidden=false;write("calcStatus","正在核对原件上的读数…");
  const check=arithmetic;
  try{
    const r=await post("measure",{proof:referenceSet(state.refs),calculation:null});
    if(check!==arithmetic || !$("compareDialog").open)return;
    measures=r.measurements;rules=r.readings_version;
    if(measures.length<2){write("calcStatus","所选片段没有两个可识别的带单位读数。可尝试检索 sampling rate Hz，再将含读数的片段加入对照。");return;}
    write("calcStatus","找到 "+measures.length+" 处读数。请查看原页，排除范围、近似值、表格错列及条件不同的读数。");
    for(const name of ["A","B"]){
      const box=$("read"+name), first=elem("option","","选择原文数值");first.value="";box.append(first);
      for(const m of measures){
        const n=state.refs.findIndex(x=>x.locator===m.locator)+1;
        const op=elem("option","",m.literal+"　· 片段 "+n+"　· p."+m.physical_page+"　· "+m.start_char);
        op.value=m.key;box.append(op);
      }
    }
    $("operation").value="difference";$("mathForm").hidden=false;resetExpression();
    if(matchMedia("(max-width:760px)").matches)$("mathBox").scrollIntoView({block:"center"});
  }catch(e){if(check===arithmetic)write("calcStatus",e.message);}
}
function invalidateConfirmation(){
  arithmetic++;calculationProof=null;$("calcCopy").hidden=true;$("calcAnswer").replaceChildren();
  $("calcGo").disabled=$("calcCheck").disabled || !$("calcCheck").checked;
  write("calcMessage","");
}
$("showMath").addEventListener("click",openMath);
for(const id of ["readA","readB","operation"])$(id).addEventListener("change",resetExpression);
$("calcCheck").addEventListener("change",invalidateConfirmation);
$("calcGo").addEventListener("click",async()=>{
  if($("calcCheck").disabled || !$("calcCheck").checked || !operand("A") || !operand("B"))return;
  const operation=$("operation").value, id=++arithmetic;
  const payload={proof:referenceSet(state.refs),calculation:{left:operand("A").key,right:operand("B").key,operation,conditions_checked:true,readings_version:rules}};
  $("calcGo").disabled=true;$("calcCopy").hidden=true;$("calcAnswer").replaceChildren();
  write("calcMessage","正在重新读取原页…");calculationProof=null;
  try{
    const r=await post("measure",payload);
    if(id!==arithmetic || !$("compareDialog").open)return;
    const op=operation==="ratio"?" ÷ ":" − ";
    const raw=r.left.literal+op+r.right.literal;
    const formula=operation==="absolute_difference"?"|"+raw+"|":raw;
    const text=formula+(r.rounded?" ≈ ":" = ")+r.result+" "+r.result_unit;
    const info=(r.rounded?"精确分数 "+r.fraction+"。":"")+r.message;
    $("calcAnswer").append(elem("strong","",text),document.createTextNode(info));
    calculationProof=JSON.stringify(payload);$("calcCopy").hidden=false;
    write("calcMessage","已复核两处原文。凭证包含定位与运算指令，不含论文正文。");
  }catch(e){if(id===arithmetic)write("calcMessage",e.message);}
  finally{if(id===arithmetic)$("calcGo").disabled=false;}
});
$("calcCopy").addEventListener("click",async()=>{
  const id=arithmetic, data=calculationProof;
  if(!data)return;
  try{
    await navigator.clipboard.writeText(data);
    if(id===arithmetic)write("calcMessage","已复制复算凭证，可用 measure 命令重新核对。");
  }catch{
    if(id===arithmetic){
      const box=elem("textarea","copybox");box.readOnly=true;box.value=data;
      box.setAttribute("aria-label","可复制的复算凭证");$("calcMessage").replaceChildren(box);box.focus();box.select();
    }
  }
});

start();

// Manual reading is deliberately separate from the five returned candidates.
let passage=null, passageRequest=0, passageMedia=0, passageURL="";
function passageMessage(text,error=false){
  write("passageStatus",text);
  $("passageStatus").dataset.error=String(error);
}
function hidePassagePage(){
  passageMedia++;
  if(passageURL)URL.revokeObjectURL(passageURL);
  passageURL="";
  const image=$("passageImage");
  image.hidden=true;image.removeAttribute("src");
  write("passagePreview","查看 PDF 原页");
  $("passagePreview").setAttribute("aria-expanded","false");
}
function discardExcerpt(){
  passageRequest++;
  if(passage)passage.receipt=null;
  $("passageResult").hidden=true;
  $("copyPassage").hidden=true;
  $("checkPassage").disabled=false;
  for(const id of ["exactText","exactRange","exactHash"])write(id,"");
  passageMessage("");
}
// Look only inside the verified span already displayed. The draft never goes to the API.
function locatePhrase(text,phrase){
  if(typeof text!=="string"||typeof phrase!=="string"||phrase.length>480||
     /[\uD800-\uDFFF]/u.test(phrase)||/^[\p{White_Space}\u001c-\u001f]|[\p{White_Space}\u001c-\u001f]$/u.test(phrase)){
    return {kind:"invalid"};
  }
  const word=Array.from(phrase);
  if(word.length<2||word.length>240)return {kind:"invalid"};
  const direct=text.indexOf(phrase);
  if(direct!==-1){
    if(text.indexOf(phrase,direct+1)!==-1)return {kind:"ambiguous"};
    const lo=Array.from(text.slice(0,direct)).length;
    return {kind:"exact",lo,hi:lo+word.length};
  }
  if(/[\r\n\t]|  /u.test(phrase))return {kind:"absent"};
  // Map every code point back to the original page. No joining or semantic edits.
  const chars=Array.from(text),flat=[],starts=[];
  let previousSpace=false;
  for(let i=0;i<chars.length;i++){
    const blank=" \t\r\n".includes(chars[i]);
    if(!blank||!previousSpace){
      starts.push(i);flat.push(blank?" ":chars[i]);
    }
    previousSpace=blank;
  }
  const reduced=flat.join(""),first=reduced.indexOf(phrase);
  if(first===-1)return {kind:"absent"};
  if(reduced.indexOf(phrase,first+1)!==-1)return {kind:"ambiguous"};
  const begin=Array.from(reduced.slice(0,first)).length;
  const lo=starts[begin],hi=starts[begin+word.length-1]+1;
  const original=chars.slice(lo,hi).join("");
  if(original.replace(/[ \t\r\n]+/gu," ")!==phrase)return {kind:"absent"};
  if(/\n[ \t]*\n/u.test(original.replace(/\r\n?/gu,"\n")))return {kind:"paragraph"};
  if(hi-lo>240)return {kind:"long"};
  return {kind:"layout",lo,hi};
}
let phrasePick=null;
function clearPhrase(){
  phrasePick=null;
  $("phrase").value="";
  write("phraseMessage","");write("phraseOriginal","");
  $("phraseOriginal").hidden=true;
  $("phraseMessage").dataset.kind="";
}
function invalidatePhrase(){
  phrasePick=null;discardExcerpt();
  for(const k of ["lo","hi"])$(k).value="";
  write("phraseOriginal","");$("phraseOriginal").hidden=true;
  write("phraseMessage",$("phrase").value?"点击“定位这句话”，再对照原文。":"");
  $("phraseMessage").dataset.kind="";
}
$("phrase").addEventListener("input",invalidatePhrase);
$("clearPhrase").addEventListener("click",()=>{
  clearPhrase();
  if(passage){
    discardExcerpt();
    const [lo,hi]=passage.result.focus;
    $("lo").value=String(lo);$("hi").value=String(hi);
    passageMessage($("receiptInput").value.trim()?"请先重验或清空下方凭证。":"已回到原块范围。");
  }
});
$("findPhrase").addEventListener("click",()=>{
  if(!passage||!$("passageDialog").open)return;
  invalidatePhrase();
  const msg=$("phraseMessage");
  function fail(s){msg.textContent=s;msg.dataset.kind="error";}
  if($("receiptInput").value.trim())return fail("下方还有凭证。请先重验或清空凭证。");
  const r=passage.result,draft=$("phrase").value;
  if($("passageText").textContent!==r.text)return fail("显示内容已变化。请重新打开原文。");
  const found=locatePhrase(r.text,draft);
  const err={
    invalid:"请输入 2 至 240 个码点，首尾不能有空白。",
    ambiguous:"有多处匹配，请补充前后文或直接拖选原文。",
    absent:"这段上下文中没有唯一对应的原话。请核对字词、符号、单位和断行。",
    paragraph:"空白涉及段落边界。请分别核查两段原文。",
    long:"还原后的原文超过 240 个码点。请缩短短语。"
  };
  if(Object.hasOwn(err,found.kind))return fail(err[found.kind]);
  const lo=found.lo+r.start_char,hi=found.hi+r.start_char;
  const original=Array.from(r.text).slice(found.lo,found.hi).join("");
  if(!Number.isSafeInteger(lo)||!Number.isSafeInteger(hi)||lo<r.start_char||hi>r.end_char||lo>=hi)
    return fail("位置无法核对，请重新打开原件。");
  if(hi<=r.focus[0]||lo>=r.focus[1]){
    const adjacent=r.blocks.find(b=>b.start_char<=lo&&b.end_char>=hi);
    return fail("引文只出现在相邻块"+(adjacent?" "+adjacent.window_id:"")+"，未覆盖当前原块。请先定位到该块，或补充与原块相连的原文。");
  }
  phrasePick={draft,original,lo,hi,kind:found.kind};
  $("lo").value=String(lo);$("hi").value=String(hi);
  msg.dataset.kind=found.kind;
  const label=found.kind==="exact"?"本段内逐字唯一匹配":"仅空白或断行相异，不能作为逐字引用";
  msg.textContent=label+"。原页 ["+lo+", "+hi+")，下方显示原文，请对照后核对所选区间。";
  write("phraseOriginal",original);$("phraseOriginal").hidden=false;
});

function clearPassage(){
  clearPhrase();$("phraseLookup").open=false;
  discardExcerpt();hidePassagePage();passage=null;
  $("passageView").hidden=true;
  for(const id of ["passageTitle","passageSource","passageText","blockMap"])write(id,"");
  for(const id of ["lo","hi"])$(id).value="";
}
function chooseOffsets(a,b){
  clearPhrase();
  discardExcerpt();
  $("receiptInput").value="";
  $("lo").value=String(a);$("hi").value=String(b);
  passageMessage("所选 ["+a+", "+b+") · "+(b-a)+" 个码点，待回源核对");
}
function drawContext(r,proof){
  hidePassagePage();
  passage={result:r,proof,receipt:r.receipt};
  write("passageTitle",r.title);
  write("passageSource",r.work_id+" · 第 "+r.physical_page+" 物理页 · ["+r.start_char+", "+r.end_char+")");
  const map=$("blockMap"),quote=$("passageText");
  map.replaceChildren();
  for(const b of r.blocks){
    const center=b.window_id===proof.references[0].window_id;
    map.append(elem("span",center?"focus":"",(center?"原块 ":"")+b.window_id+" ["+b.start_char+", "+b.end_char+")"));
  }
  const chars=Array.from(r.text),a=r.focus[0]-r.start_char,b=r.focus[1]-r.start_char;
  quote.replaceChildren(document.createTextNode(chars.slice(0,a).join("")),
    elem("span","focus",chars.slice(a,b).join("")),document.createTextNode(chars.slice(b).join("")));
  $("passageView").hidden=false;
  for(const id of ["lo","hi"]){
    $(id).min=String(r.start_char+(id==="hi"?1:0));
    $(id).max=String(r.end_char-(id==="lo"?1:0));
    $(id).value=String(r.selection?r.selection[id==="lo"?"start_char":"end_char"]:r.focus[id==="lo"?0:1]);
  }
  const focus=quote.querySelector(".focus");
  quote.scrollTop+=focus.getBoundingClientRect().top-quote.getBoundingClientRect().top-50;
}
// Fail closed if the response describes a different page, selection, or proof.
// The server remains responsible for PDF hashing and replay of the receipt binding.
function equalRecord(a,b){
  if(Object.is(a,b))return true;
  if(!a||!b||typeof a!=="object"||typeof b!=="object"||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&equalRecord(a[k],b[k]));
}
function samePassage(r,proof,bounds,previous=null){
  const hex=x=>typeof x==="string"&&/^[0-9a-f]{64}$/.test(x);
  const id=proof?.references?.[0]?.window_id;
  if(!id||proof.references.length!==1||proof.revision!==state.revision||r?.revision!==state.revision||
     r.mode!=="manual_passage"||r.original_verified!==true||r.release_answer!==false||
     r.semantic_support!=="unassessed"||r.answer!==null||typeof r.work_id!=="string"||!r.work_id||
     !Number.isSafeInteger(r.physical_page)||r.physical_page<1||!hex(r.pdf_sha256)||!hex(r.page_sha256)||
     !Number.isSafeInteger(r.start_char)||!Number.isSafeInteger(r.end_char)||r.start_char<0||
     typeof r.text!=="string"||Array.from(r.text).length!==r.end_char-r.start_char||
     !Array.isArray(r.blocks)||r.blocks.length<1||r.blocks.length>3||!Array.isArray(r.focus))return false;
  if(previous&&!["revision","work_id","title","pdf_sha256","page_sha256","physical_page","start_char","end_char","focus","blocks","text"]
     .every(k=>equalRecord(r[k],previous[k])))return false;
  const center=r.blocks.find(b=>b.window_id===id);
  if(!center||!equalRecord(r.focus,[center.start_char,center.end_char])||
     r.blocks[0].start_char!==r.start_char||r.blocks.at(-1).end_char!==r.end_char||
     new Set(r.blocks.map(b=>b.window_id)).size!==r.blocks.length||
     !r.blocks.every((b,i)=>Number.isSafeInteger(b.start_char)&&Number.isSafeInteger(b.end_char)&&
       b.start_char<b.end_char&&b.end_char-b.start_char<=1050&&hex(b.span_sha256)&&
       (i===0||(b.start_char>r.blocks[i-1].start_char&&b.start_char<=r.blocks[i-1].end_char&&b.end_char>r.blocks[i-1].end_char))))return false;
  if(bounds===null)return r.selection===null&&r.receipt===null;
  if(!Array.isArray(bounds)||bounds.length!==2||!bounds.every(Number.isSafeInteger))return false;
  const [a,b]=bounds,s=r.selection,receipt=r.receipt;
  if(!s||a>=b||a<r.start_char||b>r.end_char||a>=center.end_char||b<=center.start_char||
     s.start_char!==a||s.end_char!==b||!hex(s.span_sha256)||
     s.text!==Array.from(r.text).slice(a-r.start_char,b-r.start_char).join("")||
     !hex(receipt?.binding)||!equalRecord(receipt,{proof,selection:bounds,binding:receipt.binding}))return false;
  const single=[center,...r.blocks].find(t=>t.start_char<=a&&t.end_char>=b);
  const expected=single?[single.window_id]:r.blocks.filter(t=>t===center||
    (t.start_char<center.start_char&&a<center.start_char)||(t.end_char>center.end_char&&b>center.end_char)).map(t=>t.window_id);
  return equalRecord(s.cover,expected);
}
function showExcerpt(r){
  const s=r.selection;
  write("exactText",s.text);
  write("exactRange","原页 ["+s.start_char+", "+s.end_char+") · "+(s.end_char-s.start_char)+" 码点");
  write("exactHash",s.cover.join(" + ")+" · 区间 SHA-256 "+s.span_sha256);
  $("passageResult").hidden=false;$("copyPassage").hidden=false;
  passage.receipt=r.receipt;
  passageMessage("原件与区间已核对，事实支持程度待判断。");
}
async function loadPassage(data,replay=false){
  clearPassage();
  const request=passageRequest;
  passageMessage("正在复核同页原块…");
  try{
    const r=await post(replay?"replay":"passage",data);
    if(request!==passageRequest||!$("passageDialog").open)return;
    if(!samePassage(r,data.proof,data.selection)||(replay&&!equalRecord(r.receipt,data))){
      passageMessage("原件、原块或凭证不符，未载入。请重新核对来源。",true);return;
    }
    drawContext(r,data.proof);
    if(replay){showExcerpt(r);$("receiptInput").value=""}
    else passageMessage("同页 "+r.blocks.length+" 个原块 · 已去掉重复字符");
    $("passageDialog").scrollTop=0;
  }catch(e){if(request===passageRequest)passageMessage(e.message,true);}
}
function inspectBlock(v){
  if(!v)return;
  $("receiptInput").value="";
  $("passageDialog").showModal();
  loadPassage({proof:referenceSet([stub(v)]),selection:null});
}
$("openPassage").addEventListener("click",()=>inspectBlock(state.selected));
$("exitPassage").addEventListener("click",()=>$("passageDialog").close());
$("passageDialog").addEventListener("close",()=>{
  clearPassage();$("receiptInput").value="";
});
$("resetBounds").addEventListener("click",()=>{if(passage)chooseOffsets(...passage.result.focus)});
for(const id of ["lo","hi"])$(id).addEventListener("input",()=>{
  clearPhrase();
  discardExcerpt();$("receiptInput").value="";
});
document.addEventListener("selectionchange",()=>{
  if(!passage||!$("passageDialog").open)return;
  const s=document.getSelection(), node=$("passageText");
  if(!s||s.rangeCount!==1||s.isCollapsed)return;
  const r=s.getRangeAt(0);
  if(!node.contains(r.startContainer)||!node.contains(r.endContainer))return;
  // DOM text offsets count UTF-16 code units. Convert both endpoints back to page code points.
  const prefix=document.createRange();
  prefix.selectNodeContents(node);prefix.setEnd(r.startContainer,r.startOffset);
  const left=prefix.toString(),chosen=r.toString(), all=passage.result.text;
  const a=Array.from(left).length, b=a+Array.from(chosen).length;
  if(!chosen.length||Array.from(all).slice(a,b).join("")!==chosen||node.textContent!==all){
    clearPhrase();invalidatePhrase();passageMessage("请选择完整的原文字符。",true);return;
  }
  chooseOffsets(passage.result.start_char+a,passage.result.start_char+b);
});
$("checkPassage").addEventListener("click",async()=>{
  if(!passage)return;
  discardExcerpt();
  if($("receiptInput").value.trim()){
    passageMessage("下方有待核对的凭证。请点“原页重验”，或清空凭证后核对所选区间。",true);
    return;
  }
  const request=passageRequest,proof=passage.proof;
  const bounds=[$("lo").valueAsNumber,$("hi").valueAsNumber];
  const lookup=phrasePick;
  if($("phrase").value||lookup){
    if(!lookup||lookup.draft!==$("phrase").value||lookup.lo!==bounds[0]||lookup.hi!==bounds[1]||
       $("phraseOriginal").textContent!==lookup.original||$("passageText").textContent!==passage.result.text){
      invalidatePhrase();passageMessage("引文或位置已变化，请重新定位。",true);return;
    }
  }
  if(!bounds.every(Number.isSafeInteger)||bounds[0]>=bounds[1]||!$("lo").validity.valid||!$("hi").validity.valid){
    passageMessage("起点和终点须在本页范围内，区间不能为空。",true);return;
  }
  $("checkPassage").disabled=true;passageMessage("正在重读原页…");
  try{
    const r=await post("passage",{proof,selection:bounds});
    if(request!==passageRequest||!$("passageDialog").open)return;
    if(!samePassage(r,proof,bounds,passage.result)){
      invalidatePhrase();passageMessage("来源、页码或凭证与原文不符。未保留本次结果。",true);return;
    }
    if(lookup){
      if(lookup!==phrasePick||lookup.draft!==$("phrase").value||lookup.original!==r.selection?.text||
         lookup.lo!==r.selection?.start_char||lookup.hi!==r.selection?.end_char||
         lookup.lo!==$("lo").valueAsNumber||lookup.hi!==$("hi").valueAsNumber||
         $("phraseOriginal").textContent!==lookup.original||$("passageText").textContent!==passage.result.text){
        invalidatePhrase();passageMessage("位置变化，未保留原文凭证。",true);return;
      }
    }
    showExcerpt(r);
    if(lookup?.kind==="layout")passageMessage("已核对原页区间。粘贴文字与原文的空白不同，引用时请以原文为准。");
    $("passageResult").scrollIntoView({block:"nearest"});
  }catch(e){if(request===passageRequest)passageMessage(e.message,true);}
  finally{if(request===passageRequest)$("checkPassage").disabled=false;}
});
$("copyPassage").addEventListener("click",async()=>{
  const v=passage?.receipt,n=passageRequest;
  if(!v)return;
  const data=JSON.stringify(v);
  try{
    await navigator.clipboard.writeText(data);
    if(n===passageRequest)passageMessage("已复制区间凭证，不含原文。");
  }catch{
    if(n!==passageRequest)return;
    const box=$("receiptInput");box.value=data;box.focus();box.select();
    passageMessage("请手动复制已选中的凭证。");
  }
});
$("receiptInput").addEventListener("input",()=>{
  clearPhrase();
  invalidatePhrase();
  if($("receiptInput").value.trim())passageMessage("凭证已编辑，请点击原页重验。");
});
$("replayPassage").addEventListener("click",()=>{
  try{
    const data=JSON.parse($("receiptInput").value);
    loadPassage(data,true);
  }catch{clearPassage();passageMessage("凭证无效，请粘贴完整 JSON。",true)}
});
$("passagePreview").addEventListener("click",async()=>{
  if(!passage)return;
  if(passageURL){hidePassagePage();return;}
  const t=++passageMedia;
  try{
    const b=await post("page",{locator:passage.proof.references[0].locator});
    if(t!==passageMedia||!$("passageDialog").open)return;
    passageURL=URL.createObjectURL(b);$("passageImage").src=passageURL;
    $("passageImage").hidden=false;write("passagePreview","收起 PDF 原页");
    $("passagePreview").setAttribute("aria-expanded","true");
  }catch(e){if(t===passageMedia)passageMessage(e.message,true);}
});
window.addEventListener("pagehide",clearPassage);
