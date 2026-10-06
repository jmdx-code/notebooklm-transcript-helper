# 安全审核报告（2026-10-06）

审核项目：`notebooklm-release-sync`，版本 0.14.1。已直接修复可以保持现有功能的代码问题及补丁／小版本依赖问题；未发布、未提交 Git、未轮换凭据。LocalTunnel 按开发者回复暂时保留；表格复制的公式转义按开发者回复实施。

## 1. 项目概况与审核边界

- TypeScript、Python、HTML/CSS；Chrome/Edge Manifest V3 扩展，原生 DOM UI，Vite + CRXJS 构建，Gradio 提供 Colab 临时控制服务，yt-dlp / curl-cffi 下载媒体。
- npm 管理：`package.json`、`package-lock.json`；9 个直接 devDependencies，锁文件 126 个包安装条目，包含不同平台的可选二进制包。标为 dev 的 storage-local 实际会打包进扩展，不能把 dev 标签等同于无运行时风险。
- Python 安装入口分散在 bridge、独立下载器、Notebook 和 `research/ig-tiktok/requirements.txt`；另有运行时 `npx localtunnel`、下载 cloudflared、系统 ffmpeg。没有完整的 Python 间接依赖锁文件。
- 审核范围：`src` 的后台、content、MAIN world、popup、Drive loader、lib/schema/types；`colab` 的 Python 与 Notebook；`scripts`；GitHub release workflow；配置、测试、README/docs；既有未跟踪的独立下载器与 research 数据；重新生成的 dist；本地 Git 可达历史。
- 阅读并追踪权限、消息、网络请求、下载/上传、持久化、日志和 CI 数据流，配合危险调用及密钥模式扫描。未逐行人工审核 node_modules 内所有第三方代码，也未对二进制媒体做隐写或熵分析。
- 未获得 Apps Script 后端源码、真实已部署 Colab 依赖清单、线上服务配置。未做真实账号的下载、上传、删除来源、表格写入或发布流水线运行；这些结论标记为「待确认」。

## 2. 依赖清单与核查结果

### 2.1 全部直接 npm 依赖

逐包以包名、实际版本和 security/advisory 关键词做 WebSearch，并以官方仓库/发行记录及 GitHub Advisory 为主要依据；同时对实际锁定版本查询 OSV。没有检索命中不表示永久没有漏洞。

