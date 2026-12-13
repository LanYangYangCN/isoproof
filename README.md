# isoproof

**你的负载到底需要哪一级隔离？** 不是靠经验猜，也不是等线上丢了数据再回头查。

isoproof 读一份「表 + 不变量 + 若干事务」的负载描述，**穷举所有交错**，找出能破坏
不变量的那个调度，然后回答三件事：

1. 这一级隔离下，你的不变量守得住吗？（守不住 → 打印反例调度）
2. 如果守不住，是哪种异常？丢更新 / 写偏斜 / 不可重复读 / 幻读。
3. **最弱哪一级够用**，以及用它的代价（多少次回滚、多少次死锁）。

零依赖，离线可跑，`node >= 20`。没有数据库连接，没有 Docker，没有 `npm install`。

```console
$ node bin/isoproof.mjs check examples/fixtures/transfer-lost-update.json --level rc
isoproof 0.1.0 · transfer-lost-update · READ COMMITTED
模型：statement-level snapshot + row write locks

结论：VULNERABLE（退出码 1）
不变量：sum(accounts.balance) == 150

发现：
  [error] IS002  2 commit(s) left sum(accounts.balance) == 150 false; the conflict graph has a cycle (T1 → T2 → T1)
  [warn ] IS010  T1 and T2 both wrote accounts#1, and one of them read it before writing

反例（第 1 个，共保留 2 个 / 实际 2 次提交破坏不变量）：
    1  T1  SELECT balance FROM accounts WHERE id = 1  →  #1
    2  T2  SELECT balance FROM accounts WHERE id = 1  →  #1
    3  T1  UPDATE accounts SET balance = @b1 - 100 WHERE id = 1  →  100 → 0
    4  T1  UPDATE accounts SET balance = balance + 100 WHERE id = 2  →  50 → 150
    5  T1  COMMIT（seq 1）
    6  T2  UPDATE accounts SET balance = @b2 - 50 WHERE id = 1  →  0 → 50
    7  T2  UPDATE accounts SET balance = balance + 50 WHERE id = 2  →  150 → 200
    8  T2  COMMIT（seq 2）

终态：
  accounts#1  { balance: 50, id: 1 }
  accounts#2  { balance: 200, id: 2 }
不变量实际值：sum(accounts.balance) == 150 → 250
串行可达性：该终态不被 2 个串行顺序中的任何一个产生 → 并发导致

搜索规模：22 个状态 / 4 个完整调度 / 2 次不变量破坏
```

---

## 它解决的具体痛点

「这个事务该用 READ COMMITTED 还是 SERIALIZABLE？」在生产里通常靠三件事决定：
DBA 的经验、框架的默认值、以及一次真实的数据事故。三种都不便宜。

现有工具大多在**事后**工作：给你一段已经发生的执行历史，告诉你它可不可串行化。
但你要的答案在**事前**：「我这份代码，在 RC 下会不会丢更新？」这需要从负载本身
出发去枚举调度，而不是从一段历史出发去判性质。

isoproof 做的就是这件事。它的输出不是「可能有风险」，而是一条具体的交错：

```console
$ node bin/isoproof.mjs check examples/fixtures/oncall-write-skew.json --level rr
isoproof 0.1.0 · oncall-write-skew · REPEATABLE READ / SNAPSHOT ISOLATION
模型：transaction snapshot + first-updater-wins abort

结论：VULNERABLE（退出码 1）
不变量：count(doctors WHERE on_call = 1) >= 1

发现：
  [error] IS002  2 commit(s) left count(doctors WHERE on_call = 1) >= 1 false; the conflict graph has a cycle (T1 → T2 → T1)
  [warn ] IS011  T1 and T2 read rows the other wrote, then wrote disjoint rows

反例（第 1 个，共保留 2 个 / 实际 2 次提交破坏不变量）：
    1  T1  SELECT on_call FROM doctors WHERE id = 2  →  #2
    2  T2  SELECT on_call FROM doctors WHERE id = 1  →  #1
    3  T1  UPDATE doctors SET on_call = 0 WHERE id = 1  →  1 → 0
    4  T1  COMMIT（seq 1）
    5  T2  UPDATE doctors SET on_call = 0 WHERE id = 2  →  1 → 0
    6  T2  COMMIT（seq 2）

终态：
  doctors#1  { id: 1, on_call: 0 }
  doctors#2  { id: 2, on_call: 0 }
不变量实际值：count(doctors WHERE on_call = 1) >= 1 → 0
串行可达性：该终态不被 2 个串行顺序中的任何一个产生 → 并发导致

搜索规模：12 个状态 / 3 个完整调度 / 2 次不变量破坏
```

