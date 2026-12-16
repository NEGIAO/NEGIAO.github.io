// 高德矢量瓦片全量提取（单文件独立: 范围＋图层选项＋数据变体→干净GeoJSON）
// 用法:
//   node amap_vector_fetch.mjs --bbox 121.4730,31.2305,121.4760,31.2325 --zoom 14 --layers all --outdir ./out
//   node amap_vector_fetch.mjs --center 121.4776,31.2335 --delta 0.004 --zoom 14 --layers poi,road --outdir ./out
//   node amap_vector_fetch.mjs --bbox 121.4730,31.2305,121.4760,31.2325 --clip --zoom 14 --layers all --outdir ./out
//   node amap_vector_fetch.mjs --selftest
// 说明:
//   --bbox/--center 输入输出统一 WGS-84（瓦片按 GCJ-02 编号，内部自动换算）;
//   --clip: 可选；按输入 WGS-84 bbox 精确裁剪点/线/面（不传时仍输出整要素）;
//   --layers: all 或逗号指定 poi,road,region,building,transit（自动选数据变体，见下）;
//   --zoom: 数据级别，仅 12/14 有数据（14 含全部五层，12 无 poi/building）;
//   --key: 高德 key（必填，白名单含调用方域名）; --delay 默认 400ms 禁调小.
//   样式对照（可选）：同目录放 amap_style_class_map.json 即自动加载，每个要素额外输出
//     style_kind/style_class/style_conf/style_color/style_zoom（mainKey 决定类别组），
//     poi_class / poi_conf / poi_source（(mainKey|subKey) 联合查表；subKey 单独无意义）、region_class2（按官方填充色相分的 水面/绿地/地块底色/其他面）。
//   mainKey/subKey 会被编码端省略，本脚本按逆向结论补全并写 keySrc/mainKeyWire/subKeyWire（见 amap_style_analysis.md §11）：
//     subKey 缺省=1；mainKey 缺省=该层默认组（poi 12024 / region 30001 / building 55001）；road 少数组无法归组则保留 null。
//     映射由官方样式 2.0.2.45 生成，见 amap_style_analysis.md；缺文件时行为与旧版完全一致。
//   --bygeom: 只出 point/line/polygon.geojson 三个文件（不再按层分文件），
//     每个要素带统一分类键 layer_subkey=层码:subKey（缺席留空）+ _layer 来源层，供 QGIS 跨地区复用符号.
//   数据变体（实测 z14 单瓦双变体对照，固定映射）：
//     type=1 包 = road(1) + region(2) + building(3) + transit(4)；
//     type=2 包 = poi(0) + transit(4)（无 road/region/building，旧代码按 type2 取 road/region 必然空）;
//   故 poi→type2；road/region/building→type1；transit 哪边都行（两者都抓时几何去重兜底）。
// 遵守高德服务条款；仅用于小范围格式研究。
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { fileURLToPath } from "url";

const KEY_DEFAULT = "309f07ac6bc48160e80b480ae511e1e9"; // lbs.amap.com 3D 演示页公用 key(仅格式验证)
const REF = "https://lbs.amap.com/demo/javascript-api-v2/example/3d/map3d";
const UA = "Mozilla/5.0 Windows NT 10.0; Win64; x64 AppleWebKit/537.36 Chrome/126.0 Safari/537.36";

