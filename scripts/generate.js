#!/usr/bin/env node
/** Kitool Image New：提交异步图片任务、恢复查询，并输出链接或保存图片。 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const CONFIG_PATH = process.env.KITOOL_CONFIG_PATH
  ? path.resolve(process.env.KITOOL_CONFIG_PATH) : path.join(os.homedir(), '.kitool', 'config.json');
const DEFAULT_BASE_URL = 'https://kitool.ai/v1';
const DEFAULT_MODEL = 'gpt-image-2.5-flare';
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const HELP = `用法（Node.js 18+）：
  node generate.js --prompt "提示词" [--model ${DEFAULT_MODEL}]
    [--size 1:1|16:9|2048x1152|auto] [--resolution 1k|2k|4k]
    [--image-url URL] [--image 本地图片] [--output 图片.png] [--timeout 1800]
  node generate.js --request-id 请求标识 [--output 图片.png]
  node generate.js --task-id 任务标识 [--output 图片.png]

密钥：KITOOL_API_KEY 或 ~/.kitool/config.json 的 api_key。
密钥的 OpenAI 分组必须选择 GPT - Image New。
默认比例 1:1、长边 2K；恢复命令只查询已有任务，不重新生成。`;

/** 严格解析参数，避免拼写错误导致付费请求使用错误的默认值。 */
function parseArgs(args) {
  const options = { model: DEFAULT_MODEL, size: '1:1', images: [], timeout: 1800 };
  const flags = { '--prompt': 'prompt', '--model': 'model', '--size': 'size', '--resolution': 'resolution',
    '--image-url': 'imageUrl', '--image': 'imageFile', '--output': 'output', '--timeout': 'timeout',
    '--request-id': 'requestId', '--task-id': 'taskId' };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help' || args[i] === '-h') { options.help = true; continue; }
    const key = flags[args[i]];
    if (!key) throw new Error(`未知参数：${args[i]}。使用 --help 查看用法。`);
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`参数 ${args[i - 1]} 缺少值`);
    // 本地与远程参考图混用时仍保持命令行顺序，保证提示词中的“第一张图”含义一致。
    if (key === 'imageUrl' || key === 'imageFile') options.images.push({ kind: key, value });
    else options[key] = value;
  }
  if (options.help) return options;
  const recovering = options.taskId || options.requestId;
  if (options.taskId && options.requestId) throw new Error('--task-id 和 --request-id 不能同时使用');
  if (recovering && (options.prompt || options.images.length)) {
    throw new Error('恢复任务时不能再传入提示词或参考图');
  }
  if (!recovering && !options.prompt?.trim()) throw new Error('请提供 --prompt，或用任务标识恢复查询');
  for (const id of [options.taskId, options.requestId].filter(Boolean)) validateId(id);
  options.timeout = Number(options.timeout);
  if (!Number.isFinite(options.timeout) || options.timeout <= 0 || options.timeout > 86400) {
    throw new Error('--timeout 必须为大于 0 且不超过 86400 的秒数');
  }
  if (!/^gpt-image-[a-z0-9._-]+$/.test(options.model)) throw new Error('请使用 GPT 图片模型名称');
  if (options.images.length > 16) throw new Error('最多传入 16 张参考图');
  return options;
}

/** 读取配置，不打印密钥；兼容 Windows 配置文件的 UTF-8 BOM。 */
function loadConfig() {
  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try { saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error(`无法读取 JSON 配置：${CONFIG_PATH}`); }
  }
  const apiKey = (process.env.KITOOL_API_KEY || saved.api_key || '').trim();
  if (!apiKey || apiKey === 'YOUR_KEY') throw new Error(`请配置 ${CONFIG_PATH} 的 api_key，或设置 KITOOL_API_KEY`);
  const base = new URL(process.env.KITOOL_BASE_URL || saved.base_url || DEFAULT_BASE_URL);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error('base_url 必须是无账号、查询参数和片段的 HTTP(S) API 地址');
  }
  if (base.pathname.includes('/gpt-image/')) throw new Error(`请将旧 base_url 改为 ${DEFAULT_BASE_URL}`);
  return { apiKey, baseUrl: base.href.replace(/\/+$/, '') };
}

/** 校验接口路径中的任务标识，禁止通过标识改变请求地址。 */
function validateId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('任务或请求标识无效');
  return id;
}

