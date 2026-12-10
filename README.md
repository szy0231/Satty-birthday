# Satty 的生日视频

Satty 打开一个秘密链接，点编号火漆，看朋友们的视频。只有你能上传。没有服务器：一个 Cloudflare Worker + R2 存储桶。

- `src/worker.js` 所有接口（看视频、上传、排序、删除）
- `public/satty.html` Satty 看的页面
- `public/admin.html` 你的上传页
- 视频原样存在 R2：`v/<随机编号>.<扩展名>`；顺序在 `manifest.json`

## 第一次设置

1. 在 GitHub 上合并这个 PR。
2. Cloudflare 后台 → **Workers & Pages** → **Create application** → **Import a repository** → 选 `Satty-birthday`，名字填 `satty-birthday` → **Save and Deploy**。
3. 部署好后：这个 Worker → **Settings** → **Variables and Secrets** → 加两个，类型都选 **Secret**：
   - `VIEW_KEY`：Satty 链接里的密码（一串长的随机字母数字）
   - `ADMIN_KEY`：你上传页的密码（另一串，不要和上面一样）
4. 回到 **Deployments** 再 **Deploy** 一次。以后每次合并到 main 都会自动部署。

密码没设置时，对应的页面一律显示 404。

## 上传视频

在手机上打开 `https://satty-bday.com/admin/<ADMIN_KEY>`：

- 点“选择视频”，可以一次选好几个，按选择的顺序一个个上传，每个都有进度。
- 上传时保持页面开着、屏幕亮着。
- 下面的列表可以用 ↑ ↓ 调顺序（火漆上的数字就是这个顺序），也可以删除。
- iPhone 从“照片”里选视频时，系统可能会先压缩；想保证原片，先存到“文件”App，再从“浏览”里选。

## 发给 Satty

`https://satty-bday.com/for-satty/<VIEW_KEY>`（上传页顶部有复制按钮）

最稳的做法：先在 Satty 的手机上、Safari 里打开带 `?prep` 的链接，等底部显示 “All N videos are saved on this device”。
之后同一个浏览器打开普通链接，视频直接从手机里播放，不会卡。`?prep` 不会把视频标成“已看”。
（Safari 可能会清理 7 天没打开过的网站数据，所以最好在生日前几天内做这一步。）超过 1 GB 的视频不存到手机，直接在线播放。

## 换颜色

在 GitHub 上打开 `public/satty.html`，点铅笔图标编辑。最上面的 `:root{ ... }` 就是配色：
把 A 那一段删掉或注释掉，再把 B（墨绿金）或 C（藏蓝玫瑰金）那一段前后的 `/*` 和 `*/` 去掉，保存（Commit）。
`public/admin.html` 顶部有同样的一段，想一起换就照做一遍。

## 本地

```bash
npm install
npm test        # 测试 Worker
npm run dev     # 本地预览（需要 .dev.vars 里写 VIEW_KEY / ADMIN_KEY）
```
