# Kitool GPT Image Skill

Generate and edit images through Kitool's **GPT - Image New** group. This updates the existing `gpt-image` skill; the installation name stays the same.

## Install

Requires **Node.js 18+**. No npm dependencies.

Clone into your agent's skill directory:

```bash
git clone https://github.com/Kitool-Inc/images2-gen.git gpt-image
```

Existing installations can update with `git pull` from their skill directory. Agent instructions are in [SKILL.md](SKILL.md).

## Configure

Create or edit an API Key at [kitool.ai/keys](https://kitool.ai/keys). Its **OpenAI group must be `GPT - Image New`**. A key still using the old `GPT - image2` group must be reconfigured before using this version.

Set `api_key` in `~/.kitool/config.json`, preserving any other existing fields:

```json
{
  "api_key": "YOUR_KEY"
}
```

Alternatively use `KITOOL_API_KEY`. Keep credentials out of this repository.

The default API base is `https://kitool.ai/v1`. Remove or update any old `/gpt-image/v1` override. Optional overrides are `base_url` in the config or `KITOOL_BASE_URL`; `KITOOL_CONFIG_PATH` selects another config file and places recovery records beside it.

## Use

```bash
# Generate; default model: gpt-image-2.5-flare
node scripts/generate.js --prompt "A watercolor cat" --size 16:9 --resolution 2k --output ./generated/cat.png

# Edit a local image; HTTPS URLs and data URIs use --image-url instead
node scripts/generate.js --prompt "Turn this into watercolor" --image ./photo.jpg --size 1024x1024 --output ./generated/edited.png

# Select another model
node scripts/generate.js --prompt "A mountain landscape" --model gpt-image-2.5-sunburst --size auto

node scripts/generate.js --help
```

Current models: `gpt-image-2`, `gpt-image-2.5-flare` (default), `gpt-image-2.5-sunburst`.

The existing `--size RATIO --resolution 1k|2k|4k` syntax converts to pixel dimensions. It preserves the exact ratio with both dimensions aligned to 16 pixels and the longer edge at or below 1024/2048/3840. Examples: `16:9 + 2k` becomes `2048x1152`; `21:9 + 2k` becomes `2016x864`; `16:9 + 4k` becomes `3840x2160`. You can also supply a pixel size or `auto`, without `--resolution`.

This conversion is not a guarantee of upstream size support. The old 4K whitelist and automatic downgrade no longer apply; unsupported sizes are reported without silently changing the request.

The upstream may also adjust dimensions in a successful response: live requests for `4096x4096` returned `3840x3840` on all three listed models on 2026-10-13. The `4k` preset therefore uses a 3840-pixel long edge; explicit pixel requests remain unchanged. The script reports actual dimensions and warns on a mismatch without generating another image. When saving PNGs, it checks the downloaded file's dimensions.

Reference flags can be repeated up to 16 images in total; local PNG/JPEG/WebP files are limited to 20 MiB each. Actual model limits may be lower. Each call generates one image. `--output` saves without overwriting an existing file; without it, stdout contains a temporary image URL. Progress goes to stderr.

## Recover an existing task

The script checks the read-only async capability endpoint, then submits once with an idempotency key. A recovery record is saved under `~/.kitool/image-tasks/` before submission; it contains identifiers, not API keys, prompts, or images.

After a timeout, disconnect, or failed download, **query the original request using the original API Key**:

```bash
node scripts/generate.js --request-id REQUEST_ID --output ./generated/recovered.png
# Or, if a task ID was returned:
node scripts/generate.js --task-id TASK_ID --output ./generated/recovered.png
```

Recovery does not submit another generation. The default polling timeout is 1800 seconds, configurable with `--timeout`. An uncertain submission is looked up by its original request ID; there is no automatic second POST or fallback to a synchronous/legacy endpoint. Terminal `failed`, `execution_unknown`, and `delivery_failed` states stop polling.

Tasks are currently retained for about 24 hours. Download signed image URLs promptly, or query the same task again within its retention period to refresh a link.

## Development checks

```bash
node --check scripts/generate.js
node --test scripts/generate.test.js
```

Tests use a local mock API and do not generate paid images. Live upstream rendering, model availability, and every size/model combination require separate verification.
