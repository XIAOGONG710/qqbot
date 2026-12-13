# 记录类型与状态枚举（第七阶段第三轮）

| 记录 | 是否独立记录类型 | 状态字段 | 允许状态 |
| --- | --- | --- | --- |
| identity | 是 | 无状态机（`status` 只表示存在性） | active / retired |
| instance | 是 | 无状态机 | active / retired |
| raw_event | 是 | 无（`status` 是发生性，不是迁移状态） | occurred / failed |
| episode | 是 | `state` | active / superseded / retracted |
| claim | 是 | `status` | active / superseded / disputed / retracted / sealed |
| relationship | 是 | 无 | — |
| persona_delta | 是 | 无 | — |
| stance | 是 | 无 | — |
| task | 是 | `state` | open / leased / running / submitted / accepted / failed |
| authorization | 是 | `state` | pending / active / revoked / expired |
| retraction | 是 | `state` | pending / revoking / withdrawn / destroying / destroyed / failed / superseded |
| revision | 是 | 无 | — |
| audit | 是 | 无 | — |
| sync_message | 是 | 无 | — |
| external_action | 是 | `state` | proposed / sent / succeeded / failed / irreversible |
| sync_ack | 否，`sync_message.ack` 子结构 | 无 | — |
| device | 否，`identity.devices[]` 子结构 | 无 | — |

Schema 的 `oneOf` 必须与上表「是」的 15 行一致。
