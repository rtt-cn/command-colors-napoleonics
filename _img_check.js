const R=require("./rules.js")
const scenarios=["滑铁卢战役","韦尔廷根战役","奥斯特里茨（沙俄近卫军）"]
// 复刻当前 unitImageSrc
function cur(u){
  if (u.images && u.images.length) {
    const maxB = Math.min(u.maxBlocks || u.images.length, 4)
    let idx = maxB - (u.blocks || maxB)
    if (idx < 0) idx = 0
    if (idx >= u.images.length) idx = u.images.length - 1
    return u.images[idx]
  }
  return u.pieceImage || null
}
const suf=f=>{const m=String(f).match(/(\d+)\.png$/);return m?parseInt(m[1],10):null}
for(const sc of scenarios){
  let st
  try { st=R.setup(12345, sc, {}) } catch(e){ console.log(sc,"setup失败",e.message); continue }
  let bad=[], multi=0
  for(const u of st.units){
    if(!u.images||!u.images.length) continue
    if(u.maxBlocks>4){ multi++ }
    // 逐级模拟：满员→1
    for(let b=u.maxBlocks;b>=1;b--){
      const t={...u, blocks:b}
      const got=cur(t)
      const gs=suf(got)
      // 期望：满员时用 最高后缀图 或 无后缀图；否则用后缀=b的图（若无则≤b的最大后缀）
      const parsed=u.images.map(f=>({f,n:suf(f)}))
      const exact=parsed.find(p=>p.n===b)
      const full=parsed.find(p=>p.n===null)
      const hi=Math.max(...parsed.filter(p=>p.n!==null).map(p=>p.n),0)
      let exp
      if(exact) exp=exact.f
      else if(b>=u.maxBlocks && full) exp=full.f
      else if(b>=u.maxBlocks && !full) exp=parsed.find(p=>p.n===hi)?.f
      else { const lower=parsed.filter(p=>p.n!==null&&p.n<=b).sort((a,b2)=>b2.n-a.n)[0]; exp=(lower||full||parsed[parsed.length-1]).f }
      if(norm(got)!==norm(exp)) bad.push({name:u.name,max:u.maxBlocks,b,got:base(got),exp:base(exp)})
    }
  }
  function norm(x){return String(x).split("/").pop()}
  function base(x){return norm(x)}
  console.log("=====",sc,"| 单位",st.units.length,"| maxBlocks>4:",multi,"| 不匹配等级数:",bad.length)
  const byName={}
  for(const b of bad){ (byName[b.name]=byName[b.name]||[]).push(b) }
  for(const n in byName) console.log(" ",n,"max",byName[n][0].max,"→",byName[n].map(x=>"b"+x.b+":"+x.got+"(应"+x.exp+")").join(" "))
}
