const fs=require('fs')
// 复刻 play.js 新实现
function unitImageSrc(u){
  if(!u.images||!u.images.length)return u.pieceImage||null
  const parsed=u.images.map(f=>{const m=String(f).match(/(\d+)\.png$/i);return {f,n:m?parseInt(m[1],10):null}})
  const maxB=u.maxBlocks||1, blocks=u.blocks||maxB
  const full=parsed.find(p=>p.n===null)||null
  const suffixed=parsed.filter(p=>p.n!==null)
  const exact=suffixed.find(p=>p.n===blocks); if(exact)return exact.f
  if(blocks>4){ if(full)return full.f; const hi=suffixed.slice().sort((a,b)=>b.n-a.n)[0]; if(hi)return hi.f; return u.images[0] }
  if(full)return full.f
  const lower=suffixed.filter(p=>p.n<=blocks).sort((a,b)=>b.n-a.n)[0]; if(lower)return lower.f
  const lo=suffixed.slice().sort((a,b)=>a.n-b.n)[0]; return lo?lo.f:u.images[u.images.length-1]
}
const suf=f=>{const m=String(f).match(/(\d+)\.png$/);return m?parseInt(m[1],10):null}
const names=JSON.parse(fs.readFileSync('extracted/scenario-names.json','utf8'))
let units=0, errs=0, examples=[]
for(const d of Object.keys(names)){
  const p='extracted/'+d+'/map.json'
  if(!fs.existsSync(p))continue
  let m; try{m=JSON.parse(fs.readFileSync(p,'utf8'))}catch(e){continue}
  for(const u0 of (m.setupUnits||[])){
    const imgs=(u0.images||[])
    if(!imgs.length)continue
    units++
    // 构造与 setup 一致的 maxBlocks
    const hi=Math.max(...imgs.map(f=>suf(f)||0),0)
    const maxBlocks=Math.max(imgs.length, hi||1)
    const U={images:imgs,maxBlocks,blocks:maxBlocks,pieceImage:null,paperMark:false}
    let prevLevel=Infinity
    for(let b=maxBlocks;b>=1;b--){
      U.blocks=b
      const got=unitImageSrc(U)
      const gs=suf(got)
      const level = gs===null?Math.min(maxBlocks,4):gs
      // 不变量1: 若存在后缀=b的图,必须用它
      const exact=imgs.find(f=>suf(f)===b)
      if(exact && got!==exact){ errs++; if(examples.length<8)examples.push(u0.name+' b'+b+' 应精确用'+exact+' 实际'+got) }
      // 不变量2: 美术强度不得高于当前兵力(允许无后缀图在无精确/低级图时的兜底)
      if(level>b && !(gs===null)){ errs++; if(examples.length<8)examples.push(u0.name+' b'+b+' 显示更高兵力美术'+got) }
      // 不变量3: 随兵力下降美术强度不升
      if(level>prevLevel){ errs++; if(examples.length<8)examples.push(u0.name+' b'+b+' 美术强度回升 '+prevLevel+'→'+level) }
      prevLevel=level
    }
  }
}
console.log('检查单位:', units, '| 违规:', errs)
examples.forEach(e=>console.log('  -', e))
