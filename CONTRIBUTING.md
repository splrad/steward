# 为 SPLRAD Steward 做贡献

SPLRAD Steward 是组织的共享自动化服务，不是通用的 GitHub 自动化产品。贡献应当针对现有 Steward 工作流、配置契约、验证规则或运行问题。

修改代码前，请阅读受影响的配置、Schema、工作流和测试。项目专用行为应保留在仓库配置中，不要在中央工作流中加入临时判断。

组织定时任务和面向维护者的时间说明统一使用北京时间（UTC+8）。配置支持 IANA 时区时，显式填写 `Asia/Shanghai`。

## 本地环境与检查

Steward 使用 `mise.toml`、`mise.lock` 及 `.mise/locks/` 统一管理 Node.js、npm 和验证工具。

```powershell
$env:MISE_SAFE = '1'
$env:MISE_NODE_COMPILE = 'false'
# 在已核验的 Steward 检出中安装；配置只对本次安装进程生效。
pwsh -NoProfile -Command {
    $env:MISE_GLOBAL_CONFIG_FILE = (Resolve-Path -LiteralPath mise.toml).Path
    $env:MISE_LOCKED_VERIFY_PROVENANCE = '1'
    mise install --locked
    exit $LASTEXITCODE
}
if ($LASTEXITCODE -ne 0) { throw '工具安装失败' }
mise exec -- npm ci --ignore-scripts
if ($LASTEXITCODE -ne 0) { throw '依赖安装失败' }
mise exec -- npm run build
if ($LASTEXITCODE -ne 0) { throw '构建失败' }
mise exec -- npm run verify
if ($LASTEXITCODE -ne 0) { throw '验证失败' }
```

中央工作流安装工具时，将当次受审 Steward 检出的 `mise.toml` 通过步骤级 `MISE_GLOBAL_CONFIG_FILE` 提供给 mise，并开启 `MISE_SAFE` 和 `MISE_LOCKED_VERIFY_PROVENANCE`。这样下载地址、摘要和已登记的来源证明来自同一份 `mise.lock`；即使发布方为同一版本重新打包，原运行仍可使用锁中记录且仍可获取的构建。组织验证使用 `policy`，产品发布使用已选定的 `controller`。候选仓库的工具配置继续在单独的检查中处理。工具更新通过依赖更新 PR 递交新的构建记录。

`npm run verify` 会运行仓库测试、类型检查、配置验证、生成文件验证和工作流验证。针对性改动可以只运行相关检查，但要在 Pull Request 中说明未运行的项目。

修改 `packages/runner/src/index.ts` 或其依赖后，必须重建已提交的运行时文件。运行 `npm run build`，再确认 `npm run verify:dist` 通过。

`verify:dist` 重建并逐字节比较 `packages/runner/dist/index.js`，结果须对应当前目标提交。产物一致性、行为、权限和配置分别验证。

本仓依赖 PR 的原生源码 CI 在隔离的 PR 作业中重建 runner。仅当 `index.js` 与提交内容有差异时，Linux 作业保存重建文件并保留验证失败。Worker 将机器人分支的失败运行通知默认分支的 `dependency-runner.yml`。接收方核对 PR、改动范围、运行、attempt 和产物摘要，仅将该文件回写到预期 head。新提交重新走双平台源码验证。

Renovate 在 `config/github-api.json` 更新 GitHub REST API 日期。runner 从所用控制器提交读取该文件，Worker 在构建时读取，模型作业使用控制器派发时传入的日期。仅变更日期时无需重建已提交的 runner 文件。升级前仍须核对 GitHub 公告中的响应字段变化，并通过 runner、Worker 和模型派发契约测试。

## GitHub Actions 锁文件

修改本仓 `.github/workflows/` 的 Action 依赖后，使用 `config/actions-lock-version.txt` 指定的官方 `github/gh-actions-lock` 版本，在仓库根目录运行：

```bash
set -euo pipefail
ACTIONS_LOCK_VERSION="$(cat config/actions-lock-version.txt)"
[[ "$ACTIONS_LOCK_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
gh extension install github/gh-actions-lock --pin "$ACTIONS_LOCK_VERSION" --force
gh actions-lock --no-narrow --no-interactive
gh actions-lock --verify --no-interactive
```

保留 workflow 的完整 SHA `uses` 及锁中对应的 SHA 键。提交前核对完整差异，包括每个 workflow 的依赖集合、Action commit、版本 ref、`owner_id` 和 `repo_id`。不要手工改锁。普通生成可能将 SHA 引用改为版本 tag，因此本仓生成使用 `--no-narrow`；只读 `--verify` 不改写文件。

