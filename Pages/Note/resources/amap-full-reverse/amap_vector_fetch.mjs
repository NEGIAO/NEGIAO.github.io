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
//   --zoom: 有效数据级别 3 / 6 / 8 / 10 / 12 / 14（默认 14；14 含全部五层与建筑，3/6/8/10/12 含对应级别路网/区域/注记）;
//   --drop-label-lines: 可选；跳过无名的 label_only 样条中心线（如 20014|2 宽河注记线、20040|* 山脉注记线）;
//   --raw-attrs: 可选；在默认精简属性后追加完整 wire/调试/拓扑字段（tile/layer_tile/mainKey/subKey/keySrc/name_* 等）;
//   --key: 高德 key（必填，白名单含调用方域名）; --delay 默认 400ms 禁调小.
//   样式与属性字典（自动加载同目录 amap_style_class_map.json 与 amap_style_compiled.json）：
//     每层首两列统一为 render_cls（矢量瓦片符号/渲染分类，可直接唯一值符号化）与 style_code（mainKey|subKey）；
//     默认仅输出干净、去重、排好序的 GIS 常用字段（5–9 列），无嵌套对象与杂乱内部键。
//     mainKey/subKey 在解码端按逆向结论补全（见 amap_style_analysis.md §11）：
//       subKey 缺省=1；mainKey 缺省=该层默认组（poi 12024 / region 30001 / building 55001）。
//   --bygeom: 只出 point/line/polygon.geojson 三个文件（不再按层分文件），
//     首列置 _layer / render_cls / style_code / layer_style，供 QGIS 跨地区复用符号.
//   数据变体（实测双变体对照，固定映射）：
//     type=1 包 = road(1，多无名) + region(2) + building(3) + transit(4)；
//     type=2 包 = poi(0) + road(1，含路名/盾牌) + transit(4，含线名/站名)；
//   故 poi→type2；region/building→type1；road/transit→type2(先)+type1(后) 并按几何合并名称与盾牌。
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
function tileBoundsInt(tx, ty, tz, res) {
	const sw = tileSW(tx, ty, tz, res);
	const shift = 33 - res - tz;
	const mul = 2 ** shift;
	const maxIx = 1 << (res - 1);
	const maxIy = 1 << (res - 2);
	return {
		sw0: sw[0], sw1: sw[1], shift, mul, maxIx, maxIy,
		minR: sw[0] * mul, maxR: (sw[0] + maxIx) * mul,
		minN: sw[1] * mul, maxN: (sw[1] + maxIy) * mul,
	};
}
function globalIntToGcj02([R, N], sw0 = 0) {
	return [c2d(sw0 > 0 && R < 0 ? NDS - 1 : R), c2d(N)];
}
function globalIntToWgs84(pt, sw0 = 0) {
	const g = globalIntToGcj02(pt, sw0);
	return gcj02ToWgs84(g[0], g[1]);
}
function inner2lnglat(x, y, z, ix, iy, res) {
	const b = tileBoundsInt(x, y, z, res);
	return globalIntToGcj02([(ix + b.sw0) * b.mul, (iy + b.sw1) * b.mul], b.sw0);
}
// 首点绝对 + 逐点 zigzag 差分累加 -> 全局 32 位精确整数网格 (R, N)
function path2GlobalInt(poly, tx, ty, tz, res) {
	const b = tileBoundsInt(tx, ty, tz, res);
	const pts = [];
	let T = poly[0], S = poly[1];
	for (let m = 0; m < poly.length / 2; m++) {
		let I = poly[2 * m], P = poly[2 * m + 1];
		if (m !== 0) { I += T; P += S; }
		T = I; S = P;
		pts.push([(I + b.sw0) * b.mul, (P + b.sw1) * b.mul]);
	}
	return { pts, sw0: b.sw0, bounds: b };
}
// 兼容旧函数：返回 GCJ-02 浮点数组
function path2coords(poly, tx, ty, tz, res) {
	const { pts, sw0 } = path2GlobalInt(poly, tx, ty, tz, res);
	return pts.map((p) => globalIntToGcj02(p, sw0));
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
// 全字段属性提取: 除几何流外全部进 properties（含未知字段 fN），不丢任何属性；
// 多语言对象扁平化为 name/name_zh/name_loc/name_en/name_multi/name_lang/name_f4（兼容 QGIS / Shapefile）。
// 结构列固定：uid/rank 缺席填 null（同上）；其余内容字段缺席即缺席。
const GEO_KEYS = new Set(["pos", "polygon", "line", "polygons"]);
const LANG_KEYS = new Set(["nameZh", "nameLoc", "nameEng", "nameMulti"]);
const STRUCT_KEYS = new Set(["uid", "rank"]);
function firstLangName(arr) {
	return (Array.isArray(arr) && arr[0] && typeof arr[0].name === "string" && arr[0].name) ? arr[0].name : "";
}
function propsOf(f) {
	const p = {};
	for (const [k, v] of Object.entries(f)) {
		if (GEO_KEYS.has(k) || LANG_KEYS.has(k)) continue;
		if (Array.isArray(v)) { if (v.length) p[k] = v.length === 1 ? v[0] : v; }
		else if (v !== "" && v !== null && v !== undefined) p[k] = v;
	}
	for (const k of STRUCT_KEYS) if (!(k in p)) p[k] = null;
	const nameZh = firstLangName(f.nameZh);
	const nameLoc = firstLangName(f.nameLoc);
	const nameMulti = firstLangName(f.nameMulti);
	const nameEn = firstLangName(f.nameEng);
	const nm = nameZh || nameLoc || nameMulti || nameEn;
	if (nm) p.name = nm;
	if (nameZh) p.name_zh = nameZh;
	if (nameLoc) p.name_loc = nameLoc;
	if (nameEn) p.name_en = nameEn;
	if (nameMulti) p.name_multi = nameMulti;
	const lang = (f.nameLoc && f.nameLoc[0] && f.nameLoc[0].lang)
		|| (f.nameZh && f.nameZh[0] && f.nameZh[0].lang)
		|| (f.nameMulti && f.nameMulti[0] && f.nameMulti[0].lang)
		|| (f.nameEng && f.nameEng[0] && f.nameEng[0].lang)
		|| "";
	if (lang) p.name_lang = lang;
	const f4 = f.nameLoc && f.nameLoc[0] && f.nameLoc[0].f4;
	if (Array.isArray(f4) && f4.length) p.name_f4 = f4.join(",");
	if (f.mainBuildingHeight !== undefined) p.height_m = f.mainBuildingHeight; // 语义别名
	return p;
}
// ================= 全局精确整数格网几何与拓扑内核 (R, N) =================
const GEOM_EPS = 1e-6;
const AREA_EPS = 1;
const CRS84 = { type: "name", properties: { name: "urn:ogc:def:crs:OGC:1.3:CRS84" } };

const toWgs = (pts) => pts.map(([lo, la]) => gcj02ToWgs84(lo, la));
const insideBbox = ([x, y], [minX, minY, maxX, maxY]) => x >= minX && x <= maxX && y >= minY && y <= maxY;
const samePoint = (a, b, eps = 1e-12) => Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps;

function dedupeRing(ring, eps = GEOM_EPS) {
	const out = [];
	for (const p of ring) if (!out.length || !samePoint(out[out.length - 1], p, eps)) out.push([p[0], p[1]]);
	return out;
}
function openRing(ring, eps = GEOM_EPS) {
	const out = dedupeRing(ring, eps);
	while (out.length > 1 && samePoint(out[0], out[out.length - 1], eps)) out.pop();
	return out;
}
function closeRing(ring, eps = GEOM_EPS) {
	const r = dedupeRing(ring, eps);
	if (r.length && !samePoint(r[0], r[r.length - 1], eps)) r.push([r[0][0], r[0][1]]);
	return r;
}
// 原点平移鞋带法有符号面积（防 32 位大整数坐标乘积精度丢失）
function signedRingArea(pts) {
	if (!pts || pts.length < 3) return 0;
	const ox = pts[0][0], oy = pts[0][1];
	let a = 0;
	const n = pts.length;
	for (let i = 0; i < n; i++) {
		const p = pts[i], q = pts[(i + 1) % n];
		a += (p[0] - ox) * (q[1] - oy) - (q[0] - ox) * (p[1] - oy);
	}
	return a / 2;
}
const ringArea = (pts) => Math.abs(signedRingArea(pts));
function polyNetArea(polyRings) {
	if (!polyRings || !polyRings.length) return 0;
	let a = ringArea(polyRings[0]);
	for (let i = 1; i < polyRings.length; i++) a -= ringArea(polyRings[i]);
	return Math.max(0, a);
}
const polysNetArea = (polys) => polys.reduce((s, p) => s + polyNetArea(p), 0);
const polyVertexCount = (polys) => polys.reduce((s, p) => s + p.reduce((rs, r) => rs + Math.max(0, r.length - 1), 0), 0);

function ringBBox(pts) {
	let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
	for (const p of pts) {
		if (p[0] < x0) x0 = p[0]; if (p[1] < y0) y0 = p[1];
		if (p[0] > x1) x1 = p[0]; if (p[1] > y1) y1 = p[1];
	}
	return [x0, y0, x1, y1];
}
function polysBBox(polys) {
	let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
	for (const poly of polys) {
		const b = ringBBox(poly[0]);
		if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1];
		if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3];
	}
	return [x0, y0, x1, y1];
}
const bboxHit = (a, b, tol = 0) => a[0] <= b[2] + tol && a[2] >= b[0] - tol && a[1] <= b[3] + tol && a[3] >= b[1] - tol;

function distSeg(p, a, b) {
	const dx = b[0] - a[0], dy = b[1] - a[1];
	const L2 = dx * dx + dy * dy;
	if (!L2) return Math.hypot(p[0] - a[0], p[1] - a[1]);
	let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
	t = t < 0 ? 0 : t > 1 ? 1 : t;
	return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}
function sanitizeRing(ring, eps = GEOM_EPS, areaEps = AREA_EPS) {
	if (!Array.isArray(ring) || ring.length < 3) return null;
	let pts = openRing(ring, eps);
	if (pts.length < 3) return null;
	let changed = true, guard = 0;
	while (changed && pts.length >= 3 && guard++ < pts.length * 4 + 8) {
		changed = false;
		const next = [], n = pts.length;
		for (let i = 0; i < n; i++) {
			const prev = pts[(i - 1 + n) % n], cur = pts[i], nxt = pts[(i + 1) % n];
			const v1x = cur[0] - prev[0], v1y = cur[1] - prev[1];
			const v2x = nxt[0] - cur[0], v2y = nxt[1] - cur[1];
			const len1 = Math.hypot(v1x, v1y), len2 = Math.hypot(v2x, v2y);
			if (len1 <= eps || len2 <= eps) { changed = true; continue; }
			const cross = v1x * v2y - v1y * v2x;
			const dot = v1x * v2x + v1y * v2y;
			if (dot < 0 && Math.abs(cross) <= 1e-7 * len1 * len2) { changed = true; continue; }
			next.push(cur);
		}
		pts = openRing(next, eps);
	}
	if (pts.length < 3 || ringArea(pts) <= areaEps) return null;
	pts.push([pts[0][0], pts[0][1]]);
	return pts.length >= 4 ? pts : null;
}
function canonicalRingKey(ring, eps = GEOM_EPS, q = 1) {
	const s = sanitizeRing(ring, eps, 0);
	if (!s) return "";
	let pts = s.slice(0, -1);
	if (signedRingArea(pts) < 0) pts = pts.slice().reverse();
	let best = 0;
	for (let i = 1; i < pts.length; i++) {
		if (pts[i][0] < pts[best][0] || (pts[i][0] === pts[best][0] && pts[i][1] < pts[best][1])) best = i;
	}
	const parts = [];
	for (let i = 0; i < pts.length; i++) {
		const p = pts[(best + i) % pts.length];
		parts.push(`${Math.round(p[0] * q)},${Math.round(p[1] * q)}`);
	}
	return parts.join(";");
}
const canonicalPolyKey = (polyRings, eps = GEOM_EPS, q = 1) => polyRings.map((r) => canonicalRingKey(r, eps, q)).filter(Boolean).sort().join("|");

