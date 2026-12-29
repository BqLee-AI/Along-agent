Issue: #518

# 桌面伴侣退场与实时探测保留

## Why

主规范和文档仍把 Windows 桌面伴侣当成现役能力，模型设置也把现有独立实时探测描述成 Skydive 的配置入口。仓库已不包含桌面伴侣客户端和对应运行入口，用户不能按旧说明配对或发起桌面操作。

## What Changes

- 桌面设备配对、桌面控制工具与中继、Overlay、Skydive 指导与直控及 Windows 伴侣端分发不再属于可用能力；旧请求、旧凭据不获得执行资格，不回退到浏览器工具。
- 保留本人模型接入的实时协议设置和连接检测。Web 将该设置明确标为「实时连接协议」；探测只验证上游实时端点，不代表能够启动语音、看屏或桌面操控。
- 将相关设计和文档索引同步至现役边界；从记忆设计中移除旧双库及跨库读写承诺，保留账号记忆的披露与来源复验合同。

## 合同与范围

- `openspec/specs/desktop/spec.md`：删除旧桌面运行要求，明确退场后的不可用边界；`docs/design/desktop-computer-use.md` §1 同步支持范围。
- `openspec/specs/model-providers/spec.md`：承接实时协议设置与安全握手探测；设计边界见 `docs/design/desktop-computer-use.md` §2 与 `docs/design/22-model-provider-settings.md`。
- `docs/design/27-memory-layer-unification.md` §1、§4.2：以账号共享记忆为现役长期记忆事实源，保留工具披露限制。不修改运行中的记忆实现。

## 非目标 / Deferred

不恢复任何桌面能力，不改模型协议、浏览器能力、旧迁移、用户数据或部署流程；不为历史桌面端提供替代执行路径，也不引入向量检索或记忆迁移。
