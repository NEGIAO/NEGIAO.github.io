# 高德矢量瓦片全量逆向：五层通用结构、数据字典与最终程序

## 说明

本文是高德地图 JS API 矢量瓦片（web_map pbf）逆向的总纲与唯一最终版：**一个瓦片里五个图层
（poi / road / region / building / transit）各是什么几何、带哪些属性、怎么解、坐标是什么、
用什么程序一键取数**，以及已验证的结论与置信度。

与三篇的关系：《高德建筑矢量逆向》（单 building 管线）是本文的子集历史篇，
其坐标与几何结论已并入最终程序并逐环比对一致（同一瓦片 945 个建筑环，0 差异）；
此后新工作一律走本文最终程序。

最终程序（单文件独立，抓取链＋五层解析＋坐标转换＋GeoJSON 输出＋自检全收敛）：

<p>
  <a href="../resources/amap-full-reverse/amap_vector_fetch.mjs" download style="font-weight: bold; font-size: 1.1em;">📥 下载 amap_vector_fetch.mjs</a>
</p>

只用于小范围格式研究。请使用自己申请的高德 key（内置 demo key 仅供格式验证），
遵守高德服务条款。不要大规模批量抓取。

已定论（不再翻案，细节见正文）：

- 容器：4 字节大端帧长 + gzip + protobuf；`Result{tiles} → Tile{z,x,y,layers} → Layer{z,x,y,type,d}`。
- 五个图层由 `Layer.type` 分发：0=poi，1=road，2=region，3=building，4=transit。
- **解码坐标即 GCJ-02**（与高德官方 POI 锚点 0.2m 级一致）；输出按既有标准算法
  `gcj02ToWgs84` 转 WGS84（与 WebGIS-Dev `crs/coordTransform.js` 数值一致，不再改动）。
- packed 语义：外层 length 即边界，**无内层长度前缀**；线/面走 zigzag 差分流，
  点的 pos 走普通 varint 成对 (dx,dy)。
- Layer 头自带 z/x/y 是 **z15 子瓦片号**（z14 瓦片内 building/poi 各拆 4 个子瓦片），
  坐标换算必须用 layer 自己的 z/x/y（缺失回退 tile 号）。

## 1. 最终程序用法（范围＋图层选项→干净 GeoJSON）

```bash
# 五层全量（自动请求 type=2 与 type=1 两个数据变体，并合并 road/transit 名称到几何）
node amap_vector_fetch.mjs --bbox 121.4700,31.2280,121.4730,31.2310 --zoom 14 \
  --layers all --clip --outdir ./out

# 只取建筑（会自动切到 type=1 变体）
node amap_vector_fetch.mjs --bbox 121.4700,31.2280,121.4730,31.2310 --zoom 14 --layers building --outdir ./out

# 取任意有效数据级别（3 / 6 / 8 / 10 / 12 / 14），并可选剔除无名宽河/山脉注记中心线
node amap_vector_fetch.mjs --center 114.06,34.97 --delta 0.04 --zoom 12 --layers region_line,road --drop-label-lines --outdir ./out

# 默认输出精简 GIS 属性表（首两列为 render_cls / style_code）；如需逆向调试/wire 全字段可加 --raw-attrs
node amap_vector_fetch.mjs --bbox 121.4700,31.2280,121.4760,31.2325 --zoom 14 --layers all --clip --raw-attrs --outdir ./out

# 中心点+半径式快捷参数（--delta 默认 0.004）
node amap_vector_fetch.mjs --center 121.4707,31.2287 --delta 0.006 --zoom 14 --layers poi,road --outdir ./out

# 自检（坐标/编解码/全局整数域拓扑/多环裁剪/渲染分类与防黑线不变量，61 项全过）
node amap_vector_fetch.mjs --selftest
```

参数：`--bbox`（WGS84）/`--center`+`--delta` 二选一；`--zoom` 支持全部 **6 个真实供数级别 `3 / 6 / 8 / 10 / 12 / 14`**（默认 `14`）；
`--layers` 逗号分隔子集或 all；`region` 会自动展开为 8 个子类文件
（`region_water/green/parcel/harbor/airport/top/other/line`，原 `region_builtup` 已并入 `region_green`），也可单取如 `--layers region_water`；`--clip` 可选（按输入 WGS-84 bbox 执行安全多环半平面 + 孔洞差集裁剪，消除凹多边形零宽桥自相交）；`--drop-label-lines` 可选（跳过无名 `label_only` 宽河/山脉注记中心线）；`--raw-attrs` 可选（在默认精简 GIS 列后追加完整 wire/拓扑/多语言调试字段）；`--key` 自带高德 key；`--delay` 请求间隔（默认 400ms）；
`--max-tiles` 防呆上限（默认 200）。bbox 角点会先 WGS84→GCJ02 再算瓦片号（瓦片编号在 GCJ02 空间）。

