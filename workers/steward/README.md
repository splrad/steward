# Steward Worker

此目录包含 Cloudflare 上 `splrad-steward-runtime` 的受审主线候选源码。入口为 `src/index.ts`，两个 Durable Object 的类名、命名空间绑定及迁移标签沿用现役服务。数据库迁移复用仓库的 `packages/runtime/migrations`。

使用仓库固定的 Node/npm，在此目录执行 `npm ci --ignore-scripts`、`npm run typecheck`、`npm test` 和 `npm run build`。最后一条命令调用 Wrangler dry-run，把模块写入 `dist/`。控制器晋级成功后，治理晋级工作流从同一提交生成 Wrangler 上传包。只读作业对比候选包和当前承载全部流量的生产模块，并检查在线健康状态。模块、兼容设置及构建显式声明的运行限额均相同时复用当前部署；其中任一项变化时由发布作业再次核对晋级分支与流量，上传新版本，核验模块摘要、全部生产绑定和运行时设置，然后切换流量。工作流摘要记录部署 ID、版本 ID、流量比例和模块 SHA-256。

发布作业继承在线版本的环境变量、密钥、D1 与 Durable Object 绑定。绑定结构或数据库迁移需要变更时，先按相应资源的维护流程完成兼容变更。健康核验失败且该部署仍然承载流量时，工作流恢复之前的版本并核验恢复结果。常规生产切流统一由 Governance Promotion 执行，发布作业共用 GitHub 并发组逐次运行。只读核对记录部署 ID、版本 ID 和 100% 流量分配，发布作业在上传和切流前均需匹配该记录。人工应急时先禁用 Governance Promotion，等待所有已排队和运行中的晋级任务结束，再在 Cloudflare 操作。核实应急版本、流量和健康状态后重新启用工作流，并从 main 触发一次核对。Cloudflare 切流接口不提供按旧部署 ID 的条件写入；若回读历史发现期间发生过其他部署，作业会报告异常并保留现场供核对。

只读作业复用 `steward-production-observer` 环境。自动切流还需要在仅允许 `main` 的 `steward-automation` 环境配置 `CLOUDFLARE_WORKER_DEPLOY_TOKEN`，使用仅可编辑 `splrad-steward-runtime` 的 Cloudflare 令牌。账号 ID 由只读环境提供。

首次移植来源为维护提交 `c2a4f9df8a0bcddd22b14c562c63499dd55d9c7d`。已退役的内部发行 HTTP 路径返回 410，旧发行工作流派发持续拒绝。工作流、路由和绑定的生产采用应以实际部署回读为准。

## 生产状态

上传版本时，在版本消息中写入 `source-sha=<完整 Git 提交 SHA>`，或将完整 SHA 用作版本标签。巡检从 Cloudflare 读取每个在线版本的 UUID、流量比例和上传者声明，检查声明提交是否属于 `main`，并用公网 `/health` 确认响应版本属于当前流量分配。

对首次出现且声明属于主线的版本，独立的只读作业使用该提交锁定的 Wrangler 干运行重建 Worker。它将入口、每个模块的名称、类型和内容纳入 SHA-256 清单，与 Cloudflare 版本 API 的实际模块核对。证明范围为 Worker 模块，运行时绑定和配置另由 Cloudflare 管理。同一不可变版本与提交已有匹配凭证时，分流调整和回滚会复用该凭证。

[GitHub Deployments](https://github.com/splrad/steward/deployments) 的 `production` 环境为每个承载流量的版本显示一条记录。模块一致时记为 success。源码缺失、重建不可用或摘要不同均记为 pending，说明中保留实际流量及原因。没有主线声明时，GitHub 记录使用巡检提交作为观察点。点击记录的环境链接可查看上传者声明、主线归属及模块比对结果。退出流量的回执标记为 inactive。

GitHub 约每 15 分钟巡检一次，也可在默认分支手动运行。仅允许 `main` 的环境 `steward-production-observer` 提供环境变量 `CLOUDFLARE_ACCOUNT_ID` 和环境密钥 `CLOUDFLARE_WORKERS_READ_TOKEN`，令牌在目标账户具有 `Workers Scripts Read`。Cloudflare 或健康接口暂时不可用时，请结合最近回执时间和最新巡检结果判断。
