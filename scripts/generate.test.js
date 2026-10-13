const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { parseArgs, resolveSize } = require('./generate.js');

const SCRIPT = path.join(__dirname, 'generate.js');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lGQAAAAASUVORK5CYII=', 'base64');

/** 启动仅监听本机的模拟接口，隔离配置与恢复文件，不接触真实密钥。 */
async function fixture(t, override = () => false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kitool-image-test-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const call = { method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    requests.push(call);
    res.setHeader('Content-Type', 'application/json');
    try {
      if (await override(call, res, base)) return;
      if (req.url === '/v1/images/async-capabilities') {
        res.end(JSON.stringify({ enabled: true, protocol: 'kitool.images.async.v2', idempotency: true, request_lookup: true }));
      } else if (req.method === 'POST') {
        res.statusCode = 202;
        res.end(JSON.stringify({ task_id: 'imgtask_test', status: 'queued', poll_url: 'https://other.invalid/steal-key' }));
      } else if (req.url === '/image.png') {
        res.setHeader('Content-Type', 'image/png');
        res.end(PNG);
      } else {
        res.end(JSON.stringify({ task_id: 'imgtask_test', status: 'completed', result: { data: [{ url: `${base}/image.png` }] } }));
      }
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const config = path.join(directory, 'config.json');
  fs.writeFileSync(config, '\uFEFF' + JSON.stringify({ api_key: 'fake-skill-key', base_url: `${base}/v1` }));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  // 每次通过真正的 CLI 进程验证行为，环境变量只覆盖本工具的配置入口。
  function run(args) {
    const env = { ...process.env, KITOOL_CONFIG_PATH: config };
    delete env.KITOOL_API_KEY;
    delete env.KITOOL_BASE_URL;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT, ...args], { env, cwd: directory });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (data) => { stdout += data; });
      child.stderr.on('data', (data) => { stderr += data; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr }));
    });
  }
  return { directory, requests, run, base };
}

// 尺寸换算验证精确比例与旧参数兼容，尤其覆盖宽屏和 4K 不再隐式降级。
test('ratio and pixel sizes preserve the requested intent', () => {
  assert.equal(resolveSize('1:1'), '2048x2048');
  assert.equal(resolveSize('16:9', '2k'), '2048x1152');
  assert.equal(resolveSize('21:9', '2k'), '2016x864');
  assert.equal(resolveSize('1:1', '4k'), '3840x3840');
  assert.equal(resolveSize('16:9', '4k'), '3840x2160');
  assert.equal(resolveSize('4096x4096'), '4096x4096');
  assert.equal(resolveSize('1024x1536'), '1024x1536');
  assert.equal(resolveSize('auto'), 'auto');
  assert.throws(() => resolveSize('auto', '4k'));
  assert.throws(() => resolveSize('1:0', '2k'));
  assert.throws(() => parseArgs(['--prompt', 'x', '--modle', 'wrong']));
  assert.throws(() => parseArgs(['--request-id', 'original', '--prompt', 'new image']));
});

// 端到端验证只提交一次、正确处理新任务结果，以及恢复记录不包含私密输入。
test('generation uses Image New async protocol and saves safe recovery identifiers', async (t) => {
  const f = await fixture(t);
  const result = await f.run(['--prompt', 'private prompt', '--size', '21:9', '--resolution', '2k']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `${f.base}/image.png`);
  const posts = f.requests.filter((r) => r.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/v1/images/generations/async');
  assert.deepEqual(posts[0].body, { model: 'gpt-image-2.5-flare', prompt: 'private prompt', n: 1, size: '2016x864', output_format: 'png' });
  assert.match(posts[0].headers['idempotency-key'], /^[0-9a-f-]{36}$/);
  assert.equal(posts[0].headers.authorization, 'Bearer fake-skill-key');
  assert.match(posts[0].headers['user-agent'], /kitool-gpt-image-skill/);
  const journal = fs.readFileSync(path.join(f.directory, 'image-tasks', posts[0].headers['idempotency-key'] + '.json'), 'utf8');
  assert.equal(JSON.parse(journal).task_id, 'imgtask_test');
  assert.doesNotMatch(journal, /private prompt|fake-skill-key/);
  assert.doesNotMatch(result.stderr, /private prompt|fake-skill-key/);
  assert.ok(f.requests.some((r) => r.url === '/v1/images/tasks/imgtask_test'));
});

// 本地图片和远程参考图都进入 edits.images；下载图片不携带 API 密钥。
test('editing uploads local references, preserves remote references, and downloads without credentials', async (t) => {
  const f = await fixture(t);
  const reference = path.join(f.directory, 'reference.png');
  const output = path.join(f.directory, 'output.png');
  fs.writeFileSync(reference, PNG);
  const result = await f.run(['--prompt', 'watercolor', '--model', 'gpt-image-2', '--image', reference,
    '--image-url', 'https://example.com/reference.png', '--size', '1024x1024', '--output', output]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, output);
  assert.deepEqual(fs.readFileSync(output), PNG);
  const post = f.requests.find((r) => r.method === 'POST');
  assert.equal(post.url, '/v1/images/edits/async');
  assert.deepEqual(post.body.images, [{ image_url: `data:image/png;base64,${PNG.toString('base64')}` }, { image_url: 'https://example.com/reference.png' }]);
  assert.equal(f.requests.find((r) => r.url === '/image.png').headers.authorization, undefined);
});

// 即使服务端已接受任务后丢失响应，也只通过幂等标识查询，不再提交付费请求。
test('lost submit response is recovered with one POST', async (t) => {
  const f = await fixture(t, (call, res) => {
    if (call.method === 'POST') { res.destroy(); return true; }
    return false;
  });
  const result = await f.run(['--prompt', 'circle']);
  assert.equal(result.code, 0, result.stderr);
  const posts = f.requests.filter((r) => r.method === 'POST');
  assert.equal(posts.length, 1);
  assert.ok(f.requests.some((r) => r.url === '/v1/images/requests/' + posts[0].headers['idempotency-key']));
});

// 两种显式恢复入口都只能 GET，不允许隐式生成或能力探测后再次付费。
for (const flag of ['--request-id', '--task-id']) {
  test(`${flag} resumes without generating`, async (t) => {
    const f = await fixture(t);
    const result = await f.run([flag, 'original']);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].method, 'GET');
    assert.equal(f.requests[0].url, `/v1/images/${flag === '--request-id' ? 'requests' : 'tasks'}/original`);
  });
}

