# 高德矢量样式（style pbf/json）破解与解析对照

> 对象：`https://o4.amap.com/style/2.0.2.45/v1/pbf/1_0_s_migrate`（102,336 B）
> 同源可读版：`https://o4.amap.com/style/2.0.2.45/v1/json/1_0_s_migrate`（1.7 MB JSON，**直接给出字段名**）
> 实测对照：`amap_vector_fetch.mjs` 抓取的北京天安门 z12/z14 瓦片（poi/road/region/building/transit 五层）

## 1. 结论摘要

1. **这个 pbf 就是高德的渲染样式表**，不是瓦片数据：根消息 = `{f1: repeated 样式规则, f2: "2.0.2.45"}`，共 **7811 条规则**。
2. **同路径存在 JSON 版**（`/v1/json/` 而非 `/v1/pbf/`），内容与 pbf 一一对应（7811 条，字段名齐全），逆向 pbf 的可读性成本可直接绕过；pbf 只是同一份数据的紧凑编码。
3. **分类依据是 `mainKey` + `subKey` 两级码**，与瓦片要素里携带的 `mainKey/subKey` 完全同源：
   - `mainKey` 首位定图层：`1xxxx`=POI 注记、`2xxxx`=道路线、`3xxxx`=面状地物、`4xxxx`=引导注记、`55001`=建筑物；
   - `subKey` 是**组内**子类，必须与 mainKey 联合解释：`10001\|2`=红绿灯，而 `12024\|2`=景点/景观（见 §6）。
4. **样式块只有 5 种**：`poi`（2549 条）/`road`（4866）/`region`（354）/`building`（25）/`guide`（17）。颜色统一为 ARGB int32（如 `-10325622` = `#62718A`，alpha 255）。
5. **面类必须按补全后的键查色**（旧版判错，已修正）：`mainKey` 缺失的组补为 `30001` 后，`#D2E8F5` 那 320 个面实际是 `30001|3` = `#B4EBAF` **绿地**，不是建成区；栅格像素核验该桶 2280 样点中位色 `#D1E8AC`（绿）。`builtup` 桶已取消并入 `green`。
6. **瓦片里的 `mainKey/subKey` 会被编码端省略**（不是解析丢失）：`subKey` 缺省=1，`mainKey` 缺省=该层默认组（poi=12024 / region=30001 / building=55001），按此补全后实测要素 **主键 99.7%~100% 完整**，见 §11。
7. **已把这套映射接进解析器**：新增 `style_kind/style_class/style_conf/style_color/style_zoom`、`poi_class`、`region_class2` 字段，不改变原有字段与文件划分，缺映射文件时行为与旧版一致。

## 2. pbf 结构破解

### 2.1 外层

| 字段 | 线型 | 含义 | 证据 |
|---|---|---|---|
| `f1` | repeated msg | 一条样式规则 | 7811 条 |
| `f2` | string | 样式版本 `2.0.2.45` | 与 URL 路径一致 |

### 2.2 规则字段（与 JSON 字段一一对应）

| pbf 字段 | JSON 字段 | 说明 |
|---|---|---|
| `f1` | `mainKey` | 类别组 id（10 进制直存） |
| `f2` | `subKey` | 组内子类；**写在同组最后一条**（分组键后置） |
| `f3` / `f4` | `minZoom` / `maxZoom` | 可见级别区间（30 = 无上限） |
| `f5` | `poi{}` | POI 样式块 |
| `f6` | `road{}` | 道路样式块 |
| `f7` | `region{}` | 面样式块 |
| `f8` | `building{}` / `guide{}` | 建筑（55001）与引导注记（4xxxx） |
| `f10` / `f11` | — | 规则/续行标记（1） |

### 2.3 编码特点（为何不能逐字段硬解）

- **字段级增量**：与上一条相同的值直接省略。例：`mainKey=10001, subKey=2, z=17-18` 的规则只写了 zoom，`iconIndex=9/grid=128/H38` 出现在前一条，后一条只补 `H42/W42`。
- **子类键后置**：`subKey` 出现在该组**最后一条**规则上，前面的同组规则省略它（因此逐条读取会得到 `subKey=null`）。
- **区间可缺省**：缺失的 zoom 区间由相邻规则补齐。
- 直接解 pbf 需要复现上述三条规则；**因为同路径有 JSON，实际工程不建议再解 pbf**。

