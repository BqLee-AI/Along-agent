## 1. 切换生产宿主

- [x] 固定全仓颉 `release` 的源码、镜像和安装制品，完成独立拉取与启动。
- [x] 通过生产 Bun 入口保持 HTTP/SSE、Run 所有权、完整 Worker 阶段与三角色语义，继续运行正式仓颉 Harness。
- [x] 用同库安装副本证明候选启动失败的恢复，以及双向批准、暂停和 compact 继续。核对原身份、已提交账本和不重复执行。
- [x] 替换宿主专用门禁并验证真实消费者后移除仓颉宿主与私有通道。

## 验证记录

- 独立 Runner 按 digest 拉取全仓颉回退制品，验证启动、探针和退出。[运行记录](https://github.com/BqLee-AI/Along-agent/actions/runs/47672167664)
- Bun 宿主与原 Harness 通过生产路径测试，隔离 PostgreSQL 上完成双向接续和启动失败恢复。[宿主验证](https://github.com/BqLee-AI/Along-agent/pull/261) · [接续验证](https://github.com/BqLee-AI/Along-agent/pull/263)
- 生产镜像通过公开合同与持久快照用例。注册原安装完成升级后，原账户可读取原会话。[退役验证](https://github.com/BqLee-AI/Along-agent/pull/264) · [兼容实现](https://github.com/BqLee-AI/Along-agent/pull/269)
