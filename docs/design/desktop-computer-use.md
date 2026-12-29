# 本机桌面伴侣（已退场）

## 1. 支持范围

Along 不再提供 Windows 托盘伴侣、设备配对、回合制 Computer Use、全屏 Overlay 或 Skydive 实时指导与语音直控，也不分发伴侣端安装包。旧凭据不能建立桌面连接，旧动作不会被自动转成其他工具调用。行为边界见[桌面退场规范](../../openspec/specs/desktop/spec.md)。

[通用浏览器操作](26-general-browser-use.md)是独立能力，仍按自身授权和隔离边界操作网页，不接管本机应用、屏幕或键鼠。

## 2. 保留的实时连接探测

[模型接入设置](22-model-provider-settings.md#2-配置安全及发现)仍提供 OpenAI Realtime WS 和 Gemini Live WS 协议配置与连接检测。检测验证上游握手和协议响应，不会启动语音、看屏、标注或桌面会话。
