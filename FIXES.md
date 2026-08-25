# 堆场服务三类一致性问题修复说明

## 问题 1：费用统计与单箱费用计算口径不一致

### 问题描述

- `GET /api/fees/calculate/:containerNo`（单箱计算）：免费 3 天，第 4~7 天按普通费率，第 8 天起按超期费率，天数向上取整。
- `GET /api/fees/stats`（费用统计）：原 SQL 只对超出免费期的全部天数乘普通费率，不向上取整、不分超期档，同一只箱在两个接口的金额不一致。

### 修复方式

新增统一计费函数 `computeStorageFeeBreakdown`（[feeService.js](src/services/feeService.js)），单箱计算与费用统计逐箱调用同一函数后汇总，免费天数、普通费率档、超期费率档完全同源。

### 复现请求

```bash
# 启动服务
npm start   # 默认 http://localhost:3000

# 进场一只 20GP 普通箱
curl -s -X POST http://localhost:3000/api/containers/arrival \
  -H 'Content-Type: application/json' \
  -d '{"containerNo":"FEE-DEMO-1","containerType":"20GP","isDangerous":false,"operator":"demo"}'

# 把进场时间回拨 10 天（落入超期档）
sqlite3 data/yard.db "UPDATE containers SET arrival_time = datetime('now','localtime','-10 days') WHERE container_no='FEE-DEMO-1';"
```

### 修复后验证命令

```bash
# 单箱计算：storageFee = 4*50 + 超期天数*100
curl -s http://localhost:3000/api/fees/calculate/FEE-DEMO-1

# 统计接口：estimated_storage_fee 必须与上面 storageFee 完全一致
curl -s "http://localhost:3000/api/fees/stats?startDate=2020-01-01&endDate=2099-12-31"

# 回归测试
npm test -- test/feeConsistency.test.js
```

实测输出（回拨 10 天的 20GP）：单箱 `"storageFee":600`，统计 `"estimated_storage_fee":600`，一致。

---

## 问题 2：危险品箱分配约束与错误提示

### 问题描述

- `allocateSlot` 只按 `zone_configs` 配置选区，不校验危险品属性。配置表中带有一条 `40GP(危险品) -> D区(20GP堆位)` 的错误规则，原代码会静默使用，把危险品 40GP 分进箱型不兼容的堆位；若配置指向普通区，危险品箱也会直接进入普通区。
- 封区与容量不足报错混在一起，无法区分。
- 分配发生在事务之外，失败路径缺乏"不留半条进场记录"的保证。

### 修复方式

- [slotService.js](src/services/slotService.js) `allocateSlot`：危险品箱只允许进入危险品区（D/E）、普通箱只允许进入普通区（A/B/C），非法配置与箱型不兼容的规则直接拒绝并记录原因；错误信息明确区分 `X区已封闭` 与 `X区容量不足`。
- [containerService.js](src/services/containerService.js) `containerArrival`：堆位分配、占用、箱记录、进场记录纳入同一事务，任一步失败整体回滚。

### 复现请求

```bash
# 封掉全部危险品区
curl -s -X POST http://localhost:3000/api/slots/zone/D/seal \
  -H 'Content-Type: application/json' -d '{"reason":"消防演练"}'
curl -s -X POST http://localhost:3000/api/slots/zone/E/seal \
  -H 'Content-Type: application/json' -d '{"reason":"泄漏处置"}'

# 危险品箱进场：必须报明确封区错误
curl -s -X POST http://localhost:3000/api/containers/arrival \
  -H 'Content-Type: application/json' \
  -d '{"containerNo":"DGR-DEMO-1","containerType":"20GP","isDangerous":true,"operator":"demo"}'
```

### 修复后验证命令

```bash
# 上述进场请求返回：
# {"success":false,"error":"无法为 20GP(危险品) 分配危险品区堆位：D区已封闭，无法分配","code":400}

# 不留半条进场记录：列表为空
curl -s "http://localhost:3000/api/containers?status=in_yard"

# 解封 D 区后危险品箱只能进入危险品区
curl -s -X POST http://localhost:3000/api/slots/zone/D/unseal
curl -s -X POST http://localhost:3000/api/containers/arrival \
  -H 'Content-Type: application/json' \
  -d '{"containerNo":"DGR-DEMO-2","containerType":"20GP","isDangerous":true,"operator":"demo"}'
# 返回 "zone":"D"

# 回归测试（含非法配置拒绝、封区错误、满区错误、普通箱不进危险品区）
npm test -- test/dangerousAllocation.test.js
```

---

## 问题 3：移箱事务失败必须完整回滚

### 问题描述

移箱需要同时变更三处状态：释放原堆位、占用目标堆位、更新集装箱 `current_slot`，并写入移箱记录。任何一步失败都必须全部恢复，否则会出现"箱已释放原位但目标位没占上"之类的脏状态。

### 修复/保障方式

[moveService.js](src/services/moveService.js) `moveContainer` 的全部写操作保持在单个 `db.transaction` 中，任一步抛错由 better-sqlite3 自动整体回滚，同时恢复原堆位、目标堆位和集装箱当前位置，且不残留移箱记录。本次补充回归测试锁定该行为。

### 复现与验证命令

移箱故障无法在正常 API 下稳定触发，回归测试通过两种方式模拟失败并断言完整回滚：

```bash
# 回归测试：
# 1) 模拟"占用目标堆位"中途抛错（此时原堆位已被释放）
# 2) 模拟"写入移箱记录"最后一步失败
# 断言：container.current_slot 仍为原堆位、原堆位仍被占用、
#       目标堆位空闲无残留箱号、无新增移箱记录
npm test -- test/moveRollback.test.js
```

正常移箱路径可用 HTTP 验证：

```bash
curl -s -X POST http://localhost:3000/api/moves \
  -H 'Content-Type: application/json' \
  -d '{"containerNo":"FEE-DEMO-1","targetSlot":"A-01-01-2","operator":"demo"}'
curl -s http://localhost:3000/api/slots/A-01-01-2
```

---

## 全部回归测试

```bash
npm test
# 12 个用例全部通过（node:test，使用内存数据库，不影响 data/yard.db）
```