属性字典与官方编译样式：脚本自动加载同目录的 `amap_style_class_map.json`（含 **82 条实测 `iconClass` 图标→渲染分类映射** 与 `poiKey` / `regionSub` 语义表）与 `amap_style_compiled.json`（2.0.2.45 紧凑样式查表，含 552 枚雪碧图图标键名、配色、线宽、字号与建筑屋顶/墙体色），缺任一文件时自动优雅降级。

输出：`{outdir}/` 下按层各一个 `<layer>.geojson`（标准 CRS84 / RFC 7946 绕向，**每层首两列统一为 `render_cls`（矢量瓦片渲染分类，可直接唯一值符号化）和 `style_code`（`mainKey|subKey` 精确样式码）**，默认仅保留 5–9 列干净扁平的 GIS 常用字段）+ `merge_stats.json`（分层计数 + `field_coverage` 逐字段非空覆盖率）+ `run_info.json`
（瓦片清单、变体、失败原因）。单个瓦片实测（type=1+type=2 各一块）：
building 945 / poi 6197 / road 1878 / region 拆 8 类 / transit 51 要素（2026-12 启用接缝缝合后人民广场单瓦 building 947→914，region_water 13→8）。

### 1.1 按几何合并输出（QGIS 符号化专用可选项 `--bygeom`）

```bash
node amap_vector_fetch.mjs --bbox ... --zoom 14 --layers all --outdir ./out --bygeom
```

只出三个文件：`point.geojson` / `line.geojson` / `polygon.geojson`（不再按层分文件）。
首列统一放置 **`_layer`**、**`render_cls`**、**`style_code`**（`mainKey|subKey`）与 **`layer_style`**（`层码:mainKey|subKey`），其后紧跟各层精简业务字段，无多余调试键。
QGIS / ArcGIS Pro 里对三个文件直接按 **`render_cls`**（或跨层 **`layer_style`**）做唯一值分类即可跨地区复用符号：
面按 `render_cls`（区分水面/绿地/常规街区/商业综合体/科教机构/医疗卫生/常规建筑/公共建筑等）设色；
线按 `render_cls`（可配合 `label_only != true` 过滤宽河/山脉注记线）分等级符号；
点按 `render_cls`（已按高德雪碧图图标 `iconClass` 归类，无“兜底组/未分类”脏桶）或 `icon` 配图例。

## 2. 请求链与容器结构（全层共用）

### 2.1 抓取链

1. `GET https://jsapi.amap.com/web/init?key=<key>` → 取 `tile` 版本号。
2. `POST https://webapi.amap.com/web_map/get_tile`（form 编码），关键参数：
   `version=<tileVersion>`、`pbf_version=v2`、`access_oversea=0`、`data_source=1`、
   `multi_lang=0`、`tiles=[{id:"x_y_z", type, contain_range:2}]`，一次最多 8 块。
3. 响应给出带 auth_key 的 pbf URL，`GET` 下载。

数据变体（`type` 字段决定内容，服务端两种管线）：

| type | 路径特征 | 图层 | 备注 |
|---|---|---|---|
| 2 | poi_region_road_transit | transit, road, region, **poi** | 有 POI，道路带名称 |
| 1 | building_region_road_transit | transit, road, region, **building** | 有建筑，道路大多无名 |

即：**POI 与建筑不在同一变体里，且道路/轨道名称仅在 `type=2` 中完整提供**；`amap_vector_fetch.mjs` 会对 `poi` 拉 `type=2`、对 `road`/`transit` 同时拉 **`type=2`（先）+ `type=1`（后）** 并按几何合并补齐名称与盾牌，对 `region`/`building` 拉 `type=1`。

### 2.2 pbf 容器

每个 pbf 响应 = 若干 `[4 字节大端帧长][gzip 数据]` 帧拼接；gunzip 后是 protobuf：

```
Result  { f1: Tile[] }                    // f2=version, f3=status
Tile    { f1:z, f2:x, f3:y, f4:Layer[] }
Layer   { f1:z, f2:x, f3:y, f4:type, f5:d(bytes) }
```