function segmentsProperlyCross(a, b, c, d, eps = GEOM_EPS) {
	const rx = b[0] - a[0], ry = b[1] - a[1];
	const sx = d[0] - c[0], sy = d[1] - c[1];
	const lr = Math.hypot(rx, ry), ls = Math.hypot(sx, sy);
	if (lr <= eps || ls <= eps) return false;
	const d1 = (rx * (c[1] - a[1]) - ry * (c[0] - a[0])) / lr;
	const d2 = (rx * (d[1] - a[1]) - ry * (d[0] - a[0])) / lr;
	const d3 = (sx * (a[1] - c[1]) - sy * (a[0] - c[0])) / ls;
	const d4 = (sx * (b[1] - c[1]) - sy * (b[0] - c[0])) / ls;
	return ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps))
		&& ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps));
}
function isRingSimple(ring, eps = GEOM_EPS) {
	const pts = openRing(ring, eps), n = pts.length;
	if (n < 3) return false;
	const seen = new Set();
	const q = Math.max(eps, 1e-6);
	for (let i = 0; i < n; i++) {
		const k = `${Math.round(pts[i][0] / q)},${Math.round(pts[i][1] / q)}`;
		if (seen.has(k)) return false;
		seen.add(k);
	}
	const segs = new Array(n);
	for (let i = 0; i < n; i++) {
		const a = pts[i], b = pts[(i + 1) % n];
		segs[i] = {
			i, a, b,
			x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]),
			y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]),
		};
	}
	segs.sort((u, v) => u.x0 - v.x0);
	for (let u = 0; u < n; u++) {
		const su = segs[u];
		for (let v = u + 1; v < n; v++) {
			const sv = segs[v];
			if (sv.x0 > su.x1 + eps) break;
			if (sv.y1 < su.y0 - eps || sv.y0 > su.y1 + eps) continue;
			const diff = Math.abs(su.i - sv.i);
			if (diff === 1 || diff === n - 1) continue;
			if (segmentsProperlyCross(su.a, su.b, sv.a, sv.b, eps)) return false;
			if (distSeg(su.a, sv.a, sv.b) <= eps || distSeg(su.b, sv.a, sv.b) <= eps) return false;
			if (distSeg(sv.a, su.a, su.b) <= eps || distSeg(sv.b, su.a, su.b) <= eps) return false;
		}
	}
	return true;
}
function pointInRing(pt, ring) {
	let inside = false;
	const n = ring.length;
	for (let i = 0, j = n - 1; i < n; j = i++) {
		const a = ring[i], b = ring[j];
		if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
	}
	return inside;
}
function pointInRings(rings, pt) {
	let inside = false;
	for (const r of rings) {
		const n = r.length;
		for (let i = 0, j = n - 1; i < n; j = i++) {
			const a = r[i], b = r[j];
			if ((a[1] > pt[1]) !== (b[1] > pt[1]) && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
		}
	}
	return inside;
}
function pointInPoly(polyRings, pt) {
	if (!polyRings.length || !pointInRing(pt, polyRings[0])) return false;
	for (let i = 1; i < polyRings.length; i++) if (pointInRing(pt, polyRings[i])) return false;
	return true;
}
function insideUnionPolys(polys, pt) {
	for (const p of polys) if (pointInPoly(p, pt)) return true;
	return false;
}
function interiorPointOfRing(ring) {
	const pts = openRing(ring, 0);
	if (pts.length < 3) return pts[0] || [0, 0];
	const ys = [...new Set(pts.map((p) => p[1]))].sort((a, b) => a - b);
	let bestY = pts[0][1], bestGap = -1;
	for (let i = 0; i + 1 < ys.length; i++) {
		const gap = ys[i + 1] - ys[i];
		if (gap > bestGap) { bestGap = gap; bestY = (ys[i] + ys[i + 1]) / 2; }
	}
	if (bestGap <= 0) return pts[0];
	const xs = [], n = pts.length;
	for (let i = 0; i < n; i++) {
		const a = pts[i], b = pts[(i + 1) % n];
		if ((a[1] > bestY) !== (b[1] > bestY)) xs.push(a[0] + ((b[0] - a[0]) * (bestY - a[1])) / (b[1] - a[1]));
	}
	if (xs.length >= 2) { xs.sort((a, b) => a - b); return [(xs[0] + xs[1]) / 2, bestY]; }
	return pts[0];
}
function nestRingsToPolygons(rings, eps = GEOM_EPS, areaEps = AREA_EPS) {
	const items = [];
	for (const raw of rings || []) {
		const s = sanitizeRing(raw, eps, areaEps);
		if (s) items.push({ ring: s, area: ringArea(s), sample: interiorPointOfRing(s) });
	}
	if (!items.length) return [];
	if (items.length === 1) return [[items[0].ring]];
	items.sort((a, b) => b.area - a.area);
	const parent = new Array(items.length).fill(-1);
	for (let i = 1; i < items.length; i++) {
		const pt = items[i].sample;
		let best = -1, bestA = Infinity;
		for (let j = 0; j < i; j++) {
			if (items[j].area <= items[i].area) continue;
			if (pointInRing(pt, items[j].ring) && items[j].area < bestA) { best = j; bestA = items[j].area; }
		}
		parent[i] = best;
	}
	const depth = new Array(items.length).fill(0);
	for (let i = 0; i < items.length; i++) {
		let d = 0, p = parent[i];
		while (p >= 0) { d++; p = parent[p]; }
		depth[i] = d;
	}
	const out = [], polyOf = new Array(items.length).fill(null);
	for (let i = 0; i < items.length; i++) {
		if (depth[i] % 2 === 0) {
			const poly = [items[i].ring];
			polyOf[i] = poly;
			out.push(poly);
		} else {
			const p = parent[i];
			if (p >= 0 && polyOf[p]) polyOf[p].push(items[i].ring);
			else { const poly = [items[i].ring]; polyOf[i] = poly; out.push(poly); }
		}
	}
	return out;
}
function normalizeWgsPolygons(wgsPolys) {
	const out = [];
	for (const poly of wgsPolys || []) {
		if (!poly || !poly.length) continue;
		const cleaned = [];
		for (let ri = 0; ri < poly.length; ri++) {
			const r = dedupeRing(poly[ri], 1e-12);
			if (r.length < 3) continue;
			if (!samePoint(r[0], r[r.length - 1], 1e-12)) r.push([r[0][0], r[0][1]]);
			if (r.length < 4) continue;
			const sa = signedRingArea(r);
			if (Math.abs(sa) <= 1e-16) continue;
			const wantPos = ri === 0;
			if ((wantPos && sa < 0) || (!wantPos && sa > 0)) r.reverse();
			cleaned.push(r);
		}
		if (cleaned.length) out.push(cleaned);
	}
	return out;
}
function splitRingCycles(ring, keyFn) {
	const pts = openRing(ring, 0);
	if (pts.length < 3) return [];
	const cycles = [], stkPts = [], stkKeys = [], posMap = new Map();
	for (let i = 0; i < pts.length; i++) {
		const p = pts[i], k = keyFn(p);
		if (posMap.has(k)) {
			const idx = posMap.get(k);
			const cyc = stkPts.slice(idx);
			cyc.push(p);
			if (cyc.length >= 4) cycles.push(cyc);
			for (let j = idx + 1; j < stkKeys.length; j++) posMap.delete(stkKeys[j]);
			stkPts.length = idx + 1;
			stkKeys.length = idx + 1;
		} else {
			posMap.set(k, stkPts.length);
			stkPts.push(p);
			stkKeys.push(k);
		}
	}
	if (stkPts.length >= 3) { const cyc = stkPts.slice(); cyc.push(stkPts[0]); cycles.push(cyc); }
	return cycles;
}
function segSplitParams(a, b, c, d, eps = GEOM_EPS) {
	const rx = b[0] - a[0], ry = b[1] - a[1];
	const sx = d[0] - c[0], sy = d[1] - c[1];
	const lr = Math.hypot(rx, ry), ls = Math.hypot(sx, sy);
	const ra = [], rb = [];
	if (lr <= eps || ls <= eps) return [ra, rb];
	const qx = c[0] - a[0], qy = c[1] - a[1];
	const den = rx * sy - ry * sx;
	const push = (arr, v) => { if (v > 1e-9 && v < 1 - 1e-9) arr.push(v); };
	if (Math.abs(den) > 1e-10 * lr * ls) {
		const ta = (qx * sy - qy * sx) / den;
		const tb = (qx * ry - qy * rx) / den;
		if (ta >= -1e-9 && ta <= 1 + 1e-9 && tb >= -1e-9 && tb <= 1 + 1e-9) { push(ra, ta); push(rb, tb); }
		return [ra, rb];
	}
	if (Math.abs(qx * ry - qy * rx) > eps * lr) return [ra, rb];
	const rr = rx * rx + ry * ry, ss = sx * sx + sy * sy;
	if (rr > eps * eps) {
		push(ra, ((c[0] - a[0]) * rx + (c[1] - a[1]) * ry) / rr);
		push(ra, ((d[0] - a[0]) * rx + (d[1] - a[1]) * ry) / rr);
	}
	if (ss > eps * eps) {
		push(rb, ((a[0] - c[0]) * sx + (a[1] - c[1]) * sy) / ss);
		push(rb, ((b[0] - c[0]) * sx + (b[1] - c[1]) * sy) / ss);
	}
	return [ra, rb];
}
function planarOp(polysA, polysB, mode, eps = GEOM_EPS, areaEps = AREA_EPS) {
	let ox = Infinity, oy = Infinity, mx = -Infinity, my = -Infinity;
	const touchBounds = (r) => {
		for (const p of r) {
			if (p[0] < ox) ox = p[0]; if (p[1] < oy) oy = p[1];
			if (p[0] > mx) mx = p[0]; if (p[1] > my) my = p[1];
		}
	};
	const cleanList = (polys) => {
		const out = [];
		for (const poly of polys || []) {
			const cr = [];
			for (const r of poly || []) {
				const s = sanitizeRing(r, eps, mode === "self_evenodd" ? 0 : areaEps);
				if (s) { touchBounds(s); cr.push(s); }
			}
			if (cr.length) out.push(cr);
		}
		return out;
	};
	const cA = cleanList(polysA);
	const cB = mode === "subtract" || mode === "intersect" ? cleanList(polysB) : [];
	if (!cA.length) return [];
	if (mode === "intersect" && !cB.length) return [];
	const span = Math.max(mx - ox, my - oy, 1);
	const keyQ = Math.min(1e6, Math.max(1e2, Math.floor(1e12 / span)));
	const shiftPoly = (poly) => poly.map((r) => openRing(r, eps).map((p) => [p[0] - ox, p[1] - oy]));
	const lA = cA.map(shiftPoly), lB = cB.map(shiftPoly);
	const source = [];
	const pushPolySegs = (poly) => {
		for (const r of poly) {
			const n = r.length;
			for (let i = 0; i < n; i++) {
				const a = r[i], b = r[(i + 1) % n];
				if (samePoint(a, b, eps)) continue;
				source.push({
					a, b, cuts: [0, 1],
					x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]),
					y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]),
				});
			}
		}
	};
	for (const p of lA) pushPolySegs(p);
	for (const p of lB) pushPolySegs(p);
	if (!source.length) return [];
	source.sort((u, v) => u.x0 - v.x0);
	for (let l = 0; l < source.length; l++) {
		const sl = source[l];
		for (let r = l + 1; r < source.length; r++) {
			const sr = source[r];
			if (sr.x0 > sl.x1 + eps) break;
			if (sr.y1 < sl.y0 - eps || sr.y0 > sl.y1 + eps) continue;
			const [ca, cb] = segSplitParams(sl.a, sl.b, sr.a, sr.b, eps);
			if (ca.length) sl.cuts.push(...ca);
			if (cb.length) sr.cuts.push(...cb);
		}
	}
	const canonPts = new Map();
	const pKey = (p) => {
		const k = `${Math.round(p[0] * keyQ)},${Math.round(p[1] * keyQ)}`;
		if (!canonPts.has(k)) canonPts.set(k, p);
		return k;
	};
	const insideFn = mode === "subtract"
		? (pt) => insideUnionPolys(lA, pt) && !insideUnionPolys(lB, pt)
		: mode === "intersect"
			? (pt) => insideUnionPolys(lA, pt) && insideUnionPolys(lB, pt)
			: mode === "self_evenodd"
				? (pt) => pointInRings(lA[0], pt)
				: (pt) => insideUnionPolys(lA, pt);
	const seenUndir = new Set(), boundary = [];
	for (const e of source) {
		e.cuts.sort((a, b) => a - b);
		const cuts = [e.cuts[0]];
		for (let i = 1; i < e.cuts.length; i++) if (e.cuts[i] - cuts[cuts.length - 1] > 1e-9) cuts.push(e.cuts[i]);
		for (let i = 0; i + 1 < cuts.length; i++) {
			const t0 = cuts[i], t1 = cuts[i + 1];
			const a = [e.a[0] + (e.b[0] - e.a[0]) * t0, e.a[1] + (e.b[1] - e.a[1]) * t0];
			const b = [e.a[0] + (e.b[0] - e.a[0]) * t1, e.a[1] + (e.b[1] - e.a[1]) * t1];
			const ak = pKey(a), bk = pKey(b);
			if (ak === bk) continue;
			const uk = ak < bk ? `${ak}|${bk}` : `${bk}|${ak}`;
			if (seenUndir.has(uk)) continue;
			seenUndir.add(uk);
			const ca = canonPts.get(ak), cb = canonPts.get(bk);
			const dx = cb[0] - ca[0], dy = cb[1] - ca[1];
			const len = Math.hypot(dx, dy);
			if (len <= eps) continue;
			const mid = [(ca[0] + cb[0]) / 2, (ca[1] + cb[1]) / 2];
			const d = Math.min(1e-3, Math.max(1e-8, len * 0.01));
			const li = insideFn([mid[0] - (dy / len) * d, mid[1] + (dx / len) * d]);
			const ri = insideFn([mid[0] + (dy / len) * d, mid[1] - (dx / len) * d]);
			if (li === ri) continue;
			boundary.push(li ? { a: ca, b: cb, ak, bk, used: false } : { a: cb, b: ca, ak: bk, bk: ak, used: false });
		}
	}
	const uniq = new Map();
	for (const e of boundary) {
		const f = `${e.ak}>${e.bk}`, r = `${e.bk}>${e.ak}`;
		if (uniq.has(r)) uniq.delete(r);
		else if (!uniq.has(f)) uniq.set(f, e);
	}
	const edges = [...uniq.values()];
	const outgoing = new Map();
	for (const e of edges) {
		if (!outgoing.has(e.ak)) outgoing.set(e.ak, []);
		outgoing.get(e.ak).push(e);
	}
	const cwFromBack = (e, back) => {
		const ang = Math.atan2(e.b[1] - e.a[1], e.b[0] - e.a[0]);
		let d = ((back - ang) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
		return d < 1e-12 ? Math.PI * 2 : d;
	};
	const traced = [];
	for (const first of edges) {
		if (first.used) continue;
		first.used = true;
		const ring = [first.a, first.b];
		let prev = first.a, cur = first.b, curKey = first.bk;
		const startKey = first.ak;
		while (curKey !== startKey) {
			const cand = (outgoing.get(curKey) || []).filter((e) => !e.used);
			if (!cand.length) break;
			if (cand.length > 1) {
				const back = Math.atan2(cur[1] - prev[1], cur[0] - prev[0]) + Math.PI;
				cand.sort((u, v) => cwFromBack(u, back) - cwFromBack(v, back));
			}
			const nx = cand[0];
			nx.used = true;
			prev = cur; cur = nx.b; curKey = nx.bk;
			ring.push(cur);
			if (ring.length > edges.length + 1) break;
		}
		if (curKey === startKey && ring.length >= 4) {
			for (const cyc of splitRingCycles(ring, pKey)) {
				const s = sanitizeRing(cyc.map((p) => [p[0] + ox, p[1] + oy]), eps, areaEps);
				if (s) traced.push(s);
			}
		}
	}
	return nestRingsToPolygons(traced, eps, areaEps);
}
const unionPolygons = (inputPolys, eps = GEOM_EPS, areaEps = AREA_EPS) => planarOp(inputPolys, null, "union", eps, areaEps);
const subtractPolygons = (polysA, polysB, eps = GEOM_EPS, areaEps = AREA_EPS) => planarOp(polysA, polysB, "subtract", eps, areaEps);
const intersectPolygons = (polysA, polysB, eps = GEOM_EPS, areaEps = AREA_EPS) => planarOp(polysA, polysB, "intersect", eps, areaEps);
function cleanRingToPolygons(ring, eps = GEOM_EPS, areaEps = AREA_EPS) {
	const s = sanitizeRing(ring, eps, areaEps);
	if (!s) return [];
	if (isRingSimple(s, eps)) return [[s]];
	return planarOp([[s]], null, "self_evenodd", eps, areaEps);
}
function strictlyInsidePoly(polyRings, pt, eps = 1e-6) {
	if (!pointInRing(pt, polyRings[0])) return false;
	for (let i = 1; i < polyRings.length; i++) if (pointInRing(pt, polyRings[i])) return false;
	for (const r of polyRings) {
		const n = r.length;
		for (let i = 0; i < n; i++) if (distSeg(pt, r[i], r[(i + 1) % n]) < eps) return false;
	}
	return true;
}
function polygonsStrictlyOverlap(polyA, polyB, eps = 1e-6) {
	if (!bboxHit(ringBBox(polyA[0]), ringBBox(polyB[0]), 0)) return false;
	for (const r of polyA) {
		const n = r.length;
		for (let i = 0; i < n; i++) {
			if (strictlyInsidePoly(polyB, r[i], eps)) return true;
			const nxt = r[(i + 1) % n];
			if (strictlyInsidePoly(polyB, [(r[i][0] + nxt[0]) / 2, (r[i][1] + nxt[1]) / 2], eps)) return true;
		}
	}
	for (const r of polyB) {
		const n = r.length;
		for (let i = 0; i < n; i++) {
			if (strictlyInsidePoly(polyA, r[i], eps)) return true;
			const nxt = r[(i + 1) % n];
			if (strictlyInsidePoly(polyA, [(r[i][0] + nxt[0]) / 2, (r[i][1] + nxt[1]) / 2], eps)) return true;
		}
	}
	for (const ra of polyA) {
		for (const rb of polyB) {
			for (let i = 0; i < ra.length; i++) {
				for (let j = 0; j < rb.length; j++) {
					if (segmentsProperlyCross(ra[i], ra[(i + 1) % ra.length], rb[j], rb[(j + 1) % rb.length], eps)) return true;
				}
			}
		}
	}
	return false;
}
// 提取落在瓦片四条接缝边上的边缘线段（容差 tol 用于跨分辨率匹配）
function extractSeamEdges(polys, b, tol = 0) {
	const edges = [];
	if (!b) return edges;
	for (const poly of polys) {
		const r = poly[0], n = r.length;
		for (let i = 0; i < n; i++) {
			const ga = r[i], gb = r[(i + 1) % n];
			if (ga[0] === gb[0] && ga[1] === gb[1]) continue;
			if (Math.abs(ga[0] - b.minR) <= tol && Math.abs(gb[0] - b.minR) <= tol && ga[1] !== gb[1]) {
				edges.push({ axis: "x", val: ga[0], lo: Math.min(ga[1], gb[1]), hi: Math.max(ga[1], gb[1]), side: "W" });
			} else if (Math.abs(ga[0] - b.maxR) <= tol && Math.abs(gb[0] - b.maxR) <= tol && ga[1] !== gb[1]) {
				edges.push({ axis: "x", val: ga[0], lo: Math.min(ga[1], gb[1]), hi: Math.max(ga[1], gb[1]), side: "E" });
			}
			if (Math.abs(ga[1] - b.minN) <= tol && Math.abs(gb[1] - b.minN) <= tol && ga[0] !== gb[0]) {
				edges.push({ axis: "y", val: ga[1], lo: Math.min(ga[0], gb[0]), hi: Math.max(ga[0], gb[0]), side: "S" });
			} else if (Math.abs(ga[1] - b.maxN) <= tol && Math.abs(gb[1] - b.maxN) <= tol && ga[0] !== gb[0]) {
				edges.push({ axis: "y", val: ga[1], lo: Math.min(ga[0], gb[0]), hi: Math.max(ga[0], gb[0]), side: "N" });
			}
		}
	}
	return edges;
}

