// Authored synthetic passages. Each tuple holds a query and two relevance judgments:
// direct answer (grade 2), supporting context (grade 1). All other passages are distractors.
export const topics = {
  zh: [
    ["跨语言检索如何处理查询翻译", "跨语言检索用查询翻译把原问题改写到语料所在语言。", "查询翻译时保留专有名词，避免破坏实体匹配。"],
    ["双栏论文的阅读顺序如何还原", "双 栏 论 文 先 按 版 面 划 分 列，再 从 左 至 右 恢 复 阅 读 顺 序。", "还原阅读顺序前要把跨栏标题和页脚分开。"],
    ["嵌入模型升级如何隔离旧向量", "嵌入模型升级后按版本隔离旧向量，不混用不同空间。", "版本切换后旧向量不可比较，重建索引前保留全文搜索。"],
    ["文献引用怎么核对原文页码", "核 对 文 献 引 用 需 要 回 到 原 文 页 码，逐 条 检 查 证 据。", "记录原文页码与段落偏移，审阅者能定位对应结论。"],
    ["中文分词对短查询的影响", "短查询中中文分词可采用相邻字符二元组，增加局部匹配。", "中文分词后还要保留单字实体，不要统一过滤。"],
    ["如何测量流式回答首字延迟", "流式回答首字延迟从请求开始计时，到第一段可见文本结束。", "排队和网络耗时会影响首字延迟，不能只测开流。"],
    ["文档入库重试怎样复用成功批次", "文档入库重试时按内容哈希复用已经成功的批次。", "成功批次的检查点要限定文档与模型修订号。"],
    ["精排失败怎样保留候选文献", "远端精排失败时改为本地词项打分，保留候选文献。", "候选文献按唯一编号去重，同名文稿不应合并。"],
  ],
  en: [
    ["why use hard negatives for dense retrieval", "Hard negatives teach dense retrieval to separate plausible but irrelevant passages.", "Mining hard negatives from previous runs requires removing false negatives."],
    ["compare reciprocal rank fusion with score normalization", "Reciprocal rank fusion combines ranks without score normalization across retrieval channels.", "Score normalization can change when a single outlier enters the candidate pool."],
    ["how to audit citation support beyond identifiers", "Audit citation support by reading the cited passage, not just resolving identifiers.", "A citation may name a genuine paper without supporting the specific claim."],
    ["which metric discounts low relevance at later ranks", "Graded gain discounts relevance at later ranks using a logarithm of position.", "Binary recall is not a position-sensitive metric for relevance."],
    ["detect reordered embedding responses in a batch", "Validate each index to detect reordered embedding responses before restoring batch order.", "A batch of embeddings needs unique indices and a consistent dimension."],
    ["restore reading order in two columns", "To restore reading order, group blocks into columns using horizontal position.", "A full-width section heading can span two columns and must be separated."],
    ["why distinguish first token latency from completion", "First token latency measures responsiveness; completion includes the full generated answer.", "A fast first token does not rule out a slow stream or a long pause."],
    ["avoid duplicate work after a worker crash", "A durable checkpoint avoids duplicate work when a worker recovers after a crash.", "An expired worker lease must not authorize a second publish."],
  ],
} as const

export const negatives = [
  "论文作者的名字按贡献顺序排列。", "流式数据仓库按时间窗口合并批次。", "翻译模型的参数量与推理成本有关。",
  "图像识别的分类精度用混淆矩阵分析。", "双栏海报可以展示多组样本。", "向量图形可以无损放大。",
  "Low latency storage uses a local disk cache.", "Topic identifiers are assigned by the data owner.",
  "The last batch of training examples is padded.", "Two columns report the mean and standard deviation.",
  "Dense layers connect every hidden unit.", "A duplicate receipt does not change the invoice total.",
]