`Layer.type` 决定 `d` 的解释方式（下表），`d` 内是各层私有 schema：

| type | 层名 | 容器形态 |
|---|---|---|
| 0 | poi | `SameStyle(mainKey,subKey,resolution)[]` + Pii/tile_region |
| 1 | road | 同上，item = RoadLineMulti |
| 2 | region | `polygons[]` + `lines[]` 两组 SameStyle |
| 3 | building | `SameStyle(mainKey,subKey,resolution)[]` |
| 4 | transit | `lines[] / points[] / polygons[]` 三组 SameStyle |

### 2.3 SameStyle 分组与几何编码（跨层统一）

每个 SameStyle 组：`f1=mainKey`、`f2=subKey`、`f3=resolution`（wire 缺失回退 12 并打 `_resAssumed` 标记）。
解码层严格保留 wire 真实值不伪造；随后**语义补全层 `resolveKeys(layerName, mainKey, subKey)`** 依据官方样式审计（详证见 `amap_style_analysis.md §11`）补齐编码端按 proto 默认值省略的键，并在属性中同时保留审计痕迹：

- `subKey` 缺省 → **`1`**（样式表 7,811 条无 `subKey=0`）；
- `mainKey` 缺省 → 该层默认组（`poi=12024` / `region=30001` / `building=55001`；`road` 少数组无法归组则保留 `null`）；
- 凡发生补全均写入 `keySrc`（`wire`/`default`/`absent`）以及 `mainKeyWire` / `subKeyWire` 保留 wire 原值；`key_pair` 为联合查表键（如 `10001|24`、`20001|1`、`30001|2`）。

item 三种包装：单 feature（region）、`*Multi` 包装（带 `minZoom`/`maxZoom`/`drawOrder`/`rank`，缺失填 `null` 保持属性列稳定）。

> 反例存档（2026-10 修）：旧版 `defaults:{subKey:1,resolution:12,uid:1,…}` 把缺失全填成一样的值，
> 导致无 f2 的组全撞 `subKey=1`、无 f3 的组坐标可能错位、`uid` 全瓦 `1` 撞号。
> wire 实测：region 水/建筑底板组常缺 f1（故 `mainKey=null` 是诚实的），region 线组缺 f2，
> region 面组多缺 f3，building/poi 组恒缺 f1。分类时缺失按未知分支（`region_other`），
> 不得当作具体类别；`uid` 只收 wire 真值。

**全字段解码（schema 驱动，一个字段都不丢）**：每条消息按"已知字段号→语义名 / 未知字段号→`fN` 兜底捕获"
的通用解码器解析——protobuf wire type 0/1/5 原样落值，wire type 2 先试 UTF-8 字符串、不可打印存 hex。
对现有 24 个缓存瓦片全量扫描的结果：**feature 级与容器级零未知字段**，五层 schema 100% 覆盖；
新区域若出现新字段会自动落 `fN`，不会静默丢失。
已经因此抓到过一个隐藏字段：POI 名称对象的 `f4:[6,12]`（Lang 消息第 4 字段，重复 varint，
疑似字号/字形参数）——旧版白名单解析会直接丢掉它。

几何字段的 packed 语义（曾在此栽过：误以为有内层长度前缀，导致 POI 只剩单点、建筑多边形被截断）：

- 线/面（`IA` 字段）：**zigzag svarint 裸流**，首点绝对、其后逐点累加；外层 length 即结束边界。
- 点的 `pos`（`tw` 字段）：**普通 varint 裸流**，按 (dx, dy) 成对差分累加。
- 反序列化后的整数是瓦片内网格坐标，不是经纬度，必须按 §2.4 换算。

### 2.4 层内网格 → GCJ-02 坐标

`inner2lnglat` 同源移植自 bundle `tileInnerCoord2LngLat`：

```
wgsCoordGrid(z+res) = [2·e, 2·q]，e=round(d2c(180)/2^(33-z-res))，q 同（90°）
tileSW  = [-wx/2 + x·wx/2^z, wh/2 - (y+1)·wh/2^z]
inner   = (ix+sw)·2^(33-res-z)，再 c2d(c)=c·180/2^31
```

要点：

- **必须用 layer 头的 z/x/y**（z15 子瓦片号）；缺失才回退 Tile 号。
- `resolution` 决定网格密度：building=18，poi/road/region/transit=12（少量 13）。
  用错 resolution 坐标会差之千里。
- 换算结果即 **GCJ-02**：上海博物馆 POI 解码值 (121.475481,31.228231) 与高德官方
  POI 锚点差 0.2m，定论。