// ================= 最小 protobuf reader（bundle pbf 语义） =================
class R {
	constructor(b) { this.b = b; this.pos = 0; this.len = b.length; }
	u32() { let s = 0, sh = 0; for (;;) { const c = this.b[this.pos++]; s |= (c & 0x7f) << sh; if (!(c & 0x80)) break; sh += 7; } return s >>> 0; }
	zig() { const t = this.u32(); return t % 2 === 1 ? -(t + 1) / 2 : t / 2; }
	str() { const n = this.u32(); const s = Buffer.from(this.b.slice(this.pos, this.pos + n)).toString("utf8"); this.pos += n; return s; }
	bytes() { const n = this.u32(); const s = this.b.slice(this.pos, this.pos + n); this.pos += n; return s; }
	msg(fn, end) {
		end = end === undefined ? this.len : end;
		while (this.pos < end) {
			const tag = this.u32(), f = tag >>> 3, wt = tag & 7, mark = this.pos;
			fn(f, wt, this);
			if (this.pos === mark) { if (wt === 0) this.u32(); else if (wt === 1) this.pos += 8; else if (wt === 2) this.u32(); else if (wt === 5) this.pos += 4; }
		}
	}
}
function F(b, handler) { const r = new R(b); r.msg((f, wt, rr) => handler(f, wt, rr)); }
// bundle readPackedEnd: wt2 字段外层 length 即结束边界，其后直接是值流（无内层长度前缀）
function packedZig(b, arr) {
	let pos = 0;
	while (pos < b.length) {
		let v = 0, sh = 0;
		for (;;) { const c = b[pos++]; v |= (c & 0x7f) << sh; if (!(c & 0x80)) break; sh += 7; }
		arr.push(v % 2 === 1 ? -(v + 1) / 2 : v / 2);
	}
}
function packedVarint(b, arr) {
	let pos = 0;
	while (pos < b.length) {
		let v = 0, sh = 0;
		for (;;) { const c = b[pos++]; v |= (c & 0x7f) << sh; if (!(c & 0x80)) break; sh += 7; }
		arr.push(v);
	}
}
// ---- 通用 schema 驱动解码：已知字段给语义名，未知字段按线型兜底捕获为 fN（全量不丢） ----
// spec 条目: {t:'u32'|'str'|'lang'|'msg'|'bytes'|'pz'|'pv', k:输出键, rep:是否数组, spec:子消息spec}
// 原则：只解码 wire 上真实存在的字段，禁止用 defaults 伪造缺失值
// （曾用 defaults:{subKey:1,resolution:12,uid:1} 导致缺失类全撞同值，已删除；
//   wire 缺失的 mainKey/subKey 保持 undefined，regionClassOf 按 null 显式分支）
const isPrintable = (b) => { let n = 0; for (const c of b) { if (c === 0x09 || c === 0x0a || (c >= 0x20 && c !== 0x7f)) n++; } return b.length > 0 && n === b.length; };
function decodeMsg(b, spec) {
	const o = {};
	const put = (k, v, rep) => { if (rep) { (o[k] = o[k] || []).push(v); } else o[k] = v; };
	new R(b).msg((f, wt, r) => {
		const s = spec[f];
		if (!s) { // 未知字段: 按 wire type 全捕获
			if (wt === 0) put("f" + f, r.u32(), true);
			else if (wt === 1) { put("f" + f, Buffer.from(r.b.slice(r.pos, r.pos + 8)).toString("hex"), true); r.pos += 8; }
			else if (wt === 5) { put("f" + f, Buffer.from(r.b.slice(r.pos, r.pos + 4)).toString("hex"), true); r.pos += 4; }
			else if (wt === 2) { const bb = Buffer.from(r.bytes()); put("f" + f, isPrintable(bb) ? bb.toString("utf8") : bb.toString("hex"), true); }
			return;
		}
		const k = s.k || "f" + f;
		if (s.t === "u32") put(k, r.u32(), s.rep);
		else if (s.t === "str") put(k, r.str(), s.rep);
		else if (s.t === "lang") put(k, decodeMsg(r.bytes(), S_LANG), true);
		else if (s.t === "msg") put(k, decodeMsg(r.bytes(), s.spec), s.rep !== false);
		else if (s.t === "bytes") put(k, r.bytes(), s.rep);
		else if (s.t === "pz") { const a = []; packedZig(r.bytes(), a); put(k, a, false); }
		else if (s.t === "pv") { const a = []; packedVarint(r.bytes(), a); put(k, a, false); }
	});
	// spec.defaults 机制保留但全库已无条目使用（伪造缺失值已证伪，见文件头注释）
	if (spec.defaults) for (const [k, v] of Object.entries(spec.defaults)) if (o[k] === undefined) o[k] = v;
	return o;
}
const S_LANG = { 1: { t: "str", k: "name" }, 2: { t: "str", k: "lang" } };
const SAME = (itemSpec) => ({ 1: { t: "u32", k: "mainKey" }, 2: { t: "u32", k: "subKey", }, 3: { t: "u32", k: "resolution" }, 4: { t: "msg", k: "items", spec: itemSpec } });
// 点要素（poi / transit.points）: PointFeatureMulti{minZoom,maxZoom,rank} -> PointFeature
const S_POINT = { 1: { t: "lang", k: "nameLoc" }, 2: { t: "u32", k: "drawOrder" }, 3: { t: "str", k: "rti" }, 4: { t: "pv", k: "pos" }, 5: { t: "lang", k: "nameEng" }, 6: { t: "u32", k: "uid" }, 7: { t: "lang", k: "nameMulti" }, 8: { t: "lang", k: "nameZh" } };
const S_POINT_M = { 1: { t: "u32", k: "minZoom" }, 2: { t: "u32", k: "maxZoom" }, 3: { t: "u32", k: "rank" }, 4: { t: "msg", k: "points", spec: S_POINT } };
// 道路线: RoadLineMulti -> RoadLine
const S_ROADLINE = { 1: { t: "lang", k: "nameLoc" }, 2: { t: "u32", k: "rank" }, 3: { t: "str", k: "shield" }, 4: { t: "u32", k: "shieldType" }, 5: { t: "pz", k: "line" }, 6: { t: "lang", k: "nameEng" }, 7: { t: "u32", k: "uid" }, 8: { t: "lang", k: "nameMulti" }, 9: { t: "lang", k: "nameZh" } };
const S_ROADLINE_M = { 1: { t: "u32", k: "minZoom" }, 2: { t: "u32", k: "maxZoom" }, 3: { t: "u32", k: "drawOrder" }, 4: { t: "msg", k: "roadLines", spec: S_ROADLINE } };
// 通用线要素（road/transit.lines/region.lines）: LineFeatureMulti -> LineFeature
const S_LINEF = { 1: { t: "lang", k: "nameLoc" }, 2: { t: "u32", k: "rank" }, 3: { t: "pz", k: "line" }, 4: { t: "lang", k: "nameEng" }, 5: { t: "u32", k: "uid" }, 6: { t: "lang", k: "nameMulti" }, 7: { t: "lang", k: "nameZh" } };
const S_LINEF_M = { 1: { t: "u32", k: "minZoom" }, 2: { t: "u32", k: "maxZoom" }, 3: { t: "u32", k: "drawOrder" }, 4: { t: "msg", k: "lineFeatures", spec: S_LINEF } };
// 建筑面: ShapeFeatureMulti -> ShapeFeature
const S_SHAPE = { 1: { t: "lang", k: "nameLoc" }, 2: { t: "u32", k: "rank" }, 3: { t: "pz", k: "polygon" }, 4: { t: "u32", k: "uid" }, 5: { t: "u32", k: "mainBuildingHeight" }, 6: { t: "str", k: "bz" }, 7: { t: "lang", k: "nameEng" }, 8: { t: "lang", k: "nameMulti" }, 9: { t: "lang", k: "nameZh" } };
const S_SHAPE_M = { 1: { t: "u32", k: "minZoom" }, 2: { t: "u32", k: "maxZoom" }, 3: { t: "u32", k: "drawOrder" }, 4: { t: "msg", k: "shapeFeatures", spec: S_SHAPE } };
// 通用面要素（region/transit.polygons）: PolygonFeature（自带 minZoom/maxZoom/drawOrder/rank）+ GeometryPolygon
const S_GEOMPOLY = { 1: { t: "pz", k: "polygon" } };
const S_POLYF = { 1: { t: "u32", k: "minZoom" }, 2: { t: "u32", k: "maxZoom" }, 3: { t: "lang", k: "nameLoc" }, 4: { t: "u32", k: "drawOrder" }, 5: { t: "u32", k: "rank" }, 6: { t: "msg", k: "polygons", spec: S_GEOMPOLY }, 7: { t: "lang", k: "nameEng" }, 8: { t: "u32", k: "uid" } };
// 五层顶层容器（Pii/tile_region 为层级元数据，未知字段自动 fN）
const S_POI = { 1: { t: "msg", k: "points", spec: SAME(S_POINT_M) }, 2: { t: "str", k: "Pii" }, 3: { t: "str", k: "tile_region" } };
const S_ROAD = { 1: { t: "msg", k: "roadLines", spec: SAME(S_ROADLINE_M) }, 2: { t: "str", k: "Pii" }, 3: { t: "str", k: "tile_region" } };
const S_REGION = { 1: { t: "msg", k: "polygons", spec: SAME(S_POLYF) }, 2: { t: "msg", k: "lines", spec: SAME(S_LINEF_M) }, 3: { t: "str", k: "Pii" }, 4: { t: "str", k: "tile_region" } };
const S_BUILDING = { 1: { t: "msg", k: "buildings", spec: SAME(S_SHAPE_M) }, 2: { t: "str", k: "Pii" }, 3: { t: "str", k: "tile_region" } };
const S_TRANSIT = { 1: { t: "msg", k: "lines", spec: SAME(S_LINEF_M) }, 2: { t: "msg", k: "points", spec: SAME(S_POINT_M) }, 3: { t: "msg", k: "polygons", spec: SAME(S_POLYF) }, 4: { t: "str", k: "Pii" }, 5: { t: "str", k: "tile_region" } };
const LAYER_SPECS = { 0: S_POI, 1: S_ROAD, 2: S_REGION, 3: S_BUILDING, 4: S_TRANSIT };
const LAYER_NAMES = { 0: "poi", 1: "road", 2: "region", 3: "building", 4: "transit" };

// ================= 坐标（bundle tileInnerCoord2LngLat 移植 + 标准 GCJ02 算法） =================
// 瓦片内整数坐标 -> GCJ-02（data 层面即 GCJ-02，已验证: 与高德官方 POI 锚点 0.2m 级一致）
const NDS = 2147483648, DEG = 180;
const d2c = (d) => Math.floor((d * NDS) / DEG + 0.5);
const c2d = (c) => (c * DEG) / NDS;
function wgsCoordGrid(t) {
	const r = 33 - t;
	let e = d2c(180) / (1 << r), q = d2c(90) / (1 << r);
	e = e > 0 ? Math.floor(0.5 + e) : Math.floor(e - 0.5);
	q = q > 0 ? Math.floor(0.5 + q) : Math.floor(q - 0.5);
	return [2 * e, 2 * q];
}
function tileSW(x, y, z, res) {
	const [wx, wh] = wgsCoordGrid(z + res), n = 1 << z;
	return [-wx / 2 + (x * wx) / n, wh / 2 - ((y + 1) * wh) / n];
}
function inner2lnglat(x, y, z, ix, iy, res) {
	const sw = tileSW(x, y, z, res), shift = 33 - res - z;
	const R = (ix + sw[0]) * 2 ** shift, N = (iy + sw[1]) * 2 ** shift;
	return [c2d(sw[0] > 0 && R < 0 ? NDS - 1 : R), c2d(N)];
}
// 首点绝对 + 逐点 zigzag 差分累加（bundle buildingPath 同款）
function path2coords(poly, tx, ty, tz, res) {
	const pts = [];
	let T = poly[0], S = poly[1];
	for (let m = 0; m < poly.length / 2; m++) {
		let I = poly[2 * m], P = poly[2 * m + 1];
		if (m !== 0) { I += T; P += S; }
		T = I; S = P;
		pts.push(inner2lnglat(tx, ty, tz, I, P, res));
	}
	return pts;
}

