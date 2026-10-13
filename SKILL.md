---
name: gpt-image
description: 通过 Kitool 的 GPT - Image New 分组生成或编辑图片，支持 GPT Image 2 / 2.5、文字提示和参考图。用户要求生图、画图、修改图片或用 GPT Image 创作时使用；仅讨论接口或配置时不发起生成。
---

# Kitool GPT Image

使用 Image New 的 OpenAI 图片接口及 Kitool 异步任务扩展。保留原 Skill 名称 `gpt-image`，默认模型为 `gpt-image-2.5-flare`。

## 配置

需要 Node.js 18 或更高版本，不需要安装 npm 依赖。

API Key 在 [Kitool 密钥页面](https://kitool.ai/keys)创建，**OpenAI 分组必须选择 `GPT - Image New`**。从旧版升级时也要确认这一点；原 `GPT - image2` 分组不能代替它。

脚本读取 `KITOOL_API_KEY`，或 `~/.kitool/config.json` 的 `api_key`：

```json
{
  "api_key": "YOUR_KEY"
}
```

配置已有其他字段时只更新需要的字段，不覆盖整份配置。不将真实密钥写进 Skill 仓库或输出到对话。密钥缺失时引导用户配置，再继续执行。

默认 API 地址是 `https://kitool.ai/v1`，不再使用 `/gpt-image/v1`。如果已有 `base_url` 指向旧地址，需要更新。

## 生成或编辑

将下面的 `<skill-dir>` 换成当前 Skill 的实际安装路径。脚本每次生成一张图片；`--output` 指定一个尚不存在的本地文件，便于直接向用户展示结果。

文生图：

```bash
node "<skill-dir>/scripts/generate.js" \
  --prompt "一只坐在窗边的橘猫，水彩插画" \
  --model gpt-image-2.5-flare \
  --size 16:9 --resolution 2k \
  --output ./generated/cat.png
```

用户提供本地参考图时直接用 `--image`，由脚本读取并转换，无需在命令行粘贴 Base64：

```bash
node "<skill-dir>/scripts/generate.js" \
  --prompt "保留主体构图，改为水彩风格" \
  --image ./reference.png \
  --size 1024x1024 \
  --output ./generated/edited.png
```

公网参考图用 `--image-url "https://example.com/reference.png"`，也接受 PNG/JPEG/WebP 的 base64 data URI。两种参考图参数均可重复，总计最多 16 张；本地每张最多 20 MiB。有参考图时脚本自动使用 `/images/edits/async`，否则使用 `/images/generations/async`。

## 参数

| 参数 | 说明 |
|---|---|
| `--prompt` | 新任务必填，保留用户的创作要求 |
| `--model` | 默认 `gpt-image-2.5-flare`；当前也可选 `gpt-image-2`、`gpt-image-2.5-sunburst` |
| `--size` | 默认 `1:1`；接受比例、明确像素尺寸（如 `2048x1152`）或 `auto` |
| `--resolution` | 仅搭配比例，默认 `2k`；`1k` / `2k` / `4k` 的长边上限分别为 1024 / 2048 / 3840 |
| `--image` | 本地 PNG、JPEG、WebP 路径，可重复 |
| `--image-url` | 参考图 HTTP(S) 地址或 data URI，可重复 |
| `--output` | 可选，保存到新的本地文件；不传时输出临时图片 URL |
| `--timeout` | 查询等待秒数，默认 1800；超时不会取消任务或重新生成 |
| `--request-id` / `--task-id` | 恢复已有任务，不能同时传，也不能再传提示词或参考图 |

比例会转换成精确保持比例、两边均按 16 像素对齐的像素尺寸，长边不超过所选档位。例如 `16:9 + 2k → 2048x1152`，`21:9 + 2k → 2016x864`，`16:9 + 4k → 3840x2160`。换算不代表上游保证支持该尺寸；最终可用尺寸和参考图数量以模型返回为准。

不再沿用旧接口的 4K 比例白名单，也不会自动降为 2K。用户明确要求尺寸时不要悄悄更换；如果上游拒绝，报告实际错误，再与用户确定其他尺寸。明确像素尺寸或 `auto` 不要再搭配 `--resolution`。

上游也可能成功返回经过调整的尺寸：2026-10-13 实测上述三个模型请求 `4096x4096` 时均返回 `3840x3840`，因此 `4k` 档采用长边 3840。直接指定像素时不改写原值；脚本会报告实际尺寸，并提示与请求的差异。向用户描述成品时以实际尺寸为准，不自动重新生成。

## 任务恢复与结果

脚本在付费提交前只读查询 `/images/async-capabilities`。能力不足时停止，不以生图请求探测接口，也不自动切换到同步或旧接口重试。

每次新任务提交前生成 `Idempotency-Key`，将请求标识保存到 `~/.kitool/image-tasks/`，同时打印恢复命令；记录不含密钥、提示词或参考图。收到任务 ID 后补充到同一记录。

**网络断开、等待超时、下载失败时，使用原标识和原 API Key 查询，不能重新运行带提示词的生成命令：**

```bash
node "<skill-dir>/scripts/generate.js" --request-id REQUEST_ID --output ./generated/recovered.png
# 已知道任务 ID 时也可用：
node "<skill-dir>/scripts/generate.js" --task-id TASK_ID --output ./generated/recovered.png
```

`queued`、`processing`、`storing`、`storage_pending` 继续查询。`failed`、`execution_unknown`、`delivery_failed` 会停止并报告；不确定或存储失败不代表上游没有生成，不自动重新提交。

进度写入 stderr，成功后 stdout 仅输出本地绝对路径或图片 URL。展示保存的图片；未保存时提醒用户及时下载临时链接。任务当前保留约 24 小时，链接失效时可在保留期内查询原任务获取新链接。
