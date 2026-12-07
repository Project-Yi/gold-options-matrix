# 芝商所 CME 纽约金期权（OG / 192）上传目录

从芝商所官网（`https://www.cmegroup.com/markets/metals/precious/gold/volume/options`）登录并下载的每日期权数据文件（支持 `.csv` / `.tsv` / `.xlsx`），可直接上传到本目录：

- 自动命名格式为 `YYYYMMDD_VoiDetailsForProduct.xls`（例如：`20261204_VoiDetailsForProduct.xls`）；也支持手动上传未带前缀的 `.xls` / `.xlsx` / `.csv` 文件，脚本会自动加日期前缀归档。
- 推送或上传到本目录后，GitHub Actions 会通过 `git diff` 自动识别并触发 `fetch-and-commit` 解析，更新 `data/dashboard.json` 与历史曲线，随后自动发布至线上 Pages（约 35 秒生效）。
