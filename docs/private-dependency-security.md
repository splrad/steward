# 私有管理员仓依赖检查

管理员模式绑定中央配置中的管理员仓 ID、名称及 private 状态。已注册的治理仓、生命周期样本和模型作业仓按各自的依赖来源检查。其余仓使用原生 Dependency Review。私有仓使用该接口需要启用相应的 GitHub 安全功能；采用中央扫描时，应先核实仓库身份、清点实际依赖输入，并用该仓的 PR 验证覆盖范围。[GitHub Dependency Review](https://docs.github.com/en/code-security/concepts/supply-chain-security/dependency-review)

模型作业仓从治理模板起步时，两侧 Git 快照仍逐一检查 Actions 锁、引用的受信工作流和公告。引入应用后，每侧的 `package.json` 和 `package-lock.json` 必须成对存在。中央用 OSV 对账 npm 包清单，并比较 base 与 head 的新增高危和严重漏洞。含应用文件的快照缺少 npm 输入、包身份与声明不符或出现未覆盖的依赖文件时，检查失败。

管理员仓每次 PR/main push 执行检查，避免仅改 `.mise/locks/` 或新增未知输入绕过路径筛选；报告记录准确 base/head 和中央来源。

检查只读取候选 Git blob。已有离线工作流检查和原生 `gh actions-lock --verify` 保留；独立在线 zizmor 必须有只读 token。锁定 Action 的仓 ID、tag/commit 对应和完整 SHA 均核验；仅在已验 ref 是该 commit 唯一最长 tag 时使用当前 zizmor 的原生公告匹配，歧义或无映射阻断。锁内所有 Action 另组成只供分析的输入，报告按仓库/SHA/GHSA 比较新增风险。可重用工作流或未识别路径需补充覆盖后采用。

OSV Scanner/Reporter 来自官方按 digest 固定的容器，分别完成实际 npm 清单与原生差异计算。扫描阶段没有治理 App 秘密、不会执行候选安装或回调脚本，不使用 SARIF 上传。准确 upstream checkout SHA 的 package-lock 原字节与摘要、调用 workflow 摘要进入证据。安装入口的行为仍由既有受保护 PR 审查承担；不建立 shell 命令解释器，也不声称依赖扫描能证明任意 shell 安全。

Node 使用官方发行清单/校验和及 security-wg 公告；mise 使用供应商仓公开公告，汇总所有已接受工作流的明确运行时版本；管理员安装入口必须保留有效的 mise-action。版本范围交给 npm semver，不维护漏洞库。仅支持现有 Node/npm 工具声明；未知工具或配置输入失败。npm 官方归档先对账 registry 与 aube integrity，然后由现有 Syft 静态提取包清单；遍历归档内全部 package.json：有包身份的 manifest、Syft 和 OSV 的唯一 name/version 集合必须相同；仅含 type/sideEffects 的模块作用域元数据须归属已识别包并单独记录，其他无身份 manifest 阻断。该范围不等同于穷尽 Node/mise 编译二进制内部所有组件。

管理员仓的 PR 改动 mise 版本、工具声明、工具锁或正式同步工作流的工具筛选时，`Dependency review` 会在空目录中用候选配置安装工具。在正式同步调用 npm 的各个工作目录和筛选条件下，检查会实际运行 npm，核对版本及 CLI 文件的真实路径。只有版本与锁文件一致、CLI 属于本次独立安装的 npm 才能通过。同步步骤使用直接的 npm 命令，工作目录写在 `working-directory`，工具筛选写在对应层级的 `env`。若改用自定义 Action 设置运行环境或在脚本里切换目录，需同步补充该执行方式的验证。安装失败见该步骤的日志，执行结果保存在 `private-dependency-evidence` 的 `settings-mise-runtime.json`。

工具配置的根目录须检出正式同步工作流自身的提交。首次调用 npm 之前用于校验事件、应用上游依赖补丁的 shell 步骤，其脚本摘要、执行阶段和工作目录记录在管理员仓的 `runtimePreparations` 中。新增或调整准备步骤时，应核实它对工具选择的影响，再更新这份记录。

新增 high/critical（包含 runtime/development/unknown）阻断。官方 Reporter 的公告次数预筛会忽略部分包版本变化，因此保留其报告，并对官方扫描事实按来源、包名、版本、公告 ID 和严重级别追加核对；不重写漏洞匹配。Actions/工具比较也保留严重级别变化。首次引入的上游依赖没有 base 时按新增处理；相同公告在新包版本上出现不能被旧公告 ID 消掉。许可证变化和未知仅报告，不创建许可白名单。缺 token、默认离线、未知严重级别、无包、来源不符、解析/网络错误、超时、不完整清单均失败。

证据保存于私仓 `private-dependency-evidence` artifact（7天）：包含前置失败原因的摘要、供应商数据、base/head 扫描及许可证、zizmor 原始结果、原生 Reporter 新增结果和 summary。检查失败不解除规则、不改可见性或订阅。中央代码合并及 required workflow 来源提升必须分别完成；代码就绪不等于线上生效。

验证：`npm run test:private-dependencies`、原 native-validation 回归、真实公开上游/npm归档检查、管理员真实首次引入负例与仅文档变化正例。官方来源：[OSV](https://google.github.io/osv-scanner/github-action/)、[zizmor](https://docs.zizmor.sh/audits/#known-vulnerable-actions)、[Node公告数据](https://github.com/nodejs/security-wg/tree/main/vuln/core)、[mise公告](https://github.com/jdx/mise/security/advisories)。

## 固定临时锁例外

管理员仓的 `safe-settings/upstream-lock-exception.json` 和单份 `safe-settings/upstream-package-lock.patch` 共同描述临时修复。对 schema 2，中央批准记录在 `runtimePreparations` 中同时绑定 manifest 和安装准备脚本的 SHA-256。manifest 绑定官方仓库以及上游 package.json、原锁、补丁、有效锁的四个摘要。依赖变化需要重新审查，轮换时保留 base 和 head 各自需要的批准记录。

每次使用 schema 2 时，检查器读取实际 checkout 的完整 SHA 和同一 YAML 标量上的版本注释，在上游仓核验已发布的稳定 GitHub Release，并解析实际 tag 指向的 commit。受管工作流的 npm 入口为同一上游目录中的一次锁定安装和随后一次 full-sync。检查器核对安装命令、执行条件、工作目录及其前一步受审准备脚本，分别从准确的 base/head 重建并扫描有效锁。检查同时复用 mise 运行环境校验，拒绝改变安装行为的继承环境。正式源码根目录出现 .npmrc 或优先级更高的 npm-shrinkwrap.json 时，需重新审查安装输入。源码升级继续通过受保护 PR 审查。四项摘要一致的正式版本可以复用同一份补丁。旧 schema 1 只接受原有中央 manifest 摘要及其中的准确源码 SHA，以便验证迁移前的快照。

正式同步使用受审 checkout 的完整 SHA，在安装前核对 manifest 和四项内容摘要。补丁必须只修改 package-lock.json。扫描失败、无法验证来源或任何摘要不符均阻断复用。维护者负责跟踪上游修复；官方原锁消除对应风险并通过扫描和兼容测试后，在受审变更中移除补丁、manifest、应用步骤及专用批准。没有锁例外文件时继续扫描原锁，低、中风险保留在报告中。

Linux扫描容器保留cap-drop=ALL、no-new-privileges及只读输入/rootfs；专用输出目录设为0770，仅追加runner主组使固定镜像可写该目录。Windows沿用其原生挂载权限。工具失败在私有摘要记录退出码、signal、错误码及截断且去除已知凭据值的stderr，Docker另标记scanner/reporter入口；工具错误始终失败，不作为干净扫描。

扫描器创建的结果文件可能归容器 root 所有。宿主对 upstream 结果合并及 npm 结果规范化时，先在同一输出目录写入自身所有的临时文件，再通过 rename 替换结果；不原地截断 root 文件，不放宽已有结果文件权限。

## 私有生命周期样本

可重用工作流的 Action 锁归属于定义仓，而非调用仓，遵循 [GitHub 原生锁职责](https://docs.github.com/en/actions/concepts/security/workflow-dependency-lockfiles)。展开允许的准确 controller SHA 时，从同一已验证祖先读取完整 workflow 目录及原生锁，使用当前可信配置中的唯一工具版本执行只读完整 `gh actions-lock --verify`；不重写或裁剪锁。每个 workflow 仅由所属来源的清单证明覆盖，消费者和其他来源的库存不能补缺。来源锁的全部 Action（含传递依赖）继续在线核验仓身份、tag/SHA 和公告，并与消费者的扫描结果一起进行原有风险比较。报告记录来源 SHA、workflow/lock 摘要及原生输出；失败时保留来源和阶段，不作为扫描完成。

生产配置的 `lifecycleSamples` 为空。正式管理仓 steward-settings 继续按 administrators 中的仓库 ID、名称和私有可见性验证。离线复验可向测试策略传入一个显式样本，检验身份不符、组织错误或缺少注册时的拒绝行为。

样本允许单 app JavaScript 源码/行为测试、VERSION、Release Please simple 配置与 manifest、delivery、两个正式发布模板及必要 Node 验证接口。完整 base/head 文件清单分别核对；未知源码、工作流、工具配置或依赖清单拒绝。`templates/lifecycle-sample/` 的 package/lock、验证脚本和忽略规则统一 LF 换行后必须逐字节匹配，明确证明应用没有第三方 npm 包；不能将空 OSV 结果作为未扫描依赖的替代。新增任何 npm 依赖必须另行修改受审合同。首次治理 base 可没有应用；出现任一应用输入即要求完整配套文件。生成的 CHANGELOG 和 app 发布说明允许保留。首次无应用且无 workflow 的 base 可省略 Action 锁；含应用、含 workflow 的 base 以及所有 head 仍须提供锁。

Copier 文件继续匹配可信版本原文。发布 workflow 的结构必须与当前正式模板一致，中央 checkout 引用限当前可信控制器或其已验证祖先；第三方 Action 不接受替换。唯一允许的中央 product-release reusable workflow 从已验证祖先 Git 对象展开，其 Action 和 mise 声明纳入相同扫描；其他 reusable 或再次嵌套拒绝。Action 锁身份、tag/SHA、完整清单及在线 zizmor 检查保留；所有声明的 mise 版本另用供应商公告检查，缺失或不完整信息失败。源文件在原 Linux/Windows 低权限 job 中验证，不抑制 source job。样本复用中央已固定的 TypeScript 工具链编译 JS、执行编译产物行为测试、类型检查、配置一致性及重复构建产物比较；扫描 job 仍只读候选 blob、不执行样本代码。必需检查、权限和 Environment 不变。

下列样本行为用于复核历史隔离证据。样本发布和分发 workflow、私有发行初始化及显式恢复均已退出线上验收。

### 上游升级的锁补丁提案

管理员仓 PR 切换正式版本并沿用旧例外时，Dependency review 先验证基底的补丁和实际安装步骤，再比较新版官方锁。依赖输入有变化时，私仓该次运行的 `private-dependency-evidence-<run>-<attempt>` 产物中，`lock-proposal/` 保存拟用的补丁、例外清单和 `review.json`。其中的 `oldStat`、`newStat` 及清单摘要供更新安装前校验，`preparation` 供中央 PR 审查。检查继续按已发布的批准记录判定。

提案保留上游新增的包和已批准的修复。双方修改同一项时，只自动处理同一 registry 包、元数据一致、同一主版本内的明确版本递进。其他冲突需要人工核对。上游已完整覆盖旧修复时，`review-removal` 提醒维护者验证能否退役例外。

维护者在管理员 PR 验证新锁的安装和兼容性。中央 PR 添加新批准记录后，等生效规则引用新验证器，再由管理员 PR 的依赖扫描核对基底和新锁。两个版本的批准记录在此期间都须可用。

管理员 PR 删除旧例外时，检查器核对正式发布来源、安装流程和官方原锁，生成退役对照记录。新版原锁已覆盖旧补丁时可继续正常扫描和审查。若上游重构使自动对照无法确认覆盖，中央审查可在 `lockException.reviewedRemovals` 登记该次对照的三项摘要和上游提交（`previousManifestSha256`、`sourceSha`、`packageJsonSha256`、`originalLockSha256`）。每条记录仅适用于所列的一次转换。
