# 拾墨 1.5 的 MCP 接口

## 接入

1. 退出托盘中的旧版拾墨，完整解压新版 Windows 便携包，双击「拾墨.exe」。关闭网页后，只要托盘程序仍在运行，Agent 就能操作书库。
2. 打开「同步与备份 → Agent 接口」。Codex 用户复制页面生成的注册命令，在 PowerShell 执行一次。其他支持 stdio 的客户端可以复制 JSON 中的 `inkdesk` 项，与原配置合并。程序移动后要相应更新路径。
3. 让客户端重新加载 MCP 或启动新会话，调用 `inkdesk_status` 和 `books_list`。桌面端的「最近连接」显示最近调用的客户端名称与时间。初始书架可能为空。

以下是以 `D:\InkDesk` 为例的配置。可直接复制软件生成的实际路径。

```json
{
  "mcpServers": {
    "inkdesk": {
      "command": "D:\\InkDesk\\runtime\\node.exe",
      "args": ["D:\\InkDesk\\mcp.js"]
    }
  }
}
```

默认连接有 109 个工具。将 `"--read-only"` 作为 args 的第二项，则仅列出并允许 42 个查询工具，包括读取故事树、章节细纲、正文双版比对、角色卡配图、画布、人物关系图、伏笔、共享世界观、GitHub 私有仓库同步状态/检测/历史、GitHub 更新状态、快照和拼书。只读开关只约束这条 MCP 连接。

拾墨不调用生成模型。外部 Agent 可以读取书稿及回收站，内容会进入该客户端的上下文。只应向可信客户端提供配置。全功能连接可改稿、导出、调整同步和配对。手机配对须人工核实两端的配对码，切勿同意陌生设备。

## 一次改稿

1. 通过 `books_list` 找到作品的 bookId，用 `book_outline` 查看章节与 nodeId。
2. 调用 `node_content_read`，传入 bookId 和 nodeId。保留返回的 rev。若 nextOffset 非空，把它作为下一次的 offset，直到读完。
3. 重要修改前调用 `snapshot_create`，传 bookId 和 label。省略 bookId 则保存整库。
4. 小改用 `content_replace` 传 id、oldText、newText、expectedRev。整章替换用 `content_write` 传 bookId、nodeId、markdown、expectedRev。expectedRev 就是上次读取的 rev。如果其他人已改稿，工具会拒绝过时的版本。重读再合并，避免省略版本号强行覆盖。
5. 再读一次核对。快照恢复会创建独立副本，保留现稿。手机需要在同一局域网完成同步后才能收到变更。

例如，可以对 Agent 说「把未归档且标签为『伏笔』的灵感列出来，先不要改稿」，或「先给这部书建立快照，再把我选中的那条灵感复制成章节，保留原灵感」。

## 工具一览

| 用途 | 工具 |
| --- | --- |
| 作品与目录 | `books_list`、`book_open`、`book_create`、`book_update`、`book_outline` |
| 卷章场景树 | `story_tree`、`volumes_list`、`volume_create`、`volume_update`、`scenes_list`、`scene_read`、`scene_create`、`scene_update`、`scenes_reorder` |
| 章节细纲 | `chapter_outline_read`、`chapter_outline_update`、`chapter_beat_upsert`、`chapter_beat_delete`、`chapter_beats_reorder`、`chapter_outline_to_scenes` |
| 章节与正文 | `node_create`、`node_update`、`node_content_read`、`content_write`、`content_replace` |
| 正文双版比对 | `compare_read`、`compare_save`、`compare_apply` |
| 无限故事画布 | `canvases_list`、`canvas_read`、`canvas_create`、`canvas_update`、`canvas_node_upsert`、`canvas_node_delete`、`canvas_edge_upsert`、`canvas_edge_delete` |
| 人物、配图与关系图 | `roles_list`、`role_read`、`role_create`、`role_update`、`role_images_list`、`role_image_add`、`role_image_update`、`character_graph_get`、`relations_list`、`relation_create`、`relation_update`、`role_layout_update` |
| 伏笔追踪 | `foreshadows_list`、`foreshadow_read`、`foreshadow_create`、`foreshadow_update`、`foreshadow_add_clue` |
| 跨书共享世界观与设定 | `universes_list`、`universe_read`、`universe_create`、`universe_update`、`book_bind_universe`、`record_share_to_universe`、`world_list`、`world_read`、`world_create`、`world_update` |
| 灵感、置顶、归档和转写 | `ideas_list`、`idea_read`、`idea_create`、`idea_update`、`idea_convert` |
| 时间线 | `timeline_list`、`timeline_read`、`timeline_create`、`timeline_update` |
| 通用读写、移动、排序、回收站 | `record_read`、`record_copy`、`record_move`、`records_reorder`、`record_remove`、`trash_list`、`record_restore` |
| 查询、统计与拼书 | `search`、`stats_get`、`compile_book` |
| 快照 | `snapshot_create`、`snapshots_list`、`snapshot_read`、`snapshot_restore` |
| 导入、导出与备份 | `import_text`、`export_txt`、`export_markdown`、`backup_create`、`exports_list`、`backup_import` |
| 接口与设备 | `inkdesk_status`、`agent_introduce`、`sync_status`、`sync_set_enabled`、`pairing_start`、`pairing_confirm`、`pairing_cancel`、`sync_unpair` |
| GitHub 更新 | `update_check`、`update_config_get`、`update_config_set`、`update_download` |
| GitHub 私有仓库云同步 | `github_sync_status`、`github_sync_config`、`github_sync_test`、`github_sync_run`、`github_sync_history` |

完整的参数定义由 `tools/list` 返回。所有内容类型共用 id，单独的作品、章节、角色、灵感接口也分别使用 bookId、nodeId、roleId、ideaId。角色详细资料、设定说明、事件经过都在 markdown 字段里。tag 依次对应分卷、人物身份、设定分类、故事时间或灵感标签。调整章节和事件顺序时按目标顺序提供全部有效记录 ID。移入回收站后仍可恢复，未提供永久删除工具。

## 数据边界

- MCP 采用本机标准输入输出，和电脑端通过 127.0.0.1:43761 通信。请勿将电脑服务映射到公网。手机端的 43762 只用于已启用的局域网配对和同步，不接受 MCP 请求。
- MCP 和网页共用电脑端的写入程序。桌面未运行时可以发现工具，读写会提示启动拾墨。重启桌面后可在同一连接中重试。
- 导出保存在 `%LOCALAPPDATA%\InkDesk\exports`，命名快照保存在 `%LOCALAPPDATA%\InkDesk\snapshots`。导入已有备份时仅接受 `exports_list` 列出的合法 JSON 文件。导出重名会自动加序号。
- 同步由安卓手机发起。桌面 Agent 可以查看状态、打开配对窗口或开关同步，无法唤醒一台离线的手机，也看不到手机未提交的草稿。
