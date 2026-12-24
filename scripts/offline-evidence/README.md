# ScholarKernel 离线原文检索 v4

这个工具只显示经本机 PDF 逐段核对的**候选证据**。阅读时请区分“这句话确实在这一页”和“这句话足以证明我的判断”。例如表中两个值的单位一致，也要检查它们来自哪个实验、哪一行和哪一列。工具不会生成或发布事实回答。

## 启动

1. 在本机 F 盘打开本目录的 `Start.cmd`。也可以在 PowerShell 进入本目录执行下面的命令。程序不会安装软件、拉取模型或读取当前正式库指针。
2. 浏览器打开本机页面。默认示例用“湖面温度”和全部词匹配。词表扩展会把“湖面”作为 lake 与 surface 的组合，把“温度”展开到 temperature。检索词直接显示在页面上。长问题宜拆成关键词，陌生词可用论文中的英文原词。
3. 选中一个片段，查看“PDF 原页”和“定位与哈希”。有特殊字符、断词、表格或双栏时应对照版面。“仅在本文检索”可继续寻找表头、研究条件、单位和具体对照。
4. 选“加入对照”再检索下一组关键词。打开右上角“对照”，最多并排核查五段。复制定位清单后可在同一版本的服务中粘贴恢复。清单没有原文，服务会重新读取每一份原件。复制原文会把文本写入系统剪贴板，仅在本机剪贴板符合你的隐私要求时使用。
5. 浏览器里按 `/` 定位检索框。在启动窗口按 Ctrl+C 关闭服务。网页不持久保存查询历史和对照清单，重启会更换端口和会话令牌。

```powershell
& 'D:\Anaconda3\python.exe' -B -X utf8 evidence.py serve --open
```

## 按引文定位原话

在任一候选点“同页连续原文”，展开“按引文定位原话”。输入 2 到 240 个 Unicode 码点，首尾不留空白。点“定位这句话”，确认显示的原话和上下文，再点“核对所选区间”。服务重读物理页并核对范围后，才会显示原页区间、摘要和可复制凭证。原文位置采用左闭右开区间。

- **逐字唯一匹配**要求整段已显示的上下文中只出现一次，区分大小写、标点、负号、上下标和单位。浏览器的多行文本框使用 LF 换行。若同句出现多次，请把相邻限定条件一起粘贴，或在上方直接选取正确位置。
- **空白或断行相异**只给出人工核查位置。原文中的连续普通空格、制表符和单次换行可以与输入中的一个普通空格对应。该过程保留原页坐标，禁止跨空行拼接。还原后超过 240 个码点、原话不唯一、数字不同或出现其他文字改动都无法依靠这条规则定位。引用时以核验后的原文为准。请查看 PDF 版面，避免把多栏相邻或表格断行误读成连续叙述。
- 查找范围仅限上方已验证的同页连续原文。相邻块内的内容如果没有接触当前原块，请换到对应原块核查。没有命中不能说明整篇论文缺少该事实。
- 粘贴内容只在当前浏览器页面中比对。服务收到的是原有定位凭证和码点端点。工具不主动读取系统剪贴板，不保存粘贴历史。编辑引文会清除旧区间核验结果。编辑端点或重新拖选则回到手工核验方式。下方有未处理的凭证时请先重验或清空凭证。
- v4 沿用 v3 检索、原件回读、接口与凭证格式，v3 生成的清单及原页凭证可直接重验。手动查到的引文不计入模型召回，出处核对不代表科学结论已确认。

## 在同一物理页上核查被切开的句子

以本地示例试一次。检索 `lake surface temperature`，选“全部词匹配”。打开题名以 *Development of a next-generation general ocean circulation model* 开头的论文，物理第 6 页的候选块为 `c:31086`，范围为 `[2838,3884)`。

