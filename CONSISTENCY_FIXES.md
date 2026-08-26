# 堆场服务三类一致性问题：复现请求与验证命令

本文档记录三类一致性问题的复现方式（修复前的错误表现）、修复内容，以及修复后的验证命令。

- 技术栈保持不变：Node.js + Express + SQLite（better-sqlite3），不引入 ORM，路由结构不变。
- 回归测试使用 Node 内置测试框架 `node:test`，**无需安装新依赖**。
- 测试运行在独立临时数据库上（通过环境变量 `YARD_DB_PATH` 注入，见 [db.js](src/db.js#L15-L22)），不污染 `data/yard.db`。

---

## 问题一：费用统计与单箱费用计算口径不一致

### 根因

- 单箱计算 [calculateStorageFee](src/services/feeService.js#L55-L90)：在港天数 `Math.ceil` 向上取整；免费 3 天；第 4-7 天按普通费率（4 天）；第 8 天起按超期费率。
- 统计 [getStorageFeeStats](src/services/feeService.js#L188-L243) 原实现：用 `julianday` 小数差不取整，且**所有超期天数只按普通费率**计算，超期费率（100/150/180 元/天）永远不生效，导致统计金额长期偏低。
- 超期列表 `days_in_yard` 用 `CAST AS INTEGER` 截断取整，与单箱的向上取整也不一致。

修复：抽出共享纯函数 [computeDaysInYard](src/services/feeService.js#L21-L25) 与 [computeStorageFeeByDays](src/services/feeService.js#L27-L48)，单箱计算、统计聚合、超期列表全部走同一口径（免费 3 天、普通费率 4 天、其后超期费率）。

### 复现请求（修复前）

```bash
# 1. 启动服务
npm start

# 2. 进场一个 20GP 箱
curl -X POST http://localhost:3000/api/containers/arrival \
  -H 'Content-Type: application/json' \
  -d '{"containerNo":"FEEBUG","containerType":"20GP"}'

# 3. 把进场时间回拨 30 天（模拟在港 30 天）
sqlite3 data/yard.db "UPDATE containers SET arrival_time = datetime('now','localtime','-30 days') WHERE container_no='FEEBUG';"

# 4a. 单箱费用（正确口径）：4*50 + 23*100 + 200 = 2700
curl http://localhost:3000/api/fees/calculate/FEEBUG

# 4b. 费用统计（修复前错误口径）：estimated_storage_fee 只有约 (30-3)*50 ≈ 1350，
#     与单箱滞港费 2500（不含查验费）明显不一致，超期费率从未生效
curl 'http://localhost:3000/api/fees/stats?startDate=2000-01-01&endDate=2099-12-31'
```

---

## 问题二：危险品箱可能进入非危险品区 / 不兼容堆位，且失败可能留下半条记录

### 根因

- 原 [allocateSlot](src/services/slotService.js#L149-L157) 完全按 `zone_configs` 取位，**没有硬校验**"危险品只能进 D/E、普通箱只能进 A/B/C"，也不校验物理箱型兼容。种子数据中危险品 40GP 的优先级 2 规则指向 D 区 20GP 堆位（备注谎称"会被危险品校验过滤"，实际无过滤）——E 区满/封后，40 尺危险品箱会被塞进 D 区 20 尺堆位。
- 规则接口 [addZoneConfig](src/services/slotService.js#L411-L451) 原来不校验，可写入"危险品→A 区"这类非法规则。
- 堆位选择（SELECT）在事务外、占用（UPDATE）在事务内，选择与占用不在同一原子步骤。

修复：

- 新增 [planSlotAllocation](src/services/slotService.js#L45-L138)：硬过滤堆区类型（危险品↔D/E、普通箱↔A/B/C，任何配置都无法绕过）、按 `COMPATIBLE_MAP` 校验物理箱型，并对每个失败堆区给出明确原因（**已封闭 / 堆位已满 / 无兼容堆位 / 规则非法**）。
- 新增事务内"选中即占用”的 [claimSlotForArrival](src/services/slotService.js#L159-L176)（条件式 `UPDATE ... WHERE is_occupied=0 AND is_sealed=0`）；进场流程 [containerArrival](src/services/containerService.js#L34-L76) 把认领堆位、写集装箱记录、写进场记录放在**同一事务**，任一失败整体回滚，不留半条进场记录。
- [addZoneConfig](src/services/slotService.js#L411-L451) 增加堆区类型与物理箱型校验；[getAvailableSlotCount](src/services/slotService.js#L363-L391) 同步使用相同硬过滤口径。

### 复现请求（修复前）

```bash
BASE=http://localhost:3000

# 场景A：E区（危险品40尺区）封闭后，危险品40GP进场
# 修复后：明确报错，且无集装箱记录、无进场移箱记录、无堆位被占用
curl -X POST $BASE/api/slots/zone/E/seal -H 'Content-Type: application/json' -d '{"reason":"复现"}'

curl -X POST $BASE/api/containers/arrival \
  -H 'Content-Type: application/json' \
  -d '{"containerNo":"DGRBUG","containerType":"40GP","isDangerous":true}'
# 修复前错误表现：成功并分配到 D 区（20GP 堆位，物理不兼容）
# 修复后返回：
# {"success":false,"error":"40GP(危险品) 进场分配失败：E区: 无空闲堆位（...已封闭...）；D区: 无兼容堆位（该区堆位为20GP，40GP箱不可使用）。危险品箱只能分配到危险品区(D/E区)"}

# 确认无半条记录（修复后均应为 0 / 不存在）
curl $BASE/api/containers/DGRBUG
curl "$BASE/api/moves/history?containerNo=DGRBUG"
sqlite3 data/yard.db "SELECT COUNT(*) FROM slots WHERE container_no='DGRBUG';"

# 场景B：写入"危险品→普通区"的非法分配规则（修复前可写入）
curl -X POST $BASE/api/slots/config/rules \
  -H 'Content-Type: application/json' \
  -d '{"container_type":"20GP","is_dangerous":1,"zone":"A","priority":9,"slot_container_type":"20GP"}'
# 修复后返回：{"success":false,"error":"危险品箱只能分配到危险品区(D/E)，不能配置到普通区 A"}
```

---

## 问题三：移箱事务失败时原堆位、目标堆位、箱位置必须同时恢复

### 根因

原移箱流程先 `releaseSlot(原堆位)` 再 `occupySlot(目标堆位)`，失败恢复完全依赖隐式回滚，缺少显式补偿与顺序保证。

修复（[moveService.js](src/services/moveService.js#L42-L114)）：

1. 事务内**先原子占用目标堆位**（失败则在任何变更之前中止），再释放原堆位、更新箱位置、写移箱记录；
2. 任一步失败：事务回滚 + 执行显式补偿 [compensateFailedMove](src/services/moveService.js#L76-L114)：
   - **原堆位**：空闲或仍挂本箱时重新占用（带归属条件，绝不抢占其他箱的堆位）；
   - **目标堆位**：仅当挂在本箱名下时释放（绝不释放其他箱的堆位）；
   - **集装箱 current_slot**：仅当被改到目标堆位时回退为原堆位。

### 复现 / 验证方式

移箱中途失败属于故障场景，回归测试通过故障注入复现（在移箱记录写入时抛出异常，模拟事务后半段失败），随后断言三处状态全部恢复、无残留移箱记录。见 [regression.test.js](test/regression.test.js) 中“问题三”用例：

- `移箱在写记录阶段失败后，原堆位/目标堆位/箱位置全部恢复`
- `移箱在占用目标堆位阶段失败后，目标堆位释放、原堆位不变`
- `移箱成功路径正确更新三处状态并写入移箱记录`
- `危险品箱移箱到普通区被硬校验拒绝且状态不变`

---

## 修复后的验证命令

### 1. 运行回归测试（推荐，一键验证三类问题）

```bash
cd gsb-00404
npm test
```

预期：9 个用例全部通过（`# pass 9 / # fail 0`），覆盖：

| 用例 | 覆盖问题 |
|------|----------|
| 费用统计与单箱费用计算对免费天数/普通费率/超期费率口径一致 | 问题一 |
| 危险品区封区时进场返回明确错误且不留半条进场记录 | 问题二 |
| 危险品区容量不足时明确报错，且不会错放到不兼容堆位/普通区 | 问题二 |
| 分配规则接口拒绝危险品属性与堆区类型不匹配的非法配置 | 问题二 |
| 进场事务写入失败时回滚已占用堆位，不留半条进场记录 | 问题二 |
| 移箱在写记录阶段失败后，原堆位/目标堆位/箱位置全部恢复 | 问题三 |
| 移箱在占用目标堆位阶段失败后，目标堆位释放、原堆位不变 | 问题三 |
| 移箱成功路径正确更新三处状态并写入移箱记录 | 问题三回归 |
| 危险品箱移箱到普通区被硬校验拒绝且状态不变 | 问题二/三 |

### 2. HTTP 端到端验证（使用隔离临时库，不污染正式数据）

```bash
# 启动隔离实例
YARD_DB_PATH=/tmp/yard-verify.db PORT=3999 node server.js &
SRV=$!; sleep 1
B=http://localhost:3999

# 问题二：封危险品区后危险品进场应明确报错且无半条记录
curl -s -X POST $B/api/slots/zone/E/seal -H 'Content-Type: application/json' -d '{"reason":"verify"}'
curl -s -X POST $B/api/containers/arrival -H 'Content-Type: application/json' \
  -d '{"containerNo":"VFY001","containerType":"40GP","isDangerous":true}'
curl -s $B/api/containers/VFY001                       # 预期：箱号不存在
curl -s "$B/api/moves/history?containerNo=VFY001"     # 预期：total=0

# 问题二：非法规则应被拒绝
curl -s -X POST $B/api/slots/config/rules -H 'Content-Type: application/json' \
  -d '{"container_type":"20GP","is_dangerous":1,"zone":"A","priority":9,"slot_container_type":"20GP"}'

# 问题三：正常移箱成功、危险品移普通区被拒
curl -s -X POST $B/api/containers/arrival -H 'Content-Type: application/json' -d '{"containerNo":"VFY002","containerType":"20GP"}'
curl -s -X POST $B/api/moves -H 'Content-Type: application/json' -d '{"containerNo":"VFY002","targetSlot":"A-02-01-1"}'
curl -s -X POST $B/api/moves -H 'Content-Type: application/json' -d '{"containerNo":"VFY002","targetSlot":"D-01-01-1"}'

kill $SRV
rm -f /tmp/yard-verify.db /tmp/yard-verify.db-wal /tmp/yard-verify.db-shm
```

### 3. 既有验收脚本回归

```bash
npm start            # 终端1
./acceptance_test.sh # 终端2，预期全部 PASS
```
