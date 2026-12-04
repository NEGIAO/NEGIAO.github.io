# 河大图书馆座位预约 —— 官方接口逆向与自动预约实现

> **日期**：2026-09-02  
> **修订**：2026-12-02（新增 §十六「官方业务码与黑名单状态」：补齐 `code=611` 原始响应、受影响的写接口、本系统 `status=blacklisted` 的前后端贯通处理与排障命令；同步 §6.11 与 §15.7）  
> **历史修订**：2026-11-26（新增 §〇「系统三大目标总览」与 §十五「保底与主动取消机制」：两轮保底按轮次占位、第二轮由前端配置决定「重约续命 / 主动取消规避违约」；标注官方每日 2 次取消额度约束与三次违约进黑名单的防护链路）；2026-09-04（线上实测补齐：`subscribe` 我的预约、`signin` 签到、`leave` 暂离、`cancel` 取消四个接口的真实请求形状与返回码；定时抢座改为多任务串行 + 开抢前预热；`run_at` 语义改为开抢时刻）  
> **来源**：服务器 Azure-NEGIAO 源码分析 + 抓包逆向 + 线上真实预约/签到/暂离全链路实测  
> **关键词**：Python、AES 加密、CAS 认证、定时任务、座位预约、签到、保底、规避违约、Mermaid

---

## 〇、系统三大目标总览（2026-11-26 确立）

本自动化系统存在的意义可归结为**三个递进目标**，所有代码与定时任务都围绕它们展开：

| # | 目标 | 实现机制 | 关键代码 / 配置 |
|---|---|---|---|
| ① | **自动预约次日座位** | cron 提前 1 分钟唤醒 → 登录预热 → 开抢时刻高频提交 → 首选失败按区域链兜底 | `henu_main.reserve()` + `reservation_tasks` + `day_offset=1` |
| ② | **自动兜底，避免违约** | 巡检窗口内每 10 分钟读官方签到截止，现算动作时刻（截止 − lead），到点取消重约续命 | `henu_main.guard_rebook()` + `guard_window_*` + `.done`/`.round2.done` 占位 |
| ③ | **次数用尽后主动取消，彻底杜绝黑名单** | 第二轮改为「只取消不重约」（截止前 30 秒），当日不再有未签到预约 | `guard_round2_action=cancel` + `guard_cancel_lead_seconds` |

### 0.1  overall 架构（目标 → 触发 → 执行 → 数据）

```mermaid
flowchart TB
    subgraph GOALS["🎯 三大目标"]
        G1["① 自动预约次日"]
        G2["② 自动兜底避违约"]
        G3["③ 额度尽→主动取消<br/>杜绝 3 次违约黑名单"]
    end

    subgraph TRIGGER["⏰ 触发层：/etc/cron.d/henu-seat"]
        C1["开抢时刻 T-1min<br/>henu_runner.sh &lt;用户&gt; &lt;任务ID&gt;"]
        C2["每日签到<br/>henu_runner.sh &lt;用户&gt; signin"]
        C3["保底巡检窗口 07:00–10:00<br/>每 10min 一行 guard"]
    end

    subgraph EXEC["⚙️ 执行层：henu_main.py（subprocess 每次新起）"]
        E1["reserve()<br/>登录→预热→抢座→区域兜底链"]
        E2["signin_today()<br/>只签当日未签，门禁未到=waitgate"]
        E3["guard_rebook()<br/>读截止→现算动作时刻→到点动手"]
    end

    subgraph ACTION["动作层（共享取消接口，每日 2 次额度）"]
        A1["cancel_booking()<br/>取消 + 重约 = 1 次额度"]
        A2["主动取消<br/>只取消不重约 = 1 次额度"]
    end

    subgraph DATA["💾 数据层：/srv/negiao/src/database/data/"]
        D1[("henu.db<br/>accounts / tasks / history / logs / settings")]
        D2["state/guard_*.done<br/>按轮次占位去重"]
    end

    G1 --> C1 --> E1 --> A1
    G2 --> C3 --> E3 --> A1
    G3 --> C3 --> E3 --> A2
    C2 --> E2
    E1 --> D1
    E2 --> D1
    E3 --> D2
    E3 --> D1
    A1 --> D1
    A2 --> D1
```

### 0.2  一条座位的完整生命周期（时序）

以「约次日座位，次日 08:00 开场、08:45 签到截止」为例：

```mermaid
sequenceDiagram
    autonumber
    participant Cron as cron
    participant Main as henu_main.py
    participant Official as 官方 zwyy
    participant DB as henu.db
    participant User as 用户

    Note over Cron,User: 目标① 自动预约（前一天 06:29）
    Cron->>Main: runner 任务(day_offset=1)
    Main->>Official: 06:30 高频 confirm 抢座
    Official-->>Main: code=0 预约成功
    Main->>DB: 写 reservation_history(success)
    Note over Official: 生成座位 A，签到截止 08:45

    Note over Cron,User: 目标② 自动兜底第一轮（当日 08:40）
    Cron->>Main: guard 巡检（每 10min）
    Main->>Official: subscribe 读截止=08:45
    Main->>Main: 现算动作时刻=08:45−5min=08:40，精等
    Main->>Official: cancel(A) + confirm(同座)
    Official-->>Main: 新座位 A′，截止推到 09:25
    Main->>DB: 占位 guard_用户_日期.done + history

    Note over Cron,User: 目标③ 第二轮（当日 09:24:30）
    Cron->>Main: guard 巡检
    Main->>Official: subscribe 读截止=09:25
    alt guard_round2_action = cancel（推荐杜绝黑名单）
        Main->>Main: 动作时刻=09:25−30s=09:24:30
        Main->>Official: 只 cancel(A′)，不重约
        Official-->>Main: 取消成功，当日无预约
        Main->>DB: 占位 .round2.done + history(主动取消规避违约)
        Note over User: 睡过头也不会违约 → 不进黑名单
    else guard_round2_action = rebook（续命）
        Main->>Official: cancel(A′) + confirm(同座 A″)
        Official-->>Main: 新座位 A″，截止推到 10:10
        Note over User: 若仍未签到，10:10 违约（额度已尽，无法再救）
    end
```

