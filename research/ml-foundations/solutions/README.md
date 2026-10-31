# 参考解答索引

完整参考实现与学生 TODO 分开保存：

- 经典算法的 NumPy 参考实现位于 `../src/ml_foundations/`；对应 exercise/acceptance 在 `../classical-ml/<algorithm>/`。
- 检索实现位于 `../src/ml_foundations/{bm25,dense,rrf,metrics}.py`；手算 fixture 与单元测试分别位于 `../information-retrieval/`、`../tests/test_retrieval.py`。
- 数学核心数值函数由课程 README 的 NumPy snippets 和回归/分类实现给出。先不打开参考代码；先写出假设、推导、边界，再用独立 acceptance 结果反思。
- TODO 练习脚本不是隐藏完整答案的变体；`NotImplementedError` 是有意保留的学习任务。

Acceptance 优先验证接口、边界与不变量，不要求逐行复制参考答案。自测通过也不代表学习者已掌握；最终需要通过手算、口述和新数据迁移解释验收。
