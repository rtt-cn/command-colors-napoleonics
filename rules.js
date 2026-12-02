"use strict"

// ============================================================
// 《指挥与军旗：拿破仑》(Command & Colors: Napoleonics)
// 版本 0.3：核心规则
//   - 指挥卡（区激活/特殊卡）、激活、移动、射击/近战、撤退、军官、胜利
//   - 战术卡系统暂未实现
// 双视角：联军玩家 view 时地图 180° 翻转（各自底线在下）
// ============================================================

const fs = require("fs")
const path = require("path")

const FRENCH = "French"
const COALITION = "Coalition"

const EXTRACTED = path.join(__dirname, "extracted")
const SCENARIO_NAMES = path.join(EXTRACTED, "scenario-names.json")
const SCENARIO_GROUPS = path.join(EXTRACTED, "scenario-groups.json")

// ============================================================
// 确定性随机数（可复现）
// ============================================================
// RTT 平台的 replay 是"记录 setup 的 seed + 逐个 action"，重放时用同一个 seed 重建对局。
// 因此引擎内**所有**随机都必须走这个受 seed 控制的生成器，不能直接用 Math.random：
//   否则同一 seed 重放开出的手牌/骰子不同，replay 必然对不上（历史缺陷）。
// 状态放在 game.rngState 里（普通数字），随快照/撤销一起存取，保证撤销后随机流也回退。
function mulberry32(a) {
	let t = (a + 0x6D2B79F5) | 0
	t = Math.imul(t ^ (t >>> 15), 1 | t)
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function normalizeSeed(seed) {
	// 平台 random_seed() 可能给到 2^35 量级甚至负数；折叠成 32 位无符号整数
	let n = 0
	const s = String(seed === undefined || seed === null ? 1 : seed)
	// 纯数字串按数值折叠（保留高位差异），非数字串走字符串哈希
	if (/^-?\d+$/.test(s)) {
		n = Number(s) >>> 0
	} else {
		for (let i = 0; i < s.length; i++) n = (Math.imul(n, 31) + s.charCodeAt(i)) >>> 0
	}
	return n >>> 0
}
let _rngState = 1                          // 建局前的随机流状态（洗牌发生在 game 赋值之前）
// 对局存在时，状态直接读写 game.rngState：这样 push_undo 的快照天然带上它，
// pop_undo 的恢复也会把随机流一起回退（撤销后重掷结果一致，不会靠重掷翻盘）。
function rngStateGet() { return game ? game.rngState : _rngState }
function rngStateSet(v) { if (game) game.rngState = v; else _rngState = v }
function seedRng(seed) { rngStateSet(normalizeSeed(seed) || 1) }
function rng() {                            // 引擎内唯一随机源（替代 Math.random）
	rngStateSet((rngStateGet() + 0x6D2B79F5) >>> 0)
	return mulberry32(rngStateGet())
}

// 算子图片索引：文件名 -> images_organized 相对路径
const UNIT_IMG_INDEX = (() => {
	try {
		return JSON.parse(fs.readFileSync(path.join(EXTRACTED, "unit-images-index.json"), "utf8"))
	} catch (e) { return {} }
})()
// 算子/卡图对外 URL 前缀。由模块实际目录推导，避免写死 "ccn/" 导致模块改名后素材 404
const UNIT_IMG_ROOT = (() => {
	const base = path.join(__dirname, "images_organized")
	const parts = base.split(path.sep).slice(-2)   // [模块目录名, "images_organized"]
	return parts.join("/") + "/"
})()

function unitImgUrl(name) {
	if (!name) return null
	const rel = UNIT_IMG_INDEX[name]
	return rel ? "/" + UNIT_IMG_ROOT + rel : null
}

// 素材改名兼容：旧存档里单位图 URL 仍是旧的无后缀文件名（如 法国轻骑兵.png），
// 现文件已统一改成"名称+兵力数字"（法国轻骑兵4.png）。这里在 view() 输出时把旧名映射为新名，
// 使所有历史对局/快照/回放无需迁移数据即可正确取图。
const LEGACY_UNIT_IMG = (() => {
	try { return JSON.parse(fs.readFileSync(path.join(EXTRACTED, "unit-image-legacy.json"), "utf8")) } catch (e) { return {} }
})()
function legacyUnitImgUrl(url) {
	if (!url) return url
	const base = String(url).split("/").pop()
	const nu = LEGACY_UNIT_IMG[base]
	if (!nu) return url
	return String(url).slice(0, String(url).length - base.length) + nu
}
function normalizeUnitImages(u) {
	let out = u
	if (Array.isArray(u.images) && u.images.length) {
		const imgs = u.images.map(legacyUnitImgUrl)
		if (imgs.some((f, i) => f !== u.images[i])) out = { ...out, images: imgs }
	}
	if (u.pieceImage) {
		const pi = legacyUnitImgUrl(u.pieceImage)
		if (pi !== u.pieceImage) out = { ...out, pieceImage: pi }
	}
	return out
}

// 指挥卡图片：文件名与卡名存在差异（左翼→左线、右翼→右线、中线→中路、左翼侦察→左移侦察），其余同卡名
const CARD_IMG_FIX = {
	"左翼攻击": "左线攻击.png", "右翼攻击": "右线攻击.png",
	"左翼试探": "左线试探.png", "右翼突击": "右线突击.png",
	"左翼突击": "左线突击.png", "中线侦察": "中路侦察.png",
	"左翼侦察": "左移侦察.png", "中线试探": "中路试探.png",
}
function cardImgUrl(name) {
	const fn = CARD_IMG_FIX[name] || (name + ".png")
	const rel = UNIT_IMG_INDEX[fn]
	return rel ? "/" + UNIT_IMG_ROOT + rel : null
}

// 剧本列表分组
const _dirByDisplay = {}
const _scenarios = (function () {
	try {
		const data = JSON.parse(fs.readFileSync(SCENARIO_GROUPS, "utf8"))
		Object.assign(_dirByDisplay, data.dirByDisplay)
		const out = {}
		for (const g in data.groups) {
			const list = []
			for (const sub in data.groups[g]) list.push(...data.groups[g][sub])
			out[g] = list
		}
		return out
	} catch (e) {
		const names = JSON.parse(fs.readFileSync(SCENARIO_NAMES, "utf8"))
		const out = {}
		for (const dir of Object.keys(names)) {
			_dirByDisplay[names[dir]] = dir
			;(out["剧本"] = out["剧本"] || []).push(names[dir])
		}
		return out
	}
})()

exports.scenarios = _scenarios
exports.default_scenario = Object.values(_scenarios)[0]?.[0] || "Standard"
exports.roles = [FRENCH, COALITION]

var game = null
var view = null

// ============================================================
// 地图与六角格
// ============================================================
// 13 列 x 9 行（row 1..9，奇数行 col 0..12，偶数行 col 1..12）
const isValidHex = (r, c) => r >= 1 && r <= 9 && c >= 0 && c <= 12 && (r % 2 === 1 || c >= 1)

function hexNeighbors(r, c) {
	const o = r % 2
	const dirs = o
		? [[r - 1, c], [r - 1, c + 1], [r, c - 1], [r, c + 1], [r + 1, c], [r + 1, c + 1]]
		: [[r - 1, c - 1], [r - 1, c], [r, c - 1], [r, c + 1], [r + 1, c - 1], [r + 1, c]]
	return dirs.filter(([nr, nc]) => isValidHex(nr, nc))
}

// 地图区域：左翼 / 中线 / 右翼（说明书〇节；六角格奇偶行错开半格，故偶数行有两格跨区）
//   奇数行（1,3,5,7,9）13 格：左 col0-3、中 col4-8、右 col9-12（4/5/4，无跨线格；
//     分界线落在 col3/col4 与 col8/col9 的格边上）
//   偶数行（2,4,6,8）12 格（col1-12）：左 col1-4、中 col4-8、右 col8-12（4/5/5）；
//     col4 属左翼∩中线（left+center）、col8 属中线∩右翼（center+right）
// 跨区格可被两侧任一区激活（"所属任一区未满即可激活"），客户端分区名 = 数组 join("_")
function physicalZones(r, c) {
	if (r % 2 === 1) {
		if (c <= 3) return ["left"]
		if (c >= 9) return ["right"]
		return ["center"]
	}
	// 偶数行（col1-12）：直线分区线穿过奇数列4/列8 的格心，在偶数行恰好落在
	// 列4/列5、列8/列9 的格边之间 → 没有跨线格，干净 4/4/4 分割（左1-4、中5-8、右9-12），
	// 避免把偶数行列4/列8 画成"左∩中/中∩右"造成的半格凸出
	if (c >= 1 && c <= 4) return ["left"]
	if (c >= 5 && c <= 8) return ["center"]
	return ["right"]   // col9-12
}
// 玩家视角：联军玩家的左翼 = 物理右翼（规则："双方玩家的左翼右翼相反"）
function playerPhysZone(side, zone) {
	if (side === FRENCH) return zone
	if (zone === "left") return "right"
	if (zone === "right") return "left"
	return "center"
}
function inPlayerZone(u, zone) {
	return physicalZones(u.row, u.col).includes(playerPhysZone(u.side, zone))
}

// ============================================================
// 地形
// ============================================================
const tileLayersOf = {}   // hex -> {terrainName, rivers}

// 该格是否禁止移动/撤退（湖、不可通行）
const IMPASSABLE = ["湖", "河流源头"]
function terrainPassable(hex, unit) {
	const t = tileLayersOf[hex]
	if (!t) return true
	if (t.rivers && t.rivers.length) {
		// 桥/渡口可通行，纯河流不可通行（需要桥）
		const hasBridge = t.rivers.some(rv => /桥|渡口/.test(rv.name))
		return hasBridge
	}
	if (t.terrainName && /崎岖高地|湖泊|冰湖|深渊/.test(t.terrainName)) return false   // 禁行地形
	if (unit && unit.type === "artillery" && t.terrainName && /采砂场|采石场/.test(t.terrainName)) return false   // 炮兵禁入采砂场
	return true
}

// 进入后必须停止移动的地形（森林/城镇/战壕/可涉水等；权威表《国家面板与地形效果.md》第 11-23 行"移动"列）
function isStopTerrain(hex) {
	const t = tileLayersOf[hex]
	if (!t || !t.terrainName) return false
	return /森林|城镇|教堂|城堡|塔|风车|果园|可涉水|涉水|冰湖|湿地|战壕|采砂场|采石场/.test(t.terrainName)
}

// 地形战斗修正 —— 严格按权威表《国家面板与地形效果.md》第 8-26 行实现：
//   In  = 进入该格发起攻击（目标格 = def.hex）
//   Out = 从该格出击攻击（攻击方所在格 = att.hex）
//   返回负数（从攻击方骰数中扣除）。表中标注 "(射击)" 的条目仅影响射击、不影响近战；
//   表中未列出的兵种 = 该情形无修正（例：城镇 Out 对步兵无修正、战壕对炮兵无修正）。
//   简化说明：战壕在数据里是"格"（战壕2/3/4、高地战壕2/3/4）而非格边，故按整格生效。
function terrainCombatPenalty(att, def, isMelee) {
	const type = att.type
	const tn = hex => { const t = tileLayersOf[hex]; return (t && t.terrainName) || "" }
	const d = tn(def.hex), a = tn(att.hex)
	// 高地战壕按战壕条目处理（表注"山地骑-2"）；崎岖高地是"禁止移动"地形，表里无战斗修正 → 不参与高地条目
	const dHill = /高地/.test(d) && !/战壕|崎岖/.test(d)
	const aHill = /高地/.test(a) && !/战壕|崎岖/.test(a)
	const bothHill = dHill && aHill                      // Both：双方都在高地
	const cavNoForest = att.cossack && isMelee           // 哥萨克：忽视森林近战减益（面板 doc 第 138 行）
	let pen = 0
	// ---------- In：目标格 ----------
	if (/战壕/.test(d)) {
		// 战壕：In 步-1 骑-2（炮兵不计）
		if (type === "infantry") pen -= 1
		else if (type === "cavalry") pen -= 2
	} else if (/城镇|塔|风车|教堂|城堡|农庄/.test(d)) {
		// 城镇/塔/风车 = 教堂/有墙农庄 = 城堡：In 步-2 骑-3 炮-1
		if (type === "infantry") pen -= 2
		else if (type === "cavalry") pen -= 3
		else if (type === "artillery") pen -= 1
	} else if (/森林|有墙果园/.test(d)) {
		// 森林/有墙果园：In 步-1 骑-2 炮-1
		if (type === "infantry") pen -= 1
		else if (type === "cavalry") { if (!cavNoForest) pen -= 2 }
		else if (type === "artillery") pen -= 1
	} else if (/果园/.test(d)) {
		pen -= 1                                          // 果园：In 步-1 骑-1 炮-1
	} else if (/采砂场|采石场/.test(d)) {
		// 采砂场：In 步-1 骑-2 炮-1(射击)
		if (type === "infantry") pen -= 1
		else if (type === "cavalry") pen -= 2
		else if (type === "artillery" && !isMelee) pen -= 1
	} else if (/湿地|可涉水|涉水|冰湖/.test(d)) {
		// 湿地/可涉水/冰湖：In 步-1(射击) 骑-1 炮-1(射击)
		if (type === "cavalry") pen -= 1
		else if (type === "infantry" && !isMelee) pen -= 1
		else if (type === "artillery" && !isMelee) pen -= 1
	} else if (dHill && !bothHill) {
		// Up：从低处攻击高地 步-1 骑-1（炮兵不计）
		if (type === "infantry" || type === "cavalry") pen -= 1
	}
	// ---------- Out：攻击方所在格 ----------
	if (/战壕/.test(a)) {
		// 战壕：Out 骑-2（步/炮不计）
		if (type === "cavalry") pen -= 2
	} else if (/城镇|塔|风车|教堂|城堡|农庄/.test(a)) {
		// 城镇族：Out 骑-3 炮-1（步兵不计）
		if (type === "cavalry") pen -= 3
		else if (type === "artillery") pen -= 1
	} else if (/森林|有墙果园/.test(a)) {
		// 森林/有墙果园：Out 骑-2 炮-1（步兵不计）
		if (type === "cavalry") { if (!cavNoForest) pen -= 2 }
		else if (type === "artillery") pen -= 1
	} else if (/果园/.test(a)) {
		pen -= 1
	} else if (/采砂场|采石场/.test(a)) {
		// 采砂场：Out 步-1 骑-2（炮兵不计）
		if (type === "infantry") pen -= 1
		else if (type === "cavalry") pen -= 2
	} else if (/湿地/.test(a)) {
		// 湿地：Out 步-1 骑-1（炮兵不计，表 第 21 行）
		if (type === "infantry" || type === "cavalry") pen -= 1
	} else if (/可涉水|涉水|冰湖/.test(a)) {
		// 可涉水河流/冰湖：In/Out 步-1 骑-1 炮-1(射击)（表 第 19-20 行）
		if (type === "infantry" || type === "cavalry") pen -= 1
		else if (type === "artillery" && !isMelee) pen -= 1
	} else if (aHill) {
		if (bothHill) { if (type === "infantry" && !isMelee) pen -= 1 }   // Both：步-1(仅射击)
		else if (type === "cavalry") pen -= 1                            // Down：从高地出击 骑-1
	}
	return pen
}
// ============================================================
// 骰子：2×步兵、骑兵、炮兵、旗帜、军刀
// ============================================================
const DIE = ["infantry", "infantry", "cavalry", "artillery", "flag", "sabre"]
function rollDice(n) {
	game.rolledSinceSnapshot = true   // 本快照段内掷过骰：撤销需对方同意
	const out = []
	for (let i = 0; i < n; i++) out.push(DIE[Math.floor(rng() * 6)])
	return out
}

// ============================================================
// 单位属性（从名字推断）
// ============================================================
function unitType(name) {
	if (name.includes("骑兵")) return "cavalry"
	if (name.includes("炮兵")) return "artillery"
	if (name.includes("将军") || name.includes("元帅")) return "officer"
	return "infantry"
}

// 移动力描述：返回 {move, canBattleAfterMove, maxMove, maxMoveNoBattle}
//  1          -> 移动1格可战斗
//  1/2NB      -> 1格可战斗，2格不可战斗
//  2 / 3      -> 对应格数可战斗
//  1NB        -> 1格不可战斗
function movementSpec(name, type) {
	if (type === "officer") return { maxMove: 3, battle: 0 }
	if (type === "artillery") {
		if (name.includes("火箭炮")) return { maxMove: 2, battle: 1 }     // 火箭炮 1/2NB（面板 第 81 行）
		if (name.includes("骑炮")) return { maxMove: 2, battle: 1 }       // 1/2NB
		return { maxMove: 1, battle: 0 }                                  // 1NB
	}
	if (type === "cavalry") {
		if (/轻骑兵|枪骑兵|骠骑兵|哥萨克/.test(name)) return { maxMove: 3, battle: 3 }
		if (/重骑兵|胸甲骑兵|近卫骑兵/.test(name)) return { maxMove: 2, battle: 2 }
		return { maxMove: 2, battle: 2 }
	}
	// 步兵
	if (name.includes("轻步兵")) return { maxMove: 2, battle: 1 }         // 1/2NB
	return { maxMove: 1, battle: 1 }
}

// 特殊能力
function unitSpecials(name, type) {
	const s = []
	if (type === "officer") s.push("officer")
	if (name.includes("轻步兵")) s.push("light")
	if (name.includes("掷弹兵")) s.push("grenadier")
	if (name.includes("民兵")) s.push("militia")
	if (name.includes("来复枪")) s.push("rifle")
	if (name.includes("枪骑兵")) s.push("lancer")
	if (name.includes("哥萨克")) s.push("light")
	if (name.includes("近卫")) s.push("guard")
	if (/重骑兵|胸甲骑兵/.test(name)) s.push("heavy")
	if (name.includes("骑炮")) s.push("light")
	if (name.includes("轻骑兵")) s.push("light")
	return s
}

// 国家代码
const NATION_OF = (() => {
	const re = /^(法国|英国|俄国|奥地利|普鲁士|西班牙|葡萄牙|瑞典|那不勒斯|巴伐利亚|萨克森|威斯特伐利亚|符腾堡|荷兰|丹麦|皮埃蒙特|意大利|波兰|瑞士)/
	const map = { "法国": "fr", "英国": "uk", "俄国": "ru", "奥地利": "au", "普鲁士": "pr", "西班牙": "es", "葡萄牙": "pt", "瑞典": "sw", "那不勒斯": "na", "巴伐利亚": "bv", "萨克森": "sx", "威斯特伐利亚": "we", "符腾堡": "wu", "荷兰": "nl", "丹麦": "dk", "皮埃蒙特": "pi", "意大利": "it", "波兰": "pl", "瑞士": "ch" }
	return name => { const m = name.match(re); return m ? (map[m[1]] || "xx") : "xx" }
})()

// 国家单位能力表（vision 扫描《国家面板与地形效果.md》整理）
// m=近战加成 f=站定火力加成 ig=忽视旗帜 ret=撤退格数 ns=近战无军刀
// ihs=忽视1步兵射击命中(胸甲) lc2=民兵枪骑兵 cos=哥萨克 rk=火箭炮 req=应征步兵
// mmp=移动后近战-1 fd=移动火力除数(默认2) up=移动火力向上取整
const UNIT_STATS = {
	// —— 法国 ——
	"fr_线列步兵": { m: 1, up: true },
	"fr_轻步兵": { f: 1, up: true },
	"fr_掷弹兵": { m: 1, ig: 1, up: true },
	"fr_青年近卫军": { m: 1, ig: 1, f: 1, up: true },
	"fr_老近卫军": { m: 2, ig: 2, f: 1, up: true },
	"fr_民兵": { ret: 3, ns: true, up: true },   // 法：移动火力 X÷2↑（面板 第 33-38 行）
	"fr_枪骑兵": { lanc: true },
	"fr_重骑兵": { m: 1 },
	"fr_胸甲骑兵": { m: 1, ig: 1, ihs: true },
	"fr_近卫轻骑兵": { ig: 2 },
	"fr_近卫重骑兵": { m: 1, ig: 2 },
	"fr_近卫炮兵": { ig: 2, m: 1 },      // 数据名"法国近卫炮兵"（原键 fr_近卫步炮 永不命中）
	"fr_近卫骑炮兵": { ig: 2, m: 1 },    // 数据名"法国近卫骑炮兵"（原键 fr_近卫骑炮 永不命中）
	// 应征步兵（面板 第 33 行备注）：无近战+1 且撤退2 —— req 字段在 setup 中生效
	"fr_应征步兵": { req: true, ret: 2 },
	// —— 英国 ——
	"uk_线列步兵": { f: 1, up: true },
	"uk_轻步兵": { f: 1, up: true },
	"uk_来复枪兵": { f: 1, ns: true, range: 3, up: true },
	"uk_掷弹兵": { m: 1, ig: 1, f: 1, up: true },
	"uk_近卫掷弹兵": { m: 1, ig: 2, f: 1, up: true },   // 英：移动火力 X÷2↑（面板 第 63-67 行）
	"uk_重骑兵": { m: 1 },
	"uk_近卫重骑兵": { m: 1, ig: 2 },
	"uk_火箭炮": { rk: true },
	// —— 奥地利 ——
	"au_线列步兵": { ret: 2 },
	"au_轻步兵": { f: 1 },
	"au_格伦茨步兵": { f: 1, ret: 2, ns: true },
	"au_掷弹兵": { m: 1, ig: 1, f: 1 },
	"au_民兵": { ret: 3, ns: true },
	"au_枪骑兵": { lanc: true },
	"au_重骑兵": { m: 1 },
	"au_胸甲骑兵": { m: 1, ig: 1, ihs: true },
	// —— 西班牙 ——
	"es_线列步兵": { ret: 2, mmp: true, fd: 4 },
	"es_轻步兵": { ret: 2, mmp: true },
	"es_掷弹兵": { m: 1, ig: 1, ret: 2 },
	"es_民兵": { ret: 3, ns: true, mmp: true, fd: 4 },
	"es_轻骑兵": { ret: 2 },
	"es_重骑兵": { m: 1, ret: 2 },
	"es_胸甲骑兵": { m: 1, ig: 1, ihs: true, ret: 2 },
	// —— 沙俄 ——
	"ru_线列步兵": { ig: 1, up: true },
	"ru_轻步兵": { f: 1, ig: 1, up: true },
	"ru_掷弹兵": { m: 1, ig: 1, up: true },
	"ru_近卫轻步兵": { f: 1, ig: 2, up: true },
	"ru_近卫掷弹兵": { m: 1, ig: 2, f: 1, up: true },
	"ru_民兵": { ret: 3, ns: true },   // 俄：步兵 X÷2↑，但民兵 X÷2↓（面板 第 121-126 行）
	"ru_枪骑兵": { lanc: true },
	"ru_重骑兵": { m: 1 },
	"ru_胸甲骑兵": { m: 1, ig: 1, ihs: true },
	"ru_近卫轻骑兵": { ig: 2 },
	"ru_近卫重骑兵": { m: 1, ig: 2 },
	"ru_民兵枪骑兵": { lc2: true, ret: 3 },
	"ru_哥萨克骑兵": { cos: true, ret: 3, ns: true },
	"ru_近卫炮兵": { ig: 2, m: 1 },      // 数据名"俄国近卫炮兵"（原键 ru_近卫步炮 永不命中）
	"ru_近卫骑炮兵": { ig: 2, m: 1 },    // 数据名"俄国近卫骑炮兵"（原键 ru_近卫骑炮 永不命中）
	// —— 普鲁士 ——
	"pr_线列步兵": { m: 1, ret: 2, mmp: true },
	"pr_轻步兵": { f: 1 },
	"pr_掷弹兵": { m: 1, ig: 1 },
	"pr_近卫掷弹兵": { m: 1, ig: 2, f: 1 },
	"pr_民兵": { ret: 3, ns: true },
	"pr_预备步兵": { ret: 2 },
	"pr_枪骑兵": { lanc: true },
	"pr_重骑兵": { m: 1 },
	"pr_胸甲骑兵": { m: 1, ig: 1, ihs: true },
	"pr_民兵枪骑兵": { lc2: true, ret: 3 },
}

// 面板查表别名：数据里少数单位名没有国名前缀（NATION_OF 返回 "xx"），
// 但面板归属明确（来复枪兵 = 英/葡来复枪兵：射程3、近战无军刀、站定火力+1）。
// 只用于 UNIT_STATS 查表，不改变 unit.nation（nation 还用于剧本特规判定）。
const STATS_ALIAS = {
	"来复枪兵": "uk_来复枪兵",
}

// 射程
function unitRange(name, type) {
	if (type === "artillery") return name.includes("骑炮") ? 4 : 5
	if (name.includes("来复枪")) return 3
	return 2
}

// 近战火力基础值（= 当前块数）；射击由战斗逻辑单独计算
// ============================================================
// 指挥卡
// ============================================================
// 标准牌堆（中文指挥卡；战术卡暂不实现）
const CARD_DEFS = {
	"左翼攻击": { zone: "left", count: 3, desc: "激活左翼区 3 个单位" },
	"中线攻击": { zone: "center", count: 3, desc: "激活中线区 3 个单位" },
	"右翼攻击": { zone: "right", count: 3, desc: "激活右翼区 3 个单位" },
	"左翼试探": { zone: "left", count: 2, desc: "激活左翼区 2 个单位" },
	"中线试探": { zone: "center", count: 2, desc: "激活中线区 2 个单位" },
	"右翼试探": { zone: "right", count: 2, desc: "激活右翼区 2 个单位" },
	"左翼突击": { zone: "left", count: "hand", desc: "激活左翼区 = 手牌数 个单位" },
	"中线突击": { zone: "center", count: "hand", desc: "激活中线区 = 手牌数 个单位" },
	"右翼突击": { zone: "right", count: "hand", desc: "激活右翼区 = 手牌数 个单位" },
	"左翼侦察": { zone: "left", count: 1, recon: true, desc: "激活左翼区 1 个；回合末抽 2 选 1" },
	"中线侦察": { zone: "center", count: 1, recon: true, desc: "激活中线区 1 个；回合末抽 2 选 1" },
	"右翼侦察": { zone: "right", count: 1, recon: true, desc: "激活右翼区 1 个；回合末抽 2 选 1" },
	"侦察": { all: 1, recon: true, desc: "每区各激活 1 个；回合末抽 2 选 1" },
	"侧翼攻击": { wings: 2, desc: "左+右翼各激活 2 个" },
	"前进": { all: 2, desc: "每区各激活 2 个" },
	"协同进攻": { center: 2, wings: 1, desc: "中线 2 + 左右翼各 1" },
	"刺刀冲锋": { bayonet: 4, desc: "至多 4 个步兵，移 2 格近战，不可射击" },
	"强行军": { forced_march: true, desc: "1 区所有步兵（轻步/掷弹/近卫移 2 可战）" },
	"骑兵冲锋": { cavalry_charge: 4, desc: "至多 4 骑兵/骑炮，近战+1（近卫+2），重骑兵移动力 3" },
	"领导力": { leadership: true, desc: "激活所有军官及其附属单位，战斗+1" },
	"指挥左翼": { order: "left", desc: "1 军官 + 其相邻至多 3 单位" },
	"指挥中线": { order: "center", desc: "1 军官 + 其相邻至多 3 单位" },
	"指挥右翼": { order: "right", desc: "1 军官 + 其相邻至多 3 单位" },
	"指挥任意战线": { order: "any", desc: "1 军官 + 其相邻至多 3 单位" },
	"大转移": { grand_movement: 4, desc: "至多 4 单位移 4 格不战斗 + 激活 1 任意单位" },
	"就地射击": { stand_fire: 4, desc: "至多 4 步兵/炮兵，不能移动，射击+1" },
	"轰炸！": { bombardment: 4, desc: "至多 4 炮兵，移 3 不战或火力+2（近卫+3）" },
	"给他们点颜色瞧瞧": { give_em: true, desc: "激活所有与敌相邻单位，近战+1，可推进后奖励战斗" },
	"重整": { reform: true, desc: "掷手牌数骰子，每单位面恢复对应类型单位 1 兵力并激活" },
	"鼓起勇气": { courage: true, desc: "掷手牌数骰子，按单位面激活对应类型单位，战斗+1" },
	"反击！": { counter: true, desc: "执行对手上一张卡" },
}

// 指挥卡牌表：名称 → 张数（供建牌堆与 view 卡图映射复用）
const DECK_SPEC = {
	// 区激活核心牌
	"左翼攻击": 3, "中线攻击": 3, "右翼攻击": 3,
	"左翼试探": 3, "中线试探": 3, "右翼试探": 3,
	"左翼突击": 2, "中线突击": 2, "右翼突击": 2,
	"左翼侦察": 2, "中线侦察": 2, "右翼侦察": 2,
	"侦察": 2,
	"侧翼攻击": 2,
	"前进": 2,
	"协同进攻": 2,
	// 特殊卡
	"刺刀冲锋": 2,
	"强行军": 2,
	"骑兵冲锋": 2,
	"领导力": 1,
	"指挥左翼": 2, "指挥中线": 2, "指挥右翼": 2,
	"指挥任意战线": 1,
	"大转移": 2,
	"就地射击": 2,
	"轰炸！": 2,
	"给他们点颜色瞧瞧": 1,
	"重整": 1,
	"鼓起勇气": 1,
	"反击！": 1,
}
function buildDeck() {
	const deck = []
	for (const name in DECK_SPEC) {
		for (let i = 0; i < DECK_SPEC[name]; i++) deck.push(name)
	}
	return deck
}

// ============================================================
// setup
// ============================================================
/*
 * 地形索引惰性重建。
 *
 * tileLayersOf 原先只在 exports.setup()（创建新对局）里填充，而它是模块级状态。
 * 服务器重启后**已存在的对局**拿到的是空表，而每个地形判定都是
 *     const t = tileLayersOf[hex]; if (!t) return true
 * 的静默兜底 → 湖泊、崎岖高地全部变成"可通行"，规则被悄悄改掉且不报任何错。
 * 与 MAP_ZONES 同样按需重建，填法与 setup() 里完全一致。
 */
function rebuild_tile_layers() {
	try {
		const scenario = game && game.scenario
		if (scenario == null) return
		const dir = scenarioToDir(scenario)
		const mapData = JSON.parse(fs.readFileSync(path.join(EXTRACTED, dir, "map.json"), "utf8"))
		for (const k in tileLayersOf) delete tileLayersOf[k]
		for (const t of mapData.tiles) {
			tileLayersOf[t.hex] = {
				terrainName: t.terrainName,
				rivers: t.rivers || null,
			}
		}
		console.log(`[ccn] 地形索引已重建 ${Object.keys(tileLayersOf).length} 格（剧本 ${dir}）`)
	} catch (e) {
		console.log("[ccn] 地形索引重建失败: " + e.message)
	}
}

function scenarioToDir(scenario) {
	if (_dirByDisplay[scenario]) return _dirByDisplay[scenario]
	return scenario
}

exports.setup = function (seed, scenario, options) {
	// 先播种：下面建牌堆/洗牌/发牌/开局掷骰都走 rng()，同一 seed 必须得到同一副开局
	// 注意：必须先丢弃上一局的 game —— rngStateSet 在 game 存在时会写旧局的 rngState，
	// 导致新局用不到本次 seed（重放/快照随机流不一致）。
	game = null
	seedRng(seed)
	const dir = scenarioToDir(scenario)
	const mapData = JSON.parse(fs.readFileSync(path.join(EXTRACTED, dir, "map.json"), "utf8"))

	// 地形索引
	tileLayersOf.__reset = undefined
	for (const k in tileLayersOf) delete tileLayersOf[k]
	for (const t of mapData.tiles) {
		tileLayersOf[t.hex] = {
			terrainName: t.terrainName,
			rivers: t.rivers || null,
		}
	}

	// 单位（法军先手，法国底线在 row9）
	// 「游击队」「铁十字」是标记物（tile/marker），不是作战单位：已在 game.guerrillaTokens / game.ironCross 中建模，
	// 若按单位加载会变成可激活、可被攻击、会阻挡格子的 1 兵力步兵 → 开局剔除。
	function makeUnit(u, i) {
		// 兜底配图：部分剧本 setupUnits 缺 images（如法国掷弹兵），按单位名自动补齐
		let imgs = u.images || []
		if (!imgs.length && !u.pieceImage) {
			imgs = ["", "5", "4", "3", "2", "1"].map(sfx => u.name + sfx + ".png").filter(fn => UNIT_IMG_INDEX[fn])
		}
		// 数据里缺低兵力图但文件存在（如 …1.png）→ 补全，保持 满/3/2/1 顺序（供受损后换素材）
		if (imgs.length && !u.pieceImage) {
			for (const sfx of ["5", "4", "3", "2", "1"]) {
				const f = u.name + sfx + ".png"
				if (UNIT_IMG_INDEX[f] && !imgs.includes(f)) imgs.push(f)
			}
			// 排序保证 images[0]=满兵力（无后缀），其后按后缀降序（…3/…2/…1），客户端按 maxBlocks-blocks 选图才稳定
			imgs.sort((a, b) => {
				const ma = String(a).match(/(\d+)\.png$/)
				const mb = String(b).match(/(\d+)\.png$/)
				const sa = ma ? parseInt(ma[1], 10) : 100
				const sb = mb ? parseInt(mb[1], 10) : 100
				return sb - sa
			})
		}
		const side = u.side === "french" ? FRENCH : COALITION
		const [row, col] = String(u.hex).split(",").map(Number)
		let type = u.type || unitType(u.name)   // 数据里显式标记的 type 优先，无则按名字推断
		// 满兵力推断：图片最高后缀本身即满块数（如"英国轻步兵5.png"=满 5 块、"…3.png"=剩 3 块），
		// 与图片数量取大。不能再用"最高后缀+1"：那会把 5.png 误算成满 6。
		let maxBlocks = 1
		if (imgs.length) {
			let hi = 0
			for (const f of imgs) {
				const m2 = String(f).match(/(\d+)\.png$/)
				if (m2) hi = Math.max(hi, parseInt(m2[1], 10))
			}
			maxBlocks = Math.max(imgs.length, hi || 1)
		}
		const level = u.level || 1
		const blocks = Math.max(1, maxBlocks - (level - 1))
		// 国家单位能力（面板数据）
		const nation = NATION_OF(u.name)
		const baseName = String(u.name).replace(/^(法国|英国|俄国|奥地利|普鲁士|西班牙|葡萄牙|瑞典|那不勒斯|巴伐利亚|萨克森|威斯特伐利亚|符腾堡|荷兰|丹麦|皮埃蒙特|意大利|波兰|瑞士)/, "")
		// 面板查表：① 国家_基础名；② 去掉单位名尾部数字（数据瑕疵，如"俄国近卫重骑兵6"）；
		// ③ 无国名前缀单位按 STATS_ALIAS 映射（如来复枪兵 → uk_来复枪兵）
		const st = UNIT_STATS[nation + "_" + baseName]
			|| UNIT_STATS[nation + "_" + baseName.replace(/[0-9]+$/, "")]
			|| UNIT_STATS[STATS_ALIAS[baseName]]
			|| {}
		// 应征步兵（面板 第 33 行）：无近战+1、撤退 2
		const conscript = !!st.req
		// 火箭炮（英国特殊）：剧本数据里被标成 infantry → 统一按炮兵规则处理（射程 5、火力固定 2、1/2NB）
		if (st.rk) type = "artillery"
		return {
			id: "u" + (i + 1),
			name: u.name,
			side: side,
			type: type,
			nation: nation,
			hex: u.hex,
			row, col,
			level: level,
			maxBlocks: maxBlocks,
			blocks: blocks,
			images: (imgs || []).map(unitImgUrl).filter(Boolean) || null,
			pieceImage: unitImgUrl(u.pieceImage),
			specials: unitSpecials(u.name, type),
			movement: movementSpec(u.name, type),
			range: st.range || unitRange(u.name, type),
			officer: type === "officer",
			// 国家能力（面板数据）
			meleeBonus: conscript ? 0 : (st.m || 0),   // 应征步兵无近战+1
			fireBonus: st.f || 0,
			ignoreFlags: st.ig || 0,
			retreatVal: conscript ? 2 : (st.ret || 1),   // 应征步兵撤退2
			noSabre: !!st.ns,
			ignoreInfShot: !!st.ihs,
			militiaLancer: !!st.lc2,
			cossack: !!st.cos,
			rocket: !!st.rk,
			conscript: !!st.req,
			movedMeleePenalty: !!st.mmp,
			prLine: nation === "pr" && /线列/.test(u.name),   // 普鲁士线列：第2旗起每旗撤退2（第1旗仍1格）
			fireDiv: st.fd || 2,
			upRound: !!st.up,
			attachedOfficer: null,
			attachedTo: null,
			disorganized: false,
			moved: false,
			attacked: false,
			fired: false,
			activated: false,
		}
	}
	const units = (mapData.setupUnits || []).filter(u => u.name !== "游击队" && u.name !== "铁十字").map(makeUnit)

	const deck = buildDeck()

	// 军官附属：同格"单位+军官"自动附属（1 格最多 1 单位 + 1 军官）
	const byHex = {}
	for (const u of units) {
		if (!u.hex) continue
		;(byHex[u.hex] = byHex[u.hex] || []).push(u)
	}
	for (const h in byHex) {
		const list = byHex[h]
		const off = list.find(u => u.officer)
		const unit = list.find(u => !u.officer)
		if (off && unit) {
			unit.attachedOfficer = off.id
			off.attachedTo = unit.id
		}
	}

	// 洗牌
	for (let i = deck.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1))
		;[deck[i], deck[j]] = [deck[j], deck[i]]
	}

	game = {
		seed: seed,
		rngState: _rngState,   // 确定性随机流状态：随快照/撤销存取，重放时用 seed 播种
		scenario: dir,
		scenarioName: scenario,
		state: "play_card",
		log: [],
		undo: [],
		active: FRENCH,
		turn: 1,
		units: units,
		mapTiles: mapData.tiles || [],
		victory: null,
		// 胜利旗帜目标：默认 6（多数剧本），后续按剧本配置
		victoryTarget: 6,
		flags: { [FRENCH]: 0, [COALITION]: 0 },
		garrisonSeq: 0,          // 驻军标记 id 序号
		garrisonIntent: null,    // 本回合选择"离开时留下驻军"的单位 id
		solidSquares: 0,         // 奥地利实心方阵库存（开局手牌上限，见剧本特规）
		// 手牌 / 牌堆
		hand: { [FRENCH]: [], [COALITION]: [] },
		deck: deck,
		discard: [],
		handLimit: 6,
		// 当前回合卡牌上下文
		playedCard: null,
		cardDef: null,
		activationsLeft: 0,
		zoneLimits: null,       // 分区激活上限（侦察/前进/侧翼/协同：{left,center,right}）
		zoneUsed: null,         // 分区已激活计数（与 zoneLimits 配套）
		pendingForcedMarch: false,  // 强行军：待选战线
		pendingOrderOfficer: null,  // 指挥X：待选军官
		activatedUnits: [],
		activatedByCard: {},
		zoneMod: null,          // 指挥卡带来的修正（近战+1 等）
		noFire: false,          // 本卡不可射击
		noMove: false,          // 本卡不可移动（就地射击）
		noMoveBeforeMelee: false,
		canRetreatAfterCombat: false,
		counterCard: null,      // 反击！记录对手卡
		prevCard: null,
		// 战斗上下文
		combat: null,
		combatSide: null,     // 当前战斗链的归属方（攻击动作发起时记录；用于被攻击落点高亮隔离上回合残留）
		pendingFlags: [],
		pendingAdvance: null,
		pendingBreak: null,       // 骑兵突破可选格
		pendingBreakUnit: null,
		pendingBonus: null,       // 骑兵奖励战斗目标格
		pendingBonusUnit: null,
		pendingCavRetreat: null,  // 骑兵被步兵近战：主动撤退选择
		pendingOfficerRetreat: null,  // 军官存活：撤退1-3格 或 自愿撤出地图 选择
		bonusAdvance: false,      // 奖励战斗获胜后的推进标记：只推进1格，不突破/不再奖励
		lastCombat: null,         // 最近一次战斗（骰子渲染）
		currentAttackMode: null,  // 选中攻击者后的方式：null | "melee" | "fire"
		// 战线区（便于指挥卡）
	}
	game.deck = deck

	// —— 剧本特规：剧本含对应国家军队即启用 ——
	const hasNation = n => units.some(u => u.nation === n)
	// 地图上摆放的「游击队」「铁十字」标记物数量 = 开局持有量（不再按单位加载）
	const markerCount = nm => (mapData.setupUnits || []).filter(u => u.name === nm).length
	game.guerrillaActive = hasNation("es")   // 西班牙游击队特规
	game.guerrillaTokens = markerCount("游击队")   // 游击队标记（西班牙玩家持有；地图摆放数即开局数）
	game.russianMother = hasNation("ru")      // 沙俄「俄罗斯母亲」特规
	game.ironCross = hasNation("pr") ? (markerCount("铁十字") || 2) : 0  // 普鲁士铁十字（有摆放按摆放数，否则默认 2）
	game.solidSquares = hasNation("au") ? game.handLimit : 0   // 奥地利实心方阵总数 = 开局指挥卡上限（规则 四.2）

	// 俄罗斯母亲：游戏开始时沙俄掷（指挥卡上限）骰
	if (game.russianMother) {
		const rm = rollDice(game.handLimit)
		const rus = units.filter(u => !u.officer && u.nation === "ru" && u.hex)
		log("沙俄「俄罗斯母亲」特规：掷 " + game.handLimit + " 骰（" + rm.map(d => "步骑炮兵旗刃".charAt(["infantry","cavalry","artillery","flag","sabre"].indexOf(d))).join("") + "）")
		// 骑兵面：在任意已部署俄军单位相邻的空格放置 1 个 2 兵力哥萨克（规则 四.3）
		const findCossackSpot = () => {
			for (const u of rus) {
				const [r, c] = u.hex.split(",").map(Number)
				for (const [nr, nc] of hexNeighbors(r, c)) {
					const h = nr + "," + nc
					if (!findUnitAt(h) && terrainPassable(h)) return h
				}
			}
			return null
		}
		// 军刀面：给 1 个步兵/炮兵所在格加 2 边堑壕地形（优先空格，其次高地/森林/城镇，保持对应地形效果）
		const placeTrench = () => {
			const cands = rus.filter(u => (u.type === "infantry" || u.type === "artillery") && !u.garrison)
			if (!cands.length) return null
			const tn = h => { const t = tileLayersOf[h]; return (t && t.terrainName) || "" }
			const rank = u => { const n = tn(u.hex); return !n ? 0 : (/高地|森林|城镇/.test(n) ? 1 : 2) }
			cands.sort((a, b) => rank(a) - rank(b))
			const target = cands[0]
			const old = tn(target.hex)
			const nn = /高地/.test(old) ? "高地战壕2" : (/森林/.test(old) ? "森林战壕2" : (/城镇/.test(old) ? "城镇战壕2" : "战壕2"))
			const tile = (mapData.tiles || []).find(t => t.hex === target.hex)
			if (tile) tile.terrainName = nn
			tileLayersOf[target.hex] = { terrainName: nn, rivers: (tile && tile.rivers) || null }
			return { hex: target.hex, name: target.name, terrain: nn, old }
		}
		for (const d of rm) {
			if (d === "infantry") {
				const t = rus.find(u => u.type === "infantry" && !/轻步兵/.test(u.name) && u.blocks < 4)
				if (t) { t.blocks++; t.maxBlocks++; t.paperMark = true; log("　步兵面：1 个线列步兵 " + t.name + " 兵力+1（纸面力量）") }
			} else if (d === "artillery") {
				const t = rus.find(u => u.type === "artillery" && !/骑炮/.test(u.name) && u.blocks < 4)
				if (t) { t.blocks++; t.maxBlocks++; t.paperMark = true; log("　炮兵面：" + t.name + " 兵力+1（纸面力量）") }
			} else if (d === "flag") {
				const t = rus.find(u => /轻步兵/.test(u.name) && u.blocks < 4)
				if (t) { t.blocks++; t.maxBlocks++; t.paperMark = true; log("　旗帜面：" + t.name + " 兵力+1（纸面力量）") }
			} else if (d === "cavalry") {
				const spot = findCossackSpot()
				if (spot) {
					const cos = makeUnit({ name: "俄国哥萨克骑兵", side: "allied", hex: spot, images: ["俄国哥萨克骑兵2.png", "俄国哥萨克骑兵1.png"], pieceImage: null }, units.length)
					units.push(cos)
					rus.push(cos)
					log("　骑兵面：在 " + spot + " 放置 1 个 2 兵力哥萨克骑兵")
				} else log("　骑兵面：无空格可放置哥萨克（跳过）")
			} else if (d === "sabre") {
				const tr = placeTrench()
				if (tr) log("　军刀面：在 " + tr.hex + "（" + tr.name + "）部署 2 边堑壕（" + (tr.old ? tr.old + "→" : "") + tr.terrain + "）")
				else log("　军刀面：无步兵/炮兵可部署堑壕（跳过）")
			}
		}
	}

	// 初始手牌
	for (const side of [FRENCH, COALITION]) {
		for (let i = 0; i < game.handLimit; i++) game.hand[side].push(game.deck.pop())
	}

	log("游戏开始：" + scenario + "　法军先手（第一回合）")
	log("手牌上限 " + game.handLimit + "，胜利旗帜目标 " + game.victoryTarget)
	logTurnHeader()   // 第 1 回合 · 法军 标题
	MAP_ZONES = buildMapZones()
	return game
}

