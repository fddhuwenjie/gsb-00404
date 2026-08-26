# 堆场服务一致性问题修复报告

## 一、问题汇总

| 编号 | 问题 | 影响文件 |
|------|------|----------|
| 1 | 费用统计与单箱费用计算口径不一致（免费天数、普通/超期费率） | `src/services/feeService.js` |
| 2 | 危险品箱可能分配到不兼容堆位/普通区，封区或容量不足时错误信息不明确 | `src/services/slotService.js`, `src/services/containerService.js` |
| 3 | 移箱事务失败时原堆位、目标堆位、集装箱位置三者状态可能不一致 | `src/services/moveService.js`, `src/services/slotService.js` |

---

## 二、问题一：费用口径一致性

### 2.1 问题描述

修复前存在以下不一致：

- **天数计算方式不同**：单箱计算使用 `Math.ceil(实际时间差/天)`，而统计接口使用 SQL `julianday('now') - julianday(arrival_time)` 浮点差值
- **费率阶梯缺失**：统计接口对所有超期天数仅按普通费率计算，完全忽略超期费率（第8天起）
- **普通费率天数上限不同**：单箱计算有4天普通费率上限（第4-7天），统计接口无此限制

### 2.2 复现请求

启动服务后依次执行：

```bash
# 1. 进场一个20GP普通箱
curl -X POST http://localhost:3000/api/containers/arrival \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"FEE-TEST-01","containerType":"20GP","isDangerous":false}'

# 2. 在数据库中将进场时间改为10天前（模拟超期）
sqlite3 data/yard.db "UPDATE containers SET arrival_time = datetime('now', '-10 days') WHERE container_no = 'FEE-TEST-01';"

# 3. 查询单箱费用（正确：3天免费 + 4天普通×50 + 3天超期×100 = 500 + 200查验费）
curl http://localhost:3000/api/fees/calculate/FEE-TEST-01

# 4. 查询费用统计（修复前错误：只按普通费率50/天计算7天=350，缺少超期费率）
curl "http://localhost:3000/api/fees/stats?startDate=2020-01-01&endDate=2030-12-31"
```

**修复前**：单箱堆存费=500元，统计 estimated_storage_fee=350元（缺少超期费率）
**修复后**：两者一致，estimated_storage_fee=500元

### 2.3 修复内容

- 提取纯函数 `computeStorageFee(containerType, daysInYard)` 和 `computeDaysInYard(arrivalTime)` 供单箱计算和统计接口共用
- `getStorageFeeStats` 改为在 JS 中使用统一函数计算，而非 SQL 中硬编码不一致的逻辑
- `getOverdueContainers` 同样改用统一的 ceil 天数计算
- 统计结果新增 `normal_days_total`、`overtime_days_total`、`total_inspection_fee` 字段

---

## 三、问题二：危险品箱分配与进场原子性

### 3.1 问题描述

修复前存在以下问题：

- `allocateSlot` 未校验堆位箱型兼容性，40GP危险品箱可能被分配到D区的20GP堆位（zone_configs 中配置了优先级2，但无实际校验拦截）
- 堆位分配逻辑在事务外执行，虽然 better-sqlite3 同步执行降低了风险，但不符合原子性原则
- 封区/容量不足时错误信息仅提示"所有可用堆区均已满或封闭"，未区分具体原因

### 3.2 复现请求

```bash
# 场景A：危险品区封区
# 1. 封闭所有危险品区
curl -X POST http://localhost:3000/api/slots/zone/D/seal
curl -X POST http://localhost:3000/api/slots/zone/E/seal

# 2. 尝试危险品箱进场（修复前可能出现不明确错误；修复后明确提示"封区"）
curl -X POST http://localhost:3000/api/containers/arrival \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"DG-FAIL-01","containerType":"20GP","isDangerous":true}'

# 3. 验证无残留数据
curl http://localhost:3000/api/containers/DG-FAIL-01
# 应返回404，不存在集装箱记录

# 场景B：40GP危险品箱不应分配到D区20GP堆位
# 先解封
curl -X POST http://localhost:3000/api/slots/zone/D/unseal
curl -X POST http://localhost:3000/api/slots/zone/E/unseal

# 占满E区
# （通过批量进场或数据库操作）

# 40GP危险品箱进场，修复前可能错误分配到D区20GP堆位
curl -X POST http://localhost:3000/api/containers/arrival \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"DG-40GP-01","containerType":"40GP","isDangerous":true}'
# 修复后：正确分配到E区40GP堆位
```

### 3.3 修复内容

- `allocateSlot` 增加 `isSlotCompatible` 校验，跳过箱型不兼容的堆区规则
- 错误信息区分"封区"、"容量已满"、"箱型不兼容"三种原因
- `containerArrival` 将 `allocateSlot` 调用移入数据库事务内，保证查找+占用原子性
- 事务内增加危险品区/普通区二次校验（defense-in-depth）
- `occupySlot` 增强为预检查+条件更新，错误携带 `code` 属性（`SLOT_SEALED`/`SLOT_OCCUPIED`/`SLOT_UNAVAILABLE`）
- 所有写操作（堆位占用、集装箱记录、进场记录）在同一事务内，失败完全回滚

---

## 四、问题三：移箱事务回滚完整性

### 4.1 问题描述

修复前存在以下问题：

