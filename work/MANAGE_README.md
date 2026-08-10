# 探域服务总控（Web 版）说明

## 访问地址
- 公网：https://manage.smartphrase.xyz/
- 本机：http://127.0.0.1:9888/

## 访问令牌（必填，2026-08-09 生成）
sp-f54cc1881545fe812e3f01abbcf7b8067a88d4302861a769

说明：
- 打开地址后输入上方令牌即可进入总控。
- 令牌配置在 work/server_manager.local.json 的 managerToken 字段，可自行更换。
- 更换令牌后无需重启业务服务，但需重启总控生效（任务计划里“结束”再“运行”）。

## 总控托管的服务（三张卡片）
1. 业务服务（探域知识库话术工作台）端口 8787
   - 脚本：work/tanyu_polish_server.mjs
   - 日志：work/logs/tanyu_polish_server.out.log / .err.log
2. Cloudflare 隧道（smartphrase.xyz / www / manage 公网入口）
   - Windows 服务：Cloudflared（自动启动）
   - 隧道 ID：ac686e18-894e-45eb-801c-b15bed8c47df（token 模式，路由在 Cloudflare Dashboard 管理）
3. MySQL 数据库
   - Windows 服务：MySQL-Tanyu（自动启动，8.4.9，端口 3306）
   - 冷启动需 1-3 分钟属正常

## 自动拉起（看门狗）
- 总控每 10 秒检查业务服务；config.autostart=true 时，业务服务挂了会自动拉起。
- 业务服务自身已加 uncaughtException / unhandledRejection 兜底，不再轻易崩溃。

## 开机自启（任务计划）
- TanyuServerManager9888：开机启动 Web 总控（node server_manager.mjs --autostart --no-open），失败自动重试 3 次。
- TanyuKnowledge8787：已禁用（旧方案，保留备份 XML：work/task_TanyuKnowledge8787.xml.bak_20260809）。
- 桌面版《探域服务控制台.exe》（2026-08-09 重打包为 Web 总控桌面壳）：
  - 双击自动检测 / 拉起 9888 Web 总控，展示 业务服务 / MySQL / 隧道 三卡状态，
    支持启动 / 停止 / 重启（全部走总控 API，不直接管理进程，与看门狗不冲突）
  - 可一键打开 本机总控 / 公网总控 / 业务工作台 / 日志目录
  - 关闭窗口只退出桌面程序，不停任何服务；单实例运行（锁端口 19887）
  - 源码：server-console/app.py；重新打包：python server-console/build_exe.py

## 常用维护
- 重启总控：任务计划 TanyuServerManager9888 → 结束 → 运行（或直接结束 node server_manager.mjs 后 schtasks /Run /TN TanyuServerManager9888）
- 查看隧道日志：总控日志区选“隧道日志”；本地文件 work/cloudflared_smartphrase_service.log（token 模式主日志在 Windows 事件查看器/Cloudflare Dashboard）
- 查看 MySQL 日志：总控日志区选“MySQL 日志”
- 修改总控配置：work/server_manager.local.json（改后需重启总控）

## 安全
- 公网总控已启用令牌认证（服务端强制校验，前端登录页 + 请求头/URL 携带令牌）。
- 如需多用户身份登录，可另配 Cloudflare Access（Zero Trust → Access → 应用程序，域名 manage.smartphrase.xyz，邮箱 OTP）。
