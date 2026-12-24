# ScholarKernel 离线原文检索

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

同一版本可在重启后重放。v1 和 v2 的实现指纹不同，旧定位清单请保留并用原 v1 核验。复制复算凭证不会复制正文、原始数值、结果或系统路径。凭证中的确认标志只记录使用者当时的选择。复核他人凭证时仍应自行检查条件。

在 Python 中先调用 `archive.measure({"proof": refs, "calculation": None})`，其中 `refs` 是完整的定位清单。读取返回的 `measurements` 和 `readings_version`。第二次调用保持相同的 `proof`，将 `calculation` 设为含 `left`、`right`、`operation`、`conditions_checked` 和 `readings_version` 的对象。前两项只接受所选读数的 `key`，运算可取 `difference`、`absolute_difference` 或 `ratio`，确认必须显式为布尔真。服务会重读原件，拒绝自填数值、过期版本和来源不符的请求。结果中 `fraction` 为精确值，`rounded` 说明显示值是否经过舍入，`answer` 始终为空，`release_answer` 始终为假。


## 运行范围和配置

- Windows 本机现有 Python 3.13，依赖 SQLite FTS5、固定 PDFium 5.15.2、Pillow 和冻结 H6 解析环境。以 `evidence.py status` 的实际检查为准。启动脚本默认使用 `D:\Anaconda3\python.exe`。若已安装相同环境，可在当前会话设置 `SK_EVIDENCE_PYTHON` 指向解释器。
- 固定实验根为 `F:\AI\PDF_Archive\ScholarKernel\Enrichment\2026-12-22-v634`，使用 `hybrid-h6` 的冻结索引、`hybrid-h10/dataset-v1/safe-works.jsonl`、v634 原件清单及 F 盘 PDF。白名单及指纹见 `evidence.py` 的 PINS。任一不符请核查原始版本，切勿直接重写指纹。
- 1,000 篇，21,760 个物理页，85,531 个原块，149,302 个校验窗口。在线查询只对原块做本机 FTS5 BM25 排序，默认每篇一段。没有调用向量检索、重排器或生成模型，H10 实验分数不能当作本工具的召回率。
- 每次返回至多 5 块、至多 5,250 个码点。物理页从 1 起，原页字符从 0 起，采用换行统一为 LF 后的 Unicode 半开区间 `[start_char,end_char)`。引用为原文，不用检索规范化文本替换。PDF 文本提取顺序可能不同于页面视觉顺序。
- 服务只绑定 127.0.0.1。省略端口时由系统分配，亦可指定 `serve --port 8765`。禁止将服务代理到公网。会话令牌只用于同源检查，不能隔离同一电脑上已获权限的其他程序。
- 候选排序缓存最多 128 条，原页临时定位最多 512 条。重新命中仍复查源 PDF。启动时校验索引 SHA-256，运行时监测大小、时间与文件身份，变化即停用缓存并要求重新启动。该机制不能抵御有意伪造全部元数据并同时改写代码的本机用户。对照清单绑定当前实现和索引版本。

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
| /api/measure | proof 为完整定位清单，calculation 为空或指定两项标识、操作、规则版本和人工核对状态 | 可选读数或可重放的算式与定位，不接收自填数值 |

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

未设 `SK_TEST_FROZEN` 会跳过原件依赖测试。WMI 后备仅作用于当前 Python 进程。benchmark.py 统计 24 个工程查询的首次排序、重复查询、原文核验及预览时间，P95 取最近秩。操作系统文件缓存不会清空。结果不代表文献相关性。

增量工具只将同一批原文块重放到 `hybrid-h11/rehearsal/<run>/lexical-shadow.sqlite`，也可用 `--work-dir` 指向 F 盘 Codex 工作区的隔离目录。它不采集、删除或接纳新论文，不写向量，不切换任何正式指针。预留 2 GiB 空间，按最多 20 篇一批原子提交。异常退出后同名恢复，未提交的一批可重新处理。作品与 PDF 唯一，已写入的块和全文词项均核对。缺少完整清单时不得使用新索引。重跑要求总量、15 个对照查询的前 20 排序和封存指纹一致。旧版或损坏批次保留原件，改用新的 run 标识。