| 包 | manifest 范围 | 实际锁定版本 | 本次结果 |
|---|---|---|---|
| @crxjs/vite-plugin | ^2.2.1 | 2.7.1 | 未检出当前版本匹配公告；间接 Rollup 2 单列关注 |
| @types/chrome | ^0.1.27 | 0.1.43 | 未检出匹配公告；类型定义 |
| @types/node | ^24.10.0 | 24.13.3 | 未检出匹配公告；类型版本不代表 Node 运行时版本 |
| @webextkits/storage-local | ^1.0.0 | 1.0.0 | 未检出匹配公告；发行包来源透明度待确认 |
| ajv | ^8.17.1 | 8.20.0 | 已高于 [$data ReDoS 修复 8.18.0](https://github.com/advisories/GHSA-2g4f-4pwh-qvx6)；其 fast-uri 已修复 |
| rimraf | ^6.1.0 | 6.1.3 | 本体未检出匹配公告；间接 brace-expansion 已修复 |
| tsx | ^4.20.6 | 4.23.12 | 未检出匹配公告 |
| typescript | ^5.9.3 | 5.9.3 | 未检出匹配公告 |
| vite | ^7.2.1 | 7.3.6 | 未检出匹配公告；间接 source-map-js 已修复 |

### 2.2 关键 npm 间接依赖的实际版本

完整 126 条名称、路径、版本、下载源与 integrity，以及 OSV 请求/结果见 [机器可读证据](security-audit-dependencies.json)。这里列出主要安全及构建链依赖。

| 包 / 路径区分 | 原版本 → 当前版本 | 核查结果 |
|---|---|---|
| brace-expansion | 5.0.9 → 5.0.12 | 修复递归栈/性能 DoS，未改大版本 |
| fast-uri | 3.1.6 → 3.1.8 | 修复 URI 解析/序列化边界，未改大版本 |
| source-map-js | 1.2.1 → 1.2.2 | 修复恶意 source map 阻塞，未改大版本 |
| minimatch | 10.2.6 | OSV 未检出匹配公告 |
| rimraf/node_modules/glob | 13.0.6 | OSV 未检出匹配公告 |
| postcss | 8.5.26 | OSV 未检出匹配公告 |
| esbuild | 0.28.2 | OSV 未检出匹配公告 |
| rollup（CRXJS 链） | 2.80.0 | 达到 [DOM clobbering 公告的 2.x 修复版本](https://github.com/advisories/GHSA-mw96-cpmx-2vgc)，旧主线建议关注 |
| vite/node_modules/rollup | 4.63.1 | 高于同公告 4.x 修复版本 4.59.0 |
| picomatch | 4.0.7 | OSV 未检出匹配公告 |
| tinyglobby | 0.2.17 | OSV 未检出匹配公告 |
| nanoid | 3.3.18 | OSV 未检出匹配公告 |
| rxjs | 7.5.7 | OSV 未检出匹配公告；锁定版本较旧，建议关注 |

初次 `npm audit` 报告 3 个 High 受影响包；先执行 dry-run 核对只涉及上述三个补丁更新，再执行 `npm audit fix`。只修改 lock，未使用 `--force`。最终 `npm audit --json`：Critical 0、High 0、总计 0；修复后 126 个 npm 条目 OSV 查询没有匹配公告。

### 2.3 Python 与运行时工具

| 依赖 | 项目指定版本／本地实测 | 核查与处理 |
|---|---|---|
| gradio | 6.26.0；本地没有安装 | OSV 未检出匹配；[旧 gr.load SSRF](https://github.com/advisories/GHSA-jmh7-g254-2cq9) 修复于 6.6.0，本项目不用 gr.load；遵循[官方安全支持说明](https://github.com/gradio-app/gradio/security)持续更新 |
| yt-dlp | 2026.8.19；本地相同 | OSV 未检出匹配；已晚于官方 [netrc 命令相关修复](https://github.com/yt-dlp/yt-dlp/security/advisories/GHSA-g3gw-q23r-pgqm) 和 [文件名/外部下载器相关修复](https://github.com/yt-dlp/yt-dlp/security/advisories/GHSA-c6mh-fpjc-4pr3)；没有启用 netrc-cmd/exec/aria2c |
| curl-cffi | 0.16.3；本地 0.16.2 | 指定版本及本地版本 OSV 均未检出匹配；项目安装时固定 0.16.3 |
| instaloader（research） | 4.15.3；本地未安装 | OSV 未检出匹配 |
| ipywidgets（独立下载器） | >=8,<9；Colab 实际版本待确认 | 没有锁定实际版本；检索未确认该范围内适用公告，不能给整个范围无漏洞结论 |
| requests | 原未锁定；本地 2.32.5；现在固定 2.33.0 | 修复临时文件重用公告；应用没有直接调用 extract_zipped_paths |
| urllib3 | 原未锁定；本地 2.6.3；现在固定 2.8.0 | 修复多个 High/Medium；流式网络路径可能可达，详见下文 |
| idna | 原未锁定；本地 3.11；现在固定 3.15 | 修复编码 DoS；输入主机有 allowlist，派生下载 URL 可达性待确认 |
| localtunnel | npx 固定 2.0.2，固定 axios 0.21.4 | 已知 High，按开发者决定暂时保留 |
| cloudflared | 2026.8.3，SHA256 固定 | 下载校验已存在；检索未确认适用该版本的公告；本次未下载/执行验证 |
| ffmpeg / ffprobe | 使用环境提供或 apt 安装 | 本地/Colab具体二进制版本未完整确定，待确认；需持续安装操作系统安全更新 |

本地另外实测 certifi 2026.1.4、charset-normalizer 3.4.4、brotli 1.2.0、websockets 16.0、pycryptodomex 3.23.0、mutagen 1.48.1、cffi 2.0.0、pycparser 3.0；OSV 查询没有匹配公告。本机 `pip-audit` 不可用，使用 OSV API 与官方公告交叉核查，未安装工具或升级共享 Python 环境。

这不是 Gradio/Colab 所有间接依赖的完整审核：不存在可代表实际部署环境的锁文件。本次检查了 4 个固定 Python 原依赖、本机 13 个相关安装版本，以及新增 3 个修复版本。后者 OSV 均没有匹配公告。research 历史结果中出现 requests 2.34.2 / urllib3 2.8.0，仅代表记录当时的实验环境，不代表当前本机或未来 Colab。

## 3. 问题汇总

严重级别描述漏洞可能造成的影响；公告 High 并不等于已经证实此项目存在远程可利用的 High。位置为修复后的文件行，lock 的包路径比易变化的 JSON 行号更稳定。

| 编号 | 类别 | 严重级别 | 位置 | 状态 |
|---|---|---|---|---|
| D01 | 依赖 | High | package-lock.json：brace-expansion | 已修复 |
| D02 | 依赖 | High | package-lock.json：fast-uri | 已修复 |
| D03 | 依赖 | High | package-lock.json：source-map-js | 已修复 |
| D04 | 依赖 | High | colab/facebook_notebooklm_bridge.py:28、471，localtunnel → axios | 待开发者决定（已决定暂时保留） |
| D05 | 依赖 | High | colab/facebook_notebooklm_bridge.py:46；本机 urllib3 2.6.3 | 安装入口已修复；本机/现有 Colab 建议关注 |
| D06 | 依赖 | Medium | colab/facebook_notebooklm_bridge.py:45；本机 requests 2.32.5 | 安装入口已修复；实际触发待确认 |
| D07 | 依赖 | Medium | colab/facebook_notebooklm_bridge.py:47；本机 idna 3.11 | 安装入口已修复；派生 URL 可达性待确认 |
| C01 | 代码 | Medium | src/scopes/background/messages.ts:61、77、473 | 已修复：写表格消息来源边界 |
| C02 | 代码 | Medium | src/scopes/background/messages.ts:62 | 已修复：旧任务接口跨 notebook 访问 |
| C03 | 代码 | High | src/scopes/background/colabService.ts:83、117 | 已修复：控制令牌随重定向泄露的条件风险 |
| C04 | 代码 | High | colab/facebook_notebooklm_bridge.py:126、341 | 已修复：上传目标重定向绕过/媒体外泄的条件风险 |
| C05 | 代码 | Medium | src/lib/recordWorkspace.ts:178；两个复制入口 | 已修复：复制到表格时的公式注入 |
| C06 | 代码 | Medium | colab/facebook_notebooklm_bridge.py:599 | 已修复：带令牌消息的通配目标 origin |
| C07 | 代码 | Medium | .github/workflows/release.yml:55、59 | 已修复：tag 直接插入 shell（纵深防御） |
| C08 | 代码 | Medium | .github/workflows/release.yml:19、24、64、69 | 已修复：第三方 Action 浮动标签 |
| C09 | 代码 | Low | src/lib/notebookApi.ts:80、268；apiClient.ts；sheetService.ts；bridge.py:81、573 | 已修复：响应/载荷正文及公开错误泄露 |
| S01 | 密钥 | Low | .gitignore:7 | 已修复：敏感本地文件未忽略；未发现真实泄露 |
| R01 | 代码 | Medium | src/scopes/injects/notebook/pageBridge.ts:14、18、36 | 建议关注：MAIN world 同源脚本信任边界 |
| R02 | 代码 | Medium | src/scopes/content/colab.ts:54、74；bridge.py:588 | 建议关注：输出 frame 来源范围与运行时令牌共享 |
| R03 | 代码 | Medium | src/scopes/background/sheetService.ts:34 | 建议关注：Apps Script 服务端鉴权/公式语义待确认 |
| R04 | 代码 | Low | src/manifest.ts:11 | 建议关注：多个临时隧道/输出 frame host 权限 |
| R05 | 依赖 | Low | @webextkits/storage-local；CRXJS 的 Rollup 2；rxjs；Python 安装入口 | 建议关注：来源、旧版本及未完整锁定的供应链 |

未确认 Critical 问题。R 项是剩余边界或待确认项，并非声称已复现漏洞。

## 4. 已修复问题：影响、利用条件和具体改动

### D01–D03：构建间接依赖

- brace-expansion 的 [递归 DoS](https://github.com/advisories/GHSA-qhr7-859c-m2p7)、[逗号解析栈耗尽](https://github.com/advisories/GHSA-6j4f-fj2g-mc7p)、[二次复杂度问题](https://github.com/advisories/GHSA-q2hr-2g5m-vwhr) 分别由 5.0.11、5.0.10、5.0.12 修复，统一升至 5.0.12。通过 rimraf → glob → minimatch 可达，但项目构建只删除固定 dist，没有接收最终用户的 glob；实际外部利用未证实。
- fast-uri 的 [authority/port 序列化混淆](https://github.com/advisories/GHSA-qw65-cvwx-89v3)、[括号 host 混淆](https://github.com/advisories/GHSA-58mr-gqgx-xq4g) 修复于 3.1.7，[百分号主机归一化](https://github.com/advisories/GHSA-hrr3-gc8f-f4qj) 修复于 3.1.8，统一升至 3.1.8。经 Ajv 使用；项目没有把它作为网络访问 ACL 的解析器，实际 SSRF 利用未证实。
- source-map-js 的 [恶意 indexed source map 阻塞](https://github.com/advisories/GHSA-68fv-2mgg-jv7q) 修复于 1.2.2。经 Vite/PostCSS 构建链使用，需要恶意构建输入；不是扩展普通用户消息直接触发。升级至 1.2.2。

### D05–D07：Python 网络库

本机 urllib3 2.6.3 匹配以下公告，已在 bridge、独立下载器、research requirements 和 Notebook 安装单元统一固定 urllib3 2.8.0：

| 公告 | 风险 / 条件 | 最低修复版本 |
|---|---|---|
| [GHSA-vxq7-64xx-v4gw](https://github.com/advisories/GHSA-vxq7-64xx-v4gw) | High，恶意 chunked 响应导致流式 API 无界内存；Requests streaming 也受影响 | 2.8.0 |
| [GHSA-mf9v-mfxr-j63j](https://github.com/advisories/GHSA-mf9v-mfxr-j63j) | High，Brotli 解压/丢弃响应资源耗尽 | 2.7.0 |
| [GHSA-qccp-gfcp-xxvc](https://github.com/advisories/GHSA-qccp-gfcp-xxvc) | High，低层代理重定向转发敏感头 | 2.7.0 |
| [GHSA-8988-9cw3-xx77](https://github.com/advisories/GHSA-8988-9cw3-xx77) | High，HTTPS proxy 的 TLS context 应用错误 | 2.8.0 |
| [GHSA-gh4c-6fx4-qh6g](https://github.com/advisories/GHSA-gh4c-6fx4-qh6g) | Medium，分块 deflate 解码循环导致 DoS | 2.8.0 |

项目有媒体网络处理、Requests 下载 cloudflared、yt-dlp 下载器；Requests/urllib3 handler 和攻击者响应的具体路径须在实际 Colab 核实。代码没有设置自定义代理 TLS context，没有直接使用低层 urllib3 代理重定向；环境代理和第三方 downloader 路径待确认。

同时固定 requests 2.33.0，解决 [extract_zipped_paths 临时文件重用](https://github.com/advisories/GHSA-gc5v-m9x4-r6x2)；本项目普通 get/post 未直接使用该工具函数。固定 idna 3.15，解决 [恶意 encode 输入性能 DoS](https://github.com/advisories/GHSA-65pc-fj4g-8rjx)；输入社交/Google host 有白名单，重定向和 extractor 派生 URL 路径待确认。已从 PyPI 核对修复版本存在和 Python 要求、Requests 的 urllib3<3/idna<4 约束相容。

将 bridge 的 requests import 移到安装完成后，避免脚本首次启动时先导入旧版本。没有直接修改本机共享 Python。已加载旧模块的 Notebook 应重启运行时后重新安装；当前部署版本仍待确认。

### C01–C02：后台消息授权

原 upsertSheet 没有限制调用的 content 来源；旧 Facebook job API 校验了 Notebook 域但没有把 notebookId 绑定到当前标签页，可能访问另一本笔记本的任务。攻击条件是扩展自身其他 content 上下文被滥用/攻陷，或受信 Notebook 上下文构造其他 notebookId；普通网页不能凭空调用此扩展的 runtime 内部 listener。

统一校验 sender.id 与 runtime.id；Notebook sender 必须是顶层 frame、HTTPS、准确 host、无非标准 port；upsertSheet 限制 Notebook 来源；旧五个 job 操作按 payload 的实际层级取 notebookId，再通过 chrome.tabs.get 的当前 URL 和既有 validateWorkspaceAccess 验证。新增 runtime listener 实测，覆盖错误来源、子 frame、外部扩展 ID、跨 notebook 和正常写入路径。

### C03–C04：重定向与目标校验

原控制 API 默认跟随 redirect：若受信隧道服务遭控制并返回 307/308，可能把带会话 token 的 POST 转发到其他 host。现在控制 POST/GET 都使用 redirect:error、credentials:omit；不需要网页 cookie，避免在最终目标才暴露数据。

原 Python 媒体上传只检查首个 Google URL：若它返回重定向，媒体 POST 可能跟随到白名单以外。现在 requests.post 使用 allow_redirects=False，非 2xx 仍走失败处理；Google 上传 URL 额外拒绝 userinfo 和非 443 port。条件是攻击者掌握/诱导受信首跳或合法可重定向入口，未声称当前 Google 上传端存在该行为。补充 URL 白名单测试与控制请求参数测试。

### C05：表格公式注入（开发者授权）

复制记录或完整结果时，攻击者可在转录、翻译或 ID 中放入以 =、+、-、@ 开头的表格公式；用户粘贴到支持公式的表格软件后可能触发外部请求或欺骗内容，具体执行取决于软件配置。

在共用 serializeTsv 中先给危险单元格加单引号，再执行 TSV 引号/换行转义；覆盖前置空白、控制字符及开头 TAB/CR/LF。两个复制入口自动生效，原始存储和自动登记 JSON 保持原文。测试验证危险前缀、引号/换行、普通内容、已有单引号及数据没有被原地修改。用户可见变化：以减号等开头的正常文本也会在导出时加前缀，这是开发者选择的统一策略。Apps Script 的 RAW 写入/公式处理不在源码中，仍待确认。

### C06、C09：令牌、日志与公开错误

Python 输出脚本原向 parent 的 * origin 发含 token 的消息；被其他父页面嵌入时可能泄露。将 targetOrigin 固定为 https://colab.research.google.com。

Notebook API、MAIN world 的 debug/error 数据原截取响应或请求正文，可能包含转录内容及业务数据。改为长度/结构摘要；表格非 JSON 错误不附响应正文。Gradio 不展示公开内部错误，bridge 清理错误中的 HTTPS URL，减少带签名上传链接进入事件。多处调试日志原来已经只在 DEV 输出，因此正文日志风险评为 Low；仍应避免把完整开发 console、Colab 输出或业务错误共享到公共渠道。

### C07–C08：CI/CD

release 打包原将 github.ref_name 直接插入 shell，特殊 tag 在 shell 展开阶段有注入风险。既有步骤已经验证 tag 等于 manifest 的 v版本，因此本次属于纵深防御，未确认能绕过前置验证的攻击。改为 env RELEASE_TAG，再用带引号的 shell 变量。

四个 Action 均固定到核实过的对应主版本完整 commit SHA：checkout v4、setup-node v4、attest-build-provenance v2、action-gh-release v2。checkout 设置 persist-credentials:false，避免 Git 配置保留可写 token。workflow 只由版本 tag 触发，没有 pull_request_target；发布权限仍服务于 release/attestation，未擅自删功能或升级 Action 大版本。仅静态检查，真实 GitHub Actions 执行待确认。

### S01：密钥与凭据

搜索配置、测试、示例、注释、文档、Notebook/research 和 dist 的已知供应商 token、私钥、数据库连接串、Webhook、硬编码密码/授权字段等。扫描约 129 个当前文本文件、37 个二进制文件的文件清单，以及本地 Git 可达历史的 244 个 blob；未发现确认的真实密钥。模式扫描无法证明不存在未知格式或二进制内的凭据。

没有发现被跟踪的 .env 或真实私钥文件；增加 .env、.env.*、pem/key/p12/pfx 忽略规则，并明确 .env.example 例外。未发现需要迁移的硬编码凭据，因此没有捏造环境变量配置或空模板。TOKEN 是每次会话 secrets.token_urlsafe(48) 生成的随机值，checksum、测试 token 和公开示例 URL 不等于真实长期密钥。

如后续发现已提交或共享过的凭据，必须在对应平台作废并重新生成；只从代码删除不够。真实云密钥不应写进扩展 bundle 或 VITE_ 变量。Colab 会在运行时输出临时 token；终止该 bridge/运行时并重新启动可更换此会话凭据。

## 5. 需要开发者决定及剩余风险

### D04：LocalTunnel 保留决定

localtunnel 2.0.2 的发行时间为 2021-09-18，固定 axios 0.21.4；多年没有新 npm 发行，不能仅据此断言仓库已停维护。Axios 匹配 [绝对 URL SSRF](https://github.com/advisories/GHSA-jr5f-v2jv-69x6) 和 [data URI DoS](https://github.com/advisories/GHSA-4hjh-wcwx-xvwj) 等公告；对应修复线为 0.30.0/1.8.2 和 0.30.2/1.12.0。项目调用的是固定 LocalTunnel 服务 API，不接收任意 axios URL；实际触发这些功能「待确认」，没有把依赖公告直接等同于已复现 SSRF。

选项：

1. 保留并接受已知依赖风险，继续限制输入和临时 token 生命周期（开发者已选择）。
2. 改为已经提供的、带 SHA256 校验的 cloudflared 主路径；改变隧道可用性和运行行为，需要验证服务可达性。建议后续采用。
3. 维护 LocalTunnel fork/override 安全 axios，重测连接、错误处理和兼容性；维护成本高，不应假定换依赖就一定兼容。

本次没有修改 LocalTunnel 路径。`npm audit` 的 0 只覆盖根锁文件，绝不覆盖 Colab 的这个 npx 依赖树。

### R01–R03：页面/后端信任边界

- MAIN world bridge 校验 origin/source、token、action 和 payload，但 token 经同页 postMessage 可被同源脚本观察；它不是对抗 NotebookLM 页内恶意脚本的独立身份凭据。已有同源执行能力的攻击者可能伪造转录/删除请求，影响取决于 Google 页内权限。可选方案是将敏感授权放在 isolated world，并对删除等动作加入用户确认；涉及架构和交互取舍，本次没有擅自改业务。
- Colab relay 接受 *.googleusercontent.com 消息，但没有把 MessageEvent.source 绑定到具体输出 iframe；会话 ID/token 也可能因分享 Notebook 输出被泄露。攻击需要受信 host 上可向该窗口发消息的上下文及正确会话信息，后台还有会话校验，未证实跨用户绕过。建议识别实际 output iframe source、绑定会话/导航生命周期，再做真实 Colab 回归；不要直接把现有 origin 判断当作完整认证。
- Apps Script client 发送 database_url 和 records，服务端源码缺失。需核实调用者鉴权、可写 spreadsheet/gid 白名单、用户隔离、速率限制，以及危险字符串是否以 RAW 存入单元格。公开 deployment URL 本身不能作为唯一授权凭据。建议补入后端源码后审核；本次不改变线上 API 契约。

### R04–R05：权限、维护与运行环境

- manifest 只有 storage 权限，没有 all_urls、cookies、scripting 或 externally_connectable。通配临时隧道域和 Google output frame 是当前功能所用；缩为动态 optional_host_permissions 会改变授权交互，建议后续评估。
- @webextkits/storage-local 1.0.0 的 npm 元信息未提供 repository，发行包已检查为本地 storage/default 合并封装，未发现远程执行或网络代码；没有证据认定仿冒，但来源与维护策略待确认。建议补官方仓库/发布证明。CRXJS 的 Rollup 2、rxjs 7.5.7 较旧，跟随插件兼容升级，不能直接擅自切换主版本。
- Python 只固定关键直接/网络库，没有全量 hash lock；ipywidgets 范围、系统 ffmpeg、npx 间接依赖及未来 Colab 基础镜像仍会变化。建议隔离环境、生成实际依赖清单与可复现锁，再运行 pip-audit；本机共享环境里的旧 requests/urllib3/idna 并未升级。
- 多媒体下载存在不可避免的外部 URL/redirect 和解析器攻击面；保留既有 host allowlist、下载大小/时间限制、子进程隔离和 token 校验。若要做到完整出口 SSRF 防护，需要 DNS/重定向/网络出口策略与合法 CDN 兼容设计，不能用简单拒绝所有跳转替换现有下载功能。

## 6. 其他重点审查结论

| 项目 | 结论与边界 |
|---|---|
| SQL/NoSQL、反序列化、zip slip | 没有发现 SQL/NoSQL 拼接、pickle/不安全 YAML 或服务端解压任意用户 zip 的路径；JSON/TSV 有用途和长度/行数限制 |
| 命令执行/动态加载 | subprocess 使用参数数组，无 shell=True；Python bootstrap exec 的内容来自打包源码且有 checksum，不是用户提交的任意脚本；pip/npx/apt 属供应链风险 |
| XSS/模板 | 主要动态业务文本使用 textContent/value；innerHTML 出现在固定 UI 模板，icon URL 来自扩展；读取 document.innerHTML 是解析页面内容，未发现转录直接拼入可执行 HTML |
| CSRF/CORS/鉴权 | Gradio 敏感操作逐次校验随机 token，桥接具有会话/来源校验；未证明纯跨站无 token 控制。后端 Apps Script、同源 MAIN world 和 output frame 边界见 R01–R03 |
| SSRF/开放重定向 | 已修复控制/上传的重定向问题；社交媒体入口限制 host。第三方 extractor 跳转、实际 DNS/网络出口仍属待确认；没有发现以任意输入驱动浏览器开放跳转的路径 |
| 文件与路径 | 下载输出在生成的运行目录，子进程/时限/大小上限存在；未发现用户路径直接作为任意文件读写目标，媒体解析器与磁盘容量依赖运行环境 |
| 加密/TLS | token 使用 secrets，比较用 compare_digest，下载工具 checksum SHA256；未发现弱密码学/硬编码 IV、verify=False 或禁用 TLS 校验。真实代理环境待确认 |
| 远程代码、桌面/移动 | 没有远程 JS/eval 注入扩展页面的路径；项目不是 Electron/移动应用，没有 nodeIntegration/WebView/IPC 配置 |
| 日志和构建产物 | 已去掉多处正文预览，dist 重新构建；不保证所有业务 error 字符串完全无用户信息；不要公共分享真实 console/Notebook 输出 |

## 7. 验证与后续行动

已执行并通过：

- `npm run check`：tsc、139 项 TypeScript 测试、Vite 生产构建、verify-build。
- `python -m unittest discover -s tests -p '*_test.py'`：10 项测试。
- 所有项目 Python 文件 AST 语法校验；独立下载器 .py 与 Notebook 代码单元一致性校验。
- `npm audit --json`：0；修复后 npm 条目和新增 Python 固定版本 OSV 复查。
- `git diff --check`；清理未使用类型/常量后补跑 typecheck。
- ignore/跟踪状态、当前文本与本地 Git 历史的凭据模式扫描。

构建出现已有的 icon-128.png 重复输出提示，但构建与 verify-build 成功。没有做 live Colab、Google API、Apps Script 或 release workflow 验证，不能承诺所有真实服务兼容性。

建议下一步依序：重启已有 Colab 并核对实际安全网络库版本；在专用 venv 升级本机实验环境；补入 Apps Script 源码；验证带单引号 TSV 在实际 Excel/Sheets 粘贴为文本；安排 LocalTunnel 替代验证；定期重跑 npm audit/OSV，并生成 Python 全量锁和部署清单。当前工作区保留原有未跟踪 research/下载器，未删除用户文件。