## 3. 样式 JSON 结构

```json
{"styles":[{"mainKey":10001,"subKey":1,"minZoom":10,"maxZoom":30,
  "poi":{"styleFontSize":11,"styleColor":-10325622,"styleTextStrokeColor":-1,
          "iconNameIndex":1,"iconIndex":108,"gridWidth":64,"gridHeight":64,
          "spriteWidth":512,"styleHeight":42,"styleWidth":42,"flags":0}}, ...],
 "version":"2.0.2.45"}
```

| 块 | 条数 | 字段 |
|---|---|---|
| `poi` | 2549 | styleFontSize、styleColor、styleTextStrokeColor、iconNameIndex、iconIndex、gridWidth/Height、spriteWidth、styleWidth/Height、flags、styleBackgroundIcon* |
| `road` | 4866 | lineType、lineStrokeType、fillColor、lineWidth、strokeWidth、strokeColor、fontSize、fontFillColor、fontStrokeColor |
| `region` | 354 | fillColor |
| `building` | 25 | roofColor、wallColor |
| `guide` | 17 | styleColor、styleFontSize、styleBackgroundIcon* |

**颜色规则**：int32 ARGB。`-10325622 & 0xFFFFFFFF = 0xFF62718A` → `#62718A`（不透明）；`#xxxxxx@0.xx` 表示带透明度。

**线宽规则**：z≤19 为像素值；z>19 按 2× 递增（z20=78 对应 z19=40），属于渲染端倍率，不是真实宽度。


## 4. mainKey 分类体系（80 组）

| 区间 | 图层 | 组数 | 说明 |
|---|---|---|---|
| 10001~10048 / 11000 / 12000~12026 | POI 注记 | 33 | `10001`=公共交通、`12024`=通用兜底组（1442 个 subKey）；**subKey 须与 mainKey 联合查**，见 §6 |
| 20001~20042 | 道路/线 | 34 | 高速/国道/主干/次干/支路/铁路/轨道… 见 §5 |
| 30001~30017 | 面状地物 | 11 | 水/绿地/建成区/地块/特殊面 见 §6 |
| 40001~40003 | 引导注记 | 3 | 行政区注记等 |
| 55001 | 建筑物 | 1 | roofColor/wallColor 各 1 套 |

### 4.1 道路组（按 z14 宽度/颜色排序）