// ============================================================
// 日志与辅助
// ============================================================
function log(msg) {
	const text = (game.turn ? "T" + game.turn + " " : "") + msg
	if (game._combatLog) { game._combatLog.push(text); return }   // 战斗块缓冲：一次攻击的所有日志合并为一节
	game.log.push(text)
}
	// 把缓冲的战斗日志合并为一条（换行分隔），客户端渲染为"一节"
	function flushCombatLog() {
		if (game._combatLog && game._combatLog.length) {
			game.log.push(game._combatLog.join("\n"))
		}
		game._combatLog = null
	}
	// 回合/行动分隔标题：直接入 log（不追加 T 前缀，不并入战斗缓冲）；
	// 客户端识别「━」开头渲染为醒目的回合标题，分明确认"哪个回合/谁行动"
	function logTurnHeader() {
		game.log.push("━ 第 " + game.turn + " 回合 · " + sideName(game.active) + " ━")
	}

// ---------- 撤销：快照 game（不含 mapTiles/undo 栈），pop 恢复 ----------
function push_undo() {
	if (!game.undo) game.undo = []
	game.rolledSinceSnapshot = false   // 每个快照点重置：此后到下一次快照之间是否掷过骰（决定撤销是否需对方同意）
	const snap = {}
	for (const k in game) {
		if (k === "mapTiles" || k === "undo") continue
		snap[k] = game[k]
	}
	game.undo.push(JSON.parse(JSON.stringify(snap)))
	if (game.undo.length > 30) game.undo.shift()
}
function pop_undo() {
	const snap = game.undo.pop()
	if (!snap) return false
	for (const k in game) {
		if (k !== "mapTiles" && k !== "undo") delete game[k]
	}
	Object.assign(game, snap)
	return true
}

