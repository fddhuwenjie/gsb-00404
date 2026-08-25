# 堆场服务三类一致性问题：修复说明、复现与验证

本文件记录三类一致性问题的**复现请求**与**修复后验证命令**。所有修复保持现有
Node.js + better-sqlite3 + Express 路由结构，未引入 ORM 或新的扫描框架。

- 费用口径：[src/services/feeService.js](../src/services/feeService.js)
- 危险品分配：[src/services/slotService.js](../src/services/slotService.js)、[src/services/containerService.js](../src/services/containerService.js)
- 移箱事务：[src/services/moveService.js](../src/services/moveService.js)
- 回归测试：[tests/](../tests)（基于 Node 内置 `node:test`，无新依赖）

---

## 快速验证（一次跑完三类回归测试）

```bash
npm test
```

期望输出：`# pass 12`、`# fail 0`。每个测试文件使用独立的临时 SQLite 库
（通过环境变量 `YARD_DB_PATH` 隔离），不会污染 `data/yard.db`。

如需针对单个问题运行：

```bash
node --test tests/fee.consistency.test.js       # 问题一
node --test tests/dangerous.allocation.test.js  # 问题二
node --test tests/move.rollback.test.js         # 问题三
```

---

## 问题一：费用统计与单箱费用计算口径一致

### 计费口径（统一）
- 免费天数 `FREE_DAYS = 3`
- 普通费率封顶天数 `NORMAL_DAYS_CAP = 4`（免费期后前 4 天按普通费率）
- 超过封顶天数按超期费率
- 在场天数一律按 `Math.ceil`（不足一天按一天）

费率表（`STORAGE_FEE_RATES`）：

| 箱型 | 普通费率 | 超期费率 |
|------|---------|---------|
| 20GP | 50 | 100 |
| 40GP | 80 | 150 |
| 40HQ | 100 | 180 |

### 修复前的问题
`getStorageFeeStats` 的 SQL 使用 `julianday` 的**分数天数**，且对全部计费天数只乘
**普通费率**，既无免费期后普通费率封顶、也无超期费率。导致同一箱在
「统计」与「单箱计算」两处金额不同。

### 复现请求（修复前会不一致）

启动服务：

```bash
npm start
```

准备一个在场 11 天的 20GP 箱（示例通过 API 进场后需手工把 `arrival_time` 调早；
更直接的复现见回归测试）。对比两个接口：

```bash
# 单箱费用计算
curl -s "http://localhost:3000/api/fees/calculate/CONTAINER_NO"

# 费用统计（按箱型汇总）
curl -s "http://localhost:3000/api/fees/stats?startDate=2000-01-01&endDate=2100-01-01"
```

- 修复前：单箱 `storageFee` 与统计中该箱型 `estimated_storage_fee` 口径不同
  （例：单箱 600 vs 统计 350）。
- 修复后：统计的 `estimated_storage_fee` 等于同箱型各单箱 `storageFee` 的累加。

### 修复后验证

```bash
node --test tests/fee.consistency.test.js
```

覆盖：单箱分级计费、免费期边界、纯普通费率区间、多箱型逐箱对账、纯函数口径。

---

## 问题二：危险品箱只能分配到危险品区

### 规则
- 危险品箱只能进入危险品区 **D / E**；普通箱只能进入普通区 **A / B / C**。
- 堆位箱型必须与集装箱箱型兼容。
- 危险品区**封闭或容量不足**时：返回明确错误，且**不留下半条进场记录**
  （`containers` 与 `move_records` 均无新增）。

### 修复前的问题
`allocateSlot` 直接按 `zone_configs` 规则查堆位，未校验危险品区与箱型兼容性。
当危险品首选区（如 E 区）封闭时，会按兜底规则把 40GP 危险品箱分配到
**D 区的 20GP 堆位**——既跨区又不兼容。

### 复现请求（修复前会错误进场）

```bash
npm start

# 1) 封闭危险品区 E（40GP 危险品首选区）
curl -s -X POST "http://localhost:3000/api/slots/zone/E/seal" \
  -H "Content-Type: application/json" -d '{"reason":"演示"}'

# 2) 让一个 40GP 危险品箱进场
curl -s -X POST "http://localhost:3000/api/containers/arrival" \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"DZ-DEMO","containerType":"40GP","isDangerous":true,"operator":"demo"}'
```

- 修复前：进场成功，被分配到 `D-xx-xx-x`（20GP 堆位，危险品区 D）——错误。
- 修复后：返回明确错误（`...所有可用堆区均已满或封闭...` 或危险品区不可用提示），
  且 `GET /api/containers/DZ-DEMO` 返回 404、无移动记录残留。

清理演示环境：

```bash
curl -s -X POST "http://localhost:3000/api/slots/zone/E/unseal"
```

### 修复后验证

```bash
node --test tests/dangerous.allocation.test.js
```

覆盖：危险品箱正常入危险品区、危险品区全封时明确报错且无半条记录、
40GP 危险品箱不回落到 D 区 20GP 堆位、普通箱不入危险品区。

---

## 问题三：移箱事务失败时恢复三处位置

### 规则
移箱失败时，必须同时恢复：**原堆位**、**目标堆位**、**集装箱当前位置**，
不得出现「箱已离开原位但未到目标位」或「两个堆位状态错乱」。

### 现状与加固
`moveContainer` 已使用 `db.transaction()` 包裹释放原堆位、占用目标堆位、更新集装箱
位置、写移动记录四步；任一步抛错都会整体回滚。本次为该行为**补充回归测试**，
在两个不同阶段注入失败以锁定回滚保证，防止后续改动破坏事务边界。

### 复现请求

```bash
npm start

# 正常移箱（成功路径）
curl -s -X POST "http://localhost:3000/api/moves" \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"SOME_NO","targetSlot":"A-01-02-1","operator":"demo","reason":"演示"}'
```

失败路径（事务中途报错）无法仅靠 HTTP 稳定构造，故通过回归测试注入失败来验证回滚。

### 修复后验证

```bash
node --test tests/move.rollback.test.js
```

覆盖：占用目标堆位阶段失败、写移动记录阶段失败（均校验三处位置完整恢复、
无残留移动记录）、以及成功移箱正常更新三处位置。
