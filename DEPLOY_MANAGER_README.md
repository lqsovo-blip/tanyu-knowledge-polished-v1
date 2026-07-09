# 探域知识库工作台部署控制器

脚本位置：

```powershell
C:\Users\Administrator\Documents\Codex\2026-07-03\https-agent-tanyuai-com-v2-agent\deploy_manager.py
```

运行：

```powershell
cd C:\Users\Administrator\Documents\Codex\2026-07-03\https-agent-tanyuai-com-v2-agent
python deploy_manager.py
```

## 菜单功能

1. 本地启动网站  
   启动 `http://127.0.0.1:8787/`，可选择是否重建 HTML。

2. 本地关闭网站  
   关闭本机 8787 端口对应的网站服务。

3. 本地查看状态  
   检查 `/api/health` 和首页是否能正常打开。

4. 本地重启网站  
   先关闭再启动本地网站。

5. 部署到服务器  
   打包当前项目，通过 `scp/ssh` 上传到 Linux 服务器，并启动后台服务。

6. 绑定域名 / 更新 Nginx  
   把你的域名反向代理到服务器本机的 `127.0.0.1:8787`。

7. 开启公网访问  
   启动服务器服务；如果已填写域名，会把 Nginx 切回正常代理。

8. 关闭公网访问  
   支持两种方式：
   - `maintenance`：域名显示维护页，后台服务不一定停止。
   - `stop_service`：直接停止后台服务。

9. 重启服务器网站  
   重启服务器上的 `tanyu-knowledge` 服务。

10. 查看服务器状态  
    查看服务状态、健康接口、Nginx 配置检测。

11. 查看服务器日志  
    查看 systemd 日志或本地 nohup 日志。

12. 只生成部署包  
    生成 zip，不上传。

13. 查看当前配置  
    查看 `deploy_config.json` 中保存的部署配置。

## 服务器要求

推荐服务器系统：

- Ubuntu 22.04+
- Debian 12+
- CentOS / Rocky / AlmaLinux 8+

服务器需要：

- Node.js 22+
- SSH 可登录
- 如需域名访问，需要 Nginx
- 如需 HTTPS，需要 certbot

脚本可以尝试自动安装 Nginx，但 Node.js 建议先在服务器手动安装到 22+。

## 域名部署流程

推荐顺序：

1. 先把域名 DNS A 记录解析到服务器 IP。
2. 运行 `python deploy_manager.py`。
3. 选择 `5. 部署到服务器`。
4. 选择 `6. 绑定域名 / 更新 Nginx`。
5. 选择 `7. 开启公网访问`。
6. 浏览器访问你的域名。

## 配置保存

第一次输入服务器、域名、端口后，会保存到：

```text
deploy_config.json
```

以后启用/禁用/重启/看日志会复用这些配置。

## 部署包说明

默认使用“轻量部署包”，不会上传超大的实时同步数据库或原始抓取文件，部署速度更快。

轻量包会包含：

- 后端服务脚本
- 前端生成脚本
- 当前 HTML 页面
- Cookie 预设
- 用户账号
- 操作记录
- 模型配置
- 实时同步/手工对账配置

如果你选择非轻量包，会额外带上部分导出的知识库 JSON 文件，包会更大。