| mainKey | 判定 | 置信 | z 区间 | z14 线宽 | 填充/描边 | 实测(z14) | 名称样本(z14) |
|---|---|---|---|---|---|---|---|
| 20009 | 巷道/内部道路 | 中 | 13–30 |  | #F9F9FA | 1238 | 故宫东门外、万庆巷 |
| 20012 | 小区内部路 | 低 | 17–30 | 6 | #F8F8F7 #D7D7D7 | 155 |  |
| 20008 | 支路 | 中 | 12–30 | 2 | #FFFFFF #D7D7D7 | 105 | 东厂胡同、中老胡同 |
| 20007 | 次干道 | 中 | 10–30 | 3 | #FFFFFF #D7D7D7 | 74 | 北池子大街、东华门大街 |
| 20013 | 园区内部路 | 低 | 17–30 | 6 | #EDEDED #C7C7C7 | 36 |  |
| 20003 | 主干道 | 中 | 7–30 | 5 | #FFF0BB #F7D78C | 12 | 东长安街、西长安街 |
| 20018 | 在建道路 | 高 | 6–30 | 3 | #E3E3E3 #A8ACB3 | 8 | (在建)韶九胡同、甘雨胡同 |
| 20001 | 高速路 | 高 | 6–30 | 8 | #FFAC4D #F09C3C | 0 |  |
| 20002 | 国道 | 高 | 7–30 | 6 | #FED151 #F7BF5F | 0 |  |
| 20004 | 省道 | 中 | 9–30 | 5 | #FFF0BB #F7D78C | 0 |  |
| 20010 | 铁路 | 低 | 8–30 | 2 | #FFFFFF #BEC4CD | 0 |  |
| 20011 | 水系线 | 低 | 10–30 | 1 | #85A7E1 #85A7E1 | 0 |  |
| 20014 | 岸线/水边线 | 低 | 2–30 | 3 | #B2CEFE | 0 |  |
| 20015 | 轨道交通线 | 中 | 11–30 | 2 | #BEBEBE | 0 |  |
| 20016 | 步行街/特殊路 | 低 | 2–30 |  | #FFFFFF@0.34 | 0 |  |
| 20017 | 桥梁/隧道 | 低 | 13–30 | 5 | #FFFFFF | 0 |  |
| 20019 | 道路（未定级） | 低 | 14–30 |  |  | 0 |  |
| 20020 | 绿道 | 低 | 12–30 | 3 | #6BB377 #6BB377 | 0 |  |
| 20021 | 道路（未定级） | 低 | 2–30 |  |  | 0 |  |
| 20022 | 道路（未定级） | 低 | 2–30 |  |  | 0 |  |
| 20023 | 铁路（红描边） | 低 | 6–30 | 9 | #DADADA #E63719 | 0 |  |
| 20024 | 景区道路 | 低 | 2–30 | 2 | #66BD08@0.75 | 0 |  |
| 20025 | 道路（未定级） | 低 | 17–30 | 3 | #CEC2C2 | 0 |  |
| 20026 | 道路（未定级） | 低 | 16–30 | 2 | #FFFFFF #FFFFFF | 0 |  |
| 20027 | 道路（未定级） | 低 | 16–30 | 2 | #89E4D5 #62B3A6 | 0 |  |
| 20029 | 道路（未定级） | 低 | 15–20 | 1 | #EAA355 #EAA355 | 0 |  |
| 20030 | 铁路/灰色干线 | 低 | 6–30 | 8 | #CFCFCF #B4B4B4 | 0 |  |
| 20031 | 道路（未定级） | 低 | 11–30 | 4 | #FFFFFF #EAEBED | 0 |  |
| 20032 | 道路（未定级） | 低 | 12–30 | 4 | #FFFFFF #EAEBED | 0 |  |
| 20033 | 道路（未定级） | 低 | 2–3 |  | #D3D3D3 | 0 |  |
| 20037 | 道路（未定级） | 低 | 17–30 | 1 | #C3CFE6 #C3CFE6 | 0 |  |
| 20038 | 道路（未定级） | 低 | 2–7 |  | #000000@0.20 | 0 |  |
| 20040 | 道路（未定级） | 低 | 2–9 |  |  | 0 |  |
| 20042 | 道路（未定级） | 低 | 2–30 | 1 | #F7F1CD | 0 |  |

> 判定依据：`minZoom` 越早越高等级（20001 从 z6 起）、填充色（高速橙 `#FFAC4D`、国道黄 `#FED151`、主干浅黄 `#FFF0BB`、城市道路白 `#FFFFFF`）、以及实测名称（长安街→主干、胡同→支路、万庆巷→巷道）。

## 5. 面状地物（region）分类

区域样式给的是 `(mainKey, subKey, zoom) → fillColor`。同一 `subKey` 在不同 `mainKey`/不同 zoom 段颜色不同，必须三者联合查。

按色相粗分（饱和度阈值 0.10/0.25）：

| 色例 | 判定 | 依据 |
|---|---|---|
| `#B2CEFE` `#80DFFF` `#82DCFA` | 水面 | 蓝相、饱和度 ≥0.25 |
| `#B4EBAF` `#B1F09E` `#AAED95` `#CFF7AE` | 绿地 | 绿相 70°–170° |
| `#D2E8F5` `#E4EEF5` `#EEEEEE` `#EDEEF0` | 地块底色（非绿地） | 蓝灰/灰、饱和度 <0.25 |
| `#F4E0D7` `#DDD3F1` `#F8DADA` | 地块用地色 | 暖色/紫/粉，`30002` 组内按用途区分 |

**面类判定改为「补全键 → 官方填色 → 色相」三级**，天安门 z14（842 面）实测：

| 补全后键 | 官方填色 | 面类 | 要素数 | 栅格像素中位色 |
|---|---|---|---|---|
| `30001\|2` | `#B2CEFE` | water | 24 | `#ADD2FF`（蓝） |
| `30001\|3` | `#B4EBAF` | **green** | 346 | `#D1E8AC`（绿，1200/2280 样点） |
| `30002\|4` | `#EDEEF0` | parcel | 42 | `#EEECE7`（灰） |
| `30002\|7` | `#F4E0D7` | parcel | 17 | `#EFECE7`（暖灰） |
| `30002\|11` | `#DDD3F1` | parcel | 16 | `#E9E0ED`（紫灰） |
| `30002\|3` | `#D2E8F5` | parcel | 6 | `#E7F2F0`（浅青，校园/机关类） |