- 输出 WGS84 用既有标准 `gcj02ToWgs84`（与旧建筑管线、WebGIS-Dev 逐位一致，
  历史手抄错误已修复并加了金标准比对自检，勿再改写法）。

## 3. 已确认图层清单与实测规模

人民广场一带（z14 扇区 25+ 瓦聚合，type=2 与 type=1 都取）实测：

| 层 | type | 要素数 | 几何 | 名称覆盖 | 特性一句话 |
|---|---|---|---|---|---|
| poi | 0 | 16379 | Point | 16202/16379 | subKey 分类，rti 即高德 POI ID |
| road | 1 | 11328 | LineString | 281/11328 | mainKey 是道路等级，只有干线才有名 |
| region | 2 | 2491+474线 | Polygon/Line | 0 | 拓扑叠放面族，按子类拆层（§4.3） |
| building | 3 | 5623 | Polygon | 0/5623 | 全带高度，bz 是少数建筑才有 ID |
| transit | 4 | 162 | 线52/点82/面28 | 大多数 | 地铁线、站点、场站 |

跨瓦接缝与拓扑管线（2026-12-25 升级）：处理顺序由「逐瓦转 WGS-84 后字符串去重」重构为
**全量解码到全局 32 位精确整数网格 `(R, N)` → 整数域清洗/规范去重/跨子瓦接缝缝合/`region` 多 LOD 消重/重叠审计 → 统一转 WGS-84 + RFC 7946 绕向规范化 → 安全多环 `--clip`**：
- `f.polygons` 同一要素内多环按面积降序 + 扫描线内点装配孔洞（不相连的面保持独立要素，修复孔洞被拆成重叠实心面）；
- `building`：跨 `layer_tile` 且同 `(height_m, subKey)`、兼容 `bz`、反向接缝边精确匹配（误差 ≤2 整数单位）的被切半楼执行孔感知 `unionPolygons`（净面积守恒，标 `_seam_merged=1` / `_fused_from`），并做跨子瓦同高高 IoU（≥0.80）近重复建筑去重；
- `region_*` / `transit`：同 `(region_class, mainKey, subKey)` 内跨 `minZoom`/`resolution` 多 LOD 重复面（`IoU ≥ 0.65` 或粗 LOD 被细 LOD 覆盖 ≥85%）去粗留细；同 `(mainKey, subKey, drawOrder)` 跨瓦接缝边（≤256 单位）执行缝合；
- 重叠审计（含十字交叉边检测）：同高/同组严格重叠标 `_topo_review=1`，异高 3D 叠置（裙楼+塔楼）/跨组叠置标 `_topo_overlap=1`；
- 人民广场 z14 实盘校验（`shapely 2.2.0` / GEOS）：`building` `947 → 914`（`seam_union=31` = 29 处双半 + 2 处三片角点，恰好闭合 33 处跨 z15 切缝，全部 `Polygon`，回退 0）；`region_water` `12 → 8`（`lod_dedup=4`，重叠对 `4 (6,714.5 m²) → 0`）；含 `--clip --bygeom` 在内全部图层 `invalid=0 / unclosed=0 / winding_err=0`、`CRS84` 合规。

## 4. 逐图层精简属性表与统一渲染分类 `render_cls`

> **打开即用**：所有图层默认输出**排好序的 5–9 列精简扁平字段**，且**前两列永远固定为**：
> - **`render_cls`**：中文矢量瓦片渲染分类（与高德实际渲染符号/颜色/线型一一对应，**直接拿它做 QGIS / ArcGIS 唯一值分类渲染**，不含“通用 POI 兜底组/未分类”等无效桶）；
> - **`style_code`**：精确官方样式码 `mainKey|subKey`（如 `10001|24`、`20001|1`、`30002|11`、`55001|11`）。
>
> 如需排查 `tile` / `layer_tile` / `resolution` / `keySrc` / `mainKeyWire` / `subKeyWire` / `name_zh` / `name_loc` / `name_multi` / `name_lang` / `name_f4` / 完整样式参数及拓扑标记与未知 `fN`，运行脚本时追加 **`--raw-attrs`** 即可。

### 4.0 各层默认导出列速查（`--raw-attrs` 关闭，默认）