[GitHub 官方说明](https://docs.github.com/en/actions/how-tos/secure-your-work/lock-workflow-dependencies#5-keep-the-lockfile-current)指出，Dependabot 会为已纳入锁的 workflow 在版本更新 PR 中同步更新锁。更新 PR 的维护者仍须检查实际 workflow 与锁差异；如锁未同步、缺少对应 SHA 键或验证失败，应运行上述固定版本命令重新生成并将必要的锁变更提交到同一 PR，再完成验证和实际 CI。新增 workflow 应先用上述官方命令纳入锁。工具版本更新后也应复核生成结果，不把一次验证通过视为后续格式不变的保证。

## Pull Request

使用短期分支，并让一个 Pull Request 只处理一个问题。不要混入无关格式化、生成文件噪声、凭据、私有路径、客户数据或运行时密钥。

同仓和 fork 贡献都由贡献者在准备好后显式创建 PR。推送工作分支用于保存和分享修改，不会自动创建 PR，也不会自动改写已有 PR 的标题或正文。

草稿准备好后，在 PR 页面点击 **Ready for review**。PR 作者或拥有目标仓库 Write 及以上权限的用户均可操作，适用于同仓和 fork PR。机器人创建的 PR 可由具备上述仓库权限的用户操作；fork PR 作者无需上游 Write 权限。Ready 仅表示提交审查，检查、批准和人工合并仍须分别完成。

组织的 [Pull Request 模板](https://github.com/splrad/.github/blob/main/.github/pull_request_template.md)由 `splrad/.github` 维护。请在 PR 正文写明修改目的及验证结果，后续直接更新正文。按需手动关联议题：确认完整解决时使用 `Closes #编号`，部分相关时使用普通编号或链接。Steward 不自动推断、增加、移除或维护议题关联。

合并前需满足组织的 CI、线程解决和审批规则。普通贡献者的 PR 需要作者之外、有相应权限的真人批准；个人审批例外以线上规则为准，不能把本说明视为已生效的权限。新提交后应重新检查审批状态。

发现疑似安全问题时，请遵循仓库安全政策，不要在公开 Pull Request 中报告。

## 代码边界

发布周期的纯状态转换、来源、版本和字节校验位于 core；网络、环境变量、当前时间和供应商调用由 runner 或官方 SDK 边界提供，测试显式传入观察与时间。以当前实际模块为准，不恢复已退役的通用授权和执行框架。

外部写入使用任务所需的最小权限和准确对象。审查评论、检查通过与合并、发布授权分别记录；自动化仅执行已经启用的职责。

## 提交变更与审查

PR 说明应包含实际问题、变更、影响、验证结果及适用的恢复方式，并区分已执行、未执行和环境受限的检查。更新正文时应保留有效的人工补充内容。

审查线程标记解决前，须依据当前 head 核对原问题的处理结果，并在原线程记录处理依据及验证情况。存在未决冲突或证据不足时，线程保持未解决状态；评论过时本身不构成问题已解决的证据。

## 产品仓的 PR 验证

Steward 自身的源码检查按受信基线与 PR head 的 Git 差异选测。仅修改治理晋级专属脚本及其测试时，Ubuntu 运行完整套件，Windows 运行控制器来源、验证器补验、晋级、子进程环境、Git 路径及模板标签测试。专属路径登记在 `scripts/steward-ci-profile.py`。治理改动涉及共享模块、工作流、依赖、清单外文件或文件增删改名时，以及治理变更合入主线后的 push，均执行双平台全量。扩展定向范围时，应核对实际调用方和对应测试，并覆盖混入共享文件后的回退。

在产品仓的 `.github/product-ci.json` 中列出完成源码验证的 GitHub Actions 工作流。例如，含前端和服务端的仓库可以声明：

```json
[".github/workflows/frontend.yml", ".github/workflows/server.yml"]
```

每条路径指向本仓一个原生工作流。产品维护者在工作流中配置 runner、矩阵、工具锁、工作目录和测试命令。验证工作流应监听 `pull_request` 的 opened、synchronize、reopened，以及默认分支的 push。PR 入口应覆盖所有目标分支，两个事件均应覆盖所有变更路径。可将平台或目录的适用条件放在作业中，并保留至少一个实际执行的验证作业。PR 检出准确的 head SHA，使用 GitHub 托管的隔离 runner、只读权限和 `persist-credentials: false`；运行产品代码的作业不得使用治理、部署、发布或模型凭据。每个声明的工作流均须成功且至少有一个实际运行成功的作业。产品条件可以跳过不适用的作业；运行回执列出各作业的结论。

中央对照事件仓库、工作流路径、事件类型、head 仓库与提交；PR 还核对编号、base 仓库、引用与提交，以及 head 引用。状态必须来自匹配运行的最新 attempt。GitHub 缺少关联信息、运行未完成、全部作业跳过或某个作业失败时，所需源码证据仍不完整。对于 fork，GitHub 可能省略 PR 关联。产品工作流可在顶层设置以下原生运行名称，供中央核对 PR 编号、base 与 head。此时中央还通过 GitHub 的 WorkflowRun.file 核实运行实际使用的 YAML 路径及源码提交。

```yaml
run-name: Product CI ${{ github.event.pull_request.number }} ${{ github.event.pull_request.base.sha }} ${{ github.event.pull_request.head.sha }}
```

每次采信运行前，中央通过 GitHub 的 WorkflowRun.file 核对工作流实际来源的仓库、路径和提交。运行证据由只读作业核验，原生治理、依赖和文档检查各自按范围执行。

首次采用产品 CI、修改已有声明或其引用的工作流时，中央验证在 PR 创建或更新后直接运行适用检查。合并所需的批准由 GitHub 原生 PR 审查规则处理。

首次采用时可在同一 PR 提交声明、原生验证工作流及更新后的 Actions 锁。先让产品工作流在现行保护下实际通过，再晋升中央规则引用。Steward 在本仓声明 Linux 与 Windows 源码测试；LayerScape 等产品在各自仓库声明相应检查。仓库仅含文档与受支持的社区治理文件时，适用的组织检查继续运行。登记的私有设置仓仅含受管配置与工具锁时同样适用。新增未知源码或构建输入后，涉及源码验证的变更需提供产品工作流。