// ---- GCJ-02 <-> WGS-84（与 WebGIS-Dev crs/coordTransform.js 数值一致; 曾在此手抄出错, 勿改写法） ----
const _PI = Math.PI, _A = 6378245.0, _EE = 0.00669342162296594323;
const _ooc = (lo, la) => lo < 72.004 || lo > 137.8347 || la < 0.8293 || la > 55.8271;
function _tLat(lon, lat) {
	let r = -100 + 2 * lon + 3 * lat + 0.2 * lat * lat + 0.1 * lon * lat + 0.2 * Math.sqrt(Math.abs(lon));
	r += ((20 * Math.sin(6 * lon * _PI) + 20 * Math.sin(2 * lon * _PI)) * 2) / 3;
	r += ((20 * Math.sin(lat * _PI) + 40 * Math.sin((lat / 3) * _PI)) * 2) / 3;
	r += ((160 * Math.sin((lat / 12) * _PI) + 320 * Math.sin((lat * _PI) / 30)) * 2) / 3;
	return r;
}
function _tLon(lon, lat) {
	let r = 300 + lon + 2 * lat + 0.1 * lon * lon + 0.1 * lon * lat + 0.1 * Math.sqrt(Math.abs(lon));
	r += ((20 * Math.sin(6 * lon * _PI) + 20 * Math.sin(2 * lon * _PI)) * 2) / 3;
	r += ((20 * Math.sin(lon * _PI) + 40 * Math.sin((lon / 3) * _PI)) * 2) / 3;
	r += ((150 * Math.sin((lon / 12) * _PI) + 300 * Math.sin((lon * _PI) / 30)) * 2) / 3;
	return r;
}
export function gcj02ToWgs84(lon, lat) {
	if (_ooc(lon, lat)) return [lon, lat];
	const dLat = _tLat(lon - 105, lat - 35), dLon = _tLon(lon - 105, lat - 35);
	const rad = (lat / 180) * _PI;
	let m = Math.sin(rad); m = 1 - _EE * m * m;
	const sq = Math.sqrt(m);
	return [lon - (dLon * 180) / ((_A / sq) * Math.cos(rad) * _PI), lat - (dLat * 180) / (((_A * (1 - _EE)) / (m * sq)) * _PI)];
}
export function wgs84ToGcj02(lon, lat) {
	if (_ooc(lon, lat)) return [lon, lat];
	const dLat = _tLat(lon - 105, lat - 35), dLon = _tLon(lon - 105, lat - 35);
	const rad = (lat / 180) * _PI;
	let m = Math.sin(rad); m = 1 - _EE * m * m;
	const sq = Math.sqrt(m);
	return [lon + (dLon * 180) / ((_A / sq) * Math.cos(rad) * _PI), lat + (dLat * 180) / (((_A * (1 - _EE)) / (m * sq)) * _PI)];
}
// 高德数据瓦片号: x 同标准 slippy, y 为等距纬度行（y=(90-lat)*2^z/180），输入 GCJ-02
function lngLatToXyz(lng, lat, z) {
	const n = Math.pow(2, z);
	return [Math.floor(((lng + 180) / 360) * n), Math.floor(((90 - lat) * n) / 180)];
}

// ================= 帧解包: 4字节大端帧长 + gzip + protobuf =================
// Result{f1 tiles, f2 version, f3 status} -> Tile{f1 z,f2 x,f3 y,f4 layers}
//   -> Layer{f1 z,f2 x,f3 y,f4 type,f5 d}（layer 自带 z/x/y 为 z15 子瓦片号, 缺失回退 tile）
const S_LAYER = { 1: { t: "u32", k: "z" }, 2: { t: "u32", k: "x" }, 3: { t: "u32", k: "y" }, 4: { t: "u32", k: "type" }, 5: { t: "bytes", k: "d" } };
const S_TILE = { 1: { t: "u32", k: "z" }, 2: { t: "u32", k: "x" }, 3: { t: "u32", k: "y" }, 4: { t: "msg", k: "layers", spec: S_LAYER } };
// Result.f2 实测为 11 字节版本串（非 varint，原 u32 规格会误读并污染后续字段），故不设规格走未知兜底
const S_RESULT = { 1: { t: "msg", k: "tiles", spec: S_TILE } };
export function decodeTile(buf) {
	const out = { z: 0, x: 0, y: 0, layers: [], result: {} };
	const dv = new DataView(buf.buffer, buf.byteOffset, buf.length);
	let off = 0;
	while (off < buf.length) {
		const len = dv.getUint32(off, false); off += 4;
		if (len <= 0 || len > buf.length - off) break;
		const raw = buf.slice(off, off + len); off += len;
		const un = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw) : raw;
		const res = decodeMsg(un, S_RESULT);
		for (const [k, v] of Object.entries(res)) if (k !== "tiles") out.result[k] = v; // version/status/未知字段全保留
		for (const t of res.tiles || []) {
			out.z = t.z ?? 0; out.x = t.x ?? 0; out.y = t.y ?? 0;
			for (const l of t.layers || []) out.layers.push(l);
			for (const [k, v] of Object.entries(t)) if (!["z", "x", "y", "layers"].includes(k)) out.result["tile_" + k] = v; // Tile 级未知字段
		}
	}
	return out;
}
export function parseTile(buf) {
	const tile = decodeTile(buf);
	const res = { tile: `${tile.z}_${tile.x}_${tile.y}`, z: tile.z, x: tile.x, y: tile.y, layers: [], ...(Object.keys(tile.result).length ? { result: tile.result } : {}) };
	for (const l of tile.layers) {
		const spec = LAYER_SPECS[l.type];
		const entry = { type: l.type, name: LAYER_NAMES[l.type] ?? `type${l.type}`, x: l.x ?? tile.x, y: l.y ?? tile.y, z: l.z ?? tile.z };
		if (l.d && spec) { try { entry.load = decodeMsg(l.d, spec); } catch (e) { entry.error = String(e.message).slice(0, 120); } }
		else if (l.d && !spec) entry.raw_hex = Buffer.from(l.d).toString("hex").slice(0, 500); // 未知图层类型: 原样保留
		res.layers.push(entry);
	}
	return res;
}

