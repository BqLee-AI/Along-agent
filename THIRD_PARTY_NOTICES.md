# 随仓库分发的第三方组件与资产

[Apache-2.0](LICENSE) 适用于本项目授权的内容，不改变第三方许可。通过包管理器安装的依赖另见各包的许可证与 [bun.lock](bun.lock)。

## Web 组件包：授权待确认

[Web 依赖清单](apps/web/package.json) 引用了 [vendor 目录](apps/web/vendor/) 下的 `lorelum-lumen-ui-*.tgz`。其中 `@lorelum/lumen-ui` 版本 `0.0.1-alpha.0` 的 `package/package.json` 声明 `"license": "UNLICENSED"`。包内 `package/THIRD_PARTY_NOTICES.md` 记录其上游组件，不授予该包本身的再分发权。

该包不自动适用本仓库的 Apache-2.0 许可。复制、再分发此包或包含它的构建产物前，请单独核实授权；维护者在 [#342](https://github.com/BqLee-AI/Along-agent/issues/342) 处理授权、替换或独立分发的选择。

## 配置、图标与字体

| 随附资产                                                                  | 权利与许可                                                | 随附原文                                                           |
| ------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| [Chromium seccomp 配置](apps/browser-runner/seccomp-chromium.json)        | Apache-2.0                                                | [LICENSE.seccomp](apps/browser-runner/LICENSE.seccomp)             |
| [模型服务图标](apps/web/public/provider-icons/)                           | Copyright (c) 2023 LobeHub，MIT                           | [LICENSE](apps/web/public/provider-icons/LICENSE)                  |
| [Noto Sans SC 字体子集](apps/web/public/fonts/noto-sans-sc-account.woff2) | Copyright 2014-2021 Adobe，保留字体名 Source，SIL OFL 1.1 | [OFL-Noto-Sans-SC.txt](apps/web/public/fonts/OFL-Noto-Sans-SC.txt) |

[飞书](apps/web/public/feishu.png)、[腾讯文档](apps/web/public/tencent-docs.ico)与[微信](apps/web/public/wechat.svg)标识仅用于识别所连接的服务，商标归各自权利人所有。此处不授予商标使用权，也不表示服务方背书。
