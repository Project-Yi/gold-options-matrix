# 黄金期权矩阵 · Gold Options Matrix（黄金ETF 华安 / 沪金 / 伦敦金 / 纽约金）

- **在线看板（手机 / 电脑直接打开）**：https://project-yi.github.io/gold-options-matrix/

面向**无杠杆黄金ETF 华安**中长线研究的纯免费、零安装网页看板。聚焦 **黄金ETF 华安、沪金（期货/现货/期权）、伦敦金现货、纽约金（COMEX 期货 + 芝商所 CME 期权）**，部署到 GitHub Pages 后，手机和电脑浏览器打开网址即可查看。

---

## 核心功能

1. **全球与国内金价总览条（浏览器实时自动更新）**
   - **黄金ETF 华安（`518880.SH`）**：最新价、涨跌幅、今开与日内高低区间。
   - **国内沪金期货主连（SHFE AU）** & **国内现货（SGE Au(T+D)）**：国内期现价差与日内区间。
   - **国际伦敦金现货（XAU/USD）** & **COMEX 纽约金期货（GC）**：国际期现价差与日内区间。
   - 打开网页即直连公开行情接口每 **30 秒自动刷新**（切后台自动暂停省电），并支持手动点击「刷新行情」。
2. **左侧：期权双翼分布图（严格仅收盘后更新 · 主力合约自动换月）**
   - 橙红折线展示各行权价 **存量（OI）** 并自动标注峰值；0 轴居中的青绿双向柱展示每日 **加减仓（OI Change）**。
   - **严格收盘后更新（不含盘中数据）**：
     - **上期所沪金期权（AU）**：15:00 收盘、约 15:25 发布日终清算，GitHub Actions 于**周一至周五 15:42（16:23 兜底，北京时间）**拉取收盘最终数据（15:30 前运行也会自动截断至上一已收盘交易日，绝不写入盘中数据）。
     - **芝商所 CME 纽约金期权（OG / 192）**：实测美中次日 00:20 CT（冬令时北京 **14:20** / 夏令时 **13:20**，偶发延迟至 15:00）发布初版清算（Preliminary `P`），Linux 服务器定时于**周二至周六 14:35（15:20 兜底）**自动下载并推送至 `data/cme_uploads/`，触发 GitHub Actions 约 40 秒解析上线。
   - **长期自动换月**：后端按「距到期 `≥ 7` 天且总存量最高」自动切换主力合约并淘汰已过期合约，无任何写死月份，可跨年长期使用。
   - **芝商所 CME 数据自动下载与归档**：已接入芝商所官方免登录 Excel 导出接口（`voiProductDetailsViewExport.ctl?media=xls&tradeDate={YYYYMMDD}&reportType={P|F}&productId=437`），自动按已收盘交易日下载并带日期前缀归档为 `data/cme_uploads/YYYYMMDD_VoiDetailsForProduct.xls`（自动仅保留最近 10 份原始 `.xls` 防仓库膨胀，365 日解析历史永久保存在 `data/history_cme.json`），同时保留手动拖入/上传兜底。
3. **右侧：四张中长线趋势联动图**
   - **价格 K 线 + 最大痛苦价值（Max Pain）+ 成交量**（`黄金ETF 华安` / `沪金 AU` / `纽约金 GC`）
   - **波动率对比（IV 隐含波动率 vs HV 20日历史波动率）**
   - **全量期权持仓量（OI）与成交量 vs 金价趋势**（三独立 Y 轴：成交量柱 + 未平仓量线 + 金价线）
   - **全合约持仓空多比（Put/Call Ratio）历史走势 vs 金价**

---

## 三分钟免费上线（手机/电脑直接访问）

1. 在 [GitHub](https://github.com/new) 新建仓库并推送本项目到 `main` 分支。
2. 开启 **Settings → Pages**（Branch 选 `main`、目录选 `/ (root)`）与 **Settings → Actions → General → Read and write permissions**。
3. 约 1 分钟后即可通过 `https://<你的用户名>.github.io/<仓库名>/` 在手机/电脑访问（手机浏览器点「添加到主屏幕」即可免装 App 使用）。
4. **芝商所 CME 数据自动更新 & 手动兜底**：
   - 定时任务会自动通过芝商所免登录公开接口拉取每日最新及补齐近 30 个交易日历史；
   - 若云端偶遇 CME IP 临时限流，也可随时下载 `VoiDetailsForProduct.xls` 拖入网页本地解析，或上传到仓库 `data/cme_uploads/` 自动触发更新。

---

## 本地更新与预览

```bash
python scripts/fetch_data.py
python -m http.server 8765 --bind 127.0.0.1
```
或直接双击 `preview.bat` 打开本地预览。
