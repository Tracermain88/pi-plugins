# pi-plugins

个人 [Pi (`@earendil-works/pi-coding-agent`)](https://pi.dev/) 原生插件包仓库，集中管理自定义 **Extensions（扩展工具）**、**Skills（专业工作流技能）** 与 **Prompts（快捷指令模板）**，与桌面客户端 [Pi Shell](https://github.com/Tracermain88/pi-shell) 及纯命令行 `pi` 100% 通用。

---

## 📂 目录结构

```text
pi-plugins/
├── package.json     # Pi 官方包清单（pi-package 标准格式）
├── .gitignore       # 默认屏蔽密钥、环境变量与本地配置文件
├── extensions/      # TypeScript 扩展（注册自定义工具、/命令、事件拦截与交互卡片）
├── skills/          # 技能包目录（每个技能一个子文件夹，内含 SKILL.md）
└── prompts/         # 快捷指令模板（每个 .md 文件自动变成 /文件名 指令）
```

---

## 📦 安装方式

### 在新电脑上一键安装（云端直装）
```powershell
pi install git:github.com/Tracermain88/pi-plugins
```

### 在本机以本地开发模式挂载（改完即生效，无需重复拷贝）
```powershell
pi install D:\aiwork\piwork\pi-plugins
```

### 卸载（零残留）
```powershell
pi remove D:\aiwork\piwork\pi-plugins
# 或云端安装的：
pi remove git:github.com/Tracermain88/pi-plugins
```

---

## 🛡️ 公开仓库安全规范

- **只放代码与通用规范，不放任何私密凭证**：API Key、Token、账号密码一律读取系统环境变量或本机 `pi-agent/` 下的独立配置文件，切勿写死在源码中。
- 修改或新增插件后，在 `Pi Shell` 或终端中执行 `/reload`（或重启会话）即可立即加载测试，确认无误后再 `git commit` & `git push` 备份到 GitHub。