---

## 30 秒上手

```console
$ node bin/isoproof.mjs levels
isoproof 0.1.0 · 已建模的隔离级别

  read-committed  (rc)
    机制：statement-level snapshot + row write locks
    保证：no dirty reads; no lost update inside a single UPDATE statement
    仍暴露：non-repeatable reads, phantoms, application-level lost updates, write skew

  repeatable-read  (rr)
    机制：transaction snapshot + first-updater-wins abort
    保证：stable reads for the whole transaction; concurrent writes to the same row abort
    仍暴露：write skew, read-only anomalies, phantoms

  serializable  (ser)
    机制：strict two-phase locking with row + predicate locks (blocking)
    保证：conflict-serializable: no interleaving can produce a non-serial state
    仍暴露：nothing by construction; pays in blocking and deadlock aborts

未建模：READ UNCOMMITTED（几乎没有生产引擎实现它）、混合级别（同一负载里不同事务用不同级别）。
```

```console
$ node bin/isoproof.mjs rules
isoproof 0.1.0 · 规则表（18 条）

  IS001  [error]  invariant broken without concurrency
        some serial order of the same transactions already violates the invariant: this is a workload bug, no isolation level can fix it
  IS002  [error]  level vulnerable
        a concurrent schedule reaches a state that no serial order can reach, and that state violates the invariant
  IS003  [warn ]  anomaly unclassified
        the counterexample is real but matches neither lost-update nor write-skew; the schedule is printed for manual reading
  IS010  [warn ]  lost update
        two committed transactions wrote the same row, and at least one of them read that row before writing it
  IS011  [warn ]  write skew
        two committed transactions read rows the other one wrote (an rw cycle) while writing disjoint rows
  IS012  [info ]  non-repeatable read
        the same row was read twice inside one transaction and returned different values
  IS013  [info ]  phantom read
        the same predicate was read twice inside one transaction and matched a different set of rows
  IS020  [info ]  write conflict abort
        a snapshot-isolation transaction was aborted because the row it wanted to write changed after its snapshot
  IS021  [warn ]  deadlock abort
        every remaining transaction was blocked on a lock; the lowest-numbered one was aborted to make progress
  IS022  [info ]  statement blocked
        a two-phase-locking statement could not run until another transaction released its lock
  IS030  [info ]  protected only by aborts
        the level keeps the invariant, but every interleaving that would break it ends in an abort: the application must handle serialization failures
  IS031  [info ]  level stronger than needed
        a weaker level already protects the invariant, so the current level pays for guarantees this workload does not use
  IS040  [abstn]  enumeration truncated
        the state space exceeded the bound, so "no counterexample" is not a proof; raise --max-states or shrink the workload
  IS041  [abstn]  unsupported statement
        the statement is outside the modelled SQL subset, so the run cannot claim anything
  IS042  [abstn]  empty workload
        no transactions or no steps: nothing to prove, and an empty run must not report success
  IS043  [abstn]  evidence conflict
        the dependency graph and the serial-reachability check disagree about the same counterexample; the tool refuses to pick a winner
  IS044  [info ]  serial orders capped
        there are more transactions than the exhaustive serial-order bound, so serial reachability used declaration order only
  IS045  [abstn]  invariant uncomputable
        the invariant has no value at some commit boundary (empty table, missing or non-numeric column); an uncomputable invariant is not a passing one
```

一份负载长这样（`examples/fixtures/transfer-lost-update.json`）：