// 不支持异步能力时不应探测付费接口或回退到旧接口。
test('disabled async capability prevents a paid POST', async (t) => {
  const f = await fixture(t, (call, res) => { res.end(JSON.stringify({ enabled: false })); return true; });
  const result = await f.run(['--prompt', 'circle']);
  assert.equal(result.code, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
});

// 服务端终态必须结束查询，未知执行结果也不能重新生图。
for (const status of ['failed', 'execution_unknown', 'delivery_failed']) {
  test(`${status} stops and preserves the original task`, async (t) => {
    const f = await fixture(t, (call, res) => {
      if (call.url.includes('/tasks/')) { res.end(JSON.stringify({ status, error: { message: 'fake-skill-key' } })); return true; }
      return false;
    });
    const result = await f.run(['--prompt', 'circle']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(status));
    assert.doesNotMatch(result.stderr, /fake-skill-key/);
    assert.equal(f.requests.filter((r) => r.method === 'POST').length, 1);
  });
}

// 任务等待超过时限后，使用同一个标识即可恢复，无需生成第二张图片。
test('timeout retains the original task and a later invocation can recover it', async (t) => {
  let complete = false;
  const f = await fixture(t, (call, res) => {
    if (!complete && call.url.includes('/tasks/')) { res.end(JSON.stringify({ status: 'storage_pending' })); return true; }
    return false;
  });
  const result = await f.run(['--prompt', 'circle', '--timeout', '0.1']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /等待超时/);
  complete = true;
  const recovered = await f.run(['--task-id', 'imgtask_test']);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 1);
});

// 已存在的输出文件在任何网络或付费动作前就被保护。
test('an existing output file is never overwritten or charged for', async (t) => {
  const f = await fixture(t);
  const output = path.join(f.directory, 'existing.png');
  fs.writeFileSync(output, 'keep me');
  const result = await f.run(['--prompt', 'circle', '--output', output]);
  assert.equal(result.code, 1);
  assert.equal(f.requests.length, 0);
  assert.equal(fs.readFileSync(output, 'utf8'), 'keep me');
});

// 鉴权返回 HTML 等非 JSON 内容时给出错误，不泄露密钥或继续提交。
test('non-JSON errors are reported without exposing the key', async (t) => {
  const f = await fixture(t, (call, res) => { res.statusCode = 403; res.end('blocked fake-skill-key'); return true; });
  const result = await f.run(['--prompt', 'circle']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /HTTP 403/);
  assert.doesNotMatch(result.stderr, /fake-skill-key/);
  assert.equal(f.requests.length, 1);
});

// 已确认的上游缩放行为必须向用户可见，不能把 3840 图片宣称为 4096。
test('upstream dimension changes are reported without a second generation', async (t) => {
  const f = await fixture(t, (call, res, base) => {
    if (!call.url.includes('/tasks/')) return false;
    res.end(JSON.stringify({ status: 'completed', result: { data: [{ url: `${base}/image.png`, width: 3840, height: 3840 }] } }));
    return true;
  });
  const result = await f.run(['--prompt', 'circle', '--size', '4096x4096']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /实际图片尺寸：3840x3840/);
  assert.match(result.stderr, /请求尺寸为 4096x4096/);
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 1);
});
