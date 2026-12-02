"use strict"

/* global view, player, send_action, on_update */

// ============================================================
// 《指挥与军旗：拿破仑》客户端 v0.3
// 核心交互：打牌 → 激活 → 移动 → 战斗 → 回合结束
// ============================================================

let mapRendered = false
let currentFlip = null   // 当前已渲染的视角（null=未定，false=法军，true=联军）
let svg = null
let unitLayer = null
let zoneLayer = null
let showZones = false
let showUnits = true
let hexCenters = {}
let unitElements = {}
let actionOverlay = null

const HEX_SIZE = 60
const COL_DX = Math.sqrt(3) * HEX_SIZE
const ROW_DY = 1.5 * HEX_SIZE
const OFF = 60
const SVG_NS = "http://www.w3.org/2000/svg"
const SVG_W = 1420
const SVG_H = 930
let MAP_W = SVG_W   // 地图实际内容宽度（动态 viewBox 后）
let MAP_H = SVG_H

// 移动端检测：仅真正检测到移动设备时启用移动端适配（桌面触屏/触屏笔记本不启用）
const IS_MOBILE = (function () {
	if (/force_mobile=1/.test(location.search)) return true   // 测试/调试用临时开关
	const ua = navigator.userAgent || ""
	if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true
	// 无 UA 标识的触屏移动设备（部分平板）：多点触控 + 粗指针 + 窄屏
	// （<960px 排除触屏笔记本/桌面触屏，桌面浏览器即使摸屏也保持桌面布局）
	if (navigator.maxTouchPoints > 1 && window.matchMedia && matchMedia("(pointer: coarse)").matches && window.innerWidth < 960) return true
	return false
})()
let suppressTap = false   // 移动端长按/双击后抑制随后的 click（避免误打牌/误选格）

// 应用 base（兼容根路径与子路径部署）：
//   /ccn/play.html?game=123 → /ccn/ ；  /create/ccn → /ccn/ ；  /rtt/ccn/play.html → /rtt/ccn/
const APP_BASE = (function () {
	const p = location.pathname
	const ci = p.indexOf("/create/")
	if (ci >= 0) {
		const parts = p.split("/")
		const tIdx = parts.indexOf("create")
		const out = parts.slice(0, tIdx)
		if (parts[tIdx + 1]) out.push(parts[tIdx + 1])
		return out.join("/") + "/"
	}
	const m = p.match(/^(\/.*\/)[^/]+$/)
	return m ? m[1] : "/"
})()

const IMG = APP_BASE + "images_organized/地形/"

const UNIT_W = 72
const UNIT_H = 72

const NATION_RE = /^(法国|俄国|英国|奥地利|普鲁士|西班牙|葡萄牙|瑞典|那不勒斯|巴伐利亚|萨克森|威斯特伐利亚|符腾堡|荷兰|丹麦|皮埃蒙特|意大利)/

function hexCenter(row, col) {
	const x = OFF + col * COL_DX + (row % 2) * (COL_DX / 2)
	const y = OFF + row * ROW_DY
	return { x, y }
}

// ---------- 地形瓦片 ----------
const RIVER_IMG = {
	"直河": "直河.png", "弯河": "弯河.png",
	"直桥": "直桥.png", "弯桥": "弯桥.png",
	"直断桥": "直断桥.png", "弯断桥": "弯断桥.png",
	"渡口": "渡口.png", "弯道渡口": "弯道渡口.png",
	"河叉": "河叉.png", "左河叉": "左河叉.png", "右河叉": "右河叉.png",
	"河流源头": "河流源头.png"
}
function tileImage(name) {
	if (!name) return { src: IMG + "平地.png" }
	if (RIVER_IMG[name]) return { src: IMG + RIVER_IMG[name] }
	let f = "平地.png"
	if (name.includes("高地") && name.includes("战壕")) f = "Tile_HillEntrenchments.png"
	else if (name.includes("高地")) f = "Tile_Hill.png"
	else if (name.includes("森林") && name.includes("战壕")) f = "Tile_Forest_entrenchment.png"
	else if (name.includes("森林")) f = "Tile_Forest.png"
	else if (name.includes("城镇") && name.includes("战壕")) f = "Tile_Town_Entrenchments.png"
	else if (name.includes("城镇")) f = "Tile_Town.png"
	else if (name.includes("风车")) f = "Tile_TownWindmill.png"
	else if (name.includes("教堂")) f = "Church.png"
	else if (name.includes("城堡")) f = "Tile_Castle.png"
	else if (name.includes("塔")) f = "Tile_Tower.png"
	else if (name.includes("果园") || name.includes("葡萄园")) f = "Tile_orchard_vineyard.png"
	else if (name.includes("湿地")) f = "湿地.png"
	else if (name.includes("湖")) f = "湖.png"
	else if (name.includes("战壕")) f = "Tile_Entrenchments.png"
	else if (name.includes("采石场")) f = "Tile_SandQuarry.png"
	else if (name.includes("花园")) f = "Tile_WalledGarden.png"
	else if (name.includes("农场")) f = "Tile_WalledFarm.png"
	return { src: IMG + f }
}

function renderMap() {
	const tiles = view.tiles
	if (!tiles || tiles.length === 0) return

	const map = document.getElementById("map")
	svg = document.createElementNS(SVG_NS, "svg")

	// 动态 viewBox：覆盖地图实际内容范围（避免视角翻转后负坐标/边缘被裁）
	let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
	for (const t of tiles) {
		const { x, y } = hexCenter(t.row, t.col)
		minX = Math.min(minX, x - COL_DX / 2)
		maxX = Math.max(maxX, x + COL_DX / 2)
		minY = Math.min(minY, y - HEX_SIZE)
		maxY = Math.max(maxY, y + HEX_SIZE)
	}
	if (!isFinite(minX)) { minX = 0; maxX = SVG_W; minY = 0; maxY = SVG_H }
	MAP_W = maxX - minX + 16
	MAP_H = maxY - minY + 16
	svg.setAttribute("viewBox", (minX - 8) + " " + (minY - 8) + " " + MAP_W + " " + MAP_H)
	svg.setAttribute("width", MAP_W)
	svg.setAttribute("height", MAP_H)
	svg.style.display = "block"

	// 瓦片层
	for (const t of tiles) {
		const { x, y } = hexCenter(t.row, t.col)
		const riverTiles = (t.rivers && t.rivers.length) ? t.rivers : null
		if (riverTiles) {
			for (const rv of riverTiles) {
				const src = tileImage(rv.name).src
				const img = document.createElementNS(SVG_NS, "image")
				img.setAttribute("href", encodeURI(src))
				img.setAttribute("x", (x - COL_DX / 2).toFixed(1))
				img.setAttribute("y", (y - HEX_SIZE).toFixed(1))
				img.setAttribute("width", COL_DX.toFixed(1))
				img.setAttribute("height", (HEX_SIZE * 2).toFixed(1))
				if (rv.rot) img.setAttribute("transform", "rotate(" + rv.rot + ", " + x.toFixed(1) + ", " + y.toFixed(1) + ")")
				svg.appendChild(img)
			}
		} else {
			const info = tileImage(t.terrainName)
			const img = document.createElementNS(SVG_NS, "image")
			img.setAttribute("href", encodeURI(info.src))
			img.setAttribute("x", (x - COL_DX / 2).toFixed(1))
			img.setAttribute("y", (y - HEX_SIZE).toFixed(1))
			img.setAttribute("width", COL_DX.toFixed(1))
			img.setAttribute("height", (HEX_SIZE * 2).toFixed(1))
			svg.appendChild(img)
		}
		hexCenters[t.row + "," + t.col] = { x, y, tile: t }
	}

	// 分区层（左中右翼高亮，默认隐藏，可切换显示）
	zoneLayer = document.createElementNS(SVG_NS, "g")
	zoneLayer.setAttribute("pointer-events", "none")
	if (view.zones) {
		for (const hex in view.zones) {
			const [r, c] = hex.split(",").map(Number)
			const { x, y } = hexCenter(r, c)
			const poly = document.createElementNS(SVG_NS, "polygon")
			poly.setAttribute("points", hexPoints(x, y))
			poly.setAttribute("class", "ccn-zone-" + view.zones[hex])
			zoneLayer.appendChild(poly)
		}
	}
	svg.appendChild(zoneLayer)

	// 点击层：每格一个透明六边形
	actionOverlay = document.createElementNS(SVG_NS, "g")
	for (const t of tiles) {
		const { x, y } = hexCenter(t.row, t.col)
		const poly = document.createElementNS(SVG_NS, "polygon")
		poly.setAttribute("points", hexPoints(x, y))
		poly.setAttribute("fill", "transparent")
		poly.setAttribute("data-hex", t.hex)
		actionOverlay.appendChild(poly)
	}
	svg.appendChild(actionOverlay)

	// 单位层
	unitLayer = document.createElementNS(SVG_NS, "g")
	svg.appendChild(unitLayer)

	map.innerHTML = ""
	map.appendChild(svg)
	mapRendered = true
	apply_display_toggles()
	notify_map_size(2)
}

