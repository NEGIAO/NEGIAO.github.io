# 高德地图建筑矢量逆向：web_map、PBF 与建筑层

> **更新说明（2027-01-01）**：本文是早期单建筑管线笔记。完整五层全量解析、最新属性字典与唯一推荐脚本见 [`amap-vector-full-reverse.md`](./amap-vector-full-reverse.md) 及 [`amap_vector_fetch.mjs`](../resources/amap-full-reverse/amap_vector_fetch.mjs)（单抓建筑可使用 `--layers building`）；需要实时标准 WGS-84 MVT 2.1 瓦片服务可参考开源 Rust 项目 [`https://github.com/NEGIAO/AMap-MVT`](https://github.com/NEGIAO/AMap-MVT)。

## 说明

早期文档对应单建筑脚本 `amap_building_to_geojson.mjs`；现已合并至五层全量脚本 [`amap_vector_fetch.mjs`](../resources/amap-full-reverse/amap_vector_fetch.mjs)。高德与腾讯、天地图使用完全不同的实时链路：先获取动态版本，再换取短时授权的 PBF 地址，最后解析帧式 gzip/protobuf。

本文仅用于小范围格式研究和兼容性验证。请使用自己的 key，并遵守高德服务条款。

## 1. 运行

```bash
# 使用统一五层脚本单抓建筑（含完整属性与官方配色）
node amap_vector_fetch.mjs \
  --bbox 108.415669,27.048246,108.433691,27.061264 \
  --zoom 14 \
  --layers building \
  --clip \
  --outdir ./out
```

也可以用中心点：

```bash
node amap_vector_fetch.mjs \
  --center 108.425,27.055 \
  --delta 0.008 \
  --zoom 14 \
  --layers building \
  --outdir ./out
```

实测 `web_map/get_tile` 在 **6 个离散级别供数**：`z = 3, 6, 8, 10, 12, 14`；其中 **三维建筑（`layer.type=3`）仅存在于 `z=14`（`type=1` 数据变体，内含 4 个 `z=15` 子瓦片）**。页面显示 17 级时，建筑 PBF 仍来自 `z=14` 数据级别。

## 2. 实时请求链

在高德 3D 页面 Network 中可看到三步：

```text
GET  https://jsapi.amap.com/web/init?key=...
POST https://jsapi.amap.com/web_map/get_tile?key=...
GET  get_tile 返回的 tile_urls
```

第一步取得动态 tile 版本；第二步把瓦片列表换成带授权参数的地址；第三步才下载真正的建筑数据。授权地址会过期，不能长期硬编码。

`get_tile` 的请求包含 `version`、`pbf_version=v2`、`data_source=1`、`multi_lang=0` 和 `tiles` 数组。每个 tile 项包括 id、type 和 contain_range。遇到 `OVERSEA_FORBIDDEN` 时脚本会切换 `access_oversea` 后重试。

演示 key 往往受域名白名单和 Referer 约束。生产使用应申请自己的 key，或在同源后端代理。

## 3. 外层帧和 protobuf

高德返回的不是裸 protobuf，而是连续帧：

```text
4 字节大端长度
→ gzip 字节
→ protobuf message
```

程序逐帧读取长度，调用 Node 内置 `zlib.gunzipSync()`，然后使用脚本内的最小 protobuf reader。没有引入第三方依赖；reader 实现了 varint、zigzag、length-delimited、packed 数组和嵌套 message。

高德消息可以抽象为：

```text
Result
└── Tile
    └── Layer
        └── BuildingLayer
            └── BuildingSameStyle
                └── ShapeFeature
```

建筑层的识别条件是 `layer.type === 3`，建筑记录位于 `buildings/items/shapeFeatures`。

## 4. 建筑字段（默认精简列 + 可选 `--raw-attrs`）

`amap_vector_fetch.mjs` 默认只输出 **7 个干净排好序的 GIS 列**（首两列固定为 `render_cls` 和 `style_code`，可直接分类渲染；空值省略）：

| 字段 | 来源 | 含义 |
|---|---|---|
| `render_cls` | 官方 `subKey` 映射 | 建筑渲染分类：`公共/科教建筑`（`11`）、`医疗/服务建筑`（`13`/`23`）、`商业/历史建筑`（`18`）、`综合体/商场建筑`（`20`/`26`）、`玻璃幕墙/特殊建筑`（`21`/`22`/`24`/`25`）、`常规建筑` |
| `style_code` | 补全 + 联合键 | `mainKey|subKey` 精确样式码（如 `55001\|6`、`55001\|11`） |
| `height_m` | wire（`mainBuildingHeight`） | 主建筑高度（米，实测多为 4m 档位倍数） |
| `name` | wire（展平） | 首选名称（building 层实测大多为空，名称多需回 POI `10007` 匹配） |
| `bz` | wire | 高德建筑 ID（少数建筑携带，可用于详情页回查） |
| `roof_color` / `wall_color` | 官方样式 | 编译样式表中按 `subKey` 查出的屋顶与墙体配色（默认 `#F5F3EE` / `#EBE8E1`） |

> 若需排查 `mainKey`/`subKey`/`resolution`/`minZoom`/`maxZoom`/`drawOrder`/`rank`/`uid`/`tile`/`layer_tile`/`keySrc`/拓扑审计标记等调试字段，请追加 `--raw-attrs`。`WebGIS-Dev` 前端导入时仅保留 `{ height_m }` 单字段，以加快解析并避免干扰 3D 高度专题着色。

## 5. 坐标还原

每个 SameStyle 组有自己的 `resolution`（building 实测 `18`），且 **Layer 头自带的 `layer.z / layer.x / layer.y` 是 `z=15` 子瓦片号**（一个 `z=14` 父瓦片在 building/poi 中拆成 2×2 个 `z=15` 子瓦片）。坐标换算必须使用 layer 自身的 `z/x/y`（缺失才回退外层 Tile 号），否则坐标会整体偏移半城。

坐标数组是“首点绝对、后续点差分”的整数流：

```text
首点 = (x, y)
后续点 = 前一点 + zigzag(dx, dy)
```

`path2GlobalInt()` 先在全局 32 位精确整数网格 `(R, N)` 内做差分累加（依据高德 bundle 中的 `tileInnerCoord2LngLat` 逻辑），保证相邻 `z=15` 子瓦片接缝零误差对齐；全部跨瓦拓扑完成后再统一转为 GCJ-02 并经 `gcj02ToWgs84` 输出 WGS-84 `[longitude, latitude]`。

高德的瓦片行号也不是腾讯 TMS 规则，而是等距纬度行 `y = floor((90 - lat) * 2^z / 180)`，不能复用腾讯的 y 翻转。

## 6. 跨瓦片处理

高德建筑在 `z=15` 子瓦片边界上**确实存在被切开的半楼**（如人民广场单瓦实测 `947 → 914`，`31` 处合并闭合 `33` 处切缝）。当前 `amap_vector_fetch.mjs` 采用三步全局整数 `(R, N)` 域处理：

1. **规范去重**：起点与绕向无关的整数环指纹去重；
2. **接缝缝合（`stitchAmapBuildings`）**：异 `layer_tile`、同 `(height_m, subKey)`、兼容 `bz` 且反向接缝边误差 `≤2` 整数单位的半楼执行孔感知 `unionPolygons`（净面积守恒校验 ±1%，打标 `_seam_merged=1` / `_fused_from`），异高相邻塔楼/裙楼绝不误合；
3. **近重复去重（`dedupNearAmapBuildings`）**：跨子瓦同高高 IoU（`≥0.80`）近重复建筑去重并保留顶点数更丰富的轮廓，最后做非破坏性重叠审计（`_topo_review` / `_topo_overlap`）。

## 7. 批量、失败和输出

脚本按批次换取最多若干瓦片 URL，再逐个下载、解帧、解压和解析，批次间限速。网络失败、gzip 失败和 protobuf 失败应当记录为失败，不能伪装成“空瓦片成功”。

输出使用标准 CRS 对象：

```json
"crs": {
  "type": "name",
  "properties": {
    "name": "urn:ogc:def:crs:OGC:1.3:CRS84"
  }
}
```

不要使用 `"crs": "WGS84"` 这种非标准字符串。

## 8. 高德流程总结

```text
web/init
→ 动态 tileVersion
→ web_map/get_tile
→ 短时 tile_urls
→ 帧长解析
→ gzip 解压
→ protobuf 解码
→ layer.type=3（type=1 变体，z=15 子瓦片）
→ 全局整数 (R, N) 差分解码与接缝缝合 / 近重复去重
→ 补全 mainKey/subKey + 官方 building 配色（roof_color/wall_color）
→ GCJ-02 转 WGS-84 + RFC 7946 绕向规范化
→ GeoJSON（可选 --clip 安全多环裁剪）
```

高德的核心难点是动态授权、外层帧和嵌套 PBF；它不能直接套用腾讯的 base64 解码，也不能直接套用天地图的 CE/`elemid` 拓扑流程。