function find_unit(id) {
	return game.units.find(u => u.id === id)
}

function findUnitAt(hex) {
	return game.units.find(u => u.hex === hex)
}

function unitsAt(hex) {
	return game.units.filter(u => u.hex === hex)
}

// 该格单位（或军官）归属
function hexOccupant(hex) {
	return game.units.find(u => u.hex === hex)
}

function unitBlocks(u) {
	return u.blocks
}

// 驻军标记（战术家扩展 ①）：步兵离开建筑物时可在原格留下 1 兵力驻军。
// 驻军是 1 兵力步兵，不受国家特色修正；不能移动/结阵/提供士气；被迫撤退即被消灭且不产生胜利旗帜。
const GARRISON_IMG = { fr: "garrison_fre.png", uk: "garrison_brit.png", au: "garrison_aus.png", pr: "garrison_pru.png", ru: "garrison_rus.png", es: "garrison_spa.png", pt: "garrison_port.png" }
function placeGarrison(parent, hex) {
	if (!parent || !hex) return null
	const [r, c] = hex.split(",").map(Number)
	const g = {
		id: "g" + (++game.garrisonSeq),
		name: "驻军",
		side: parent.side,
		type: "infantry",
		nation: "xx",            // 不享受任何国家特色
		hex, row: r, col: c,
		level: 1, maxBlocks: 1, blocks: 1,
		images: null,
		pieceImage: unitImgUrl(GARRISON_IMG[parent.nation] || "garrison_fre.png"),
		specials: [],
		movement: { maxMove: 0, battle: 0 },
		range: 2,
		officer: false,
		meleeBonus: 0, fireBonus: 0, ignoreFlags: 0, retreatVal: 1,
		noSabre: false, ignoreInfShot: false, militiaLancer: false,
		cossack: false, rocket: false, conscript: false,
		movedMeleePenalty: false, fireDiv: 2, upRound: false, prLine: false,
		attachedOfficer: null, attachedTo: null,
		disorganized: false, moved: true, attacked: false, fired: false, activated: false,
		garrison: true,
	}
	game.units.push(g)
	log("　" + parent.name + " 离开 " + hex + "，留下驻军标记")
	return g
}

// 可留下驻军的条件（规则 四.5①）：本回合尚未移动、至少 2 兵力、位于建筑物/有墙农庄/有墙果园
function canLeaveGarrison(u) {
	if (!u || u.garrison || u.officer || u.type !== "infantry" || u.blocks < 2) return false
	if (u.reallyMoved) return false
	const t = tileLayersOf[u.hex]
	return !!(t && t.terrainName && /城镇|教堂|城堡|塔|风车|农庄|有墙果园/.test(t.terrainName))
}

// 阵营标识中文
function sideName(s) { return s === FRENCH ? "法军" : "联军" }

// ============================================================
// 指挥卡激活
// ============================================================
// 方阵附属军官不能单独脱离（规则 6①）：军官所属单位处于方阵且仍在同一格时，军官不可被单独激活
function officerLockedInSquare(o) {
	if (!o || !o.officer || !o.attachedTo) return false
	const u = find_unit(o.attachedTo)
	return !!(u && u.square)
}

// 返回该卡可以激活的单位候选列表（按区，含玩家视角镜像）
// 无匹配单位时（如"无炮兵则激活1任意"）自动降级为 1 个任意单位
function cardCandidates(cardDef) {
	const mine = game.units.filter(u => u.side === game.active && u.hex && !u.garrison && !officerLockedInSquare(u))
	const d = cardDef
	if (d.zone) {
		// 区激活：左/中/右 N 个；突击卡 N = 手牌数（包括本卡，打出后手牌已 -1）
		const n = d.count === "hand" ? game.hand[game.active].length + 1 : d.count
		game.activationsLeft = n
		return mine.filter(u => inPlayerZone(u, d.zone))
	}
	if (d.all) {
		// 侦察/前进：每个战线各 N 个
		game.activationsLeft = d.all * 3
		game.zoneLimits = { left: d.all, center: d.all, right: d.all }
		return mine.filter(u => true)
	}
	if (d.wings && !d.center) {
		// 侧翼攻击：左翼和右翼各 N 个（中线不可选）
		game.activationsLeft = d.wings * 2
		game.zoneLimits = { left: d.wings, right: d.wings }
		return mine.filter(u => inPlayerZone(u, "left") || inPlayerZone(u, "right"))
	}
	if (d.center) {
		// 协同进攻：中线 2 + 左右翼各 1
		game.activationsLeft = d.center + d.wings * 2
		game.zoneLimits = { left: d.wings, center: d.center, right: d.wings }
		return mine.filter(u => true)
	}
	if (d.bayonet) {
		// 刺刀冲锋：至多 4 个步兵
		game.activationsLeft = d.bayonet
		return mine.filter(u => u.type === "infantry")
	}
	if (d.forced_march) {
		// 强行军：1 个战线里的所有步兵（先选战线）；全场无步兵则激活 1 任意
		const anyInf = mine.some(u => u.type === "infantry")
		if (anyInf) {
			game.activationsLeft = 99
			game.pendingForcedMarch = true
			return []
		}
		game.activationsLeft = 1
		return mine
	}
	if (d.cavalry_charge) {
		game.activationsLeft = d.cavalry_charge
		const cands = mine.filter(u => (u.type === "cavalry") || (u.type === "artillery" && u.name.includes("骑炮")))
		return cands.length ? cands : oneAny(mine, game)
	}
	if (d.leadership) {
		// 领导力：所有军官及其附属单位（只要军官不与该单位分离）
		const offs = mine.filter(u => u.officer)
		if (!offs.length) { game.activationsLeft = 1; return mine }
		const out = new Set(offs.map(u => u.id))
		for (const off of offs) {
			if (off.attachedTo) out.add(off.attachedTo)
		}
		game.activationsLeft = 99
		return mine.filter(u => out.has(u.id))
	}
	if (d.order) {
		// 指挥左翼/中线/右翼/任意战线：1 个军官 + 连续相邻至多 3 个单位；无军官则激活 1 任意
		const zone = d.order === "any" ? null : d.order
		const offs = mine.filter(u => u.officer && (zone === null || inPlayerZone(u, zone)))
		if (offs.length === 0) { game.activationsLeft = 1; return mine }
		game.activationsLeft = 4
		game.pendingOrderOfficer = true
		return []
	}
	if (d.grand_movement) {
		// 大转移：至多 4 个单位/军官（不能激活方阵中的步兵）+ 1 个任何单位
		game.activationsLeft = d.grand_movement + 1
		const cands = mine.filter(u => !(u.square && u.type === "infantry"))
		return cands.length ? cands : oneAny(mine, game)
	}
	if (d.stand_fire) {
		// 就地射击：至多 4 个步兵/炮兵，不能激活与敌方相邻的单位；无候选则激活 1 任意
		game.activationsLeft = d.stand_fire
		const cands = mine.filter(u => (u.type === "infantry" || u.type === "artillery") && !u.officer && !hexHasEnemy(u.hex, u.side))
		return cands.length ? cands : oneAny(mine, game)
	}
	if (d.bombardment) {
		game.activationsLeft = d.bombardment
		const cands = mine.filter(u => u.type === "artillery")
		return cands.length ? cands : oneAny(mine, game)
	}
	if (d.give_em) {
		game.activationsLeft = 99
		return mine.filter(u => hexHasEnemy(u.hex, u.side))
	}
	if (d.reform || d.courage) {
		return []
	}
	return []
}
// 无匹配单位时的备选：激活 1 个任意单位/军官
function oneAny(mine, game) {
	game.activationsLeft = 1
	return mine
}

// 该格是否与敌方单位相邻（给点颜色瞧瞧/就地射击判定）
function hexHasEnemy(hex, side) {
	if (!hex) return false
	const [r, c] = hex.split(",").map(Number)
	for (const [nr, nc] of hexNeighbors(r, c)) {
		const occ = findUnitAt(nr + "," + nc)
		if (occ && occ.side !== side) return true
	}
	return false
}

function applyCardMods(name) {
	game.zoneMod = null
	game.noFire = false
	game.noMove = false
	game.noMoveBeforeMelee = false
	game.grandMove = false
	game.standFire = false
	game.chargeMelee = false
	game.bombardBonus = false
	game.noBattleAll = false
	game.pendingAdvance = null
	game.pendingBreak = null
	game.pendingBreakUnit = null
	game.pendingBonus = null
	game.pendingBonusUnit = null
	game.pendingCavRetreat = null
	game.pendingOfficerRetreat = null
	game.currentAttackMode = null
	game.reconCard = false
	game.isReform = false
	game.meleeBonus = null
	if (name.includes("刺刀冲锋")) { game.noFire = true; game.chargeMelee = true; game.meleeBonus = (u) => u.specials.includes("guard") ? 1 : 0 }
	if (name.includes("强行军")) { game.grandMove = true }
	if (name.includes("骑兵冲锋")) { game.chargeMelee = true; game.cavalryCharge = true; game.meleeBonus = (u) => (u.type === "artillery") ? 0 : (u.specials.includes("guard") ? 2 : 1) }   // 重骑兵移动力 3；骑炮无修正
	if (name.includes("领导力")) { game.meleeBonus = () => 1; game.standFire = true }
	if (name.includes("就地射击")) { game.standFire = true; game.noMove = true }
	if (name.includes("轰炸！")) { game.bombardBonus = true }
	if (name.includes("大转移")) { game.grandMove = true; game.noBattleAll = true }
	if (name.includes("给他们点颜色瞧瞧")) { game.noFire = true; game.noMoveBeforeMelee = true; game.meleeBonus = () => 1 }
	if (name.includes("鼓起勇气")) { game.meleeBonus = () => 1 }
}

// ============================================================
// 移动
// ============================================================
// 单位能否进入目标格
function canEnter(unit, toHex, moving) {
	if (toHex === unit.hex) return true
	const occ = findUnitAt(toHex)
	if (occ) {
		if (occ.side !== unit.side) return false
		// 己方单位：单位不能进入（除非只有己方军官且停止）
		if (unit.officer) {
			if (occ.officer) return false
			return true
		}
		// 单位可以进入只有己方军官的格（必须停止）
		if (occ.officer) return true
		return false
	}
	if (!terrainPassable(toHex)) return false
	return true
}

// 可到达格（BFS，考虑移动力）
function reachableHexes(unit, maxMove, canBattle) {
	const out = {}
	// 军官/单位的移动限制统一在 bfs 内处理
	bfs(unit, maxMove, out)
	return out
}

function bfs(unit, maxMove, out) {
	const visited = {}
	visited[unit.hex] = 0
	let frontier = [unit.hex]
	for (let d = 1; d <= maxMove; d++) {
		const next = []
		for (const hex of frontier) {
			const [r, c] = hex.split(",").map(Number)
			for (const [nr, nc] of hexNeighbors(r, c)) {
				const nh = nr + "," + nc
				if (visited[nh] !== undefined) continue
				if (!terrainPassable(nh, unit)) continue
				const occ = findUnitAt(nh)
				if (occ) {
					if (occ.side !== unit.side) continue            // 敌军格不可进
					if (occ.garrison) {
						// 友军驻军格：单位可进入（进入后移除驻军并停止）；军官不可进入
						if (unit.officer) continue
					} else if (!unit.officer) {
					// 单位：可进"只含己方军官"的格（进入后必须停）；不可进己方单位格
					// 已有附属军官的单位不可再进军官格（避免 1 格 2 军官堆叠）
					if (!occ.officer || unit.attachedOfficer) continue
				} else {
						// 军官：可进入己方单位格（停在该格即附属）；可经过己方军官格但不能停留（规则54）
						if (occ.officer) { visited[nh] = d; if (!isStopTerrain(nh)) next.push(nh); continue }
						// 单位已有附属军官 = 该格已有军官：可经过但不能停留（避免 1 格 2 军官）
						if (occ.attachedOfficer) { visited[nh] = d; if (!isStopTerrain(nh)) next.push(nh); continue }
					}
				}
				visited[nh] = d
				out[nh] = d
				// 单位：进入有单位/"进入后停止"地形即停；军官：可经过己方单位格，但进入停止地形仍必须停
				if (unit.officer) { if (!isStopTerrain(nh)) next.push(nh) }
				else if (!occ && !isStopTerrain(nh)) next.push(nh)
			}
		}
		frontier = next
	}
}

// 单位移动后可否战斗
function canBattleAfterMove(u, dist, targetHex) {
	const mv = u.movement
	if (u.officer) return false
	if (mv.battle === 0) return false                     // 1NB
	// 进入"不可战斗"地形（森林/城镇等；轻步兵进森林/有墙果园例外）
	if (targetHex) {
		const terr = tileLayersOf[targetHex]
		if (terr && terr.terrainName && /森林|城镇|教堂|城堡|塔|风车/.test(terr.terrainName)) {
			if (u.specials.includes("light") && /森林|果园/.test(terr.terrainName)) return true
			return false
		}
	}
	// 刺刀冲锋：步兵可移动 2 格后近战（不能射击）
	if (game.playedCard === "刺刀冲锋" && u.type === "infantry" && dist <= 2) return true
	// 强行军：轻步/掷弹/近卫移 2 后可战；其他步兵移动后不可战
	if (game.playedCard === "强行军" && u.type === "infantry") {
		return u.specials.includes("light") || u.specials.includes("grenadier") || u.specials.includes("guard")
	}
	if (dist <= mv.battle) return true
	// 骑兵冲锋卡：重骑兵移动 3 格后仍可近战
	if (game.cavalryCharge && u.specials.includes("heavy") && dist <= 3) return true
	if (mv.maxMove > mv.battle && dist === mv.maxMove) {
		// 轻步兵进入森林/有墙果园后可战斗（2格NB例外）
		if (u.specials.includes("light") && targetHex) {
			const terr = tileLayersOf[targetHex]
			if (terr && terr.terrainName && /森林|果园/.test(terr.terrainName)) return true
		}
		return false   // 2格NB
	}
	return dist <= mv.battle
}

// 移动后重新绑定军官附属：军官到己方单位格 → 附属；单位到己方军官格 → 附属
function rebindAttachment(u) {
	if (u.officer) {
		if (u.attachedTo) {
			const old = find_unit(u.attachedTo)
			if (old) old.attachedOfficer = null
			u.attachedTo = null
		}
		const t = unitsAt(u.hex).find(x => !x.officer && x.id !== u.id)
		if (t) { u.attachedTo = t.id; t.attachedOfficer = u.id; t.noMoveWithOfficer = true }   // 规则55：军官附属后该单位不能再移动
	} else {
		if (u.attachedOfficer) {
			const old = find_unit(u.attachedOfficer)
			if (old) old.attachedTo = null
			u.attachedOfficer = null
		}
		const off = unitsAt(u.hex).find(x => x.officer)
		if (off) { u.attachedOfficer = off.id; off.attachedTo = u.id }
	}
}

const PX = { OX: 54, OY: 98, CDX: 148.1, RDY: 128.3 }
function hexCenter(r, c) {
	return {
		x: PX.OX + c * PX.CDX + (r % 2) * (PX.CDX / 2),
		y: PX.OY + r * PX.RDY
	}
}

// ============================================================
// 视线
// ============================================================
// 规则（规则.txt"视线"节）：检查双方单位格中心点连线，穿过障碍物（任何单位/军官
// 或特殊地形，双方所在格不计）则无视线；视线沿格边时，格边两侧都是障碍才阻挡，
// 只有一侧不阻挡（含贴地图边缘的格边——外侧无格，只算一侧）。
// 实现：密集采样 + 六边形内/格边判定（与客户端 play.js 的正规六边形一致，
// HEX_R = RDY/1.5；服务端 PX 有 0.02px 提取舍入，用容差吸收）
const HEX_R = PX.RDY / 1.5
const EDGE_EPS = 0.6      // 距格边容差（px）
const EDGE_ANGLE = 2 * Math.PI / 180   // 与格边平行判定角差

// 六边形顶点（点顶朝上：-30°,30°,90°...，与 play.js hexPoints 一致）
function hexVertices(r, c) {
	const C = hexCenter(r, c)
	const vs = []
	for (let i = 0; i < 6; i++) {
		const a = Math.PI / 180 * (60 * i - 30)
		vs.push({ x: C.x + HEX_R * Math.cos(a), y: C.y + HEX_R * Math.sin(a) })
	}
	return vs
}
// 六边形 6 条边（i 边 = 顶点 i → 顶点 i+1），返回 { p1, p2, dir, len }
function hexEdges(r, c) {
	const vs = hexVertices(r, c)
	const out = []
	for (let i = 0; i < 6; i++) {
		const p1 = vs[i], p2 = vs[(i + 1) % 6]
		const dx = p2.x - p1.x, dy = p2.y - p1.y
		out.push({ p1, p2, dir: { x: dx, y: dy }, len: Math.hypot(dx, dy) })
	}
	return out
}
// 点到直线带符号距离（内部为正）
function signedDistToLine(P, e) {
	return ((P.x - e.p1.x) * e.dir.y - (P.y - e.p1.y) * e.dir.x) / e.len
}
// 格边 i 外侧（跨边）的相邻格（地图外返回 null）
function neighborAcross(r, c, i) {
	const e = hexEdges(r, c)[i]
	const C = hexCenter(r, c)
	const M = { x: (e.p1.x + e.p2.x) / 2, y: (e.p1.y + e.p2.y) / 2 }
	const nx = M.x + (M.x - C.x), ny = M.y + (M.y - C.y)
	const h = hexNear(nx, ny)
	return h === (r + "," + c) ? null : h
}
// 像素 → 最近合法格（无半径限制）
function hexNear(x, y) {
	const q = (y - PX.OY) / PX.RDY
	const r0 = Math.round(q)
	for (let dr = -1; dr <= 1; dr++) {
		const r = r0 + dr
		const cx0 = PX.OX + (r % 2) * (PX.CDX / 2)
		const c0 = Math.round((x - cx0) / PX.CDX)
		for (let dc = -1; dc <= 1; dc++) {
			const c = c0 + dc
			if (isValidHex(r, c)) {
				const p = hexCenter(r, c)
				if (Math.hypot(p.x - x, p.y - y) < PX.CDX * 0.6) return r + "," + c
			}
		}
	}
	return null
}