1. 点“同页连续原文”。工具只取同一作品、同一 PDF 和同一物理页上紧邻的前后各一块。这个例子将 3 个块还原为 `[1892,4831)`，原块以浅绿色标出。核对方法的叙述从原块之前就开始了。
2. 拖选连续文字，或把起点设为 `2581`、终点设为 `3094`。点“核对所选区间”。重读后应得到 513 个码点，来自 31085 与 31086 两块，区间 SHA-256 为 `871a1e5877d53452a4c7341180a5e2ff4bf1c70b5fc9295f48c46e9cd96cbef9`。选择区间要与中心块至少重叠一个字符，可以只选原块的一部分。用“查看 PDF 原页”确认表格和分栏顺序。
3. 点“复制区间凭证”。它只含本版索引与算法的版本、中心块定位、起止坐标和校验值，不含正文。可在重启后打开任一候选的“同页连续原文”，粘贴到下方，点“原页重验”。粘贴旧凭证可能切换到另一篇论文，请看清当前文献与物理页。更改起止值或编辑凭证后，要重新核对。
4. 区间按统一换行为 LF 后的 Unicode 码点计数。浏览器的 UTF-16 单元数、文件字节数和排版可见字数都可能不同。相邻块按原页坐标去重，未收录的缺口不会插空格、补写或越页填充。文本连续只代表抽取坐标相连，不能保证视觉阅读顺序或语义可比。

这是人工核查操作。扩出的文字不属于原检索返回的五个候选，不会补入模型输入或修改历史评测。不发起检索、向量和生成调用。凭证绑定位置和内容，只用于检错，不证明是谁作了判断。

### 从 v2 恢复与重放

新版定位清单继续用“对照 → 恢复对照 → 核对并恢复”。如要复核 H10 逐题页或原版工具复制的 **v2 定位清单**，请粘贴后点“转入 v2 清单”。工具只接受既定的 v2 版本，逐条重读原件并核对旧指纹，成功后可另存新版定位。每份清单最多 5 个原块。点击对照片段下方的“核查同页连续原文”，输入逐题页给出的“实际可见”范围，可核对当时的原段 SHA-256。模型当时没有看到该范围之外的上下文。

`v1` 清单及旧版数值复算凭证应使用各自原版工具。此功能不会把旧检索得分、算式或核验结论带入新版。

在本目录运行。把本版“复制区间凭证”的 JSON 保存为 F 盘本地的 `excerpt.json`。命令会输出原文和定位，请只在本机查看。

```powershell
Get-Content -LiteralPath .\excerpt.json -Raw -Encoding UTF8 | & 'D:\Anaconda3\python.exe' -B -X utf8 evidence.py replay
```

## 根据两处原文复算

1. 选择全部词匹配，检索 `sampling rate Hz`，打开 ALMTokenizer 论文的第 14 个物理页。先对照原页的 V2 和 V3 两段，再把同一片段加入对照。
2. 在“原文对照”中选“核对数值与算式”。选择 V2 的 25 Hz 和 V3 的 12.5 Hz。高亮读数对应原页的 `[1035,1040)` 与 `[1224,1231)`。核对两处均为帧率，并确认自己要比较的条件，再勾选确认。差为 12.5 Hz，比为 2 倍。变更任一读数或运算都要重新确认。
3. 可以选择不同论文中的读数。只有单位字面相同的两个不同位置才能参与运算。不能用同一个位置重复计数。若原页中的指标、基线、实验条件或统计周期不可比，应停止复算。

程序依据原页 Unicode 字符串提取非负、明示单位的十进制数。单位限于 `GHz MHz kHz Hz km cm mm ms min kg g m s h %`，不自动换算。会跳过可识别的相邻表格列、置信区间、范围、复合单位和近似表达。复杂排版和断行可能导致漏选或误选。两个读数单位相同只表明字面满足计算要求，程序没有自动判定科学可比性的能力。请以 PDF 版面为准。

程序按有理数计算差、绝对差和比。百分数相减得到百分点，比值的分母不能为零。显示值最多保留小数点后 12 位，采用半偶舍入。若有舍入，界面显示约等号和精确分数。界面和接口不生成事实回答。

### 重放一次计算

用“复制复算凭证”取得 JSON，保存在本机 F 盘的 `calculation.json` 中。它只包括定位清单、读数标识、版本、运算和确认标志。下列命令会重新核对 PDF 与读数。返回值含局部原文，请留在本机。

```powershell
Get-Content -Raw -Encoding UTF8 .\calculation.json | & 'D:\Anaconda3\python.exe' -B -X utf8 evidence.py measure
```

同一版本可在重启后重放。数值复算凭证与实现版本绑定，请使用生成凭证时的相同版本重放。复制复算凭证不会复制正文、原始数值、结果或系统路径。凭证中的确认标志只记录使用者当时的选择。复核他人凭证时仍应自行检查条件。