// ---- 可选 WGS-84 bbox 安全多环裁剪（替代旧单环 Sutherland-Hodgman，消除凹面零宽桥自相交） ----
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
function clipRingHalfPlane(ring, axis, bound, keepGreater, eps = 1e-11, areaEps = 1e-15) {
	const s = sanitizeRing(ring, eps, areaEps);
	if (!s) return [];
	const open = s.slice(0, -1), n = open.length;
	const strictInside = keepGreater ? (p) => p[axis] > bound + eps : (p) => p[axis] < bound - eps;
	const strictOutside = keepGreater ? (p) => p[axis] < bound - eps : (p) => p[axis] > bound + eps;
	if (!open.some(strictInside)) return [];
	if (!open.some(strictOutside)) return [s];
	let start = -1;
	for (let i = 0; i < n; i++) if (strictOutside(open[i])) { start = i; break; }
	const subpaths = [], crossings = [];
	const pushC = (pt, sp, end, slope) => { crossings.push({ point: pt, along: pt[1 - axis], slope, idx: crossings.length, sp, end }); return crossings.length - 1; };
	let run = null, runEntry = -1;
	for (let step = 0; step < n; step++) {
		const a = open[(start + step) % n], b = open[(start + step + 1) % n];
		const inA = strictInside(a), inB = strictInside(b);
		if (inA && inB) { if (!run) { run = [a.slice()]; runEntry = -1; } run.push(b.slice()); continue; }
		if (!inA && !inB) continue;
		const den = b[axis] - a[axis];
		if (Math.abs(den) <= eps) continue;
		const t = Math.max(0, Math.min(1, (bound - a[axis]) / den));
		const c = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
		c[axis] = bound;
		if (inB) {
			run = [c, b.slice()];
			runEntry = pushC(c, subpaths.length, "entry", (b[1 - axis] - a[1 - axis]) / Math.abs(den));
		} else {
			if (!run) { run = [a.slice()]; runEntry = pushC(a.slice(), subpaths.length, "entry", 0); }
			run.push(c);
			const exitKey = pushC(c, subpaths.length, "exit", (a[1 - axis] - b[1 - axis]) / Math.abs(den));
			subpaths.push({ points: run, entryKey: runEntry, exitKey });
			run = null; runEntry = -1;
		}
	}
	if (run) subpaths.push({ points: run, entryKey: runEntry, exitKey: pushC(run[0], subpaths.length, "exit", 0) });
	if (!subpaths.length) return [];
	const order = crossings.map((_, i) => i).sort((i, j) => (crossings[i].along - crossings[j].along) || (crossings[i].slope - crossings[j].slope) || (crossings[i].idx - crossings[j].idx));
	const partner = new Array(crossings.length).fill(-1);
	for (let i = 0; i + 1 < order.length; i += 2) { partner[order[i]] = order[i + 1]; partner[order[i + 1]] = order[i]; }
	const pKey = (p) => `${Math.round(p[0] * 1e9)},${Math.round(p[1] * 1e9)}`;
	const rings = [], used = new Array(subpaths.length).fill(false);
	for (let seed = 0; seed < subpaths.length; seed++) {
		if (used[seed]) continue;
		const startKey = subpaths[seed].entryKey, pts = [];
		let cur = seed, fwd = true;
		for (let guard = 0; guard <= subpaths.length + 2; guard++) {
			used[cur] = true;
			const seq = fwd ? subpaths[cur].points : subpaths[cur].points.slice().reverse();
			for (let i = pts.length ? 1 : 0; i < seq.length; i++) pts.push(seq[i].slice());
			const next = partner[fwd ? subpaths[cur].exitKey : subpaths[cur].entryKey];
			if (next < 0) break;
			pts.push(crossings[next].point.slice());
			if (next === startKey) break;
			cur = crossings[next].sp;
			fwd = crossings[next].end === "entry";
		}
		const closed = closeRing(pts, eps);
		if (closed.length >= 4) {
			for (const cyc of splitRingCycles(closed, pKey)) {
				const cl = sanitizeRing(cyc, eps, areaEps);
				if (cl) rings.push(cl);
			}
		}
	}
	return rings;
}
function clipRingToRectMulti(ring, [minX, minY, maxX, maxY], eps = 1e-11, areaEps = 1e-15) {
	let rs = [closeRing(ring, eps)];
	for (const [ax, bd, kg] of [[0, minX, true], [0, maxX, false], [1, minY, true], [1, maxY, false]]) {
		rs = rs.flatMap((r) => clipRingHalfPlane(r, ax, bd, kg, eps, areaEps));
		if (!rs.length) return [];
	}
	return rs.filter((r) => r.length >= 4);
}
function clipPolygonToRect(polyRings, bbox, eps = 1e-11, areaEps = 1e-15) {
	if (!polyRings || !polyRings.length) return [];
	const outer = clipRingToRectMulti(polyRings[0], bbox, eps, areaEps);
	if (!outer.length) return [];
	const oPolys = outer.flatMap((r) => cleanRingToPolygons(r, eps, areaEps));
	if (polyRings.length === 1) return oPolys;
	const holes = polyRings.slice(1).flatMap((h) => clipRingToRectMulti(h, bbox, eps, areaEps)).flatMap((r) => cleanRingToPolygons(r, eps, areaEps));
	return holes.length ? subtractPolygons(oPolys, holes, eps, areaEps) : oPolys;
}
function clipFeatureToBbox(feature, bbox) {
	const geometry = feature.geometry;
	if (!geometry) return null;
	if (geometry.type === "Point") {
		return insideBbox(geometry.coordinates, bbox) ? feature : null;
	}
	if (geometry.type === "LineString" || geometry.type === "MultiLineString") {
		const lines = geometry.type === "LineString" ? [geometry.coordinates] : geometry.coordinates;
		const parts = lines.flatMap((l) => clipLine(l, bbox));
		if (!parts.length) return null;
		return { ...feature, geometry: parts.length === 1
			? { type: "LineString", coordinates: parts[0] }
			: { type: "MultiLineString", coordinates: parts } };
	}
	if (geometry.type === "Polygon" || geometry.type === "MultiPolygon") {
		const polys = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
		const clipped = normalizeWgsPolygons(polys.flatMap((p) => clipPolygonToRect(p, bbox)));
		if (!clipped.length) return null;
		return { ...feature, geometry: clipped.length === 1
			? { type: "Polygon", coordinates: clipped[0] }
			: { type: "MultiPolygon", coordinates: clipped } };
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

// ---- 官方样式映射（amap_style_class_map.json 与 amap_style_compiled.json，同目录；缺失优雅降级） ----
// 来源：https://o4.amap.com/style/2.0.2.45/v1/json/1_0_s_migrate（与同路径 pbf 同源，见 amap_style_analysis.md）
const VALID_ZOOMS = [3, 6, 8, 10, 12, 14];
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
let STYLE_MAP = null;
function styleMap() {
	if (STYLE_MAP !== null) return STYLE_MAP;
	try {
		STYLE_MAP = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, "amap_style_class_map.json"), "utf8"));
	} catch {
		STYLE_MAP = false;
	}
	return STYLE_MAP;
}
let COMPILED_STYLE = null;
function compiledStyle() {
	if (COMPILED_STYLE !== null) return COMPILED_STYLE;
	try {
		COMPILED_STYLE = JSON.parse(fs.readFileSync(path.join(SCRIPT_DIR, "amap_style_compiled.json"), "utf8"));
	} catch {
		COMPILED_STYLE = false;
	}
	return COMPILED_STYLE;
}
function pickStyleSeg(segs, z) {
	if (!Array.isArray(segs) || !segs.length) return null;
	const exact = segs.find((s) => {
		const z0 = s.z0 ?? s.z?.[0] ?? 0;
		const z1 = s.z1 ?? s.z?.[1] ?? 30;
		return z0 <= z && z <= z1;
	});
	if (exact) return exact;
	let best = segs[0], bestDist = Infinity;
	for (const s of segs) {
		const z0 = s.z0 ?? s.z?.[0] ?? 0;
		const z1 = s.z1 ?? s.z?.[1] ?? 30;
		const d = z < z0 ? z0 - z : z - z1;
		if (d < bestDist) { bestDist = d; best = s; }
	}
	return best;
}
function lookupRegionSeg(compiled, sm, mk, sk, z) {
	const key = `${mk ?? 30001}|${sk ?? 1}`;
	const cSeg = compiled && compiled.region ? pickStyleSeg(compiled.region[key], z) : null;
	const mSeg = sm && sm.regionSub ? pickStyleSeg(sm.regionSub[key], z) : null;
	if (!cSeg && !mSeg) return null;
	return {
		color: cSeg?.fc ?? mSeg?.color ?? null,
		cls: mSeg?.cls ?? (cSeg?.rc ? REGION_CLASS_ZH[cSeg.rc] : null) ?? null,
		rc: cSeg?.rc ?? null,
	};
}
function lookupRoadSeg(compiled, mk, sk, z) {
	if (!compiled || !compiled.road || mk == null) return null;
	const segs = compiled.road[`${mk}|${sk}`] || compiled.road[`${mk}|1`];
	return pickStyleSeg(segs, z);
}
function lookupPoiSeg(compiled, mk, sk, z) {
	if (!compiled || !compiled.poi) return null;
	const m = mk ?? 12024;
	const segs = compiled.poi[`${m}|${sk}`] || compiled.poi[`12024|${sk}`];
	return pickStyleSeg(segs, z);
}
function lookupBuildingStyle(compiled, sk) {
	if (compiled && compiled.building) {
		const hit = compiled.building[String(sk)] || compiled.building["1"];
		if (hit) return { rc: hit.rc, wc: hit.wc };
	}
	return { rc: "#F5F3EE", wc: "#EBE8E1" };
}