// ---------- 顶部栏切换：分区显示 / 算子显示 ----------
function toggle_zone_display() {
	showZones = !showZones
	localStorage.setItem("ccn_show_zones", showZones ? "1" : "0")
	apply_display_toggles()
}
function toggle_unit_display() {
	showUnits = !showUnits
	localStorage.setItem("ccn_show_units", showUnits ? "1" : "0")
	apply_display_toggles()
}
function apply_display_toggles() {
	if (zoneLayer) zoneLayer.style.display = showZones ? "" : "none"
	if (unitLayer) unitLayer.style.display = showUnits ? "" : "none"
	const zb = document.getElementById("zone_toggle_button")
	if (zb) zb.classList.toggle("active", showZones)
	const ub = document.getElementById("unit_toggle_button")
	if (ub) ub.classList.toggle("active", showUnits)
}

// ---------- 方阵记录轨（上面栏按钮开关） ----------
let showSquareTrack = false
function toggle_square_track() {
	showSquareTrack = !showSquareTrack
	localStorage.setItem("ccn_show_squaretrack", showSquareTrack ? "1" : "0")
	apply_square_track()
}
function apply_square_track() {
	const panel = document.getElementById("square_track_panel")
	if (panel) panel.style.display = showSquareTrack ? "block" : "none"
	const btn = document.getElementById("square_track_button")
	if (btn) btn.classList.toggle("active", showSquareTrack)
}
function renderSquareTrack() {
	const panel = document.getElementById("square_track_panel")
	if (!panel) return
	const t = view && view.squareTrack
	const f = t ? (t.French || 0) : 0
	const c = t ? (t.Coalition || 0) : 0
	panel.innerHTML = '<span class="st-title">方阵记录轨</span>' +
		'<span class="st-fr">法军占用 ' + f + ' 张</span>' +
		'<span class="st-co">联军占用 ' + c + ' 张</span>' +
		(f + c > 0 ? '<span class="st-note">被占用卡不能使用，手牌上限 -' + (f + c) + '</span>' : "")
}

// ---------- 国家面板 / 地形效果 查看（顶部栏按钮） ----------
let panelsType = null
let panelsNation = "法军"   // 当前显示的国家面板
function toggle_nation_panels() {
	if (panelsType === "nation") { hide_panels(); return }
	panelsType = "nation"
	render_panels()
	const btn = document.getElementById("nation_panels_button")
	if (btn) btn.classList.add("active")
	const b2 = document.getElementById("terrain_panel_button")
	if (b2) b2.classList.remove("active")
}
function toggle_terrain_panel() {
	if (panelsType === "terrain") { hide_panels(); return }
	panelsType = "terrain"
	render_panels()
	const btn = document.getElementById("terrain_panel_button")
	if (btn) btn.classList.add("active")
	const b2 = document.getElementById("nation_panels_button")
	if (b2) b2.classList.remove("active")
}
function hide_panels() {
	panelsType = null
	const ov = document.getElementById("ccn_panels_overlay")
	if (ov) ov.style.display = "none"
	const b1 = document.getElementById("nation_panels_button")
	if (b1) b1.classList.remove("active")
	const b2 = document.getElementById("terrain_panel_button")
	if (b2) b2.classList.remove("active")
}
function render_panels() {
	const ov = document.getElementById("ccn_panels_overlay")
	const content = document.getElementById("ccn_panels_content")
	if (!ov || !content) return
	content.innerHTML = ""
	if (panelsType === "nation") {
		// 国家切换栏（每次只显示一个国家面板）
		const tabs = document.createElement("div")
		tabs.className = "ccn-panel-tabs"
		for (const n of ["法军", "英国", "奥地利", "西班牙", "沙俄", "普鲁士"]) {
			const b = document.createElement("button")
			b.className = "ccn-panel-tab" + (n === panelsNation ? " active" : "")
			b.textContent = n
			b.onclick = () => { panelsNation = n; render_panels() }
			tabs.appendChild(b)
		}
		content.appendChild(tabs)
		const box = document.createElement("div")
		box.className = "ccn-panel-item"
		const img = document.createElement("img")
		img.src = APP_BASE + "images_organized/国家面板/" + panelsNation + "面板.png"
		img.alt = panelsNation + "面板"
		box.appendChild(img)
		content.appendChild(box)
	} else {
		// 地形效果
		const box = document.createElement("div")
		box.className = "ccn-panel-item ccn-panel-terrain"
		const img = document.createElement("img")
		img.src = APP_BASE + "images/地形效果.png"
		img.alt = "地形效果"
		box.appendChild(img)
		content.appendChild(box)
	}
	ov.style.display = "flex"
}

function hexPoints(cx, cy) {
	const pts = []
	for (let i = 0; i < 6; i++) {
		const a = Math.PI / 180 * (60 * i - 30)
		pts.push((cx + HEX_SIZE * Math.cos(a)).toFixed(1) + "," + (cy + HEX_SIZE * Math.sin(a)).toFixed(1))
	}
	return pts.join(" ")
}

// 把真实画布尺寸交给框架（common/client.js 的 pan/zoom）统一适配。
// 关键：不要在本地再改 svg 的 width/height 去做缩放——框架的 update_map_fit()
// 会读 main[data-map-width]（本例初始 1420x930）算第二次 scale(0.7258) 并 transform #map，
// 与本地的缩放叠加后地图只有可用宽度的 78%，且 #map 的静态位置落在容器中心 → 右半张被裁。
// 现在 svg 的 width/height 恒等于 viewBox 尺寸（1:1），缩放只由框架做一次。
function notify_map_size(retry) {
	const main = document.querySelector("main")
	if (!main || !main.clientWidth || !main.clientHeight) {
		// 布局尚未就绪（clientWidth 为 0 时框架会算出 scale=0 让地图消失）→ 下一帧重试
		if (retry > 0) requestAnimationFrame(() => notify_map_size(retry - 1))
		return
	}
	if (typeof update_map_size === "function")
		update_map_size(MAP_W, MAP_H)
}

