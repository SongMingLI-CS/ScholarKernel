"use strict";
const $ = (id) => document.getElementById(id);
const token = document.querySelector('meta[name="session"]').content;
const state = {revision: "", refs: [], verification: 0, items: [], selected: null, terms: [], within: "", tab: "text", url: "", seq: 0, topics: new Map()};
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
  let v;
  try {
    const checked=await post("verify",referenceSet([stub(r)]));
    if(state.selected!==r) return;
    v=checked.items[0];
  } catch(e) {
    if(state.selected===r) write("copied",e.message);
    return;
  }
  const note=[v.title+" ("+v.year+")",v.work_id+(v.doi?" · DOI "+v.doi:""),"物理页 "+v.physical_page+" · Unicode ["+v.start_char+", "+v.end_char+")","",v.text,"","PDF SHA-256 "+v.pdf_sha256,"Page SHA-256 "+v.page_sha256,"Span SHA-256 "+v.span_sha256,"候选原文，事实支持程度待核对。"].join("\n");
  try {
    await navigator.clipboard.writeText(note);
    write("copied","已复制");
  } catch {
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
async function showRefs(payload) {
  const id=invalidateView();
  if(!payload) {
    if(!state.refs.length) {
      write("compareStatus","可从检索结果中加入片段，或粘贴清单。");
      return;
    }
    payload=referenceSet(state.refs);
  }
  if(payload?.revision!==state.revision) {write("compareStatus","清单版本不符，请重新检索。");return;}
  write("compareStatus","正在核对原件…");
  try {
    const r=await post("verify",payload);
    if(id!==state.verification || !$("compareDialog").open) return;
    state.refs=r.items.map(stub);
    refreshRefs();
    $("refsInput").value="";
    $("copyRefs").disabled=false;$("showMath").disabled=false;
    const count=new Set(r.items.map(m=>m.work_id)).size;
    write("compareStatus",count+" 篇 · "+r.items.length+" 段 · "+r.raw_characters.toLocaleString("zh-CN")+" 字符，原件已核对");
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
$("copyRefs").addEventListener("click",async()=>{
  const data=JSON.stringify(referenceSet(state.refs));
  try{
    await navigator.clipboard.writeText(data);write("compareStatus","已复制定位清单");
  } catch {
    $("refsInput").value=data;$("refsInput").focus();$("refsInput").select();
    write("compareStatus","已选中清单，请手动复制。");
  }
});
$("loadRefs").addEventListener("click",()=>{
  try{
    const raw=JSON.parse($("refsInput").value);
    if(!raw || typeof raw!=="object" || Array.isArray(raw))throw Error();
    showRefs(raw);
  } catch {
    invalidateView();write("compareStatus","无法解析，请粘贴完整的定位清单。");
  }
});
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