> **纠错记录**：旧版把 `mainKey` 缺失的组按 `30002` 回退，于是 `#D2E8F5` 被当成「建成区/铺装」并单列 `builtup` 桶（天安门 320 面）。复核发现该组真实 `mainKey` 是 `30001`（该键在任何瓦片里从不明写，见 §11），对应填色 `#B4EBAF` 是**绿地**；栅格像素也证实这 320 面多数压在公园/园内道路上（绿 1200 / 灰 958 样点）。故 `builtup` 已整体并入 `green`，`region_builtup` 输出不再生成。

`parcel` 仍是混合桶：官方按填色区分地块用途（`#EDEEF0` 居住、`#F4E0D7` 商业、`#DDD3F1` 工业…），`style_color` 字段可直接用作分组键。

## 6. POI：subKey 必须与 mainKey 联合解释

**这是最容易踩的坑**：`subKey` 不是全局图标 id，而是**组内索引**。同一个 `subKey` 在 `10001` 和 `12024` 下指向完全不同的东西，样式块里的 `iconIndex` 也不同：

| 键 | 样式 iconIndex | 实测名称样本 | 语义 | 置信 / 来源 |
|---|---|---|---|---|
| `10001\|2` | 9 | （306 个要素全无名称） | **红绿灯** | 高 · 用户确认 |
| `10001\|24` | 4 | 天安门西 / 石碑胡同 / 南长街 / 西华门 | **公交站点** | 高 · 用户确认 |
| `12024\|2` | 43 | 端门 / 金鱼廊 / 化石林 / 花海 / 东方明珠旅游码头 | 景点/景观 | 中 · 名称样本 |
| `12024\|24` | 43 | 人民大会堂宴会厅 / 前琉璃门 / 龙须沟原址 | 未定（样本混杂） | — |

> **纠错记录**：上一版按 `subKey` 建全局表，于是 `subKey=2` 被写成「门（icon 9）」——icon 取自 `10001\|2`（红绿灯），名称样本却取自 `12024\|2`（景点），两者根本不是一个组。现已改为 `(mainKey\|subKey)` 联合查表，字段落到 `poiKey`。

### 6.1 mainKey 语义

| mainKey | 语义 | 置信 | 证据 |
|---|---|---|---|
| 10001 | **公共交通** | 高 | 用户确认；样本见下 |
| 10002 | 水系名称 | 中 | 吴淞江(苏州河)/黄浦江/流花湖/西里湖 |
| 10007 | 地标/景点本体 | 中 | 天安门/东方明珠广播电视塔/天坛公园/国旗 |
| 10031 | 广场 | 低 | 天府广场（单例） |
| 12024 | 通用 POI（兜底组，subKey=图标/类目 id，1~1450） | 中 | 12 城抽样 38668 要素、939 个 subKey |

10001 组实测到的 4 个 subKey（北京/上海/西安/12 城合并）：

| 键 | 实测数 | 名称样本 | 语义 |
|---|---|---|---|
| `10001\|24` | 446 | 天安门西 / 石碑胡同 / 南长街 / 西华门 / 天安门东 / 正义路南口 | 公交站点 |
| `10001\|2` | 306 | （全部无名称） | 红绿灯 |
| `10001\|28` | 7 | 延安高架路入口(虹桥枢纽方向) / 南北高架路入口(卢浦大桥方向) | 高架/隧道入口 |
| `10001\|27` | 6 | 石门一路出口(延安高架路西南向) / 延安东路隧道出口 | 高架/隧道出口 |

### 6.2 12024 通用组：已标出 52 个高频类目

按 12 城 z14 抽样（38668 个要素、939 个 subKey），名称一致度高的已入表，其余保持「未定」。高频样例：