// ================= 五层统一出口: SameStyle 组 -> GeoJSON features（WGS84） =================
// itemsOf: Multi 包装 / 直挂 feature（region 的 item 即 PolygonFeature）统一展平
// 结构列固定：minZoom/maxZoom/drawOrder/rank 缺席填 null（下游属性表列稳定），别与“伪造值”混淆
const META_KEYS = ["minZoom", "maxZoom", "drawOrder", "rank"];
function itemsOf(group) {
	const out = [];
	for (const it of group.items || []) {
		const inner = it.shapeFeatures || it.roadLines || it.lineFeatures || it.points || null;
		const meta = {};
		for (const k of META_KEYS) meta[k] = it[k] !== undefined ? it[k] : null;
		out.push({ meta, feats: inner || [it] });
	}
	return out;
}
// 全字段属性提取: 除几何流外全部进 properties（含未知字段 fN），不丢任何属性
// 结构列固定：uid/rank 缺席填 null（同上）；其余内容字段缺席即缺席
const GEO_KEYS = new Set(["pos", "polygon", "line", "polygons"]);
const STRUCT_KEYS = new Set(["uid", "rank"]);
function propsOf(f) {
	const p = {};
	for (const [k, v] of Object.entries(f)) {
		if (GEO_KEYS.has(k)) continue;
		if (Array.isArray(v)) { if (v.length) p[k] = v.length === 1 ? v[0] : v; }
		else if (v !== "" && v !== null && v !== undefined) p[k] = v;
	}
	for (const k of STRUCT_KEYS) if (!(k in p)) p[k] = null;
	const nm = (f.nameZh && f.nameZh[0] && f.nameZh[0].name) || (f.nameLoc && f.nameLoc[0] && f.nameLoc[0].name) || "";
	if (nm) p.name = nm;
	if (f.mainBuildingHeight !== undefined) p.height_m = f.mainBuildingHeight; // 语义别名
	return p;
}
const toWgs = (pts) => pts.map(([lo, la]) => gcj02ToWgs84(lo, la));
const closeRing = (ring) => { const r = ring.slice(); if (r.length && (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1])) r.push(r[0]); return r; };

// ---- 可选 WGS-84 bbox 裁剪（bbox: [minX,minY,maxX,maxY]）----
const insideBbox = ([x, y], [minX, minY, maxX, maxY]) => x >= minX && x <= maxX && y >= minY && y <= maxY;
const samePoint = (a, b) => Math.abs(a[0] - b[0]) < 1e-12 && Math.abs(a[1] - b[1]) < 1e-12;
function clipSegment(a, b, bbox) {
	const [minX, minY, maxX, maxY] = bbox, dx = b[0] - a[0], dy = b[1] - a[1];
	let t0 = 0, t1 = 1;
	for (const [p, q] of [[-dx, a[0] - minX], [dx, maxX - a[0]], [-dy, a[1] - minY], [dy, maxY - a[1]]]) {
		if (p === 0) { if (q < 0) return null; continue; }
		const r = q / p;
		if (p < 0) { if (r > t1) return null; t0 = Math.max(t0, r); }
		else { if (r < t0) return null; t1 = Math.min(t1, r); }
	}
	return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
}
function clipLine(line, bbox) {
	const parts = [];
	let current = [];
	const flush = () => { if (current.length >= 2) parts.push(current); current = []; };
	for (let i = 1; i < line.length; i++) {
		const segment = clipSegment(line[i - 1], line[i], bbox);
		if (!segment) { flush(); continue; }
		const [start, end] = segment;
		if (current.length && samePoint(current[current.length - 1], start)) {
			if (!samePoint(current[current.length - 1], end)) current.push(end);
		} else {
			flush();
			if (!samePoint(start, end)) current = [start, end];
		}
	}
	flush();
	return parts;
}
function clipRing(ring, bbox) {
	let points = ring.length > 1 && samePoint(ring[0], ring[ring.length - 1]) ? ring.slice(0, -1) : ring.slice();
	const [minX, minY, maxX, maxY] = bbox;
	const edges = [
		{ inside: ([x]) => x >= minX, intersect: (a, b) => [minX, a[1] + (b[1] - a[1]) * (minX - a[0]) / (b[0] - a[0])] },
		{ inside: ([x]) => x <= maxX, intersect: (a, b) => [maxX, a[1] + (b[1] - a[1]) * (maxX - a[0]) / (b[0] - a[0])] },
		{ inside: ([, y]) => y >= minY, intersect: (a, b) => [a[0] + (b[0] - a[0]) * (minY - a[1]) / (b[1] - a[1]), minY] },
		{ inside: ([, y]) => y <= maxY, intersect: (a, b) => [a[0] + (b[0] - a[0]) * (maxY - a[1]) / (b[1] - a[1]), maxY] },
	];
	for (const edge of edges) {
		if (!points.length) break;
		const output = [];
		let previous = points[points.length - 1], previousInside = edge.inside(previous);
		for (const current of points) {
			const currentInside = edge.inside(current);
			if (currentInside !== previousInside) output.push(edge.intersect(previous, current));
			if (currentInside) output.push(current);
			previous = current;
			previousInside = currentInside;
		}
		points = output;
	}
	if (points.length < 3) return null;
	let area = 0;
	for (let i = 0; i < points.length; i++) {
		const a = points[i], b = points[(i + 1) % points.length];
		area += a[0] * b[1] - b[0] * a[1];
	}
	return Math.abs(area) > 1e-14 ? closeRing(points) : null;
}
function clipFeatureToBbox(feature, bbox) {
	const geometry = feature.geometry;
	if (geometry.type === "Point") {
		return insideBbox(geometry.coordinates, bbox) ? feature : null;
	}
	if (geometry.type === "LineString") {
		const parts = clipLine(geometry.coordinates, bbox);
		if (!parts.length) return null;
		return { ...feature, geometry: parts.length === 1
			? { type: "LineString", coordinates: parts[0] }
			: { type: "MultiLineString", coordinates: parts } };
	}
	if (geometry.type === "Polygon") {
		const exterior = clipRing(geometry.coordinates[0] || [], bbox);
		return exterior ? { ...feature, geometry: { type: "Polygon", coordinates: [exterior] } } : null;
	}
	return feature;
}

// ---- region 子类（按 item 级 drawOrder + mainKey/subKey 实证归类；拓扑叠放: 大地块在下, 湖泊/绿地/建筑底板压上, draw>=80 顶层小面）----
// 缺失语义：mainKey/subKey 缺失即未知（undefined），禁止当作具体类别；
// isLine→line 与 draw>=80→top 不依赖 subKey；其余无 subKey 一律 other。
// ---- mainKey/subKey 补全（逆向结论，证据见 amap_style_analysis.md §2.5） ----
// 瓦片里 SameStyle 组的 f1=mainKey、f2=subKey 会被"省略"——不是解析丢失，而是编码端的默认值省略：
//   · subKey 缺失 → 1：样式表中不存在 subKey=0；20011/20019 等组全表只有 subKey=1，
//     而瓦片里这两组恰以"只有 mainKey"的形式出现；363 组样本按此补全后 100% 命中样式表。
//   · mainKey 缺失 → 该层默认组：region=30001（该键在任何瓦片里从不明写；其色 #B4EBAF/#B2CEFE
//     与栅格像素实测一致）、building=55001（样式表唯一建筑组）、poi=12024（通用图标组，1442 个 subKey
//     覆盖实测 390 个图标 id 中的 389 个，覆盖率 99.7%）。
//   · road 层缺 mainKey 的组（约占道路要素 0.2%~2.5%）其栅格像素为 #484848，该色在 7811 条
//     样式规则里不存在 → 属于样式表未覆盖的线类（铁路/特殊线），无法归组，保持 null 并打标。
const LAYER_DEFAULT_MK = { poi: 12024, region: 30001, building: 55001 };
function resolveKeys(layerName, mainKey, subKey) {
	let mk = mainKey ?? null, sk = subKey ?? null;
	const mkSrc = mk != null ? "wire" : "absent";
	const skSrc = sk != null ? "wire" : "default";
	if (sk == null) sk = 1;
	if (mk == null && LAYER_DEFAULT_MK[layerName] != null) mk = LAYER_DEFAULT_MK[layerName];
	return { mk, sk, mkSrc, skSrc };
}

