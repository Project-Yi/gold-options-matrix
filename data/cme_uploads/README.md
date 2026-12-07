# 芝商所 CME 纽约金期权（OG / 192）上传目录

从芝商所官网（`https://www.cmegroup.com/markets/metals/precious/gold/volume/options`）登录并下载的每日期权数据文件（支持 `.csv` / `.tsv` / `.xlsx`），可直接上传到本目录：

- 建议命名包含交易日期与合约，例如：`20261204_192-F27.csv` 或 `20261204_OG.xlsx`
- 推送或通过 GitHub 网页 `Add file -> Upload files` 上传后，GitHub Actions 会自动解析并更新 `data/dashboard.json` 与历史曲线，手机/电脑看板约 30 秒后同步生效。
