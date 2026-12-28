# Google Earth 历史影像（TimeMachine）协议逆向与查询原理：dbRoot.v5、四叉树包 BFS 与日期解析全解

日常 WebGIS 中接触的 Google 卫星底图（`https://mt{n}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}`）只提供**当前最新一期**影像，走的是标准 Web 墨卡托 XYZ 切片。而 Google Earth 桌面端「时间轴」能回溯多年历史影像，依赖的是另一套完全独立的 **TimeMachine** 数据库与 Keyhole 四叉树协议：影像按 `(瓦片路径, 拍摄日期)` 二维索引存储，元数据不在瓦片 URL 里，而需要先拉取加密的根描述文件与逐层四叉树包，才能知道某个位置到底存在哪些历史日期。

本文基于开源项目 [GEHi](https://github.com/P-Coke/GEHi)（MIT，commit `9ed3d5d`）的 `gehi-core` 实现，系统梳理 Google Earth 历史影像的**寻址模型、解码链、分波遍历、日期语义与工程护栏**，并给出与 XYZ 体系的对照及可迁移的设计模式。全文聚焦 Google 一侧；Esri World Imagery Wayback 属于另一套基于 REST JSON 的实现，不在本文展开。

> 资料来源限定为公开源码的逆向整理：`proto/{dbroot,quadtree,crypto,wire}.rs`、`bfs.rs`、`tile.rs`、`engine/{query,resolve,dbroot,catalog}.rs`、`egress/allowlist.rs`。文中字段名、字段编号与常量均对应 GEHi 实现。

---

## 1. 总体架构：两条通道与一次查询的完整生命周期

Google Earth 历史影像系统由**元数据通道**与**影像通道**组成，全部基于 HTTPS，且服务端主机名被严格限定在白名单内：

| 通道 | 主机名 | 典型 URL | 作用 |
|------|--------|----------|------|
| 根元数据 | `khmdb.google.com` | `/dbRoot.v5?db=tm&hl=en&gl=us&output=proto` | 提供 XOR 密钥、`quadtree_version`、provider 版权表 |
| 四叉树包 | `khmdb.google.com` | `/flatfile?db=tm&qp-{path}-q.{epoch}` | 提供每个节点的可用历史日期列表及子包 epoch |
| 历史影像瓦片 | `khmdb.google.com` | `/flatfile?db=tm&f1-{path}-i.{epoch}-{packed_date:x}` | 按 `epoch + 日期` 取具体一期 JPEG |
| 默认层瓦片 | `kh.google.com` | `/flatfile?f1-{path}-i.{epoch}` | `provider == 0` 时的默认影像层回退通道 |

一次「查询某点/某范围有哪些历史日期」的完整链路如下：

```mermaid
flowchart TD
    A["dbRoot.v5<br/>XOR 密钥 + quadtree_version"] --> B["Moon / 解析根描述<br/>root_id = SHA256(raw)"]
    B --> C["波次 0：根包 qp-0-q.{epoch}"]
    C --> D["4 字符前缀分波 BFS<br/>cache_node_epoch 剪枝"]
    D --> E["解密 + zlib + proto2 group<br/>提取 IMAGERY_HISTORY 层"]
    E --> F["dated_tiles<br/>PackedDate + epoch + provider"]
    F --> G["祖先 fallback 与日期匹配<br/>组装影像 URL / 覆盖率统计"]
```

关键区别于 XYZ 服务：**日期不是请求参数，而是catalog（目录）里的索引键**。因此必须先做元数据遍历，再决定是否发起影像 JPEG 请求；这也是 GEHi 的 `plan` 命令能做到「零影像 HTTP 请求」 dry-run 的原因。

---

## 2. 坐标与瓦片寻址：Keyhole 四叉树

### 2.1 路径编码

Google Earth 历史影像使用的是 **EPSG:4326 Plate Carrée 四叉树**（`[-180, 180]²` 方形网格），而非 Web 墨卡托。瓦片路径是 `"0"` 开头、后接 `'0'..'3'` 四象限数字的字符串：

- `path.len() - 1` 即层级 `level`，最大 `MAX_LEVEL = 30`（`tile.rs:11`）；
- `row` 向北递增、`col` 向东递增；
- 单层物理范围 `step = 360° / 2^level`，`west = col·step - 180`，`south = row·step - 180`（低层级 `level <= 1` 时纬度跨度同样为 `[-180, 180]`）；
- 与标准 XYZ 的 QuadKey 相比，Keyhole 的 Y 轴方向相反（北向 vs 南向），且低层级不做墨卡托纬度裁切。

### 2.2 包内节点索引 `subindex`

四叉树包不是「一个瓦片一个包」，而是**每 4 层打包一次**：每 4 个字符构成一个子包层，子包前缀依次为 `path[..4]`、`path[..8]`、`path[..12]`……（`KeyholeTile::packet_prefixes()`，`tile.rs:430`）。

包内节点用 `subindex` 定位，采用**1 基四进制**（象限数字先 `+1` 再按 4 进制展开）：

```rust
// tile.rs:493 —— 根包内索引（路径长度 <= 4，即 "0" 后最多 3 位）
fn root_subindex_unchecked(s: &str) -> u32 {
    let mut sub = 0u32;
    for &b in &s.as_bytes()[1..] {
        sub = sub * 4 + ((b - b'0') as u32) + 1;
    }
    sub
}

// 子包内索引（长度 > 4）：首象限 * 85 + 1 + 余下后缀的根式索引
let first = (suffix.as_bytes()[0] - b'0') as u32;
let subindex = root_subindex_unchecked(suffix) + first * 85 + 1;
```

由此得到索引范围：

| 包类型 | 覆盖路径长度 | `subindex` 范围 | 说明 |
|--------|-------------|----------------|------|
| 根包 `"0"` | 1 ~ 4（`0` ~ `0xxx`） | `0 ..= 84` | 3 位 1 基四进制最大为 `4+16+64=84` |
| 子包 `qp-{4字符前缀}` | 5 ~ 8、9 ~ 12…… | `1 ..= 340` | `3×85 + 1 + 84 = 340` |
| 解析器硬上限 | — | `MAX_NODE_INDEX = 400` | 防御异常包体（`quadtree.rs:11`） |

例如 `"0123"` 的根包索引为 `((1+1)*4 + (2+1))*4 + (3+1) = 48`；`"01230"` 落在子包 `qp-0123-q.{epoch}` 中，其后缀 `"0"` 的索引为 `0*85 + 1 + 0 = 1`。

---

## 3. 根元数据 `dbRoot.v5`：解密链与版本锚点

### 3.1 请求与加密结构

```text
GET https://khmdb.google.com/dbRoot.v5?db=tm&hl=en&gl=us&output=proto
```

响应体为 `EncryptedDbRootProto`（proto2 编码），关键字段：

| 字段号 | 类型 | 含义 |
|--------|------|------|
| `#2` | bytes | `encryption_data`：原始 XOR 密钥 `key` |
| `#3` | bytes | `dbroot_data`：经 XOR 加密 + zlib 打包的根描述 |

`root_id` 定义为**原始响应字节的 SHA-256 小写十六进制**（`proto/dbroot.rs:33`），用于缓存标识与溯源；每次刷新通过 `If-Modified-Since` 条件请求，收到 `304` 则复用本地缓存（`engine/dbroot.rs:101-128`），内存缓存默认 TTL 为 6 小时（`cache/mod.rs:48`），并用互斥锁做 Single-Flight 防止并发重复拉取。

### 3.2 Keyhole XOR 密钥流推导

这是整个协议最核心、也最容易写错的一环（`proto/crypto.rs:24-60`）。令密钥长度为 `L`（必须为 8 的倍数且 `24 <= L <= 65536`），密钥流从偏移 `off = 16` 开始逐字节输出 `key[off]`，每输出 8 字节后：

1. `off += 1`（本轮最后一个字节消耗）；
2. 若 `off & 7 == 0`，则 `off += 16`（跳过接下来的 16 字节，形成「取 8 跳 16」的周期结构）；
3. 若 `off >= L`，则回绕 `off = (off + 8) % 24`；
4. 当 `off == 16` 时闭合周期，终止。

以 `L = 24` 为例，展开后的周期正好是 24 字节：`key[16..24] + key[0..16]`。由于 XOR 是自反运算，加密与解密逻辑完全一致。GEHi 将周期流预展开并切分为 `u64` 字数组，按 64 位字批量异或，尾部不足 8 字节再逐字节处理；源码同时保留了逐字节参考实现 `decrypt_reference_in_place` 用于交叉校验。

### 3.3 zlib 解包与 proto2 解析

XOR 解密后的缓冲区不是裸 zlib，而是带 8 字节自定义头：

```text
[0..4]  magic  = 0x7468dead (LE) 或 0xadde6874 (BE)
[4..8]  expanded_size : u32（上限 32 MiB）
[8..]   zlib stream，解压后长度必须精确等于 expanded_size
```

解压得到的 `DbRootProto` 解析三个部分（`proto/dbroot.rs:49-79`）：

| 字段路径 | 含义 |
|----------|------|
| `#13` → `DatabaseVersionProto.#1` | `quadtree_version`（必须 `> 0`），作为根包与所有子包 URL 的 epoch |
| `#3` → `Provider.#1/#2` | `provider_id -> copyright` 映射 |
| `#8` → `StringTableEntry.#1/#2` | 字符串表，`#2` 为直接 UTF-8 文本，否则按 `#1` 字符串 ID 回查 |

`quadtree_version` 是后续所有 `qp-*` 请求的**版本锚点**：过期 epoch 会导致 404 或 inconsistent 状态，因此 `dbRoot.v5` 必须优先于任何瓦片目录查询完成。

---

## 4. 四叉树包 `qp-*`：历史日期信息的载体

### 4.1 包 URL 与解码

```text
https://khmdb.google.com/flatfile?db=tm&qp-{path}-q.{epoch}
```

包体与 `dbRoot.v5` 共享同一套 XOR 密钥流 + 8 字节头 zlib 解包，然后是 **proto2 消息**（`proto/quadtree.rs:75-194`）。GEHi 自研了有界 proto2 读取器 `proto/wire.rs`：支持 wire type 0/1/2/3/4/5（含 **group 类型 3/4**），单包上限 32 MiB、组嵌套深度 16、字段总数 100,000，防止恶意或异常包体触发 OOM。

### 4.2 字段结构全表

| 层级 | 字段号 | 类型 | 含义 |
|------|--------|------|------|
| `QuadtreePacket` | `#1` | varint | `packet_epoch` |
| `QuadtreePacket` | `#2` | **group** | `SparseQuadtreeNode`（wire 3 开始 / wire 4 结束） |
| `SparseQuadtreeNode` | `#3` | varint | `index`（即 `subindex`，校验 `<= 400`） |
| `SparseQuadtreeNode` | `#4` | bytes | `Node` 载荷 |
| `Node` | `#2` | varint | `cache_node_epoch`：`0` 表示**无子包**，可直接剪枝 |
| `Node` | `#3` | repeated bytes | `Layer` 列表 |
| `Layer` | `#1` | varint | `layer_type`：`0 = IMAGERY`（默认层），`3 = IMAGERY_HISTORY`（历史层） |
| `Layer` | `#2` | varint | 该层的 `epoch` |
| `Layer` | `#4` | bytes | `DatesLayer`（仅历史层） |
| `DatesLayer` | `#1` | repeated bytes | `DatedTile` 条目 |
| `DatedTile` | `#1` | varint | `raw_date`（Keyhole packed date） |
| `DatedTile` | `#2` | varint | 该影像条目的 `epoch` |
| `DatedTile` | `#3` | varint | `provider_id`（指向 `dbRoot` 版权表） |
| `DatedTile` | `#4` | — | 若字段存在则判定为 `timed_tiles`，**跳过** |

### 4.3 解析规则与 `provider == 0` 回退

1. **两趟扫描**：第一趟定位 `layer_type == 0` 的 `default_imagery_epoch`；第二趟才从 `layer_type == 3` 提取日期条目。
2. **哨兵过滤**：`raw_date <= MIN_JPEG_DATE (545)`（即 `0001-01-01` 打包值）视为无效哨兵；同时用 `NaiveDate::from_ymd_opt` 校验日历合法性。
3. **去重与上限**：按 `PackedDate` 做 `BTreeMap` 去重，保留按日期升序的 `dated_tiles`；单节点超过 `MAX_DATES_PER_NODE = 10_000` 直接报预算错误。
4. **`provider == 0` 特殊语义**：这类条目没有独立的历史 provider，影像实际位于默认 `IMAGERY` 层，用 `default_imagery_epoch` 构造 `DatedTileRecord { is_default_layer: true }`，取图 URL 切到 `kh.google.com`。GEHi 注释指出此逻辑对齐 `LibGoogleEarth TileNode.cs:76-85`——若忽略该分支，会出现「日期查得到、影像下不下来」的问题。

### 4.4 `PackedDate`：把日期压进一个 u32

```text
packed_date = (year << 9) | (month << 5) | day
year        = packed_date >> 9
month       = (packed_date >> 5) & 0x0f
day         = packed_date & 0x1f
```

例如 `2024-12-07` → `2024*512 + 12*32 + 7 = 1036679 = 0xFD187`，该十六进制值会直接拼入影像 URL 的末尾段。打包整数天然可按数值排序，因此 `BTreeMap<PackedDate, _>` 即是按时间有序的日期索引；`<= 545` 同时成为最小合法性下界。

---

## 5. 4 级 BFS 分波遍历：一次扫描覆盖全层级

如果按「每个目标瓦片单独递归查包」实现，同一祖先包会被反复请求，且高 zoom 下请求量随瓦片数线性膨胀。GEHi 的 `bfs.rs:349-501` 采用**按 4 字符前缀分波、全局去重、剪枝 + Single-Flight** 的策略：

### 5.1 算法步骤

1. **波次 0**：固定拉取根包 `"0"`，epoch 取 `quadtree_version`。
2. **提取波次**：对全部目标瓦片（以及 `fallback_levels` 覆盖的祖先）调用 `packet_prefixes()`，按 4 / 8 / 12 字符深度归入 `waves[0], waves[1], ...`，每个波次用 `BTreeMap` 对前缀路径去重。
3. **前置剪枝**：对波次中每个前缀，检查父包是否存在、父包对应 `node` 是否存在、`node.cache_node_epoch != 0`。任一不满足即跳过，其下游分支无需再探测。
4. **有界并发**：用 `JoinSet` 控制单波最多 `MAX_WAVE_IN_FLIGHT = 256` 个在途任务，完成一个补一个；404 静默剪枝并写入负缓存，其它错误则 `abort_all()` 终止整轮。
5. **结果复用**：所有 zoom、所有目标瓦片共享同一棵 `BfsPacketTree`，实现「零重复 HTTP 包请求」。

### 5.2 祖先 fallback 解析

某层级没有符合日期要求的历史影像时，可沿父瓦片向上回退（`bfs.rs:263-293`）：

```rust
resolve_tile_with_fallback(&packets, tile, fallback_levels, |node| {
    node.dated_tiles.iter().any(|r| date_in_range(r.packed_date, from, to))
})
```

约束：`fallback_levels <= 8`，且回退终止于 `level >= 2`；上层瓦片会被重采样裁剪到目标瓦片范围，并在结果中标记 `is_fallback` / `fallback_zoom_tiles`，以便使用者识别分辨率退化。

### 5.3 三层缓存与 Single-Flight

| 层级 | 实现 | 内容 | 默认策略 |
|------|------|------|----------|
| L1 | `moka::future::Cache`（字节加权 + 异步 Single-Flight） | 原始包字节、解析后包 LRU（16,384 项）、10 分钟 404 负缓存、解码 RGB 瓦片 | 开启 |
| L2 | `meta.sqlite`（WAL） | `dbRoot.v5`、`qp-*` 包、wayback 配置与负缓存 | `MetaOnly` 默认开启 |
| L3 | `tiles.sqlite`（WAL） | 影像 JPEG | **默认关闭**，仅 `--cache full` 启用 |

`PacketFetcher::fetch_packet_opt` 先查解析包 LRU，再查负缓存，最后经 `CacheManager::get_or_load_packet` 进入 Single-Flight 加载器；加载时执行「HTTP → XOR 解密 → zlib 解包 → proto2 结构校验 → 落缓存」，**校验通过才持久化**，避免坏包污染缓存。统计指标 `qp_requests_http / qp_cache_hits / qp_packets_unique` 会随查询结果一并返回，便于量化缓存收益。

---

## 6. 影像 URL 组装与日期匹配策略

### 6.1 两条 URL 模板

`DatedTileRecord::asset_url(path)`（`proto/quadtree.rs:36-46`）：

```text
# 常规历史影像：provider != 0 且 !is_default_layer
https://khmdb.google.com/flatfile?db=tm&f1-{path}-i.{epoch}-{packed_date:x}

# 默认层回退：provider == 0 或 is_default_layer
https://kh.google.com/flatfile?f1-{path}-i.{epoch}
```

注意 `epoch` 取自 `DatedTile.#2`（条目级），而非 `dbRoot` 的 `quadtree_version`；只有 `qp-*` 包 URL 用根版本。

### 6.2 日期匹配策略与候选链

`select_date_candidates`（`engine/resolve.rs:956-1036`）提供四种策略，配合 `max_date_diff_days` 日历天容差：

| 策略 | 语义 | 排序规则 |
|------|------|----------|
| `Exact` | 仅精确日期 | 只保留 `packed_date == target` |
| `OnOrBefore`（默认） | 不晚于目标日期的最新一期 | `packed_date` 降序 |
| `OnOrAfter` | 不早于目标日期的最早一期 | `packed_date` 升序 |
| `Closest` | 日历天距离最近 | `(|Δ天|, is_after, packed_date 降序)`；平局偏向不晚于目标日期 |

返回的不是单一 URL 而是**候选链**：逐条取 JPEG 并校验图像有效性，直到成功或耗尽，用以应对目录存在但实际瓦片缺失/损坏的情况。日期筛选结果通过 `actual_dates`、`exact_date_ratio`、`missing_tiles`、`fallback_zoom_tiles` 与 `.provenance.json` 显式暴露，避免「期望 2020 年、实际拼出 2018 与 2022 混合影像」却无感知。

### 6.3 预算护栏

历史影像查询/下载默认受以下硬约束（`engine/config.rs`）：

- `default_max_tiles = 5000`：超限报 `GEHI_BUDGET_EXCEEDED`，并回传 `recommended_zoom`；
- `max_raster_bytes = 512 MiB`：防止拼接大范围高 zoom 影像时内存溢出；
- `fallback_levels <= 8`、`MAX_LEVEL = 30`；
- `unpack_zlib` 上限 32 MiB、proto2 单包 32 MiB、字段数 100,000、组深度 16。

---

## 7. 网络出口与合规工程实现

- **多代理 AIMD 出口池**（`egress/`）：支持直连与多代理槽位，每槽独立 HTTP/2 连接池，基于 AIMD 动态调整并发窗口，并按 `max_rps` 限流；凭据在日志与错误信息中自动脱敏。
- **严格 URL 白名单**（`egress/allowlist.rs`）：仅允许 HTTPS 443、无 userinfo/fragment/百分号编码，Google 侧限定 `khmdb.google.com` 与 `kh.google.com` 的四类规范路径与查询串。这一设计既防止 SSRF，也保证代理缓存命中率。
- **确定性诊断**：`doctor` 检查 `dbRoot.v5` 连通性、缓存健康、出口指标与 `gdalwarp` 可用性；错误码覆盖 `0/2/3/4/5/6/7/130`（成功 / 参数错误 / 无数据 / 预算超限 / 网络或限流 / 协议异常 / IO 冲突 / 取消），便于脚本化编排。
- **版权溯源**：`dbRoot.v5` 解析出的 `provider -> copyright` 表随下载报告输出，满足科研引用时的影像来源标注需求。

---

## 8. 可迁移的设计模式与边界

Google TimeMachine 的**二进制协议细节属于私有接口**，硬编码复刻需长期跟进上游变更；但其背后的查询架构与工程范式与语言无关，可直接借鉴到其他历史影像或时空瓦片系统：

| 模式 | 来源机制 | 迁移价值 |
|------|----------|----------|
| 元数据与影像分离 | catalog 先于 tile 请求 | 支持零影像请求的 `plan` 预演与覆盖率评估 |
| 版本锚点 + 分波 BFS | `quadtree_version` + 4 字符波次 + `cache_node_epoch` 剪枝 | 把「逐瓦片递归」变成「全局一次遍历」，请求数不再随瓦片数线性增长 |
| 三层缓存 + 负缓存 | L1 Single-Flight / L2 meta WAL / L3 可选影像 | 404 剪枝与并发去重显著降低上游压力 |
| 祖先 fallback + 日期诚实 | `fallback_levels` / `exact_date_ratio` / `actual_dates` | 明确区分「查到的日期」与「实际落盘的日期」，避免科研数据失真 |
| 候选链重试 | 日期候选列表逐个校验 JPEG | 缓解目录与实体瓦片不一致 |
| 预算护栏 + 出口控制 | `max_tiles` / `max_raster_bytes` / AIMD / 白名单 | 生产化部署的必要条件 |

---

## 9. 源码索引与复现命令

| 文件（相对 `gehi-core/src/`） | 职责 |
|------------------------------|------|
| `proto/dbroot.rs` | `dbRoot.v5` URL、加密结构解析、provider 表 |
| `proto/crypto.rs` | XOR 密钥流展开、`unpack_zlib` 8 字节头校验 |
| `proto/wire.rs` | 有界 proto2 读取器（含 group 3/4） |
| `proto/quadtree.rs` | `qp-*` URL、`DatedTileRecord`、两层 layer 解析、影像 URL |
| `tile.rs` | `PackedDate`、`KeyholeTile`、`subindex`、`packet_prefixes` |
| `bfs.rs` | `PacketFetcher`、分波 BFS、祖先 fallback、指标 |
| `engine/dbroot.rs` | Single-Flight 刷新、304 条件请求、缓存 |
| `engine/query.rs` | `query_point` / `query_availability` / `doctor` |
| `engine/resolve.rs` | 日期匹配策略、候选链、fallback 与护栏 |
| `egress/allowlist.rs` | Google / Esri 主机与路径白名单 |

若需实际验证协议行为，可使用 GEHi CLI（仅作小范围格式研究与合规遥感分析）：

```bash
gehi doctor                                                      # 检查 dbRoot.v5 与出口连通性
gehi dates --point 116.3920,39.9075 --source google --min-zoom 14 --max-zoom 18
gehi dates --bbox 116.385,39.900,116.400,39.915 -z 17 --source google
gehi plan  --bbox 116.385,39.900,116.400,39.915 -z 18 --date 2024-12-07  # 零影像 HTTP 预演
```

---

*只用于小范围格式研究与学术记录；Google Earth 影像版权归 Google 及原始影像供应商所有，请遵守相应服务条款与数据合规要求。*