| 图层 | 默认导出列（按顺序，空值省略） | `render_cls` 归类规则 |
|---|---|---|
| **poi** | `render_cls`, `style_code`, `name`, `sub_cls`, `icon`, `color`, `font_size`, `rti`, `name_en` | 优先按官方雪碧图 `icon` 查 `iconClass`（82 类，如 `i_1_1`=`学校/教育`、`i_1_37`=`咖啡/饮品`、`i_64_4`=`公交站点`）；无图标注记再查 `poiKey`（如 `12024\|1249`=`楼栋号/门牌`、`12024\|1421`=`公司/企业`）与文字主色，罕见未标项落为 `图标:i_x_y` / `注记:mk\|sk` |
| **road** | `render_cls`, `style_code`, `name`, `sub_cls`, `shield`, `color`, `stroke`, `line_w`, `name_en` | 按 `mainKey` 映射道路等级（高速路/国道/主干道/省道/次干道/支路/巷道/小区内部路/园区内部路/在建道路…）；`sub_cls` 为常规路面/立交/隧道/在建工程 |
| **region**（面） | `render_cls`, `style_code`, `region_grp`, `name`, `color`, `draw_order` | 按官方填色与 `(mainKey\|subKey)` 区分：水面、绿地、休闲/体育绿地、机场、港口码头、广场/顶层设施、专题/场站功能面、商业/综合体地块、科教/公共机构地块、医疗/卫生地块、文体/特色暖色地块、场馆/半透明底板、常规街区地块 |
| **region_line** | `render_cls`, `style_code`, `name`, `label_only`, `color`, `line_w`, `font_color` | 宽河注记线(无实线)（`20014\|2`）、山脉注记线(无实线)（`20040`）、窄河/水系线、海岸线/水系边线、国界/省界线、铁路线、场地/设施线；**`label_only=true` 时剔除占位 `#000000`** |
| **building** | `render_cls`, `style_code`, `height_m`, `name`, `bz`, `roof_color`, `wall_color` | 按 `subKey` 对应官方建筑样式桶：公共/科教建筑（`11`）、医疗/服务建筑（`13`/`23`）、商业/历史建筑（`18`）、综合体/商场建筑（`20`/`26`）、玻璃幕墙/特殊建筑（`21`/`22`/`24`/`25`）、常规建筑 |
| **transit** | `render_cls`, `style_code`, `name`, `geom_role`, `line_code`, `icon`, `color`, `line_w`, `rti` | 线=`轨道交通线`、点=`地铁站`/`公交线路编号`/站点分类、面=`轨道交通场站` |

### 4.1 poi（type=0）补充说明

- `mainKey`：`10001`=公共交通、`10002`=水系名称、`10005`=轨道交通/公交站点、`10007`=地标/景点、`10031`=广场、`12024`=通用 POI 组（须与 `subKey` 或 `icon` 联合解释，默认 `render_cls` 已自动按 `iconClass` 解码，无需手工查码）。
- `sub_cls` 仅在 `poiKey` 细分名与 `render_cls` 不同时写入（避免重复列）；`name_en` 仅在英文名与 `name` 不同时写入。
- 人民广场样本 Top `subKey`（供对照 `style_code`）：

| subKey | n | 样例 |
|---|---|---|
| 1249 | 3493 | 东楼 / 2号 / 西楼（楼栋号） |
| 1237 | 1551 | 东南门 / 西2门（门） |
| 1421 | 619 | 上海宏泰房地产有限公司（公司） |
| 1263 | 559 | 重新小区 / 振华大楼（小区） |
| 1262 | 289 | 上海数据大厦 / 金陵大厦（商务楼宇） |
| 79 | 273 | 南京西路公寓（公寓） |
| 1239 | 267 | 出入口 / 入口 |
| 1374 | 231 | 停车场 / 地下停车场 |
| 1210 | 231 | 上海市发改委信息中心（政府机构） |
| 854 | 216 | 公园公共厕所 / 女洗手间（厕所） |
| 358 | 209 | 瑞幸咖啡 / Manner（茶饮咖啡） |
| 96 | 168 | 野天鹅酒家 / 恒悦烧腊（餐饮） |
| 1373 | 169 | 卡菱停车场 |
| 555 | 92 | 全家 / 罗森（便利店） |
| 1372 | 115 | 路侧停车位 |
| 1056 | 112 | 跳海酒馆 / flip side bar（酒吧） |
| 1266 | 95 | 星星充电 / 超充站（充电站） |
| 1238 | 111 | 出口 |
| 192 | 85 | 沙县小吃（小吃，mk=10007 地标） |
| 1001 | 100 | 哈哈兔（娱乐） |
| 405/404 | ~180 | 珠宝店 |
| 717/720 | ~145 | 美容 / 美甲 |
| 714 | 134 | 理发店 |
| 1200 | 68 | 上海市互联网协会（协会） |
| 1437 | 68 | 民生银行 / 汇丰银行 |