```json
{
  "name": "transfer-lost-update",
  "tables": {
    "accounts": { "rows": [{ "id": 1, "balance": 100 }, { "id": 2, "balance": 50 }] }
  },
  "invariant": { "kind": "sum", "table": "accounts", "column": "balance", "op": "==", "value": 150 },
  "transactions": [
    {
      "id": "T1",
      "steps": [
        { "sql": "SELECT balance FROM accounts WHERE id = 1", "as": "b1" },
        { "sql": "UPDATE accounts SET balance = @b1 - 100 WHERE id = 1" },
        { "sql": "UPDATE accounts SET balance = balance + 100 WHERE id = 2" }
      ]
    },
    {
      "id": "T2",
      "steps": [
        { "sql": "SELECT balance FROM accounts WHERE id = 1", "as": "b2" },
        { "sql": "UPDATE accounts SET balance = @b2 - 50 WHERE id = 1" },
        { "sql": "UPDATE accounts SET balance = balance + 50 WHERE id = 2" }
      ]
    }
  ]
}
```

`invariant` 是**必须始终成立**的性质：任何一次提交之后它都得为真，否则就算破坏。
没有不变量的负载在 isoproof 里是非法输入 —— 没有属性就没有证明。

---

## 结论与退出码

| 退出码 | 结论 | 含义 |
| --- | --- | --- |
| 0 | `PROTECTED` | 所有交错都搜过，没有一条能破坏不变量 |
| 1 | `VULNERABLE` | 存在反例：并发能到达一个串行顺序到不了、且违反不变量的状态 |
| 1 | `BROKEN` | 不并发就坏了：某个串行顺序本身就违反不变量，换级别救不了 |
| 2 | 用法错误 | 参数不对、文件读不到、JSON 非法、负载结构不合法 |
| 3 | `UNKNOWN` | 证据不足，拒绝下结论（截断 / 超纲语句 / 空负载 / 证据冲突 / 不可计算） |

`VULNERABLE` 和 `BROKEN` 共用退出码 1 是刻意的：**两者都要求你改代码**，
CI 里都该拦住。区别在屏幕上第一行 —— 一个是「你的级别不够」，一个是「你的负载本身错了」。

```console
$ node bin/isoproof.mjs check examples/fixtures/transfer-atomic.json --level rc
isoproof 0.1.0 · transfer-atomic · READ COMMITTED
模型：statement-level snapshot + row write locks

结论：PROTECTED（退出码 0）
不变量：sum(accounts.balance) == 150

发现：
  [info ] IS022  2 statements had to wait for a lock held by another transaction

搜索规模：9 个状态 / 2 个完整调度 / 0 次不变量破坏
```

```console
$ node bin/isoproof.mjs check examples/fixtures/transfer-lost-update.json --level rc
isoproof 0.1.0 · transfer-lost-update · READ COMMITTED
模型：statement-level snapshot + row write locks

结论：VULNERABLE（退出码 1）
不变量：sum(accounts.balance) == 150

发现：
  [error] IS002  2 commit(s) left sum(accounts.balance) == 150 false; the conflict graph has a cycle (T1 → T2 → T1)
  [warn ] IS010  T1 and T2 both wrote accounts#1, and one of them read it before writing

反例（第 1 个，共保留 2 个 / 实际 2 次提交破坏不变量）：
    1  T1  SELECT balance FROM accounts WHERE id = 1  →  #1
    2  T2  SELECT balance FROM accounts WHERE id = 1  →  #1
    3  T1  UPDATE accounts SET balance = @b1 - 100 WHERE id = 1  →  100 → 0
    4  T1  UPDATE accounts SET balance = balance + 100 WHERE id = 2  →  50 → 150
    5  T1  COMMIT（seq 1）
    6  T2  UPDATE accounts SET balance = @b2 - 50 WHERE id = 1  →  0 → 50
    7  T2  UPDATE accounts SET balance = balance + 50 WHERE id = 2  →  150 → 200
    8  T2  COMMIT（seq 2）

终态：
  accounts#1  { balance: 50, id: 1 }
  accounts#2  { balance: 200, id: 2 }
不变量实际值：sum(accounts.balance) == 150 → 250
串行可达性：该终态不被 2 个串行顺序中的任何一个产生 → 并发导致

搜索规模：22 个状态 / 4 个完整调度 / 2 次不变量破坏
```