在 Python 中先调用 `archive.measure({"proof": refs, "calculation": None})`，其中 `refs` 是完整的定位清单。读取返回的 `measurements` 和 `readings_version`。第二次调用保持相同的 `proof`，将 `calculation` 设为含 `left`、`right`、`operation`、`conditions_checked` 和 `readings_version` 的对象。前两项只接受所选读数的 `key`，运算可取 `difference`、`absolute_difference` 或 `ratio`，确认必须显式为布尔真。服务会重读原件，拒绝自填数值、过期版本和来源不符的请求。结果中 `fraction` 为精确值，`rounded` 说明显示值是否经过舍入，`answer` 始终为空，`release_answer` 始终为假。


## 运行范围和配置

- Windows 本机现有 Python 3.13，依赖 SQLite FTS5、固定 PDFium 5.15.2、Pillow 和冻结 H6 解析环境。以 `evidence.py status` 的实际检查为准。启动脚本默认使用 `D:\Anaconda3\python.exe`。若已安装相同环境，可在当前会话设置 `SK_EVIDENCE_PYTHON` 指向解释器。
- 固定实验根为 `F:\AI\PDF_Archive\ScholarKernel\Enrichment\2026-12-22-v634`，使用 `hybrid-h6` 的冻结索引、`hybrid-h10/dataset-v1/safe-works.jsonl`、v634 原件清单及 F 盘 PDF。白名单及指纹见 `evidence.py` 的 PINS。任一不符请核查原始版本，切勿直接重写指纹。
- 1,000 篇，21,760 个物理页，85,531 个原块，149,302 个校验窗口。在线查询只对原块做本机 FTS5 BM25 排序，默认每篇一段。没有调用向量检索、重排器或生成模型，H10 实验分数不能当作本工具的召回率。
- 每次返回至多 5 块、至多 5,250 个码点。物理页从 1 起，原页字符从 0 起，采用换行统一为 LF 后的 Unicode 半开区间 `[start_char,end_char)`。引用为原文，不用检索规范化文本替换。PDF 文本提取顺序可能不同于页面视觉顺序。
- 服务只绑定 127.0.0.1。省略端口时由系统分配，亦可指定 `serve --port 8765`。禁止将服务代理到公网。会话令牌只用于同源检查，不能隔离同一电脑上已获权限的其他程序。
- 候选排序缓存最多 128 条，原页临时定位最多 512 条。重新命中仍复查源 PDF。启动时校验索引 SHA-256，运行时监测大小、时间与文件身份，变化即停用缓存并要求重新启动。该机制不能抵御有意伪造全部元数据并同时改写代码的本机用户。对照清单绑定当前实现和索引版本。

## 输入与核验状态

粘贴或编辑清单后，旧核对结果和旧算式会隐藏。选择“核对并恢复”或“转入 v2 清单”才能启用复制和复算。误粘时关闭对照再打开即可重验此前保存的片段。在区间凭证框里有待验内容时，请点“原页重验”，或先清空凭证再核对手选范围。切换候选后，先前发出的系统剪贴板操作仍可能完成，当前页不会再展示它的完成提示或备用复制框。粘贴到其他位置前请核对内容。

## 命令行和本机 API

```powershell
$py = 'D:\Anaconda3\python.exe'
& $py -B -X utf8 evidence.py status
& $py -B -X utf8 evidence.py search 'lake surface temperature' --all --topic earth_climate --limit 3
& $py -B -X utf8 evidence.py search '恒星光谱' --expand --all
Get-Content -Raw -Encoding UTF8 .\references.json | & $py -B -X utf8 evidence.py verify
```

最后一个命令接收手工保存的定位清单。接口也可在本机 Python 进程中直接调用。每个 Archive 对象只允许一个线程使用，PDFium 不支持并发操作。不同查询各自执行，不能将多个查询的预算当作一题的实验结果。

```python
from evidence import Archive

archive = Archive()
try:
    archive.open()
    result = archive.search({
        "query": "湖面温度",
        "match": "all",
        "expand": True,
        "diverse": True,
        "filters": {"topic": "earth_climate", "year_from": 2020},
        "limit": 3,
    })
    if result["items"]:
        refs = [{k: item[k] for k in ("window_id", "locator")} for item in result["items"]]
        checked = archive.verify({"revision": result["revision"], "references": refs})
        assert checked["answer"] is None and not checked["release_answer"]
finally:
    archive.close()
```