### 4.2 road（type=1）补充说明

脚本自动从 `type=2` 合并路名与盾牌（`shield`）到相同几何的 `type=1` 线。

- `mainKey` 层级：`20001` 高速路 / `20002` 国道 / `20003` 主干道 / `20004` 省道 / `20007` 次干道 / `20008` 支路 / `20009` 巷道/内部道路 / `20010`/`20023`/`20030` 铁路 / `20011` 海岸线/水系边线 / `20012` 小区内部路 / `20013` 园区内部路 / `20014` 水系/河流线 / `20015` 轨道交通线 / `20016` 步行街/特殊路 / `20017` 桥梁/隧道/场地线 / `20018` 在建道路 / `20020` 绿道 / `20024` 景区道路 / `20038` 国界/省界线 / `20040` 山脉注记线。
- `sub_cls`（对应 `subKey`）：1=常规路面、2=立交/出入口、3=隧道、5=支路变体、9/10/11=在建工程。

### 4.3 region（type=2）——面子类拆分、地块用地细分与 `region_line` 黑线防坑

**region 是拓扑叠放的一组面**：底层大地块（`draw_order` 20–26），水面/绿地压在上面（61/63），顶层小面（80+）。脚本按 `region_grp` 拆分为 8 个子文件（`region_water`/`green`/`parcel`/`harbor`/`airport`/`top`/`other`/`line`），并在 `region_parcel` 内进一步按官方 `(mainKey|subKey)` 填色细分为 **`render_cls`** 用地类：

| `region_grp` / `style_code` | `render_cls` | 典型官方填色 / 实例 |
|---|---|---|
| `water` (`30001\|2`, `30001\|6`) | 水面 | `#B2CEFE` 黄浦江/滴水湖/西湖 |
| `green` (`30001\|3`, `30002\|5`) | 绿地 | `#B4EBAF` 公园/绿化（原 `builtup` 已并入） |
| `green` / `parcel` (`30002\|19,20,21,28`) | 休闲/体育绿地 | `#79D5C0` / `#C6E4DC` |
| `airport` (`30004\|*`) / `harbor` (`30002\|6`) | 机场 / 港口码头 | 虹桥机场 / 码头 |
| `top` (`draw_order >= 80`) | 广场/顶层设施 | 广场/高架底板 |
| `parcel` (`30002\|1,2,4,12,32,41`, `30001\|1,4,29,31`) | 常规街区地块 | `#EDEEF0` / `#EEEEEE` |
| `parcel` (`30002\|11,23,30,38,48`) | 商业/综合体地块 | `#DDD3F1` 商场/写字楼综合体 |
| `parcel` (`30002\|3,25,31,34,42,43,53`) | 科教/公共机构地块 | `#D2E8F5` 机关/学校/场馆 |
| `parcel` (`30002\|8,29,36,45`) | 医疗/卫生地块 | `#F7EBEB` 医院 |
| `parcel` (`30002\|7,24,35,49,54`, `30001\|30`) | 文体/特色暖色地块 | `#F4E0D7` 展馆/文体 |
| `parcel` (`30002\|22`) | 场馆/半透明底板 | `rgba(238,238,238,0.5)` |

**`region_line` 防黑线机制**：`20014|2`（宽河中心注记线）与 `20040|*`（山脉注记线）及无 `lineWidth`/`strokeWidth` 的样式均标记 `render_cls="宽河注记线(无实线)"` / `"山脉注记线(无实线)"` 与 `label_only=true`，**严禁写入占位 `#000000` 到 `color`/`line_w`**，仅保留 `font_color` 供沿线注记使用。传 `--drop-label-lines` 可直接剔除无名注记线。

### 4.4 building（type=3）与 transit（type=4）补充说明

- `building`：`height_m` 为米（多为 4m 档位），`bz` 为高德建筑 ID（少数携带）；`roof_color` / `wall_color` 取自官方编译表；**`render_cls`** 按 `subKey` 区分公共/科教、医疗/服务、商业/历史、综合体/商场、玻璃幕墙/特殊与常规建筑。
- `transit`：`geom_role` 为 `"line"` / `"point"` / `"polygon"`；`line_code` 在 `mainKey=20015` 且 `drawOrder>=10000` 时取 `drawOrder-10000`（如 10 号线=`10`），否则取 `subKey`；点位自动区分 `地铁站`（`10005|54`）与 `公交线路编号`（`10005|41`）。