function hasLineOfSight(fromHex, toHex, att) {
	const dist = hexDistance(fromHex, toHex)
	if (dist < 1) return false
	lastLosIgnored = []   // 本次视线查询重置"被忽略遮挡"记录
	const [r1, c1] = fromHex.split(",").map(Number)
	const [r2, c2] = toHex.split(",").map(Number)
	const p1 = hexCenter(r1, c1), p2 = hexCenter(r2, c2)
	// 高地特例：两端都在高地 → 中间高地不阻碍视线
	const fromTerr = tileLayersOf[fromHex]
	const toTerr = tileLayersOf[toHex]
	const bothHill = fromTerr && toTerr && /高地/.test(fromTerr.terrainName) && /高地/.test(toTerr.terrainName)
	// 炮兵在高地：可忽视相邻的、不在高地上的己方单位/军官
	const attOnHill = att && att.type === "artillery" && fromTerr && /高地/.test(fromTerr.terrainName)

	// 该格是否为障碍（双方所在格不计）
	const isBlock = (hex) => {
		if (!hex || hex === fromHex || hex === toHex) return false
		const occ = findUnitAt(hex)
		if (occ) {
			// 炮兵高地：相邻己方单位/军官（且不在高地）不阻碍 — 记录为该炮"依赖忽略"的遮挡
			if (attOnHill && hexDistance(fromHex, hex) === 1 && occ.side === att.side && !(tileLayersOf[hex] && /高地/.test(tileLayersOf[hex].terrainName))) {
				if (!lastLosIgnored.includes(occ.id)) lastLosIgnored.push(occ.id)
				return false
			}
			return true
		}
		const terr = tileLayersOf[hex]
		if (!terr || !terr.terrainName) return false
		if (/高地/.test(terr.terrainName)) return !bothHill
		return /森林|城镇|教堂|城堡|塔|果园|葡萄园|风车|农场|农庄/.test(terr.terrainName)   // 有墙农场/有墙农庄继承城镇阻挡视线（地形效果表）
	}

	// 视线方向（单位向量）
	const dx = p2.x - p1.x, dy = p2.y - p1.y
	const L = Math.hypot(dx, dy) || 1
	const vx = dx / L, vy = dy / L

	// 采样点分类（屏幕坐标 y 向下：六边形内部 = 各边带符号距离的负侧）
	//   - 严格在格内（minAbs > ε）→ 该格障碍即阻挡（视线确实穿过其内部）
	//   - 格内贴边(≤ε)且与格边平行 → 沿格边共线：两侧都障碍才阻挡（仅记录，采样后统一判定）
	//   - 格内贴边但不平行 → 视线从该格内部贴边穿过 → 该格障碍即阻挡
	//   - 格外贴边(≤ε)且平行 → 沿格边共线（记录）
	//   - 格外贴边但不平行 → 视线在格边附近穿过：该格内部由相邻采样点判定，本点跳过
	//     （顶点处 3 格均"贴边"，不平行则全部跳过，避免顶点误判）
	// 服务端 PX 有 ~0.02px 提取舍入，EDGE_EPS 容差吸收
	const N = Math.max(80, dist * 16)
	const edgeRuns = {}      // "hexA|hexB" -> { a, b, n }
	let curKey = null
	for (let i = 1; i < N; i++) {
		const t = i / N
		const x = p1.x + dx * t
		const y = p1.y + dy * t
		const r0 = Math.round((y - PX.OY) / PX.RDY)
		let onEdge = null
		for (let dr = -1; dr <= 1 && !onEdge; dr++) {
			const r = r0 + dr
			const cx0 = PX.OX + (r % 2) * (PX.CDX / 2)
			const c0 = Math.round((x - cx0) / PX.CDX)
			for (let dc = -1; dc <= 1; dc++) {
				const c = c0 + dc
				if (!isValidHex(r, c)) continue
				const hex = r + "," + c
				if (hex === fromHex || hex === toHex) continue
				const C = hexCenter(r, c)
				if (Math.hypot(C.x - x, C.y - y) > PX.CDX * 0.62) continue
				const edges = hexEdges(r, c)
				let inside = true, minAbs = Infinity, minIdx = -1
				for (let k = 0; k < 6; k++) {
					const sd = signedDistToLine({ x, y }, edges[k])
					if (sd >= EDGE_EPS) inside = false
					const a = Math.abs(sd)
					if (a < minAbs) { minAbs = a; minIdx = k }
				}
				if (inside && minAbs > EDGE_EPS) {
					// 严格在格内：视线穿过该格内部
					if (isBlock(hex)) return false
				} else if (minAbs <= EDGE_EPS) {
					// 贴边：与格边平行 → 沿边共线（记录）；不平行 → 格内贴边穿过则阻挡，格外则跳过
					const e = edges[minIdx]
					const cosAng = (vx * e.dir.x + vy * e.dir.y) / e.len
					if (Math.abs(cosAng) >= Math.cos(EDGE_ANGLE)) {
						const other = neighborAcross(r, c, minIdx)
						if (onEdge === null) {
							const key = other && other < hex ? other + "|" + hex : hex + "|" + other
							onEdge = { a: hex, b: other, key }
						}
					} else if (inside) {
						if (isBlock(hex)) return false
					}
				}
			}
		}
		if (onEdge) {
			const key = onEdge.key
			if (key !== curKey) { edgeRuns[key] = edgeRuns[key] || { a: onEdge.a, b: onEdge.b, n: 0 }; curKey = key }
			edgeRuns[key].n++
		} else {
			curKey = null
		}
	}
	// 格边共线段：两侧都障碍才阻挡（贴地图边缘的格边外侧无格，只算一侧）
	for (const k in edgeRuns) {
		const r = edgeRuns[k]
		if (r.n >= 3 && isBlock(r.a) && isBlock(r.b)) return false
	}
	return true
}

function pixelToHex(x, y) {
	const q = ((y - PX.OY) / PX.RDY)
	const r0 = Math.round(q)
	// 粗略行
	for (let dr = -1; dr <= 1; dr++) {
		const r = r0 + dr
		const cx0 = PX.OX + 0 * PX.CDX + (r % 2) * (PX.CDX / 2)
		const c0 = Math.round((x - cx0) / PX.CDX)
		for (let dc = -1; dc <= 1; dc++) {
			const c = c0 + dc
			if (isValidHex(r, c)) {
				const p = hexCenter(r, c)
				const dist = Math.hypot(p.x - x, p.y - y)
				if (dist < PX.CDX * 0.6) return r + "," + c
			}
		}
	}
	return null
}

function hexDistance(a, b) {
	const [r1, c1] = a.split(",").map(Number)
	const [r2, c2] = b.split(",").map(Number)
	// 轴向坐标
	const q1 = c1 - Math.floor(r1 / 2), s1 = r1
	const q2 = c2 - Math.floor(r2 / 2), s2 = r2
	const r = s1 - s2
	const q = q1 - q2
	return (Math.abs(q) + Math.abs(q + r) + Math.abs(r)) / 2
}

// 相邻？
function adjacent(a, b) {
	return hexDistance(a, b) === 1
}

// ============================================================
// 火力计算
// ============================================================
// 炮兵火力表：距离 1..5 -> 骰数（按兵力 2-3）
const ARTY_DICE = [4, 3, 2, 1, 1]
const ARTY_DICE_1 = [3, 2, 1, 1, 0]
const HORSE_ARTY_DICE = [3, 2, 1, 1]
const HORSE_ARTY_DICE_1 = [2, 1, 1, 0]
const HORSE_ARTY_MOVE = [2, 1, 0, 0]   // 骑炮移动射击火力

// 计算某单位攻击目标时的骰子数
let lastDiceNote = ""   // 最近一次 attackDice 的骰数构成说明（resolveCombat 记录进日志）
let lastLosIgnored = [] // 最近一次 hasLineOfSight 为达成视线而"忽略遮挡"的己方单位 id 列表
                         //（炮兵高地特例：被忽略的己方单位不能与炮兵联合战斗）
function attackDice(att, def, dist, isMelee, moved) {
	let dice = 0
	const note = []
	if (att.officer) { lastDiceNote = ""; return 0 }
	if (isMelee) {
		if (att.type === "artillery") {
			// 炮兵近战（距离1）
			const t = att.specials.includes("light") ? HORSE_ARTY_DICE : ARTY_DICE
			dice = att.blocks >= 2 ? t[0] : ARTY_DICE_1[0]
			note.push("炮兵近战" + dice)
			if (att.meleeBonus) { dice += att.meleeBonus; note.push("近卫+1") }
		} else {
			dice = att.blocks
			if (att.specials.includes("militia")) dice = att.blocks // 民兵近战仍掷，但军刀不中
			note.push((att.type === "cavalry" ? "骑兵" : "步兵") + "兵力" + dice)
			if (att.meleeBonus) { dice += att.meleeBonus; note.push("加成+" + att.meleeBonus) }   // 国家近战加成（线列+1/老卫队+2/重骑兵+1等）
			if (att.movedMeleePenalty && moved) { dice -= 1; note.push("移动后-1") }   // 西班牙/普鲁士线列：移动后近战-1
		}
	} else {
		// 射击
		if (att.type === "artillery") {
			const light = att.specials.includes("light")
			if (att.rocket) {
				// 火箭炮（面板 第 81 行）：射程 5、火力固定 2（不随距离/兵力衰减）
				dice = 2
				note.push("火箭炮火力2")
			} else if (light) {
				// 骑炮：站定 3/2/1/1（1兵力 2/1/1/0）；移动射击 2/1/0/0（1兵力不能移动射击）
				if (moved) { dice = att.blocks >= 2 ? HORSE_ARTY_MOVE[dist - 1] : 0; note.push("骑炮移动射击" + dice) }
				else { dice = att.blocks >= 2 ? HORSE_ARTY_DICE[dist - 1] : HORSE_ARTY_DICE_1[dist - 1]; note.push("骑炮(距" + dist + ")" + dice) }
			} else {
				// 炮兵 1NB：移动后不能战斗
				if (moved) { dice = 0; note.push("炮兵移动不可战") }
				else { dice = att.blocks >= 2 ? ARTY_DICE[dist - 1] : ARTY_DICE_1[dist - 1]; note.push("炮兵(距" + dist + ")" + dice) }
			}
		} else {
			dice = att.blocks
			note.push("步兵兵力" + dice)
			// 移动火力：默认向下取整（÷2↓/÷4↓）；法/英/俄步兵为 X÷2↑ → 向上取整（面板各节"移动火力"列）
			if (moved) { dice = att.upRound ? Math.ceil(dice / att.fireDiv) : Math.floor(dice / att.fireDiv); note.push("移动射击÷" + att.fireDiv + (att.upRound ? "↑" : "")) }
			if (att.specials.includes("light") && !moved) { dice += 1; note.push("轻步站定+1") }
			if (!moved && att.fireBonus) { dice += att.fireBonus; note.push("站定火力+" + att.fireBonus) }   // 国家站定火力加成（英国线列+1等）
		}
	}
	// 指挥卡修正
	if (game.meleeBonus && isMelee) {
		const b = game.meleeBonus(att)
		if (b) {
			// 城镇/塔/风车/教堂/有墙农庄：骑兵冲锋不加骰（地形表"特殊"列）
			const dt = def && tileLayersOf[def.hex] ? (tileLayersOf[def.hex].terrainName || "") : ""
			if (game.cavalryCharge && att.type === "cavalry" && /城镇|塔|风车|教堂|农庄|城堡/.test(dt)) note.push("城镇骑冲不加骰")
			else { dice += b; note.push("指挥卡近战+" + b) }
		}
	}
	if (game.standFire && !isMelee && !moved) { dice += 1; note.push("就地射击+1") }
	if (game.bombardBonus && att.type === "artillery" && !moved) {
		const b = att.specials.includes("guard") ? 3 : 2
		dice += b
		note.push("轰炸+" + b)
	}
	// 方阵限制：方阵步兵自身骰子最大 1；骑兵攻击方阵步兵时骰子也最大 1
	if (att.square) { dice = Math.min(dice, 1); note.push("方阵限1") }
	if (def && def.square && att.type === "cavalry") { dice = Math.min(dice, 1); note.push("对方阵限1") }
	// 地形战斗修正（目标格/攻击方格）；火箭炮不受地形战减益（面板 第 81 行）
	if (def && !att.rocket) {
		const pen = terrainCombatPenalty(att, def, isMelee)
		if (pen < 0) { dice += pen; note.push("地形" + pen) }
	}
	lastDiceNote = note.join("，")
	return Math.max(0, dice)
}

// 命中的骰面（近战含军刀；民兵/来复枪/哥萨克等近战军刀不命中）
function hitFaces(def, isMelee, att) {
	const faces = []
	if (def.type === "infantry") faces.push("infantry")
	else if (def.type === "cavalry") faces.push("cavalry")
	else if (def.type === "artillery") faces.push("artillery")
	if (isMelee && att && !att.specials.includes("militia") && !att.noSabre) faces.push("sabre")
	return faces
}

// ============================================================
// 撤退
// ============================================================
// 是否"单独的己方军官"格（该格仅一名己方军官、无单位）——撤退停止点（规则④ / 主动撤退停军官格）
function isSingleOfficerHex(hex, side) {
	if (!hex) return false
	const list = unitsAt(hex)
	return list.length === 1 && list[0].officer && list[0].side === side
}

// 步兵不能结成方阵的特殊地形（地形效果表：战壕、冰湖、湿地、沙地）
function squareForbidden(hex) {
	const t = tileLayersOf[hex]
	return !!(t && t.terrainName && /战壕|冰湖|湿地|沙地/.test(t.terrainName))
}

// 单位撤退1格：向己方底线方向
function retreatDirection(unit) {
	// 底线方向：row 增大 = 法军底线（row9）；row 减小 = 联军底线（row1）
	// 用 hex 到己方底线的距离判断
	const [r] = unit.hex.split(",").map(Number)
	return unit.side === FRENCH ? 1 : -1  // row +1 或 -1
}

// 撤退路径：优先向底线方向，回溯寻找能走的最长路径（≤steps；可向两侧绕行）
// 返回 { ok, path }：ok=是否走满 steps；path[0]=原格，末位=最终格
// 注意：模拟过程中会临时修改 u.hex，返回前恢复原格
function retreatPath(u, steps) {
	const [origR, origC] = u.hex.split(",").map(Number)
	const rd = retreatDirection(u)
	let best = [u.hex]
	function walk(hex, depth, path) {
		if (depth > best.length - 1) best = path.slice()
		if (depth === steps) return true
		// 撤退到"单独的己方军官格"即视为完整终点（规则④ / 主动撤退停军官格），不再继续
		if (depth > 0 && isSingleOfficerHex(hex, u.side)) return true
		const [r] = hex.split(",").map(Number)
		u.hex = hex   // 供 retreatCandidates 从当前格计算
		const cands = retreatCandidates(u, 1)
		const preferred = cands.filter(h => {
			const [nr] = h.split(",").map(Number)
			return (nr - r) * rd > 0
		})
		const list = preferred.length ? preferred : cands
		for (const nxt of list) {
			path.push(nxt)
			if (walk(nxt, depth + 1, path)) return true
			path.pop()
		}
		return false
	}
	const ok = walk(u.hex, 0, [u.hex])
	u.hex = origR + "," + origC
	return { ok, path: best }
}

function retreatCandidates(unit, steps) {
	const candidates = []
	const [r, c] = unit.hex.split(",").map(Number)
	// 优先向底线方向（row 变化）
	const rd = retreatDirection(unit)
	const list = []
	if (unit.officer) {
		// 军官可经过己方单位
		for (const [nr, nc] of hexNeighbors(r, c)) list.push(nr + "," + nc)
	} else {
		for (const [nr, nc] of hexNeighbors(r, c)) {
			if ((nr - r) * rd > 0) list.push(nr + "," + nc)
		}
	}
	for (const h of list) {
		const occ = findUnitAt(h)
		if (occ) {
			if (occ.side !== unit.side) continue
			if (unit.officer) {
				// 军官可退入己方单位格（规则55：军官可穿过/停在己方单位上）
				if (occ.officer) continue
				candidates.push(h)
				continue
			}
			// 非军官单位：可停在"单独的己方军官"格（规则④ / 主动撤退停军官格），其余己方格子不可进
			// 已有附属军官的单位不可停（军官跟随会造成 1 格 2 军官 + 单位堆叠）
			if (occ.officer && !unit.attachedOfficer && isSingleOfficerHex(h, unit.side)) candidates.push(h)
			continue
		}
		if (!terrainPassable(h)) continue
		candidates.push(h)
	}
	return candidates
}

// 单位撤退（旗帜数）→ 实际撤退格数（士气修正）；noIgnore=强制不可忽视旗帜（骑兵对方阵步兵近战）
function retreatSteps(u, flags, noIgnore) {
	// 普鲁士线列（面板 第 152 行）：第 1 旗撤 1 格，第 2 旗起每旗撤 2 格 → 1 + (旗帜数-1)×2
	// 其余单位：旗帜数 × 撤退值（民兵/哥萨克 3、线列/西班牙 2 等）
	let steps = u.prLine
		? (flags <= 0 ? 0 : 1 + (flags - 1) * 2)
		: flags * (u.retreatVal || 1)
	// 忽视旗帜：国家能力（掷弹兵/精锐/线列）+ 军官附属 +1、相邻2友军 +1、地形
	let ignore = 0
	if (!noIgnore) {
		ignore += u.ignoreFlags || 0   // 国家忽视旗帜（掷弹兵1/老卫队2/近卫2/俄国线列1等）
		if (u.attachedOfficer) ignore += 1
		// 相邻己方单位 >= 2
		const [r, c] = u.hex.split(",").map(Number)
		const nbrFriend = hexNeighbors(r, c).filter(h => {
			const o = findUnitAt(h)
			return o && o.side === u.side && !o.garrison   // 驻军不能为友军撤退提供士气支持
		}).length
		if (nbrFriend >= 2) ignore += 1
		const terr = tileLayersOf[u.hex]
		if (terr && terr.terrainName) {
			if (/城堡/.test(terr.terrainName)) ignore += 2   // 城堡忽视2旗（表 第 24 行）
			else if (/教堂|有墙农庄|有墙果园/.test(terr.terrainName)) ignore += 1   // 教堂/有墙农庄/有墙果园 +1
			// 城镇/塔/风车 同族（表 第 22 行「撤退/旗帜」列：+忽视1旗）→ 塔、风车此前漏判，已补
			else if (/城镇|塔|风车/.test(terr.terrainName)) ignore += 1
			// 战壕（表 第 11 行：「步/炮忽视1旗」）→ **仅步兵/炮兵**，骑兵不享受。
			// 高地不在此列：表 第 15 行高地的「撤退/旗帜」列为空（无忽视旗帜）。
			else if (/战壕/.test(terr.terrainName) && (u.type === "infantry" || u.type === "artillery")) ignore += 1
		}
	}
	steps = Math.max(0, steps - ignore)
	// 普鲁士铁十字：单位受到无法以其他方式忽略的旗帜时，消耗 1 个标记忽略 1 旗（标记用后移除）
	if (steps > 0 && u.nation === "pr" && game.ironCross > 0) {
		game.ironCross--
		steps = Math.max(0, steps - 1)
		log("　" + u.name + " 使用铁十字标记忽略 1 个旗帜（剩余 " + game.ironCross + "）")
	}
	return steps
}

// ============================================================
// 军官阵亡检定
// ============================================================
function officerDeathCheck(attachedUnit) {
	if (!attachedUnit.attachedOfficer) return null
	const off = find_unit(attachedUnit.attachedOfficer)
	if (!off) return null
	// 掷2骰，2军刀阵亡；若单位被消灭（最后一击）掷1骰
	const n = attachedUnit.blocks <= 0 ? 1 : 2
	const dice = rollDice(n)
	if (dice.every(d => d === "sabre")) {
		off.hex = null
		off.attachedOfficer = null
		attachedUnit.attachedOfficer = null   // 单位不再引用阵亡军官（防止移动/推进时"复活"）
		log("⚠ " + off.name + " 阵亡！")
		game.flags[attachedUnit.side === FRENCH ? COALITION : FRENCH]++
		checkVictory()
		return off
	}
	// 单位被消灭且军官未阵亡：军官撤退 1-3 格（到底线则撤出地图）
	if (attachedUnit.blocks <= 0 && off.hex) {
		officerRetreat(off)
	}
	return null
}

// 军官单独撤退1-3格；正常撤退受阻时可"逃脱"（穿过敌方单位，需军刀检定）
function officerRetreat(off) {
	game.rolledSinceSnapshot = true   // 军官撤退步数含随机：撤销需对方同意
	const steps = 1 + Math.floor(rng() * 3)
	// 简化：向底线方向最多 steps 格
	let hex = off.hex
	let escapeCount = 0
	for (let i = 0; i < steps; i++) {
		let cands = retreatCandidates(off, 1)
		if (!cands.length) {
			// 正常候选为空 → 逃脱：可以经过敌方单位撤退（规则109-111）
			cands = escapeCandidates(off)
			if (!cands.length) break
			escapeCount++
			if (escapeCount >= 3) {
				// 连续3次撤向敌方单位 → 军官必灭（规则111）
				off.hex = null
				log("☠ " + off.name + " 连续3次逃脱失败，被消灭！")
				game.flags[off.side === FRENCH ? COALITION : FRENCH]++
				checkVictory()
				return
			}
			const d = rollDice(1)
			if (d[0] === "sabre") {
				// 敌方单位对军官近战，军刀命中 → 军官灭（规则110）
				off.hex = null
				log("☠ " + off.name + " 逃脱检定掷出军刀，被消灭！")
				game.flags[off.side === FRENCH ? COALITION : FRENCH]++
				checkVictory()
				return
			}
			log("　" + off.name + " 逃脱成功（掷出" + d[0] + "），穿过敌方单位")
		}
		const [r, c] = hex.split(",").map(Number)
		const rd = retreatDirection(off)
		const preferred = cands.filter(h => {
			const [nr] = h.split(",").map(Number)
			return (nr - r) * rd > 0
		})
		hex = (preferred.length ? preferred : cands)[0]
	}
	// 到底线则撤出地图
	const [r] = hex.split(",").map(Number)
	if ((off.side === FRENCH && r === 9) || (off.side === COALITION && r === 1)) {
		off.hex = null
		log(off.name + " 撤出地图")
	} else {
		off.hex = hex
	}
}

// 军官逃脱候选：允许含敌方单位/军官的格（优先向底线方向）
function escapeCandidates(off) {
	const list = []
	const [r, c] = off.hex.split(",").map(Number)
	const rd = retreatDirection(off)
	for (const [nr, nc] of hexNeighbors(r, c)) {
		const nh = nr + "," + nc
		if (!terrainPassable(nh)) continue
		if ((nr - r) * rd > 0) list.push(nh)
	}
	if (!list.length) {
		for (const [nr, nc] of hexNeighbors(r, c)) {
			const nh = nr + "," + nc
			if (!terrainPassable(nh)) list.push(nh)
		}
	}
	return list
}