const REGION_CLASSES = ["water", "green", "parcel", "harbor", "airport", "top", "other", "line"];
const REGION_CLASS_ZH = {
	water: "水面",
	green: "绿地",
	parcel: "街区地块",
	harbor: "港口",
	airport: "机场",
	top: "顶层小面",
	other: "其他面",
	line: "区域线",
};
const ROAD_MAIN_CLASS = {
	20001: "高速路",
	20002: "国道",
	20003: "主干道",
	20004: "省道",
	20007: "次干道",
	20008: "支路",
	20009: "巷道/内部道路",
	20010: "铁路",
	20011: "水系线/海岸线",
	20012: "小区内部路",
	20013: "园区内部路",
	20014: "水系/河流线",
	20015: "轨道交通线",
	20016: "步行街/特殊路",
	20017: "桥梁/隧道/场地线",
	20018: "在建道路",
	20020: "绿道",
	20023: "铁路干线",
	20024: "景区道路",
	20030: "铁路/灰色干线",
	20038: "国界/省界线",
	20040: "山脉注记线",
};
const ROAD_SUB_CLASS = {
	1: "常规路面",
	2: "立交/出入口",
	3: "隧道",
	5: "支路变体",
	9: "在建工程",
	10: "在建工程",
	11: "在建工程",
};
function regionLineClassOf(mk, sk, roadCls) {
	if (mk === 20014 && sk === 2) return "宽河注记线(无实线)";
	if (mk === 20014 && sk === 1) return "窄河/水系线";
	if (mk === 20011) return "海岸线/水系边线";
	if (mk === 20040) return "山脉注记线(无实线)";
	if (mk === 20038) return "国界/省界线";
	if (mk === 20010 || mk === 20023 || mk === 20030) return "铁路线";
	if (mk === 20017) return "场地/设施线";
	return roadCls || "区域线";
}
function isGarbageClassLabel(cls) {
	return !cls || cls.includes("未分类") || cls.includes("兜底") || cls.includes("未定级");
}
function resolvePoiRenderClass(mk, sk, icon, styleColor, poiKeyCls, mkCls, sm) {
	if (icon) {
		const icCls = sm && sm.iconClass ? sm.iconClass[icon] : null;
		if (icCls) return icCls;
		if (poiKeyCls) return poiKeyCls;
		return `图标:${icon}`;
	}
	if (poiKeyCls) return poiKeyCls;
	if (mk === 10002) return "水系名称";
	if (mk === 10007) return "地标/景点注记";
	if (mk === 10031) return "广场注记";
	if (mk === 10005) return "轨道/公交注记";
	if (mk === 10001) return "公共交通注记";
	if (styleColor === "#9DA7C2") return "楼栋号/门牌";
	if (styleColor === "#989DAB") return "写字楼/地址注记";
	if (!isGarbageClassLabel(mkCls)) return mkCls;
	return `注记:${mk ?? 12024}|${sk}`;
}
function resolveRoadRenderClass(mk, mkCls) {
	if (mk != null && ROAD_MAIN_CLASS[mk]) return ROAD_MAIN_CLASS[mk];
	if (!isGarbageClassLabel(mkCls)) return mkCls;
	return mk != null ? `道路(${mk})` : "未定级道路";
}
function resolveRegionRenderClass(mk, sk, drawOrder, regionClass) {
	if (regionClass === "water") return "水面";
	if (regionClass === "green") {
		if (mk === 30002 && (sk === 19 || sk === 20 || sk === 21 || sk === 28)) return "休闲/体育绿地";
		return "绿地";
	}
	if (regionClass === "airport") return "机场";
	if (regionClass === "harbor") return "港口码头";
	if (regionClass === "top") return "广场/顶层设施";
	if (mk === 30003) return "专题/场站功能面";
	if (mk === 30002) {
		if ([11, 23, 30, 38, 48].includes(sk)) return "商业/综合体地块";
		if ([3, 25, 31, 34, 42, 43, 53].includes(sk)) return "科教/公共机构地块";
		if ([8, 29, 36, 45].includes(sk)) return "医疗/卫生地块";
		if ([7, 24, 35, 49, 54].includes(sk)) return "文体/特色暖色地块";
		if ([19, 20, 21, 28].includes(sk)) return "休闲/体育绿地";
		if (sk === 22) return "场馆/半透明底板";
		if ([1, 2, 4, 12, 32, 41].includes(sk)) return "常规街区地块";
	}
	if (mk === 30001) {
		if (sk === 30) return "文体/特色暖色地块";
		if ([1, 4, 29, 31].includes(sk)) return "常规街区地块";
	}
	if (mk === 30005 && sk <= 6) return "常规街区地块";
	if (regionClass === "parcel") return `其他地块(${mk ?? 30001}|${sk})`;
	return "其他面";
}
function resolveRegionLineRenderClass(mk, sk, isLabelOnly, mkCls) {
	if (mk === 20014 && sk === 2) return "宽河注记线(无实线)";
	if (mk === 20040) return "山脉注记线(无实线)";
	if (mk === 20014 && sk === 1) return "窄河/水系线";
	if (mk === 20011) return "海岸线/水系边线";
	if (mk === 20038) return "国界/省界线";
	if (mk === 20010 || mk === 20023 || mk === 20030) return "铁路线";
	if (mk === 20017) return "场地/设施线";
	if (isLabelOnly) return "注记引导线(无实线)";
	if (mk != null && ROAD_MAIN_CLASS[mk]) return ROAD_MAIN_CLASS[mk];
	if (!isGarbageClassLabel(mkCls)) return mkCls;
	return `区域线(${mk ?? ""}|${sk})`;
}
function resolveBuildingRenderClass(sk) {
	if (sk === 11) return "公共/科教建筑";
	if (sk === 13 || sk === 23) return "医疗/服务建筑";
	if (sk === 18) return "商业/历史建筑";
	if (sk === 20 || sk === 26) return "综合体/商场建筑";
	if (sk === 21 || sk === 22 || sk === 24 || sk === 25) return "玻璃幕墙/特殊建筑";
	return "常规建筑";
}
function resolveTransitRenderClass(cont, mk, sk, icon, styleColor, poiKeyCls, mkCls, sm) {
	if (cont === "lines") return "轨道交通线";
	if (cont === "points") {
		if (mk === 10005 && sk === 54) return "地铁站";
		if (mk === 10005 && sk === 41) return "公交线路编号";
		const cls = resolvePoiRenderClass(mk, sk, icon, styleColor, poiKeyCls, mkCls, sm);
		return (cls.startsWith("注记:") || cls.startsWith("图标:")) ? "交通站点" : cls;
	}
	return "轨道交通场站";
}
function applyRoadStyle(rec, rs, isLabelOnly) {
	if (!rs) return;
	if (isLabelOnly) {
		if (rs.fs != null) rec.font_size = rs.fs;
		if (rs.ffc) rec.font_color = rs.ffc;
		if (rs.fsc) rec.font_halo = rs.fsc;
		return;
	}
	if (rs.fc && !(rs.fc === "#000000" && rs.w == null)) rec.style_color = rs.fc;
	if (rs.sc && !(rs.sc === "#000000" && rs.sw == null)) rec.stroke_color = rs.sc;
	if (rs.w != null) rec.line_w = rs.w;
	if (rs.sw != null) rec.stroke_w = rs.sw;
	if (rs.lt != null) rec.line_type = rs.lt;
	if (rs.st != null) rec.stroke_type = rs.st;
	if (rs.fs != null) rec.font_size = rs.fs;
	if (rs.ffc) rec.font_color = rs.ffc;
	if (rs.fsc) rec.font_halo = rs.fsc;
}
function applyPoiStyle(rec, ps) {
	if (!ps) return;
	if (ps.c) rec.style_color = ps.c;
	if (ps.sc) rec.halo_color = ps.sc;
	if (ps.fs != null) rec.font_size = ps.fs;
	if (ps.ic) rec.icon = ps.ic;
	if (ps.bg) rec.bg_icon = ps.bg;
	if (ps.bs != null) rec.icon_scale = ps.bs;
	if (ps.sw != null) rec.icon_w = ps.sw;
	if (ps.sh != null) rec.icon_h = ps.sh;
	if (ps.fl != null) rec.style_flags = ps.fl;
}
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