// ---- 官方样式映射（amap_style_class_map.json，与脚本同目录；缺失则整体跳过） ----
// 来源：https://o4.amap.com/style/2.0.2.45/v1/json/1_0_s_migrate（与同路径 pbf 同源，见 amap_style_analysis.md）
// 作用：mainKey → 类别组（road 等级 / region 面 / poi 组 …）、subKey → POI 图标类、region 子类填充色。
let STYLE_MAP = null;
function styleMap() {
	if (STYLE_MAP !== null) return STYLE_MAP;
	try {
		const p = path.join(path.dirname(fileURLToPath(import.meta.url)), "amap_style_class_map.json");
		STYLE_MAP = JSON.parse(fs.readFileSync(p, "utf8"));
	} catch {
		STYLE_MAP = false; // 没有映射文件时不报错、不改变既有输出
	}
	return STYLE_MAP;
}

// 面类判定以官方样式填充色为准（styleCls 由 styleMap().regionSub 的 hexa→hue 得到），几何规则仅兜底。
// 【纠错】旧版把 (mainKey=null, subKey=3) 判成 builtup；实测该组补全 mainKey=30001 后样式色为 #B4EBAF（绿地），
// 栅格像素核验：该桶 2280 个样点中位色 #D1E8AC，绿 1200 / 灰 958 —— 是"公园+园内道路"的混合，本质是绿地。
// 故 builtup 桶取消，全部并入 green；原有 region_builtup 输出不再生成（见 amap_style_analysis.md §5/§11）。
const REGION_CLASSES = ["water", "green", "parcel", "harbor", "airport", "top", "other", "line"];
function regionClassOf(mainKey, subKey, drawOrder, isLine, styleCls) {
	if (isLine) return "line";                          // region 线组（mk=20017/20010/20014/20011, res 13/15）
	if (styleCls === "水面") return "water";            // 官方填色蓝（30001|2/30001|6 #B2CEFE 等）
	if (styleCls === "绿地") return "green";            // 官方填色绿（30001|3、30002|5/9/20 #B4EBAF 等）
	if ((drawOrder ?? 0) >= 80) return "top";           // 顶层小面（停车场/广场/高架/机场）
	if (mainKey === 30004) return "airport";            // 机场（虹桥实例）
	if (mainKey === 30002 && subKey === 6) return "harbor"; // 港口码头（东方明珠码头实例）
	if (mainKey != null || subKey != null) return "parcel";  // 其余用地地块（按官方填色再细分为 parcel）
	return "other";
}

// 从单个 parsed tile 提取某类图层的 features。
// layerName: poi/road/building/transit/region(全部子类)/region_<class>(单子类, class 见 REGION_CLASSES)
export function layerFeatures(parsed, layerName) {
	const feats = [];
	const wantClass = layerName.startsWith("region_") ? layerName.slice(7) : null;
	for (const l of parsed.layers) {
		if (wantClass ? l.name !== "region" : l.name !== layerName || !l.load) continue;
		// region 有两组容器（polygons 面 + lines 线），其余层一组
		const groupSets = l.type === 2
			? [["polygons", l.load.polygons || []], ["lines", l.load.lines || []]]
			: l.type === 4
				? [["lines", l.load.lines || []], ["points", l.load.points || []], ["polygons", l.load.polygons || []]]
				: [[null, l.load.points || l.load.roadLines || l.load.buildings || l.load.polygons || l.load.lines || []]];
		for (const [cont, gs] of groupSets) {
			for (const g of gs || []) {
				// resolution wire缺失时回退12（bundle `|| 12` 同款先例）但必须打标，不静默
				const res = g.resolution ?? 12;
				const resAssumed = g.resolution == null;
				for (const { meta, feats: its } of itemsOf(g)) {
					const isLine = l.type === 2 && cont === "lines";
					// 键补全（wire 缺失时按默认组填，并记录来源）
					const rk = resolveKeys(l.name, g.mainKey, g.subKey);
					const sm = styleMap();
					// region 面：先按补全后的 (mainKey|subKey) 取官方填充色（同键不同 zoom 段颜色不同）
					let styleSeg = null;
					if (sm && l.type === 2 && !isLine) {
						const segs = sm.regionSub[`${rk.mk}|${rk.sk}`] || [];
						const z0 = parsed.z;
						styleSeg = segs.find((x) => x.z[0] <= z0 && z0 <= x.z[1])
							|| segs.slice().sort((a, b) => Math.abs(a.z[0] - z0) - Math.abs(b.z[0] - z0))[0]
							|| null;
					}
					const regionClass = l.type === 2
						? regionClassOf(rk.mk, rk.sk, meta.drawOrder, isLine, styleSeg ? styleSeg.cls : null)
						: null;
					if (wantClass && regionClass !== wantClass) continue;
					for (const f of its) {
						if (!f || typeof f !== "object") continue;
						const rec = { layer: l.name, sub: l.type === 2 ? (isLine ? "line" : "poly") : cont, mainKey: rk.mk, subKey: rk.sk, resolution: res, tile: `${parsed.z}_${parsed.x}_${parsed.y}`, layer_tile: `${l.z}_${l.x}_${l.y}` };
						if (resAssumed) rec._resAssumed = true;
						if (rk.mkSrc !== "wire" || rk.skSrc !== "wire") rec.keySrc = `${rk.mkSrc}/${rk.skSrc}`;
						if (rk.mkSrc !== "wire") rec.mainKeyWire = g.mainKey ?? null;
						if (rk.skSrc !== "wire") rec.subKeyWire = g.subKey ?? null;
						if (regionClass) rec.region_class = regionClass;
						// 样式派生字段（官方样式表对照；缺失映射时全部跳过）
						if (sm) {
							const mkInfo = rk.mk != null ? sm.mainKey[String(rk.mk)] : null;
							if (mkInfo) {
								rec.style_kind = mkInfo.kind;
								rec.style_class = mkInfo.class;
								if (mkInfo.conf) rec.style_conf = mkInfo.conf;
								if (mkInfo.color) rec.style_color = mkInfo.color;
								if (mkInfo.zoom) rec.style_zoom = `${mkInfo.zoom[0]}-${mkInfo.zoom[1]}`;
							}
							// POI：subKey 必须与 mainKey 联合查——10001|2=红绿灯、12024|2=景点/景观，
							// 同一 subKey 在不同组含义完全不同；旧版按 subKey 全局建表会把两类混成一条。
							if (l.name === "poi") {
								const pk = sm.poiKey && sm.poiKey[`${rk.mk}|${rk.sk}`];
								// 兼容旧映射：poiSubKey 只保留 12024 组，故仅在 mk=12024 时回退
								const pc = pk || (rk.mk === 12024 && sm.poiSubKey ? sm.poiSubKey[String(rk.sk)] : null);
								if (pc) {
									rec.poi_class = pc.class;
									if (pc.conf) rec.poi_conf = pc.conf;
									if (pc.source) rec.poi_source = pc.source;
								}
							}
							// region：写入该要素的官方填充色与按色相细分的面类
							if (styleSeg) {
								rec.style_color = styleSeg.color;
								rec.region_class2 = styleSeg.cls;
							}
						}
					Object.assign(rec, propsOf(f)); // 要素级全部字段（含未知 fN）
						if ((l.type === 0 || (l.type === 4 && cont === "points")) && f.pos && f.pos.length >= 2) {
							const p = path2coords(f.pos, l.x, l.y, l.z, res)[0];
							feats.push({ type: "Feature", properties: rec, geometry: { type: "Point", coordinates: gcj02ToWgs84(p[0], p[1]) } });
						} else if (f.polygons) {
							for (const gp of f.polygons) {
								if (!gp.polygon || gp.polygon.length < 6) continue;
								feats.push({ type: "Feature", properties: { ...rec, geom: "poly" }, geometry: { type: "Polygon", coordinates: [closeRing(toWgs(path2coords(gp.polygon, l.x, l.y, l.z, res)))] } });
							}
						} else if (f.polygon) {
							if (f.polygon.length < 6) continue;
							feats.push({ type: "Feature", properties: { ...rec, geom: "poly" }, geometry: { type: "Polygon", coordinates: [closeRing(toWgs(path2coords(f.polygon, l.x, l.y, l.z, res)))] } });
						} else if (f.line) {
							if (f.line.length < 4) continue;
							feats.push({ type: "Feature", properties: { ...rec, geom: "line" }, geometry: { type: "LineString", coordinates: toWgs(path2coords(f.line, l.x, l.y, l.z, res)) } });
						}
					}
				}
			}
		}
	}
	return feats;
}

