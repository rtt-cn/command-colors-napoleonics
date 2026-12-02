const R=require("./rules.js")
let state=R.setup(7,"滑铁卢战役",{})
const P="French"
const act=(a,arg)=>{ state=R.action(state,P,a,arg) }
const inf=state.units.find(u=>u.side==="French"&&u.type==="infantry"&&!u.officer&&u.hex)
const off=state.units.find(u=>u.side==="Coalition"&&u.officer&&u.hex)
const isValid=(r,c)=>r>=1&&r<=9&&c>=0&&c<=12&&(r%2===1||c>=1)
const dirs=(r,c)=>(r%2)?[[r-1,c],[r-1,c+1],[r,c-1],[r,c+1],[r+1,c],[r+1,c+1]]:[[r-1,c-1],[r-1,c],[r,c-1],[r,c+1],[r+1,c-1],[r+1,c]]
const [r0,c0]=off.hex.split(",").map(Number)
let target=null
for(const[nr,nc]of dirs(r0,c0)){ const h=nr+","+nc; if(isValid(nr,nc)&&!state.units.some(u=>u.hex===h)){target=h;break} }
for(const u of state.units){ if(u!==inf&&u!==off){ u.hex=null;u.row=0;u.col=0 } }
inf.hex=target; inf.row=+target.split(",")[0]; inf.col=+target.split(",")[1]
state.activatedUnits=[inf]; state.activatedByCard={[inf.id]:true}
inf.moved=false; inf.canBattle=true; inf.reallyMoved=false
state.active="French"; state.state="combat"
const orig=Math.random
Math.random=()=>0.0
let v=R.view(state,P)
act("select_attacker",inf.id); v=R.view(state,P)
act("select_attack_mode","melee"); v=R.view(state,P)
console.log("攻击可选:", v.actions.attack)
const atk=String((v.actions.attack||[]).find(a=>a.includes(off.hex))||"")
console.log("选择:", atk, "| 目标:", off.name, off.hex)
act("attack",atk)
console.log("战斗链:", JSON.stringify((state.combatChain||[]).map(c=>({a:c.attacker,d:c.defender,dice:c.dice,tag:c.tag,res:c.result}))))
console.log("pendingOfficerRetreat:", state.pendingOfficerRetreat, "| 军官hex:", off.hex)
Math.random=orig
