# 随仓库分发的第三方组件与资产

[Apache-2.0](LICENSE) 适用于本项目授权的内容，不改变第三方许可。通过包管理器安装的依赖另见各包的许可证与 [bun.lock](bun.lock)。

## Web 组件包：@lorelum/lumen-ui 1.1.0

[Web](apps/web/package.json) 从 [npm](https://www.npmjs.com/package/@lorelum/lumen-ui/v/1.1.0) 安装 [lorelum/lumen-ui v1.1.0](https://github.com/lorelum/lumen-ui/tree/v1.1.0)（commit `4c828c9d301f6def6d959841897bc326dc74a42a`）。分发包含该组件库的构建产物时，请保留下列 [MIT 许可](https://github.com/lorelum/lumen-ui/blob/4c828c9d301f6def6d959841897bc326dc74a42a/LICENSE)及适用的[上游第三方声明](https://github.com/lorelum/lumen-ui/blob/v1.1.0/packages/ui/THIRD_PARTY_NOTICES.md)。

```text
MIT License

Copyright (c) 2026 Lorelum

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 配置、图标与字体

| 随附资产                                                                  | 权利与许可                                                | 随附原文                                                           |
| ------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| [Chromium seccomp 配置](apps/browser-runner/seccomp-chromium.json)        | Apache-2.0                                                | [LICENSE.seccomp](apps/browser-runner/LICENSE.seccomp)             |
| [模型服务图标](apps/web/public/provider-icons/)                           | Copyright (c) 2023 LobeHub，MIT                           | [LICENSE](apps/web/public/provider-icons/LICENSE)                  |
| [Noto Sans SC 字体子集](apps/web/public/fonts/noto-sans-sc-account.woff2) | Copyright 2014-2021 Adobe，保留字体名 Source，SIL OFL 1.1 | [OFL-Noto-Sans-SC.txt](apps/web/public/fonts/OFL-Noto-Sans-SC.txt) |

[飞书](apps/web/public/feishu.png)、[腾讯文档](apps/web/public/tencent-docs.ico)与[微信](apps/web/public/wechat.svg)标识仅用于识别所连接的服务，商标归各自权利人所有。此处不授予商标使用权，也不表示服务方背书。