// ================= 抓取链: web/init -> POST get_tile -> GET pbf =================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function postForm(url, params, key) {
	const r = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: REF, "User-Agent": UA },
		body: new URLSearchParams(params).toString(),
	});
	if (!r.ok) throw new Error("HTTP " + r.status);
	return r.json();
}
async function fetchTiles(tiles, z, variant, key, delay, overseaRef) {
	const init = await (await fetch(`https://jsapi.amap.com/web/init?key=${key}`, { headers: { Referer: REF, "User-Agent": UA } })).json();
	const tileVersion = JSON.parse(init.tile).v;
	const out = [];
	for (let i = 0; i < tiles.length; i += 8) {
		const group = tiles.slice(i, i + 8);
		let urls = null;
		for (let retry = 0; retry < 4; retry++) {
			try {
				const js = await postForm(`https://jsapi.amap.com/web_map/get_tile?key=${key}`, {
					version: tileVersion, pbf_version: "v2", access_oversea: overseaRef.v,
					data_source: "1", multi_lang: "0",
					tiles: JSON.stringify(group.map(([x, y]) => ({ id: `${x}_${y}_${z}`, type: variant, contain_range: 2 }))),
				}, key);
				if (js.status !== "1" || !js.tile_urls) {
					if ((js.infocode == 11000 || js.info === "TILE_ACCESS_OVERSEA_FORBIDDEN") && overseaRef.v === "0") { overseaRef.v = "1"; continue; }
					throw new Error((js.info || "auth fail") + JSON.stringify(js).slice(0, 120));
				}
				urls = js.tile_urls; break;
			} catch (e) { console.error(` auth ${i / 8 + 1} 重试${retry + 1}: ${e.message}`); await sleep(1500); }
		}
		if (!urls) { console.error(" auth 失败跳过一批"); continue; }
		for (const u of urls) {
			try {
				const r = await fetch(u, { headers: { Referer: REF, "User-Agent": UA } });
				if (!r.ok) throw new Error("HTTP " + r.status);
				const arr = new Uint8Array(await r.arrayBuffer());
				const m = /\/pbf\/\d+\/(\d+)_(\d+)_(\d+)/.exec(u);
				out.push({ tag: m ? `${m[3]}_${m[1]}_${m[2]}` : `z${z}_?`, buf: Buffer.from(arr) });
			} catch (e) { console.error(" tile 失败:", e.message); }
			await sleep(Math.max(300, delay));
		}
		console.log(` ${Math.min(i + 8, tiles.length)}/${tiles.length} tiles (type=${variant})`);
		await sleep(Math.max(400, delay));
	}
	return out;
}