// 算子图选择：素材命名约定——无后缀图=默认满员美术（5 兵力单位视为 4 块级），后缀 N 图=N 块兵力美术。
// 按当前兵力精确匹配后缀；5+ 兵力无对应后缀时用无后缀图（纸面力量满员）；4 块及以下无后缀图即满员美术
function unitImageSrc(u) {
	if (!u.images || !u.images.length) return u.pieceImage || null
	const parsed = u.images.map(f => {
		const m = String(f).match(/(\d+)\.png$/i)
		return { f, n: m ? parseInt(m[1], 10) : null }
	})
	const maxB = u.maxBlocks || 1
	const blocks = u.blocks || maxB
	const full = parsed.find(p => p.n === null) || null
	const suffixed = parsed.filter(p => p.n !== null)
	// 1) 精确匹配当前兵力（…3.png = 3 块、…1.png = 1 块）
	const exact = suffixed.find(p => p.n === blocks)
	if (exact) return exact.f
	// 2) 5+ 兵力且无对应后缀：无后缀图（4 块级/满员美术）优先（纸面力量单位也走这里）
	if (blocks > 4) {
		if (full) return full.f
		const hi = suffixed.slice().sort((a, b) => b.n - a.n)[0]
		if (hi) return hi.f
		return u.images[0]
	}
	// 3) 4 块及以下：无后缀图即满员美术
	if (full) return full.f
	// 4) 兜底：不超过当前兵力的最大后缀图，再不行用最小后缀图
	const lower = suffixed.filter(p => p.n <= blocks).sort((a, b) => b.n - a.n)[0]
	if (lower) return lower.f
	const lo = suffixed.slice().sort((a, b) => a.n - b.n)[0]
	return lo ? lo.f : u.images[u.images.length - 1]
}

function renderUnits() {
	if (!unitLayer) return
	while (unitLayer.firstChild) unitLayer.removeChild(unitLayer.firstChild)
	unitElements = {}
	const actIds = view.actions && view.actions.activate   // 可激活候选单位 id
	const attIds = view.attackable                          // 战斗阶段可攻击单位 id

	const byHex = {}
	view.units.forEach((u, i) => {
		if (!u.hex) return
		if (!byHex[u.hex]) byHex[u.hex] = []
		byHex[u.hex].push(u)
	})

	for (const hex in byHex) {
		const pos = hexCenters[hex]
		if (!pos) continue
		const list = byHex[hex]
		list.forEach((u, i) => {
			const n = list.length
			// 同格多单位（如将军+部队）：缩小并水平错开，避免重叠
			const scale = n > 1 ? 0.74 : 1
			const uw = UNIT_W * scale, uh = UNIT_H * scale
			const offset = (i - (n - 1) / 2) * (uw + 8)
			const cx = pos.x + offset
			const cy = pos.y
			const g = document.createElementNS(SVG_NS, "g")
			g.setAttribute("data-unit", u.id)
			g.setAttribute("data-hex", hex)

			// 已激活单位：外围金色圈标记
			if (u.activated) {
				const ring = document.createElementNS(SVG_NS, "circle")
				ring.setAttribute("cx", cx.toFixed(1))
				ring.setAttribute("cy", cy.toFixed(1))
				ring.setAttribute("r", (uw / 2 + 5).toFixed(1))
				ring.setAttribute("fill", "none")
				ring.setAttribute("stroke", "#ffd75e")
				ring.setAttribute("stroke-width", "3")
				ring.setAttribute("pointer-events", "none")
				g.appendChild(ring)
			} else if (actIds && actIds.includes(u.id)) {
				// 可激活候选单位：外围绿色圈（尚未激活）
				const ring = document.createElementNS(SVG_NS, "circle")
				ring.setAttribute("cx", cx.toFixed(1))
				ring.setAttribute("cy", cy.toFixed(1))
				ring.setAttribute("r", (uw / 2 + 5).toFixed(1))
				ring.setAttribute("fill", "none")
				ring.setAttribute("stroke", "#6fdc6f")
				ring.setAttribute("stroke-width", "2.5")
				ring.setAttribute("stroke-dasharray", "6 4")
				ring.setAttribute("pointer-events", "none")
				g.appendChild(ring)
			}
			// 战斗阶段：攻击状态圈
			//   已攻击 → 灰圈（本回合已使用）
			//   当前选中攻击单位 → 亮蓝圈
			//   其他可攻击单位 → 金色脉冲圈（可切换）
			if (u.attacked) {
				const ring = document.createElementNS(SVG_NS, "circle")
				ring.setAttribute("cx", cx.toFixed(1))
				ring.setAttribute("cy", cy.toFixed(1))
				ring.setAttribute("r", (uw / 2 + 5).toFixed(1))
				ring.setAttribute("fill", "none")
				ring.setAttribute("stroke", "#8a8a8a")
				ring.setAttribute("stroke-width", "2.5")
				ring.setAttribute("stroke-dasharray", "5 4")
				ring.setAttribute("pointer-events", "none")
				g.appendChild(ring)
			} else if (attIds && attIds.includes(u.id)) {
				const isCurrent = view.currentAttacker === u.id
				const ring = document.createElementNS(SVG_NS, "circle")
				ring.setAttribute("cx", cx.toFixed(1))
				ring.setAttribute("cy", cy.toFixed(1))
				ring.setAttribute("r", (uw / 2 + 9).toFixed(1))
				ring.setAttribute("fill", "none")
				ring.setAttribute("stroke", isCurrent ? "#4dc3ff" : "#ffc94d")
				ring.setAttribute("stroke-width", isCurrent ? 3.5 : 2.5)
				if (!isCurrent) ring.setAttribute("class", "ccn-attackable-ring")
				ring.setAttribute("pointer-events", "none")
				g.appendChild(ring)
			}

			// 可点击的透明覆盖层（单位算子的 image 是 pointer-events:none，需此层接收点击）
			const hit = document.createElementNS(SVG_NS, "rect")
			hit.setAttribute("x", (cx - uw / 2).toFixed(1))
			hit.setAttribute("y", (cy - uh / 2).toFixed(1))
			hit.setAttribute("width", uw.toFixed(1))
			hit.setAttribute("height", uh.toFixed(1))
			hit.setAttribute("fill", "transparent")
			hit.setAttribute("pointer-events", "all")
			g.appendChild(hit)

			const src = unitImageSrc(u)
			if (src) {
				const img = document.createElementNS(SVG_NS, "image")
				img.setAttribute("href", encodeURI(src))   // 中文路径需编码，否则加载失败（蓝色圈）
				img.setAttribute("x", (cx - uw / 2).toFixed(1))
				img.setAttribute("y", (cy - uh / 2).toFixed(1))
				img.setAttribute("width", uw.toFixed(1))
				img.setAttribute("height", uh.toFixed(1))
				img.setAttribute("preserveAspectRatio", "xMidYMid meet")
				// 算子图片内容保持正面（源图默认朝向本方，不随视角旋转）
				g.appendChild(img)
			} else {
				const c = document.createElementNS(SVG_NS, "circle")
				c.setAttribute("cx", cx.toFixed(1))
				c.setAttribute("cy", cy.toFixed(1))
				c.setAttribute("r", "18")
				c.setAttribute("fill", u.side === "French" ? "#2b5aa8" : "#b03a2e")
				c.setAttribute("stroke", "#222")
				g.appendChild(c)
			}

			// 兵力角标（木块数）
			if (!u.officer) {
				const bx = cx + uw / 2 - 12
				const by = cy + uh / 2 - 12
				const badge = document.createElementNS(SVG_NS, "circle")
				badge.setAttribute("cx", bx.toFixed(1))
				badge.setAttribute("cy", by.toFixed(1))
				badge.setAttribute("r", "11")
				badge.setAttribute("fill", "rgba(10,12,10,0.85)")
				badge.setAttribute("stroke", "#fff")
				badge.setAttribute("stroke-width", "1")
				g.appendChild(badge)
				const txt = document.createElementNS(SVG_NS, "text")
				txt.setAttribute("x", bx.toFixed(1))
				txt.setAttribute("y", (by + 4).toFixed(1))
				txt.setAttribute("text-anchor", "middle")
				txt.setAttribute("font-size", "12")
				txt.setAttribute("fill", "#fff")
				txt.setAttribute("font-weight", "bold")
				txt.textContent = u.blocks
				g.appendChild(txt)
			}

			// 纸面力量标记（俄罗斯母亲：兵力上限+1，单位下方蓝色小徽章）
			if (u.paperMark) {
				const pbadge = document.createElementNS(SVG_NS, "rect")
				pbadge.setAttribute("x", (cx - 12).toFixed(1))
				pbadge.setAttribute("y", (cy + uh / 2 - 4).toFixed(1))
				pbadge.setAttribute("width", "24")
				pbadge.setAttribute("height", "14")
				pbadge.setAttribute("fill", "#2b5aa8")
				pbadge.setAttribute("stroke", "#9fd0ff")
				pbadge.setAttribute("stroke-width", "1")
				pbadge.setAttribute("rx", "3")
				pbadge.setAttribute("pointer-events", "none")
				g.appendChild(pbadge)
				const pt = document.createElementNS(SVG_NS, "text")
				pt.setAttribute("x", cx.toFixed(1))
				pt.setAttribute("y", (cy + uh / 2 + 7).toFixed(1))
				pt.setAttribute("text-anchor", "middle")
				pt.setAttribute("font-size", "8")
				pt.setAttribute("font-weight", "bold")
				pt.setAttribute("fill", "#9fd0ff")
				pt.textContent = "纸面"
				g.appendChild(pt)
			}

			// 方阵标记（步兵结成方阵：单位上方金色小方徽章）
			if (u.square) {
				const sbadge = document.createElementNS(SVG_NS, "rect")
				sbadge.setAttribute("x", (cx - 12).toFixed(1))
				sbadge.setAttribute("y", (cy - uh / 2 - 8).toFixed(1))
				sbadge.setAttribute("width", "24")
				sbadge.setAttribute("height", "16")
				sbadge.setAttribute("fill", "#1f3a5f")
				sbadge.setAttribute("stroke", "#ffd75e")
				sbadge.setAttribute("stroke-width", "1.5")
				sbadge.setAttribute("rx", "3")
				sbadge.setAttribute("pointer-events", "none")
				g.appendChild(sbadge)
				const st = document.createElementNS(SVG_NS, "text")
				st.setAttribute("x", cx.toFixed(1))
				st.setAttribute("y", (cy - uh / 2 + 4).toFixed(1))
				st.setAttribute("text-anchor", "middle")
				st.setAttribute("font-size", "9")
				st.setAttribute("font-weight", "bold")
				st.setAttribute("fill", "#ffd75e")
				st.textContent = "方阵"
				g.appendChild(st)
			}

			unitLayer.appendChild(g)
			unitElements[u.id] = g
		})
	}

	// 激活候选高亮
	highlightCandidates()
	highlightTargets()
	applyHighlights()   // 双方可见的操作格高亮（服务端 view.highlights）
}