// ============================================================
// 战斗结算
// ============================================================
// 消灭单位的胜利旗帜。哥萨克骑兵被消灭**不产生胜利点**（面板 doc 第 138 行：哥萨克 撤退3/近战无军刀/忽视森林近战减益/不产生胜利点）。
// 注意：军官阵亡仍正常计旗（军官不是哥萨克）。
function awardKillFlag(side, victim) {
	if (victim && victim.garrison) {
		log("　驻军被消灭：不产生胜利旗帜")
		return
	}
	if (victim && victim.cossack) {
		log("　" + victim.name + "（哥萨克）被消灭：不产生胜利旗帜")
		return
	}
	game.flags[side]++
}
// tag：战斗段标签（发起近战/反击/方阵先手/骑兵反击/联合攻击/火力群/奖励战斗…），记录先手后手
function resolveCombat(att, def, isMelee, moved, bonusDice, ignoreFlags, noSabre, tag) {
	const dist = hexDistance(att.hex, def.hex)
	const defHexAtStrike = def.hex   // 被命中时的目标原格（撤退/消灭后 def.hex 会变化；用于被攻击地块高亮）
	// 记录本次战斗段（供客户端渲染骰子；combatChain 记录一次攻击的所有段：攻击/反击/推进/突破/奖励）
	game.lastCombat = {
		attacker: att.name,
		defender: def.name,
		isMelee: !!isMelee,
		tag: tag || "",
		defHex: defHexAtStrike,   // 该战斗段的落点格（双方高亮显示"被攻击/被反击"的地块）
		side: att.side,
		turn: game.turn,
		diceN: 0, dice: null, hits: 0, flags: 0,
		result: ""
	}
	game.combatChain = game.combatChain || []
	game.combatChain.push(game.lastCombat)

	// 目标为单独军官：射击双军刀 / 近战单军刀 阵亡，否则被迫撤退1-3格（旗帜无效）
	if (def.officer) {
		const diceN = bonusDice || attackDice(att, def, dist, isMelee, moved)
		const dice = rollDice(diceN)
		game.lastCombat.diceN = diceN
		game.lastCombat.dice = dice
		const sabres = dice.filter(d => d === "sabre").length
		const need = isMelee ? 1 : 2
		game.lastCombat.hitFaces = dice.filter(d => d === "sabre")
		log(`⚔ ${tag ? "【" + tag + "】" : ""}${att.name} 对 ${def.name}（军官，${isMelee ? "近战" : "射击"} ${diceN}骰${lastDiceNote ? "：" + lastDiceNote : ""}）: ${dice.map(d => "步骑炮旗刃".charAt(["infantry","cavalry","artillery","flag","sabre"].indexOf(d))).join("")}`)
		if (sabres >= need) {
			def.hex = null
			awardKillFlag(att.side, def)
			game.lastCombat.result = "军官阵亡（" + sabres + "军刀）"
			log(`☠ ${def.name} 阵亡！`)
			checkVictory()
			return { defeated: true, officer: true }
		}
		// 未掷出军刀 = 没有造成伤害：军官不受任何影响（不撤退）
		if (sabres === 0) {
			game.lastCombat.result = "无效果"
			return { defeated: false, officer: true }
		}
		// 掷出军刀但未达阵亡线：可选撤退1-3格（旗帜无效）或自愿撤出地图
		// （规则：军官可自愿撤出地图，避免日后被对手消灭产生胜利旗帜；军官不再回到游戏中）
		game.pendingOfficerRetreat = def.id
		game.lastCombat.result = "军官撤退（" + sabres + "军刀，可选撤退 1-3 格 或 自愿撤出地图）"
		return { defeated: false, officer: true, retreated: true }
	}

	const diceN = bonusDice || attackDice(att, def, dist, isMelee, moved)
	let dice = rollDice(diceN)
	let lanceExtra = []
	// 枪骑兵近战先手：第1次掷骰的旗帜数 → 额外掷骰（规则 四.2 枪骑兵；对胸甲骑兵无效）
	if (att.specials && att.specials.includes("lancer") && isMelee && !/胸甲/.test(def.name)) {
		const flagCount = dice.filter(d => d === "flag").length
		if (flagCount > 0) {
			lanceExtra = rollDice(flagCount)
			log("　" + att.name + "（枪骑兵）掷出 " + flagCount + " 个旗帜 → 额外掷 " + flagCount + " 骰")
			dice = dice.concat(lanceExtra)
		}
	}
	game.lastCombat.diceN = dice.length
	game.lastCombat.dice = dice
	const faces = noSabre ? hitFaces(def, isMelee, att).filter(f => f !== "sabre") : hitFaces(def, isMelee, att)   // 主动撤退结算：军刀无效
	let hits = dice.filter(d => faces.includes(d)).length
	// 民兵枪骑兵：额外骰（旗帜加骰）的军刀不命中
	if (att.militiaLancer && lanceExtra.length) {
		hits = Math.max(0, hits - lanceExtra.filter(d => d === "sabre").length)
	}
	// 火箭炮：每 2 次命中实际造成 1 次命中
	if (att.rocket && !isMelee && hits > 0) {
		hits = Math.floor(hits / 2)
		game.lastCombat.result = "火箭炮命中减半"
	}
	// 火箭炮：射击掷出 2 军刀 → 自身受 1 命中
	if (att.rocket && !isMelee) {
		const sabres = dice.filter(d => d === "sabre").length
		if (sabres >= 2) {
			att.blocks -= 1
			log("　" + att.name + "（火箭炮）掷出 2 军刀，自伤 1 点兵力（剩 " + Math.max(0, att.blocks) + "）")
			if (att.blocks <= 0) { att.hex = null; log("☠ " + att.name + " 火箭炮自毁！") }
		}
	}
	// 胸甲骑兵：忽视 1 次步兵射击命中
	if (def.ignoreInfShot && !isMelee && att.type === "infantry") hits = Math.max(0, hits - 1)
	const flags = dice.filter(d => d === "flag").length
	game.lastCombat.hits = hits
	game.lastCombat.flags = flags
	game.lastCombat.hitFaces = dice.filter(d => faces.includes(d))

	log(`⚔ ${tag ? "【" + tag + "】" : ""}${att.name} 对 ${def.name}（${isMelee ? "近战" : "射击"} ${diceN}骰${lastDiceNote ? "：" + lastDiceNote : ""}）: ${dice.map(d => "步骑炮旗刃".charAt(["infantry","cavalry","artillery","flag","sabre"].indexOf(d))).join("")}`)

	// 命中
	if (hits > 0) {
		def.blocks -= hits
		game.lastCombat.result = hits + " 点命中"
		log(`　${def.name} 损失 ${hits} 点兵力（剩 ${Math.max(0, def.blocks)}）`)
		const dead = officerDeathCheck(def)
		if (def.blocks <= 0) {
			game.lastCombat.result = "被消灭！"
			log(`☠ ${def.name} 被消灭！`)
			awardKillFlag(att.side, def)
			def.hex = null
			checkVictory()
			return { defeated: true }
		}
	}

	// 驻军：不可忽视旗帜，被迫撤退即被消灭（且不产生胜利旗帜）
	if (def.garrison && flags > 0) {
		def.blocks = 0
		game.lastCombat.result = "驻军被消灭（不产生旗帜）"
		log(`☠ ${def.name}（驻军）被迫撤退 → 被消灭（不产生胜利旗帜）`)
		def.hex = null
		return { defeated: true }
	}

	// 旗帜 → 撤退（主动撤退结算时旗帜无效）
	if (flags > 0 && !ignoreFlags) {
		// 方阵步兵不可撤退：旗帜要求转为损失
		if (def.square) {
			const loss = flags
			def.blocks -= loss
			officerDeathCheck(def)
			game.lastCombat.result = "方阵无法撤退，损失 " + loss + " 点兵力"
			log(`　${def.name}（方阵）无法撤退，损失 ${loss} 点兵力（剩 ${Math.max(0, def.blocks)}）`)
			if (def.blocks <= 0) {
				game.lastCombat.result = "被消灭！"
				log(`☠ ${def.name} 被消灭！`)
				awardKillFlag(att.side, def)
				def.hex = null
				checkVictory()
				return { defeated: true }
			}
			game.combatChain[game.combatChain.length - 1].flags = flags
		} else {
		const steps = retreatSteps(def, flags, (def.type === "cavalry" && att.square && isMelee) || (att.rocket && !isMelee))   // 骑兵不可忽视方阵近战旗帜；火箭炮被射目标不可忽视
		if (steps > 0) {
			const rp = retreatPath(def, steps)
			const retreated = rp.path.length - 1
			const hex = rp.path[rp.path.length - 1]
			def.hex = hex
			if (!rp.ok) {
			// 撤退受阻：退 retreated 格，每少退 1 格损失 1 点兵力
			const loss = steps - retreated
			def.blocks -= loss
			officerDeathCheck(def)
			game.lastCombat.result = "撤退受阻，撤退 " + retreated + " 格并损失 " + loss + " 点兵力"
			log(`　${def.name} 撤退受阻，退 ${retreated} 格，损失 ${loss} 点兵力（剩 ${Math.max(0, def.blocks)}）`)
				if (def.blocks <= 0) {
					game.lastCombat.result = "撤退受阻，被消灭！"
					log(`☠ ${def.name} 被消灭！`)
					awardKillFlag(att.side, def)
					def.hex = null
					checkVictory()
					return { defeated: true }
				}
			} else {
				game.lastCombat.result = "撤退 " + retreated + " 格"
				log(`　${def.name} 撤退 ${retreated} 格 → ${hex}`)
			}
			// 军官随单位撤退（规则：附属军官必须随单位撤退，否则做阵亡检定）
			if (def.attachedOfficer && def.hex) {
				const off = find_unit(def.attachedOfficer)
				if (off && off.hex) {
					const [nr, nc] = def.hex.split(",").map(Number)
					off.hex = def.hex; off.row = nr; off.col = nc
					log("　" + off.name + " 随单位撤退到 " + def.hex)
				}
			}
		}
		}
	}
	if (!game.lastCombat.result) game.lastCombat.result = "无效果"
	return { defeated: false, flags }
}
function meleeResolve(att, def) {
	const defHex0 = def.hex   // 目标原格（resolveCombat 消灭后置 null，推进需要原格）
	const res = resolveCombat(att, def, true, att.reallyMoved, undefined, undefined, undefined, "发起近战")
	// 获胜可选推进：目标被消灭 或 被逼退离开原格（炮兵与方阵中的步兵不可推进）。
	// 以"是否仍占原格"判定胜负：旗帜被抵消（原地不动）不算击退，不触发推进
	const vacated = res.defeated || (def.hex !== defHex0)
	if (vacated && att.type !== "artillery" && !att.square && defHex0) {
		game.pendingAdvance = att.id + "_" + defHex0
	} else if (!res.defeated && !res.retreated && def.hex && def.blocks > 0 && def.hex === defHex0 && att.hex && att.blocks > 0) {
		// 目标存活且仍占原格（含旗帜被抵消原地不动/撤退受阻原地不动）：必须反击
		log(def.name + " 反击！")
		resolveCombat(def, att, true, false, undefined, undefined, undefined, "反击")
	}
}

// 方阵近战结算：方阵步兵先手（≤1骰），骑兵存活则反击（对步兵方阵≤1骰）
// 进攻方骑兵若把方阵步兵消灭可推进；方阵步兵（防守方）先手获胜也不推进
function squareMeleeResolve(att, def) {
	const defHex0 = def.hex   // 方阵步兵原格（骑兵获胜推进用）
	// 方阵步兵先手攻击骑兵
	if (def.hex && def.blocks > 0) resolveCombat(def, att, true, false, undefined, undefined, undefined, "方阵先手")
	// 骑兵反击（若双方都存活）
	if (att.hex && att.blocks > 0 && def.hex && def.blocks > 0) {
		log(att.name + " 反击方阵！")
		const res = resolveCombat(att, def, true, false, undefined, undefined, undefined, "骑兵反击")
		// 进攻方骑兵消灭方阵步兵后可推进；防守方（方阵步兵/骑兵先手获胜）绝不推进
		if (res && res.defeated && !att.officer && defHex0) {
			game.pendingAdvance = att.id + "_" + defHex0
		}
	}
}

// 方阵 + 炮兵联合攻击：方阵步兵先手；若骑兵被击退/消灭，炮兵骰浪费（规则151）。
// 骑兵存活则与炮兵合掷（骑兵对方阵最多 1 骰，炮兵不受此限）；方阵不再反击。
function squareCombinedResolve(att, def, cannons) {
	const defHex0 = def.hex
	// 方阵先手（≤1 骰）
	if (def.hex && def.blocks > 0) resolveCombat(def, att, true, false, undefined, undefined, undefined, "方阵先手")
	if (!att || !att.hex || att.blocks <= 0) {
		log("　方阵先手击退骑兵：联合炮兵的骰子作废（规则151）")
		return
	}
	// 联合攻击：骑兵骰（对 方阵经修正后最多 1）+ 各炮兵骰
	const noteParts = []
	let total = attackDice(att, def, hexDistance(att.hex, def.hex), true, att.reallyMoved)
	noteParts.push(att.name + "：" + lastDiceNote)
	for (const c of cannons) {
		if (!c || !c.hex || c.attacked) continue
		c.attacked = true
		const cd = hexDistance(c.hex, def.hex)
		total += attackDice(c, def, cd, cd === 1, false)
		noteParts.push(c.name + "：" + lastDiceNote)
	}
	lastDiceNote = noteParts.join("，")
	log("联合攻击（对方阵）：" + [att, ...cannons].map(x => x.name).join("+") + " 对 " + def.name + "（共 " + total + " 骰）")
	const res = resolveCombat(att, def, true, att.reallyMoved, total, undefined, undefined, "联合近战（对方阵）")
	// 骑兵消灭方阵步兵后可推进；方阵步兵先手获胜不推进
	if (res && res.defeated && !att.officer && defHex0) game.pendingAdvance = att.id + "_" + defHex0
}

// 骑兵突破目标格：相邻格（不能有敌军；己方军官格可进）
function breakthroughHexes(att) {
	const [r, c] = att.hex.split(",").map(Number)
	const out = []
	for (const [nr, nc] of hexNeighbors(r, c)) {
		const hex = nr + "," + nc
		const occ = findUnitAt(hex)
		// 带附属军官的骑兵不可进己方军官格（避免 1 格 2 军官堆叠）
		if (occ && (occ.side !== att.side || !occ.officer || att.attachedOfficer)) continue
		out.push(hex)
	}
	return out
}

// 检查胜利
function checkVictory() {
	for (const side of [FRENCH, COALITION]) {
		if (game.flags[side] >= game.victoryTarget) {
			game.state = "game_over"
			game.victory = (side === FRENCH ? "法军" : "联军") + " 获胜！（夺得 " + game.flags[side] + " 面旗帜）"
			// 框架约定：active=None 标记对局结束，服务器据此记录结果/ELO/通知
			game.active = "None"
			game.result = side
			game.undo = []   // 对局结束清撤销栈
			log("🏆 " + game.victory)
		}
	}
}

// 状态机
// 注意：prompt() 既在 view() 时（view 已设置）调用，也可能在 action 内推进时调用（view 为 null），
// 因此所有 prompt 开头统一做 view 空保护；动作生成只发生在 view() 流程中。
function safeView() { return view !== null && view !== undefined }

const states = {}

function gen_action(action, argument) {
	// 无参动作 → 按钮约定 1（与 RTT 框架一致；客户端 action_button 与 Fuzzer 均按 1/true 识别）
	if (argument === undefined) { view.actions[action] = 1; return }
	if (!view.actions[action]) view.actions[action] = []
	view.actions[action].push(argument)
}

// ---------- play_card：回合开始，打一张指挥卡 ----------
states.play_card = {
	inactive: "打出一张指挥卡",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
		view.prompt = (game.active === FRENCH ? "法军" : "联军") + " 回合（第" + game.turn + "回合）：打出一张指挥卡"
		const hand = game.hand[game.active]
		for (const card of hand) {
			gen_action("play_card", card)
		}
	},
	play_card(cardName, player) {
		if (player !== game.active) return
		const hand = game.hand[game.active]
		const idx = hand.indexOf(cardName)
		if (idx < 0) return
		hand.splice(idx, 1)
		game.discard.push(cardName)
		game.playedCard = cardName
		game.cardDef = CARD_DEFS[cardName] || {}
		// 西班牙游击队打断：法军打牌时，西班牙（联军）有标记可打断
		if (game.guerrillaActive && game.guerrillaTokens > 0 && player === FRENCH) {
			game.pendingGuerrillaCard = cardName
			game.state = "guerrilla"
			states.guerrilla.prompt()
			return
		}
		this.applyPlayedCard()
	},
	// 卡效果生效（正常打牌 或 游击队掷出军刀/联军拒绝后继续）
	applyPlayedCard() {
		const cardName = game.playedCard
		const hand = game.hand[game.active]
		const prevCardBefore = game.prevCard   // 反击需要"打本张卡之前"的上一张记录
		game.prevCard = cardName   // 记录本张牌，供对手"反击！"使用（含重整/鼓起勇气；反击自身记"反击！"）
		// 反击！：先解析为对手上一张卡（继承其全部效果，含修正/骰子类卡）
		if (CARD_DEFS[cardName] && CARD_DEFS[cardName].counter) {
			const prev = prevCardBefore
			if (prev && CARD_DEFS[prev] && prev !== "反击！") {
				game.cardDef = CARD_DEFS[prev]
				game.playedCard = prev
				log("反击！执行「" + prev + "」")
			} else {
				game.cardDef = CARD_DEFS[cardName]
				log("反击！无效（对手未打出有效卡）")
				game.activationsLeft = 0
			}
		} else {
			game.cardDef = CARD_DEFS[cardName] || {}
		}
		applyCardMods(game.playedCard)   // 按实际生效的卡（反击=被反击的卡）应用修正
		game.reconCard = !!(game.cardDef && game.cardDef.recon)   // 侦察卡：回合末抽2选1
		game.zoneLimits = null   // 清上一张卡的区激活上限残留（侦察/前进/侧翼/协同）
		game.zoneUsed = null
		game.activatedUnits = []
		game.activatedByCard = {}
		// 每回合开始清空移动状态（避免上回合 currentMoving 残留导致无法点选移动）
		game.currentMoving = null
		game.currentReach = null
		game.currentMaxMove = null
		// 规则55：新回合清除"军官附属后单位不能移动"标记
		for (const u of game.units) u.noMoveWithOfficer = false
		log((game.active === FRENCH ? "法军" : "联军") + " 打出指挥卡「" + game.playedCard + "」")

		// 特殊卡：重整/鼓起勇气（掷手牌数骰子，按单位骰面激活对应类型单位）
		if (game.cardDef.reform || game.cardDef.courage) {
			const n = hand.length + 1
			const dice = rollDice(n)
			const counts = { infantry: 0, cavalry: 0, artillery: 0 }
			for (const d of dice) if (d in counts) counts[d]++
			const unitFaces = counts.infantry + counts.cavalry + counts.artillery
			// 鼓起勇气：旗帜结果可激活任何 1 个单位/军官（重整的旗帜面无效）
			const flagFaces = game.cardDef.courage ? dice.filter(d => d === "flag").length : 0
			game.isReform = !!game.cardDef.reform
			game.reformDice = dice
			// 每 1 个单位骰面可激活/恢复 1 个单位；无单位面时至少 1 个
			game.activationsLeft = Math.max(1, unitFaces + flagFaces)
			game.candidates = game.units.filter(u => u.side === game.active && !u.officer && u.hex && !u.garrison)
			log((game.isReform ? "重整" : "鼓起勇气") + "：掷 " + n + " 骰 " +
				dice.map(d => "步骑炮旗刃".charAt(["infantry","cavalry","artillery","flag","sabre"].indexOf(d))).join("") +
				"（步兵面" + counts.infantry + " 骑兵面" + counts.cavalry + " 炮兵面" + counts.artillery + " 旗帜面" + flagFaces + "）")
			game.state = "select_units"
			states.select_units.prompt()
			return
		}

		const cands = cardCandidates(game.cardDef)
		game.candidates = cands
		game.activatedUnits = []
		// 强行军：先选战线；指挥X：先选军官
		if (game.pendingForcedMarch) {
			game.state = "choose_zone"
			states.choose_zone.prompt()
			return
		}
		if (game.pendingOrderOfficer) {
			game.state = "choose_officer"
			states.choose_officer.prompt()
			return
		}
		game.state = "select_units"
		states.select_units.prompt()
	},
}

// ---------- choose_zone：强行军选择战线 ----------
states.choose_zone = {
	inactive: "强行军：选择战线",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
		view.prompt = "强行军：选择要激活的战线（该战线的所有步兵）"
		gen_action("choose_zone", "left")
		gen_action("choose_zone", "center")
		gen_action("choose_zone", "right")
		gen_action("undo")
	},
	choose_zone(zone, player) {
		if (player !== game.active) return
		const mine = game.units.filter(u => u.side === game.active && u.hex)
		const cands = mine.filter(u => u.type === "infantry" && !u.officer && !u.garrison && inPlayerZone(u, zone))
		if (!cands.length) {
			log("该战线没有步兵，请重选")
			states.choose_zone.prompt()
			return
		}
		game.pendingForcedMarch = false
		game.candidates = cands
		game.activatedUnits = []
		game.state = "select_units"
		states.select_units.prompt()
	},
}

// ---------- choose_officer：指挥X选择 1 个军官 ----------
states.choose_officer = {
	inactive: "指挥卡：选择军官",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
		const d = game.cardDef
		const zone = d.order === "any" ? null : d.order
		const offs = game.units.filter(u => u.officer && u.side === game.active && u.hex && !officerLockedInSquare(u) && (zone === null || inPlayerZone(u, zone)))
		if (!offs.length) {
			// 兜底：可选军官消失（异常残留）→ 降级为激活 1 个任意单位，避免只剩撤销的假死
			game.pendingOrderOfficer = false
			game.activationsLeft = 1
			game.candidates = game.units.filter(u => u.side === game.active && u.hex && !u.garrison)
			game.state = "select_units"
			states.select_units.prompt()
			return
		}
		view.prompt = "指挥卡：选择 1 个军官（其连续相邻的最多 3 个单位/军官将可激活）"
		for (const off of offs) gen_action("choose_officer", off.id)
		gen_action("undo")
	},
	choose_officer(id, player) {
		if (player !== game.active) return
		const off = find_unit(id)
		if (!off || !off.officer || !off.hex) return
		// 军官 + 与其连续相邻（经己方单位链）的最多 3 个单位/军官
		const out = new Set([off.id])
		let frontier = [off.hex]
		const visited = new Set([off.hex])
		for (let depth = 0; depth < 3; depth++) {
			const next = []
			for (const h of frontier) {
				const [r, c] = h.split(",").map(Number)
				for (const [nr, nc] of hexNeighbors(r, c)) {
					const nh = nr + "," + nc
					if (visited.has(nh)) continue
					visited.add(nh)
					const occ = findUnitAt(nh)
					if (occ && occ.side === game.active) {
						if (!out.has(occ.id) && out.size < 4) out.add(occ.id)
						next.push(nh)
					}
				}
			}
			frontier = next
		}
		game.pendingOrderOfficer = false
		game.candidates = game.units.filter(u => u.side === game.active && u.hex && !u.garrison && out.has(u.id))
		game.activationsLeft = 4   // 1 军官 + 至多 3 相邻单位
		game.activatedUnits = []
		game.state = "select_units"
		states.select_units.prompt()
	},
}