- `releaseSlot` 不校验堆位是否由当前集装箱占用，可能释放错误堆位
- `moveContainer` 未校验原堆位是否存在、是否被占用、占用者是否为当前集装箱
- 更新集装箱位置的 SQL 无条件匹配，未使用乐观锁
- 原堆位为空（数据异常）时未拦截

### 4.2 复现请求

```bash
# 1. 进场两个20GP普通箱
curl -X POST http://localhost:3000/api/containers/arrival \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"MOVE-SRC-01","containerType":"20GP"}'

curl -X POST http://localhost:3000/api/containers/arrival \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"MOVE-OCC-01","containerType":"20GP"}'

# 2. 尝试移到已被占用的堆位（修复前可能错误释放原堆位）
SRC_SLOT=$(curl -s http://localhost:3000/api/containers/MOVE-SRC-01 | jq -r '.data.current_slot')
OCC_SLOT=$(curl -s http://localhost:3000/api/containers/MOVE-OCC-01 | jq -r '.data.current_slot')

curl -X POST http://localhost:3000/api/moves \
  -H "Content-Type: application/json" \
  -d "{\"containerNo\":\"MOVE-SRC-01\",\"targetSlot\":\"$OCC_SLOT\"}"

# 3. 验证三者状态一致性
curl -s http://localhost:3000/api/containers/MOVE-SRC-01 | jq '.data.current_slot'
# 应仍为原堆位 $SRC_SLOT，未被错误释放

curl -s http://localhost:3000/api/slots/$SRC_SLOT | jq '.data'
# is_occupied 应为 1，container_no 应为 MOVE-SRC-01

# 4. 危险品箱移到普通区应失败并回滚
curl -X POST http://localhost:3000/api/containers/arrival \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"MOVE-DG-01","containerType":"20GP","isDangerous":true}'

# 找一个A区空闲堆位尝试移箱（应失败）
curl -X POST http://localhost:3000/api/moves \
  -H "Content-Type: application/json" \
  -d '{"containerNo":"MOVE-DG-01","targetSlot":"A-01-01-2"}'
```

### 4.3 修复内容

- `moveContainer` 事务前增加原堆位三重校验：存在、已占用、占用者为当前集装箱
- `releaseSlot` 增加 `containerNo` 和 `strict` 选项，严格模式下校验堆位占用者
- 更新集装箱位置 SQL 增加 `AND current_slot = ?` 乐观锁条件，防止并发覆盖
- 所有写操作（释放原堆位、占用目标堆位、更新集装箱位置、插入移箱记录）在同一事务内
- 事务任一步骤失败，better-sqlite3 自动回滚全部三个状态

---

## 五、验证命令

### 5.1 运行全部回归测试

```bash
cd /Users/huwenjie/项目/gsb/gsb-00404
npm test
```

预期输出：16 个测试全部通过（3 个测试套件）

### 5.2 分类运行测试

```bash
# 费用口径一致性测试（3个用例）
npm run test:fee

# 危险品分配与原子性测试（6个用例）
npm run test:dangerous

# 移箱事务回滚测试（7个用例）
npm run test:move
```

### 5.3 启动服务进行手动验证

```bash
# 启动服务
npm start

# 健康检查
curl http://localhost:3000/api/health

# 运行已有的验收脚本（如果存在）
bash acceptance_test.sh
```

### 5.4 测试覆盖的用例清单

**费用一致性（fee-consistency.test.js）**
- 2/3/5/7/8/10天等不同天数阶梯的单箱费用计算
- 单箱计算与统计接口的堆存费、普通天数、超期天数完全一致
- 20GP/40GP/40HQ 三种箱型费率验证
- 超期箱列表天数使用 ceil 而非 julianday 浮点

**危险品分配（dangerous-allocation.test.js）**
- 危险品箱只能分配到 D/E 区
- 40GP危险品箱不分配到D区20GP堆位
- 危险品区全封区时返回明确"封区"错误且无残留记录
- 危险品区全满时返回明确"容量已满"错误且无残留记录
- 普通箱不分配到危险品区
- 进场事务原子性（堆位、集装箱、进场记录同生共死）

**移箱事务（move-transaction.test.js）**
- 正常移箱后三者状态正确
- 目标堆位已占用时失败，三者均不变
- 目标堆位已封闭时失败，三者均不变
- 危险品箱移普通区失败，三者均不变
- 移箱失败后不产生移箱记录
- 集装箱无当前堆位时明确报错
- 原堆位被其他箱占用（数据异常）时报错且不修改状态

---

## 六、修改文件清单

| 文件 | 修改类型 |
|------|----------|
| `src/services/feeService.js` | 重构：提取共用计算函数，统一统计口径 |
| `src/services/slotService.js` | 增强：分配兼容性校验、严格释放、明确错误码 |
| `src/services/containerService.js` | 增强：分配移入事务、危险品区二次校验、严格释放 |
| `src/services/moveService.js` | 增强：原堆位三重校验、乐观锁、严格释放 |
| `src/db.js` | 小改：支持 `DB_PATH` 环境变量用于测试 |
| `package.json` | 添加测试脚本 |
| `test/helpers.js` | 新增：测试辅助工具 |
| `test/fee-consistency.test.js` | 新增：费用一致性回归测试 |
| `test/dangerous-allocation.test.js` | 新增：危险品分配回归测试 |
| `test/move-transaction.test.js` | 新增：移箱事务回归测试 |