> 提示：在 `WebGIS-Dev` 前端导入模块中，为了极速解析与避免干扰 3D 建筑高度专题着色，每个图层进一步精简为**仅保留 1 个核心属性**（`building` → `height_m`，其余图层 → `render_cls`）。

## 5. zoom 差异与 resolution

- **2027-01-01 全级别实测修正**：`web_map/get_tile` 实际在 **6 个离散级别**返回真实矢量数据：**`z = 3, 6, 8, 10, 12, 14`**（`z=0..2` 返回 `infocode=20000`；`z=4,5,7,9,11,13,15,16,17,18` 均返回 79–84 B 空壳瓦片）。
  - `z=3`：海岸线/国界省界/大江大河（`region` `20014`/`20038`/`pg:null`，`maxZoom=9`）+ 城市/海名 `poi`（`10002`）。因此渲染 `Z=6..9` 标准墨卡托瓦片时需叠加 `z=3` 的 `region`/`region_line` 作底图。
  - `z=6`/`z=8`：`road` 高速/国道/主干、`region` 铁路、`poi` 地标。
  - `z=10`/`z=12`：`transit`、`road`（`type=2` 变体实测**包含 `poi` 与带路名 `road`**，修正旧文档“z12 无 poi”记载）、`region`。
  - `z=14`：独立包含全套城市要素（`type=1` 含 4× `z=15` `building`、`type=2` 含 4× `z=15` `poi` 与道路名）。
  - **`amap_vector_fetch.mjs` CLI 现已支持全部 6 个供数级别（`3 / 6 / 8 / 10 / 12 / 14`，默认 `14`）**。
- 同一瓦片内各层 resolution 不同：building=18（网格最密，z14 瓦片拆成 2×2 个 z15 子层），
  road 主体 13、poi 12、region 12（少量 13）。
- Layer 头的 z/x/y 是 **z15 子瓦片号**；凡发现"建筑坐标整体偏移半城"，
  先检查是不是把子瓦片号当成父瓦片号参与换算。
- **瓦片覆盖按 GCJ02 空间定义**：bbox 角点先转 GCJ02 再算瓦片号，输出转回 WGS84 后
  会整体向西/南偏移约 0.0055°/0.0005°（GCJ→WGS 偏移量），且整瓦覆盖远大于输入 bbox
  （实测 z14 六瓦覆盖约 4×5.6km vs 输入 2×1.8km，building 83% 在输入 bbox 外）。
  要严格裁到输入范围需后处理裁剪，这不是解码错误。
- minZoom/maxZoom 是渲染出现区间：road 6~17 全覆盖（高速 6 起、支路 15 起），
  poi 15~20（门牌/楼栋 17 才出），building 15 起。做前端显隐逻辑可直接用。

## 6. 坐标定论（GCJ-02 → 标准算法出 WGS84，此节封板）

三次独立验证，结论稳定：

1. **POI 锚点**：上海博物馆解码值 (121.475481,31.228231) vs 高德官方 POI 卡片
   (121.475480,31.228231)，差 0.2m —— 解码值就是 GCJ-02。
2. **既有管线零差异**：同一瓦片 945 个建筑环，新五层解析与旧建筑管线逐环比对 0 差异。
3. **转换后落点**：经 `gcj02ToWgs84` 得 (121.470964,31.230178) vs Wikipedia
   (121.470556,31.230278) ≈ 40m（坐标系白模精度，符合预期）。

转换算法沿用既有标准实现（WebGIS-Dev `crs/coordTransform.js` 数值一致），
自检里已加 5 组输入点的金标准逐位比对（1e-12），防手抄回退。
WGS84→GCJ02→WGS84 往返非精确互逆（残留米级），自检容差 5m。

## 7. 转标准 MVT（最高目标的落地路径）