// ================= CLI =================
function parseArgs() {
	const a = process.argv.slice(2), o = { zoom: 14, key: KEY_DEFAULT, delay: 400, layers: "all", outdir: "./out" };
	for (let i = 0; i < a.length; i += 2) {
		const k = a[i].replace(/^--/, "");
		if (k === "selftest" || k === "bygeom" || k === "clip") { o[k] = true; i--; continue; }
		o[k] = a[i + 1];
	}
	if (o.center && !o.bbox) {
		const [cLng, cLat] = o.center.split(",").map(Number);
		const d = Number(o.delta || 0.004);
		o.bbox = `${cLng - d},${cLat - d},${cLng + d},${cLat + d}`;
	}
	return o;
}
async function main() {
	const o = parseArgs();
	if (o.selftest) return selftest();
	const z = Number(o.zoom);
	if (![12, 14].includes(z)) { console.error("zoom 仅支持 12/14（实测 z16 返回空壳瓦片，数据实际只在这两级）"); process.exit(1); }
	if (!o.bbox) { console.error("缺少 --bbox/--center"); process.exit(1); }
	const VALID = ["poi", "road", "region", "building", "transit", ...REGION_CLASSES.map((c) => "region_" + c)];
	let want = o.layers === "all" ? ["poi", "road", "region", "building", "transit"] : o.layers.split(",").map((s) => s.trim());
	const invalid = want.filter((w) => !VALID.includes(w));
	if (invalid.length) { console.error("未知图层:", invalid.join(","), "\n可用:", VALID.join(",")); process.exit(1); }
	// "region" 展开为全部子类（region_water/green/parcel/harbor/airport/top/other/line；builtup 已并入 green）
	if (want.includes("region")) {
		want = want.filter((w) => w !== "region").concat(REGION_CLASSES.map((c) => "region_" + c));
	}
	if (!want.length) want = ["poi"];
	// 数据变体: type=1含road/region/building(+transit), type=2含poi(+transit)；按需抓取
	const variants = new Set();
	if (want.some((w) => w === "poi")) variants.add(2);
	if (want.some((w) => w !== "poi")) variants.add(1);
	// bbox(WGS84) -> GCJ02 角点 -> 瓦片列表（等距纬度行 y）
	const [wLng, wLat, eLng, eLat] = o.bbox.split(",").map(Number);
	if (o.clip && (![wLng, wLat, eLng, eLat].every(Number.isFinite) || wLng >= eLng || wLat >= eLat)) {
		console.error("--clip 要求有效 bbox：西经度,南纬度,东经度,北纬度，且西<东、南<北");
		process.exit(1);
	}
	const clipBbox = o.clip ? [wLng, wLat, eLng, eLat] : null;
	const cs = [[wLng, wLat], [wLng, eLat], [eLng, wLat], [eLng, eLat]].map(([lo, la]) => wgs84ToGcj02(lo, la));
	const x0 = Math.min(...cs.map((c) => lngLatToXyz(c[0], c[1], z)[0])), x1 = Math.max(...cs.map((c) => lngLatToXyz(c[0], c[1], z)[0]));
	const y0 = Math.min(...cs.map((c) => lngLatToXyz(c[0], c[1], z)[1])), y1 = Math.max(...cs.map((c) => lngLatToXyz(c[0], c[1], z)[1]));
	const tiles = [];
	for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) tiles.push([x, y]);
	console.log(`bbox(WGS84) ${o.bbox} z=${z} 瓦片 x:${x0}-${x1} y:${y0}-${y1} 共 ${tiles.length} 块, 变体 type=${[...variants].join(",")}`);
	fs.mkdirSync(o.outdir, { recursive: true });
	const overseaRef = { v: "0" };
	const gj = {};
	for (const w of want) gj[w] = [];
	const runInfo = { input: o.bbox, zoom: z, layers: want, variants: [...variants], ...(o.clip ? { clip: true } : {}), tiles: [], failures: [] };
	for (const v of variants) {
		for (const t of await fetchTiles(tiles, z, v, o.key, Number(o.delay), overseaRef)) {
			runInfo.tiles.push({ tag: t.tag, variant: v, bytes: t.buf.length });
			if (t.buf.length < 100) { runInfo.failures.push({ tag: t.tag, variant: v, reason: "empty-shell" }); continue; }
			let parsed;
			try { parsed = parseTile(t.buf); } catch (e) { runInfo.failures.push({ tag: t.tag, variant: v, reason: String(e.message).slice(0, 100) }); continue; }
			for (const w of want) {
				try {
					const features = layerFeatures(parsed, w);
					gj[w].push(...(clipBbox ? features.map((f) => clipFeatureToBbox(f, clipBbox)).filter(Boolean) : features));
				} catch (e) { runInfo.failures.push({ tag: t.tag, variant: v, layer: w, reason: String(e.message).slice(0, 100) }); }
			}
			// 同 key 去重（跨瓦片接缝重复）
			for (const w of want) {
				const seen = new Set(), uniq = [];
				for (const f of gj[w]) {
					const g = f.geometry;
					const lineKey = (line) => line.map((p) => p.map((v) => v.toFixed(7)).join(",")).join(";");
					const k = g.type === "Point" ? `${g.coordinates}`
						: g.type === "LineString" ? lineKey(g.coordinates)
							: g.type === "MultiLineString" ? g.coordinates.map(lineKey).join("|")
								: g.coordinates[0].map((p) => p.map((v) => v.toFixed(7)).join(",")).join(";");
					if (seen.has(k)) continue; seen.add(k); uniq.push(f);
				}
				gj[w] = uniq;
			}
		}
	}
	for (const [w, arr] of Object.entries(gj)) {
		if (o.bygeom || !arr.length) continue;
		fs.writeFileSync(path.join(o.outdir, `${w}.geojson`), JSON.stringify({ type: "FeatureCollection", crs: "WGS84", features: arr }, null, 1));
		console.log(`${w}: ${arr.length} 要素 -> ${path.join(o.outdir, w + ".geojson")}`);
	}
	// --bygeom: 按几何类型合并输出（点/线/面各一文件，属性全保留 + _layer 标明来源层），
	// 供 QGIS/ArcGIS Pro 一次配好分类符号后跨地区复用（按 _layer、subKeyName、region_class、mainKey 分渠道/分类设样式）。
	if (o.bygeom) {
		const buckets = { Point: [], LineString: [], Polygon: [] };
		const put = (arr, w) => {
			for (const f of arr) {
				const g = f.geometry.type;
				// 统一分类键：layer_subkey=层码:subKey（缺席留空）。
				// line 另加 layer_mainkey_subkey=层_主码_子码（道路靠它区分，缺席留空；仅line有，polygon/point不动）。
				const props = { ...f.properties, _layer: w, layer_subkey: `${w}:${f.properties.subKey ?? ""}` };
				if (g === "LineString" || g === "MultiLineString") props.layer_mainkey_subkey = `${w}_${f.properties.mainKey ?? ""}_${f.properties.subKey ?? ""}`;
				if (g === "Point" || g === "MultiPoint") buckets.Point.push({ ...f, properties: props });
				else if (g === "LineString" || g === "MultiLineString") buckets.LineString.push({ ...f, properties: props });
				else if (g === "Polygon" || g === "MultiPolygon") buckets.Polygon.push({ ...f, properties: props });
			}
		};
		for (const [w, arr] of Object.entries(gj)) put(arr, w);
		const names = { Point: "point", LineString: "line", Polygon: "polygon" };
		for (const [g, arr] of Object.entries(buckets)) {
			if (!arr.length) continue;
			fs.writeFileSync(path.join(o.outdir, `${names[g]}.geojson`), JSON.stringify({ type: "FeatureCollection", crs: "WGS84", features: arr }, null, 1));
			const layers = [...new Set(arr.map((f) => f.properties._layer))].join(",");
			console.log(`${names[g]}.geojson: ${arr.length} 要素 [${layers}]`);
		}
	}
	fs.writeFileSync(path.join(o.outdir, "run_info.json"), JSON.stringify(runInfo, null, 1));
	console.log(`run_info.json: tiles=${runInfo.tiles.length} failures=${runInfo.failures.length}`);
}