// 从单个 parsed tile 提取要素到全局精确整数格网 (R, N)（含完整属性、统一分类与官方编译样式）
function extractTileFeaturesInt(parsed, layerName, opts = {}) {
	const recs = [];
	const wantClass = layerName.startsWith("region_") ? layerName.slice(7) : null;
	const sm = styleMap();
	const compiled = compiledStyle();
	const z0 = parsed.z;
	for (const l of parsed.layers) {
		if (wantClass ? l.name !== "region" : l.name !== layerName || !l.load) continue;
		const groupSets = l.type === 2
			? [["polygons", l.load.polygons || []], ["lines", l.load.lines || []]]
			: l.type === 4
				? [["lines", l.load.lines || []], ["points", l.load.points || []], ["polygons", l.load.polygons || []]]
				: [[null, l.load.points || l.load.roadLines || l.load.buildings || l.load.polygons || l.load.lines || []]];
		for (const [cont, gs] of groupSets) {
			for (const g of gs || []) {
				const res = g.resolution ?? 12;
				const resAssumed = g.resolution == null;
				for (const { meta, feats: its } of itemsOf(g)) {
					const isLine = l.type === 2 && cont === "lines";
					const rk = resolveKeys(l.name, g.mainKey, g.subKey);
					const keyPair = rk.mk != null ? `${rk.mk}|${rk.sk}` : `|${rk.sk}`;
					const regSeg = (l.type === 2 && !isLine) || (l.type === 4 && cont === "polygons")
						? lookupRegionSeg(compiled, sm, rk.mk, rk.sk, z0)
						: null;
					const regionClass = l.type === 2
						? regionClassOf(rk.mk, rk.sk, meta.drawOrder, isLine, regSeg ? regSeg.cls : null)
						: (l.type === 4 && cont === "polygons")
							? regionClassOf(rk.mk, rk.sk, meta.drawOrder, false, regSeg ? regSeg.cls : null)
							: null;
					if (wantClass && regionClass !== wantClass) continue;
					const roadSeg = (l.type === 1 || isLine || (l.type === 4 && cont === "lines"))
						? lookupRoadSeg(compiled, rk.mk, rk.sk, z0)
						: null;
					const poiSeg = (l.type === 0 || (l.type === 4 && cont === "points"))
						? lookupPoiSeg(compiled, rk.mk, rk.sk, z0)
						: null;
					const bldStyle = l.type === 3 ? lookupBuildingStyle(compiled, rk.sk) : null;
					const isLabelOnly = isLine && (
						(roadSeg != null && roadSeg.w == null && roadSeg.sw == null)
						|| (rk.mk === 20014 && rk.sk === 2)
						|| rk.mk === 20040
					);
					const mkInfo = rk.mk != null
						? ((sm && sm.mainKey && sm.mainKey[String(rk.mk)]) || (compiled && compiled.main_key_meta && compiled.main_key_meta[String(rk.mk)]) || null)
						: null;
					for (const f of its) {
						if (!f || typeof f !== "object") continue;
						const baseProps = propsOf(f);
						if (opts.dropLabelLines && isLabelOnly && !baseProps.name) continue;
						const rec = {
							layer: l.name,
							sub: l.type === 2 ? (isLine ? "line" : "poly") : cont,
							mainKey: rk.mk,
							subKey: rk.sk,
							key_pair: keyPair,
							resolution: res,
							tile: `${parsed.z}_${parsed.x}_${parsed.y}`,
							layer_tile: `${l.z}_${l.x}_${l.y}`,
							minZoom: meta.minZoom ?? null,
							maxZoom: meta.maxZoom ?? null,
							drawOrder: meta.drawOrder ?? null,
						};
						if (resAssumed) rec._resAssumed = true;
						if (rk.mkSrc !== "wire" || rk.skSrc !== "wire") rec.keySrc = `${rk.mkSrc}/${rk.skSrc}`;
						if (rk.mkSrc !== "wire") rec.mainKeyWire = g.mainKey ?? null;
						if (rk.skSrc !== "wire") rec.subKeyWire = g.subKey ?? null;
						if (mkInfo) {
							if (mkInfo.kind) rec.style_kind = mkInfo.kind;
							if (mkInfo.class) rec.style_class = mkInfo.class;
							if (mkInfo.conf) rec.style_conf = mkInfo.conf;
							if (mkInfo.zoom) rec.style_zoom = `${mkInfo.zoom[0]}-${mkInfo.zoom[1]}`;
						}
						// 先合入 wire 全属性（含 name_* / uid / rank / rti / shield / bz / height_m / 未知 fN）
						Object.assign(rec, baseProps);
						// 再按图层补齐统一分类（render_cls / style_code）与官方编译样式
						rec.style_code = keyPair;
						if (l.type === 0) {
							const pk = (sm && sm.poiKey && sm.poiKey[keyPair]) || null;
							const cp = (compiled && compiled.poi_class && compiled.poi_class[keyPair]) || null;
							const skFallback = rk.mk === 12024 && sm && sm.poiSubKey ? sm.poiSubKey[String(rk.sk)] : null;
							const pc = pk || (cp ? { class: cp, conf: "高", source: "compiled" } : skFallback);
							if (pc && pc.class) {
								rec.poi_class = pc.class;
								if (pc.conf) rec.poi_conf = pc.conf;
								if (pc.source) rec.poi_source = pc.source;
							}
							applyPoiStyle(rec, poiSeg);
							rec.render_cls = resolvePoiRenderClass(
								rk.mk, rk.sk, rec.icon || null, rec.style_color || null,
								rec.poi_class || null, rec.style_class || null, sm
							);
							if (rec.poi_class && rec.poi_class !== rec.render_cls) rec.sub_cls = rec.poi_class;
							rec.category = rec.render_cls;
						} else if (l.type === 1) {
							const roadCls = resolveRoadRenderClass(rk.mk, rec.style_class || null);
							const roadSub = ROAD_SUB_CLASS[rk.sk] || null;
							rec.road_class = roadCls;
							rec.render_cls = roadCls;
							if (roadSub) { rec.road_sub_class = roadSub; rec.sub_cls = roadSub; }
							rec.category = roadCls;
							if (roadSub) rec.sub_category = roadSub;
							applyRoadStyle(rec, roadSeg, false);
						} else if (l.type === 2 && !isLine) {
							rec.region_class = regionClass;
							rec.region_grp = regionClass;
							const rCls = resolveRegionRenderClass(rk.mk, rk.sk, meta.drawOrder, regionClass);
							rec.render_cls = rCls;
							const clsZh = (regSeg && regSeg.cls) || REGION_CLASS_ZH[regionClass] || "其他面";
							rec.region_class2 = clsZh;
							rec.category = rCls;
							if (regSeg && regSeg.color) rec.style_color = regSeg.color;
						} else if (isLine) {
							rec.region_class = "line";
							const baseRoadCls = (rk.mk != null ? ROAD_MAIN_CLASS[rk.mk] : null) || rec.style_class || null;
							const lineCls = resolveRegionLineRenderClass(rk.mk, rk.sk, isLabelOnly, baseRoadCls);
							rec.line_class = lineCls;
							rec.render_cls = lineCls;
							if (isLabelOnly) rec.label_only = true;
							rec.category = lineCls;
							applyRoadStyle(rec, roadSeg, isLabelOnly);
						} else if (l.type === 3) {
							rec.style_kind = rec.style_kind || "building";
							rec.style_class = "建筑物";
							rec.render_cls = resolveBuildingRenderClass(rk.sk);
							rec.category = rec.render_cls;
							if (bldStyle) {
								rec.roof_color = bldStyle.rc;
								rec.wall_color = bldStyle.wc;
							}
						} else if (l.type === 4) {
							const tType = cont === "lines" ? "line" : cont === "points" ? "point" : "polygon";
							rec.transit_type = tType;
							rec.geom_role = tType;
							if (cont === "lines") {
								if (rk.mk === 20015) {
									rec.line_code = (meta.drawOrder != null && meta.drawOrder >= 10000)
										? meta.drawOrder - 10000
										: rk.sk;
								}
								rec.render_cls = resolveTransitRenderClass(cont, rk.mk, rk.sk, null, null, null, rec.style_class || null, sm);
								rec.category = rec.render_cls;
								rec.sub_category = rec.name || (rec.line_code != null ? `${rec.line_code}号线/线` : "轨道线");
								applyRoadStyle(rec, roadSeg, false);
							} else if (cont === "points") {
								const pk = (sm && sm.poiKey && sm.poiKey[keyPair]) || null;
								const cp = (compiled && compiled.poi_class && compiled.poi_class[keyPair]) || null;
								const pcCls = (pk && pk.class) || cp
									|| (rk.mk === 10005 && rk.sk === 54 ? "地铁站" : (rk.mk === 10005 && rk.sk === 41 ? "公交线路编号" : null));
								if (pcCls) {
									rec.poi_class = pcCls;
									if (pk && pk.conf) rec.poi_conf = pk.conf;
									if (pk && pk.source) rec.poi_source = pk.source;
								}
								applyPoiStyle(rec, poiSeg);
								rec.render_cls = resolveTransitRenderClass(cont, rk.mk, rk.sk, rec.icon || null, rec.style_color || null, pcCls, rec.style_class || null, sm);
								rec.category = rec.render_cls;
							} else {
								rec.region_class = regionClass;
								if (regSeg && regSeg.cls) rec.region_class2 = regSeg.cls;
								rec.render_cls = resolveTransitRenderClass(cont, rk.mk, rk.sk, null, null, null, rec.style_class || null, sm);
								rec.category = rec.render_cls;
								if (regSeg && regSeg.color) rec.style_color = regSeg.color;
							}
						}
						if ((l.type === 0 || (l.type === 4 && cont === "points")) && f.pos && f.pos.length >= 2) {
							const { pts, sw0 } = path2GlobalInt(f.pos, l.x, l.y, l.z, res);
							if (pts.length) recs.push({ kind: "point", point: pts[0], sw0, properties: rec });
						} else if (f.polygons) {
							const rawRings = [];
							let sw0 = 0, bounds = null, sanitized = false;
							for (const gp of f.polygons) {
								if (!gp.polygon || gp.polygon.length < 6) continue;
								const resInt = path2GlobalInt(gp.polygon, l.x, l.y, l.z, res);
								sw0 = resInt.sw0;
								bounds = resInt.bounds;
								const cp = cleanRingToPolygons(resInt.pts);
								if (cp.length !== 1 || cp[0].length !== 1 || cp[0][0].length !== closeRing(resInt.pts).length) sanitized = true;
								for (const poly of cp) for (const rr of poly) rawRings.push(rr);
							}
							// 同一 PolygonFeature 内多环按包含关系装配孔洞；不相连的面保持为独立要素以支持逐面 LOD 去重和接缝缝合
							for (const poly of nestRingsToPolygons(rawRings)) {
								recs.push({
									kind: "polygon", polys: [poly], sw0, bounds,
									properties: { ...rec, geom: "poly" },
									...(sanitized ? { _sanitized: 1 } : {}),
								});
							}
						} else if (f.polygon) {
							if (f.polygon.length < 6) continue;
							const resInt = path2GlobalInt(f.polygon, l.x, l.y, l.z, res);
							const cp = cleanRingToPolygons(resInt.pts);
							const sanitized = cp.length !== 1 || cp[0].length !== 1 || cp[0][0].length !== closeRing(resInt.pts).length;
							const polys = nestRingsToPolygons(cp.flatMap((p) => p));
							if (polys.length) {
								recs.push({
									kind: "polygon", polys, sw0: resInt.sw0, bounds: resInt.bounds,
									properties: { ...rec, geom: "poly" },
									...(sanitized ? { _sanitized: 1 } : {}),
								});
							}
						} else if (f.line) {
							if (f.line.length < 4) continue;
							const resInt = path2GlobalInt(f.line, l.x, l.y, l.z, res);
							if (resInt.pts.length >= 2) {
								recs.push({ kind: "line", line: resInt.pts, sw0: resInt.sw0, properties: { ...rec, geom: "line" } });
							}
						}
					}
				}
			}
		}
	}
	return recs;
}

function setIfVal(out, key, val) {
	if (val !== undefined && val !== null && val !== "") out[key] = val;
}
function formatExportProperties(p, rawAttrs = false) {
	if (!p) return {};
	const out = {};
	const layer = p.layer;
	const isRegLine = layer === "region" && p.sub === "line";
	setIfVal(out, "render_cls", p.render_cls);
	setIfVal(out, "style_code", p.style_code || p.key_pair);

	if (layer === "poi") {
		setIfVal(out, "name", p.name);
		if (p.sub_cls && p.sub_cls !== p.render_cls) setIfVal(out, "sub_cls", p.sub_cls);
		setIfVal(out, "icon", p.icon);
		setIfVal(out, "color", p.style_color);
		setIfVal(out, "font_size", p.font_size);
		setIfVal(out, "rti", p.rti);
		if (p.name_en && p.name_en !== p.name) setIfVal(out, "name_en", p.name_en);
	} else if (layer === "road") {
		setIfVal(out, "name", p.name);
		setIfVal(out, "sub_cls", p.sub_cls || p.road_sub_class);
		setIfVal(out, "shield", p.shield);
		setIfVal(out, "color", p.style_color);
		setIfVal(out, "stroke", p.stroke_color);
		setIfVal(out, "line_w", p.line_w);
		if (p.name_en && p.name_en !== p.name) setIfVal(out, "name_en", p.name_en);
	} else if (layer === "region" && !isRegLine) {
		setIfVal(out, "region_grp", p.region_grp || p.region_class);
		setIfVal(out, "name", p.name);
		setIfVal(out, "color", p.style_color);
		setIfVal(out, "draw_order", p.drawOrder);
	} else if (isRegLine) {
		setIfVal(out, "name", p.name);
		if (p.label_only) out.label_only = true;
		if (!p.label_only) {
			setIfVal(out, "color", p.style_color);
			setIfVal(out, "line_w", p.line_w);
		}
		setIfVal(out, "font_color", p.font_color);
	} else if (layer === "building") {
		setIfVal(out, "height_m", p.height_m);
		setIfVal(out, "name", p.name);
		setIfVal(out, "bz", p.bz);
		setIfVal(out, "roof_color", p.roof_color);
		setIfVal(out, "wall_color", p.wall_color);
	} else if (layer === "transit") {
		setIfVal(out, "name", p.name);
		setIfVal(out, "geom_role", p.geom_role || p.transit_type);
		setIfVal(out, "line_code", p.line_code);
		setIfVal(out, "icon", p.icon);
		setIfVal(out, "color", p.style_color);
		setIfVal(out, "line_w", p.line_w);
		setIfVal(out, "rti", p.rti);
	} else {
		setIfVal(out, "name", p.name);
	}

	if (rawAttrs) {
		for (const [k, v] of Object.entries(p)) {
			if (k in out) continue;
			if (k === "category" || k === "sub_category" || k === "key_pair") continue;
			if (v !== undefined) out[k] = v;
		}
	}
	return out;
}

function emitGeoJsonFeature(rec, rawAttrs = false) {
	const properties = formatExportProperties(rec.properties, rawAttrs);
	if (rec.kind === "point") {
		return { type: "Feature", properties, geometry: { type: "Point", coordinates: globalIntToWgs84(rec.point, rec.sw0) } };
	}
	if (rec.kind === "line") {
		return { type: "Feature", properties, geometry: { type: "LineString", coordinates: rec.line.map((p) => globalIntToWgs84(p, rec.sw0)) } };
	}
	const wgsPolys = normalizeWgsPolygons(
		rec.polys.map((poly) => poly.map((r) => r.map((p) => globalIntToWgs84(p, rec.sw0))))
	);
	if (!wgsPolys.length) return null;
	return {
		type: "Feature",
		properties,
		geometry: wgsPolys.length > 1
			? { type: "MultiPolygon", coordinates: wgsPolys }
			: { type: "Polygon", coordinates: wgsPolys[0] },
	};
}

// 兼容导出：从单个 parsed tile 直接提取 WGS-84 GeoJSON features（已做整数域清洗与孔洞嵌套）
export function layerFeatures(parsed, layerName, opts = {}) {
	const rawAttrs = !!opts?.rawAttrs;
	return extractTileFeaturesInt(parsed, layerName, opts).map((r) => emitGeoJsonFeature(r, rawAttrs)).filter(Boolean);
}