function highlightCandidates() {
	if (!actionOverlay) return
	;[].forEach.call(actionOverlay.querySelectorAll("polygon"), p => p.classList && p.classList.remove("ccn-move"))
	const act = view.actions && view.actions.activate
	if (act && Array.isArray(act)) {
		for (const uid of act) {
			const u = view.units.find(x => x.id === uid)
			if (u && u.hex) {
				const poly = findHexPoly(u.hex)
				if (poly) poly.classList.add("ccn-move")
			}
		}
	}
}

function highlightTargets() {
	if (!actionOverlay) return
	;[].forEach.call(actionOverlay.querySelectorAll("polygon"), p => {
		if (p.classList) { p.classList.remove("ccn-attack"); p.classList.remove("ccn-attack-melee"); p.classList.remove("ccn-attack-fire"); p.classList.remove("ccn-target"); p.classList.remove("ccn-selected"); p.classList.remove("ccn-range-melee"); p.classList.remove("ccn-range-fire") }
	})
	const acts = view.actions || {}   // 回放/回看模式下 view.actions 可能为 null/undefined，必须兜底
	const collect = a => (acts[a] && Array.isArray(acts[a]) ? acts[a] : [])
	// 移动目标（move_unit: "uid_hex"）
	for (const arg of collect("move_unit")) {
		const hex = arg.split("_").slice(1).join("_")
		const poly = findHexPoly(hex)
		if (poly) poly.classList.add("ccn-move")
	}
		// 攻击范围：近战红区（相邻）/ 射击橙区（当前规则下合法的视线范围）——半透明示意
		if (view.attackRange) {
			for (const h of view.attackRange.melee || []) {
				const poly = findHexPoly(h)
				if (poly) poly.classList.add("ccn-range-melee")
			}
			for (const h of view.attackRange.fire || []) {
				const poly = findHexPoly(h)
				if (poly) poly.classList.add("ccn-range-fire")
			}
		}
		// 真实攻击目标与推进格最后添加：确保粗红/橙边框覆盖淡色范围，不会被误认为普通射程格
		for (const arg of collect("attack")) {
			const parts = String(arg).split("_")
			const hex = parts[parts.length - 2]
			const melee = parts[parts.length - 1] === "true"
			const poly = findHexPoly(hex)
			if (poly) poly.classList.add(melee ? "ccn-attack-melee" : "ccn-attack-fire")
		}
		for (const arg of collect("advance")) {
			const hex = String(arg).split("_").slice(1).join("_")
			const poly = findHexPoly(hex)
			if (poly) poly.classList.add("ccn-target")
		}
}

// 双方可见的操作格高亮：读取服务端 view.highlights（基于游戏状态，行动方与旁观者一致），
// 对激活/移动/选战斗/射击/近战/推进/方阵/撤退等各阶段的对应格子做突出显示
function applyHighlights() {
	if (!actionOverlay || !view.highlights) return
	const H = view.highlights
	const addHex = (hex, cls) => {
		if (!hex) return
		const poly = findHexPoly(hex)
		if (poly && poly.classList) poly.classList.add(cls)
	}
	for (const hex of H.activated || []) addHex(hex, "ccn-hl-act")            // 已激活
	for (const hex of H.candidates || []) addHex(hex, "ccn-hl-cand")          // 可激活候选
	if (H.moving) addHex(H.moving, "ccn-hl-cur")                              // 当前操作单位（移动/攻击者）
	for (const hex of H.reach || []) addHex(hex, "ccn-move")                  // 可达格
	for (const t of H.attack || []) addHex(t && t.hex, t && t.melee ? "ccn-attack-melee" : "ccn-attack-fire")   // 攻击目标
	for (const hex of H.rangeMelee || []) addHex(hex, "ccn-range-melee")      // 近战范围
	for (const hex of H.rangeFire || []) addHex(hex, "ccn-range-fire")        // 射击范围
	for (const hex of (H.advance || []).concat(H.breakthrough || [], H.bonus || [])) addHex(hex, "ccn-target")  // 推进/突破/奖励
	for (const hex of H.square || []) addHex(hex, "ccn-hl-square")            // 可结阵步兵
	for (const hex of H.cavRetreat || []) addHex(hex, "ccn-hl-cav")           // 可主动撤退骑兵
	for (const hex of H.officerRetreat || []) addHex(hex, "ccn-hl-off")       // 存活军官
	for (const hex of H.recentTarget || []) addHex(hex, "ccn-hl-attacked")    // 最近被攻击/被反击的落点格（防御方可见自己被攻击的地块）
}

