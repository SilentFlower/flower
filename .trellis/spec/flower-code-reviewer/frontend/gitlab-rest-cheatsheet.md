---
kind: sop
triggers: [gitlab, rest, api, mr, 查询速查]
---

# GitLab REST 查询速查 SOP

### 10.5 GitLab REST 查询速查 SOP(2026-06-09)

本节用于排查 reviewer、MR 评论、diff、pipeline 或业务方 GitLab 状态。用户明确说明“可以用我环境变量里的 GitLab token 访问 GitLab”时,优先用本 SOP 直接查真实 GitLab,不要凭记忆猜 MR 状态。

#### 10.5.1 范围 / 触发

- 触发:需要确认 MR diff、评论、reviewer 是否发过行内评论、pipeline 是否重跑、镜像 tag 是否生效、GitLab API 返回什么。
- 目标:用环境变量里的 token 进行只读查询或明确授权的维护动作,减少手工进 GitLab UI。
- 安全边界:默认只读;删除评论、创建 pipeline、retry job 等写操作必须有明确目的,并先备份相关数据。

#### 10.5.2 命令 / API 签名

- token 来源:
  - `GLAB_NEW_TOKEN`:开发者本地 PAT,优先使用。
  - `GITLAB_TOKEN`:reviewer / CI token,本地未配置 `GLAB_NEW_TOKEN` 时使用。
- host:
  - `GITLAB_HOST`:可选,未设置时企业内网默认 `http://gitlab.xhgjdev.com`。
- 常用变量:
  - `PROJECT_PATH`:项目 path,例如 `digital-biz-projects/iqs/xhgj-iqs-ui`。
  - `PROJECT`:URL encode 后的 project id/path。
  - `MR_IID`:MR IID,不是全局 MR id。

```bash
TOKEN="${GLAB_NEW_TOKEN:-${GITLAB_TOKEN:-}}"
HOST="${GITLAB_HOST:-http://gitlab.xhgjdev.com}"
PROJECT_PATH="digital-biz-projects/iqs/xhgj-iqs-ui"
PROJECT="$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$PROJECT_PATH")"
MR_IID="47"
test -n "$TOKEN" || { echo "缺少 GLAB_NEW_TOKEN / GITLAB_TOKEN" >&2; exit 1; }
```

#### 10.5.3 合同

- GitLab REST API 鉴权必须使用 header:`PRIVATE-TOKEN: $TOKEN`;不要把 token 拼到 URL、remote 或日志里。
- `PROJECT_PATH` 含 `/` 时必须整体 URL encode,例如 `a/b/c` → `a%2Fb%2Fc`;不要只 encode 最后一段。
- MR URL 末尾 `/-/merge_requests/47` 中的 `47` 是 `MR_IID`,API 路径使用 `/merge_requests/$MR_IID`。
- 响应需要筛字段时优先用 `python3 -c` 解析 JSON;不要用脆弱的 grep 截 JSON。
- 查询 comments 时 `GET /notes` 覆盖整体评论和行内评论;行内位置在 `position.new_path` / `position.new_line`。
- 查 diff / position 时优先 `GET /changes`,其中 `diff_refs` 是行内评论 position 的 sha 来源。
- 输出日志不得打印 `$TOKEN`,不得把完整评论 body 大段贴到默认日志;必要时截断。

#### 10.5.4 常用查询

**查 MR 基本信息**:

```bash
curl -s -H "PRIVATE-TOKEN: $TOKEN" \
  "$HOST/api/v4/projects/$PROJECT/merge_requests/$MR_IID" \
  | python3 -c 'import sys,json; m=json.load(sys.stdin); print({k:m.get(k) for k in ["iid","title","state","source_branch","target_branch","sha","merge_status","web_url"]})'
```

**查 MR diff refs 和文件列表**:

```bash
curl -s -H "PRIVATE-TOKEN: $TOKEN" \
  "$HOST/api/v4/projects/$PROJECT/merge_requests/$MR_IID/changes" \
  | python3 -c 'import sys,json; m=json.load(sys.stdin); print("diff_refs=",m.get("diff_refs")); [print(c.get("new_path"), "deleted=", c.get("deleted_file")) for c in m.get("changes", [])]'
```

**查 bot / reviewer 评论和行内位置**:

```bash
curl -s -H "PRIVATE-TOKEN: $TOKEN" \
  "$HOST/api/v4/projects/$PROJECT/merge_requests/$MR_IID/notes?per_page=100&sort=asc" \
  | python3 -c 'import sys,json; notes=json.load(sys.stdin); [print(n["id"], n["author"]["username"], (n.get("position") or {}).get("new_path"), (n.get("position") or {}).get("new_line"), str(n.get("body",""))[:120].replace("\n"," ")) for n in notes if not n.get("system")]'
```

**查 MR pipelines**:

```bash
curl -s -H "PRIVATE-TOKEN: $TOKEN" \
  "$HOST/api/v4/projects/$PROJECT/merge_requests/$MR_IID/pipelines?per_page=20" \
  | python3 -c 'import sys,json; [print(p.get("id"), p.get("status"), p.get("ref"), p.get("sha"), p.get("web_url")) for p in json.load(sys.stdin)]'
```

**查项目 pipelines**:

```bash
curl -s -H "PRIVATE-TOKEN: $TOKEN" \
  "$HOST/api/v4/projects/$PROJECT/pipelines?per_page=20" \
  | python3 -c 'import sys,json; [print(p.get("id"), p.get("status"), p.get("ref"), p.get("sha"), p.get("web_url")) for p in json.load(sys.stdin)]'
```

#### 10.5.5 校验与错误矩阵

| 条件 | 处理 |
|---|---|
| `$TOKEN` 为空 | 立即停止,提示缺少 `GLAB_NEW_TOKEN / GITLAB_TOKEN` |
| HTTP 401 / 403 | token 无效或权限不足;不要重试刷接口,换 token 或确认 scope |
| HTTP 404 | 优先检查 `PROJECT_PATH` 是否整体 encode、host 是否正确、MR IID 是否来自 URL |
| JSON parse 失败 | 先打印 HTTP code 和响应前 200 字符,通常是鉴权、网关或 HTML 错误页 |
| 需要删评论 | 先按 §10.2 备份 notes;删除走 `/merge_requests/:iid/notes/:note_id` |
| 需要重跑 reviewer | 优先新建 MR pipeline 或推空 commit;不要 retry 已成功的旧 pipeline |

#### 10.5.6 正常 / 基线 / 错误用例

- 正常:用户给出 `http://gitlab.xhgjdev.com/.../-/merge_requests/47`,先从 URL 提取 `PROJECT_PATH` 和 `MR_IID=47`,用 `$GLAB_NEW_TOKEN` 查 `/changes` 与 `/notes`,确认行内评论为什么降级。
- 基线:只需要确认 reviewer 是否跑过,查 `/merge_requests/$MR_IID/pipelines` 和 `/notes`,无需 clone 项目。
- 错误:直接用浏览器 URL 里的未 encode project path 调 API,得到 404 后误判 MR 不存在。

#### 10.5.7 错误与正确示例

##### 错误

```bash
curl "$HOST/api/v4/projects/digital-biz-projects/iqs/xhgj-iqs-ui/merge_requests/47?private_token=$TOKEN"
```

##### 正确

```bash
PROJECT="$(python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$PROJECT_PATH")"
curl -s -H "PRIVATE-TOKEN: $TOKEN" "$HOST/api/v4/projects/$PROJECT/merge_requests/$MR_IID"
```
