# 一次性模型身份验收

入口为 `.github/workflows/ai-identity-acceptance.yml`，仅支持人工 `workflow_dispatch`。合入受审 main 后，还须明确批准该次执行、准确 main SHA 及现有组织硬预算内最多两次生成请求的费用；合入本身不构成调用批准。

获批后由操作者将完整获批 SHA 填入下列命令。此命令会实际调用模型，准备和审阅阶段不得执行：

```powershell
gh workflow run ai-identity-acceptance.yml --repo splrad/steward --ref main -f approved_sha=APPROVED_MAIN_SHA -f authorize_two_requests=true
```

执行前核对 GitHub 账户、获批 SHA 仍为当前 main、当前组织计费策略和剩余预算。GitHub 负责执行现有组织硬预算；入口不计算单次金额上限，不增加订阅或预算。每次新 dispatch 都是新的费用操作，须有对应授权。不得重发命令来恢复不明状态；先核对 Run。GitHub rerun 的 attempt 大于 1 时不允许进入模型步骤。

两个串行 job：

| job | Environment | 固定行为 |
| --- | --- | --- |
| quality | steward-release-notes | 一条公开合成发现，经既有 qualityLanguage 适配器生成一次 |
| release | steward-release | quality 成功后，一份公开合成发布资料经既有 contentWireInput 和 releaseNotes 适配器生成一次 |

默认调用授权为 false。入口核对仓库、主线提交、首次 attempt 和模型仓库的短时访问身份。

每个 job 先核对私有仓库身份，再发送一次固定样本。质量样本失败时停止，release 不会启动。每个中央 job 最多运行 58 分钟。

Run artifact `identity-quality-RUN_ID-1`、`identity-release-RUN_ID-1` 各含 `identity-acceptance.json`。预检只确认私有作业就绪。成功记录服务来源、返回的模型名称、可用的用量数据、controller SHA 和 Run/attempt。动态选模的 ChatGPT 作业还记录请求模型、推理强度及其来源和 CLI 版本。验收记录不发布生成正文或 SDK 原始错误。失败记录 FAILED_OR_UNKNOWN，不能解释为零调用/零费用。保留十四天，正式采用证据由协调者归档。

成功记录覆盖两个固定样本；真实业务写回与跨 runner 会话续期分别验收。