// ---- 全局整数域拓扑步骤：(R, N) 规范去重（线要素智能合并双变体路名/盾牌） / 建筑接缝缝合 / 近重复建筑去重 / region 多LOD去重与接缝缝合 / 重叠审计 ----
const LINE_MERGE_KEYS = ["name", "name_zh", "name_loc", "name_en", "name_multi", "name_lang", "name_f4", "shield", "shieldType", "uid", "rank"];
function dedupIntFeatures(recs) {
	const seen = new Set(), uniq = [];
	const lineByGeom = new Map();
	let dedup = 0;
	for (const rec of recs) {
		const p = rec.properties;
		if (rec.kind === "point") {
			const k = `P|${p.layer}|${p.mainKey ?? ""}|${p.subKey ?? ""}|${p.rti ?? ""}|${p.name ?? ""}|${rec.point[0]},${rec.point[1]}`;
			if (seen.has(k)) { dedup++; continue; }
			seen.add(k);
			uniq.push(rec);
		} else if (rec.kind === "line") {
			const fwd = rec.line.map((pt) => `${pt[0]},${pt[1]}`).join(";");
			const rev = rec.line.slice().reverse().map((pt) => `${pt[0]},${pt[1]}`).join(";");
			const gk = `L|${p.layer}|${p.mainKey ?? ""}|${p.subKey ?? ""}|${fwd < rev ? fwd : rev}`;
			const nm = p.name || "";
			const sh = p.shield || "";
			const existingList = lineByGeom.get(gk);
			if (!existingList) {
				lineByGeom.set(gk, [rec]);
				uniq.push(rec);
				continue;
			}
			const exact = existingList.find((e) => (e.properties.name || "") === nm && (e.properties.shield || "") === sh);
			if (exact) {
				for (const mk of LINE_MERGE_KEYS) {
					if ((exact.properties[mk] == null || exact.properties[mk] === "") && p[mk] != null && p[mk] !== "") {
						exact.properties[mk] = p[mk];
					}
				}
				dedup++;
				continue;
			}
			// 双变体合并：把带名/盾牌的线与同几何无名线合并，保留更丰富属性
			const mergeTarget = (!nm && !sh)
				? existingList[0]
				: existingList.find((e) => !(e.properties.name || "") && !(e.properties.shield || ""));
			if (mergeTarget) {
				const tp = mergeTarget.properties;
				for (const mk of LINE_MERGE_KEYS) {
					if ((tp[mk] == null || tp[mk] === "") && p[mk] != null && p[mk] !== "") {
						tp[mk] = p[mk];
					}
				}
				if (tp.sub_category == null && p.sub_category != null) tp.sub_category = p.sub_category;
				dedup++;
				continue;
			}
			// 两条具有不同非空路名/盾牌：保留双名段
			existingList.push(rec);
			uniq.push(rec);
		} else {
			const gk = rec.polys.map((poly) => canonicalPolyKey(poly, GEOM_EPS, 1)).filter(Boolean).sort().join("#");
			const k = `A|${p.layer}|${p.region_class ?? ""}|${p.mainKey ?? ""}|${p.subKey ?? ""}|${p.height_m ?? ""}|${p.bz ?? ""}|${gk}`;
			if (seen.has(k)) { dedup++; continue; }
			seen.add(k);
			uniq.push(rec);
		}
	}
	return { features: uniq, dedup };
}

function stitchAmapBuildings(recs) {
	const n = recs.length;
	if (n <= 1) return { features: recs, seamUnion: 0, fallback: 0 };
	const par = recs.map((_, i) => i);
	const find = (a) => (par[a] === a ? a : (par[a] = find(par[a])));
	const buckets = new Map();
	const addBucket = (key, item) => {
		if (!buckets.has(key)) buckets.set(key, []);
		buckets.get(key).push(item);
	};
	for (let i = 0; i < n; i++) {
		const r = recs[i];
		const edges = r.seamEdges || extractSeamEdges(r.polys, r.bounds, 0);
		for (const e of edges) {
			const b = Math.round(e.val / 2);
			addBucket(`${e.axis}:${b}`, { idx: i, e });
		}
	}
	for (let i = 0; i < n; i++) {
		const A = recs[i];
		const pA = A.properties;
		const edgesA = A.seamEdges || extractSeamEdges(A.polys, A.bounds, 0);
		for (const ea of edgesA) {
			const b0 = Math.round(ea.val / 2);
			for (let db = -1; db <= 1; db++) {
				const cands = buckets.get(`${ea.axis}:${b0 + db}`);
				if (!cands) continue;
				for (const { idx: j, e: eb } of cands) {
					if (j <= i) continue;
					const B = recs[j];
					const pB = B.properties;
					if (pA.layer_tile === pB.layer_tile) continue;
					if ((pA.height_m ?? null) !== (pB.height_m ?? null)) continue;
					if ((pA.subKey ?? null) !== (pB.subKey ?? null)) continue;
					if (pA.bz && pB.bz && pA.bz !== pB.bz) continue;
					if (ea.side === eb.side) continue;
					if (Math.abs(ea.val - eb.val) <= 2 && Math.abs(ea.lo - eb.lo) <= 2 && Math.abs(ea.hi - eb.hi) <= 2) {
						par[find(i)] = find(j);
					}
				}
			}
		}
	}
	const comps = new Map();
	for (let i = 0; i < n; i++) {
		const rt = find(i);
		if (!comps.has(rt)) comps.set(rt, []);
		comps.get(rt).push(i);
	}
	const out = [];
	let seamUnion = 0, fallback = 0;
	for (const [, idxs] of comps) {
		if (idxs.length === 1) { out.push(recs[idxs[0]]); continue; }
		const inPolys = idxs.flatMap((i) => recs[i].polys);
		const sumNet = polysNetArea(inPolys);
		let merged = null;
		try {
			const u = unionPolygons(inPolys, GEOM_EPS, AREA_EPS);
			const outNet = polysNetArea(u);
			if (u.length && outNet >= sumNet * 0.99 - 10 && outNet <= sumNet * 1.01 + 10) merged = u;
		} catch { merged = null; }
		if (!merged) {
			fallback++;
			for (const i of idxs) out.push(recs[i]);
			continue;
		}
		seamUnion++;
		const base = recs[idxs[0]];
		const props = { ...base.properties, _seam_merged: 1, _fused_from: idxs.length };
		for (const i of idxs) {
			const p = recs[i].properties;
			if (!props.bz && p.bz) props.bz = p.bz;
			if (!props.name && p.name) props.name = p.name;
			if (props.uid == null && p.uid != null) props.uid = p.uid;
		}
		out.push({ ...base, polys: merged, properties: props });
	}
	return { features: out, seamUnion, fallback };
}

function dedupNearAmapBuildings(recs) {
	const n = recs.length;
	if (n <= 1) return { features: recs, nearDedup: 0 };
	const bbs = recs.map((r) => polysBBox(r.polys));
	const areas = recs.map((r) => polysNetArea(r.polys));
	const par = recs.map((_, i) => i);
	const find = (a) => (par[a] === a ? a : (par[a] = find(par[a])));
	for (let i = 0; i < n; i++) {
		for (let j = i + 1; j < n; j++) {
			const pA = recs[i].properties, pB = recs[j].properties;
			if (pA.layer_tile === pB.layer_tile) continue;
			if ((pA.height_m ?? null) !== (pB.height_m ?? null)) continue;
			if (!bboxHit(bbs[i], bbs[j], 0)) continue;
			const ox0 = Math.max(bbs[i][0], bbs[j][0]), ox1 = Math.min(bbs[i][2], bbs[j][2]);
			const oy0 = Math.max(bbs[i][1], bbs[j][1]), oy1 = Math.min(bbs[i][3], bbs[j][3]);
			const bbOv = Math.max(0, ox1 - ox0) * Math.max(0, oy1 - oy0);
			if (bbOv <= 0) continue;
			const uLow = areas[i] + areas[j] - bbOv;
			if (uLow > 0 && bbOv / uLow < 0.80) continue;
			const ia = polysNetArea(intersectPolygons(recs[i].polys, recs[j].polys, GEOM_EPS, AREA_EPS));
			const ua = areas[i] + areas[j] - ia;
			if (ua > 0 && ia / ua >= 0.80) par[find(i)] = find(j);
		}
	}
	const comps = new Map();
	for (let i = 0; i < n; i++) {
		const rt = find(i);
		if (!comps.has(rt)) comps.set(rt, []);
		comps.get(rt).push(i);
	}
	const out = [];
	let nearDedup = 0;
	for (const [, idxs] of comps) {
		if (idxs.length === 1) { out.push(recs[idxs[0]]); continue; }
		idxs.sort((a, b) => (polyVertexCount(recs[b].polys) - polyVertexCount(recs[a].polys)) || (areas[b] - areas[a]));
		out.push(recs[idxs[0]]);
		nearDedup += idxs.length - 1;
	}
	return { features: out, nearDedup };
}

function dedupAmapRegionLod(recs) {
	const groups = new Map();
	for (let i = 0; i < recs.length; i++) {
		const p = recs[i].properties;
		const k = `${p.region_class ?? ""}|${p.mainKey ?? ""}|${p.subKey ?? ""}`;
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(i);
	}
	const dropped = new Set();
	for (const [, idxs] of groups) {
		if (idxs.length <= 1) continue;
		const bbs = new Map(), areas = new Map(), verts = new Map();
		for (const i of idxs) {
			bbs.set(i, polysBBox(recs[i].polys));
			areas.set(i, polysNetArea(recs[i].polys));
			verts.set(i, polyVertexCount(recs[i].polys));
		}
		for (let a = 0; a < idxs.length; a++) {
			const i = idxs[a];
			if (dropped.has(i)) continue;
			for (let b = a + 1; b < idxs.length; b++) {
				const j = idxs[b];
				if (dropped.has(j)) continue;
				const pI = recs[i].properties, pJ = recs[j].properties;
				const mzI = pI.minZoom ?? -1, mzJ = pJ.minZoom ?? -1;
				const rsI = pI.resolution ?? 12, rsJ = pJ.resolution ?? 12;
				if (mzI === mzJ && rsI === rsJ) continue;
				const bbI = bbs.get(i), bbJ = bbs.get(j);
				if (!bboxHit(bbI, bbJ, 0)) continue;
				const aI = areas.get(i), aJ = areas.get(j);
				if (aI <= 0 || aJ <= 0) continue;
				const ox0 = Math.max(bbI[0], bbJ[0]), ox1 = Math.min(bbI[2], bbJ[2]);
				const oy0 = Math.max(bbI[1], bbJ[1]), oy1 = Math.min(bbI[3], bbJ[3]);
				const bbOv = Math.max(0, ox1 - ox0) * Math.max(0, oy1 - oy0);
				if (bbOv <= 0) continue;
				// 确定更细/更粗 LOD 副本
				let finer = i, coarser = j;
				if (mzJ > mzI || (mzJ === mzI && rsJ > rsI) || (mzJ === mzI && rsJ === rsI && verts.get(j) > verts.get(i))) {
					finer = j; coarser = i;
				}
				const aCoarse = areas.get(coarser);
				const uLow = aI + aJ - bbOv;
				if (bbOv / aCoarse < 0.85 && (uLow <= 0 || bbOv / uLow < 0.65)) continue;
				const ia = polysNetArea(intersectPolygons(recs[i].polys, recs[j].polys, GEOM_EPS, AREA_EPS));
				const iou = ia / (aI + aJ - ia);
				const coverCoarse = ia / aCoarse;
				if (iou >= 0.65 || coverCoarse >= 0.85) {
					dropped.add(coarser);
					if (coarser === i) break;
				}
			}
		}
	}
	return { features: recs.filter((_, i) => !dropped.has(i)), lodDedup: dropped.size };
}

function stitchAmapRegions(recs) {
	const groups = new Map();
	for (let i = 0; i < recs.length; i++) {
		const p = recs[i].properties;
		const k = `${p.mainKey ?? ""}|${p.subKey ?? ""}|${p.drawOrder ?? ""}`;
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(recs[i]);
	}
	const out = [];
	let seamUnion = 0, fallback = 0;
	for (const [, g] of groups) {
		const n = g.length;
		if (n === 1) { out.push(g[0]); continue; }
		const par = g.map((_, i) => i);
		const find = (a) => (par[a] === a ? a : (par[a] = find(par[a])));
		const buckets = new Map();
		const edgesList = g.map((r) => r.seamEdges || extractSeamEdges(r.polys, r.bounds, 256));
		for (let i = 0; i < n; i++) {
			for (const e of edgesList[i]) {
				const b = Math.round(e.val / 256);
				const bk = `${e.axis}:${b}`;
				if (!buckets.has(bk)) buckets.set(bk, []);
				buckets.get(bk).push({ idx: i, e });
			}
		}
		for (let i = 0; i < n; i++) {
			for (const ea of edgesList[i]) {
				const b0 = Math.round(ea.val / 256);
				for (let db = -1; db <= 1; db++) {
					const cands = buckets.get(`${ea.axis}:${b0 + db}`);
					if (!cands) continue;
					for (const { idx: j, e: eb } of cands) {
						if (j <= i) continue;
						if (g[i].properties.layer_tile === g[j].properties.layer_tile) continue;
						if (ea.side === eb.side) continue;
						const ov = Math.min(ea.hi, eb.hi) - Math.max(ea.lo, eb.lo);
						if (Math.abs(ea.val - eb.val) <= 256 && ov > 0) par[find(i)] = find(j);
					}
				}
			}
		}
		const comps = new Map();
		for (let i = 0; i < n; i++) {
			const rt = find(i);
			if (!comps.has(rt)) comps.set(rt, []);
			comps.get(rt).push(i);
		}
		for (const [, idxs] of comps) {
			if (idxs.length === 1) { out.push(g[idxs[0]]); continue; }
			const inPolys = idxs.flatMap((i) => g[i].polys);
			const sumNet = polysNetArea(inPolys);
			let merged = null;
			try {
				const u = unionPolygons(inPolys, GEOM_EPS, AREA_EPS);
				const outNet = polysNetArea(u);
				if (u.length && outNet >= sumNet * 0.99 - 100 && outNet <= sumNet * 1.01 + 100) merged = u;
			} catch { merged = null; }
			if (!merged) {
				fallback++;
				for (const i of idxs) out.push(g[i]);
				continue;
			}
			seamUnion++;
			const base = g[idxs[0]];
			out.push({ ...base, polys: merged, properties: { ...base.properties, _seam_merged: 1, _fused_from: idxs.length } });
		}
	}
	return { features: out, seamUnion, fallback };
}