function findHexPoly(hex) {
	if (!actionOverlay) return null
	let found = null
	;[].forEach.call(actionOverlay.querySelectorAll("polygon"), p => {
		if (p.getAttribute("data-hex") === hex) found = p
	})
	return found
}

// ---------- 点击交互 ----------
function hexClicked(hex) {
	const acts = view.actions || {}
	// 1) 移动
	if (acts.move_unit && Array.isArray(acts.move_unit)) {
		const m = acts.move_unit.find(a => String(a).endsWith("_" + hex))
		if (m) { send_action("move_unit", m); return }
	}
	// 2) 攻击
	if (acts.attack && Array.isArray(acts.attack)) {
		const m = acts.attack.find(a => String(a).endsWith("_" + hex + "_true") || String(a).endsWith("_" + hex + "_false"))
		if (m) { send_action("attack", m); return }
	}
	// 3) 推进
	if (acts.advance && Array.isArray(acts.advance)) {
		const m = acts.advance.find(a => String(a).endsWith("_" + hex))
		if (m) { send_action("advance", m); return }
	}
	// 4) 骑兵突破 / 奖励战斗：点击目标格（服务端生成带参动作，需在此传导）
	if (acts.breakthrough && Array.isArray(acts.breakthrough) && acts.breakthrough.includes(hex)) {
		send_action("breakthrough", hex)
		return
	}
	if (acts.bonus_battle && Array.isArray(acts.bonus_battle) && acts.bonus_battle.includes(hex)) {
		send_action("bonus_battle", hex)
		return
	}
	// 5) 撤退等（预留）
	for (const key of ["retreat_to", "ex_kill"]) {
		if (acts[key] && Array.isArray(acts[key]) && acts[key].includes(hex)) {
			send_action(key, hex)
			return
		}
	}
	// 6) 移动阶段点击已激活算子所在格：选中反馈（高亮该格，可达格已显示，可直接点可达格移动）
	if (acts.move_unit) {
		const u = view.units.find(x => x.hex === hex && x.activated)
		if (u) {
			const poly = findHexPoly(hex)
			if (poly) poly.classList.add("ccn-selected")
		}
	}
}

function unitClicked(id) {
	const acts = view.actions || {}
	// 战斗阶段：点击可攻击算子切换当前攻击单位
	if (acts.select_attacker && Array.isArray(acts.select_attacker) && acts.select_attacker.includes(id)) {
		send_action("select_attacker", id)
		return
	}
	// 移动阶段：点击算子选择要移动的单位
	if (acts.select_unit && Array.isArray(acts.select_unit) && acts.select_unit.includes(id)) {
		send_action("select_unit", id)
		return
	}
	// 激活阶段：点已激活单位取消激活（再点一次取消）
	if (acts.deactivate && Array.isArray(acts.deactivate) && acts.deactivate.includes(id)) {
		send_action("deactivate", id)
		return
	}
	// 激活阶段：点己方单位激活
	if (acts.activate && Array.isArray(acts.activate) && acts.activate.includes(id)) {
		send_action("activate", id)
		return
	}
	// 攻击/推进目标可能是敌方单位所在格 → 按格处理
	const u = view.units.find(x => x.id === id)
	if (u && u.hex) hexClicked(u.hex)
}