HTTP 客户端先从本机首页读取本次会话的 `meta[name=session]`，仅同源使用，带 `Content-Type: application/json` 和 `X-Scholar-Token`。请求体上限 16 KiB，禁止 URL 传参、外站调用及任意路径访问。页面本身就是可运行的示例。

| POST 路径 | 输入 | 结果 |
| --- | --- | --- |
| /api/status | `{}` | 版本、主题、计数和预算 |
| /api/search | query 必填，match 为 any 或 all。expand、diverse 为布尔值。filters 支持 topic、work_id、year_from、year_to。limit 为 1 到 5 | 按相关度返回候选、原页和原文指纹 |
| /api/page | 当前结果的 locator | 重新验证并在内存渲染的 PNG |
| /api/verify | revision 与 references，后者每项仅含 window_id 和 locator | 成组重读原件，任一失配则拒绝整个请求，重放无排名分 |
| /api/passage | proof 为仅含一个本版中心块的定位清单，selection 为 null 或 [起点, 终点] | 返回同页连续原文、中心范围、来源和原块边界。选定范围后另返回摘录与 receipt |
| /api/replay | 上一步的完整 receipt，含 proof、selection、binding | 按原件重建并比较区间凭证，缺少或不匹配即拒绝 |
| /api/import-v2 | 原 v2 定位清单 | 校验旧指纹，返回当前版重新核实的候选 |
| /api/measure | proof 为完整定位清单，calculation 为空或指定两项标识、操作、规则版本和人工核对状态 | 可选读数或可重放的算式与定位，不接收自填数值 |

命令行子命令 `passage`、`replay` 与 `import-v2` 各从标准输入读一份对应的 JSON。Python 接口分别为 `archive.passage(data)`、`archive.passage(receipt, replay=True)`、`archive.import_v2(old_refs)`。新建区间与核对已有凭证使用不同入口，不能省略凭证校验值来重放旧结果。

搜索无结果只表示当前检索方式未找到。参数错误返回 400，来源或令牌错误为 403，过大请求为 413，未知接口为 404。不支持的内容类型返回 415，无法读取原件或内部校验失败会拒绝返回结果。不要将 `original_verified` 或高检索分当作语义支持。自动回答入口关闭，所有候选均为 `semantic_support=unassessed`。

## 回归、性能和增量复核

```powershell
$py = 'D:\Anaconda3\python.exe'
$env:SK_TEST_FROZEN = '1'
& $py -B -X utf8 -c "import sys; sys.modules['_wmi']=None; import unittest; unittest.main(module=None, argv=['unittest','discover','-v'])"
& $py -B -X utf8 benchmark.py
& $py -B -X utf8 -c "import sys; sys.modules['_wmi']=None; import increment; increment.main()" --run sample-v2 --limit 20
& $py -B -X utf8 -c "import sys; sys.modules['_wmi']=None; import increment; increment.main()" --run sample-v2
```

使用本机已有的 Node.js 运行 `node test_ui.mjs` 可检查延迟响应、切换和编辑时序。这个测试使用合成事件，不会访问系统剪贴板或论文。

未设 `SK_TEST_FROZEN` 会跳过原件依赖测试。WMI 后备仅作用于当前 Python 进程。benchmark.py 统计 24 个工程查询的首次排序、重复查询、原文核验及预览时间，P95 取最近秩。操作系统文件缓存不会清空。结果不代表文献相关性。

增量工具只将同一批原文块重放到 `hybrid-h11/rehearsal/<run>/lexical-shadow.sqlite`，也可用 `--work-dir` 指向 F 盘 Codex 工作区的隔离目录。它不采集、删除或接纳新论文，不写向量，不切换任何正式指针。预留 2 GiB 空间，按最多 20 篇一批原子提交。异常退出后同名恢复，未提交的一批可重新处理。作品与 PDF 唯一，已写入的块和全文词项均核对。缺少完整清单时不得使用新索引。重跑要求总量、15 个对照查询的前 20 排序和封存指纹一致。旧版或损坏批次保留原件，改用新的 run 标识。