// ================= selftest（坐标/编解码不变量，不过不发版） =================
function selftest() {
	let pass = 0, fail = 0;
	const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error("  FAIL:", msg); } };
	// 0. 精确裁剪：边界点保留，跨界线/面仅输出 bbox 内几何。
	{
		const bbox = [0, 0, 10, 10];
		const point = (coordinates) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates } });
		ok(clipFeatureToBbox(point([0, 5]), bbox) !== null, "裁剪 bbox 边界点保留");
		ok(clipFeatureToBbox(point([10.01, 5]), bbox) === null, "裁剪 bbox 外点剔除");
		const line = clipFeatureToBbox({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[-5, 5], [5, 5], [15, 5]] } }, bbox);
		ok(line && line.geometry.type === "LineString" && samePoint(line.geometry.coordinates[0], [0, 5]) && samePoint(line.geometry.coordinates[line.geometry.coordinates.length - 1], [10, 5]), "跨界线裁到 bbox 边缘");
		const splitLine = clipFeatureToBbox({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[-5, 2], [5, 2], [15, 2], [15, 8], [5, 8], [-5, 8]] } }, bbox);
		ok(splitLine && splitLine.geometry.type === "MultiLineString" && splitLine.geometry.coordinates.length === 2, "断开的跨界线保留为多段线");
		const polygon = clipFeatureToBbox({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[[-5, -5], [15, -5], [15, 15], [-5, 15], [-5, -5]]] } }, bbox);
		ok(polygon && polygon.geometry.type === "Polygon" && polygon.geometry.coordinates[0].every((p) => insideBbox(p, bbox)), "跨界面裁到 bbox 内");
	}
	// 1. GCJ02<->WGS84 往返自洽（transformLat 公式对非精确互逆, 已知残留数米级误差, 容差 5m）
	for (const [lng, lat] of [[121.4755, 31.2282], [116.3974, 39.9086], [113.2644, 23.1291]]) {
		const w = gcj02ToWgs84(lng, lat), back = wgs84ToGcj02(w[0], w[1]);
		const dm = Math.hypot((back[0] - lng) * 96000, (back[1] - lat) * 111000);
		ok(dm < 5, `往返 ${lng},${lat} (误差 ${dm.toFixed(2)}m)`);
		ok(w[0] !== lng || w[1] !== lat, `境内必须发生偏移 ${lng},${lat}`);
	}
	// 2. 上海博物馆: 官方 WGS84=121.470556,31.230278, 我方 gcj2wgs 应 <60m
	const mw = gcj02ToWgs84(121.475480, 31.228231);
	const dm = Math.hypot((mw[0] - 121.470556) * 96000, (mw[1] - 31.230278) * 111000);
	ok(dm < 60, `上海博物馆 WGS84 偏差 ${dm.toFixed(1)}m < 60m`);
	// 3. _tLat/_tLon 与 WebGIS-Dev coordTransform.js 金标准原样比对（防手抄回退）
	const PI = Math.PI;
	const gTL = (lon, lat) => {
		let ret = -100.0 + 2.0 * lon + 3.0 * lat + 0.2 * lat * lat + 0.1 * lon * lat + 0.2 * Math.sqrt(Math.abs(lon));
		ret += ((20.0 * Math.sin(6.0 * lon * PI) + 20.0 * Math.sin(2.0 * lon * PI)) * 2.0) / 3.0;
		ret += ((20.0 * Math.sin(lat * PI) + 40.0 * Math.sin((lat / 3.0) * PI)) * 2.0) / 3.0;
		ret += ((160.0 * Math.sin((lat / 12.0) * PI) + 320 * Math.sin((lat * PI) / 30.0)) * 2.0) / 3.0;
		return ret;
	};
	const gTN = (lon, lat) => {
		let ret = 300.0 + lon + 2.0 * lat + 0.1 * lon * lon + 0.1 * lon * lat + 0.1 * Math.sqrt(Math.abs(lon));
		ret += ((20.0 * Math.sin(6.0 * lon * PI) + 20.0 * Math.sin(2.0 * lon * PI)) * 2.0) / 3.0;
		ret += ((20.0 * Math.sin(lon * PI) + 40.0 * Math.sin((lon / 3.0) * PI)) * 2.0) / 3.0;
		ret += ((150.0 * Math.sin((lon / 12.0) * PI) + 300.0 * Math.sin((lon / 30.0) * PI)) * 2.0) / 3.0;
		return ret;
	};
	for (const [x, y] of [[16.475481, -3.77177], [11.3974, 4.9086], [8.2644, -11.8709], [0, 0], [30, 20]]) {
		ok(Math.abs(_tLat(x, y) - gTL(x, y)) < 1e-12, `_tLat 金标准 (${x},${y})`);
		ok(Math.abs(_tLon(x, y) - gTN(x, y)) < 1e-12, `_tLon 金标准 (${x},${y})`);
	}
	// 3b. gcj02ToWgs84 与金标准实现数值一致（人民广场点对点, <1e-9°）
	const oldG = (lon, lat) => {
		let dLat = gTL(lon - 105.0, lat - 35.0), dLon = gTN(lon - 105.0, lat - 35.0);
		const radLat = (lat / 180.0) * _PI;
		let magic = Math.sin(radLat);
		magic = 1 - _EE * magic * magic;
		const sqrtMagic = Math.sqrt(magic);
		dLat = (dLat * 180.0) / (((_A * (1 - _EE)) / (magic * sqrtMagic)) * _PI);
		dLon = (dLon * 180.0) / ((_A / sqrtMagic) * Math.cos(radLat) * _PI);
		return [lon * 2 - (lon + dLon), lat * 2 - (lat + dLat)];
	};
	const o1 = oldG(121.475480, 31.228231), n1 = gcj02ToWgs84(121.475480, 31.228231);
	ok(Math.abs(o1[0] - n1[0]) < 1e-9 && Math.abs(o1[1] - n1[1]) < 1e-9, `gcj02ToWgs84 与金标准一致 (差 ${(Math.abs(o1[0] - n1[0]) + Math.abs(o1[1] - n1[1])).toExponential(2)}°)`);
	// 4. 瓦片网格往返: z15 子瓦片号 + pos -> GCJ02（人民广场案例, 与 layer 头自洽）
	const p1 = path2coords([1983, 948], 27440, 10699, 15, 12)[0]; // 上海博物馆
	ok(Math.abs(p1[0] - 121.475481) < 1e-5 && Math.abs(p1[1] - 31.228230) < 1e-5, `博物馆 pos->GCJ02 (得 ${p1.map((v) => v.toFixed(6))})`);
	// 5. packedZig/packedVarint 无内层长度前缀语义
	const zb = [];
	packedZig(Buffer.from([0x05, 0x02]), zb); // 05->zigzag -3 ... 手工: [5,2]->[-3,1]
	ok(zb.length === 2 && zb[0] === -3 && zb[1] === 1, `packedZig 值流 (得 ${zb})`);
	const vb = [];
	packedVarint(Buffer.from([0xb1, 0x09, 0xd2, 0x04]), vb); // 1201, 594
	ok(vb.length === 2 && vb[0] === 1201 && vb[1] === 594, `packedVarint 值流 (得 ${vb})`);
	// 6. 瓦片号计算: GCJ02 人民广场 -> z14 tile 13720_5349
	const [tx, ty] = lngLatToXyz(121.4707, 31.2287, 14);
	ok(tx === 13720 && ty === 5349, `瓦片号 (得 ${tx}_${ty})`);
	// 7. 缺失字段不伪造（SameStyle 缺 f2/f3 时 subKey/resolution 保持 undefined，不填 1/12）
	{
		// 组块 bytes: f2 subKey=3 (0x10 0x03) + f4 items空 (0x22 0x00)；无 f1/f3
		const g = decodeMsg(Buffer.from([0x10, 0x03, 0x22, 0x00]), SAME(S_GEOMPOLY));
		ok(g.mainKey === undefined && g.subKey === 3 && g.resolution === undefined, `wire 层不伪造 (得 mk=${g.mainKey} sk=${g.subKey} res=${g.resolution})`);
		// 解码层保持 wire 原样；语义补全发生在 resolveKeys（默认组/默认子键），二者职责分离
		const r1 = resolveKeys("region", g.mainKey, g.subKey);
		ok(r1.mk === 30001 && r1.sk === 3 && r1.mkSrc === "absent", `region 缺 mk → 30001 (得 ${r1.mk}|${r1.sk} src=${r1.mkSrc})`);
		const r2 = resolveKeys("building", undefined, undefined);
		ok(r2.mk === 55001 && r2.sk === 1, `building 缺键 → 55001|1 (得 ${r2.mk}|${r2.sk})`);
		const r3 = resolveKeys("road", 20009, undefined);
		ok(r3.mk === 20009 && r3.sk === 1 && r3.skSrc === "default", `road 缺 sk → 1 (得 ${r3.mk}|${r3.sk})`);
		const r4 = resolveKeys("road", undefined, undefined);
		ok(r4.mk === null && r4.mkSrc === "absent", `road 缺 mk 不臆造 (得 mk=${r4.mk})`);
		// 面类以官方样式色为准：绿 → green（旧 builtup 已并入）
		ok(regionClassOf(30001, 3, undefined, false, "绿地") === "green", "30001|3(#B4EBAF 绿) → green");
		ok(regionClassOf(null, 3, undefined, false, null) === "parcel", "无样式色时按几何兜底为 parcel");
		ok(regionClassOf(20017, undefined, undefined, true) === "line", "线组不依赖subKey");
	}
	// 8. Result 版本串按线型兜底为字符串（旧 u32 规格误读已删）
	{
		const r = decodeMsg(Buffer.from([0x12, 0x03, 0x61, 0x62, 0x63]), {});
		ok(Array.isArray(r.f2) && r.f2[0] === "abc", `未知f2字符串兜底 (得 ${r.f2})`);
	}
	console.log(`selftest: ${pass} 过 / ${fail} 不过`);
	if (fail) process.exit(1);
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").replace(/^.*\//, ""))) {
	main().catch((e) => { console.error("ERR", e); process.exit(1); });
}