function auditAmapPolygons(recs, isBuilding) {
	const items = [];
	recs.forEach((r, idx) => {
		if (r.kind !== "polygon") return;
		for (const poly of r.polys) items.push({ poly, bb: ringBBox(poly[0]), idx });
	});
	const rev = new Set(), ovl = new Set();
	for (let i = 0; i < items.length; i++) {
		for (let j = i + 1; j < items.length; j++) {
			const A = items[i], B = items[j];
			if (A.idx === B.idx) continue;
			if (!bboxHit(A.bb, B.bb, 0)) continue;
			if (!polygonsStrictlyOverlap(A.poly, B.poly, 1e-6)) continue;
			const pA = recs[A.idx].properties, pB = recs[B.idx].properties;
			let isReview;
			if (isBuilding) {
				const hA = pA.height_m ?? null, hB = pB.height_m ?? null;
				isReview = hA === hB;
			} else {
				isReview = (pA.mainKey ?? null) === (pB.mainKey ?? null)
					&& (pA.subKey ?? null) === (pB.subKey ?? null)
					&& (pA.drawOrder ?? null) === (pB.drawOrder ?? null);
			}
			(isReview ? rev : ovl).add(A.idx);
			(isReview ? rev : ovl).add(B.idx);
		}
	}
	for (const idx of rev) recs[idx].properties._topo_review = 1;
	for (const idx of ovl) if (!rev.has(idx)) recs[idx].properties._topo_overlap = 1;
	return { review: rev.size, overlap: ovl.size };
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
			let fetched = null;
			let lastErr = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					const r = await fetch(u, { headers: { Referer: REF, "User-Agent": UA } });
					if (!r.ok) {
						lastErr = new Error("HTTP " + r.status);
						if (r.status >= 500 || r.status === 429) {
							if (attempt < 2) { await sleep(300 * (attempt + 1)); continue; }
						}
						break;
					}
					const arr = new Uint8Array(await r.arrayBuffer());
					const m = /\/pbf\/\d+\/(\d+)_(\d+)_(\d+)/.exec(u);
					fetched = { tag: m ? `${m[3]}_${m[1]}_${m[2]}` : `z${z}_?`, buf: Buffer.from(arr) };
					break;
				} catch (e) {
					lastErr = e;
					if (attempt < 2) await sleep(300 * (attempt + 1));
				}
			}
			if (fetched) out.push(fetched);
			else console.error(" tile 失败:", lastErr ? lastErr.message : "unknown");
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
		if (k === "selftest" || k === "bygeom" || k === "clip" || k === "drop-label-lines" || k === "raw-attrs") { o[k] = true; i--; continue; }
		o[k] = a[i + 1];
	}
	if (o.center && !o.bbox) {
		const [cLng, cLat] = o.center.split(",").map(Number);
		const d = Number(o.delta || 0.004);
		o.bbox = `${cLng - d},${cLat - d},${cLng + d},${cLat + d}`;
	}
	return o;
}
function computeFieldCoverage(features) {
	const cov = {};
	for (const f of features) {
		for (const [k, v] of Object.entries(f.properties || {})) {
			if (v !== null && v !== undefined && v !== "") cov[k] = (cov[k] || 0) + 1;
		}
	}
	return cov;
}
async function main() {
	const o = parseArgs();
	if (o.selftest) return selftest();
	const z = Number(o.zoom);
	if (!VALID_ZOOMS.includes(z)) {
		console.error(`zoom 仅支持 ${VALID_ZOOMS.join("/") }（实测仅此 6 个离散级别供数，其他级别返回空壳）`);
		process.exit(1);
	}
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
	// 数据变体: type=2 含 poi + 带名 road/transit（优先抓取）；type=1 含 region/building + road/transit 几何
	const variants = [];
	if (want.some((w) => w === "poi" || w === "road" || w === "transit")) variants.push(2);
	if (want.some((w) => w !== "poi")) variants.push(1);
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
	console.log(`bbox(WGS84) ${o.bbox} z=${z} 瓦片 x:${x0}-${x1} y:${y0}-${y1} 共 ${tiles.length} 块, 变体 type=${variants.join(",")}${o["drop-label-lines"] ? ", drop-label-lines=1" : ""}`);
	fs.mkdirSync(o.outdir, { recursive: true });
	// 阶段 1：全量抓取 + 解码到全局精确整数格网 (R, N)（不做浮点纠偏、不做裁剪）
	const overseaRef = { v: "0" };
	const rawInt = {};
	for (const w of want) rawInt[w] = [];
	const rawAttrs = !!o["raw-attrs"];
	const extractOpts = { dropLabelLines: !!o["drop-label-lines"] };
	const runInfo = { input: o.bbox, zoom: z, layers: want, variants, ...(o.clip ? { clip: true } : {}), ...(o["drop-label-lines"] ? { dropLabelLines: true } : {}), ...(rawAttrs ? { rawAttrs: true } : {}), tiles: [], failures: [] };
	for (const v of variants) {
		for (const t of await fetchTiles(tiles, z, v, o.key, Number(o.delay), overseaRef)) {
			runInfo.tiles.push({ tag: t.tag, variant: v, bytes: t.buf.length });
			if (t.buf.length < 100) { runInfo.failures.push({ tag: t.tag, variant: v, reason: "empty-shell" }); continue; }
			let parsed;
			try { parsed = parseTile(t.buf); } catch (e) { runInfo.failures.push({ tag: t.tag, variant: v, reason: String(e.message).slice(0, 100) }); continue; }
			for (const w of want) {
				try {
					rawInt[w].push(...extractTileFeaturesInt(parsed, w, extractOpts));
				} catch (e) { runInfo.failures.push({ tag: t.tag, variant: v, layer: w, reason: String(e.message).slice(0, 100) }); }
			}
		}
	}
	// 阶段 2：全局整数域拓扑清洗/去重/接缝缝合/多LOD消重/审计 → 阶段 3：统一转 WGS-84 → 阶段 4：安全多环裁剪
	const gj = {};
	const mergeStats = { tiles: runInfo.tiles.length, layers: {} };
	for (const w of want) {
		const inRecs = rawInt[w];
		const sanitized = inRecs.reduce((s, r) => s + (r._sanitized ? 1 : 0), 0);
		const dRes = dedupIntFeatures(inRecs);
		let cur = dRes.features;
		let lodDedup = 0, nearDedup = 0, seamUnion = 0, fallback = 0, topoReview = 0, topoOverlap = 0;
		const isBuilding = w === "building";
		const isRegionLike = w.startsWith("region_") && w !== "region_line";
		const hasPolys = cur.some((r) => r.kind === "polygon");
		if (hasPolys && isBuilding) {
			const stRes = stitchAmapBuildings(cur.filter((r) => r.kind === "polygon"));
			seamUnion = stRes.seamUnion;
			fallback = stRes.fallback;
			const ndRes = dedupNearAmapBuildings(stRes.features);
			nearDedup = ndRes.nearDedup;
			cur = cur.filter((r) => r.kind !== "polygon").concat(ndRes.features);
		} else if (hasPolys && (isRegionLike || w === "transit")) {
			const polys = cur.filter((r) => r.kind === "polygon");
			const lodRes = dedupAmapRegionLod(polys);
			lodDedup = lodRes.lodDedup;
			const stRes = stitchAmapRegions(lodRes.features);
			seamUnion = stRes.seamUnion;
			fallback = stRes.fallback;
			cur = cur.filter((r) => r.kind !== "polygon").concat(stRes.features);
		}
		const finalPolys = cur.filter((r) => r.kind === "polygon");
		if (finalPolys.length) {
			const au = auditAmapPolygons(finalPolys, isBuilding);
			topoReview = au.review;
			topoOverlap = au.overlap;
		}
		let features = cur.map((r) => emitGeoJsonFeature(r, rawAttrs)).filter(Boolean);
		if (clipBbox) features = features.map((f) => clipFeatureToBbox(f, clipBbox)).filter(Boolean);
		gj[w] = features;
		mergeStats.layers[w] = {
			in: inRecs.length,
			dedup: dRes.dedup,
			lod_dedup: lodDedup,
			near_dedup: nearDedup,
			seam_union: seamUnion,
			fallback,
			sanitized,
			topo_review: topoReview,
			topo_overlap: topoOverlap,
			out: features.length,
			field_coverage: computeFieldCoverage(features),
		};
	}
	for (const [w, arr] of Object.entries(gj)) {
		if (o.bygeom || !arr.length) continue;
		const st = mergeStats.layers[w];
		fs.writeFileSync(path.join(o.outdir, `${w}.geojson`), JSON.stringify({ type: "FeatureCollection", crs: CRS84, features: arr }, null, 1));
		console.log(`${w}: ${arr.length} 要素 (in ${st.in} / 去重 ${st.dedup}${st.lod_dedup ? ` / LOD消重 ${st.lod_dedup}` : ""}${st.near_dedup ? ` / 近重复 ${st.near_dedup}` : ""}${st.seam_union ? ` / 接缝Union ${st.seam_union}` : ""}${st.fallback ? ` / 回退 ${st.fallback}` : ""}${st.topo_review ? ` / 同层重叠打标 ${st.topo_review}` : ""}${st.topo_overlap ? ` / 异层叠置 ${st.topo_overlap}` : ""}) -> ${path.join(o.outdir, w + ".geojson")}`);
	}
	// --bygeom: 按几何类型合并输出（点/线/面各一文件），首列置 _layer/render_cls/style_code/layer_style，
	// 供 QGIS/ArcGIS Pro 一次配好唯一值分类符号后跨地区复用。
	if (o.bygeom) {
		const buckets = { Point: [], LineString: [], Polygon: [] };
		const put = (arr, w) => {
			for (const f of arr) {
				const g = f.geometry.type;
				const styleCode = f.properties.style_code || "";
				const props = {
					_layer: w,
					render_cls: f.properties.render_cls || "",
					style_code: styleCode,
					layer_style: `${w}:${styleCode}`,
					...f.properties,
				};
				if (g === "Point" || g === "MultiPoint") buckets.Point.push({ ...f, properties: props });
				else if (g === "LineString" || g === "MultiLineString") buckets.LineString.push({ ...f, properties: props });
				else if (g === "Polygon" || g === "MultiPolygon") buckets.Polygon.push({ ...f, properties: props });
			}
		};
		for (const [w, arr] of Object.entries(gj)) put(arr, w);
		const names = { Point: "point", LineString: "line", Polygon: "polygon" };
		for (const [g, arr] of Object.entries(buckets)) {
			if (!arr.length) continue;
			fs.writeFileSync(path.join(o.outdir, `${names[g]}.geojson`), JSON.stringify({ type: "FeatureCollection", crs: CRS84, features: arr }, null, 1));
			const layers = [...new Set(arr.map((f) => f.properties._layer))].join(",");
			console.log(`${names[g]}.geojson: ${arr.length} 要素 [${layers}]`);
		}
	}
	fs.writeFileSync(path.join(o.outdir, "merge_stats.json"), JSON.stringify(mergeStats, null, 1));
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
	// 9. 全局精确整数网格 (R, N) 与原 inner2lnglat 逐位一致 & 相邻 z15 子瓦接缝零误差对齐
	{
		for (const res of [12, 18]) {
			const b = tileBoundsInt(27440, 10698, 15, res);
			const g = path2GlobalInt([b.maxIx, 100], 27440, 10698, 15, res);
			const a = globalIntToGcj02(g.pts[0], g.sw0);
			const ref = inner2lnglat(27440, 10698, 15, b.maxIx, 100, res);
			ok(a[0] === ref[0] && a[1] === ref[1], `res=${res} (R,N)->GCJ02 逐位一致`);
			const bRight = tileBoundsInt(27441, 10698, 15, res);
			ok(b.maxR === bRight.minR, `res=${res} z15 邻瓦接缝整数对齐 (${b.maxR} === ${bRight.minR})`);
		}
	}
	// 10. 建筑跨 z15 子瓦接缝缝合（同高同 subKey 合并，异高不误合）
	{
		const bL = tileBoundsInt(27440, 10698, 15, 18);
		const bR = tileBoundsInt(27441, 10698, 15, 18);
		const seamX = bL.maxR;
		const mkH = (lt, h, sk, x0, x1, bounds) => ({
			kind: "polygon", sw0: bounds.sw0, bounds,
			polys: [[[[x0, bL.minN + 100], [x1, bL.minN + 100], [x1, bL.minN + 200], [x0, bL.minN + 200], [x0, bL.minN + 100]]]],
			properties: { layer: "building", layer_tile: lt, height_m: h, subKey: sk, bz: null },
		});
		const st = stitchAmapBuildings([
			mkH("15_27440_10698", 16, 9, seamX - 100, seamX, bL),
			mkH("15_27441_10698", 16, 9, seamX, seamX + 100, bR),
		]);
		ok(st.features.length === 1 && st.seamUnion === 1 && st.features[0].properties._seam_merged === 1,
			`同高同 subKey 接缝缝合 (n=${st.features.length}, union=${st.seamUnion})`);
		const stDiff = stitchAmapBuildings([
			mkH("15_27440_10698", 16, 9, seamX - 100, seamX, bL),
			mkH("15_27441_10698", 24, 9, seamX, seamX + 100, bR),
		]);
		ok(stDiff.features.length === 2 && stDiff.seamUnion === 0, "异高相邻半楼不误合并");
	}
	// 11. region 多 LOD 去重（同 mk|sk 去粗留细，跨 mk|sk 不误删）
	{
		const sq = (x0, y0, s) => [[[[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]]]];
		const rCoarse = { kind: "polygon", sw0: 0, polys: sq(0, 0, 1000), properties: { region_class: "water", mainKey: 30001, subKey: 2, minZoom: 15, resolution: 12 } };
		const rFine = { kind: "polygon", sw0: 0, polys: sq(10, 10, 990), properties: { region_class: "water", mainKey: 30001, subKey: 2, minZoom: 16, resolution: 12 } };
		const rOther = { kind: "polygon", sw0: 0, polys: sq(0, 0, 1000), properties: { region_class: "water", mainKey: 30002, subKey: 5, minZoom: 16, resolution: 12 } };
		const ld = dedupAmapRegionLod([rCoarse, rFine, rOther]);
		ok(ld.lodDedup === 1 && ld.features.length === 2 && ld.features.some((f) => f.properties.minZoom === 16 && f.properties.mainKey === 30001),
			`region 多LOD去粗留细 (n=${ld.features.length}, dropped=${ld.lodDedup})`);
	}
	// 12. 凹 U 型多环裁剪 -> MultiPolygon 2 个合法环（无零宽桥自相交）
	{
		const uShape = {
			type: "Feature", properties: {},
			geometry: { type: "Polygon", coordinates: [[[0, 0], [10, 0], [10, 10], [8, 10], [8, 2], [2, 2], [2, 10], [0, 10], [0, 0]]] },
		};
		const cu = clipFeatureToBbox(uShape, [0, 5, 10, 10]);
		ok(cu && cu.geometry.type === "MultiPolygon" && cu.geometry.coordinates.length === 2
			&& cu.geometry.coordinates.every((p) => isRingSimple(p[0], 1e-11)),
			`凹U型裁剪输出 MultiPolygon 2 个简单环 (got ${cu?.geometry?.type}, n=${cu?.geometry?.coordinates?.length})`);
	}
	// 13. 180°折返毛刺清洗 & 捏合点 Union
	{
		const sp = sanitizeRing([[0, 0], [100, 0], [100, 100], [0, 100], [0, 120], [0, 0]]);
		ok(sp && isRingSimple(sp) && sp.length === 5, "180°折返毛刺清洗");
		const uP = unionPolygons([
			[[[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]]],
			[[[100, 100], [200, 100], [200, 200], [100, 200], [100, 100]]],
		]);
		ok(uP.length === 2 && uP.every((p) => isRingSimple(p[0])), "捏合点 Union 拆成2个简单面");
	}
	// 14. 全量属性、编译样式、label_only 防黑线、双变体合并与名称回退
	{
		ok(VALID_ZOOMS.join(",") === "3,6,8,10,12,14", "VALID_ZOOMS 覆盖 6 个有效供数级别");
		const mp = propsOf({ nameMulti: [{ name: "Multi名", lang: "mul" }], nameEng: [{ name: "EngName", lang: "en" }] });
		ok(mp.name === "Multi名" && mp.name_multi === "Multi名" && mp.name_en === "EngName", "名称回退 nameMulti->nameEng 且扁平化");
		const ep = propsOf({ nameEng: [{ name: "OnlyEng", lang: "en" }] });
		ok(ep.name === "OnlyEng" && ep.name_en === "OnlyEng", "名称回退 nameEng");
		const fakeParsed = {
			z: 14, x: 13720, y: 5349,
			layers: [
				{
					type: 0, name: "poi", z: 15, x: 27440, y: 10699,
					load: {
						points: [{
							mainKey: 10001, subKey: 24, resolution: 12,
							items: [{ minZoom: 14, maxZoom: 20, points: [{ pos: [1983, 948], rti: "BS01", nameLoc: [{ name: "人民广场站", lang: "zh-Hans", f4: [6, 12] }] }] }],
						}],
					},
				},
				{
					type: 1, name: "road", z: 15, x: 27440, y: 10699,
					load: {
						roadLines: [{
							mainKey: 20001, subKey: 1, resolution: 12,
							items: [{ minZoom: 6, maxZoom: 20, roadLines: [{ line: [100, 100, 10, 0], shield: "G6", shieldType: 1, nameZh: [{ name: "京藏高速", lang: "zh" }] }] }],
						}],
					},
				},
				{
					type: 2, name: "region", z: 15, x: 27440, y: 10699,
					load: {
						polygons: [{
							mainKey: 30001, subKey: 2, resolution: 12,
							items: [{ minZoom: 6, maxZoom: 20, drawOrder: 63, polygons: [{ polygon: [100, 100, 50, 0, 0, 50, -50, 0, 0, -50] }] }],
						}],
						lines: [
							{
								mainKey: 20014, subKey: 2, resolution: 12,
								items: [{ minZoom: 9, maxZoom: 15, lineFeatures: [{ line: [10, 10, 20, 0], nameLoc: [{ name: "黄河", lang: "zh" }] }] }],
							},
							{
								mainKey: 20014, subKey: 2, resolution: 12,
								items: [{ minZoom: 9, maxZoom: 15, lineFeatures: [{ line: [30, 30, 20, 0] }] }],
							},
						],
					},
				},
				{
					type: 3, name: "building", z: 15, x: 27440, y: 10699,
					load: {
						buildings: [{
							subKey: 11, resolution: 18,
							items: [{ minZoom: 15, maxZoom: 20, shapeFeatures: [{ polygon: [100, 100, 50, 0, 0, 50, -50, 0, 0, -50], mainBuildingHeight: 32, bz: "B999" }] }],
						}],
					},
				},
				{
					type: 4, name: "transit", z: 15, x: 27440, y: 10699,
					load: {
						lines: [{
							mainKey: 20015, subKey: 3, resolution: 12,
							items: [{ minZoom: 12, maxZoom: 18, drawOrder: 10010, lineFeatures: [{ line: [10, 10, 30, 0], nameLoc: [{ name: "10号线", lang: "zh" }] }] }],
						}],
						points: [{
							mainKey: 10005, subKey: 54, resolution: 12,
							items: [{ minZoom: 12, maxZoom: 20, points: [{ pos: [500, 500], rti: "BT01", nameLoc: [{ name: "豫园", lang: "zh" }] }] }],
						}],
					},
				},
			],
		};
		const poiF = layerFeatures(fakeParsed, "poi")[0]?.properties;
		const poiRaw = layerFeatures(fakeParsed, "poi", { rawAttrs: true })[0]?.properties;
		ok(poiF && Object.keys(poiF)[0] === "render_cls" && Object.keys(poiF)[1] === "style_code"
			&& poiF.render_cls === "公交站点" && poiF.style_code === "10001|24" && poiF.icon === "i_64_4"
			&& poiF.tile === undefined && poiF.layer_tile === undefined && poiF.resolution === undefined && poiF.keySrc === undefined && poiF.mainKeyWire === undefined && poiF.style_conf === undefined && poiF.style_zoom === undefined,
			`POI 默认精简属性 (keys=${Object.keys(poiF || {}).join(",")}, cls=${poiF?.render_cls})`);
		ok(poiRaw && poiRaw.mainKey === 10001 && poiRaw.subKey === 24 && poiRaw.tile === "14_13720_5349" && poiRaw.layer_tile === "15_27440_10699" && poiRaw.name_f4 === "6,12",
			`POI --raw-attrs 保留调试与 wire 字段 (f4=${poiRaw?.name_f4}, tile=${poiRaw?.tile})`);
		const smTest = styleMap();
		ok(resolvePoiRenderClass(12024, 9999, "i_1_1", "#3D3D3D", null, "通用 POI（兜底组，subKey=图标/类目 id）", smTest) === "学校/教育",
			"POI 未标注图标 i_1_1 映射为 学校/教育（非兜底组文案）");
		ok(resolvePoiRenderClass(12024, 9998, "i_26_99", "#3D3D3D", null, "通用 POI（兜底组，subKey=图标/类目 id）", smTest) === "图标:i_26_99",
			"POI 罕见未映射图标回退 图标:i_26_99");
		const roadF = layerFeatures(fakeParsed, "road")[0]?.properties;
		ok(roadF && Object.keys(roadF)[0] === "render_cls" && Object.keys(roadF)[1] === "style_code"
			&& roadF.render_cls === "高速路" && roadF.style_code === "20001|1" && roadF.shield === "G6" && roadF.line_w === 8 && roadF.stroke === "#F09C3C"
			&& roadF.tile === undefined,
			`Road 精简属性 (keys=${Object.keys(roadF || {}).join(",")}, cls=${roadF?.render_cls}, w=${roadF?.line_w})`);
		const regF = layerFeatures(fakeParsed, "region_water")[0]?.properties;
		ok(regF && Object.keys(regF)[0] === "render_cls" && Object.keys(regF)[1] === "style_code"
			&& regF.render_cls === "水面" && regF.style_code === "30001|2" && regF.region_grp === "water" && regF.color === "#B2CEFE",
			`Region 精简属性 (keys=${Object.keys(regF || {}).join(",")}, cls=${regF?.render_cls})`);
		ok(resolveRegionRenderClass(30002, 11, 20, "parcel") === "商业/综合体地块"
			&& resolveRegionRenderClass(30002, 8, 20, "parcel") === "医疗/卫生地块"
			&& resolveRegionRenderClass(30002, 3, 20, "parcel") === "科教/公共机构地块"
			&& resolveRegionRenderClass(30002, 4, 20, "parcel") === "常规街区地块",
			"Region 地块子类细分（商业/医疗/科教/常规街区）");
		const rlAll = layerFeatures(fakeParsed, "region_line");
		const rlDrop = layerFeatures(fakeParsed, "region_line", { dropLabelLines: true });
		const yr = rlAll.find((r) => r.properties.name === "黄河")?.properties;
		ok(rlAll.length === 2 && rlDrop.length === 1 && yr
			&& yr.render_cls === "宽河注记线(无实线)" && yr.style_code === "20014|2"
			&& yr.label_only === true && yr.color === undefined && yr.stroke === undefined && yr.font_color === "#2E68C1",
			`region_line 20014|2 label_only 防黑线 (all=${rlAll.length}, drop=${rlDrop.length}, cls=${yr?.render_cls}, color=${yr?.color})`);
		const bldF = layerFeatures(fakeParsed, "building")[0]?.properties;
		ok(bldF && Object.keys(bldF)[0] === "render_cls" && Object.keys(bldF)[1] === "style_code"
			&& bldF.render_cls === "公共/科教建筑" && bldF.style_code === "55001|11"
			&& bldF.height_m === 32 && bldF.bz === "B999" && bldF.roof_color === "#E4F0F5" && bldF.wall_color === "#E4F0F5",
			`Building 精简属性 (keys=${Object.keys(bldF || {}).join(",")}, cls=${bldF?.render_cls}, h=${bldF?.height_m})`);
		const trs = layerFeatures(fakeParsed, "transit");
		const trLine = trs.find((r) => r.geometry.type === "LineString")?.properties;
		const trPt = trs.find((r) => r.geometry.type === "Point")?.properties;
		ok(trLine && trLine.render_cls === "轨道交通线" && trLine.geom_role === "line" && trLine.line_code === 10,
			`Transit 线精简属性 (cls=${trLine?.render_cls}, code=${trLine?.line_code})`);
		ok(trPt && trPt.render_cls === "地铁站" && trPt.geom_role === "point",
			`Transit 点精简属性 (cls=${trPt?.render_cls})`);
		// 双变体线去重合并：type=2 有名+盾牌 与 type=1 无名同几何合并成 1 条
		const dRes = dedupIntFeatures([
			{ kind: "line", line: [[0, 0], [10, 0]], properties: { layer: "road", mainKey: 20001, subKey: 1, name: "", shield: "" } },
			{ kind: "line", line: [[10, 0], [0, 0]], properties: { layer: "road", mainKey: 20001, subKey: 1, name: "京藏高速", name_zh: "京藏高速", shield: "G6", shieldType: 1 } },
		]);
		ok(dRes.features.length === 1 && dRes.dedup === 1 && dRes.features[0].properties.name === "京藏高速" && dRes.features[0].properties.shield === "G6",
			`双变体线去重合并保留路名与盾牌 (n=${dRes.features.length}, name=${dRes.features[0]?.properties?.name})`);
	}
	console.log(`selftest: ${pass} 过 / ${fail} 不过`);
	if (fail) process.exit(1);
}

export { tileBoundsInt, path2GlobalInt, globalIntToGcj02, globalIntToWgs84, stitchAmapBuildings, dedupAmapRegionLod, stitchAmapRegions };

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").replace(/^.*\//, ""))) {
	main().catch((e) => { console.error("ERR", e); process.exit(1); });
}
