# 验收资料索引

| 文件 | 用途 |
| --- | --- |
| `cases.json` | 13 组验收用例的结构化输入、预期、证据要求、验证环境与状态（默认 `pending`）；供自动化/人工逐组消费 |
| `results-table.md` | 结果对照表：8→7、草图 246/154/58/4/18/28、页面/模板/缓存/发布/规模预期速查 |
| `environments.md` | 每组验证环境分类（离线样例 / 模拟服务 / 真实线路 / 设备）、组件、阻断风险与 mock 实现约定 |
| `record-template.md` | 验收记录模板：批次信息、环境、逐组记录表、缺陷/待复测与签核 |

执行提醒：

- 13 组当前全部为**待测**；既有实验（multi-sub、docker-probe、arm-real-nodes）仅作参考，不能据此勾选通过。
- 每组记录必须区分四类证据，并附环境版本、输入 fixture 路径与哈希、实际结果与日志/截图。
- 修改 fixtures 后运行 `uv run fixtures/tools/build_fixtures.py` 更新 `manifest.json`，再运行 `uv run fixtures/tools/validate_fixtures.py`。