// ---------- UI：手牌（图片卡）/ 状态 / 动作按钮 ----------
function esc_html(s) {
	return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

// 带参单位按钮（选择军官 / 解除方阵）的标签与联动。
// 同名单位在本局非常普遍（韦尔廷根战役法军有 4 个「法国将军」、9 个「奥地利线列步兵」……），
// 只用单位名做按钮文字会出现多个一模一样的按钮，玩家无法知道自己点的是哪一个，
// 指挥卡选错军官 = 白白浪费一张牌。故：名字不唯一时在标签里补上棋盘坐标，
// 并让按钮在 hover / 键盘 focus 时高亮地图上对应的算子，做到「所见即所选」。
function unit_pick_label(u, id) {
	const name = u ? u.name : id
	if (!u || !u.hex || !view.units) return name
	const sameName = view.units.filter(x => x.name === name).length
	return sameName > 1 ? name + "（" + u.hex + "）" : name
}
function bind_unit_pick_hover(action, id) {
	const btn = document.getElementById(action + "_" + id + "_button")
	const g = unitElements[id]
	if (!btn || !g) return
	const on = () => { g.classList.add("ccn-unit-pick") }
	const off = () => { g.classList.remove("ccn-unit-pick") }
	btn.addEventListener("mouseenter", on)
	btn.addEventListener("mouseleave", off)
	btn.addEventListener("focus", on)
	btn.addEventListener("blur", off)
}

function renderUI() {
	// 状态行（旗帜 / 提示）
	const st = document.getElementById("ccn_status")
	if (st) {
		const f = view.flags || { French: 0, Coalition: 0 }
		const opp = view.hand && view.hand.oppCount
		st.innerHTML = "🏴 法军 " + (f.French || 0) + " / 联军 " + (f.Coalition || 0) +
			"　目标 " + (view.victoryTarget || 6) + "　牌堆 " + (view.deckCount || 0) +
			"　对手手牌 " + (opp !== undefined ? opp : "?") +
			"　◆ " + esc_html(view.prompt || "")
	}

	// 手牌（图片卡）；侦察抽2选1 时显示待选卡
	const handEl = document.getElementById("ccn_hand")
	if (handEl) {
		hideCardTip()   // 重绘会销毁被悬停的卡（mouseleave 不触发）→ 先收起放大预览，避免残留卡图卡在屏幕中央
		const keepScroll = handEl.scrollLeft   // 移动端横向滑动位置：重绘后保持，避免"滑到一半又弹回开头"
		handEl.innerHTML = ""
		const acts = view.actions || {}
		if (acts.choose_draw && acts.choose_draw.length) {
			for (const card of acts.choose_draw) {
				const img = document.createElement("img")
				const src = view.cardImg && view.cardImg[card]
				// 卡图缺失时不能赋 undefined：img.src=undefined 会被浏览器拼成 "null" 并发出 404 请求
				if (src) img.src = src
				else { img.className = "ccn_card_fallback"; img.textContent = card }
				img.className = (img.className ? img.className + " " : "") + "ccn_card_img"
				img.title = "保留「" + card + "」"
				img.dataset.card = card
				img.draggable = false
				if (!IS_MOBILE) {   // 移动端改用长按预览：触摸后的合成 mouseenter 会误弹预览
					img.onmouseenter = () => showCardTip(card)
					img.onmouseleave = hideCardTip
				}
				img.onclick = () => { if (cardTipOpen()) { hideCardTip(); return } send_action("choose_draw", card) }
				handEl.appendChild(img)
			}
			handEl.scrollLeft = keepScroll
			return
		}
		const playable = acts.play_card || []
		const hand = view.hand && view.hand[player]
		if (hand && Array.isArray(hand)) {
			for (const card of hand) {
				const img = document.createElement("img")
				const src = view.cardImg && view.cardImg[card]
				img.className = "ccn_card_img" + (playable.includes(card) ? "" : " ccn_card_dim")
				img.title = card
				img.alt = card
				img.dataset.card = card
				img.draggable = false
				// 卡图缺失（cardImg 无此卡）时直接显示卡名，避免 img.src=undefined 触发 "null" 404
				if (src) img.src = src
				else {
					img.classList.add("ccn_card_fallback")
					img.textContent = card
				}
				if (!IS_MOBILE) {   // 移动端改用长按预览（合成 mouseenter 会误弹预览/残留）
					img.onmouseenter = () => showCardTip(card)
					img.onmouseleave = hideCardTip
				}
				// 图片加载失败：显示卡名（兜底）
				img.onerror = function () {
					this.onerror = null
					this.src = ""
					this.classList.add("ccn_card_fallback")
					this.textContent = card
				}
				img.onclick = playable.includes(card)
					? () => { if (cardTipOpen()) { hideCardTip(); return } send_action("play_card", card) }
					: null
				handEl.appendChild(img)
			}
		}
		handEl.scrollLeft = keepScroll
	}

	// 动作按钮（RTT 标准 #actions）：每次渲染清空重建，避免阶段切换后残留旧按钮
	const actsDiv = document.getElementById("actions")
	if (actsDiv) actsDiv.replaceChildren()
	const acts = view.actions || {}
	const btnDefs = [
		["cavalry_retreat", "骑兵主动撤退"],
		["officer_retreat_normal", "军官撤退 1-3 格"],
		["officer_retreat_voluntary", "军官自愿撤出地图"],
		["accept_undo", "同意撤销"],
		["decline_undo", "拒绝撤销"],
		["use_guerrilla", "使用游击队打断"],
		["decline_guerrilla", "不打断"],
		["combined_attack", "联合炮兵攻击"],
		["square", "结成方阵"],
		["continue_melee", "继续近战"],
		["skip_bonus", "不奖励战斗"],
		["skip_break", "不突破"],
		["skip_advance", "不推进"],
		["skip_attack", "跳过攻击"],
		["end_combat", "结束战斗"],
		["skip_move", "跳过移动"],
		["garrison_toggle", "留下 / 取消驻军"],
		["done_selecting", "完成选择"],
		["end_phase", "结束回合"],
		["undo", "撤销"],
	]
	for (const [a, label] of btnDefs) {
		if (a in acts) action_button(a, label)
	}
	// 强行军：选择战线（带参按钮）
	if (acts.choose_zone && Array.isArray(acts.choose_zone)) {
		const zoneLabel = { left: "左翼", center: "中线", right: "右翼" }
		for (const z of acts.choose_zone) action_button_with_argument("choose_zone", z, "选择" + (zoneLabel[z] || z))
	}
		// 指挥X：选择军官（带参按钮）
		if (acts.choose_officer && Array.isArray(acts.choose_officer)) {
			for (const id of acts.choose_officer) {
				const u = view.units.find(x => x.id === id)
				action_button_with_argument("choose_officer", id, "选择军官 " + unit_pick_label(u, id))
				bind_unit_pick_hover("choose_officer", id)
			}
		}
		// 战斗：选中算子后先明确选择近战/射击；按钮状态完全由服务端 attackMode 驱动
		if (acts.select_attack_mode && Array.isArray(acts.select_attack_mode)) {
			const modeLabel = { melee: "近战", fire: "射击" }
			for (const mode of acts.select_attack_mode) {
				action_button_with_argument("select_attack_mode", mode, modeLabel[mode] || mode)
				const button = document.getElementById("select_attack_mode_" + mode + "_button")
				if (button) {
					button.classList.add("ccn-attack-mode")
					button.classList.toggle("active", view.attackMode === mode)
					button.setAttribute("aria-pressed", view.attackMode === mode ? "true" : "false")
				}
			}
		}
		// 解除方阵（带参按钮：目标单位；desquare 需要单位 id，无参按钮无效）
	if (acts.desquare && Array.isArray(acts.desquare)) {
		for (const id of acts.desquare) {
			const u = view.units.find(x => x.id === id)
			action_button_with_argument("desquare", id, "解除方阵 " + unit_pick_label(u, id))
			bind_unit_pick_hover("desquare", id)
		}
	}

	// 侧边栏：双方旗帜统计（常驻）
	const flagsEl = document.getElementById("ccn_flags")
	if (flagsEl) {
		const f = view.flags || { French: 0, Coalition: 0 }
		flagsEl.innerHTML = "🏴 <span class='fl-fr'>法军 " + (f.French || 0) + "</span> · " +
			"<span class='fl-co'>反法 " + (f.Coalition || 0) + "</span>" +
			"<span class='fl-target'>　目标 " + (view.victoryTarget || 6) + "</span>"
	}

	// 战斗骰子
	renderCombatSidebar()
}

// ---------- 战斗骰子（SVG，参考 waterloo 的骰子样式） ----------
const DICE_FACE = {
	infantry:  { label: "步", bg: "#c8b98a", fg: "#3a352a" },
	cavalry:   { label: "骑", bg: "#b6c6c6", fg: "#22333b" },
	artillery: { label: "炮", bg: "#c8b0a0", fg: "#4a2a1a" },
	flag:      { label: "旗", bg: "#e0b060", fg: "#5a3a00" },
	sabre:     { label: "刃", bg: "#d8c0c0", fg: "#6a1a1a" },
}

function diceSVG(face, hit) {
	const c = DICE_FACE[face] || DICE_FACE.infantry
	const border = hit ? "#2e7d32" : "#5a4a3a"
	const stroke = hit ? 3 : 2
	return '<svg viewBox="0 0 40 40" width="42" height="42" aria-hidden="true">' +
		'<rect x="1.5" y="1.5" width="37" height="37" rx="8" fill="' + c.bg + '" stroke="' + border + '" stroke-width="' + stroke + '" fill-opacity="0.95"/>' +
		'<path d="M5 9 Q9 5 14 6 L14 10 Q8 9 5 13 Z" fill="#ffffff" opacity="0.28"/>' +
		'<text x="20" y="27.5" text-anchor="middle" font-size="19" font-weight="bold" fill="' + c.fg + '">' + c.label + '</text>' +
		'</svg>'
}

// ---------- 侧边栏战斗记录（常驻显示最近一次近战/射击，替代原右下角浮动按钮/中央浮层） ----------
function renderCombatSidebar() {
	const box = document.getElementById("ccn_combatlog")
	if (!box) return
	const chain = (view && view.combatChain) || []
	const valid = chain.filter(lc => lc && lc.dice && lc.dice.length)
	if (!valid.length) {
		box.innerHTML = '<div class="cl-empty">暂无近战/射击记录</div>'
		return
	}
	let html = '<div class="cl-title">⚔ 最近战斗</div>'
	for (const lc of valid) {
		const hitFaces = lc.hitFaces || []
		html += '<div class="cl-line">' + (lc.tag ? "<b>【" + esc_html(lc.tag) + "】</b> " : "") +
			esc_html(lc.attacker) + " ⚔ " + esc_html(lc.defender) +
			"<span>（" + (lc.isMelee ? "近战" : "射击") + " " + (lc.diceN || 0) + "骰）</span></div>" +
			'<div class="cl-dice">'
		for (const d of lc.dice) html += diceSVG(d, hitFaces.includes(d))
		html += '</div>' +
			'<div class="cl-line">' + esc_html(lc.result || "") + "</div>"
	}
	box.innerHTML = html
}

// ---------- 卡牌 tooltip 预览 + 悬浮栏拖动 ----------
const cardImgCache = {}
function showCardTip(card) {
	const tip = document.getElementById("ccn_cardtip")
	if (!tip) return
	const src = view.cardImg && view.cardImg[card]
	if (!src) {
		tip.innerHTML = '<div class="tip-empty">' + card + "</div>"
		tip.style.display = "block"
		return
	}
	if (cardImgCache[src]) {
		tip.innerHTML = '<img src="' + src + '" alt="' + card + '">'
		tip.style.display = "block"
		return
	}
	// 先显示固定尺寸占位（避免图片加载导致大小突变），加载完成后再替换
	tip.innerHTML = '<div class="tip-empty">' + card + "</div>"
	tip.style.display = "block"
	const img = new Image()
	img.onload = () => {
		cardImgCache[src] = true
		if (tip) tip.innerHTML = '<img src="' + src + '" alt="' + card + '">'
	}
	img.onerror = () => { if (tip) tip.innerHTML = '<div class="tip-empty">' + card + "</div>" }
	img.src = src
}
function hideCardTip() {
	const tip = document.getElementById("ccn_cardtip")
	if (tip) tip.style.display = "none"
}
// 移动端长按放大预览是否正打开（打开时第一次点击只关闭预览，不触发打牌/选格）
function cardTipOpen() {
	const tip = document.getElementById("ccn_cardtip")
	return !!(IS_MOBILE && tip && tip.style.display === "block")
}
function enableDrag() {
	const bar = document.getElementById("ccn_bar")
	if (!bar || bar.dataset.drag) return
	bar.dataset.drag = "1"
	// 移动端不启用整栏拖动：手牌区需要横向滑动，若触摸落在卡片间隙会变成"拖整栏"，
	// 手势被抢走（滑不动）且栏体被拖离原位后卡在屏幕其他位置（卡住/点不到）。
	if (IS_MOBILE) {
		bar.style.left = ""
		bar.style.top = ""
		bar.style.bottom = ""
		bar.style.transform = ""
		return
	}
	let drag = null
	bar.addEventListener("mousedown", e => {
		if (e.target.closest && e.target.closest("img")) return   // 卡片不拖动
		const rect = bar.getBoundingClientRect()
		drag = { sx: e.clientX, sy: e.clientY, left: rect.left, top: rect.top, moved: false }
		bar.classList.add("dragging")
		e.preventDefault()
	})
	document.addEventListener("mousemove", e => {
		if (!drag) return
		const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy
		if (!drag.moved && Math.hypot(dx, dy) < 5) return
		drag.moved = true
		// 用 transform 拖动（GPU 流畅），left/top 归零后 translate 到视口坐标
		bar.style.left = "0px"
		bar.style.top = "0px"
		bar.style.bottom = "auto"
		bar.style.transform = "translate3d(" + (drag.left + dx) + "px," + (drag.top + dy) + "px,0)"
	})
	document.addEventListener("mouseup", () => {
		if (drag && drag.moved) {
			// 已拖动：抑制随后的 click（避免误触发打牌/选格）
			bar.dataset.suppress = "1"
			setTimeout(() => { delete bar.dataset.suppress }, 0)
		}
		drag = null
		bar.classList.remove("dragging")
	})
	// 触摸拖动（移动端）：touchstart 记录 / touchmove 移动（阻止页面滚动）/ touchend 结束
	bar.addEventListener("touchstart", e => {
		if (e.target.closest && e.target.closest("img")) return   // 卡片不拖动（长按放大优先）
		const t = e.touches[0]
		if (!t) return
		const rect = bar.getBoundingClientRect()
		drag = { sx: t.clientX, sy: t.clientY, left: rect.left, top: rect.top, moved: false }
		bar.classList.add("dragging")
	}, { passive: true })
	bar.addEventListener("touchmove", e => {
		if (!drag) return
		const t = e.touches[0]
		if (!t) return
		const dx = t.clientX - drag.sx, dy = t.clientY - drag.sy
		if (!drag.moved && Math.hypot(dx, dy) < 5) return
		drag.moved = true
		e.preventDefault()   // 拖动中阻止页面滚动/缩放手势
		bar.style.left = "0px"
		bar.style.top = "0px"
		bar.style.bottom = "auto"
		bar.style.transform = "translate3d(" + (drag.left + dx) + "px," + (drag.top + dy) + "px,0)"
	}, { passive: false })
	bar.addEventListener("touchend", () => {
		if (drag && drag.moved) {
			bar.dataset.suppress = "1"
			setTimeout(() => { delete bar.dataset.suppress }, 0)
		}
		drag = null
		bar.classList.remove("dragging")
	})
	bar.addEventListener("touchcancel", () => {
		drag = null
		bar.classList.remove("dragging")
	})
}

// ---------- 移动端适配（仅 IS_MOBILE 时启用） ----------
// 侧边栏开关：复用框架自带的日志按钮（log_button / toggle_log），不新增按钮；
// 仅移动端默认收起侧栏为地图腾空间，并支持轻点地图空白处收起
function setupMobileSidebar() {
	const aside = document.querySelector("aside")
	if (aside && !aside.hidden) aside.hidden = true
	let tapT0 = 0
	document.querySelector("main").addEventListener("touchstart", function () { tapT0 = Date.now() }, { passive: true })
	document.querySelector("main").addEventListener("touchend", function (ev) {
		if (!aside.hidden && Date.now() - tapT0 < 200 && ev.target && ev.target.closest && !ev.target.closest("svg polygon,svg g[data-unit]")) {
			aside.hidden = true   // 轻点地图空白收起侧栏（拖动不算：仅 <200ms）
		}
	}, { passive: true })
}
// 按住卡牌放大（手牌/日志卡名）：按住 450ms 显示放大预览，抬起后保留，点其他地方关闭；
// 手指小幅抖动（<12px）不取消；横向滑动手牌超过阈值才算滑动。
// 长按后只吞掉本次抬起的合成 click（下一次 touchstart 会清除抑制），避免"点不了"
function setupMobileTouch() {
	let pressTimer = null
	let pressX = 0
	let pressY = 0
	const cancelPress = () => {
		if (pressTimer) { clearTimeout(pressTimer); pressTimer = null }
	}
	const onMove = ev => {
		if (!pressTimer) return
		const p = ev.touches && ev.touches[0]
		if (!p) return
		if (Math.hypot(p.clientX - pressX, p.clientY - pressY) > 12) cancelPress()
	}
	document.addEventListener("touchstart", function (ev) {
		suppressTap = false   // 新手势开始：清掉上一手势遗留的 click 抑制，避免上一次长按后"点不了"
		const t = ev.target
		if (!t || !t.closest) return
		let card = null
		const logCard = t.closest(".ccn_log_card")
		const img = logCard ? null : t.closest(".ccn_card_img")
		if (logCard) card = logCard.getAttribute("data-card")
		else if (img) card = img.dataset.card || img.title || img.alt || ""
		if (!card) return
		const p = ev.touches && ev.touches[0]
		if (!p) return
		pressX = p.clientX
		pressY = p.clientY
		cancelPress()
		pressTimer = setTimeout(function () {
			pressTimer = null
			showCardTip(card)
			suppressTap = true   // 只吞掉本次抬起产生的合成 click
		}, 450)
	}, { passive: true })
	document.addEventListener("touchmove", onMove, { passive: true })
	document.addEventListener("touchend", function () {
		cancelPress()   // 抬起后保留预览：点其他位置时在 click 里收起
	}, { passive: true })
	document.addEventListener("touchcancel", function () {
		cancelPress()
		hideCardTip()
	}, { passive: true })
	// 长按卡图不弹系统菜单（保存图片/选择文字），否则会打断触摸序列导致长按失效
	document.addEventListener("contextmenu", function (ev) {
		const t = ev.target
		if (t && t.closest && t.closest("#ccn_bar, .ccn_log_card, #ccn_cardtip")) ev.preventDefault()
	}, { passive: false })
	// 双击地图空白处：切换缩放（框架 toggle_zoom）。
	// 点在可操作元素（格子/算子/卡片/按钮/侧栏）上不触发，避免连续点选时误缩放
	let lastTap = 0
	document.addEventListener("touchend", function (ev) {
		const t = ev.target
		if (t && t.closest && (t.closest(".ccn_card_img") || t.closest("[data-hex]") || t.closest("[data-unit]") || t.closest("#toolbar") || t.closest("#actions") || t.closest("#ccn_bar") || t.closest("aside") || t.closest("header"))) { lastTap = 0; return }
		const now = Date.now()
		if (now - lastTap < 300) {
			lastTap = 0
			if (typeof toggle_zoom === "function") { toggle_zoom(); suppressTap = true }
		} else lastTap = now
	}, { passive: true })
}
function setupMobile() {
	if (!IS_MOBILE) return
	document.body.classList.add("ccn-mobile")
	setupMobileSidebar()
	setupMobileTouch()
}

// ---------- RTT 钩子 ----------
function on_init(scenario, options, static_view) {
	// 手牌/状态栏：悬浮在屏幕底部（参考 paths-of-glory 的卡牌区布局）
	const main = document.querySelector("main")
	if (main && !document.getElementById("ccn_bar")) {
		const box = document.createElement("div")
		box.id = "ccn_bar"
		box.innerHTML = '<div id="ccn_status"></div><div id="ccn_hand"></div>'
		main.parentNode.insertBefore(box, main)
	}
	// 战斗记录已并入侧边栏（#ccn_combatlog，见 play.html）——不再创建地图中央浮层
	// 卡牌放大预览 tip
	if (!document.getElementById("ccn_cardtip")) {
		const tip = document.createElement("div")
		tip.id = "ccn_cardtip"
		document.body.appendChild(tip)
	}
	enableDrag()
	setupMobile()   // 仅移动端：侧边栏开关 / 长按卡牌放大 / 双击缩放
	// 点击事件（事件委托到 svg）
	document.addEventListener("click", ev => {
		if (suppressTap) { suppressTap = false; return }   // 移动端长按/双击后的合成 click 抑制
		const bar = document.getElementById("ccn_bar")
		if (bar && bar.dataset.suppress) { delete bar.dataset.suppress; return }
		// 移动端：长按打开的放大预览还在时，第一次点击只关闭预览（避免想关预览却误打牌/误选格）
		const tipEl = document.getElementById("ccn_cardtip")
		if (IS_MOBILE && tipEl && tipEl.style.display === "block") { hideCardTip(); return }
		// 任何点击都收起卡牌放大预览（失效的 mouseleave / 移动端残留）
		hideCardTip()
		const unitEl = ev.target && ev.target.closest ? ev.target.closest("[data-unit]") : null
		if (unitEl) {
			ev.stopPropagation()
			unitClicked(unitEl.getAttribute("data-unit"))
			return
		}
		const hexEl = ev.target && ev.target.closest ? ev.target.closest("[data-hex]") : null
		if (hexEl) {
			ev.stopPropagation()
			hexClicked(hexEl.getAttribute("data-hex"))
		}
	})
	// 日志卡名 hover → 显示卡图（事件委托；移动端用长按，避免触摸合成 mouseover 误弹）
	document.addEventListener("mouseover", ev => {
		if (IS_MOBILE) return
		const el = ev.target && ev.target.closest ? ev.target.closest(".ccn_log_card") : null
		if (el) showCardTip(el.getAttribute("data-card"))
	})
	document.addEventListener("mouseout", ev => {
		if (IS_MOBILE) return
		if (ev.target && ev.target.closest && ev.target.closest(".ccn_log_card")) hideCardTip()
	})
	// 读取显示偏好（分区/算子显示）
	if (localStorage.getItem("ccn_show_zones") === "1") showZones = true
	if (localStorage.getItem("ccn_show_units") === "0") showUnits = false
	if (localStorage.getItem("ccn_show_squaretrack") === "1") showSquareTrack = true
	if (typeof on_update === "function") on_update()
}

function on_update() {
	if (typeof view === "undefined" || !view) return
	if (!view.tiles || view.tiles.length === 0) return
	// 行动方色带（法国=蓝、反法=红）——顶栏/侧边栏按当前行动方着色
	document.body.classList.toggle("ccn-french-turn", view.active === "French")
	document.body.classList.toggle("ccn-coalition-turn", view.active === "Coalition")
	// 视角切换（法军⇄联军）时强制重渲染地图，避免 hexCenters 用旧视角坐标导致算子错位/不显示
	const isFlipped = !!(view && view.flipped)
	if (!mapRendered || currentFlip !== isFlipped) {
		currentFlip = isFlipped
		mapRendered = false
	}
	if (!mapRendered) {
		renderMap()
	}
	// 每次更新都渲染单位（含首次地图渲染后）
	renderUnits()
	renderUI()
	renderSquareTrack()
	apply_square_track()
}

// 骰面字符 → face（与战斗记录/弹窗同一套 DICE_FACE + diceSVG）
const LOG_DIE_CHAR = { "步": "infantry", "骑": "cavalry", "炮": "artillery", "旗": "flag", "刃": "sabre" }
// 渲染一行日志：转义 + 行末骰面串换成统一的 SVG 骰子 + 卡名 hover
function renderLogLine(line) {
	let out = esc_html(line)
	// 行末的骰面串（如 "…）: 旗旗旗旗"）→ 统一样式的 SVG 骰子
	out = out.replace(/([:：])\s*([步骑炮旗刃]+)\s*$/, function (m, sep, seq) {
		return sep + '<span class="ccn-log-dice">' + seq.split("").map(ch => {
			return diceSVG(LOG_DIE_CHAR[ch] || "infantry", false)
		}).join("") + "</span>"
	})
	// 卡名（「XX」）→ hover 显示卡图
	return out.replace(/「([^」]+)」/g, function (m, name) {
		return '<span class="ccn_log_card" data-card="' + name + '">「' + name + "」</span>"
	})
}

function on_log(text, i) {
	const s = String(text)
	const d = document.createElement("div")
	// 回合/行动分隔标题（服务端以「━ 第 N 回合 · XX ━」开头）
	if (/^━/.test(s.trim())) {
		d.className = "ccn-log-turn" + (/·\s*联军/.test(s) ? " co" : (/\·\s*法军/.test(s) ? " fr" : ""))
		d.textContent = s
		return d
	}
	// 战斗块（一次攻击合并，含换行）→ 卡片样式；单条 → 普通行
	if (s.indexOf("\n") >= 0) d.className = "ccn-log-combat"
	else {
		// 按玩家着色：行内出现「法军」→ 法国（蓝），「联军」→ 反法（红）
		d.className = "ccn-log-line" + (/联军/.test(s) ? " co" : (/法军/.test(s) ? " fr" : ""))
	}
	// 逐行渲染（骰子统一 SVG 样式 + 卡名 hover + 换行 <br>）
	d.innerHTML = s.split("\n").map(renderLogLine).join("<br>")
	// 直接在生成时绑定 hover（不依赖 on_init 的事件委托）
	;[].forEach.call(d.querySelectorAll(".ccn_log_card"), el => {
		el.onmouseenter = () => showCardTip(el.getAttribute("data-card"))
		el.onmouseleave = hideCardTip
	})
	return d
}

// RTT 用 innerHTML 渲染 on_prompt 返回值，必须返回 HTML 字符串
function on_prompt(text) {
	return esc_html(text)
}