/** 将旧比例参数换成像素尺寸；保持精确比例及 16 像素对齐，不隐式降为 2K。 */
function resolveSize(size, resolution) {
  if (size === 'auto' || /^[1-9]\d{0,4}x[1-9]\d{0,4}$/.test(size)) {
    if (resolution) throw new Error('--resolution 只与比例形式的 --size 搭配使用');
    return size;
  }
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(size);
  if (!match || Number(match[1]) === 0 || Number(match[2]) === 0) throw new Error('size 应为比例、宽x高像素或 auto');
  // Image New 的 4K 档采用长边 3840；显式像素参数仍保持用户原值。
  const edge = { '1k': 1024, '2k': 2048, '4k': 3840 }[(resolution || '2k').toLowerCase()];
  if (!edge) throw new Error('resolution 应为 1k、2k 或 4k');
  let [width, height] = match.slice(1).map(Number);
  let a = width; let b = height;
  while (b) [a, b] = [b, a % b];
  width /= a; height /= a;
  const factor = Math.floor(edge / (16 * Math.max(width, height))) * 16;
  if (!factor) throw new Error('该比例无法在所选分辨率内换算，请直接指定像素尺寸');
  return `${width * factor}x${height * factor}`;
}

/** 在本地将参考图转成 data URI，避免把大段 Base64 放进命令行。 */
function readImage(file) {
  if (fs.statSync(file).size > MAX_IMAGE_BYTES) throw new Error('单张本地参考图不能超过 20 MiB');
  const data = fs.readFileSync(file);
  let mime;
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) mime = 'image/png';
  else if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) mime = 'image/jpeg';
  else if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp';
  if (!mime) throw new Error('本地参考图必须为 PNG、JPEG 或 WebP');
  return `data:${mime};base64,${data.toString('base64')}`;
}

/** 构造 Image New 的标准图片请求；有参考图时使用 edits 协议。 */
function buildPayload(options) {
  const images = options.images.map(({ kind, value }) => kind === 'imageFile' ? readImage(value) : value);
  for (const url of images) {
    if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/.test(url)) continue;
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('参考图必须是 HTTP(S) 地址或图片 data URI'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('参考图必须是 HTTP(S) 地址或图片 data URI');
  }
  const body = { model: options.model, prompt: options.prompt, n: 1,
    size: resolveSize(options.size, options.resolution), output_format: 'png' };
  if (images.length) body.images = images.map((image_url) => ({ image_url }));
  return { endpoint: `/images/${images.length ? 'edits' : 'generations'}/async`, body };
}

