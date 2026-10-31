# Naive Bayes

由 Bayes 定理，`P(c|x) ∝ P(c)P(x|c)`。Naive 条件独立假设把 `P(x|c)` 写成 `ΠⱼP(xⱼ|c)`；实现时通常累加 log probability，避免很多小数相乘下溢。

手算二元词袋：正类 10 篇中词“retrieval”出现 6 篇，负类 10 篇中出现 2 篇；Laplace α=1 后 likelihood 分别为 `(6+1)/(10+2)=7/12` 与 `(2+1)/12=1/4`。这是 Multinomial/Bernoulli 选择及平滑的示例，不代表连续 embedding 适合 MultinomialNB。

scikit-learn：`MultinomialNB(alpha=1).fit(X_counts,y)`；对标准化后的连续特征可比较 `GaussianNB`。小样本手写练习见 `exercise.py`，完整库实现作对照。

局限：独立假设常不成立；相关词证据被重复计入；概率校准可能较差。理解题：先验如何影响后验？Laplace smoothing 为何避免零概率？GaussianNB 与 MultinomialNB 输入假设有何不同？面试：手算一条朴素 Bayes 分类。

TODO：完成 `class_prior` 并运行 `python acceptance.py`；然后用 sklearn 训练 toy text counts，解释 log probability。
