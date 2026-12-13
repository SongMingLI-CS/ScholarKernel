# 学术质量验证

## 中英文开放论文：片段级回归

在项目根目录执行。目录只存放公开原文，不提交 PDF；下载是可选步骤，脚本本身不联网、不调用模型或数据库。先安装锁文件中的依赖并生成 Prisma 客户端。

```sh
papers="$(mktemp -d)"
for id in 2020.ccl-1.21 2020.emnlp-main.550; do
  curl --fail --location "https://aclanthology.org/$id.pdf" -o "$papers/$id.pdf" || exit 1
done
node --import tsx evals/papers.ts "$papers"
```

脚本核对 PDF 的 SHA-256，再走项目本地 PDF.js 分段器。每篇取预先标记的三个完整片段，调用文献库同一提取函数，并检查四项摘录的关键内容、PDF 页码、原文起止位置。输出仅含计数、页码和检查结果。换版 PDF 或分段器变更需要人工复核索引，不能直接改预期让测试变绿。

| 论文 | 实测分段 | 方法 | 数据集 | 指标 | 局限 |
| --- | ---: | --- | --- | --- | --- |
| [联合依存分析的汉语语义组合模型](https://aclanthology.org/2020.ccl-1.21/) | 83 | 联合依存分析与语义组合，p.1 | CTB5、LCQMC，p.7 | 复述识别 F1 78.03%，p.1 | 与已有复述识别模型存在差距，p.9 |
| [Dense Passage Retrieval for Open-Domain Question Answering](https://aclanthology.org/2020.emnlp-main.550/) | 127 | 双编码器，p.2 | 五个问答数据集，p.4 | Natural Questions top-20 检索准确率 DPR 78.4%、BM25 59.1%，p.5 | SQuAD 为例外，p.5 |

两篇共 8 个目标字段均通过；这是**定点回归**，不是整库召回率、任意论文的准确率或在线模型实测。页码按 PDF 从 1 起计。中文论文摘要与表 6、7 的正确率数值不同（76.81% 与 76.37%），所以只核对一致的 F1，不替作者消解差异。

实际界面按权限从每篇召回的前 8 个片段中抽取候选句，不拼接也不补写。可点击单项返回对应片段，复制 Markdown 对比表时保留摘录与位置。未检出不等于原文未报告；作者对基线的描述、表格跨行、PDF 章节识别都可能导致误归类，引用前需核对。