> **2027-01-01 已落地并开源**：纯 Rust 零 C 依赖服务 [`https://github.com/NEGIAO/AMap-MVT`](https://github.com/NEGIAO/AMap-MVT)（`vpn.negiao.cn/src/backend/amap-mvt/`，在线演示 `https://vpn.negiao.cn/amap-mvt/`）已实现 `z=3,6,8,10,12,14` 全级别抓取、双变体合并、GCJ-02→WGS-84 重投影至标准 `EPSG:3857` MVT 2.1（8 单几何图层：`region`/`region_line`/`building`/`road`/`transit_polygon`/`transit_line`/`transit_point`/`poi`，extent `4096` / buffer `64`），离线打包 17 张官方 `icons_*` 雪碧图（552 图标），并内置 **13 套预设主题**（官方全部 11 套 + `amap-2d` + `google`）、`label_only` 防黑河修复、ArcGIS Pro `.lyrx` 与 QGIS `.qlr`。

输出 GeoJSON 仍可作离线中转，要点：

- 几何：`path2coords` 流 → 环 → MVT `Polygon/LineString/Point`，extent 4096；
  用 `resolution`（18/12/13）把 layer 的 z15 子瓦片 fold 回 z14（或保持 15）。
- 属性：`mainKey/subKey/resolution/rank/drawOrder/height_m` 可直接作 MVT feature attributes；
  中文名在 nameLoc（zh-Hans）里，输出前先落成 `name`。
- 图层保留高德五层名（poi/road/region/building/transit），前端按层开关。
- 注意去重键（跨瓦重复）与 drawOrder（render order）两个字段不要丢。

## 8. 自检与复现

```bash
node amap_vector_fetch.mjs --selftest   # 61 项，全过才发版
```

覆盖：GCJ02↔WGS84 往返（3 组，容差 5m）、境内必偏移、博物馆 WGS84 落点 <60m、
`_tLat/_tLon` 金标准逐位比对（5 组输入）、gcj02ToWgs84 与金标准一致、
pos→GCJ02 网格往返、packedZig/packedVarint 值流语义、瓦片号计算、
全局整数 `(R, N)` 与原 `inner2lnglat` 逐位一致（res=12/18）及 z15 邻瓦接缝零误差对齐、
`stitchAmapBuildings` 同高同 `subKey` 接缝缝合与异高防误合、
`dedupAmapRegionLod` 多 LOD 去粗留细与跨 `mk|sk` 隔离、
凹 U 型多环 `--clip` 输出合法 `MultiPolygon`、180° 折返毛刺清洗与捏合点 `unionPolygons`。

最小复现（单瓦 z14，type=1+type=2 各一次请求）：

```bash
node amap_vector_fetch.mjs --bbox 121.4700,31.2280,121.4730,31.2310 --zoom 14 \
  --layers all --outdir ./out
# building 945 / poi 6197 / road 1878 / region_*(9 类) / transit 51, failures=0
```

异地复现（河南大学金明校区，z14，6 瓦 × 2 变体，failures=0）：

```bash
node amap_vector_fetch.mjs --bbox 114.293,34.812,114.312,34.828 --zoom 14 \
  --layers all --outdir ./out
# poi 7227 / building 2597 / road 2351 / region_water 24 / region_green 1 / region_parcel 178 /
# region_builtup 260 / region_top 93 / region_line 474 / transit 0（开封无地铁，符合预期）
# building 全部带高度（4~132m，4 的倍数，8m 层高最常见 1258 栋）；
# 校园地标齐全（体育部/行政楼/廪悦图书馆/河大附小…）；该区域 bz=0
```

z16 空壳实测：`--zoom 16` 会被 CLI 拒绝；直接对接口请求 z16 瓦片返回
82B 空 Result（status=OK 但无图层），据此维持 12/14 限制并写入报错信息。

已发布采样只有最终版一份：`resources/amap-full-reverse/sample_jinming_z14/`
（即上方异地复现的实测输出：building/poi/region/road 四层 `.geojson`＋`run_info.json`，
金明校区 z14 六瓦 × 2 变体，failures=0）。

## 9. 已知边界与残留

- POI 与建筑分属两个数据变体（type=2 / type=1），全量抓取要都请求；道路名称只在 type=2 有。
- building 层无名称；建筑名要回 POI 层地标（mk=10007）或 `bz` 回查。
- region 层无任何属性字典，只有 drawOrder 分层。
- `uid` 仅瓦片内唯一，不能跨瓦当主键；跨 z15/z14 子瓦被切开的同一建筑现已通过全局整数 `(R, N)` 反向接缝边（误差 ≤2 单位）+ `(height_m, subKey, bz)` 约束自动缝合（`stitchAmapBuildings`），不再遗留切缝半楼。
- 高速/国道编号在 shield 字段（本样本 shieldType 全 0，未见收费标实例）。
- 后续方向：MVT 落地、前端多源选择器（腾讯/高德/天地图三源 schema 对齐）。

---

*只用于小范围格式研究；请遵守高德服务条款。*