```console
$ node bin/isoproof.mjs check examples/fixtures/too-large.json
isoproof 0.1.0 · too-large · READ COMMITTED
模型：statement-level snapshot + row write locks

结论：UNKNOWN（退出码 3）
不变量：sum(counters.value) >= 0

发现：
  [abstn] IS040  workload has 20 statements, above the bound of 18

搜索规模：0 个状态 / 0 个完整调度 / 0 次不变量破坏
```

```console
$ node bin/isoproof.mjs check examples/fixtures/this-file-does-not-exist.json
错误：读不到 examples/fixtures/this-file-does-not-exist.json：ENOENT
```

---

## 阶梯：最弱可用级别

`check` 回答「这一级行不行」。`ladder` 回答真正有用的那个问题：**哪一级刚好够**。

```console
$ node bin/isoproof.mjs ladder examples/fixtures/transfer-lost-update.json
isoproof 0.1.0 · transfer-lost-update · 隔离级别阶梯
不变量：sum(accounts.balance) == 150

  read-committed   VULNERABLE  2 次提交破坏不变量（IS002）
  repeatable-read  PROTECTED   依赖 2 次写冲突回滚（IS030）
  serializable     PROTECTED   依赖 1 次死锁回滚（IS021）

最弱可用级别：repeatable-read
```

读法：

- `read-committed` 被击穿 —— 两份转账都从同一个旧余额出发，后提交的那份把前一份覆盖了。
- `repeatable-read` 守住了，但**靠回滚**：它让后写者失败。你的应用必须能重试，
  否则它只是把丢数据换成了报错。
- `serializable` 也守住了，代价是死锁回滚。
- 所以最弱可用级别是 `repeatable-read`，而它要求你实现重试。

写偏斜的例子更极端 —— 只有 `SERIALIZABLE` 挡得住：

```console
$ node bin/isoproof.mjs ladder examples/fixtures/oncall-write-skew.json
isoproof 0.1.0 · oncall-write-skew · 隔离级别阶梯
不变量：count(doctors WHERE on_call = 1) >= 1

  read-committed   VULNERABLE  2 次提交破坏不变量（IS002）
  repeatable-read  VULNERABLE  2 次提交破坏不变量（IS002）
  serializable     PROTECTED   依赖 1 次死锁回滚（IS021）

最弱可用级别：serializable
```

两个医生同时看到「还有别人在值班」，于是各自下线，最后没人值班。
两笔写的是**不同的行**，行锁看不见这个冲突 —— 这就是写偏斜，也是
「用 SI 就安全了」这个说法最常翻车的地方。

---

## 为什么不是又一个「检测执行历史」的工具

