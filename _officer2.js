const R=require("./rules.js")
// 复刻 mulberry32 与状态推进
function mulberry32(a){let t=(a+0x6D2B79F5)|0;t=Math.imul(t^(t>>>15),1|t);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296}
function findState(lo,hi,n){for(let S=1;S<400000000;S++){let st=S,ok=true;for(let i=0;i<n;i++){st=(st+0x6D2B79F5)>>>0;const v=mulberry32(st);if(!(v>=lo&&v<hi)){ok=false;break}}if(ok)return S}return null}

function setupCombat(){
  let state=R.setup(7,"滑铁卢战役",{})
  const P="French"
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
  return {state,inf,off,P}
}
function drive(state,inf,off,P,mode){
  const act=(a,arg)=>{ state=R.action(state,P,a,arg) }
  R.view(state,P)
  act("select_attacker",inf.id); R.view(state,P)
  act("select_attack_mode",mode); const v=R.view(state,P)
  const atk=String((v.actions.attack||[]).find(a=>a.includes(off.hex))||"")
  if(!atk)return null
  act("attack",atk)
  return state
}
// 先跑一次拿骰数
{
  const {state,inf,off,P}=setupCombat()
  const st=drive(state,inf,off,P,"melee")
  const last=(st.combatChain||[])[0]
  console.log("首次攻击 骰数:", last.diceN, "骰面:", last.dice.join(","), "| result:", last.result)
  var N=last.diceN
}
// 全步兵面(0军刀): rng ∈ [0,1/6)
const s0=findState(0,1/6,N)
// 全军刀面: rng ∈ [5/6,1)
const s5=findState(5/6,1,N)
console.log("构造 rngState: 全步面", s0, "| 全刃面", s5)
function runWith(S,label){
  const {state,inf,off,P}=setupCombat()
  state.rngState=S
  const st=drive(state,inf,off,P,"melee")
  const last=(st.combatChain||[])[0]
  console.log(label, "| 骰面:", last.dice.join(","), "| result:", last.result, "| pendingOfficerRetreat:", st.pendingOfficerRetreat||"无", "| 军官存活:", !!off.hex)
}
if(s0)runWith(s0,"①近战 0军刀")
if(s5)runWith(s5,"②近战 全军刀")