// ---------- guerrilla：西班牙游击队打断 ----------
states.guerrilla = {
	inactive: "游击队打断",
	prompt() {
		if (!safeView()) return
		view.prompt = "西班牙游击队：是否使用 1 个游击队标记打断法军指挥卡「" + (game.pendingGuerrillaCard || "") + "」？（法军掷 1 骰，非军刀则卡作废）"
		gen_action("use_guerrilla")
		gen_action("decline_guerrilla")
	},
	use_guerrilla(arg, player) {
		if (player !== COALITION) return
		game.guerrillaTokens--
		const card = game.pendingGuerrillaCard
		game.pendingGuerrillaCard = null
		const d = rollDice(1)[0]
		if (d === "sabre") {
			log("游击队掷出军刀！法军指挥卡「" + card + "」正常生效")
			game.state = "play_card"
			states.play_card.applyPlayedCard()
		} else {
			log("游击队掷出" + "步骑炮旗刃".charAt(["infantry","cavalry","artillery","flag","sabre"].indexOf(d)) + "！法军指挥卡「" + card + "」作废，法军抽 1 张并结束回合")
			game.discard.push(card)   // 作废卡进弃牌堆（规则：指挥卡作废，法军抽 1 张）
			ensureDeck(1)
			game.hand[FRENCH].push(game.deck.pop())
			// 立即结束法军回合（已抽牌，不再走 end_turn 抽牌）
			for (const u of game.units) {
				u.activated = false; u.moved = false; u.reallyMoved = false
				u.attacked = false; u.canBattle = undefined; u.fired = false
			}
			// 作废卡未走 applyPlayedCard：清理卡效果残留（强行军/指挥X 待选状态、本回合无有效前卡）
			game.pendingForcedMarch = false
			game.pendingOrderOfficer = null
			game.prevCard = null
			if (game.squareCards && game.squareCards.length) {
				const keep = []
				for (const s of game.squareCards) {
					if (game.units.some(x => x.side === s.side && x.square && x.hex)) keep.push(s)
					else game.hand[s.side].push(s.card)
				}
				game.squareCards = keep
			}
			game.active = COALITION
			game.undo = []   // 换玩家清撤销栈（框架约定：对手回合不可撤销）
			game.state = "play_card"
			states.play_card.prompt()
		}
	},
	decline_guerrilla(arg, player) {
		if (player !== COALITION) return
		game.pendingGuerrillaCard = null
		game.state = "play_card"
		states.play_card.applyPlayedCard()
	},
}

// ---------- undo_confirm：战斗阶段撤销需对方同意 ----------
states.undo_confirm = {
	inactive: "撤销确认",
	prompt() {
		if (!safeView()) return
		view.prompt = "对方请求撤销战斗操作：是否同意？（同意将回退上一步战斗结算）"
		gen_action("accept_undo")
		gen_action("decline_undo")
	},
	accept_undo(arg, player) {
		game.pendingUndo = false
		// 栈：accept 动作的快照 + 战斗动作的快照 → pop 两次恢复战斗前
		if (game.undo && game.undo.length > 0) pop_undo()
		if (game.undo && game.undo.length > 0) pop_undo()
		game.log.push((game.turn ? "T" + game.turn + " " : "") + "↩ 撤销（对方同意）")
		game.currentAttacker = null
		game.currentTargets = null
		const st = states[game.state]
		if (st && st.prompt) st.prompt()
	},
	decline_undo(arg, player) {
		game.pendingUndo = false
		if (game.undo && game.undo.length > 0) pop_undo()   // 丢弃 accept 请求的快照
		game.state = "combat"
		states.combat.prompt()
	},
}

// ---------- select_units：选择激活单位 ----------
states.select_units = {
	inactive: "选择要激活的单位",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
		const cands = game.candidates || []
		const chosen = game.activatedUnits.length
		const left = game.activationsLeft - chosen
		const cd = CARD_DEFS[game.playedCard]
		const cardInfo = "打出「" + game.playedCard + "」" + (cd && cd.desc ? "：" + cd.desc : "")
		// 无可激活单位（如"给他们点颜色瞧瞧"开局无相邻敌军）：明确提示
		const canAct = cands.filter(u => !game.activatedByCard[u.id])
		if (canAct.length === 0) {
			if (game.activatedUnits.length === 0) {
				view.prompt = cardInfo + " — 无可激活单位，点击「完成选择」继续"
				gen_action("done_selecting")
				gen_action("undo")
				return
			}
		}
		if (left <= 0) {
			// 已选满：等玩家点"完成选择"开始移动（期间可点击已激活单位取消重选）
			if (game.activatedUnits.length === 0) {
				game.state = "end_turn"
				states.end_turn.prompt()
				return
			}
			view.prompt = cardInfo + " — 已选满 " + game.activationsLeft + " 个单位，点击「完成选择」开始移动（可点击金色圈算子取消重选）"
			for (const u of game.activatedUnits) gen_action("deactivate", u.id)
			gen_action("done_selecting")
			gen_action("undo")
			return
		}
		view.prompt = cardInfo + " — 选择要激活的单位（还可选 " + left + " 个）"
		for (const u of cands) {
			if (!game.activatedByCard[u.id]) gen_action("activate", u.id)
		}
		// 已激活单位：可点击取消激活（完成前可自由调整）
		for (const u of game.activatedUnits) {
			gen_action("deactivate", u.id)
		}
		// 已激活的方阵步兵：相邻无敌方骑兵时可在激活时解除方阵（占用卡回手）
		for (const u of game.activatedUnits) {
			if (u.square && u.hex) {
				const [r, c] = u.hex.split(",").map(Number)
				const hasEnemyCav = hexNeighbors(r, c).some(h => {
					const o = findUnitAt(h)
					return o && o.side !== u.side && o.type === "cavalry" && !o.officer
				})
				if (!hasEnemyCav) gen_action("desquare", u.id)
			}
		}
		gen_action("done_selecting")
		gen_action("undo")
	},
	desquare(id, player) {
		if (player !== game.active) return
		const u = find_unit(id)
		if (!u || !u.square) return
		u.square = false
		// 实心方阵：归还标记（库存 +1）
		if (u.solidSquare) { game.solidSquares = (game.solidSquares || 0) + 1; u.solidSquare = false }
		// 归还占用指挥卡
		const sc = game.squareCards || []
		const idx = sc.findIndex(s => s.side === u.side)
		if (idx >= 0) {
			game.hand[u.side].push(sc[idx].card)
			sc.splice(idx, 1)
		}
		log(u.name + " 解除方阵（占用指挥卡已归还）")
		states.select_units.prompt()
	},
	deactivate(unitId, player) {
		if (player !== game.active) return
		const u = find_unit(unitId)
		if (!u) return
		const idx = game.activatedUnits.indexOf(u)
		if (idx < 0) return
		game.activatedUnits.splice(idx, 1)
		u.activated = false
		delete game.activatedByCard[u.id]
		// 分区计数回退
		if (game.zoneUsed) {
			const zs = physicalZones(u.row, u.col).map(z => playerPhysZone(u.side, z))
			for (const z of zs) {
				if ((game.zoneUsed[z] || 0) > 0) { game.zoneUsed[z]--; break }
			}
		}
		log("取消激活 " + u.name)
		states.select_units.prompt()
	},
	activate(unitId, player) {
		if (player !== game.active) return
		const u = find_unit(unitId)
		if (!u || game.activatedByCard[u.id]) return
		if (officerLockedInSquare(u)) return   // 防御：方阵附属军官不可单独激活脱离
		if (game.activationsLeft - game.activatedUnits.length <= 0) return
		// 分区上限（侦察/前进/侧翼/协同）：单位所属任一区未满即可激活
		if (game.zoneLimits) {
			game.zoneUsed = game.zoneUsed || {}
			const zs = physicalZones(u.row, u.col).map(z => playerPhysZone(u.side, z))
			const hasRoom = zs.some(z => (game.zoneUsed[z] || 0) < game.zoneLimits[z])
			if (!hasRoom) return
		}
		// 特殊卡约束
		const d = game.cardDef
		if (d.give_em && !hexHasEnemy(u.hex, u.side)) return
		if (d.grand_movement && game.activatedUnits.length === game.activationsLeft - 1) {
			// 大转移：最后1个激活"任何单位"已含
		}
		u.activated = true
		game.activatedByCard[u.id] = true
		game.activatedUnits.push(u)
		// 分区计数（计入所属任一未满的区）
		if (game.zoneLimits) {
			const zs = physicalZones(u.row, u.col).map(z => playerPhysZone(u.side, z))
			const z = zs.find(z2 => (game.zoneUsed[z2] || 0) < game.zoneLimits[z2])
			game.zoneUsed[z] = (game.zoneUsed[z] || 0) + 1
		}
		// 重整卡：激活的单位恢复 1 点兵力
		if (game.isReform && u.blocks < u.maxBlocks) {
			u.blocks++
			log("　" + u.name + " 恢复 1 点兵力（" + u.blocks + "/" + u.maxBlocks + "）")
		}
		// 附属军官自动激活（规则：单位激活时军官一同激活，一起移动不分离——军官不加入 activatedUnits，只能随单位移动）
		if (u.attachedOfficer) {
			const off = find_unit(u.attachedOfficer)
			if (off && !game.activatedByCard[off.id]) {
				game.activatedByCard[off.id] = true
			}
		}
		// 注意：激活军官时**不**连带激活其附属单位（规则：军官可离开单位单独移动）；
		// "领导力"卡的候选已由 cardCandidates 包含军官+附属单位，玩家分别点选即可
		log("激活 " + u.name + " (" + u.hex + ")")
		states.select_units.prompt()
	},
	done_selecting() {
		if (game.activationsLeft - game.activatedUnits.length > 0 && game.activatedUnits.length > 0) {
			// 允许提前结束选择
		}
		if (game.activatedUnits.length === 0) {
			game.state = "end_turn"
			states.end_turn.prompt()
			return
		}
		game.state = "move"
		game.currentIndex = 0
		game.currentMoving = null
		game.currentReach = null
		states.move.prompt()
	},
}

// ---------- move：激活单位移动（点击算子选择，再点击格子移动，逐个进行） ----------
states.move = {
	inactive: "移动激活的单位",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
			// 就地射击：激活单位不能移动，只能跳过移动进入站定射击阶段
			if (game.noMove) {
				game.currentMoving = null
				game.currentReach = null
				game.currentMaxMove = null
				view.prompt = "就地射击：激活单位不能移动，点击「跳过移动」进入射击阶段"
				gen_action("skip_move")
				gen_action("undo")
				return
			}
			// 已选中单位：显示其可达格
		if (game.currentMoving && game.currentMoving.hex && game.currentReach) {
			const u = game.currentMoving
			view.prompt = "移动 " + u.name + "（可移动 " + (game.currentMaxMove || u.movement.maxMove) + " 格）"
			if (canLeaveGarrison(u)) {
				view.prompt += game.garrisonIntent === u.id ? "　[离开时留下驻军：已选择]" : "　[离开时可留下驻军]"
				gen_action("garrison_toggle", u.id)
			}
		for (const hex in game.currentReach) gen_action("move_unit", u.id + "_" + hex)
		gen_action("skip_move")
		gen_action("undo")
		return
	}
		// 选择阶段：点击算子选择要移动的单位
		view.prompt = "点击算子选择要移动的单位（移动后自动回到选择）"
		let any = false
		for (const u of game.activatedUnits) {
			if (!u || u.hex === null || u.moved || u.noMoveWithOfficer || u.square) continue   // 规则55 + 方阵不可移动
			gen_action("select_unit", u.id)
			any = true
		}
		gen_action("skip_move")   // 不移动剩余单位 → 进入战斗
		gen_action("undo")
		if (!any) {
			game.state = "combat"
			game.currentIndex = 0
			states.combat.prompt()
		}
	},
		select_unit(unitId, player) {
			if (player !== game.active) return
			if (game.noMove) return
			const u = find_unit(unitId)
			if (!u || u.hex === null || u.moved) return
		if (!game.activatedUnits.some(x => x.id === unitId)) return   // id 比较（db 恢复后引用分离）
		game.currentMoving = u
		game.garrisonIntent = null   // 重新选中单位：清除上一个单位的"留下驻军"选择
		let maxMove = u.movement.maxMove
		if (game.cavalryCharge && u.specials.includes("heavy")) maxMove = 3   // 骑兵冲锋卡：重骑兵移动力 3
		if (game.playedCard === "刺刀冲锋" && u.type === "infantry") maxMove = 2   // 刺刀冲锋卡：步兵移动力 2
		if (game.playedCard === "大转移") maxMove = 4   // 大转移：至多移动 4 格（不战斗）
		if (game.playedCard === "强行军" && u.type === "infantry") maxMove = 2   // 强行军卡：步兵移动力 2
		// 奥地利线列/民兵：刺刀冲锋、强行军最多移 1（面板 第 87/91 行）
		if (u.nation === "au" && /线列|民兵/.test(u.name) && (game.playedCard === "刺刀冲锋" || game.playedCard === "强行军")) maxMove = 1
			if (game.playedCard === "轰炸！" && u.type === "artillery") maxMove = 3   // 轰炸卡：炮兵可移动 3 格（不战斗）或站定火力+2
			game.currentMaxMove = maxMove
			game.currentReach = reachableHexes(u, maxMove, true)
		if (Object.keys(game.currentReach).length === 0) {
			// 无可达格（被围）：自动跳过，仍可战斗
			u.moved = true
				u.canBattle = true
				game.currentMoving = null
				game.currentReach = null
				game.currentMaxMove = null
				log(u.name + " 无可移动格，自动跳过移动")
			states.move.prompt()
			return
		}
		states.move.prompt()
	},
		garrison_toggle(arg, player) {
		if (player !== game.active) return
		const u = game.currentMoving ? find_unit(game.currentMoving.id) : null   // 客户端按钮不带参数：作用于当前选中单位
		if (!u || !canLeaveGarrison(u)) return
		game.garrisonIntent = game.garrisonIntent === u.id ? null : u.id
		states.move.prompt()
	},
	move_unit(arg, player) {
			if (player !== game.active) return
			if (game.noMove) return
			const [uid, hex] = String(arg).split("_")
		const u = find_unit(uid)
		if (!u || !game.currentMoving || u.id !== game.currentMoving.id) return   // id 比较
		if (!game.currentReach || !(hex in game.currentReach)) return
		// 大转移/就地射击：不可战斗标记
		u.moved = true
		const dist = game.currentReach[hex]
		u.canBattle = canBattleAfterMove(u, dist, hex)   // 轻步兵入森林/果园可战斗（2格NB例外）
		if (game.noBattleAll) u.canBattle = false
		if (game.grandMove && game.playedCard === "大转移") u.canBattle = false
		// 离开建筑物前选择留下驻军：在单位原格放置 1 兵力驻军标记
		if (game.garrisonIntent === u.id && canLeaveGarrison(u)) placeGarrison(u, u.hex)
		game.garrisonIntent = null
		// 进入友军驻军格：移除该驻军标记
		const destGar = findUnitAt(hex)
		if (destGar && destGar.garrison && destGar.side === u.side) {
			destGar.hex = null
			log("　" + u.name + " 进入 " + hex + "，移除驻军标记")
		}
		u.hex = hex
		const [r, c] = hex.split(",").map(Number)
		u.row = r; u.col = c
		// 单位移动时：附属军官必须一起移动（若仍同格；阵亡军官 hex=null 不复活）
		if (!u.officer && u.attachedOfficer) {
			const off = find_unit(u.attachedOfficer)
			if (off && off.hex !== null && off.hex !== hex) {
				off.hex = hex
				off.row = r; off.col = c
				off.moved = true
			}
		}
		rebindAttachment(u)
		u.reallyMoved = true   // 标记"真正移动过"（noMoveBeforeMelee 判定用）
			log(u.name + " 移动到 " + hex)
			game.currentMoving = null
			game.currentReach = null
			game.currentMaxMove = null
			states.move.prompt()
	},
	skip_move() {
		game.garrisonIntent = null   // 不移动则不放置驻军
		const cm = game.currentMoving
		if (cm) {
			// 跳过当前选中单位（不移动，仍可战斗）；用 find_unit 保证修改同步到 units
			const u = find_unit(cm.id)
				if (u) { u.moved = true; u.canBattle = true }
				game.currentMoving = null
				game.currentReach = null
				game.currentMaxMove = null
				states.move.prompt()
			return
		}
		// 选择阶段跳过：剩余单位全部视为不移动 → 进入战斗（用 find_unit 同步 units）
		for (const au of game.activatedUnits) {
			const u = find_unit(au.id)
			if (u && u.hex && !u.moved) { u.moved = true; u.canBattle = true }
		}
			game.currentMoving = null
			game.currentReach = null
			game.currentMaxMove = null
			game.state = "combat"
		game.currentIndex = 0
		states.combat.prompt()
	},
}