| 项目 | 输入 | 输出 | 与 isoproof 的关系 |
| --- | --- | --- | --- |
| [Elle](https://github.com/jepsen-io/elle)（Jepsen） | 一段真实执行历史 | 这段历史是否可串行化、属于哪类异常 | 事后判定；需要先跑出历史，且不回答「该用哪一级」 |
| [`aphyr/gretchen`](https://github.com/aphyr/gretchen)（66★） | 一段执行历史（寄存器上的读/写） | 用约束求解判定该历史是否可串行化 | 事后判定，且**没有谓词表示，明确说明无法验证幻读**；也不给级别建议 |
| `changemyminds/Transaction-Isolation-Level-Issue`（19★） | 内置场景 + 真实数据库 | 一张「哪一级在哪个引擎下会出现哪种异常」的实测表 | 实测真实引擎；场景固定，不可换负载，结论依赖引擎版本 |
| `BOTIROFF-D/adya`（0★） | 一段执行历史 | 依赖图，检出 G0/G1a/G1b/G1c/G2-item | 事后判定；不含「枚举负载的所有交错」 |
| `ShabnamRad/VerIso`（3★，VLDB 2025） | 隔离级别协议的形式化模型 | 用 Isabelle/HOL 证明协议满足某级保证 | 协议级形式化；需要 Isabelle 工具链；不针对某份具体负载 |
| `abdikadirjerry/js-mvcc-snapshot-isolation-studio`（2★） | 内置的单个场景 | React 动画演示写偏斜 | 教学演示；固定场景，不可换负载 |
| `Haichennn/transaction-serializability-checker`（0★） | 终端输入的执行历史 | conflict-serializable 是/否 | 事后判定；只判可串行化，不建模隔离级别 |
| **isoproof** | **负载（表 + 不变量 + 事务）** | **反例调度 + 异常分类 + 最弱可用级别与代价** | — |

差别的实质：别人问「这段历史有没有问题」，isoproof 问「这份代码需要哪一级」。
前者要你先把系统跑起来，后者在写代码的时候就能回答。

还有一个更具体的差别值得指出：gretchen 的 README 自己写明「没有谓词表示，所以无法验证幻读」。
幻读恰恰是「行锁 vs 谓词锁」这条分界线上的东西 —— 而 isoproof 的 `IS013` 和
`rw-pred` 边就是为了这条线存在的。这不是功能多少的问题，是「哪一级够用」这个问题
在缺了谓词之后根本没法回答。

（竞品信息来自 2026-12 的 GitHub 检索与 README 正文核对；`isoproof` / `isolationproof` /
`txproof` / `levelproof` / `isolation-audit` / `isolation-lint` 六个 npm 包名当时全部未注册。）

---

## 建模边界（先说清楚不做什么）

三个隔离级别是**可执行的机制模型**，不是口头描述：

| 级别 | 快照 | 写冲突检查 | 读锁 | 谓词锁 | 机制 |
| --- | --- | --- | --- | --- | --- |
| `read-committed` | 语句级 | 无 | 无 | 无 | 语句级快照 + 行写锁 |
| `repeatable-read` | 事务级 | 有（first-updater-wins） | 无 | 无 | 事务级快照，后写者回滚 |
| `serializable` | 最新 | 无 | 有 | 有 | strict 2PL，阻塞而非回滚 |

`read-committed` / `repeatable-read` / `serializable` 分别对应 PostgreSQL 默认、
MySQL InnoDB 默认、以及严格两阶段锁。**不建模** READ UNCOMMITTED（几乎没有生产
引擎真的实现它）和混合级别（同一负载里不同事务用不同级别）—— 后者被显式拒绝，
因为「按事务分别建模」会让状态空间再乘一个维度，而现实里没人这么干。

SQL 子集刻意很小，只认三种形状：

```
SELECT <cols | * | COUNT(*)> FROM t [WHERE col = <int|string>]
UPDATE t SET col = <col ± int | @bind ± int | literal> WHERE col = <int|string>
INSERT INTO t (cols) VALUES (literals)
```

`JOIN`、`DELETE`、`OR` 谓词、多列 `SET` 一律**拒绝**，退出码 3，并指出是哪条语句：

```console
$ node bin/isoproof.mjs check examples/fixtures/unsupported-delete.json
isoproof 0.1.0 · unsupported-delete · 无法建模

结论：UNKNOWN（退出码 3）
发现：
  [abstn] IS041  unsupported statement (only SELECT / UPDATE / INSERT are modelled): DELETE FROM accounts WHERE id = 1

已建模的语句形状：
  SELECT <cols|*|COUNT(*)> FROM t [WHERE col = <int|string>]
  UPDATE t SET col = <col ± int | @bind ± int | literal> WHERE col = <int|string>
  INSERT INTO t (cols) VALUES (literals)
其余语句一律弃权：猜一个语义比拒绝更危险。
```

拒绝不是缺陷，是这个工具唯一诚实的姿势：猜一个语义比拒绝危险得多。

---

## 弃权语义：证据不足就闭嘴

这是整个工具最要紧的部分。四种情况一律 `UNKNOWN`（退出码 3），绝不落进「没问题」：

| 规则 | 什么时候 | 为什么不能给结论 |
| --- | --- | --- |
| `IS040` | 状态数或语句数超过上限 | 搜了一半的「没找到反例」不是证明 |
| `IS041` | 语句超出建模子集 | 没建模的语义不能假装检查过 |
| `IS042` | 没有事务 / 没有语句 | 空跑出来的「通过」是空真 |
| `IS043` | 冲突图与串行可达性互相矛盾 | 两个证据打架时，工具不该挑一个信 |
| `IS044` | 事务数超过 5，串行顺序退化成声明顺序 | 这是**降级**，会写进输出而不是悄悄发生 |
| `IS045` | 不变量在某次提交时**算不出值** | 「算不出来」不等于「成立」 |

`IS045` 值得单独说：表里有一行缺了不变量依赖的列，或者表是空的，
`sum(balance)` 就没有值。把「没有值」当成 0 或当成违反，都会给出一个
看起来正常但错误的结论。isoproof 的选择是：报 `UNKNOWN`，并说清楚是哪一行缺了什么。

---

## 规则表

18 条规则，`npm run sync` 保证每一条都至少有一个真实输入能让它触发（不是「代码里
出现过这个字符串」，而是「跑一遍真的打印出来了」）。

| 规则 | 级别 | 含义 |
| --- | --- | --- |
| `IS001` | error | 串行执行就违反不变量 —— 负载的 bug，换级别救不了 |
| `IS002` | error | 这一级被击穿：并发到达了串行到不了的状态 |
| `IS003` | warn | 反例是真的，但既不是丢更新也不是写偏斜 —— 打印调度让人读 |
| `IS010` | warn | 丢更新：两个已提交事务写了同一行，且其中一个先读后写 |
| `IS011` | warn | 写偏斜：互相读了对方要写的行，却写了不相交的行 |
| `IS012` | info | 不可重复读：同一行读了两次，值不同 |
| `IS013` | info | 幻读：同一个谓词读了两次，匹配集合不同 |
| `IS020` | info | 快照隔离下因写冲突回滚 |
| `IS021` | warn | 死锁：所有事务都被锁挡住，中止编号最小的那个 |
| `IS022` | info | 2PL 下有语句等待了别人的锁 |
| `IS030` | info | 只靠回滚保护 —— 应用必须处理序列化失败 |
| `IS031` | info | 级别比需要的更强，白付保证成本 |
| `IS040` | abstain | 枚举被截断 |
| `IS041` | abstain | 语句超纲 |
| `IS042` | abstain | 空负载 |
| `IS043` | abstain | 证据冲突 |
| `IS044` | abstain | 串行顺序被截断 |
| `IS045` | abstain | 不变量不可计算 |

---

## 命令参考

```
isoproof check <workload.json> [--level <rc|rr|ser>] [--json] [--max-states N]
isoproof ladder <workload.json> [--level <rc|rr|ser>] [--json] [--max-states N]
isoproof levels
isoproof rules
isoproof version
isoproof help
```

- `--level` 把整份负载钉在某一级（覆盖文件里的 `isolation`）；不给就用文件声明的，
  再不给就按 `read-committed`。
- `--max-states N` 调状态上限，默认 50000。调小会更容易触发 `IS040`（弃权）。
- `--json` 输出机器可读结果，**退出码不变** —— 脚本里可以只看退出码。

```console
$ node bin/isoproof.mjs check examples/fixtures/transfer-lost-update.json --json
{
  "tool": "isoproof",
  "version": "0.1.0",
  "workload": "transfer-lost-update",
  "level": "read-committed",
  "verdict": "vulnerable",
  "exitCode": 1,
  "invariant": "sum(accounts.balance) == 150",
  "findings": [
    {
      "code": "IS002",
      "severity": "error",
      "title": "level vulnerable",
      "message": "2 commit(s) left sum(accounts.balance) == 150 false; the conflict graph has a cycle (T1 → T2 → T1)",
      "data": {
        "cycle": [
          "T1",
          "T2"
        ]
      }
    },
    {
      "code": "IS010",
      "severity": "warn",
      "title": "lost update",
      "message": "T1 and T2 both wrote accounts#1, and one of them read it before writing",
      "data": {
        "table": "accounts",
        "key": "1",
        "txns": [
          0,
          1
        ]
      }
    }
  ],
  "stats": {
    "states": 22,
    "schedules": 4,
    "violations": 2,
    "aborts": 0,
    "deadlocks": 0,
    "blockedAttempts": 4,
    "truncated": false,
    "truncationReason": null,
    "serialOrders": 2,
    "serialCapped": false,
    "seriallyReachable": false
  },
  "counterexample": {
    "events": [
      {
        "type": "read",
        "txn": 0,
        "sql": "SELECT balance FROM accounts WHERE id = 1",
        "table": "accounts",
        "keys": [
          "1"
        ],
        "count": false,
        "values": [
          {
            "key": "1",
            "values": {
              "id": 1,
              "balance": 100
            },
            "writer": "INIT",
            "seq": 0
          }
        ],
        "predicate": {
          "column": "id",
          "value": 1
        }
      },
      {
        "type": "read",
        "txn": 1,
        "sql": "SELECT balance FROM accounts WHERE id = 1",
        "table": "accounts",
        "keys": [
          "1"
        ],
        "count": false,
        "values": [
          {
            "key": "1",
            "values": {
              "id": 1,
              "balance": 100
            },
            "writer": "INIT",
            "seq": 0
          }
        ],
        "predicate": {
          "column": "id",
          "value": 1
        }
      },
      {
        "type": "write",
        "txn": 0,
        "sql": "UPDATE accounts SET balance = @b1 - 100 WHERE id = 1",
        "table": "accounts",
        "key": "1",
        "column": "balance",
        "before": 100,
        "after": 0,
        "rowBefore": {
          "id": 1,
          "balance": 100
        },
        "rowAfter": {
          "id": 1,
          "balance": 0
        },
        "baseWriter": "INIT",
        "baseSeq": 0
      },
      {
        "type": "write",
        "txn": 0,
        "sql": "UPDATE accounts SET balance = balance + 100 WHERE id = 2",
        "table": "accounts",
        "key": "2",
        "column": "balance",
        "before": 50,
        "after": 150,
        "rowBefore": {
          "id": 2,
          "balance": 50
        },
        "rowAfter": {
          "id": 2,
          "balance": 150
        },
        "baseWriter": "INIT",
        "baseSeq": 0
      },
      {
        "type": "commit",
        "txn": 0,
        "seq": 1
      },
      {
        "type": "write",
        "txn": 1,
        "sql": "UPDATE accounts SET balance = @b2 - 50 WHERE id = 1",
        "table": "accounts",
        "key": "1",
        "column": "balance",
        "before": 0,
        "after": 50,
        "rowBefore": {
          "id": 1,
          "balance": 0
        },
        "rowAfter": {
          "id": 1,
          "balance": 50
        },
        "baseWriter": 0,
        "baseSeq": 1
      },
      {
        "type": "write",
        "txn": 1,
        "sql": "UPDATE accounts SET balance = balance + 50 WHERE id = 2",
        "table": "accounts",
        "key": "2",
        "column": "balance",
        "before": 150,
        "after": 200,
        "rowBefore": {
          "id": 2,
          "balance": 150
        },
        "rowAfter": {
          "id": 2,
          "balance": 200
        },
        "baseWriter": 0,
        "baseSeq": 1
      },
      {
        "type": "commit",
        "txn": 1,
        "seq": 2
      }
    ],
    "finalState": {
      "accounts": {
        "1": {
          "id": 1,
          "balance": 50
        },
        "2": {
          "id": 2,
          "balance": 200
        }
      }
    },
    "conflictGraph": {
      "edges": [
        {
          "from": 0,
          "to": 1,
          "type": "ww",
          "table": "accounts",
          "key": "1"
        },
        {
          "from": 0,
          "to": 1,
          "type": "ww",
          "table": "accounts",
          "key": "2"
        },
        {
          "from": 0,
          "to": 1,
          "type": "rw",
          "table": "accounts",
          "key": "1"
        },
        {
          "from": 1,
          "to": 0,
          "type": "rw",
          "table": "accounts",
          "key": "1"
        }
      ],
      "cycle": [
        0,
        1
      ],
      "serializable": false,
      "kind": "lost-update"
    }
  }
}
```

---

## 作为库使用

```js
import { normalizeWorkload, explore, serialReachability, decide, ladder } from 'isoproof';

const spec = normalizeWorkload(raw, { level: 'repeatable-read' });
const result = decide(spec, explore(spec), serialReachability(spec));

result.verdict;      // 'protected' | 'vulnerable' | 'broken' | 'unknown'
result.findings;     // [{ code: 'IS030', severity: 'info', message, data }]
result.weakest;      // 只在 ladder() 里有
```

`explore` 是确定性的：同一份负载跑两次，状态数、调度数、反例逐字节一致。
这一点被测试锁住（`搜索是确定性的：两次运行状态数与反例完全一致`）。

---

## 质量门

四道门，全部可以在离线环境跑：

| 命令 | 检查什么 |
| --- | --- |
| `npm test` | 113 条用例（数出来的，不是估的） |
| `npm run demo` | 9 个场景，断言到结论/规则码/最弱级别，任何一段算错就非零退出 |
| `npm run sync` | 10 项对账：规则↔发射点、规则↔见证、见证↔变异、API 契约面 |
| `npm run check:readme` | README 里每条命令真跑 + 每段输出逐行一致（`--write` 机械生成） |
| `npm run mutate` | 11 个变异：先验基线全绿，再逐个改坏实现，要求**红在预期那一行** |

关于变异测试，两条不能省的纪律：

- **先验基线**。基线不绿时，每个变异都会被算成「抓住」，报告就是垃圾。
- **红在预期那一行**。只断言「有失败」分不清「抓住了我造的变异」和「因为别的原因红了」。

`IS043`（证据冲突）是唯一一条正常输入触发不了的规则 —— 它是给**这个工具自己**的
自检。它的见证是一个变异：把冲突图的找环函数改坏，工具必须弃权而不是给结论。
`npm run mutate` 里那条 `graph-without-cycle` 就是它。

---

## 双实现互证

并发执行器（`src/exec.mjs`）和串行执行器（`src/serial.mjs`）**零共享代码**：
各自克隆表、各自编码键、各自走读/写路径。反例的终态要拿去和所有串行顺序的终态比，
两者对不上就说明「这个状态并发才能到达」。

共享代码的交叉验证是没有价值的 —— 两边一起错，而「0 误报 0 漏报」比「有误报」
更骗人：它看起来像证据，其实是回声。所以这两个执行器连键的编码方式都不一样。

---

## 目录结构

```
bin/isoproof.mjs        CLI 入口（只做 process.argv 转发）
src/levels.mjs          三个隔离级别的机制模型
src/sql.mjs             极小 SQL 子集解析器（拒绝比猜测优先）
src/spec.mjs            负载归一化与校验；不变量求值（三值：成立/违反/不可算）
src/store.mjs           版本化存储（一个事务一个 commitSeq，禁止撕裂提交）
src/exec.mjs            并发执行器 —— 唯一让「隔离级别」改变行为的地方
src/explore.mjs         穷举交错搜索（状态签名记忆化，撞上限即弃权）
src/serial.mjs          独立串行执行器（互证的另一半）
src/anomaly.mjs         冲突图分析（ww/wr/rw/rw-pred 边 + 找环 + 异常分类）
src/verdict.mjs         证据 → 四种结论（判定顺序就是设计）
src/ladder.mjs          三级阶梯 + 最弱可用级别
src/report.mjs          渲染器（只排版，不产文案）
src/cli.mjs             参数解析、退出码、弃权路径
examples/fixtures/      8 个负载（含 1 个故意超纲的）
examples/witnesses.mjs  规则见证表：每条规则一个能触发它的真实输入
examples/demo.mjs       9 个场景的断言式演示
scripts/                三道门（sync / check:readme / mutate）
```

---

## 已知边界

诚实列出来，因为每一条都是刻意的取舍：

1. **状态空间是指数级的**。超过 18 条语句或 50000 个状态就弃权，不硬跑。
   这是「宁可说不知道」的代价。
2. **不建模真实引擎的全部行为**。没有索引、没有锁升级、没有间隙锁的具体形状、
   没有 MVCC 的回收。它回答的是「这个级别的**定义**够不够」，不是「这个版本的
   MySQL 会不会恰好放过你」。
3. **不变量是单表表达式**。跨表不变量（`sum(a) == sum(b)`）目前表达不了。
4. **`blockedAttempts` 是路径量，不是状态量**。记忆化按语义状态去重，所以这个
   计数是**下界** —— 它只会少报，不会多报。
5. **不替代真实压测**。它证明的是「在这份负载模型下，这一级不够」，不是
   「你的系统在 1000 QPS 下会挂」。

---

## License

MIT