| 键 | 实测数 | 名称样本 | 类目 |
|---|---|---|---|
| `12024\|1249` | 4299 | 2号楼 / 25号楼 / 东栓胡同7号 / 前红井胡同5号 | 楼栋号/门牌 |
| `12024\|1237` | 3307 | 南门 / 东门 / 西门 / 出入口 | 门（建筑出入口） |
| `12024\|1421` | 1722 | 华纺房地产开发公司 / 北京长安俱乐部有限公司 | 公司/企业 |
| `12024\|1263` | 998 | 长安文苑 / 一十九号院 / 正义路10号院 | 院落/地址 |
| `12024\|1262` | 722 | 长安大厦 / 北京东交民巷饭店写字楼 | 写字楼/大厦 |
| `12024\|854` | 649 | 公共厕所 / 端门东卫生间 | 公共厕所 |
| `12024\|1210` | 624 | 北京市市政管委机关后勤服务中心 / 人民大会堂管理局 | 政府机构/办事处 |
| `12024\|1374` | 551 | 地下停车场 / 华纺房地产停车场 | 地下停车场 |
| `12024\|96` | 520 | 程府宴 / 隆和居美食城 / 萃华楼 | 餐厅 |
| `12024\|1373` | 515 | 停车场 / 东门停车场 / 地面停车场 | 停车场 |
| `12024\|79` | 490 | 御彡皓亖公寓 / 国金汇的民宿 | 公寓/民宿 |
| `12024\|358` | 471 | 咖啡厅 / 瑞幸咖啡 / Grid Coffee PRO | 咖啡厅 |

完整 58 条见 `amap_style_class_map.json` 的 `poiKey`（每条带 `conf` 与 `source`：`用户确认` / `名称样本`）。**没有把握的一律不写**，宁可留空。

### 6.3 实测覆盖率（北京天安门 z14，3196 个 POI）

| 项 | 数量 |
|---|---|
| 有 `poi_class` | 2192（68.6%） |
| 其中来源=名称样本 | 2128 |
| 其中来源=用户确认 | 64（`10001\|2` 27 + `10001\|24` 37） |
| 未标注（subKey 无样本或样本混杂） | 1004（31.4%） |

> 未标注不代表没有语义，只是样本不足以判定——`12024` 还有 887 个 subKey 没进表。要补哪一类，抓一块对应的瓦片看 `poi_groups.json` 式名称样本即可。

## 7. 与瓦片属性字段的对应

| 瓦片字段 | 含义 | 与样式的关系 |
|---|---|---|
| `mainKey` | 类别组 id | 直接查样式 `styles[mainKey]`；**可为空**（按层默认组） |
| `subKey` | 组内子类 | 道路分级 / POI 图标 / 面填色变体 |
| `resolution` | 坐标量化级 | 与样式无关，解码几何用（缺失时脚本回退 12 并打 `_resAssumed`） |
| `rank` | 同级排序 | 与样式无关 |
| `drawOrder` | 叠放次序 | 与 `region_top` 判定相关（>=80 顶层小面） |
| `uid` / `name*` | 要素 id / 名称 | 与样式无关；名称可用于校验分类 |
| `minZoom/maxZoom` | 要素可见区间 | 与样式的 zoom 段应一致（可用于交叉校验） |


## 8. 已落到解析器的改动（`render_cls` 单列分类 + 精简 GIS 属性表）

`amap_vector_fetch.mjs` 同时加载同目录 `amap_style_compiled.json` 与 `amap_style_class_map.json`（含 **82 条实测 `iconClass` 图标→分类映射**，缺失任一均优雅降级）。默认输出**精简、去重、排好序的 GIS 属性表（5–9 列）**，前两列永远固定为 **`render_cls`**（可直接唯一值分类渲染）与 **`style_code`**（`mainKey|subKey`）：

| 图层 | 默认输出列（按顺序，空值省略） | 关键说明 |
|---|---|---|
| POI (`poi`) | `render_cls`, `style_code`, `name`, `sub_cls`, `icon`, `color`, `font_size`, `rti`, `name_en` | 优先按 `iconClass[icon]` 归类，再回退 `poiKey` 与文字主色；彻底消除“通用 POI（兜底组）”脏桶 |
| 道路 (`road`) | `render_cls`, `style_code`, `name`, `sub_cls`, `shield`, `color`, `stroke`, `line_w`, `name_en` | 双变体自动合并 `type=2` 路名/盾牌到 `type=1` 几何 |
| 面 (`region`) | `render_cls`, `style_code`, `region_grp`, `name`, `color`, `draw_order` | 按官方填色与键名细分商业/综合体、科教/公共机构、医疗/卫生、文体/暖色、休闲/体育绿地、常规街区等地块 |
| 区域线 (`region_line`) | `render_cls`, `style_code`, `name`, `label_only`, `color`, `line_w`, `font_color` | `20014\|2` / `20040\|*` 等无宽度注记线标记 `label_only=true`，**严禁写入占位 `#000000`** |
| 建筑 (`building`) | `render_cls`, `style_code`, `height_m`, `name`, `bz`, `roof_color`, `wall_color` | 按 `subKey` 映射建筑渲染类别与官方屋顶/墙体色 |
| 交通 (`transit`) | `render_cls`, `style_code`, `name`, `geom_role`, `line_code`, `icon`, `color`, `line_w`, `rti` | `10005\|54`=地铁站，`10005\|41`=公交线路编号，`20015`=轨道交通线 |

