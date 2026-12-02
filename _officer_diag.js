const R=require("./rules.js")
const orig=Math.random
function run(label, randomFn, isMelee){
  let state=R.setup(7,"滑铁卢战役",{})
  const P="French"
  const act=(a,arg)=>{ state=R.action(state,P,a,arg) }
  const inf=state.units.find(u=>u.side==="French"&&u.type==="infantry"&&!u.officer&&u.hex)
  const off=state.units.find(u=>u.side==="Coalition"&&u.officer&&u.hex)
  if(!off){console.log(label,"无联军军官");return}
  const isValid=(r,c)=>r>=1&&r<=9&&c>=0&&c<=12&&(r%2===1||c>=1)
  const dirs=(r,c)=>(r%2)?[[r-1,c],[r-1,c+1],[r,c-1],[r,c+1],[r+1,c],[r+1,c+1]]:[[r-1,c-1],[r-1,c],[r,c-1],[r,c+1],[r+1,c-1],[r+1,c]]
  const [r0,c0]=off.hex.split(",").map(Number)
  // 步兵放到军官相邻；若无效再找
  let target=null
  for(const[nr,nc]of dirs(r0,c0)){ const h=nr+","+nc; if(isValid(nr,nc)&&!state.units.some(u=>u.hex===h)){target=h;break} }
  if(!target){console.log(label,"无空格");return}
  for(const u of state.units){ if(u!==inf&&u!==off){ u.hex=null;u.row=0;u.col=0 } }
  inf.hex=target; inf.row=+target.split(",")[0]; inf.col=+target.split(",")[1]
  state.activatedUnits=[inf]; state.activatedByCard={[inf.id]:true}
  inf.moved=false; inf.canBattle=true; inf.reallyMoved=false
  state.active="French"; state.state="combat"
  Math.random=randomFn
  let v=R.view(state,P)
  act("select_attacker",inf.id); v=R.view(state,P)
  act("select_attack_mode", isMelee?"melee":"fire"); v=R.view(state,P)
  const atk=String((v.actions.attack||[]).find(a=>a.includes(off.hex))||"")
  if(!atk){ console.log(label,"✗ 无攻击目标"); Math.random=orig; return }
  act("attack",atk); v=R.view(state,P)
  const pc=state.pendingOfficerRetreat
  console.log(label, "| result:", state.lastCombat.result, "| pendingOfficerRetreat:", pc||"无", "| 军官存活:", !!off.hex)
  Math.random=orig
}
// 全步兵面(无军刀)近战打军官 → 应无效果、不撤退
run("①近战 0军刀", ()=>0.0, true)
// 全军刀近战打军官 → 1军刀即阵亡
run("②近战 全军刀", ()=>0.9, true)