> **关键**：官方「每日最多 2 次取消」是硬约束，手动与自动化共享额度。两次兜底（各 1 次取消）会吃光额度，导致目标③无额度可用。因此**第二轮必须二选一**：要么再续命一次（承担违约风险），要么主动放弃（彻底杜绝黑名单）。详见 [§十五](#十五保底与主动取消机制)。

---

## 一、系统概述

河南大学图书馆座位预约系统采用 **CAS 统一认证 + Token 业务鉴权** 架构：

```mermaid
flowchart LR
    U["用户"] --> CAS["CAS 统一认证<br/>ids.henu.edu.cn"]
    CAS --> BIZ["业务系统<br/>zwyy.henu.edu.cn"]
    BIZ --> R["座位预约"]
```

| 项目 | 地址 |
|---|---|
| 官方系统 | `https://zwyy.henu.edu.cn` |
| CAS 认证 | `https://ids.henu.edu.cn` |
| 开放时间 | 每日 `06:30:00` |
| 加密方式 | AES-128-CBC，每日 Key 变化 |

---

## 二、官方接口清单（13 个已验证 + 1 个仅逆向）

> 状态标记说明：✅ = 线上真实调用验证过（含成功与各类拒绝）；🔍 = 仅从官方 H5 JS 包逆向出地址与参数形状，未真实触发（多为写动作，不敢乱点）。

### 认证相关（4 个，✅）

| # | 方法 | 地址 | 说明 |
|---|---|---|---|
| 1 | GET | `ids.henu.edu.cn/authserver/login` | 获取登录页 |
| 2 | POST | `ids.henu.edu.cn/authserver/checkNeedCaptcha.htl` | 检查验证码 |
| 3 | POST | `ids.henu.edu.cn/authserver/login` | 提交登录表单 |
| 4 | POST | `zwyy.henu.edu.cn/v4/login/user` | CAS 换 Token |

### 查询相关（4 个，✅）

| # | 方法 | 地址 | 说明 |
|---|---|---|---|
| 5 | POST | `zwyy.henu.edu.cn/v4/space/pcTopFor` | 校区+楼层 |
| 6 | POST | `zwyy.henu.edu.cn/v4/space/pick` | 区域列表 |
| 7 | POST | `zwyy.henu.edu.cn/v4/Space/map` | 时段配置 |
| 8 | POST | `zwyy.henu.edu.cn/v4/Space/seat` | 座位状态 |

### 预约提交（1 个，✅）

| # | 方法 | 地址 | 说明 |
|---|---|---|---|
| 9 | POST | `zwyy.henu.edu.cn/v4/space/confirm` | AES 加密提交 |

### 我的预约与签到（4 个，✅；#13 仅逆向）

| # | 方法 | 地址 | 请求体 | 说明 |
|---|---|---|---|---|
| 10 | POST | `zwyy.henu.edu.cn/v4/index/subscribe` | `{}`（无需参数） | 我的预约列表：含记录 id、座位号、起止时间、状态、可取消标记 |
| 11 | POST | `zwyy.henu.edu.cn/v4/space/signin` | `{"aesjson": …}` 内层 `{"id": "预约记录id"}` | 签到（需 AES 信封，见 §十三） |
| 12 | POST | `zwyy.henu.edu.cn/v4/space/leave` | `{"aesjson": …}` 内层 `{"id": "预约记录id"}` | 暂离 90 分钟（见 §十三） |
| 13 | POST | `zwyy.henu.edu.cn/v4/space/cancel` | `{"id": "预约记录id"}`（明文，无需加密） | 🔍 取消预约（见 §十四；成功码为 0 **或 287**，从 JS 取消按钮逻辑确认，未真实触发） |


---

## 三、认证流程详解

### 3.1 登录页参数

GET 登录页后从 HTML 解析：

```html
<input name="execution" value="e1s1" />
<input name="lt" value="LT-xxx" />
<input id="pwdEncryptSalt" value="随机盐值" />
```

### 3.2 密码加密

```python
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad
import base64
import random

def encrypt_password(password, salt):
    CHARS = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678"
    key = salt.encode()
    iv = ''.join(random.choice(CHARS) for _ in range(16)).encode()
    prefix = ''.join(random.choice(CHARS) for _ in range(64))
    cipher = AES.new(key, AES.MODE_CBC, iv)
    return base64.b64encode(cipher.encrypt(pad((prefix + password).encode(), 16))).decode()
```

### 3.3 换 Token

```http
POST /v4/login/user
Content-Type: application/json

{"cas": "最终落地URL中的 hex 令牌（32位）"}
```

响应：

```json
{"data": {"member": {"token": "eyJ..."}}}
```

---

## 四、AES 加密（预约提交）

| 参数 | 值 |
|---|---|
| Key | `YYYYMMDD` + 反转(`YYYYMMDD`)，16 字节 |
| IV | `ZZWBKJ_ZHIHUAWEI`（固定） |

```python
import json
import base64
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad

def encrypt_reservation(data, date_str):
    compact = date_str.replace("-", "")
    key = (compact + compact[::-1]).encode()  # b"2026090330906202"
    iv = b"ZZWBKJ_ZHIHUAWEI"
    plaintext = json.dumps(data, separators=(',', ':')).encode()
    cipher = AES.new(key, AES.MODE_CBC, iv)
    return base64.b64encode(cipher.encrypt(pad(plaintext, 16))).decode()
```


---

## 五、查询接口详情

### 5.1 校区列表

```http
POST /v4/space/pcTopFor
Authorization: bearer <token>

{"day": "2026-09-03"}
```

```json
{"data": {"list": [{"id": 1, "name": "金明校区",
  "children": [{"id": 5, "name": "一楼"}, {"id": 6, "name": "二楼"}]}]}}
```

### 5.2 区域列表

```http
POST /v4/space/pick
Authorization: bearer <token>

{"premisesIds": [1], "storeyIds": [6], "date": "2026-09-03", "categoryIds": [], "boutiqueIds": []}
```

```json
{"data": {"area": [{"id": 123, "name": "二楼大厅走廊", "free_num": 8}]}}
```

### 5.3 时段配置

```http
POST /v4/Space/map
Authorization: bearer <token>

{"id": 123}
```

```json
{"data": {"date": {"reserveType": "1",
  "list": [{"day": "2026-09-03",
    "times": [{"id": "seg001", "start": "06:30", "end": "22:00"}]}]}}}
```

**reserveType**：`1`=时段, `2`=结束时间, `3`=起止时间

### 5.4 座位状态

```http
POST /v4/Space/seat
Authorization: bearer <token>

{"id": 123, "day": "2026-09-03", "start_time": "06:30", "end_time": "22:00", "label_id": "", "begdate": "", "enddate": ""}
```

```json
{"data": {"list": [
  {"id": 4567, "no": 42, "status_name": "空闲"},
  {"id": 4568, "no": 43, "status_name": "已占用"}
]}}
```

### 5.5 提交预约

```http
POST /v4/space/confirm
Authorization: bearer <token>

{"aesjson": "Base64加密后的字符串"}
```

aesjson 明文：

```json
{"seat_id": "4567", "segment": "seg001", "day": "2026-09-03", "start_time": "", "end_time": ""}
```

**响应判定**：

| 条件 | 含义 |
|---|---|
| code=0 | 成功 |
| msg含"已存在/重复/已预约" | 已预约过 |
| msg含"未开始/未到/频繁" | 继续重试 |
| 其他 | 失败，换下一个座位 |


---

## 六、手把手实战调试教程（新手向）

> 本章是「跟着敲就能跑通」的实操篇：从输入账号密码，到拿到鉴权 Token，最后成功预约一个座位。
> 所有域名、接口、字段均已与服务器源码（`src/backend/seat/henu_login.py` / `henu_client.py` / `henu_main.py`）逐一核对，可直接照抄调试。
> ⚠️ 第 5~8 步的查询接口是**只读**的，随便调、随便试；**第 9 步 `confirm` 是真实预约**，发出后会真的占用你的预约名额，确认清楚再发。

### 6.0 准备工作

| 工具 | 用途 | 获取方式 |
|---|---|---|
| Python 3.8+ | 跑完整示例脚本 | [python.org](https://www.python.org) |
| pycryptodome / requests / beautifulsoup4 | AES 加密、发请求、解析登录页 | `pip install pycryptodome requests beautifulsoup4` |
| Apifox / Postman（可选） | 单独调试查询类接口 | 官网下载 |
| curl（可选） | 命令行快速验证 | Windows 10+ / macOS / Linux 自带 |

先记住两个域名，各管一件事：

| 域名 | 角色 |
|---|---|
| `https://ids.henu.edu.cn` | **CAS 统一认证**（管账号密码，登录全在这） |
| `https://zwyy.henu.edu.cn` | **预约业务系统**（查座位、提交预约，接口全在这） |

### 6.1 第 1 步：请求登录页，拿到三样东西

```http
GET https://ids.henu.edu.cn/authserver/login?service=https://zwyy.henu.edu.cn/v4/login/cas
```

> `service` 参数告诉 CAS「登录成功后把我送回预约系统」。**必须带上**（就是 `zwyy.henu.edu.cn/v4/login/cas` 的 URL 编码），否则最后拿不到 cas ticket。

curl 示例（`-c` 把 Cookie 存成文件，之后每一步都用 `-b cookies.txt -c cookies.txt` 复用同一会话）：

```bash
curl -s -c cookies.txt \
  "https://ids.henu.edu.cn/authserver/login?service=https://zwyy.henu.edu.cn/v4/login/cas" \
  -o login.html

# 从 HTML 里提取三个关键字段
grep -o 'id="pwdEncryptSalt" value="[^"]*"' login.html   # ① 密码加密盐
grep -o 'name="execution" value="[^"]*"' login.html      # ② CAS 流程号
grep -o 'name="lt" value="[^"]*"' login.html             # ③ 一次性票据
```

预期输出类似：

```
id="pwdEncryptSalt" value="Xy3kV2pQ9rAbCdEf"
name="execution" value="e1s1"
name="lt" value="LT-1234567-xxxxxxxxxx-cas"
```

把三个值抄下来备用。⚠️ **`lt` 输入框当前登录页已不再渲染**（实测 2026-09-02），取不到就传空字符串即可，不影响登录。若 salt 取不到 → 登录页结构变化或被风控，先用浏览器打开 `https://ids.henu.edu.cn` 看一眼是否正常。

### 6.2 第 2 步：检查是否需要验证码

```http
POST https://ids.henu.edu.cn/authserver/checkNeedCaptcha.htl
Content-Type: application/x-www-form-urlencoded

username=你的学号
```

curl 示例：

```bash
curl -s -b cookies.txt -c cookies.txt \
  -d "username=你的学号" \
  "https://ids.henu.edu.cn/authserver/checkNeedCaptcha.htl"
```

预期返回 `{"isNeed":false}`。若返回 `true`，请先去浏览器网页端手动登录一次再试（服务器源码遇到这种情况会直接中止，避免无人值守盲试触发风控）。

### 6.3 第 3 步：加密密码并提交登录，拿 cas ticket

密码**不是明文传输**：AES-128-CBC（混合加密算法），Key = 第 1 步的 salt，IV = 16 位随机串，明文 = 64 位随机串 + 真实密码（加密原理见 §3.2）。用 Python 算出 `password` 字段：

```python
import base64, random
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad

#专门剔除容易混淆字符：I、l、O、0、V，只取剩下大小写字母 + 数字。
AES_CHARS = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678"

def encrypt_password(password, salt):
    key = salt.encode()                                                    # salt 就是 key，utf-8
    iv = "".join(random.choice(AES_CHARS) for _ in range(16)).encode()     # 随机 IV
    plain = ("".join(random.choice(AES_CHARS) for _ in range(64)) + password).encode()
    return base64.b64encode(
        AES.new(key, AES.MODE_CBC, iv).encrypt(pad(plain, 16))).decode()
```

然后以 **form 表单**（不是 JSON！）提交登录，字段一个都不能少：

```bash
curl -s -b cookies.txt -c cookies.txt -i \
  -d "username=你的学号" \
  --data-urlencode "password=用上面函数加密后的结果" \
  -d "captcha=" \
  --data-urlencode "execution=e1s1" \
  -d "_eventId=submit" \
  --data-urlencode "lt=LT-xxxxxxxxxx-cas" \
  -d "dllt=generalLogin" \
  -d "cllt=userNameLogin" \
  "https://ids.henu.edu.cn/authserver/login?service=https%3A%2F%2Fzwyy.henu.edu.cn%2Fv4%2Flogin%2Fcas"
```

登录成功时是**两跳重定向**，`cas` 十六进制令牌只在第二跳之后才出现，这是最容易踩的坑：

```text
第 1 跳（POST 登录响应 302 的 Location，参数名是 ticket，值以 ST- 开头）：
https://zwyy.henu.edu.cn/v4/login/cas?ticket=ST-601455-xxxxxxxxxxxx

第 2 跳（业务系统验证 ST ticket 后，最终落地 URL 里才有 cas=hex）：
https://zwyy.henu.edu.cn/h5/index.html#/cas/?cas=4e9fc602ce9b300d13fbda7e1c6745fe
```

所以正确做法是：`allow_redirects=False` 拿到第一跳的 `ST-xxx`，再主动 `GET /v4/login/cas?ticket=ST-xxx` 并让它跟随全部重定向，最后用正则 `[?&]cas=([0-9a-fA-F]+)` 从**最终落地 URL** 提取 hex 令牌。**若第一跳连 `ticket=ST-` 都没有 → 学号或密码错误**，此时响应是 200 错误页，页面里 `id="msg"` 节点有具体错误文本可以看。

### 6.4 第 4 步：cas 换 Token（鉴权凭证）

到这里才第一次访问预约系统的域名：

```http
POST https://zwyy.henu.edu.cn/v4/login/user
Content-Type: application/json

{"cas": "第 3 步提取的 ticket"}
```

curl 示例：

```bash
curl -s -X POST "https://zwyy.henu.edu.cn/v4/login/user" \
  -H "Content-Type: application/json" \
  -d '{"cas": "a1b2c3d4e5f6..."}'
```

成功响应（Token 在 `data.member.token` 里）：

```json
{"code": 0, "msg": "成功", "data": {"member": {"id": "你的学号", "token": "eyJhbGciOi..."}}}
```

**注意**：`data.member` 里同时回了用户画像，合理利用它（线上实测字段，示例值已脱敏）：

```json
{"id": "2xxxxxxxx", "name": "张三", "deptName": "某某学院",
 "roleName": "本科生", "flagName": "正常", "status": 1}
```

`flagName` 非"正常"（如违纪冻结）时抢座/签到都会失败，适合做账号健康检查。一卡通号/邮箱/手机等敏感字段也在同一对象里——**只取展示必需的 6 个，不要持久化敏感字段**。

**把 Token 存好，后续所有业务接口都靠它鉴权。** 请求头写法是 `authorization: bearer<token>`——⚠️ **`bearer` 和 Token 之间没有空格**（源码就是 `"bearer" + token` 直接拼接，这是该系统的约定，与标准 `Bearer xxx` 不同，写错直接 401/403）。

### 6.5 第 5 步：查校区与楼层

后面统一把 Token 放进变量，复制即可跑：

```bash
TOKEN="eyJhbGciOi..."    # ← 换成第 4 步拿到的

curl -s -X POST "https://zwyy.henu.edu.cn/v4/space/pcTopFor" \
  -H "Content-Type: application/json" \
  -H "authorization: bearer$TOKEN" \
  -d '{"day": "2026-09-03"}'
```

> `day` 一般填**明天**的日期（预约系统约的是明天的座位）。想约今天有票余量的场景另说。

响应里 `data.list` 是校区数组，每个校区的 `children` 是楼层——记下你想去的校区 `id`（如金明校区）和楼层 `id`（如二楼）。真实响应节选：

```json
{"code": 0, "msg": "查询成功", "data": {"floors": [
  {"id": "2", "name": "金明二楼"}, {"id": "3", "name": "金明三楼"},
  {"id": "4", "name": "金明四楼"}, {"id": "5", "name": "金明五楼"}]}}
```

### 6.6 第 6 步：查区域（阅览室）列表

```bash
curl -s -X POST "https://zwyy.henu.edu.cn/v4/space/pick" \
  -H "Content-Type: application/json" \
  -H "authorization: bearer$TOKEN" \
  -d '{"premisesIds": [1], "storeyIds": [5], "date": "2026-09-03", "categoryIds": [], "boutiqueIds": []}'
```

`data.area[]` 里每个区域带 `id` / `name` / `free_num`（剩余座位数），挑一个 `free_num > 0` 的，记下它的 `area_id`。

### 6.7 第 7 步：查时段配置

```bash
curl -s -X POST "https://zwyy.henu.edu.cn/v4/Space/map" \
  -H "Content-Type: application/json" \
  -H "authorization: bearer$TOKEN" \
  -d '{"id": 123}'
```

在 `data.date.list` 里找到目标 `day` 那一项，取 `times[]` 中 `status=1` 的时段，记下时段的 `id`（这就是预约时的 `segment`）以及 `start` / `end`。

### 6.8 第 8 步：查座位状态

```bash
curl -s -X POST "https://zwyy.henu.edu.cn/v4/Space/seat" \
  -H "Content-Type: application/json" \
  -H "authorization: bearer$TOKEN" \
  -d '{"id": 123, "day": "2026-09-03", "start_time": "06:30", "end_time": "22:00", "label_id": "", "begdate": "", "enddate": ""}'
```

`data.list[]` 中 `status_name == "空闲"` 的就是可选座位，记下 `id`（seat_id）和 `no`（座位号）。真实响应节选（来自服务器实测抓包）：

```json
{"id": "3290", "no": 1, "status": "已预约", "available": false},
{"id": "3295", "no": 6, "status": "空闲", "available": true}
```

### 6.9 第 9 步：AES 加密并提交预约（真实生效，谨慎操作！）

预约体不是明文提交的：先拼一个紧凑 JSON，用 **AES-128-CBC** 加密成 `aesjson` 再发（原理见第四节）：

| 参数 | 值 |
|---|---|
| Key | `YYYYMMDD` + 其反转，共 16 字节（如 `2026-09-03` → `2026090330906202`） |
| IV | 固定 `ZZWBKJ_ZHIHUAWEI` |
| 明文 | 无空格的紧凑 JSON（`separators=(',',':')`） |

```python
import json, base64
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad

def encrypt_aesjson(seat_id, segment, day, start="", end=""):
    c = day.replace("-", "")                                  # "20260903"
    data = {"seat_id": str(seat_id), "segment": segment, "day": day,
            "start_time": start, "end_time": end}
    plain = json.dumps(data, separators=(",", ":")).encode()
    key = (c + c[::-1]).encode()                              # 2026090330906202
    iv = b"ZZWBKJ_ZHIHUAWEI"
    return base64.b64encode(
        AES.new(key, AES.MODE_CBC, iv).encrypt(pad(plain, 16))).decode()

print(encrypt_aesjson("3295", "seg001", "2026-09-03"))
# → 输出形如 "t3Xk9Qz2wR...==" 的 Base64 串，填进下面 curl 的 aesjson
```

```bash
curl -s -X POST "https://zwyy.henu.edu.cn/v4/space/confirm" \
  -H "Content-Type: application/json" \
  -H "authorization: bearer$TOKEN" \
  -d '{"aesjson": "上面函数输出的Base64串"}'
```

响应判定（与服务器源码一致）：

| 返回 | 含义 | 下一步 |
|---|---|---|
| `code = 0` | ✅ 预约成功 | 结束 |
| msg 含「已存在 / 重复 / 已预约」 | 你已经约过了 | 结束 |
| msg 含「未开始 / 未到 / 频繁」 | 没到开放时间或请求太快 | 等 0.2s 重试 |
| 其他 | 该座位没抢到 | 换下一个座位 |

### 6.10 一键跑通：完整示例脚本

把 9 步合成一个脚本，填入学号密码就能从零跑到预约结果（登录 → 换 Token → 自动找一个空座 → 提交预约）：

```python
# henu_demo.py —— 河大图书馆预约：从登录到预约的完整演示
# 用法: python henu_demo.py 学号 密码 [YYYY-MM-DD]
# 依赖: pip install pycryptodome requests beautifulsoup4
import sys, re, json, base64, random, datetime
import requests
from bs4 import BeautifulSoup
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad

CAS, API = "https://ids.henu.edu.cn", "https://zwyy.henu.edu.cn"
AES_CHARS = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678"

def encrypt_password(password, salt):
    """CAS 登录密码加密：key=salt，明文=64随机字符+密码"""
    iv = "".join(random.choice(AES_CHARS) for _ in range(16)).encode()
    plain = ("".join(random.choice(AES_CHARS) for _ in range(64)) + password).encode()
    return base64.b64encode(AES.new(salt.encode(), AES.MODE_CBC, iv).encrypt(pad(plain, 16))).decode()

def encrypt_aesjson(seat_id, segment, day, start="", end=""):
    """预约体加密：key=YYYYMMDD+反转，iv 固定 ZZWBKJ_ZHIHUAWEI"""
    c = day.replace("-", "")
    data = {"seat_id": str(seat_id), "segment": segment, "day": day,
            "start_time": start, "end_time": end}
    plain = json.dumps(data, separators=(",", ":")).encode()
    return base64.b64encode(AES.new((c + c[::-1]).encode(), AES.MODE_CBC,
                          b"ZZWBKJ_ZHIHUAWEI").encrypt(pad(plain, 16))).decode()

def main():
    username, password = sys.argv[1], sys.argv[2]
    day = sys.argv[3] if len(sys.argv) > 3 else str(datetime.date.today() + datetime.timedelta(days=1))
    s = requests.Session()
    s.headers["User-Agent"] = "Mozilla/5.0"

    # 第 1 步：登录页，拿 salt / execution（lt 输入框当前页面已不渲染，必须容错取值）
    login_url = f"{CAS}/authserver/login?service=https%3A%2F%2Fzwyy.henu.edu.cn%2Fv4%2Flogin%2Fcas"
    soup = BeautifulSoup(s.get(login_url).text, "html.parser")
    salt = soup.find("input", {"id": "pwdEncryptSalt"})["value"]
    execution = soup.find("input", {"name": "execution"})["value"]
    lt_inp = soup.find("input", {"name": "lt"})
    lt = lt_inp["value"] if lt_inp else ""
    print("[1] 登录页字段获取成功")

    # 第 2 步：验证码检查
    need = s.post(f"{CAS}/authserver/checkNeedCaptcha.htl", data={"username": username}).text
    print("[2] checkNeedCaptcha:", need)
    if '"isNeed":true' in need:
        sys.exit("该账号需要验证码，请先在浏览器手动登录一次")

    # 第 3 步：提交登录表单。第一跳 302 的 Location 带的是 ticket=ST-xxx（不是 cas=hex！）
    form = {"username": username, "password": encrypt_password(password, salt),
            "captcha": "", "execution": execution, "_eventId": "submit",
            "lt": lt, "dllt": "generalLogin", "cllt": "userNameLogin"}
    r = s.post(login_url, data=form, allow_redirects=False)
    m = re.search(r"[?&]ticket=(ST-[0-9a-zA-Z\-]+)", r.headers.get("Location", ""))
    if not m:
        sys.exit("登录失败：未取得 ticket（检查学号密码是否正确）")
    print("[3] ST ticket 获取成功")

    # 第 3.5 步：拿 ST ticket 去业务系统验证；跟随全部重定向后，最终落地 URL 里才有 cas=hex
    landing = s.get(f"{API}/v4/login/cas?ticket={m.group(1)}")
    m2 = re.search(r"[?&]cas=([0-9a-fA-F]+)", landing.url)
    if not m2:
        sys.exit("登录失败：无法获取 cas 令牌")
    print("[3.5] cas hex 获取成功")

    # 第 4 步：cas 换 token（注意 bearer 后无空格）
    token = s.post(f"{API}/v4/login/user", json={"cas": m2.group(1)}).json()["data"]["member"]["token"]
    h = {"Content-Type": "application/json", "authorization": "bearer" + token}
    print("[4] token 获取成功")

    # 第 5~8 步：查校区 → 楼层 → 区域 → 时段 → 座位，找第一个空座
    top = s.post(f"{API}/v4/space/pcTopFor", json={"day": day}, headers=h).json()
    campus = next(x for x in top["data"]["list"] if "金明" in x["name"])
    print("[5] 校区:", campus["name"])
    for floor in campus["children"]:
        areas = s.post(f"{API}/v4/space/pick", json={
            "premisesIds": [campus["id"]], "categoryIds": [], "storeyIds": [floor["id"]],
            "boutiqueIds": [], "date": day}, headers=h).json()["data"]["area"]
        for a in areas:
            mp = s.post(f"{API}/v4/Space/map", json={"id": a["id"]}, headers=h).json()
            conf = next((d for d in mp["data"]["date"]["list"] if d["day"] == day), None)
            if not conf or not conf.get("times"):
                continue
            t0 = next((t for t in conf["times"] if t.get("status", 1) == 1), conf["times"][0])
            seats = s.post(f"{API}/v4/Space/seat", json={
                "id": a["id"], "day": day, "label_id": "", "start_time": t0["start"],
                "end_time": t0["end"], "begdate": "", "enddate": ""}, headers=h).json()
            free = [x for x in seats["data"]["list"] if x.get("status_name") == "空闲"]
            if free:
                seat = free[0]
                print(f"[6-8] 区域[{a['name']}] 时段[{t0['start']}~{t0['end']}] "
                      f"选中 {seat['no']} 号座 (seat_id={seat['id']})")
                # 第 9 步：真实预约！确认要约了再运行；只想调试查询就删掉下面两行
                aes = encrypt_aesjson(seat["id"], t0["id"], day)
                print("[9] 预约响应:", s.post(f"{API}/v4/space/confirm",
                                              json={"aesjson": aes}, headers=h).json())
                return
    print("没有找到空闲座位")

if __name__ == "__main__":
    main()
```

运行效果示意：

```
$ python henu_demo.py 2xxxxxxxx 你的密码
[1] 登录页字段获取成功
[2] checkNeedCaptcha: {"isNeed":false}
[3] cas ticket 获取成功
[4] token 获取成功
[5] 校区: 金明校区
[6-8] 区域[二楼大厅走廊] 时段[06:30~22:00] 选中 6 号座 (seat_id=3295)
[9] 预约响应: {"code": 0, "msg": "预约成功"}
```

### 6.11 新手踩坑速查

| 坑 | 现象 | 正确做法 |
|---|---|---|
| `bearer` 和 Token 之间加了空格 | 查询接口 401/403 | 写 `authorization: bearer<token>`，**无空格** |
| 登录时没用 Cookie 会话 | salt 正确却登录失败 | 每步都带 `-b cookies.txt -c cookies.txt`，保持同一会话 |
| 提交 JSON 而不是 form 表单 | CAS 返回登录页 | 登录是 `application/x-www-form-urlencoded`，查询/预约才是 JSON |
| 少传 `execution` / `lt` / `_eventId` | 返回登录页无 ticket | 8 个表单字段一个不能少 |
| `day` 填了今天 | 「未开始」或查不到座位 | 默认约**明天**，填明天的 `YYYY-MM-DD` |
| aesjson 明文 JSON 带空格 | 服务端解密后校验失败 | `json.dumps(..., separators=(',',':'))` 紧凑输出 |
| 高频调用 `confirm` | 提示「频繁操作」 | 间隔 ≥ 0.2s；查询接口也别刷太狠，避免风控 |
| 账号进 7 天黑名单 | 所有写接口都失败，`code=611` | 换座位/换区域/提高并发都无效，只能等到期；详见 [§十六](#十六官方业务码与黑名单状态2026-12-02) |

## 七、自动预约实现

### 7.1 数据库

```sql
CREATE TABLE accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, username TEXT UNIQUE,
    password TEXT, area TEXT, seat_no INTEGER,
    fallback_mode TEXT DEFAULT 'nearby', enabled INTEGER DEFAULT 1,
    campus_id TEXT, floor_id TEXT, area_id TEXT, seat_id TEXT
);
CREATE TABLE reservation_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, name TEXT,
    run_at TEXT,              -- 开抢时刻 HH:MM
    day_offset INTEGER,       -- 0=抢当日，1=抢明日
    area_id TEXT, area_name TEXT, seat_no INTEGER, seat_id TEXT,
    area_chain TEXT,          -- 逗号分隔的区域 id，有序兜底
    fallback_mode TEXT, enabled INTEGER DEFAULT 1
);
CREATE TABLE reservation_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, seat_no INTEGER,
    area TEXT, day TEXT, status TEXT, message TEXT
    -- status 含 success / already / unavailable / cancelled（官方对账后取消）
);
CREATE TABLE reservation_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT, action TEXT,
    result TEXT, message TEXT
);
-- settings 键值表：cron_*（旧时刻）、signin_enabled / signin_at、cron_semantics_v2（语义迁移旗）
```

### 7.2 登录模块

```python
import requests, re
from bs4 import BeautifulSoup
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad
import base64, random

class HenuLogin:
    def __init__(self):
        self.session = requests.Session()
        self.session.headers["User-Agent"] = "Mozilla/5.0"
        self.token = None

    def login(self, username, password):
        url = ("https://ids.henu.edu.cn/authserver/login"
               "?service=https%3A%2F%2Fzwyy.henu.edu.cn%2Fv4%2Flogin%2Fcas")
        soup = BeautifulSoup(self.session.get(url).text, "html.parser")
        salt = soup.find("input", {"id": "pwdEncryptSalt"})["value"]
        form = {
            "username": username,
            "password": self._encrypt(password, salt),
            "execution": soup.find("input", {"name": "execution"})["value"],
            "lt": soup.find("input", {"name": "lt"})["value"],
            "captcha": "", "_eventId": "submit",
            "dllt": "generalLogin", "cllt": "userNameLogin"
        }
        resp = self.session.post(url, data=form, allow_redirects=False)
        m = re.search(r"cas=([0-9a-fA-F]+)", resp.headers["Location"])
        if not m: raise Exception("登录失败")
        resp = self.session.post("https://zwyy.henu.edu.cn/v4/login/user",
                                json={"cas": m.group(1)})
        self.token = resp.json()["data"]["member"]["token"]
        return self.token

    def _encrypt(self, pwd, salt):
        CHARS = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678"
        key, iv = salt.encode(), ''.join(random.choice(CHARS) for _ in range(16)).encode()
        prefix = ''.join(random.choice(CHARS) for _ in range(64))
        cipher = AES.new(key, AES.MODE_CBC, iv)
        return base64.b64encode(cipher.encrypt(pad((prefix+pwd).encode(), 16))).decode()
```


### 7.3 查询与预约

```python
import json, base64
from Crypto.Cipher import AES
from Crypto.Util.Padding import pad

class HenuAPI:
    BASE = "https://zwyy.henu.edu.cn"
    def __init__(self, session, token):
        self.s = session
        self.h = {"Authorization": f"bearer{token}", "Content-Type": "application/json"}

    def get_seats(self, area_id, day):
        r = self.s.post(f"{self.BASE}/v4/Space/seat", json={
            "id": area_id, "day": day, "start_time": "06:30",
            "end_time": "22:00", "label_id": "", "begdate": "", "enddate": ""
        }, headers=self.h)
        return r.json().get("data", {}).get("list", [])

    def confirm(self, seat_id, segment, day, start="", end=""):
        data = {"seat_id": seat_id, "segment": segment, "day": day,
                "start_time": start, "end_time": end}
        compact = day.replace("-", "")
        key = (compact + compact[::-1]).encode()
        iv = b"ZZWBKJ_ZHIHUAWEI"
        pt = json.dumps(data, separators=(',', ':')).encode()
        cipher = AES.new(key, AES.MODE_CBC, iv)
        aesjson = base64.b64encode(cipher.encrypt(pad(pt, 16))).decode()
        return self.s.post(f"{self.BASE}/v4/space/confirm",
                          json={"aesjson": aesjson}, headers=self.h, timeout=5).json()
```

### 7.4 带重试的预约

```python
import time
from datetime import datetime, timedelta

def reserve_with_retry(api, candidates, day, timeout=6, interval=0.2):
    for cand in candidates:
        print(f"尝试: {cand.get('label', '?')}")
        deadline = datetime.now() + timedelta(seconds=timeout)
        while datetime.now() < deadline:
            try:
                resp = api.confirm(cand["seat_id"], cand.get("segment", ""), day)
                code, msg = resp.get("code"), resp.get("message") or ""
                if code == 0:
                    return {"status": "success", "seat_no": cand.get("no")}
                if "已存在" in msg or "重复" in msg:
                    return {"status": "already"}
                if "未开始" in msg or "频繁" in msg:
                    time.sleep(interval); continue
                break
            except Exception as e:
                print(f"异常: {e}"); time.sleep(interval)
    return {"status": "fail"}
```


---

## 八、定时抢座（多任务串行 + 开抢前预热）

> 本节已按线上实际重写（旧版是单任务、提前 20s 登录、到点才开第一枪）。

### 8.1 核心语义：`run_at` = 开抢时刻

| 概念 | 含义 |
|---|---|
| `run_at`（如 `06:30`） | **开抢时刻 T**，即你想开火的时间，用户填的就是它 |
| cron 行 | T **前 1 分钟**（如 `29 6 * * *`），只负责唤醒登录 |
| `day_offset` | 目标日 = 开抢日 + 偏移（`0`=抢当日被释放的座，`1`=抢明日正式名额） |

### 8.2 时序（以 06:30 开抢为例）

```
06:29:00         06:29:45      06:29:55      06:30:00
   │                │              │              │
   ▼                ▼              ▼              ▼
cron 唤醒+登录    预热开始       切全速        开抢，全力 hammer
(提前60s)      (1秒一枪        (0.2秒一枪     (约5次/秒，
                只探首选)       只探首选)       总预算从此刻起 90 秒)
```

两档预热的依据是实测：官方曾收下 **06:29:55** 发出的请求（06:30:05 确认），说明窗口提前开几秒或双方有时钟差——最后 5 秒必须全速。预热期只探首选座位，"未开始"类返回原地等，**绝不推进候选列表、不计尝试次数**（否则会把全列表烧在 615 里，到点无座可约）。

### 8.3 多任务串行

```bash
29 6 * * * www-data henu_runner.sh <学号> 1   # 今日补抢：先抢当日释放座
29 6 * * * www-data henu_runner.sh <学号> 2   # 明日正式：再抢明日心仪座
0  8 * * * www-data henu_runner.sh <学号> signin  # 每日签到（见 §十三）
```

- 同账号多任务靠文件锁串行，绝不并发登录；任务 2 会比任务 1 晚几秒启动（等锁释放），仍在 180 秒宽限内。
- 每个任务独立配置：触发时刻、今日/明日、首选区域+座位（0=任意）、区域兜底链（如 大厅→三楼→南附楼）、兜底策略。

### 8.4 兜底策略

| 模式 | 排序 |
|---|---|
| `nearby` | 按与首选座位距离 |
| `any` | 按座位号从小到大 |
| `none` | 不换座，只约首选 |

---

## 九、关键常量

| 常量 | 值 | 说明 |
|---|---|---|
| `DEFAULT_OPEN_AT` | `06:30:00` | 开放时刻（馆方每日开放预约） |
| `DEFAULT_LEAD_SECONDS` | `60` | 开抢前多少秒完成登录 |
| `WARMUP_INTERVAL` | `1.0s` | 预热 gentle 期节拍（开抢前 15s→5s） |
| `SPRINT_LAST_SECONDS` | `5` | 最后几秒切 0.2s 全速 |
| `RETRY_INTERVAL` | `0.2s` | 开抢后重试间隔 |
| `RETRY_TIMEOUT` | `6s` | 首选座位持续尝试窗口（兜底一击即换） |
| `TOTAL_BUDGET_SECONDS` | `90` | 单次总时间硬上限（从开抢起算） |
| `MISSED_GRACE_SECONDS` | `180s` | 错过开抢时刻后的宽限期 |
| `MAX_WAIT_SECONDS` | `3600` | 距开抢超 1 小时视为配置错误，直接退出 |

---

## 十、完整调用链路

```mermaid
flowchart TD
    subgraph AUTH["阶段一：CAS 认证换取 Token"]
        A1["1. GET 登录页<br/>解析 salt / execution / lt"] --> A2["2. POST checkNeedCaptcha<br/>判断是否需要验证码"]
        A2 --> A3["3. POST 登录表单<br/>AES 加密密码"]
        A3 --> A4["4. 302 第一跳带 ticket=ST-xxx<br/>二跳最终URL才有 cas=hex"]
        A4 --> A5["5. POST /v4/login/user<br/>获取 Token"]
    end
    subgraph QUERY["阶段二：查询座位信息"]
        Q1["6. POST /v4/space/pcTopFor<br/>校区 + 楼层"] --> Q2["7. POST /v4/space/pick<br/>区域列表"]
        Q2 --> Q3["8. POST /v4/Space/map<br/>时段配置"]
        Q3 --> Q4["9. POST /v4/Space/seat<br/>座位状态"]
    end
    subgraph SUBMIT["阶段三：加密提交"]
        S1["10. POST /v4/space/confirm<br/>AES 加密提交（带重试）"]
    end
    A5 --> Q1
    Q4 --> S1
```

---

## 十一、常见问题

| 问题 | 原因 | 解决方案 |
|---|---|---|
| 获取不到 pwdEncryptSalt | 登录页结构变化 | 检查 HTML |
| 登录后无 cas 重定向 | 密码错误 | 检查账号 |
| 提示需要验证码 | 账号被风控 | 浏览器手动登录 |
| Token 很快过期 | 官方有效期短 | 每次重新登录 |
| 返回"频繁操作" | 请求太快 | 增大间隔 |

---

## 十二、我的预约与状态同步

### 12.1 查询：`POST /v4/index/subscribe`

请求体为空对象 `{}` 即可（bearer 鉴权），返回当前账号名下全部有效预约：

```bash
curl -s -X POST "https://zwyy.henu.edu.cn/v4/index/subscribe" \
  -H "Content-Type: application/json" \
  -H "authorization: bearer$TOKEN" \
  -d '{}'
```

单条记录关键字段（示例值已脱敏）：

```json
{"id": "6xxxxxx", "area_id": "8",
 "nameMerge": "金明校区-金明二楼-二楼南附楼走廊",
 "no": "031", "beginTime": "2026-09-04 08:00:00", "endTime": "2026-09-04 22:59:59",
 "status": "2", "statusname": "预约成功", "signIn": "0", "cancel": 1,
 "lastSigninTime": "2026-09-04 08:45:00"}
```

| 字段 | 含义 |
|---|---|
| `id` | 预约记录 id（签到/暂离/取消的参数） |
| `no` | 座位号（注意是**字符串**，如 `"031"`，转 int 用） |
| `beginTime` 前 10 位 | 目标日期 `YYYY-MM-DD` |
| `statusname` | `预约成功` / `使用中` 等官方原文 |
| `cancel == 1` | 当前可取消 |
| `signIn == 1` | 已签到 |
| `lastSigninTime` | 签到截止时间（缺失时按 `beginTime + 45 分钟` 估算，实测吻合） |

### 12.2 易错认知：显示层没有"暂离态"

实测发现：暂离成功后记录显示**依然是"使用中"**，唯一变化是新增字段 `flag_leave: 0→1`。只看 `statusname` 永远发现不了暂离，**必须读 `flag_leave`**。同理，签到恢复成功后 `flag_leave` 归零。

### 12.3 对账语义（本地库 vs 官方）

本地只记"我约上过"，官方渠道取消/重约本地感知不到。正确做法是双向对账，且只动今明两天：

- 本地成功、官方消失 → 标 `cancelled`（留原消息备查，不删行）
- 官方有、本地无 → 补一行 `success`（注明补记原因）
- 官方拿不到（网络/登录失败）→ **一个字不动**，绝不能把"查不到"当成"被取消"
- 10 分钟内新建的行暂不标取消（给官方列表传播留时间）

---

## 十三、签到与暂离

### 13.1 签到：`POST /v4/space/signin`

```bash
# 内层 {"id": "预约记录id"}，AES 信封同 confirm（Key 规则见 §四，day 取当日）
curl -s -X POST "https://zwyy.henu.edu.cn/v4/space/signin" \
  -H "Content-Type: application/json" \
  -H "authorization: bearer$TOKEN" \
  -d '{"aesjson": "…"}'
```

实测结论（线上真实预约验证过）：

| 场景 | 返回 | 说明 |
|---|---|---|
| 对未签到的当日预约签到 | `code=0` | 成功，无需内网、无需定位，全程无经纬度参数 |
| 提前一天签明日的预约 | `code=362 请开始后操作` | **时间门，非位置门**——begin 时刻之后才受理 |
| 人不在馆内时签到 | `code=358 请通过门禁入馆后操作` | **门禁状态门**：全程无经纬度参数，不是内网限制；人在馆内同一调用 code 0。尝试零副作用，进馆刷卡即自动签到 |
| 参数不对（`{}`/`seat_id` 等） | `code=201 缺少参数或参数错误` | 必须是 `{"id": 预约记录id}` |
| 已签到的再签 | `code=621` 类"无可签" | 幂等方向安全，可放心重试逻辑 |

** deadline**：`lastSigninTime`（如 08:00 开场则 08:45 截止）。断签=违约，所以签到适合做成每日定时任务（如 08:00 跑，只签当日未签）。

> ✅ 保留意见已收敛（出馆实测）：人在馆外时调签到回 `358`，人在馆内同一调用成功——门限是**门禁状态**而非网络位置。含义：自动签到只在"人已在馆内但还没签"时生效；人没到时尝试零副作用，进馆刷卡即自动签到。系统侧用独立 `waitgate` 状态承载，不误报失败。

### 13.2 暂离：`POST /v4/space/leave`

同信封，内层同样 `{"id": "预约记录id"}`。语义：座位保留 90 分钟，超时未回馆刷卡签到则丢座位（可能记违约）。**只对当日、已签到、id 精确命中的记录执行**；`checkout`（提前签退=主动丢座）绝不要碰。

暂离成功后显示层**没有变化**（还是"使用中"），只能看 `flag_leave`。回馆必须刷卡/刷脸，系统侧只做倒计时提醒，不做自动签退。

---

## 十四、取消接口（仅逆向，未实测，慎用）

```http
POST /v4/space/cancel
Content-Type: application/json

{"id": "预约记录id"}     # 明文即可，无需 AES 信封
```

依据：官方 H5 取消按钮直调此接口（普通座位用它，研讨间用 `/v4/space/studyCancel`，参数同为 `{id}`）。**成功码是 `0` 或 `287`**（从取消按钮的成功判定逻辑确认）。因取消是不可逆写动作，从未真实触发过——要用它时务必先 dry-run 把参数打出来人工核对 id。

---

## 十五、保底与主动取消机制（2026-11-26）

> 本章对应 [§〇 目标②③](#〇系统三大目标总览2026-11-26-确立)。核心矛盾：**官方每日只有 2 次取消额度，手动与自动化共享**。保底（取消重约）和主动取消（规避违约）都要消耗它，因此第二轮动作必须二选一。

### 15.1 额度约束与三次违约黑名单

| 规则 | 值 | 出处 |
|---|---|---|
| 每日取消额度 | **2 次**（手动 + 自动化共享） | `cancel_booking()` 内 `used >= 2` 本地拦截；官方超限直接拒绝 |
| 累计违约阈值 | **3 次 → 禁止预约 7 天** | 官方规则；2026-11-26 因睡过头踩满三次 |
| 一次保底 | 取消 1 次 + 重约（生成新截止，续命约 45 分钟） | 消耗 1 次取消额度 |
| 一次主动取消 | 只取消、不重约（当日不再有未签到预约） | 消耗 1 次取消额度 |

**推导**：两轮都重约会用满 2 次额度，此时若用户仍未签到，新预约到点必然违约，且已无额度再救。所以第二轮改成「只取消不重约」即可从源头杜绝违约累计——这是目标③的全部逻辑。

### 15.2 保底决策流程（henu_main.guard_rebook）

```mermaid
flowchart TD
    S["guard 巡检唤醒<br/>(窗口内每10min)"] --> DONE{"两轮占位<br/>都用尽?"}
    DONE -- 是 --> SKIP["skipped<br/>不登录官方"]
    DONE -- 否 --> ROUND{"第几轮?<br/>_guard_next_round"}
    ROUND -- 第1轮 --> ACT1["动作时刻 = 截止 − guard_lead_seconds"]
    ROUND -- 第2轮 --> Q{"guard_round2_action?"}
    Q -- rebook --> ACT2["动作时刻 = 截止 − guard_lead_seconds"]
    Q -- cancel --> ACT3["动作时刻 = 截止 − guard_cancel_lead_seconds<br/>(默认30s)"]

    ACT1 --> WAIT{"距动作时刻<br/>≤ 一个tick?"}
    ACT2 --> WAIT
    ACT3 --> WAIT
    WAIT -- 否 --> W["waiting<br/>交下一轮巡检"]
    WAIT -- 是 --> HOLD["就地精等(≤9min)<br/>期间重查：已签/截止变了则放弃本轮"]

    HOLD --> CLAIM["原子占位 O_CREAT<br/>.done 或 .round2.done"]
    CLAIM --> CANCEL["cancel_booking()<br/>消耗 1 次额度"]
    CANCEL --> COK{"取消成功?"}
    COK -- 否 --> REL["撤占位(额度用尽则保留)<br/>fail"]
    COK -- 是 --> BRANCH{"本轮 action?"}

    BRANCH -- cancel --> FIN["只取消不重约<br/>当日无预约 → 不违约<br/>写 history:主动取消规避违约"]
    BRANCH -- rebook --> RB["reserve() 重约同座<br/>新截止 = 原截止 + 45min<br/>写 history:保底重约"]

    FIN --> END["两轮用满，今日不再动作"]
    RB --> END
```

### 15.3 占位去重（为什么不会被 N 轮巡检烧穿额度）

巡检一天会醒十几轮，但真正动手最多两次。去重靠 `state/` 下的原子占位文件（`O_CREAT|O_EXCL`），与数据库解耦——因为 runner 落库可能滞后于巡检：

```python
# henu_main.py —— 按轮次占位，第1轮沿用旧文件名兼容历史
def _guard_marker(username, day, round_no=1):
    base = "guard_%s_%s" % (username, day)
    return os.path.join(DATA_DIR, "state", base + ".done") if round_no <= 1 \
        else os.path.join(DATA_DIR, "state", "%s.round%d.done" % (base, round_no))

def _guard_next_round(username, day):
    """返回本次应占的轮次号(1/2)，用尽返回 None。"""
    done = _guard_done_rounds(username, day)   # 检查 .done / .round2.done 是否存在
    for n in range(1, GUARD_MAX_ROUNDS + 1):
        if n not in done:
            return n
    return None

# 动手前原子占位；取消失败（非额度耗尽）则撤占位把机会留给下一轮
round_no = _guard_next_round(username, day)
if not _guard_claim(username, day, round_no):
    return skipped   # 另一轮已占位，本次跳过
```

| 占位文件 | 含义 | 兼容性 |
|---|---|---|
| `guard_<学号>_<日期>.done` | 第 1 轮已动手 | 沿用旧名，历史占位继续有效（升级当天不会重复兜底） |
| `guard_<学号>_<日期>.round2.done` | 第 2 轮已动手 | 2026-11-26 新增 |

### 15.4 第二轮策略：取消 or 重约（关键代码）

```python
# henu_main.py —— guard_rebook() 取消成功后的分支
if action == "cancel":
    # 第二轮主动放弃：在截止前 30s 取消后直接收手，
    # 当日不再有预约，从源头杜绝"三次违约 → 7 天黑名单"
    return {"status": "success", "action": "cancel",
            "reason": "第2轮主动取消规避违约（原截止 %s）：当日不再有未签到预约" % dl_hm}

# 否则 rebook：取消后立即重约同座，续命 45 分钟
rebook = reserve(token, spec, day, max_per_seat=1, dry_run=False)
```

动作提前量按轮次取（`_guard_pick`）：

```python
if round_no >= 2 and _guard_round2_action() == "cancel":
    lead = _setting_int("guard_cancel_lead_seconds", 30)  # 贴近截止，留最后签到机会
else:
    lead = _setting_int("guard_lead_seconds", 60)
return b, deadline - timedelta(seconds=lead), deadline
```

### 15.5 相关配置（settings 表）

| 键 | 默认 | 作用 | 是否触发 cron 重建 |
|---|---|---|---|
| `guard_enabled` | `1` | 保底总开关 | ✅ 是 |
| `guard_window_from/to` | `07:00`/`10:00` | 巡检窗口（须覆盖可能出现截止 − lead） | ✅ 是 |
| `guard_tick_minutes` | `10` | 巡检间隔（分钟） | ✅ 是 |
| `guard_lead_seconds` | `60` | 第 1 轮（及 rebook 模式）提前秒数 | ✅ 是 |
| `guard_round2_action` | `rebook` | **第二轮策略**：`rebook` / `cancel` | ❌ 否（不改 cron 行数/时刻） |
| `guard_cancel_lead_seconds` | `30` | cancel 模式提前秒数（10–120） | ❌ 否 |

> 前端「设置」页提供第二轮策略下拉与提前秒数输入；`guard_round2_action` 有白名单校验，脏值一律回退 `rebook`。

### 15.6 两种策略对比与选型建议

```mermaid
flowchart LR
    subgraph R["rebook（续命）"]
        R1["首波截止 08:45（示例）"] --> R2["08:40 重约<br/>新截止≈重约时刻 +45min（示例 09:25）"]
        R2 --> R3["按新截止现算：09:20 再重约<br/>新截止≈10:10"]
        R3 --> R4{"10:10 前签到?"}
        R4 -- 否 --> RX["违约 ⚠️<br/>额度已尽无法再救<br/>累计 3 次→7天黑名单"]
        R4 -- 是 --> RO["安全 ✓"]
    end
    subgraph C["cancel（主动放弃，推荐）"]
        C1["首波截止 08:45（示例）"] --> C2["08:40 重约<br/>新截止≈重约时刻 +45min（示例 09:25）"]
        C2 --> C3["按新截止现算：09:24:30 只取消（示例）"]
        C3 --> CX["当日无预约<br/>绝不违约 ✓<br/>代价：失去座位"]
    end
```

> **⚠️ 图中时刻是派生示例，不是固定钟点**：09:20 / 09:25 / 10:10 均以「首波截止 08:45、提前 5 分钟」为例。
> 第二轮的新截止 = **第一轮实际重约时刻 + 45 分钟**（馆方给的续命窗口，服务端读官方 `lastSigninTime`），
> 第二轮动作 = 新截止 − 提前量（rebook 用分钟，cancel 用秒）。第一轮若因故未在 08:40 触发，后面所有时刻整体顺延。
> 2026-12-03 修正前，前端设置页把「09:20 → 09:15」写成了固定值，属严重误导；现已改为按提前分钟数动态推算并明确标注“以服务端实时读取为准”。

| 场景 | 推荐策略 | 理由 |
|---|---|---|
| 起床不稳定、容易睡过头 | **`cancel`** | 宁可放弃座位也绝不累计违约；7 天黑名单代价远高于一天座位 |
| 确信能在最后截止前赶到馆内 | `rebook` | 多一次 45 分钟续命，保住座位 |
| 已接近 3 次违约阈值 | **`cancel`** | 任何一次违约都会触发 7 天封禁 |

### 15.7 故障对照

| 现象 | 先查 | 常见原因 |
|---|---|---|
| 第二轮没动作（只兜底一次） | `state/guard_<学号>_<日期>.done` 是否只有第 1 轮占位 | 旧版单占位 bug（已修：按轮次占位）；先确认是否已 push 2026-11-26 代码 |
| 主动取消没生效，仍违约 | settings `guard_round2_action` 是否为 `cancel`；默认 `rebook` 不会主动取消 | 未在前端切换第二轮策略 |
| cancel 模式动作太早/太晚 | `guard_cancel_lead_seconds`（默认 30s） | 调大=更早取消（更保守），调小=更贴近截止（留更多签到机会，但风险高） |
| 巡检窗口没覆盖第二轮截止 | `guard_window_to` 是否 ≥ 实际第二轮截止 − lead | 第二轮截止是**派生值**：首轮实际重约时刻 + 45 分钟（示例 08:40 → 09:25），不是固定 09:25；30s 前是 09:24:30。窗口需按最晚可能的重约时刻留余量，默认到 10:00 通常够用 |
| 取消报「额度已用尽」 | 当日手动取消次数 | 手动 + 自动化共享 2 次额度；手动取消过就没额度保底了 |
| 预约/签入/取消全失败且日志有 `code=611` | 运行日志 `grep "code=611"`；API `data.status` | 账号级 7 天黑名单（三次违约触发），不是接口故障；代码已翻译为 `status=blacklisted` 并立即停手，详见 [§十六](#十六官方业务码与黑名单状态2026-12-02) |
| 保底每 10 分钟刷「读取失败 / 无法判断有无预约」 | 日志是否含 `官方预约列表为空（data 为空数组）`；同期 `bookings_sync` 是否 `官方0条` | 官方明确空数组 = 确实没约，不是读失败。`strict_null=True` 下 `data=null` 会抛异常，两者已可区分；2026-12-03 起 `_read_bookings()` 要求连续两次空数组才确认 `nothing`，不再刷 `unknown` |

---

## 十六、官方业务码与黑名单状态（2026-12-02）

前面各章记录的是「接口怎么调」，本章补上「返回值怎么读」。这里有两层码，**不要混为一谈**：

- **官方业务码 `code`**：馆方接口 JSON 里的原始字段，本系统统一打印为 `code=<n> msg=<官方消息>`；
- **本系统状态 `status`**：`@@RESULT@@` / API `data.status` / 日志 `result` 字段，是自动化对官方码的翻译结果。

完整码表与处理约定见 `vpn.negiao.cn` 仓库 `src/MD/henu-api-codes.md`；本章只记录与黑名单直接相关的部分。

### 16.1 官方 `code` 速查（实测）

| code | 官方消息 | 本系统归类 | 含义与处置 |
|---|---|---|---|
| `0` | 成功 | `success` | 结束 |
| `1` | 该空间当前状态不可预约 | `reject` + taken 判定 | 座位被抢，首选立即转兜底 |
| `100` / `101` | 频繁操作 / 未到开放时间 | `waiting` | 继续重试 |
| `358` | 请通过门禁入馆后操作 | `waitgate` | 不是故障、不扣座位；进馆刷卡即自动签到（仅签到接口） |
| **`611`** | **您正处于黑名单中，无法进行预约** | **`blacklisted`** | **账号级封禁 7 天**，所有写接口都会拒绝 |
| `615` | 座位开放预约时间为 … | `reject`（非 taken） | 尚未开门，靠重试窗口与预热兜住 |
| 其它非 0 | 依官方消息 | `reject` | 换兜底座位逐个尝试；全部失败才报 `unavailable` |

### 16.2 `code=611` 的原始响应

2026-12-02 实测，`confirm` 等写接口直接返回：

```json
{"code":611,"message":"您正处于黑名单中，无法进行预约","data":{"status":10,"replace":[]}}
```

- `data.status=10` 是官方账号状态值，`replace=[]` 表示没有可替换方案。本系统**不依赖这两个字段**判定，只看 `code=611` 或消息含「黑名单」。
- **触发原因**：累计三次违约（未签到 / 未按时取消），官方封禁 **7 天**。这正是 [§15.1](#151-额度约束与三次违约黑名单) 反复强调要规避的终点。
- **影响范围**：账号级、非座位级。`confirm`（预约）、`signin`（签到）、`leave`（暂离）、`cancel`（取消）、保底、取消重约——**所有写接口**都会返回它。换座位、换区域、提高并发、改配置都无效。
- **恢复方式**：等 7 天自然到期。期间不要反复重试，也不要试图"绕过"。

### 16.3 本系统如何翻译 611

2026-12-02 之前，611 被 `outcome()` 归为普通 `reject`：首选白等 6 秒，再逐个打完 100+ 兜底座位，最后只报一句「所有候选座位均失败」——既浪费请求，又把账号级封禁伪装成抢座失败。现已改为：

1. **`henu_main.py`**：新增 `blacklist_message()` / `is_blacklist_signal()` / `_mark_blacklisted()`；`outcome()` 优先识别 611。预热、开门并发、串行重试三条路径一旦命中立即返回，结果携带 `status=blacklisted`、`official_code=611`、`blacklist=true` 和官方原文。
2. **`henu-api.py`**：新增 `apply_blacklist()`，从子进程日志统一识别 `code=611`，把 `reserve` / `signin` / `leave` / `cancel` / `guard` / `recancel` 六个写接口的 `status`、`reason`、`msg` 改写为黑名单语义；`reserve` 响应另带 `data.blacklisted=true`。
3. **前端**：`meta.ts` 把 `blacklisted` 显示为红色「官方黑名单」；`ResultsPanel.vue` 顶部横幅按历史行 `status=blacklisted` 提示受影响账号，不会再提示用户"立即重试"。
4. **本系统 `status` 一览**：`success` / `already` / `dryrun` / **`blacklisted`** / `unavailable` / `waitgate` / `cancelled` / `waiting` / `skipped` / `blocked` / `missing` / `unknown` / `nothing` / `fail` / `error`。其中 `unknown`（官方列表没读到）与 `blacklisted`（官方明确封禁）必须分开，不能都显示成"预约失败"。

### 16.4 排障命令

```bash
# 该账号哪些时刻命中过 611（运行日志，按日期分文件）
sudo -n grep -h "code=611" /srv/negiao/src/database/data/logs/cron_2310130172_*.log | tail -5

# 本地库里被标为黑名单的历史行
sudo -n python3 -c "
import sqlite3
c=sqlite3.connect('file:/srv/negiao/src/database/data/henu.db?mode=ro',uri=True)
for r in c.execute(\"select created_at,username,day,message from reservation_history where status='blacklisted' order by id desc limit 10\"): print(r)
"
```

### 16.5 与 §十五 的关系

[§十五](#十五保底与主动取消机制2026-11-26) 讲的是**事前预防**：把 `guard_round2_action` 设为 `cancel`，在额度用尽前主动取消，从源头不产生违约。
本节讲的是**事后状态**：一旦已经踩满三次违约进入 611，任何配置或重试都救不回来，只能等 7 天到期，到期后先确认第二轮策略已切换再恢复自动预约。

---

> **声明**：本文档仅供学习研究，使用请遵守学校规定。