如需逆向调试/wire 全字段（`mainKey`/`subKey`/`keySrc`/`mainKeyWire`/`resolution`/`tile`/`layer_tile`/`name_*`/`_topo_*` 等），追加 **`--raw-attrs`** 参数即可。`merge_stats.json` 同步输出逐层 `field_coverage`（各导出属性非空条数统计）。

## 9. 复现、官方图标雪碧图与 11 套预设主题（2027-01-01 补充）

- **17 张官方 `512×1024` 图标雪碧图**：`https://o4.amap.com/icon/2.0.2.45/v1/1_0_s/icons_{id}?key=<你的key>`，有效编号为 `1, 4, 7, 8, 9, 11, 23, 24, 26, 50, 51, 53, 64, 69, 71, 103, 106`（`icons_200` 为 404 XML，跳过）。
- **网格索引为 1-based**：`cell = iconIndex - 1`，`cols = spriteWidth // gridWidth`，`col = cell % cols`，`row = cell // cols`（例如 `icons_50` 第 0 格为空白透明格）。
- **无远端字体/SDF 请求**：演示页文字由客户端绘制；MapLibre 复现时可搭配公共 SDF `glyphs` 与 `localIdeographFontFamily`。
- **`20014|2` 与 `20040|*` 宽河/山脉注记线黑线陷阱**：在官方 `style_1_0_s_migrate.json` 中，`20014|1` 是实际窄河水系线（`lineWidth=1..6`, `#B2CEFE`），而 **`20014|2` 是宽河中心注记样条线**（`lineWidth=None`, `strokeWidth=None`, 仅用于沿线排布如“黄河”蓝字 `fontFillColor=#2E68C1`，其 `fillColor`/`strokeColor` 填了占位值 `#000000`）。`20040|1..6`（山脉注记线）同理。渲染与导出时**必须识别 `label_only`（无 `lineWidth`/`strokeWidth` 或 `20014|2`、`20040|*`），丢弃占位 `#000000` 并跳过无名注记线**，仅将有名称的要素作为文字注记路径。
- **官方 JS API v2 全部 11 套预设主题**：均来自 `https://custyle.amap.com/web/rendering/vdata/getMergedStyleData?key=...&format=pbf&t=1_0_s_migrate&v=2.0.2.45&p=v1&styleid=<slug>&publishtime=`（`normal`/`dark`/`light`/`whitesmoke`/`fresh`/`grey`/`graffiti`/`macaron`/`blue`/`darkblue`/`wine`），且**全部共享上述 17 张图标雪碧图**（无需每主题单独打包图标）。
- **开源 Rust 复现服务**：[`https://github.com/NEGIAO/AMap-MVT`](https://github.com/NEGIAO/AMap-MVT)（含 13 套主题、552 枚打包图标、Docker、QGIS `.qlr` / ArcGIS Pro `.lyrx` 与在线演示 `https://vpn.negiao.cn/amap-mvt/`）。

```bash
# 取可读样式（与 pbf 同源）
curl --compressed "https://o4.amap.com/style/2.0.2.45/v1/json/1_0_s_migrate?key=<你的key>" -o amap_style.json

# 抓一块瓦片，输出含完整分类、名称与官方样式属性
node amap_vector_fetch.mjs --center 116.397,39.909 --delta 0.004 --zoom 14 --layers all --clip --outdir ./out
```


## 10. 仍不确定的部分

1. ~~`mainKey` 缺省时的默认组~~ **已解**（见 §11）：`subKey` 缺省=1，`mainKey` 缺省=该层默认组（poi=12024 / region=30001 / building=55001）。仅 `road` 层少数组无法归组，已在属性里用 `keySrc` 标注。
2. **`lineType/lineStrokeType` 枚举**：只知用于虚线/描边样式，未逐值解出（需渲染比对）。
3. **POI 已标 58 条 (mainKey\|subKey) 中文类**（`poiKey`），`12024` 组还有 887 个 subKey 未定；官方无图例，只能靠名称样本聚类，样本混杂的一律留空。
4. **`30003` 组（125 条，alpha 0.45 多色）**：疑似 AOI/用地色板，未在 z12/z14 样本中出现，语义待定。
5. **样式只覆盖 `1_0_s_migrate` 这一片**：`1_1/0_0/2_0` 均 404，其它样式名（如夜间/卫星）未验证。

## 11. 瓦片 mainKey/subKey 的编码与补全（复核结论）

样式按 `(mainKey, subKey)` 应用，所以每个要素都该有这两个键；但直接解码会看到大量 `mainKey=null` 或 `subKey` 缺失。逐字节复核后确认：**不是解析丢失，而是编码端按 protobuf「省略默认值」的方式做了省略**。

### 11.1 wire 结构

```
Layer{type=1..4}.f1 = repeated SameStyle
SameStyle{ f1: mainKey(uint32)  f2: subKey(uint32)  f3: resolution(uint32)  f4: repeated Item }
```

解码器的 `SAME` 规格已经把 f1/f2/f3 正确解出（9 瓦 / 76 图层实例 / 17281 要素审计：0 个空值、0 个 tag 越界、0 个 keys 未引用）；缺失就是 wire 上真的没有这个字段，不是读错。

### 11.2 补全规则与证据

| 规则 | 适用层 | 证据 |
|---|---|---|
| `subKey` 缺失 → **1** | 全部 | 样式表 7811 条里**不存在 subKey=0**；`20011`/`20019`/`20026` 等组全表只有 subKey=1，而这些组在瓦片里恰以「只有 mainKey」出现；363 个组样本按此补全后 **100%** 命中样式表 |
| `mainKey` 缺失 → **12024** | poi | 12024 是通用图标组（1442 个 subKey），覆盖实测 390 个图标 id 中的 389 个（99.7%） |
| `mainKey` 缺失 → **30001** | region | 30001 在任何瓦片里**从不明写**（=默认值）；其 `#B4EBAF` 绿 / `#B2CEFE` 蓝与栅格像素实测（`#D1E8AC` / `#ADD2FF`）一致；若按 30002 回退则颜色对不上 |
| `mainKey` 缺失 → **55001** | building | 样式表建筑组只有 55001 一个（25 条，subKey 1~26） |
| 不补，保留 null | road（少数组） | 这些组栅格像素出现 `#484848`/`#5591CE`/`#F6E3A3` 等跨族颜色，其中 `#484848` 在 7811 条规则里**不存在** → 属样式表未覆盖的线类，无法唯一归组，保留空值并打 `keySrc` |

### 11.3 实测完整率（补全后）

| 城市/级别 | 要素数 | 缺 mainKey | 缺 subKey |
|---|---|---|---|
| 北京 z14 | 8032 | 0 | 0 |
| 广州 z14 | 44975 | 0 | 0 |
| 杭州 z14 | 4995 | 0 | 0 |
| 上海 z14 | 10629 | 17（全为 road，0.16%） | 0 |
| 成都 z14 | 12601 | 36（全为 road，0.29%） | 0 |
| 北京 z12 | 2508 | 75（全为 road，3.0%） | 0 |

补全结果写在要素属性里：`mainKey`/`subKey` 为**补全后**的值，`keySrc` 记录来源（`wire`=瓦片原值、`default`=缺省补全、`absent`=该键确实不存在），`mainKeyWire`/`subKeyWire` 保留 wire 原值便于审计。

### 11.4 相关代码位置

- `resolveKeys(layerName, mainKey, subKey)`：唯一的补全入口，`LAYER_DEFAULT_MK = { poi: 12024, region: 30001, building: 55001 }`；
- `regionClassOf(mainKey, subKey, drawOrder, isLine, styleCls)`：面类改由官方填色驱动，`builtup` 已并入 `green`；
- 自检 `--selftest` 31 项，含「region 缺 mk → 30001」「building 缺键 → 55001|1」「road 缺 sk → 1」「road 缺 mk 不臆造」「30001|3 绿 → green」等断言。