// ---------- combat：攻击 ----------
states.combat = {
	inactive: "宣告战斗",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
			flushCombatLog()   // 合并上一次攻击的战斗日志（幂等：置 null 后不重复）
			if (!game.currentAttacker) game.currentAttackMode = null
			// 联合战斗：步兵/骑兵近战时，激活炮兵可联合攻击（骰子合并同掷）；或火力群（相邻炮兵射击合掷）
		if (game.pendingCombine) {
			const at = find_unit(game.pendingCombine.att)
			const df = find_unit(game.pendingCombine.def)
			const n = (game.pendingCombine.cannons || []).length
			const ranged = game.pendingCombine.ranged
			view.prompt = (at ? at.name : "") + " 对 " + (df ? df.name : "") +
				(ranged ? "：" : " 近战：") + n + " 个炮兵可" + (ranged ? "组成火力群" : "联合攻击") + "（骰子合并同掷）"
			gen_action("combined_attack")
			gen_action("continue_melee")   // 不联合，正常结算
			return
		}
		// 防御方步兵被骑兵宣告近战：可选结阵
		if (game.pendingSquare) {
			const def = find_unit(game.pendingSquare)
			const canSquare = (game.hand[def.side] || []).length > 2 && !squareForbidden(def.hex)   // 手牌≤2 或特殊地形（战壕/冰湖/湿地/沙地）不能结阵
			view.prompt = (def ? def.name : "步兵") + " 被骑兵宣告近战：" +
				(canSquare ? "是否结成方阵？（占用 1 张指挥卡，骰子限制为 1）" : "（手牌不足 3 张或位于战壕/冰湖/湿地/沙地，不能结成方阵）")
			if (canSquare) gen_action("square")
			gen_action("continue_melee")   // 不结阵，正常结算
			return
		}
		// 近战获胜后可选择推进
		if (game.pendingCavRetreat) {
			const def = find_unit(game.pendingCavRetreat)
			view.prompt = (def ? def.name : "骑兵") + " 被步兵宣告近战：可选择主动撤退 2 格"
			gen_action("cavalry_retreat")
			gen_action("continue_melee")
			return
		}
		// 军官存活（被射击/近战未阵亡）：撤退 1-3 格 或 自愿撤出地图（不产生胜利旗帜）
		if (game.pendingOfficerRetreat) {
			const off = find_unit(game.pendingOfficerRetreat)
			view.prompt = (off ? off.name : "军官") + " 存活：可「撤退 1-3 格」或「自愿撤出地图」（军官移除，不产生胜利旗帜，不再回到游戏中）"
			gen_action("officer_retreat_normal")
			gen_action("officer_retreat_voluntary")
			return
		}
		if (game.pendingAdvance) {
			view.prompt = "是否推进到被消灭单位所在格？"
			gen_action("advance", game.pendingAdvance)
			gen_action("skip_advance")
			return
		}
		// 骑兵突破：推进后可选再前进 1 格（随后可奖励战斗）
		if (game.pendingBreak) {
			view.prompt = "骑兵突破：选择再前进 1 格（随后可奖励战斗）"
			for (const hex of game.pendingBreak) gen_action("breakthrough", hex)
			gen_action("skip_break")
			return
		}
		// 骑兵奖励战斗：对相邻敌军 1 骰近战
		if (game.pendingBonus) {
			view.prompt = "骑兵奖励战斗：选择相邻敌军目标（1 骰）"
			for (const hex of game.pendingBonus) gen_action("bonus_battle", hex)
			gen_action("skip_bonus")
			return
		}
		// 收集所有可攻击单位（未攻击、有目标）——幂等：view 可重复调用
		// 注意：用 find_unit（units 元素）判断 attacked，避免 db 恢复后 activatedUnits 引用分离导致判断不一致
		const attackables = []
		for (const au of game.activatedUnits) {
			const u = find_unit(au.id)
			if (!canUnitAttack(u)) continue
			const targets = attackTargets(u)
			if (targets.length) attackables.push({ u, targets })
		}
		if (!attackables.length) {
			// 注意：不能在此 log（view 每次调用都会执行 → 日志刷屏）
			view.prompt = "战斗阶段：激活单位无可攻击目标（点击结束战斗）"
			gen_action("end_combat")
			gen_action("undo")
			view.attackRange = { melee: [], fire: [] }   // 客户端契约：combat 视图 attackRange 恒有定义
			return
		}
		// 可攻击算子列表（客户端金色脉冲圈；玩家"挨个选择"要攻击的算子）
		view.attackable = attackables.map(a => a.u.id)
		for (const a of attackables) gen_action("select_attacker", a.u.id)
			// 已选中攻击单位：先选择攻击方式，再显示该方式下的目标；未选则提示先点选算子
			const current = game.currentAttacker
			if (current && current.hex && !current.attacked && attackables.some(a => a.u.id === current.id)) {
				const allTargets = attackables.find(a => a.u.id === current.id).targets
				const modes = []
				if (allTargets.some(t => t.melee)) modes.push("melee")
				if (allTargets.some(t => !t.melee)) modes.push("fire")
				if (!modes.includes(game.currentAttackMode)) game.currentAttackMode = null
				for (const mode of modes) gen_action("select_attack_mode", mode)
				if (!game.currentAttackMode) {
					game.currentTargets = null
					view.prompt = "选择 " + current.name + " 的攻击方式（近战或射击）"
					view.attackRange = { melee: [], fire: [] }
				} else {
					const targets = attackTargets(current, game.currentAttackMode)
					game.currentTargets = targets
					view.prompt = "选择 " + current.name + " 的" + (game.currentAttackMode === "melee" ? "近战" : "射击") + "目标"
					for (const t of targets) gen_action("attack", current.id + "_" + t.hex + "_" + t.melee)
					view.attackRange = attackerRange(current, game.currentAttackMode)
				}
				gen_action("skip_attack")
				gen_action("undo")
			} else {
				view.prompt = "战斗阶段：点击要攻击的算子（金色圈）后选择攻击方式；也可点击「结束战斗」跳过"
				gen_action("end_combat")
				gen_action("undo")
				view.attackRange = { melee: [], fire: [] }
			}
	},
		select_attacker(id, player) {
			if (player !== game.active) return
			const u = find_unit(id)
			if (!canUnitAttack(u)) return
			const targets = attackTargets(u)
			if (!targets.length) return
			game.currentAttacker = u
			game.currentAttackMode = null
			game.currentTargets = null
			states.combat.prompt()
		},
		select_attack_mode(mode, player) {
			if (player !== game.active) return
			if (mode !== "melee" && mode !== "fire") return
			const att = game.currentAttacker
			if (!canUnitAttack(att)) return
			const targets = attackTargets(att, mode)
			if (!targets.length) return
			game.currentAttackMode = mode
			game.currentTargets = targets
			states.combat.prompt()
		},
		attack(arg, player) {
			if (player !== game.active) return
			const parts = String(arg).split("_")
			const uid = parts[0], defHex = parts[1], melee = parts[2] === "true" || parts[2] === "1"
			const att = find_unit(uid)
			const mode = melee ? "melee" : "fire"
			if (!canUnitAttack(att) || !game.currentAttacker || att.id !== game.currentAttacker.id) return   // 已攻击/移动限制/卡牌限制统一复验
			if (game.currentAttackMode !== mode) return   // 必须先显式选择方式，旧视图/伪造参数不可绕过
			const def = findUnitAt(defHex)
			if (!def || def.side === att.side) return
			const target = attackTargets(att, mode).find(t => t.hex === defHex && t.melee === melee)
			if (!target) return   // 防御：禁射、视线、射程与给他们点颜色瞧瞧等限制均不可绕过
			game.combatChain = []   // 新攻击开始：重置战斗链（反击/推进/突破/奖励会追加）
			game.combatSide = game.active   // 记录本次战斗归属方（被攻击落点高亮只需当前行动方的战斗）
			flushCombatLog()        // 合并上一次攻击的战斗日志
			game._combatLog = []    // 开始收集本次攻击日志（一次攻击=日志一节）
			att.attacked = true
		// 近战：先手攻击 + 反击 + 推进
		if (melee) {
			// 联合战斗：其他激活炮兵可对同一目标联合攻击（射击或近战，骰子合并同掷）
			const cannons = []
				for (const au of game.activatedUnits) {
					const c = find_unit(au.id)
					if (!canUnitAttack(c) || c.type !== "artillery" || c.rocket || att.rocket || c.id === att.id) continue   // 火箭炮不能联合进攻（面板 第 81 行）
					const cd = hexDistance(c.hex, defHex)
					// 相邻炮兵以近战加入（无需视线）；远程炮兵以射击加入需满足：在射程内、非禁射、且对该目标有视线。
					// 若远程炮兵的视线是靠"高地忽略相邻友军遮挡"达成的，则不能与被忽略的单位联合战斗（规则限制）
					if (cd >= 1 && cd <= (c.range || 5) && (cd === 1 || !game.noFire)) {
						if (cd === 1 || c.rocket || hasLineOfSight(c.hex, defHex, c)) {
							if (cd === 1 || c.rocket || !(lastLosIgnored && lastLosIgnored.includes(att.id))) cannons.push(c.id)
						}
					}
				}
			// 防御方反应优先于联合攻击：骑兵宣告近战 → 防御方先选择是否结成方阵（规则7②）。
			// 若有炮兵可以联合，先记下列表：防御方拒绝结阵后才进入联合攻击提示；
			// 结成方阵则走"方阵先手→骑兵+炮兵联合攻击"（先手击退时炮兵骰浪费，规则151）。
			if (att.type === "cavalry" && !def.officer && !def.garrison && def.type === "infantry" && !def.square) {
				game.pendingSquare = def.id
				game.pendingSquareAttacker = att.id
				game.pendingSquareCannons = cannons.length ? cannons : null
				game.currentAttacker = att
				game.currentTargets = null
				states.combat.prompt()
				return
			}
			if (cannons.length) {
				game.pendingCombine = { att: att.id, def: def.id, cannons }
				game.currentAttacker = att
				game.currentTargets = null
				states.combat.prompt()
				return
			}
			// 骑兵被步兵宣告近战：若可撤退 2 格（不被单位/不可通过地形/战场边缘阻挡），可宣布主动撤退（军刀/旗帜无效，不反击）
			if (def.type === "cavalry" && !def.officer && att.type === "infantry" && retreatPath(def, 2).ok) {
				game.pendingCavRetreat = def.id
				game.currentAttacker = att
				game.currentTargets = null
				states.combat.prompt()
				return
			}
			meleeResolve(att, def)
		} else {
			// 火力群：相邻炮兵（骑炮除外）向同目标射击可合掷（规则 四.5②）
			const artGroup = []
				for (const au of game.activatedUnits) {
					const c = find_unit(au.id)
					if (!canUnitAttack(c) || game.noFire || c.type !== "artillery" || c.rocket || att.rocket || c.id === att.id) continue   // 火箭炮不能联合进攻
					if (c.specials && c.specials.includes("light")) continue   // 骑炮不参与火力群
					if (adjacent(att.hex, c.hex)) {
						const cd = hexDistance(c.hex, defHex)
						if (cd >= 2 && cd <= c.range && (c.rocket || hasLineOfSight(c.hex, defHex, c))) {
							// 火力群同样遵循限制：靠"忽略友军遮挡"才看见目标的炮兵，不能与所忽略单位联合
							if (c.rocket || !(lastLosIgnored && lastLosIgnored.includes(att.id))) artGroup.push(c.id)
						}
					}
				}
			if (artGroup.length) {
				game.pendingCombine = { att: att.id, def: def.id, cannons: artGroup, ranged: true }
				game.currentAttacker = att
				game.currentTargets = null
				states.combat.prompt()
				return
			}
			resolveCombat(att, def, false, att.reallyMoved, undefined, undefined, undefined, "射击")   // moved=真正移动过（skip 单位不算移动）
  		}
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	// 防御方决策：被步兵宣告近战的骑兵是否主动撤退，只有该骑兵本人（def.side）能触发；行动方代按无效
	cavalry_retreat(arg, player) {
		const def = find_unit(game.pendingCavRetreat)
		if (!def || player !== def.side) return   // 非该骑兵所属方（或 pending 已失效）：幂等拒绝，不改任何状态
		const att = game.currentAttacker
		game.pendingCavRetreat = null
		if (def.hex && att) {
			const startHex = def.hex
			// 主动撤退 2 格（向底线，受阻则损失）
			const rp = retreatPath(def, 2)
			const retreated = rp.path.length - 1
			const hex = rp.path[rp.path.length - 1]
			def.hex = hex
			if (retreated === 0) {
				const loss = 2
				def.blocks -= loss
				log(`　${def.name} 无法主动撤退，损失 ${loss} 点兵力（剩 ${Math.max(0, def.blocks)}）`)
				if (def.blocks <= 0) {
					log(`☠ ${def.name} 被消灭！`)
					awardKillFlag(att.side, def)
					def.hex = null
					checkVictory()
				}
			} else {
				const [nr, nc] = hex.split(",").map(Number)
				def.row = nr; def.col = nc
				log(def.name + " 主动撤退 " + retreated + " 格 → " + hex)
				if (def.attachedOfficer) {
					const off = find_unit(def.attachedOfficer)
					if (off && off.hex !== null && off.hex !== hex) { off.hex = hex; off.row = nr; off.col = nc }
				}
				// 规则：骑兵主动撤退后，步兵可推进到其原格
				if (att.type !== "artillery") {
					game.pendingAdvance = att.id + "_" + startHex
				}
			}
			// 攻击方正常结算近战骰：军刀/旗帜无效，己方不反击
			if (def.hex && def.blocks > 0) resolveCombat(att, def, true, false, null, true, true, "突击结算（骑方已撤退）")
		}
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	continue_melee() {
		// 不联合炮兵：单独结算近战（登录点：pendingCombine 提示下选"继续近战"= 发起方独立攻击）
		if (game.pendingCombine) {
			const pc = game.pendingCombine
			game.pendingCombine = null
			const att = find_unit(pc.att)
			const def = find_unit(pc.def)
			if (att && def) meleeResolve(att, def)
			game.currentAttacker = null
			game.currentTargets = null
			states.combat.prompt()
			return
		}
		// 不结阵：正常结算近战；若之前有炮兵可联合，进入联合攻击提示
		if (game.pendingSquare) {
			const att = find_unit(game.pendingSquareAttacker)
			const def = find_unit(game.pendingSquare)
			const cannons = game.pendingSquareCannons || null
			game.pendingSquare = null
			game.pendingSquareAttacker = null
			game.pendingSquareCannons = null
			if (att && def && cannons && cannons.length) {
				game.pendingCombine = { att: att.id, def: def.id, cannons }
				game.currentAttacker = att
				game.currentTargets = null
				states.combat.prompt()
				return
			}
			if (att && def) meleeResolve(att, def)
			game.currentAttacker = null
			game.currentAttackMode = null
			game.currentTargets = null
			states.combat.prompt()
			return
		}
		const att = game.currentAttacker
		const def = find_unit(game.pendingCavRetreat)
		game.pendingCavRetreat = null
		if (att && def) meleeResolve(att, def)
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	// 军官存活：正常撤退 1-3 格
	// 防御方决策：军官是否撤退、如何撤退只有该军官本人（off.side）能触发；行动方代按无效
	officer_retreat_normal(arg, player) {
		const off = find_unit(game.pendingOfficerRetreat)
		if (!off || player !== off.side) return   // 非该军官所属方（或 pending 已失效）：幂等拒绝，不改任何状态
		game.pendingOfficerRetreat = null
		if (off.hex) officerRetreat(off)
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	// 军官自愿撤出地图：避免日后被对手消灭产生胜利旗帜；军官不再回到游戏中
	// 防御方决策：自愿撤出只有该军官本人（off.side）能触发；行动方代按无效
	officer_retreat_voluntary(arg, player) {
		const off = find_unit(game.pendingOfficerRetreat)
		if (!off || player !== off.side) return   // 非该军官所属方（或 pending 已失效）：幂等拒绝，不改任何状态
		game.pendingOfficerRetreat = null
		if (off.hex) {
			off.hex = null
			log("　" + off.name + " 自愿撤出地图（不产生胜利旗帜）")
		}
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	// 联合战斗：步兵/骑兵近战 + 炮兵合并攻击（骰子相加同掷；反击目标步兵/骑兵）；或火力群（相邻炮兵射击合掷）
	combined_attack() {
		const pc = game.pendingCombine
		game.pendingCombine = null
		const att = find_unit(pc.att)
		const def = find_unit(pc.def)
		if (!att || !def || !att.hex || !def.hex) { game.currentAttacker = null; game.currentTargets = null; states.combat.prompt(); return }
		const defHex0 = def.hex   // 目标原格（结算消灭后置 null，推进需要原格）
		const isRanged = !!pc.ranged   // 火力群（射击）vs 近战联合
		const cannons = (pc.cannons || []).map(id => find_unit(id)).filter(c => c && c.hex && !c.attacked)
		for (const c of cannons) c.attacked = true   // 炮兵已参与攻击
		// 骰数合并（逐段记录构成说明，供日志核查骰数来源）
		let total
		const noteParts = []
		if (isRanged) {
			total = attackDice(att, def, hexDistance(att.hex, def.hex), false, att.moved)
			noteParts.push(att.name + "：" + lastDiceNote)
			for (const c of cannons) {
				total += attackDice(c, def, hexDistance(c.hex, def.hex), false, false)
				noteParts.push(c.name + "：" + lastDiceNote)
			}
			log("火力群：" + [att, ...cannons].map(c => c.name).join("+") + " 对 " + def.name + "（共 " + total + " 骰）")
		} else {
			const dist = hexDistance(att.hex, def.hex)
			total = attackDice(att, def, dist, true, att.reallyMoved)
			noteParts.push(att.name + "：" + lastDiceNote)
			for (const c of cannons) {
				const cd = hexDistance(c.hex, def.hex)
				total += attackDice(c, def, cd, cd === 1, false)
				noteParts.push(c.name + "：" + lastDiceNote)
			}
			log("联合攻击：" + att.name + (cannons.length ? " + " + cannons.map(c => c.name).join("+") : "") + " 对 " + def.name + "（共 " + total + " 骰）")
		}
		// 骰子行补全：各参与者的骰数构成（此前为空，联合战斗无法核查骰数来源）
		lastDiceNote = noteParts.join("，")
		const res = resolveCombat(att, def, !isRanged, att.reallyMoved, total, undefined, undefined, isRanged ? "火力群射击" : "联合近战")
		// 近战结算：目标被消灭或被迫撤退离开原格 → 攻击方可选推进（炮兵/方阵步兵除外，火力群射击不推进）
		// 反击只看"是否让出原格"：旗帜被抵消原地不动 → 仍反击
		const vacated = !isRanged && (res.defeated || (def.hex !== defHex0))
		if (vacated && att.type !== "artillery" && !att.square && defHex0) {
			game.pendingAdvance = att.id + "_" + defHex0
		} else if (!isRanged && !res.defeated && !res.retreated && def.hex && def.blocks > 0 && def.hex === defHex0 && att.hex && att.blocks > 0) {
			// 目标存活且仍占原格：敌方反击（目标为步兵/骑兵；火力群射击无反击）
			log(def.name + " 反击（目标 " + att.name + "）！")
			resolveCombat(def, att, true, false, undefined, undefined, undefined, "反击")
		}
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	// 结成方阵（防御方步兵被骑兵宣告近战时可选；占用 1 张指挥卡）
	// 防御方决策：是否结阵只有被宣告近战的防御方步兵本人（def.side）能触发；行动方代按一律无效
	square(arg, player) {
		const def = find_unit(game.pendingSquare)
		if (!def || player !== def.side) return   // 非该步兵所属方（或 pending 已失效）：幂等拒绝，不改任何状态
		const att = find_unit(game.pendingSquareAttacker)
		const squareCannons = (game.pendingSquareCannons || []).map(id => find_unit(id)).filter(c => c && c.hex && !c.attacked)   // 宣告时已确定可联合的炮兵
		game.pendingSquare = null
		game.pendingSquareAttacker = null
		game.pendingSquareCannons = null
		if (!def.hex || !att) { game.currentAttacker = null; game.currentTargets = null; states.combat.prompt(); return }
		if (squareForbidden(def.hex)) { game.currentAttacker = null; game.currentTargets = null; states.combat.prompt(); return }   // 防御：战壕/冰湖/湿地/沙地不可结阵
		// 奥地利线列步兵：实心方阵特规（不随机抽卡占用；库存 = 开局指挥卡上限，用后归还）
		// 先回收已被消灭的实心方阵步兵占用的标记
		for (const u of game.units) if (u.solidSquare && !u.hex) { game.solidSquares = (game.solidSquares || 0) + 1; u.solidSquare = false }
		const austrianSolid = def.nation === "au" && /线列/.test(def.name) && (game.solidSquares || 0) > 0
		if (austrianSolid) {
			game.solidSquares--
			def.solidSquare = true
		} else {
			// 随机抽防御方 1 张指挥卡 → 占用（手牌上限-1，解除时归还）
			game.squareCards = game.squareCards || []
			const hand = game.hand[def.side] || []
			if (hand.length) {
				game.rolledSinceSnapshot = true   // 随机抽取指挥卡：撤销需对方同意
				const idx = Math.floor(rng() * hand.length)
				game.squareCards.push({ side: def.side, card: hand.splice(idx, 1)[0] })
			}
		}
		def.square = true
		log((def.side === FRENCH ? "法军" : "联军") + " " + def.name + (austrianSolid ? " 结成实心方阵（不占用指挥卡，剩余 " + game.solidSquares + "）" : " 结成方阵（占用 1 张指挥卡）"))
		// 方阵先手：方阵步兵先攻（≤1骰）；若骑兵与炮兵联合攻击，骑兵存活后按联合攻击结算（规则 151/152）
		if (squareCannons.length) squareCombinedResolve(att, def, squareCannons)
		else squareMeleeResolve(att, def)
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	advance(arg, player) {
		if (player !== game.active) return
		const [uid, hex] = String(arg).split("_")
		const att = find_unit(uid)
		if (!att) return
		if (!hex || hex === "null" || !hex.includes(",")) return   // 防御：目标格无效（如被消灭单位 hex=null 的旧参数）
		att.hex = hex
		const [r, c] = hex.split(",").map(Number)
		att.row = r; att.col = c
		const off = att.attachedOfficer ? find_unit(att.attachedOfficer) : null
		if (off && off.hex !== null && off.hex !== hex) { off.hex = hex; off.row = r; off.col = c }
		log(att.name + " 推进到 " + hex)
		game.pendingAdvance = null
		game.currentAttacker = null
		// 奖励战斗后的推进（额外的）：只推进 1 格，不触发突破、不再奖励战斗
		const bonusAdvance = !!game.bonusAdvance
		game.bonusAdvance = false
		// 奖励战斗（1 骰近战）：骑兵推进后（无论是否突破）；"给他们点颜色瞧瞧"的步兵推进后
		// 注意：即使可选突破，奖励战斗候选也在这里一并计算（跳过突破仍保留奖励战斗）
		if (!bonusAdvance) {
			game.pendingBonus = null   // 先清空，避免残留过期目标
			game.pendingBonusUnit = null
			const canBonus = (att.type === "cavalry" && !att.officer) ||
				(game.playedCard === "给他们点颜色瞧瞧" && att.type === "infantry")
			if (canBonus) {
				const bonus = []
				for (const u of game.units) {
					if (u.side === att.side || u.hex === null) continue
					if (adjacent(att.hex, u.hex)) bonus.push(u.hex)
				}
				if (bonus.length > 0) {
					game.pendingBonus = bonus
					game.pendingBonusUnit = att.id
				}
			}
		}
		// 骑兵突破：推进后可选再前进 1 格（随后奖励战斗）——奖励战斗后的推进例外
		if (!bonusAdvance && att.type === "cavalry" && !att.officer) {
			const bt = breakthroughHexes(att)
			if (bt.length > 0) {
				game.pendingBreak = bt
				game.pendingBreakUnit = att.id
			}
		}
		states.combat.prompt()
	},
	breakthrough(hex, player) {
		if (player !== game.active) return
		const att = find_unit(game.pendingBreakUnit)
		if (!att) return
		if (!game.pendingBreak || !game.pendingBreak.includes(hex)) return
		att.hex = hex
		const [r, c] = hex.split(",").map(Number)
		att.row = r; att.col = c
		const off = att.attachedOfficer ? find_unit(att.attachedOfficer) : null
		if (off && off.hex !== null && off.hex !== hex) { off.hex = hex; off.row = r; off.col = c }
		log(att.name + " 突破到 " + hex)
		game.pendingBreak = null
		game.pendingBreakUnit = null
		// 突破后：相邻敌军 → 奖励战斗（1 骰）；无相邻敌军则清空旧目标（防止用突破前位置的过期目标）
		const bonus = []
		for (const u of game.units) {
			if (u.side === att.side || u.hex === null) continue
			if (adjacent(att.hex, u.hex)) bonus.push(u.hex)
		}
		if (bonus.length > 0) {
			game.pendingBonus = bonus
			game.pendingBonusUnit = att.id
		} else {
			game.pendingBonus = null
			game.pendingBonusUnit = null
		}
		states.combat.prompt()
	},
	bonus_battle(hex, player) {
		if (player !== game.active) return
		const att = find_unit(game.pendingBonusUnit)
		if (!att) return
		if (!game.pendingBonus || !game.pendingBonus.includes(hex)) return
		const def = findUnitAt(hex)
		if (!def || def.side === att.side || !adjacent(att.hex, def.hex)) { states.combat.prompt(); return }   // 目标必须相邻（防御过期/跨格目标）
		const defHex0 = def.hex   // 奖励战斗目标原格（获胜推进用）
		game.pendingBonus = null
		game.pendingBonusUnit = null
		game.currentAttacker = null
		// 奖励战斗：1 骰近战，无反击；获胜后骑兵可推进 1 格（没有第2格突破、没有再次奖励战斗）
		lastDiceNote = "奖励战斗固定1骰"
		const res = resolveCombat(att, def, true, false, 1, undefined, undefined, "奖励战斗")
		if (res && (res.defeated || (res.flags && def.hex !== defHex0)) && defHex0 && att.type === "cavalry" && !att.officer) {
			game.pendingAdvance = att.id + "_" + defHex0
			game.bonusAdvance = true   // 奖励战斗获胜后的推进：不突破、不再次奖励
		}
		states.combat.prompt()
	},
	skip_break() {
		game.pendingBreak = null
		game.pendingBreakUnit = null
		game.currentAttacker = null
		states.combat.prompt()
	},
	skip_bonus() {
		game.pendingBonus = null
		game.pendingBonusUnit = null
		game.currentAttacker = null
		states.combat.prompt()
	},
	skip_advance() {
		game.pendingAdvance = null
		game.currentAttacker = null
		states.combat.prompt()
	},
	skip_attack() {
		game.currentAttacker = null
		game.currentTargets = null
		states.combat.prompt()
	},
	// 无目标时结束战斗 → 抽牌
	end_combat() {
		game.currentAttacker = null
		game.currentTargets = null
		game.state = "end_turn"
		states.end_turn.prompt()
	},
}

// 单位是否能进入攻击资格判定（目标合法性由 attackTargets 处理）
function canUnitAttack(att) {
	if (!att || att.hex === null || att.attacked || att.officer) return false
	if (!att.canBattle && att.moved) return false
	if (game.noBattleAll) return false
	return true
}

// 单位的攻击目标（军官也可作为目标：单独军官被射击双军刀/近战单军刀阵亡）
// mode: null=枚举全部合法方式，"melee"/"fire"=仅枚举选定方式
function attackTargets(att, mode = null) {
	const out = []
	if (!canUnitAttack(att)) return out
	const noMeleeAfterMove = game.noMoveBeforeMelee && att.reallyMoved
	const include = (u, melee) => {
		const targetMode = melee ? "melee" : "fire"
		if (!mode || mode === targetMode) out.push({ unit: u, hex: u.hex, melee })
	}
	for (const u of game.units) {
		if (u.side === att.side || u.hex === null) continue
		const dist = hexDistance(att.hex, u.hex)
		if (att.type === "cavalry") {
			// 骑兵只能近战
			if (dist === 1 && !noMeleeAfterMove) include(u, true)
			continue
		}
		// 步兵/炮兵面对相邻敌军时可明确选择近战或射击；射击需要目标不相邻（dist≥2，规则：相邻只能近战）且仍有 LOS（火箭炮例外）
		if (dist === 1 && !noMeleeAfterMove) include(u, true)
		if (!game.noFire && dist >= 2 && dist <= att.range && (att.type === "artillery" ? (att.rocket || hasLineOfSight(att.hex, u.hex, att)) : hasLineOfSight(att.hex, u.hex, att))) {
			include(u, false)
		}
	}
	return out
}

// 单位的攻击范围（供客户端渲染范围显示）：仅显示当前选定方式下合法的范围
function attackerRange(att, mode) {
	const melee = [], fire = []
	if (!canUnitAttack(att) || !mode) return { melee, fire }
	const noMeleeAfterMove = game.noMoveBeforeMelee && att.reallyMoved
	for (let r = 0; r < 11; r++) {
		for (let c = 0; c < 13; c++) {
			if (!isValidHex(r, c)) continue
			const h = r + "," + c
			const dist = hexDistance(att.hex, h)
			if (mode === "melee" && dist === 1 && !noMeleeAfterMove) {
				melee.push(h)
			} else if (mode === "fire" && !game.noFire && att.type !== "cavalry" && dist >= 2 && dist <= att.range && (att.rocket || hasLineOfSight(att.hex, h, att))) {
				fire.push(h)
			}
		}
	}
	return { melee, fire }
}

// 左中右翼分区数据（供客户端分区显示）："r,c" → "left|center|right"（重叠格 "left_center"/"center_right"）
let MAP_ZONES = {}
function buildMapZones() {
	const z = {}
	for (let r = 0; r < 11; r++) {
		for (let c = 0; c < 13; c++) {
			if (!isValidHex(r, c)) continue
			z[r + "," + c] = physicalZones(r, c).join("_")
		}
	}
	return z
}
// 联军视角：180° 翻转 + 区翻转（双方左右相反）；保持 left_center / center_right 标准顺序
// 翻转公式：棋盘 13 列（奇数行 col0-12、偶数行 col1-12），几何对称轴在 x=6.5 列，
// 正确映射为 c' = 13 - c - (r%2)（旧公式 12 - c - (r%2) 使每行最右列 col12 翻到非法格，右翼缺失）
function flipZones(zones) {
	const out = {}
	for (const hex in zones) {
		const [r, c] = hex.split(",").map(Number)
		const nr = 10 - r, nc = 13 - c - (r % 2)
		let z = zones[hex]
		if (z === "left") z = "right"
		else if (z === "right") z = "left"
		else if (z === "left_center") z = "center_right"
		else if (z === "center_right") z = "left_center"
		out[nr + "," + nc] = z
	}
	return out
}

// 保证牌堆有 n 张（不足则把弃牌洗回）
function ensureDeck(n) {
	while (game.deck.length < n && game.discard.length > 0) {
		game.deck = game.discard.splice(0)
		for (let i = game.deck.length - 1; i > 0; i--) {
			const j = Math.floor(rng() * (i + 1))
			;[game.deck[i], game.deck[j]] = [game.deck[j], game.deck[i]]
		}
	}
}

// ---------- end_turn：抽牌，换边 ----------
states.end_turn = {
	inactive: "回合结束",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
		flushCombatLog()   // 保险：战斗日志合并
		view.prompt = "结束回合，抽取一张指挥卡"
		gen_action("end_phase")
		gen_action("undo")
	},
	end_phase() {
		// 重置单位状态
		for (const u of game.units) {
			u.activated = false
			u.moved = false
			u.reallyMoved = false
			u.attacked = false
			u.canBattle = undefined
			u.fired = false
		}
		// 清空回合内的选择/候选/移动/攻击等临时状态：否则对手回合的地图高亮层会残留
		// 上一方"已激活(金框)/可激活候选(蓝框)"等单位，看起来像他的回合还没结束
		game.activatedUnits = []
		game.activatedByCard = {}
		game.candidates = []
		game.zoneLimits = null
		game.zoneUsed = null
		game.currentMoving = null
		game.currentReach = null
		game.currentMaxMove = null
		game.currentAttacker = null
		game.currentTargets = null
		game.currentAttackMode = null
		game.pendingAdvance = null
		game.pendingBreak = null
		game.pendingBreakUnit = null
		game.pendingBonus = null
		game.pendingBonusUnit = null
		game.pendingSquare = null
		game.pendingSquareAttacker = null
		game.pendingSquareCannons = null
		game.pendingCavRetreat = null
		game.pendingOfficerRetreat = null
		game.pendingCombine = null
		game.garrisonIntent = null
		const hand = game.hand[game.active]
		// 侦察卡：抽2张，玩家选1留（另一张弃置）
		if (game.reconCard) {
			// 西班牙游击队特规：侦察卡改为抽 1 张 + 获得 1 个游击队标记
			if (game.guerrillaActive && game.active === COALITION) {
				ensureDeck(1)
				game.hand[game.active].push(game.deck.pop())
				game.guerrillaTokens++
				game.reconCard = false   // 侦察已结算：防止残留到下一回合误触发抽2选1
				log("西班牙侦察卡：抽 1 张 + 获得 1 个游击队标记（现有 " + game.guerrillaTokens + "）")
			} else {
				ensureDeck(2)
				game.drawChoice = [game.deck.pop(), game.deck.pop()]
				game.state = "draw_choose"
				states.draw_choose.prompt()
				return
			}
		}
		// 方阵占用卡：被消灭/已解除方阵的占用卡归还（规则7②）
		if (game.squareCards && game.squareCards.length) {
			const keep = []
			for (const s of game.squareCards) {
				if (game.units.some(x => x.side === s.side && x.square && x.hex)) keep.push(s)
				else game.hand[s.side].push(s.card)   // 归还
			}
			game.squareCards = keep
		}
		// 正常抽1张（上限：handLimit - 本方方阵占用卡）
		ensureDeck(1)
		const limit = game.handLimit - (game.squareCards || []).filter(s => s.side === game.active).length
		if (hand.length < limit && game.deck.length > 0) {
			hand.push(game.deck.pop())
		}
		log("回合结束，抽取指挥卡（手牌 " + hand.length + "）")
		// 切换玩家
		game.active = game.active === FRENCH ? COALITION : FRENCH
		game.undo = []   // 换玩家清撤销栈（框架约定：对手回合不可撤销）
		if (game.active === FRENCH) game.turn++
		logTurnHeader()   // 新的一方回合开始：回合/行动分隔标题
		game.state = "play_card"
		states.play_card.prompt()
	},
}

// ---------- draw_choose：侦察卡抽2选1 ----------
states.draw_choose = {
	inactive: "选择保留的指挥卡",
	prompt() {
		if (!safeView()) return
		if (game.state === "game_over") { view.prompt = game.victory; return }
		view.prompt = "侦察：抽 2 张，选择保留 1 张（另一张弃置）"
		for (const card of game.drawChoice || []) {
			gen_action("choose_draw", card)
		}
	},
	choose_draw(card, player) {
		if (player !== game.active) return
		if (!game.drawChoice || !game.drawChoice.includes(card)) return
		const keep = card
		const discard = game.drawChoice.find(c => c !== keep)
		game.hand[game.active].push(keep)
		game.discard.push(discard)
		log("抽牌（侦察）：保留「" + keep + "」，弃置「" + discard + "」")
		game.drawChoice = null
		game.reconCard = false
		// 切换玩家
		game.active = game.active === FRENCH ? COALITION : FRENCH
		game.undo = []   // 换玩家清撤销栈（框架约定：对手回合不可撤销）
		if (game.active === FRENCH) game.turn++
		logTurnHeader()   // 侦察抽牌后换边：新的一方回合标题
		game.state = "play_card"
		states.play_card.prompt()
	},
}

// ============================================================
// action / view
// ============================================================
exports.action = function (state, player, action, arg) {
	game = state
	if (game.state === "game_over") return game
	// 联军玩家发送的动作参数是视角坐标 → 反翻转为服务端原始坐标（法军本就是原始坐标）
	if (player !== FRENCH) arg = unflipActionArg(action, arg)
	// 撤销：战斗阶段需对方同意；其他阶段直接恢复上一快照
	if (action === "undo") {
		if (game.undo && game.undo.length > 0) {
			// 战斗阶段：仅当本段动作掷过骰（结果已公开、影响对方决策）才需对方同意；
			// 纯选择类（选攻击者/选方式/移动等未掷骰）直接撤销
			if (game.state === "combat" && game.rolledSinceSnapshot) {
				game.pendingUndo = true
				game.state = "undo_confirm"
				states.undo_confirm.prompt()
				return game
			}
			pop_undo()
			game.log.push((game.turn ? "T" + game.turn + " " : "") + "↩ 撤销")
		}
		return game
	}
	// 每个有副作用的动作执行前快照，支持撤销
	push_undo()
	let S = states[game.state]
	if (S && action in S) {
		S[action](arg, player)
	} else {
		throw new Error("Invalid action: " + action + " in " + game.state)
	}
	return game
}

// 180° 翻转（联军视角）
function flipTiles(tiles) {
	return tiles.map(t => {
		const row = 10 - t.row
		const col = 13 - t.col - (t.row % 2)   // hex 网格 180° 旋转（对称轴 x=6.5 列）
		const rivers = (t.rivers || []).map(rv => ({ ...rv, rot: ((rv.rot || 0) + 180) % 360 }))
		return { ...t, row, col, hex: row + "," + col, rivers }
	})
}
function flipUnit(u) {
	const [r, c] = String(u.hex).split(",").map(Number)
	if (!r) return u
	const row = 10 - r
	const col = 13 - c - (r % 2)
	return { ...u, row, col, hex: row + "," + col, flipped: true }
}
// 动作参数翻转：把参数里的 hex 部分（uid_hex 或 uid_hex_flag）翻转为联军视角坐标
function flipArg(a) {
	const parts = String(a).split("_")
	if (parts[1] && parts[1].includes(",")) {
		const [r, c] = parts[1].split(",").map(Number)
		parts[1] = (10 - r) + "," + (13 - c - (r % 2))
	}
	return parts.join("_")
}
function flipHexArg(a) {
	const [r, c] = String(a).split(",").map(Number)
	return (10 - r) + "," + (13 - c - (r % 2))
}
// 联军玩家的动作参数反翻转（视角坐标 → 服务端原始坐标）
function unflipActionArg(action, arg) {
	if (typeof arg !== "string") return arg
	if (["move_unit", "attack", "advance"].includes(action) && /^\w+_\d+,\d+/.test(arg)) return flipArg(arg)
	if (["retreat_to", "ex_kill", "breakthrough", "bonus_battle"].includes(action) && /^\d+,\d+$/.test(arg)) return flipHexArg(arg)
	return arg
}

exports.view = function (state, player) {
	game = state
	// 分区表是纯棋盘几何（不随剧本/对局状态变化），但不随对局状态持久化；
	// 服务端重启后按需重建，避免分区幕布消失（依赖 setup 曾运行过的模块级缓存不可靠）
	if (!MAP_ZONES || !Object.keys(MAP_ZONES).length) MAP_ZONES = buildMapZones()
	// 地形索引同理，而且**后果更严重**：tileLayersOf 原先只在 setup() 里填充，
	// 服务器重启后已存在的对局拿到的是空表，而每个地形判定都写成
	//     const t = tileLayersOf[hex]; if (!t) return true
	// 的静默兜底 → 湖泊、崎岖高地全部变成"可通行"，规则被悄悄改掉且不报任何错。
	if (!Object.keys(tileLayersOf).length) rebuild_tile_layers()
	const flipped = player !== FRENCH
	view = {
		log: game.log,
		prompt: null,
		active: game.active,
		turn: game.turn,
		phase: game.state,
		flipped: player !== FRENCH,
		scenario: game.scenario,
		scenarioName: game.scenarioName,
		flipped: flipped,
		flags: game.flags,
		victoryTarget: game.victoryTarget,
		deckCount: game.deck.length,
		// 只给当前玩家自己的手牌（对手仅显示数量，防作弊）
		hand: (() => {
			const h = { oppCount: game.hand[player === FRENCH ? COALITION : FRENCH].length }
			h[player] = game.hand[player]
			return h
		})(),
		// 当前玩家手牌（及侦察待选卡）的图片 URL；另含全部指挥卡
		// （日志中对手打出的卡名 hover 预览也需要卡图，不泄露隐藏信息——卡名本就在日志中）
		cardImg: (() => {
			const out = {}
			// 只收录**确实有图**的卡：cardImgUrl 找不到文件会返回 null，
			// 若把 null 一并下发，客户端 `img.src = null` 会被浏览器拼成字符串 "null" 并发出 404 请求。
			// 客户端已按"无图则显示卡名"兜底，服务端不下发 null 条目。
			const add = n => {
				if (!n || out[n] !== undefined) return
				const u = cardImgUrl(n)
				if (u) out[n] = u
			}
			;(game.hand[player] || []).forEach(add)
			if (game.drawChoice) game.drawChoice.forEach(add)
			for (const n in DECK_SPEC) add(n)
			return out
		})(),
		units: (flipped ? game.units.filter(u => u.hex).map(flipUnit) : game.units.filter(u => u.hex)).map(normalizeUnitImages),
		tiles: flipped ? flipTiles(game.mapTiles) : game.mapTiles,
		zones: flipped ? flipZones(MAP_ZONES) : MAP_ZONES,   // 左中右翼分区（联军视角已翻转）
		currentAttacker: game.currentAttacker ? game.currentAttacker.id : null,   // 当前选中攻击单位
		attackMode: game.currentAttackMode || null,                              // 当前选定方式：melee | fire
		lastCombat: game.lastCombat || null,
		combatChain: game.combatChain || [],   // 一次攻击的所有战斗段（攻击/反击/推进/突破/奖励）
		squareTrack: (() => {   // 方阵记录轨（每方占用的指挥卡张数）
			const t = { [FRENCH]: 0, [COALITION]: 0 }
			for (const s of game.squareCards || []) t[s.side] = (t[s.side] || 0) + 1
			return t
		})(),
		info: [],
		actions: {},
	}
	// 双方可见的地图高亮：基于游戏状态（非 actions），对手/旁观者也能看到当前各阶段操作的格子
	view.highlights = (() => {
		const h = {
			activated: [],      // 已激活单位格
			candidates: [],     // 当前可激活候选单位格
			moving: null,       // 当前正操作的单位格（移动中/选中攻击者）
			reach: [],          // 移动单位可达格
			attack: [],         // 攻击目标格 [{hex, melee}]
			rangeMelee: [], rangeFire: [],
			advance: [],        // 可推进格
			breakthrough: [],   // 骑兵突破可进格
			bonus: [],          // 奖励战斗目标格
			square: [],         // 被宣告近战、可结阵的步兵格
			cavRetreat: [],     // 可主动撤退的骑兵格
			officerRetreat: [], // 存活待撤军官格
			recentTarget: [],   // 最近一次战斗被命中的落点格（攻击落点 / 反击落点），双方都可见
		}
		const hexOf = id => { const u = find_unit(id); return u ? u.hex : null }
		const nonempty = a => (a && a.length) ? a : []
		// 选兵/移动/战斗阶段才输出"已激活/候选"高亮：打牌、结束回合等阶段即使旧存档有残留也不显示
		const selPhase = ["select_units", "move", "combat"].includes(game.state)
		if (selPhase) {
			// 已激活单位
			for (const au of game.activatedUnits || []) { const hx = hexOf(au.id); if (hx) h.activated.push(hx) }
			// 激活阶段候选（candidates 存单位对象/或恢复后的 id）
			for (const c of game.candidates || []) {
				const id = (c && typeof c === "object" && c.id !== undefined) ? c.id : c
				const hx = hexOf(id)
				if (hx) h.candidates.push(hx)
			}
		}
		// 移动中单位 + 可达格（同样只在选兵/移动/战斗阶段输出）
		if (selPhase) {
			const moving = find_unit(game.currentMoving && game.currentMoving.id)
			if (moving && moving.hex && !moving.attacked) h.moving = moving.hex
			if (game.currentReach) for (const r in game.currentReach) h.reach.push(r)
		}
		// 选中攻击者 + 攻击目标 + 攻击范围
		const ca = find_unit(game.currentAttacker && game.currentAttacker.id)
		if (ca && ca.hex) h.moving = ca.hex
		if (game.currentTargets && (!ca || (!ca.attacked))) {
			for (const t of game.currentTargets) {
				if (t && t.hex && t.unit) h.attack.push({ hex: t.hex, melee: !!t.melee })
			}
		}
		if (ca) {
			const ar = attackerRange(ca, game.currentAttackMode)
			h.rangeMelee = ar.melee
			h.rangeFire = ar.fire
		}
		// 推进 / 突破 / 奖励
		if (game.pendingAdvance) {
			const [uid, hx] = String(game.pendingAdvance).split("_")
			if (hx && hx.includes(",")) h.advance.push(hx)
		}
		h.breakthrough = nonempty(game.pendingBreak)
		h.bonus = nonempty(game.pendingBonus)
		// 方阵 / 骑兵主动撤退 / 军官存活
		const sq = hexOf(game.pendingSquare); if (sq) h.square.push(sq)
		const cr = hexOf(game.pendingCavRetreat); if (cr) h.cavRetreat.push(cr)
		const orx = hexOf(game.pendingOfficerRetreat); if (orx) h.officerRetreat.push(orx)
		// 最近被攻击/被反击的落点格：本次战斗（攻击/反击/推进等段）所有落点，双方都可见；
		// 仅在战斗阶段、且是当前行动方的战斗时展示——战斗阶段结束（进入抽牌/换回合）立即清除，
		// 避免战斗结束后地图上仍残留红色"被攻击"高亮，看起来像 UI 没退出战斗状态
		if (game.state === "combat" && (game.combatSide === undefined || game.combatSide === game.active)) {
			for (const seg of game.combatChain || []) {
				if (seg && seg.defHex && !h.recentTarget.includes(seg.defHex)) h.recentTarget.push(seg.defHex)
			}
		}
		return h
	})()
	// 行动玩家（view 归属）：大部分状态 = game.active；例外——
	//   1) 游击队打断（guerrilla）→ 联军响应
	//   2) 撤销确认（undo_confirm）→ 请求方的对方同意
	//   3) 【防御方本人决策】以下三条都是**防御方自己**的决策，actor 一律切给被宣告/存活单位所属方：
	//        · 步兵被骑兵宣告近战 → 结阵选择（game.pendingSquare）
	//        · 骑兵被步兵宣告近战 → 主动撤退选择（game.pendingCavRetreat）
	//        · 军官存活 → 撤退 1-3 格 / 自愿撤出（game.pendingOfficerRetreat）
	//      判定取 find_unit(pendingXxx).side；此时**行动方** view.actions = {} 且提示「等待 X 行动…」，
	//      防御方 view 才出现 square / cavalry_retreat / officer_retreat_* 按钮。
	//      联机对局：按钮只出现在防御方界面；单机热座：需换人操作，由防御方本人点击，行动方无法代按
	//      （界面归属只是第一道约束，真正的防误按由处理函数内的 player 身份校验兜底）。
	//      注意：pendingCombine（联合战斗 / 继续近战）仍归行动方，不在此列。
	let actor = game.active
	if (game.state === "guerrilla") actor = COALITION
	else if (game.state === "undo_confirm") actor = game.active === FRENCH ? COALITION : FRENCH
	else if (game.pendingSquare) { const d = find_unit(game.pendingSquare); if (d && d.side) actor = d.side }
	else if (game.pendingCavRetreat) { const d = find_unit(game.pendingCavRetreat); if (d && d.side) actor = d.side }
	else if (game.pendingOfficerRetreat) { const d = find_unit(game.pendingOfficerRetreat); if (d && d.side) actor = d.side }
	if (game.state === "game_over") {
		view.prompt = game.victory
	} else if (player !== actor) {
		// 非行动玩家：只显示等待，不提供任何动作（防误操作）
		view.actions = {}
		view.prompt = "等待 " + sideName(actor) + " 行动…"
	} else {
		const S = states[game.state]
		if (S && S.prompt) S.prompt()
	}
	// 联军视角：动作参数里的 hex 翻转为视角坐标（与翻转后的地图一致）
	if (flipped) {
		const flipH = hx => { const [r, c] = hx.split(",").map(Number); return (10 - r) + "," + (13 - c - (r % 2)) }
		for (const key of ["move_unit", "attack", "advance"]) {
			if (view.actions[key]) view.actions[key] = view.actions[key].map(flipArg)
		}
		for (const key of ["retreat_to", "ex_kill", "breakthrough", "bonus_battle"]) {
			if (view.actions[key]) view.actions[key] = view.actions[key].map(flipHexArg)
		}
		// 双方可见高亮同步翻转
		const H = view.highlights
		H.activated = H.activated.map(flipH)
		H.candidates = H.candidates.map(flipH)
		if (H.moving) H.moving = flipH(H.moving)
		H.reach = H.reach.map(flipH)
		H.attack = H.attack.map(t => ({ hex: flipH(t.hex), melee: t.melee }))
		H.rangeMelee = H.rangeMelee.map(flipH)
		H.rangeFire = H.rangeFire.map(flipH)
		H.advance = H.advance.map(flipH)
		H.breakthrough = H.breakthrough.map(flipH)
		H.bonus = H.bonus.map(flipH)
		H.square = H.square.map(flipH)
		H.cavRetreat = H.cavRetreat.map(flipH)
		H.officerRetreat = H.officerRetreat.map(flipH)
		H.recentTarget = H.recentTarget.map(flipH)
	}
	// 撤销按钮只给**行动方**（game.active），不能给 actor：
	//   actor 在"防御方决策"三态（pendingSquare/pendingCavRetreat/pendingOfficerRetreat）里是防御方，
	//   而撤销栈里是**行动方**刚做动作前的快照。若按 actor 发 undo，防御方一按就能 pop 掉行动方的快照
	//   → 行动方的宣告（含已掷的骰）被防御方单方面推翻，等于凭空获得否决权。
	//   undo_confirm 状态下 actor = 对方，而 game.active = 请求方，故请求方仍能按 undo（走 accept 流程）。
	//   guerrilla 状态下 actor = 联军，若给联军 undo 同样会 pop 行动方的快照，一并收紧。
	if (player === game.active && game.undo && game.undo.length) view.actions.undo = [1]
	return view
}

// 投降/服务器结束：交给服务器默认处理（active=None + result），此处无需覆写

exports.query = function (state, player, q, params) {
	return null
}