/** 发送有时限的 API 请求；不跟随重定向，以免把密钥发送给其他站点。 */
async function apiRequest(config, route, { body, requestId, timeoutMs = 30000 } = {}) {
  const headers = { Authorization: `Bearer ${config.apiKey}`, 'User-Agent': 'kitool-gpt-image-skill/2.0' };
  if (body) headers['Content-Type'] = 'application/json';
  if (requestId) headers['Idempotency-Key'] = requestId;
  const response = await fetch(`${config.baseUrl}${route}`, {
    method: body ? 'POST' : 'GET', headers, redirect: 'error',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { /* 非 JSON 错误页也要给出可读错误。 */ }
  if (!response.ok || !data || typeof data !== 'object') {
    const message = data?.error?.message || text.slice(0, 300) || '返回内容不是 JSON';
    const error = new Error(`HTTP ${response.status}: ${message}`.replaceAll(config.apiKey, '[REDACTED]'));
    error.status = response.status;
    throw error;
  }
  const seconds = Number(response.headers.get('retry-after'));
  return { data, retryMs: seconds > 0 ? Math.min(seconds * 1000, 30000) : 3000 };
}

/** 本地仅保存恢复所需标识，不保存密钥、提示词或参考图。 */
function saveTask(requestId, record) {
  const directory = path.join(path.dirname(CONFIG_PATH), 'image-tasks');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, `${validateId(requestId)}.json`);
  fs.writeFileSync(filename, JSON.stringify({ request_id: requestId, ...record }, null, 2), { mode: 0o600 });
  return filename;
}

/** 先只读协商能力，再提交一次；回包丢失时改查原请求，绝不自动再发 POST。 */
async function submitTask(config, payload) {
  const { data: capabilities } = await apiRequest(config, '/images/async-capabilities');
  if (capabilities.protocol !== 'kitool.images.async.v2' || !capabilities.enabled || !capabilities.idempotency || !capabilities.request_lookup) {
    throw new Error('当前接口未开启所需的异步任务能力，未提交生图请求');
  }
  const requestId = randomUUID();
  const record = { base_url: config.baseUrl, created_at: new Date().toISOString() };
  const filename = saveTask(requestId, record);
  process.stderr.write(`请求标识：${requestId}\n恢复记录：${filename}\n恢复查询：node generate.js --request-id ${requestId}\n`);
  let data;
  try {
    ({ data } = await apiRequest(config, payload.endpoint, { body: payload.body, requestId }));
    validateId(data.task_id || data.id);
  } catch (error) {
    // 明确的参数/权限错误直接报告；网络或服务端错误可能发生在入队之后。
    if (error.status >= 400 && error.status < 500 && error.status !== 429) throw error;
    process.stderr.write(`提交响应未确认：${error.message}。正在查询原请求，不会重复提交。\n`);
    return `/images/requests/${requestId}`;
  }
  const taskId = data.task_id || data.id;
  saveTask(requestId, { ...record, task_id: taskId });
  process.stderr.write(`任务已提交：${taskId}\n`);
  // 从受校验的标识构造同站点路径，不信任响应里的任意 poll_url。
  return `/images/tasks/${taskId}`;
}

/** 有限重试只读查询；失败、结果不确定或超时均保留原任务，禁止自动重新生图。 */
async function pollTask(config, route, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let failures = 0;
  while (Date.now() < deadline) {
    let response;
    try {
      response = await apiRequest(config, route, { timeoutMs: Math.min(30000, deadline - Date.now()) });
      failures = 0;
    } catch (error) {
      if (error.status === 404) throw new Error('未找到原任务：可能已过期、密钥不同或尚未入队。请使用原密钥和原请求标识稍后查询，不要重新生成。');
      if ((error.status && error.status !== 429 && error.status < 500) || ++failures >= 3) throw error;
      process.stderr.write(`查询暂时失败（${failures}/3），稍后重试原任务。\n`);
    }
    if (response) {
      const { status, result, error } = response.data;
      if (status === 'completed') {
        const image = result?.data?.[0];
        const url = image?.url;
        if (typeof url !== 'string' || !/^https?:\/\//.test(url)) throw new Error('任务已完成，但未返回有效图片链接；请查询原任务，不要重新生成');
        return image;
      }
      if (['failed', 'execution_unknown', 'delivery_failed'].includes(status)) {
        throw new Error(`任务状态 ${status}：${error?.message || '请检查原任务'}。未重新提交。`.replaceAll(config.apiKey, '[REDACTED]'));
      }
      if (!['queued', 'processing', 'storing', 'storage_pending'].includes(status)) throw new Error(`未知任务状态：${status}。已停止查询，未重新提交。`);
      process.stderr.write(`任务状态：${status}\n`);
    }
    const delay = Math.min(response?.retryMs || 3000, Math.max(0, deadline - Date.now()));
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  throw new Error('等待超时；请使用原请求/任务标识恢复查询，不要重新执行生成命令');
}

/** 下载临时图片链接时不发送 API 密钥，并限制大小和禁止覆盖已有文件。 */
async function saveImage(url, filename) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok || !/^image\/(png|jpeg|webp)(;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw new Error(`图片下载失败（HTTP ${response.status}）；请恢复原任务重新获取链接`);
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 50 * 1024 * 1024) throw new Error('图片超过 50 MiB，请使用原任务的链接手动下载');
    chunks.push(chunk);
  }
  const data = Buffer.concat(chunks);
  fs.writeFileSync(filename, data, { flag: 'wx', mode: 0o600 });
  const saved = { filename: path.resolve(filename) };
  // 请求指定 PNG 时优先核对下载文件本身的尺寸，不仅依赖上游元数据。
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    saved.width = data.readUInt32BE(16);
    saved.height = data.readUInt32BE(20);
  }
  return saved;
}

/** 如实报告实际像素，尺寸被上游调整时提示差异，但不自动再次付费生成。 */
function reportDimensions(image, requestedSize) {
  if (!Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width <= 0 || image.height <= 0) return;
  const actual = `${image.width}x${image.height}`;
  process.stderr.write(`实际图片尺寸：${actual}\n`);
  if (requestedSize && requestedSize !== 'auto' && requestedSize !== actual) {
    process.stderr.write(`注意：请求尺寸为 ${requestedSize}，上游实际返回 ${actual}；未重新生成。\n`);
  }
}

/** 生成与恢复共用查询流程；标准输出只包含最终图片链接或本地文件路径。 */
async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (options.help) { console.log(HELP); return; }
  const config = loadConfig();
  if (options.output) {
    if (fs.existsSync(options.output)) throw new Error('输出文件已存在，请使用其他 --output 路径');
    fs.mkdirSync(path.dirname(path.resolve(options.output)), { recursive: true });
    fs.accessSync(path.dirname(path.resolve(options.output)), fs.constants.W_OK);
  }
  let route;
  let requestedSize;
  if (options.taskId) route = `/images/tasks/${options.taskId}`;
  else if (options.requestId) route = `/images/requests/${options.requestId}`;
  else {
    const payload = buildPayload(options);
    requestedSize = payload.body.size;
    process.stderr.write(`模型：${options.model}，像素尺寸：${payload.body.size}\n`);
    route = await submitTask(config, payload);
  }
  const image = await pollTask(config, route, options.timeout);
  const saved = options.output ? await saveImage(image.url, options.output) : null;
  reportDimensions(saved?.width ? saved : image, requestedSize);
  console.log(saved ? saved.filename : image.url);
}

if (require.main === module) {
  main().catch((error) => { console.error(`错误：${error.message}`); process.exitCode = 1; });
}

module.exports = { parseArgs, resolveSize, buildPayload, main };
